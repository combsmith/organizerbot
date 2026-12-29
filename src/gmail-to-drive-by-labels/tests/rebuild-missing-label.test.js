// A rebuild whose archive label is missing must not erase the Doc, checked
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
    opened: [],
    props: {},
    logs: [],
    errors: [],
  }
  const consoleMock = {
    log: (...args) => world.logs.push(args.join(' ')),
    error: (...args) => world.errors.push(args.join(' ')),
  }
  world.globals = {
    console: consoleMock,
    Logger: { log: () => {} },
    GmailApp: { getUserLabelByName: (name) => world.labels[name] || null },
    DocumentApp: {
      openById: (id) => {
        world.opened.push(id)
        return {
          getBody: () => ({
            setText: (text) => {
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
])('rebuild without the archive label in %s', (_name, script) => {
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

  test('an existing label without threads still clears the Doc and completes', () => {
    const world = createWorld()
    world.configs = [FIRST]
    world.labels['first-archived'] = createLabel()

    script.rebuildAllDocs(world)

    expect(world.docs['doc-1']).toBe('')
    expect(world.props).toEqual({})
    expect(world.errors).toEqual([])
    expect(summary(world)).toMatch(READY)
  })
})
