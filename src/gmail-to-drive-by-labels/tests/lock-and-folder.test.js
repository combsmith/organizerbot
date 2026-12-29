// Script lock, once-per-run folder listing and rollback of an insert that
// takes effect but still throws, checked against code.gs and src/index.js.
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const core = require('../src/index.js')
const { getCleanBody, getFileHash } = require('../../gas-utils')
const { createBlob } = require('../../../test-utils/mocks')

const CODE_GS = path.resolve(__dirname, '../code.gs')
const CONFIG = {
  triggerLabel: 'trigger',
  processedLabel: 'archived',
  docId: 'doc',
  folderId: 'folder',
}
const marker = (id) => `------------------------------[THREAD:${id}]`

function loadCodeGs(globals) {
  const context = vm.createContext({
    console: { log: () => {}, error: () => {} },
    Logger: { log: () => {} },
    ...globals,
  })
  vm.runInContext(fs.readFileSync(CODE_GS, 'utf8'), context, {
    filename: CODE_GS,
  })
  return context
}

function makeLock(held) {
  const lock = {
    tryCalls: 0,
    releases: 0,
    tryLock: () => {
      lock.tryCalls++
      return !held
    },
    releaseLock: () => {
      lock.releases++
    },
  }
  return lock
}

describe('script lock in code.gs', () => {
  const setup = (held, configs = [CONFIG]) => {
    const lock = makeLock(held)
    const labelLookups = []
    const context = loadCodeGs({
      LockService: { getScriptLock: () => lock },
      getProcessConfig: () => configs,
      GmailApp: {
        getUserLabelByName: (name) => {
          labelLookups.push(name)
          return null
        },
      },
    })
    return { lock, labelLookups, context }
  }

  test('a held lock stops storeEmailsAndAttachments without changing anything', () => {
    const { lock, labelLookups, context } = setup(true)
    context.storeEmailsAndAttachments()
    expect(labelLookups).toEqual([])
    expect(lock.releases).toBe(0)
  })

  test('the lock is released after a successful run', () => {
    const { lock, labelLookups, context } = setup(false)
    context.storeEmailsAndAttachments()
    expect(labelLookups.length).toBeGreaterThan(0)
    expect(lock.releases).toBe(1)
  })

  test('the lock is released after an error', () => {
    const lock = makeLock(false)
    const context = loadCodeGs({
      LockService: { getScriptLock: () => lock },
      getProcessConfig: () => {
        throw new Error('config failed')
      },
    })
    expect(() => context.storeEmailsAndAttachments()).toThrow('config failed')
    expect(lock.releases).toBe(1)
  })

  test('a rebuild with the lock held changes nothing', () => {
    const { lock, labelLookups, context } = setup(true)
    context.rebuildAllDocs()
    context.rebuildDoc(CONFIG)
    expect(labelLookups).toEqual([])
    expect(lock.releases).toBe(0)
  })

  test('rebuildAllDocs takes the lock once, so the nested rebuildDoc does not block or release it', () => {
    const { lock, labelLookups, context } = setup(false, [CONFIG, CONFIG])
    context.rebuildAllDocs()
    expect(labelLookups.length).toBe(4)
    expect(lock.tryCalls).toBe(1)
    expect(lock.releases).toBe(1)
  })
})

describe('findRenamedCopy lists the folder once', () => {
  const makeFolder = (names) => {
    const folder = {
      listings: 0,
      files: names.map((n) => ({
        getName: () => n,
        getSize: () => 3,
        getBlob: () => ({ getBytes: () => Buffer.from('abc') }),
      })),
      getFiles: () => {
        folder.listings++
        let i = 0
        const items = folder.files.slice()
        return { hasNext: () => i < items.length, next: () => items[i++] }
      },
    }
    return folder
  }
  const blob = () => createBlob(Buffer.from('abc'), 'image001.png')
  const codeGs = () =>
    loadCodeGs({ Utilities: global.Utilities }).findRenamedCopy
  const indexJs = () => (f, n, b, idx) =>
    core.findRenamedCopy(f, n, b, getFileHash, idx)

  describe.each([
    ['code.gs', codeGs],
    ['src/index.js', indexJs],
  ])('%s', (_name, load) => {
    test('several conflicts list the folder once', () => {
      const find = load()
      const folder = makeFolder(['other.txt'])
      const index = { files: null }
      find(folder, 'image001.png', blob(), index)
      find(folder, 'image001.png', blob(), index)
      find(folder, 'image001.png', blob(), index)
      expect(folder.listings).toBe(1)
    })

    test('a file saved earlier in the run is found', () => {
      const find = load()
      const folder = makeFolder(['other.txt'])
      const index = { files: null }
      expect(find(folder, 'image001.png', blob(), index)).toBeNull()
      const saved = makeFolder(['image001_120000.png']).files[0]
      index.files.push(saved)
      expect(find(folder, 'image001.png', blob(), index)).toBe(saved)
      expect(folder.listings).toBe(1)
    })

    test('without an index it still lists and matches', () => {
      const find = load()
      const folder = makeFolder(['image001_120000.png'])
      expect(find(folder, 'image001.png', blob())).toBe(folder.files[0])
    })
  })
})

describe('rollback of an insert that takes effect and then throws', () => {
  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {})
    jest.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => jest.restoreAllMocks())
  const makeDoc = (throwOnInsert) => {
    let paragraphs = []
    let inserts = 0
    const wrap = (text) => {
      const para = {
        text,
        getText: () => para.text,
        setText: (t) => {
          para.text = t
        },
        setHeading: () => {},
        setAttributes: () => {},
        getType: () => 'PARAGRAPH',
        asParagraph: () => para,
        removeFromParent: () => {
          paragraphs = paragraphs.filter((p) => p !== para)
        },
      }
      return para
    }
    return {
      texts: () => paragraphs.map((p) => p.text),
      body: {
        insertParagraph: (index, text) => {
          inserts++
          paragraphs.splice(index, 0, wrap(text))
          if (inserts === throwOnInsert) throw new Error('insert took effect')
          return paragraphs[index]
        },
        removeChild: (p) => p.removeFromParent(),
        getParagraphs: () => paragraphs.slice(),
        getChild: (i) => paragraphs[i],
        getNumChildren: () => paragraphs.length,
        findText: (text) => paragraphs.find((p) => p.text.includes(text)),
      },
    }
  }
  const makeThread = () => ({
    getId: () => 't1',
    getLastMessageDate: () => new Date(2020, 0, 1),
    getMessages: () => [
      {
        getSubject: () => 'Hello',
        getPlainBody: () => 'body',
        getDate: () => new Date(2020, 0, 1),
        getAttachments: () => [],
      },
    ],
  })
  const makeLabels = (thread) => {
    let threads = [thread]
    return {
      trigger: {
        getThreads: () => threads,
        addToThread: () => {},
        removeFromThread: () => {
          threads = []
        },
        count: () => threads.length,
      },
      archived: { addToThread: () => {} },
    }
  }
  const services = (doc, labels) => ({
    Date,
    console: { log: () => {}, error: () => {} },
    Logger: { log: () => {} },
    Utilities: { ...global.Utilities, sleep: () => {} },
    Session: global.Session,
    GmailApp: {
      getUserLabelByName: (n) =>
        n === 'trigger' ? labels.trigger : labels.archived,
    },
    DocumentApp: {
      ElementType: { PARAGRAPH: 'PARAGRAPH' },
      ParagraphHeading: { HEADING_3: 'HEADING_3' },
      openById: () => ({ getBody: () => doc.body }),
    },
    DriveApp: { getFolderById: () => ({}) },
  })

  describe.each([2, 3])('insert number %i throws after taking effect', (n) => {
    test('code.gs leaves no stray line and keeps the thread labelled', () => {
      const doc = makeDoc(n)
      const labels = makeLabels(makeThread())
      const context = loadCodeGs({
        ...services(doc, labels),
        getProcessConfig: () => [CONFIG],
      })
      context.storeEmailsAndAttachments()
      expect(doc.texts()).toEqual([])
      expect(labels.trigger.count()).toBe(1)
    })

    test('src/index.js leaves no stray line and keeps the thread labelled', () => {
      const doc = makeDoc(n)
      const labels = makeLabels(makeThread())
      core.processLabelGroup(
        CONFIG,
        services(doc, labels),
        {
          getCleanBody,
          getFileHash,
          removeExistingThreadFromDoc: core.removeExistingThread,
        },
        undefined
      )
      expect(doc.texts()).toEqual([])
      expect(labels.trigger.count()).toBe(1)
    })
  })

  test('marker of a quoted :READY line in a mail is left alone by renameThreadMarker', () => {
    const doc = makeDoc(0)
    doc.body.insertParagraph(0, marker('x:READY'))
    doc.body.insertParagraph(0, 'quoted ' + marker('x:READY') + ' in a mail')
    const context = loadCodeGs({
      DocumentApp: { ElementType: { PARAGRAPH: 'PARAGRAPH' } },
    })
    context.renameThreadMarker(doc.body, 'x:READY', 'x')
    expect(doc.texts()).toEqual([
      'quoted ' + marker('x:READY') + ' in a mail',
      marker('x'),
    ])
  })

  test('a body that is another thread marker is indented, so a failed insert leaves nothing', () => {
    const doc = makeDoc(4)
    const thread = makeThread()
    const msg = thread.getMessages()[0]
    msg.getPlainBody = () => marker('other')
    const labels = makeLabels({ ...thread, getMessages: () => [msg] })
    const context = loadCodeGs({
      ...services(doc, labels),
      getProcessConfig: () => [CONFIG],
    })
    context.storeEmailsAndAttachments()
    expect(doc.texts()).toEqual([])
  })

  test('a re-labelled thread whose body is its own marker keeps every message', () => {
    const doc = makeDoc(0)
    const thread = makeThread()
    const msg = thread.getMessages()[0]
    msg.getPlainBody = () => marker('t1')
    const labels = makeLabels({ ...thread, getMessages: () => [msg] })
    const context = loadCodeGs({
      ...services(doc, labels),
      getProcessConfig: () => [CONFIG],
    })
    doc.body.insertParagraph(0, marker('t1'))
    context.storeEmailsAndAttachments()
    expect(doc.texts()).toContain(' ' + marker('t1'))
    expect(doc.texts().filter((t) => t === marker('t1'))).toHaveLength(1)
    expect(doc.texts()).toContain('Subject: Hello')
  })

  test('indentMarkerLines indents only whole marker lines', () => {
    const context = loadCodeGs({})
    expect(context.indentMarkerLines('a\n' + marker('x') + '\nb')).toBe(
      'a\n ' + marker('x') + '\nb'
    )
    expect(context.indentMarkerLines('see ' + marker('x'))).toBe(
      'see ' + marker('x')
    )
  })
})
