const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { createMessage } = require('../../../test-utils/mocks')
const core = require('../src/index.js')
const { getCleanBody, getFileHash } = require('../../gas-utils')

const CODE_GS = path.resolve(__dirname, '../code.gs')
const GMAIL_PAGE_LIMIT = 500
const DAY_MS = 24 * 60 * 60 * 1000

const BASE_CONFIG = {
  triggerLabel: 'test-trigger',
  processedLabel: 'test-archived',
  docId: 'test-doc',
  folderId: 'test-folder',
}

/**
 * Gmail label whose getThreads() behaves like Apps Script: optional
 * (start, max) paging, and never more than 500 threads per call.
 */
function createPagedLabel() {
  let threads = []
  return {
    getThreads: jest.fn((start = 0, max = GMAIL_PAGE_LIMIT) => {
      if (max > GMAIL_PAGE_LIMIT) throw new Error('max must be at most 500')
      return threads.slice(start, start + max)
    }),
    addToThread: (thread) => threads.push(thread),
    removeFromThread: (thread) => {
      threads = threads.filter((t) => t !== thread)
    },
    ids: () => threads.map((t) => t.getId()),
  }
}

/** Single-message thread; a higher day number is a more recent thread. */
function createDatedThread(day) {
  const date = new Date(Date.UTC(2020, 0, 1) + day * DAY_MS)
  const messages = [createMessage({ subject: `Day ${day}`, body: 'x', date })]
  return {
    getId: () => `t${day}`,
    getLastMessageDate: () => date,
    getMessages: jest.fn(() => messages.slice()),
  }
}

function createServices(days) {
  const trigger = createPagedLabel()
  const archived = createPagedLabel()
  const threads = days.map(createDatedThread)
  threads.forEach((thread) => trigger.addToThread(thread))

  // The shared Doc mock lacks findText() and child types, which code.gs uses.
  const body = global.DocumentApp.openById(BASE_CONFIG.docId).getBody()
  const { getChild } = body
  body.findText = (text) =>
    body.getParagraphs().find((p) => p.getText().includes(text)) || null
  body.getChild = (index) => {
    const child = getChild(index)
    return Object.assign(child, {
      getType: () => 'PARAGRAPH',
      asParagraph: () => child,
    })
  }

  return {
    trigger,
    archived,
    threads,
    subjects: () =>
      body
        .getParagraphs()
        .map((p) => p.getText())
        .filter((text) => text.startsWith('Subject: '))
        .map((text) => text.replace('Subject: ', '')),
    globals: {
      console: { log: () => {}, error: () => {} },
      Logger: { log: () => {} },
      Utilities: global.Utilities,
      Session: global.Session,
      DriveApp: global.DriveApp,
      DocumentApp: {
        ElementType: { PARAGRAPH: 'PARAGRAPH' },
        ParagraphHeading: { HEADING_3: 'HEADING_3' },
        openById: () => ({ getBody: () => body }),
      },
      GmailApp: {
        getUserLabelByName: (name) =>
          name === BASE_CONFIG.triggerLabel ? trigger : archived,
      },
    },
  }
}

/** Runs the deployed file itself, in one global scope as Apps Script does. */
function runCodeGs(config, { globals }) {
  const context = vm.createContext({
    ...globals,
    getProcessConfig: () => [config],
  })
  vm.runInContext(fs.readFileSync(CODE_GS, 'utf8'), context, {
    filename: CODE_GS,
  })
  context.storeEmailsAndAttachments()
}

function runIndexJs(config, { globals }) {
  core.processLabelGroup(config, globals, {
    getCleanBody,
    getFileHash,
    removeExistingThreadFromDoc: core.removeExistingThread,
  })
}

/** Day numbers 0..count-1, newest first, as Gmail normally lists a label. */
const newestFirst = (count) =>
  Array.from({ length: count }, (_, i) => count - 1 - i)

describe.each([
  ['code.gs', runCodeGs],
  ['src/index.js', runIndexJs],
])('normal run through %s', (_name, run) => {
  test('puts the newest thread at the top of the Doc', () => {
    const services = createServices([2, 3, 1])

    run(BASE_CONFIG, services)

    expect(services.subjects()).toEqual(['Day 3', 'Day 2', 'Day 1'])
    expect(services.trigger.ids()).toEqual([])
    expect(services.archived.ids()).toEqual(['t1', 't2', 't3'])
  })

  test('processes only the oldest batchSize threads and leaves the rest labelled', () => {
    const services = createServices([4, 2, 5, 1, 3])

    run({ ...BASE_CONFIG, batchSize: 2 }, services)

    expect(services.subjects()).toEqual(['Day 2', 'Day 1'])
    expect(services.archived.ids()).toEqual(['t1', 't2'])
    expect(services.trigger.ids()).toEqual(['t4', 't5', 't3'])
  })

  test('does not load messages of threads outside the batch', () => {
    const services = createServices([3, 2, 1])

    run({ ...BASE_CONFIG, batchSize: 1 }, services)

    const loaded = services.threads
      .filter((thread) => thread.getMessages.mock.calls.length > 0)
      .map((thread) => thread.getId())
    expect(loaded).toEqual(['t1'])
  })

  test('keeps the newest thread on top across successive batches', () => {
    const services = createServices([4, 2, 5, 1, 3])
    const config = { ...BASE_CONFIG, batchSize: 2 }

    run(config, services)
    run(config, services)
    run(config, services)

    expect(services.trigger.ids()).toEqual([])
    expect(services.subjects()).toEqual([
      'Day 5',
      'Day 4',
      'Day 3',
      'Day 2',
      'Day 1',
    ])
  })

  test.each([undefined, 0, -5, 'many'])(
    'falls back to 250 threads when batchSize is %p',
    (batchSize) => {
      const services = createServices(newestFirst(251))

      run({ ...BASE_CONFIG, batchSize }, services)

      expect(services.archived.ids()).toHaveLength(250)
      expect(services.trigger.ids()).toEqual(['t250'])
    }
  )

  test.each([500, 501])(
    'finds the oldest threads in a label of %i threads',
    (count) => {
      const services = createServices(newestFirst(count))

      run({ ...BASE_CONFIG, batchSize: 2 }, services)

      expect(services.archived.ids()).toEqual(['t0', 't1'])
    }
  )
})

describe.each([
  ['code.gs', runCodeGs],
  ['src/index.js', runIndexJs],
])('a failing thread in %s', (_name, run) => {
  /** Makes the thread's first message throw when its attachments are read. */
  function breakAttachments(thread) {
    const [message] = thread.getMessages()
    message.getAttachments = () => {
      throw new Error('attachment unavailable')
    }
    thread.getMessages = jest.fn(() => [message])
  }

  test('does not block newer threads or leave a partial copy in the Doc', () => {
    const services = createServices([1, 2, 3])
    breakAttachments(services.threads[0])

    run(BASE_CONFIG, services)
    run(BASE_CONFIG, services)
    run(BASE_CONFIG, services)

    expect(services.subjects()).toEqual(['Day 3', 'Day 2'])
    expect(services.trigger.ids()).toEqual(['t1'])
    expect(services.archived.ids()).toEqual(['t2', 't3'])
  })

  test('does not let a failing oldest thread use up the batch (batchSize 1)', () => {
    const services = createServices([1, 2, 3])
    breakAttachments(services.threads[0])
    const config = { ...BASE_CONFIG, batchSize: 1 }

    run(config, services)
    run(config, services)
    run(config, services)

    expect(services.subjects()).toEqual(['Day 3', 'Day 2'])
    expect(services.trigger.ids()).toEqual(['t1'])
    expect(services.archived.ids()).toEqual(['t2', 't3'])
  })

  test('is retried and saved once it stops failing', () => {
    const services = createServices([1, 2])
    const [message] = services.threads[0].getMessages()
    const original = message.getAttachments
    breakAttachments(services.threads[0])

    run(BASE_CONFIG, services)
    message.getAttachments = original
    run(BASE_CONFIG, services)

    expect(services.trigger.ids()).toEqual([])
    expect(services.subjects()).toEqual(['Day 1', 'Day 2'])
  })

  test('does not stop the next configuration', () => {
    const services = createServices([1])
    breakAttachments(services.threads[0])
    const second = { ...BASE_CONFIG, triggerLabel: 'second' }
    const secondThread = createDatedThread(9)
    const secondLabel = createPagedLabel()
    secondLabel.addToThread(secondThread)
    const { GmailApp } = services.globals
    const lookup = GmailApp.getUserLabelByName
    GmailApp.getUserLabelByName = (name) =>
      name === 'second' ? secondLabel : lookup(name)

    run(BASE_CONFIG, services)
    run(second, services)

    expect(services.trigger.ids()).toEqual(['t1'])
    expect(secondLabel.ids()).toEqual([])
    expect(services.subjects()).toEqual(['Day 9'])
  })
})

describe('per-configuration error handling in code.gs', () => {
  test('storeEmailsAndAttachments continues with the next configuration when one fails', () => {
    // First config: thread with broken attachments
    const firstServices = createServices([1])
    const [message] = firstServices.threads[0].getMessages()
    message.getAttachments = () => {
      throw new Error('attachment unavailable')
    }
    firstServices.threads[0].getMessages = jest.fn(() => [message])

    // Second config: separate thread and label
    const secondThread = createDatedThread(9)
    const secondLabel = createPagedLabel()
    secondLabel.addToThread(secondThread)

    // Run both configs in a single storeEmailsAndAttachments call
    const context = vm.createContext({
      ...firstServices.globals,
      GmailApp: {
        getUserLabelByName: (name) => {
          if (name === BASE_CONFIG.triggerLabel) return firstServices.trigger
          if (name === 'second') return secondLabel
          return firstServices.archived
        },
      },
      getProcessConfig: () => [
        BASE_CONFIG,
        { ...BASE_CONFIG, triggerLabel: 'second' },
      ],
    })
    vm.runInContext(fs.readFileSync(CODE_GS, 'utf8'), context, {
      filename: CODE_GS,
    })
    context.storeEmailsAndAttachments()

    // First config fails (thread stays in trigger)
    expect(firstServices.trigger.ids()).toEqual(['t1'])
    // Second config succeeds (thread is processed)
    expect(secondLabel.ids()).toEqual([])
    // Only the second configuration's result reaches the doc
    expect(firstServices.subjects()).toEqual(['Day 9'])
  })
})

describe('rebuild of a processed label with more than 500 threads', () => {
  function rebuildServices(count) {
    const processed = createPagedLabel()
    const trigger = createPagedLabel()
    for (let i = 0; i < count; i++) processed.addToThread(createDatedThread(i))
    const props = {}
    return {
      processed,
      trigger,
      props,
      services: {
        GmailApp: {
          getUserLabelByName: (name) =>
            name === BASE_CONFIG.triggerLabel ? trigger : processed,
        },
        DocumentApp: {
          openById: () => ({ getBody: () => ({ setText: () => {} }) }),
        },
        PropertiesService: {
          getUserProperties: () => ({
            getProperty: (k) => (k in props ? props[k] : null),
            setProperty: (k, v) => {
              props[k] = v
            },
            deleteProperty: (k) => {
              delete props[k]
            },
          }),
        },
      },
    }
  }

  test('src/index.js moves every thread before reporting complete', () => {
    const { processed, trigger, services } = rebuildServices(700)

    const done = core.rebuildDoc({ ...BASE_CONFIG, batchSize: 600 }, services)
    const done2 = core.rebuildDoc({ ...BASE_CONFIG, batchSize: 600 }, services)

    expect(processed.ids()).toEqual([])
    expect(trigger.ids()).toHaveLength(700)
    expect([done, done2]).toEqual([false, true])
  })

  test('code.gs moves every thread before reporting complete', () => {
    const { processed, trigger, services, props } = rebuildServices(700)
    const context = vm.createContext({
      ...services,
      console: { log: () => {}, error: () => {} },
      Logger: { log: () => {} },
    })
    vm.runInContext(fs.readFileSync(CODE_GS, 'utf8'), context)
    const config = { ...BASE_CONFIG, batchSize: 600 }

    const first = context.rebuildDoc(config)
    const second = context.rebuildDoc(config)

    expect(first).toBe(false)
    expect(second).toBe(true)
    expect(processed.ids()).toEqual([])
    expect(trigger.ids()).toHaveLength(700)
    expect(props).toEqual({})
  })
})
