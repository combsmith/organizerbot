// Behaviour of a run when something fails part-way and is retried, checked
// against the deployed code.gs and the extracted src/index.js alike.
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const core = require('../src/index.js')
const { getCleanBody, getFileHash } = require('../../gas-utils')
const { createBlob } = require('../../../test-utils/mocks')

const CODE_GS = path.resolve(__dirname, '../code.gs')
const MINUTE = 60 * 1000
const DAY = 24 * 60 * MINUTE
const CONFIG = {
  triggerLabel: 'trigger',
  processedLabel: 'archived',
  docId: 'doc',
  folderId: 'folder',
}

function createLabel() {
  let threads = []
  const label = {
    failAdd: false,
    failRemove: false,
    getThreads: (start = 0, max = 500) => threads.slice(start, start + max),
    addToThread: (thread) => {
      if (label.failAdd) throw new Error('label add failed')
      if (!threads.includes(thread)) threads.push(thread)
    },
    removeFromThread: (thread) => {
      if (label.failRemove) throw new Error('label remove failed')
      threads = threads.filter((t) => t !== thread)
    },
    ids: () => threads.map((t) => t.getId()),
  }
  return label
}

function createDoc() {
  let paragraphs = []
  const doc = { failInsertAt: null, failRemoveAt: null, inserts: 0, removes: 0 }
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
        doc.removes++
        if (doc.failRemoveAt === doc.removes) throw new Error('remove failed')
        paragraphs = paragraphs.filter((p) => p !== para)
      },
    }
    return para
  }
  doc.body = {
    insertParagraph: (index, text) => {
      doc.inserts++
      if (doc.failInsertAt === doc.inserts) throw new Error('insert failed')
      const para = wrap(text)
      paragraphs.splice(index, 0, para)
      return para
    },
    removeChild: (para) => para.removeFromParent(),
    getChild: (i) => paragraphs[i],
    getNumChildren: () => paragraphs.length,
    getParagraphs: () => paragraphs.slice(),
    findText: (text) => paragraphs.find((p) => p.text.includes(text)) || null,
  }
  doc.texts = () => paragraphs.map((p) => p.text)
  return doc
}

function createFolder() {
  const files = []
  const folder = {
    files,
    getFilesByName: (name) => iterator(files.filter((f) => f.name === name)),
    getFiles: () => iterator(files.slice()),
    createFile: (blob) => {
      const bytes = Buffer.from(blob.getBytes())
      const file = {
        name: blob.getName(),
        getName: () => file.name,
        getSize: () => bytes.length,
        getBlob: () => ({ getBytes: () => bytes }),
      }
      files.push(file)
      return file
    },
    names: () => files.map((f) => f.name),
  }
  return folder
}

function iterator(items) {
  let i = 0
  return { hasNext: () => i < items.length, next: () => items[i++] }
}

function attachment(name, content) {
  const blob = createBlob(Buffer.from(content), name)
  return { getName: () => name, copyBlob: () => blob.copyBlob() }
}

/** Thread whose messages are listed in the given order (not sorted). */
function createThread(id, day, messageSpecs) {
  const thread = {
    failRead: false,
    getId: () => id,
    getLastMessageDate: () => new Date(Date.UTC(2020, 0, 1) + day * DAY),
    getMessages: () =>
      messageSpecs.map((spec, i) => ({
        getSubject: () => spec.subject,
        getPlainBody: () => {
          if (thread.failRead && i === spec.failIndex) {
            throw new Error('cannot read message')
          }
          return spec.body || 'body of ' + spec.subject
        },
        getDate: () => new Date(Date.UTC(2020, 0, 1) + (day + spec.hour) * DAY),
        getAttachments: () => spec.attachments || [],
      })),
  }
  return thread
}

function createWorld(configs = [CONFIG]) {
  const clock = { now: Date.UTC(2021, 0, 1) }
  const world = { clock, groups: {} }
  configs.forEach((config) => {
    world.groups[config.triggerLabel] = {
      trigger: createLabel(),
      archived: createLabel(),
      doc: createDoc(),
      folder: createFolder(),
    }
  })
  const find = (name) => {
    for (const [key, group] of Object.entries(world.groups)) {
      if (key === name) return group.trigger
      if (configs.find((c) => c.triggerLabel === key).processedLabel === name)
        return group.archived
    }
    return null
  }
  class FakeDate extends Date {
    constructor(...args) {
      super(...(args.length ? args : [clock.now]))
    }
  }
  world.globals = {
    Date: FakeDate,
    console: { log: () => {}, error: () => {} },
    Logger: { log: () => {} },
    Utilities: {
      ...global.Utilities,
      formatDate: () => '_120000',
    },
    Session: global.Session,
    GmailApp: { getUserLabelByName: find },
    DocumentApp: {
      ElementType: { PARAGRAPH: 'PARAGRAPH' },
      ParagraphHeading: { HEADING_3: 'HEADING_3' },
      openById: (id) => ({
        getBody: () =>
          Object.values(world.groups).find((g) => g.docId === id)?.doc.body ||
          world.groups[configs.find((c) => c.docId === id).triggerLabel].doc
            .body,
      }),
    },
    DriveApp: {
      getFolderById: (id) =>
        world.groups[configs.find((c) => c.folderId === id).triggerLabel]
          .folder,
    },
  }
  world.configs = configs
  return world
}

function loadCodeGs(world) {
  const context = vm.createContext({
    ...world.globals,
    getProcessConfig: () => world.configs,
  })
  vm.runInContext(fs.readFileSync(CODE_GS, 'utf8'), context, {
    filename: CODE_GS,
  })
  return context
}

function runCodeGs(world) {
  loadCodeGs(world).storeEmailsAndAttachments()
}

function runIndexJs(world) {
  const RealDate = global.Date
  global.Date = world.globals.Date
  try {
    core.storeEmailsAndAttachments(world.configs, (config, start) =>
      core.processLabelGroup(
        config,
        world.globals,
        {
          getCleanBody,
          getFileHash,
          removeExistingThreadFromDoc: core.removeExistingThread,
        },
        start
      )
    )
  } finally {
    global.Date = RealDate
  }
}

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {})
  jest.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => jest.restoreAllMocks())

const marker = (id) => `------------------------------[THREAD:${id}]`
const subjects = (doc) =>
  doc
    .texts()
    .filter((t) => t.startsWith('Subject: '))
    .map((t) => t.slice(9))

describe.each([
  ['code.gs', runCodeGs],
  ['src/index.js', runIndexJs],
])('%s', (_name, run) => {
  const setup = (...threads) => {
    const world = createWorld()
    const group = world.groups.trigger
    threads.forEach((t) => group.trigger.addToThread(t))
    return { world, group }
  }
  const twoMessages = (id, day) =>
    createThread(id, day, [
      { subject: `${id} newest`, hour: 2 },
      { subject: `${id} oldest`, hour: 1 },
    ])

  test('writes a thread with newest message first, markers and separators', () => {
    const { world, group } = setup(twoMessages('a', 1))

    run(world)

    const texts = group.doc.texts()
    expect(texts[0]).toBe('==============================')
    expect(subjects(group.doc)).toEqual(['a newest', 'a oldest'])
    expect(texts.filter((t) => t.includes('[THREAD:'))).toEqual([marker('a')])
    expect(texts[texts.length - 1]).toBe(marker('a'))
    expect(group.trigger.ids()).toEqual([])
    expect(group.archived.ids()).toEqual(['a'])
  })

  test('a re-labelled thread replaces its old copy and nothing else', () => {
    const { world, group } = setup(twoMessages('a', 1), twoMessages('b', 2))
    run(world)
    const other = group.doc.texts().filter((t) => t.includes('b '))

    const again = twoMessages('a', 3)
    group.trigger.addToThread(again)
    run(world)

    expect(subjects(group.doc).sort()).toEqual([
      'a newest',
      'a oldest',
      'b newest',
      'b oldest',
    ])
    expect(group.doc.texts().filter((t) => t.includes('b '))).toEqual(other)
    expect(
      group.doc.texts().filter((t) => t.includes('[THREAD:a]'))
    ).toHaveLength(1)
  })

  test('saves attachments, lists them in the Doc and renames on a name conflict', () => {
    const first = createThread('a', 1, [
      {
        subject: 'with files',
        hour: 1,
        attachments: [attachment('r.pdf', 'one'), attachment('r.pdf', 'two')],
      },
    ])
    const { world, group } = setup(first)

    run(world)

    const names = group.folder.names()
    expect(names).toHaveLength(2)
    expect(names[0]).toBe('r.pdf')
    expect(names[1]).toMatch(/^r_\d{6}\.pdf$/)
    const texts = group.doc.texts()
    expect(texts).toContain('[Attachments]:')
    expect(texts).toContain('- r.pdf')
    expect(texts).toContain('- ' + names[1])
  })

  test('removes the trigger label only after the Doc is written', () => {
    const thread = twoMessages('a', 1)
    const { world, group } = setup(thread)
    group.doc.failInsertAt = 3

    run(world)

    expect(group.trigger.ids()).toEqual(['a'])
    expect(group.archived.ids()).toEqual([])
  })

  test('adds the archived label first, so a failure keeps the trigger label', () => {
    const { world, group } = setup(twoMessages('a', 1))
    group.archived.failAdd = true

    run(world)

    expect(group.trigger.ids()).toEqual(['a'])
    expect(group.archived.ids()).toEqual([])
  })

  describe('failure followed by a successful retry leaves exactly one full copy', () => {
    const expectOneFullCopy = (group) => {
      expect(subjects(group.doc)).toEqual(['a newest', 'a oldest'])
      expect(group.doc.texts().filter((t) => t.includes('[THREAD:'))).toEqual([
        marker('a'),
      ])
      expect(
        group.doc.texts().filter((t) => t === '==============================')
      ).toHaveLength(1)
    }

    test('an unreadable message of a re-labelled thread keeps the old copy', () => {
      const { world, group } = setup(twoMessages('a', 1))
      run(world)
      const before = group.doc.texts()
      const failing = createThread('a', 1, [
        { subject: 'a newest', hour: 2 },
        { subject: 'a oldest', hour: 1, failIndex: 1 },
      ])
      failing.failRead = true
      group.trigger.addToThread(failing)

      run(world)
      expect(group.doc.texts()).toEqual(before)
      expect(group.trigger.ids()).toEqual(['a'])

      group.trigger.removeFromThread(failing)
      group.trigger.addToThread(twoMessages('a', 1))
      run(world)
      expectOneFullCopy(group)
    })

    test('an insert failure removes the partial copy', () => {
      const { world, group } = setup(twoMessages('a', 1))
      group.doc.failInsertAt = 6

      run(world)
      expect(group.doc.texts()).toEqual([])
      expect(group.trigger.ids()).toEqual(['a'])

      group.doc.failInsertAt = null
      run(world)
      expectOneFullCopy(group)
    })

    test('an insert failure on a re-labelled thread keeps the old copy', () => {
      const { world, group } = setup(twoMessages('a', 1))
      run(world)
      const before = group.doc.texts()
      group.trigger.addToThread(twoMessages('a', 1))
      group.doc.failInsertAt = group.doc.inserts + 6

      run(world)
      expect(group.doc.texts()).toEqual(before)

      group.doc.failInsertAt = null
      run(world)
      expectOneFullCopy(group)
    })

    test('a failed rollback keeps the pending marker so a retry ends with one copy', () => {
      const { world, group } = setup(twoMessages('a', 1))
      group.doc.failInsertAt = 6
      group.doc.failRemoveAt = 1

      run(world)
      expect(group.doc.texts().some((t) => t.includes(':PENDING]'))).toBe(true)

      group.doc.failInsertAt = null
      group.doc.failRemoveAt = null
      run(world)
      expectOneFullCopy(group)
    })

    test('a complete copy left by a failed finalisation survives a failed retry', () => {
      const { world, group } = setup(twoMessages('a', 1))
      const para = group.doc.body
      const realInsert = para.insertParagraph
      // fail the final setText of the first run: copy is complete but unfinalised
      let armed = true
      para.insertParagraph = (index, text) => {
        const p = realInsert(index, text)
        if (text.includes(':PENDING]')) {
          const setText = p.setText
          p.setText = (t) => {
            if (armed && t.includes('[THREAD:a]')) throw new Error('setText')
            setText(t)
          }
        }
        return p
      }

      run(world)
      expect(group.trigger.ids()).toEqual(['a'])
      expect(subjects(group.doc)).toEqual(['a newest', 'a oldest'])

      // retry fails at its first insert: the complete copy must remain
      armed = false
      group.doc.failInsertAt = group.doc.inserts + 1
      run(world)
      expect(subjects(group.doc)).toEqual(['a newest', 'a oldest'])

      group.doc.failInsertAt = null
      run(world)
      expectOneFullCopy(group)
    })

    test('a new thread skips the full-document removal scan', () => {
      const { world, group } = setup(twoMessages('a', 1))
      const spy = jest.spyOn(group.doc.body, 'getChild')
      run(world)
      // only the pending-copy clearing may traverse; nothing for a missing finalized copy
      const callsNew = spy.mock.calls.length
      expect(callsNew).toBe(0)
    })

    test('a removal failure while swapping out the old copy is repaired', () => {
      const { world, group } = setup(twoMessages('a', 1))
      run(world)
      group.trigger.addToThread(twoMessages('a', 1))
      group.doc.failRemoveAt = group.doc.removes + 2

      run(world)
      expect(group.trigger.ids()).toEqual(['a'])

      group.doc.failRemoveAt = null
      run(world)
      expectOneFullCopy(group)
    })
  })

  test('a retry does not save another copy of a renamed attachment', () => {
    const make = () =>
      createThread('a', 1, [
        {
          subject: 's',
          hour: 1,
          attachments: [attachment('r.pdf', 'one'), attachment('r.pdf', 'two')],
        },
      ])
    const { world, group } = setup(make())
    run(world)
    for (let i = 0; i < 3; i++) {
      group.trigger.addToThread(make())
      run(world)
    }

    expect(group.folder.names()).toHaveLength(2)
  })

  test('a renamed copy is reused only when its content matches', () => {
    const { world, group } = setup(
      createThread('a', 1, [
        { subject: 's', hour: 1, attachments: [attachment('r.pdf', 'new')] },
      ])
    )
    // Same name and same size as the new attachment, but different content.
    group.folder.createFile(createBlob(Buffer.from('old'), 'r.pdf'))
    group.folder.createFile(createBlob(Buffer.from('zzz'), 'r_090000.pdf'))

    run(world)

    expect(group.folder.names()).toEqual([
      'r.pdf',
      'r_090000.pdf',
      'r_120000.pdf',
    ])
  })

  test('the time limit is shared across configurations', () => {
    const configs = [
      CONFIG,
      { triggerLabel: 't2', processedLabel: 'a2', docId: 'd2', folderId: 'f2' },
    ]
    const world = createWorld(configs)
    const slow = twoMessages('slow', 1)
    const getMessages = slow.getMessages
    slow.getMessages = () => {
      world.clock.now += 5 * MINUTE
      return getMessages()
    }
    world.groups.trigger.trigger.addToThread(slow)
    world.groups.t2.trigger.addToThread(twoMessages('late', 1))

    run(world)

    expect(world.groups.trigger.archived.ids()).toEqual(['slow'])
    expect(world.groups.t2.trigger.ids()).toEqual(['late'])
    expect(subjects(world.groups.t2.doc)).toEqual([])
  })

  test('mail text that quotes a marker does not delete other text', () => {
    const quoting = () =>
      createThread('a', 2, [
        { subject: 'a 3', hour: 3 },
        {
          subject: 'a 2',
          hour: 2,
          body: `see:\n${marker('a')}\n${marker('b')}\nthanks`,
        },
        { subject: 'a 1', hour: 1 },
      ])
    const { world, group } = setup(createThread('b', 1, [{ subject: 'b 1' }]))
    group.trigger.addToThread(quoting())
    run(world)
    group.trigger.addToThread(quoting())
    run(world)

    expect(subjects(group.doc)).toEqual(['a 3', 'a 2', 'a 1', 'b 1'])
    expect(
      group.doc
        .texts()
        .filter((t) => t.startsWith('------------------------------[THREAD:'))
    ).toEqual([marker('a'), marker('b')])
  })

  test('failed threads do not use a batch slot, but a run stops near the time limit', () => {
    let attempts = 0
    const threads = Array.from({ length: 6 }, (_, i) => {
      const thread = createThread(`t${i}`, i, [{ subject: `s${i}`, hour: 1 }])
      const getMessages = thread.getMessages
      thread.getMessages = () => {
        attempts++
        world.clock.now += 100 * 1000
        return getMessages()
      }
      return thread
    })
    const { world, group } = setup(...threads)
    group.archived.failAdd = true
    world.configs = [{ ...CONFIG, batchSize: 1 }]

    run(world)

    // Failures use no batch slot (batchSize is 1), yet at 100 s per thread the
    // 4 minute limit stops the run before the fourth thread is started.
    expect(attempts).toBe(3)
    expect(group.trigger.ids()).toHaveLength(6)
  })

  test('one failing configuration does not stop the next', () => {
    const configs = [
      CONFIG,
      { triggerLabel: 't2', processedLabel: 'a2', docId: 'd2', folderId: 'f2' },
    ]
    const world = createWorld(configs)
    const broken = createLabel()
    broken.getThreads = () => {
      throw new Error('cannot read threads')
    }
    world.groups.trigger.trigger = broken
    world.groups.t2.trigger.addToThread(twoMessages('z', 1))

    run(world)

    expect(subjects(world.groups.t2.doc)).toEqual(['z newest', 'z oldest'])
  })

  const TWO_CONFIGS = [
    CONFIG,
    { triggerLabel: 't2', processedLabel: 'a2', docId: 'd2', folderId: 'f2' },
  ]

  describe('the archive label does not exist', () => {
    /** Hides the archive label until createLabel succeeds. */
    const withoutArchiveLabel = (world) => {
      const { GmailApp } = world.globals
      const lookup = GmailApp.getUserLabelByName
      const state = { canCreate: false, created: false, logs: [] }
      GmailApp.getUserLabelByName = (name) =>
        name === 'archived' && !state.created ? null : lookup(name)
      GmailApp.createLabel = (name) => {
        if (!state.canCreate) throw new Error('cannot create label')
        state.created = true
        return lookup(name)
      }
      world.globals.Logger = { log: (text) => state.logs.push(text) }
      return state
    }
    const withFile = () =>
      createThread('a', 1, [
        { subject: 'a 1', hour: 1, attachments: [attachment('r.pdf', 'one')] },
      ])

    test('and cannot be created: nothing is written, saved or relabelled', () => {
      const { world, group } = setup(withFile())
      const state = withoutArchiveLabel(world)
      const openDoc = jest.spyOn(world.globals.DocumentApp, 'openById')

      run(world)

      expect(openDoc).not.toHaveBeenCalled()
      expect(group.doc.inserts).toBe(0)
      expect(group.folder.names()).toEqual([])
      expect(group.trigger.ids()).toEqual(['a'])
      expect(state.logs).toEqual([
        expect.stringMatching(/could not create label: archived.*next run/i),
      ])
    })

    test('and cannot be created: other configurations are still processed', () => {
      const world = createWorld(TWO_CONFIGS)
      withoutArchiveLabel(world)
      world.groups.trigger.trigger.addToThread(twoMessages('a', 1))
      world.groups.t2.trigger.addToThread(twoMessages('z', 1))

      run(world)

      expect(world.groups.trigger.trigger.ids()).toEqual(['a'])
      expect(subjects(world.groups.trigger.doc)).toEqual([])
      expect(world.groups.t2.archived.ids()).toEqual(['z'])
      expect(subjects(world.groups.t2.doc)).toEqual(['z newest', 'z oldest'])
    })

    test('and no thread is waiting: the label is not created', () => {
      const { world } = setup()
      const state = withoutArchiveLabel(world)
      state.canCreate = true

      run(world)

      expect(state.created).toBe(false)
    })

    test('and the trigger label is missing too: the label is not created', () => {
      const { world } = setup()
      const state = withoutArchiveLabel(world)
      state.canCreate = true
      world.globals.GmailApp.getUserLabelByName = () => null

      run(world)

      expect(state.created).toBe(false)
      expect(state.logs).toEqual(['Trigger label not found: trigger'])
    })

    test('and can be created on a later run: each waiting thread is saved once', () => {
      const { world, group } = setup(withFile(), twoMessages('b', 2))
      const state = withoutArchiveLabel(world)
      run(world)
      run(world)

      state.canCreate = true
      run(world)

      expect(subjects(group.doc)).toEqual(['b newest', 'b oldest', 'a 1'])
      expect(group.folder.names()).toEqual(['r.pdf'])
      expect(group.trigger.ids()).toEqual([])
      expect(group.archived.ids()).toEqual(['a', 'b'])
    })
  })

  describe('saving the Doc', () => {
    /** Records Doc saves and lock releases in order; saves of failId throw. */
    const recordSaves = (world, failId) => {
      const events = []
      const { DocumentApp } = world.globals
      const open = DocumentApp.openById
      DocumentApp.openById = (id) => ({
        ...open(id),
        saveAndClose: () => {
          events.push('save ' + id)
          if (id === failId) throw new Error('save failed')
        },
      })
      world.globals.LockService = {
        getScriptLock: () => ({
          tryLock: () => true,
          releaseLock: () => events.push('release'),
        }),
      }
      return events
    }
    // Only code.gs takes the script lock.
    const release = _name === 'code.gs' ? ['release'] : []

    test('happens after the writes and before the lock is released', () => {
      const { world, group } = setup(twoMessages('a', 1))
      const events = recordSaves(world)
      const { insertParagraph } = group.doc.body
      group.doc.body.insertParagraph = (index, text) => {
        if (events.at(-1) !== 'insert') events.push('insert')
        return insertParagraph(index, text)
      }

      run(world)

      expect(events).toEqual(['insert', 'save doc', ...release])
    })

    test('a failing save does not stop the next configuration', () => {
      const world = createWorld(TWO_CONFIGS)
      const events = recordSaves(world, 'doc')
      world.groups.trigger.trigger.addToThread(twoMessages('a', 1))
      world.groups.t2.trigger.addToThread(twoMessages('z', 1))

      run(world)

      expect(events).toEqual(['save doc', 'save d2', ...release])
      expect(world.groups.t2.archived.ids()).toEqual(['z'])
      expect(subjects(world.groups.t2.doc)).toEqual(['z newest', 'z oldest'])
    })

    describe('during a rebuild', () => {
      const setupRebuild = (failId) => {
        const { world, group } = setup()
        group.archived.addToThread(twoMessages('a', 1))
        const events = recordSaves(world, failId)
        group.doc.body.setText = () => events.push('clear')
        const addToThread = group.trigger.addToThread
        group.trigger.addToThread = (thread) => {
          events.push('move')
          addToThread(thread)
        }
        const props = {}
        world.globals.PropertiesService = {
          getUserProperties: () => ({
            getProperty: (key) => props[key] || null,
            setProperty: (key, value) => {
              props[key] = value
            },
            deleteProperty: (key) => delete props[key],
          }),
        }
        const rebuild = () =>
          _name === 'code.gs'
            ? loadCodeGs(world).rebuildAllDocs()
            : core.rebuildAllDocs(world.configs, (config) =>
                core.rebuildDoc(config, world.globals)
              )
        return { group, events, rebuild }
      }

      test('happens after the clear, before threads move and the lock is released', () => {
        const { group, events, rebuild } = setupRebuild()

        rebuild()

        expect(events).toEqual(['clear', 'save doc', 'move', ...release])
        expect(group.trigger.ids()).toEqual(['a'])
      })

      test('a failing save moves no threads', () => {
        const { group, events, rebuild } = setupRebuild('doc')

        // code.gs reports the failure by throwing, src/index.js by pausing.
        try {
          rebuild()
        } catch (e) {
          expect(e.message).toContain('save failed')
        }

        expect(events).toEqual(['clear', 'save doc', ...release])
        expect(group.archived.ids()).toEqual(['a'])
      })
    })
  })

  test('marker lines in subjects and attachment names are indented', () => {
    const quoted = `x\n${marker('b')}\ny`
    const { world, group } = setup(
      createThread('b', 1, [{ subject: 'b 1', hour: 1 }]),
      createThread('a', 2, [
        {
          subject: quoted,
          body: 'text',
          hour: 1,
          attachments: [
            attachment(quoted, 'one'),
            attachment(quoted, 'one'), // listed as a skipped duplicate
          ],
        },
      ])
    )

    run(world)

    // A line break inside inserted text starts a new paragraph in a real Doc.
    const lines = group.doc.texts().join('\n').split('\n')
    expect(lines.filter((l) => l === ' ' + marker('b'))).toHaveLength(3)
    expect(lines.filter((l) => l === marker('b'))).toHaveLength(1)
  })
})
