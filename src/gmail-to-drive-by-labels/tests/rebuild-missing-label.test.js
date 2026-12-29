// A rebuild that has nothing to restore from must not erase the Doc, checked
// against the deployed code.gs and the extracted src/index.js alike.
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const core = require('../src/index.js')

const CODE_GS = path.resolve(__dirname, '../code.gs')
const FIRST = {
  triggerLabel: 'first',
  processedLabel: 'first-archived',
  docId: 'doc-1',
  folderId: 'folder-1',
}
const SECOND = {
  triggerLabel: 'second',
  processedLabel: 'second-archived',
  docId: 'doc-2',
  folderId: 'folder-2',
}
const FIRST_STATE = 'rebuild_state_first'

function createLabel(...ids) {
  let threads = ids
  return {
    getThreads: (start = 0, max = 500) => threads.slice(start, start + max),
    addToThread: (thread) => threads.push(thread),
    removeFromThread: (thread) => {
      threads = threads.filter((t) => t !== thread)
    },
    ids: () => threads.slice(),
  }
}

/** Two configurations, each with a filled Doc and archived threads. */
function createWorld() {
  const world = {
    configs: [FIRST, SECOND],
    labels: {
      first: createLabel(),
      'first-archived': createLabel('a', 'b'),
      second: createLabel(),
      'second-archived': createLabel('z'),
    },
    docs: { 'doc-1': 'saved text 1', 'doc-2': 'saved text 2' },
    images: {},
    opened: [],
    cleared: [],
    props: {},
    logs: [],
    errors: [],
    logged: [], // through Logger, which only code.gs uses here
  }
  const consoleMock = {
    log: (...args) => world.logs.push(args.join(' ')),
    error: (...args) => world.errors.push(args.join(' ')),
  }
  world.globals = {
    console: consoleMock,
    Logger: { log: (text) => world.logged.push(text) },
    GmailApp: { getUserLabelByName: (name) => world.labels[name] || null },
    DocumentApp: {
      openById: (id) => {
        world.opened.push(id)
        return {
          getBody: () => ({
            getText: () => world.docs[id],
            getImages: () => world.images[id] || [],
            setText: (text) => {
              world.cleared.push(id)
              world.docs[id] = text
            },
          }),
        }
      },
    },
    PropertiesService: {
      getUserProperties: () => ({
        getProperty: (key) => world.props[key] ?? null,
        setProperty: (key, value) => {
          world.props[key] = value
        },
        deleteProperty: (key) => {
          delete world.props[key]
        },
      }),
    },
  }
  jest.spyOn(console, 'log').mockImplementation(consoleMock.log)
  jest.spyOn(console, 'error').mockImplementation(consoleMock.error)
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

const codeGs = {
  rebuildDoc: (world, config) => loadCodeGs(world).rebuildDoc(config),
  rebuildAllDocs: (world) => loadCodeGs(world).rebuildAllDocs(),
}
const indexJs = {
  rebuildDoc: (world, config) => core.rebuildDoc(config, world.globals),
  rebuildAllDocs: (world) =>
    core.rebuildAllDocs(world.configs, (config) =>
      core.rebuildDoc(config, world.globals)
    ),
}

afterEach(() => jest.restoreAllMocks())

describe.each([
  ['code.gs', codeGs],
  ['src/index.js', indexJs],
])('rebuild with nothing to restore from in %s', (_name, script) => {
  const READY = /preparation complete/i
  const summary = (world) =>
    world.logs
      .concat(world.errors)
      .filter((line) => line.startsWith('[rebuildAllDocs]'))
      .join('\n')

  test('rebuildDoc changes nothing and logs how to fix the label', () => {
    const world = createWorld()
    delete world.labels['first-archived']

    script.rebuildDoc(world, FIRST)

    expect(world.opened).toEqual([])
    expect(world.docs['doc-1']).toBe('saved text 1')
    expect(world.labels.first.ids()).toEqual([])
    expect(world.props).toEqual({})
    expect(world.errors).toEqual([
      expect.stringMatching(/first-archived.*processedLabel.*rebuildAllDocs/s),
    ])
    expect(world.logs.join('\n')).not.toMatch(/rebuild complete/i)
  })

  test('rebuildAllDocs rebuilds the others and reports the skipped one', () => {
    const world = createWorld()
    delete world.labels['first-archived']

    script.rebuildAllDocs(world)

    expect(world.docs).toEqual({ 'doc-1': 'saved text 1', 'doc-2': '' })
    expect(world.labels.second.ids()).toEqual(['z'])
    expect(world.props).toEqual({})
    expect(summary(world)).not.toMatch(READY)
    expect(summary(world)).toMatch(/not ready.*: first$/m)
  })

  test('rebuildAllDocs reports every skipped configuration', () => {
    const world = createWorld()
    delete world.labels['first-archived']
    delete world.labels['second-archived']

    script.rebuildAllDocs(world)

    expect(world.opened).toEqual([])
    expect(summary(world)).toMatch(/not ready.*: first, second$/m)
  })

  test('a label lost after the Doc was cleared keeps the state, and a later run continues', () => {
    const world = createWorld()
    world.configs = [{ ...FIRST, batchSize: 1 }]
    script.rebuildAllDocs(world)
    const saved = world.props[FIRST_STATE]
    expect(JSON.parse(saved).phase).toBe('move_emails')
    const archived = world.labels['first-archived']
    delete world.labels['first-archived']

    script.rebuildAllDocs(world)

    expect(world.props).toEqual({ [FIRST_STATE]: saved })
    expect(world.labels.first.ids()).toEqual(['a'])
    expect(summary(world)).not.toMatch(READY)

    world.labels['first-archived'] = archived
    script.rebuildAllDocs(world)

    expect(world.labels.first.ids()).toEqual(['a', 'b'])
    expect(world.props).toEqual({})
    expect(world.opened).toEqual(['doc-1']) // not cleared a second time
    expect(summary(world)).toMatch(READY)
  })

  test.each([
    ['the trigger label', ['first'], ['first']],
    [
      'both labels',
      ['first', 'first-archived'],
      ['trigger label: first', 'archive label: first-archived'],
    ],
  ])(
    'without %s the configuration is skipped, not ready, and each missing label is named',
    (_labels, missing, named) => {
      const world = createWorld()
      missing.forEach((name) => delete world.labels[name])
      world.props[FIRST_STATE] = '{"phase":"move_emails","processedCount":1}'
      const before = { ...world.props }

      script.rebuildAllDocs(world)

      expect(world.docs).toEqual({ 'doc-1': 'saved text 1', 'doc-2': '' })
      expect(world.props).toEqual(before)
      named.forEach((text) => expect(world.errors[0]).toContain(text))
      expect(summary(world)).not.toMatch(READY)
      expect(summary(world)).toMatch(/not ready.*: first$/m)
    }
  )

  test('only the missing label is named', () => {
    const world = createWorld()
    delete world.labels.first

    script.rebuildDoc(world, FIRST)

    expect(world.errors).toHaveLength(1)
    expect(world.errors[0]).not.toContain('first-archived')
  })

  test('a Gmail read failure on the archive label is handled like a clearing failure', () => {
    const world = createWorld()
    world.labels['first-archived'].getThreads = () => {
      throw new Error('Gmail unavailable')
    }

    // code.gs rethrows clearing failures with context; src/index.js reports
    // false so the caller retries. Either way the Doc is left untouched.
    try {
      script.rebuildDoc(world, FIRST)
    } catch (e) {
      expect(e.message).toMatch(/failed to clear document doc-1.*Gmail/)
    }

    expect(world.cleared).toEqual([])
    expect(world.docs['doc-1']).toBe('saved text 1')
    expect(world.props).toEqual({})
    expect(world.errors.join('\n')).toMatch(/Error clearing document.*Gmail/)
  })

  describe('when the archive label exists but has no threads', () => {
    const emptyArchive = () => {
      const world = createWorld()
      world.labels['first-archived'] = createLabel()
      return world
    }

    test('a Doc with text is not cleared, and the log says why and how to clear it', () => {
      const world = emptyArchive()

      script.rebuildAllDocs(world)

      expect(world.docs).toEqual({ 'doc-1': 'saved text 1', 'doc-2': '' })
      expect(world.props).toEqual({})
      expect(world.errors[0]).toMatch(
        /first-archived.*no emails.*not empty.*clear the Doc on purpose.*by hand/s
      )
      expect(summary(world)).not.toMatch(READY)
      expect(summary(world)).toMatch(/not ready.*: first$/m)
    })

    test('a Doc that holds only an image is not cleared', () => {
      const world = emptyArchive()
      world.docs['doc-1'] = ''
      world.images['doc-1'] = [{}]

      script.rebuildDoc(world, FIRST)

      expect(world.cleared).toEqual([])
      expect(world.errors).toHaveLength(1)
    })

    test.each([
      ['empty', ''],
      ['blank', ' \n\n'],
    ])('an %s Doc is cleared and the rebuild completes', (_kind, text) => {
      const world = emptyArchive()
      world.configs = [FIRST]
      world.docs['doc-1'] = text

      script.rebuildAllDocs(world)

      expect(world.cleared).toEqual(['doc-1'])
      expect(world.props).toEqual({})
      expect(world.errors).toEqual([])
      expect(summary(world)).toMatch(READY)
    })

    test('a rebuild already past the clearing step completes', () => {
      const world = emptyArchive()
      world.configs = [FIRST]
      world.props[FIRST_STATE] = '{"phase":"move_emails","processedCount":1}'

      script.rebuildAllDocs(world)

      expect(world.docs['doc-1']).toBe('saved text 1')
      expect(world.props).toEqual({})
      expect(world.errors).toEqual([])
      expect(summary(world)).toMatch(READY)
    })
  })

  test.each([
    ['is missing', (world) => delete world.labels['first-archived']],
    [
      'has no threads',
      (world) => {
        world.labels['first-archived'] = createLabel()
      },
    ],
  ])(
    'with a shared Doc, the message for a label that %s speaks only for that configuration',
    (_state, breakLabel) => {
      const world = createWorld()
      world.configs = [FIRST, { ...SECOND, docId: 'doc-1' }]
      breakLabel(world)

      script.rebuildAllDocs(world)

      expect(world.docs['doc-1']).toBe('') // cleared for the second one
      expect(world.errors[0]).toContain(
        'nothing was changed for this configuration'
      )
      expect(world.errors[0]).toContain('The rebuild of first was skipped')
    }
  )

  test('each thread gets the trigger label before it loses the archive label', () => {
    const world = createWorld()
    const { first, 'first-archived': archived } = world.labels
    first.addToThread = () => {
      throw new Error('label add failed')
    }

    expect(() => script.rebuildDoc(world, FIRST)).toThrow('label add failed')

    expect(archived.ids()).toEqual(['a', 'b'])
  })
})

test.each([
  ['a missing label', (world) => delete world.labels['first-archived']],
  [
    'an empty archive label',
    (world) => {
      world.labels['first-archived'] = createLabel()
    },
  ],
])('code.gs also writes the reason for %s to Logger', (_reason, breakLabel) => {
  const world = createWorld()
  breakLabel(world)

  codeGs.rebuildDoc(world, FIRST)

  expect(world.logged).toEqual([
    expect.stringContaining('The rebuild of first was skipped'),
  ])
  expect(world.errors).toEqual(['[rebuildDoc] ' + world.logged[0]])
})
