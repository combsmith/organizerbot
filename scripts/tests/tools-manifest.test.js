'use strict'

const fs = require('fs')
const os = require('os')
const path = require('path')
const Ajv = require('ajv')
const manifest = require('../../tools.json')
const schema = require('../../tools.schema.json')
const {
  configToFormValues,
  toolCatalogFromManifest,
} = require('../../src/deploy/index')
const {
  renderSettingsTable,
  replaceSettingsTable,
  updateReadmes,
} = require('../update-settings-tables')

const REPO_ROOT = path.join(__dirname, '..', '..')
const read = (...parts) =>
  fs.readFileSync(path.join(REPO_ROOT, ...parts), 'utf8')
const clone = (value) => JSON.parse(JSON.stringify(value))

const validate = new Ajv({ allErrors: true, allowUnionTypes: true }).compile(
  schema
)
const TOOL_IDS = manifest.tools.map((tool) => tool.id)

/** The setup.gs source the setup page writes for a tool. */
function generatedSetup(triggerFn) {
  const [source] = /^( *)function buildSetupSource\([\s\S]*?\n\1\}\n/m.exec(
    read('deploy', 'index.html')
  )
  return new Function(`${source}\nreturn buildSetupSource`)()(triggerFn)
}

/** Everything in a tool's entry that does not match the code in src/. */
function findMismatches(tool) {
  const problems = []
  const readSource = (file) => {
    const parts = ['src', tool.id, file]
    if (fs.existsSync(path.join(REPO_ROOT, ...parts))) return read(...parts)
    problems.push(`missing file ${file}`)
    return ''
  }
  const sources = tool.files.map(readSource).join('\n')
  if (tool.manifest.file) readSource(tool.manifest.file)
  if (tool.safety) {
    if (!tool.files.includes('safety.gs')) problems.push('no safety.gs listed')
    for (const file of tool.safety.files) {
      const parts = ['src', 'safety', 'optional', tool.id, file]
      if (!fs.existsSync(path.join(REPO_ROOT, ...parts))) {
        problems.push(`missing safety file ${file}`)
      }
    }
  }
  if (!tool.install.instructions.includes(`\`${tool.install.function}\``)) {
    problems.push('install instructions do not name the function')
  }
  if (
    tool.stop.function &&
    !tool.stop.instructions.includes(`\`${tool.stop.function}\``)
  ) {
    problems.push('stop instructions do not name the function')
  }

  const expectFunction = (name, source) => {
    if (!new RegExp(`^function ${name}\\s*\\(`, 'm').test(source)) {
      problems.push(`missing function ${name}`)
    }
  }
  expectFunction(tool.run.function, sources)
  expectFunction(
    tool.install.function,
    tool.install.generated ? generatedSetup(tool.run.function) : sources
  )
  if (tool.stop.function) expectFunction(tool.stop.function, sources)

  if (!sources.includes(`// @version ${tool.version}\n`)) {
    problems.push(`version is not ${tool.version}`)
  }
  for (const { key } of tool.settings) {
    if (!new RegExp(`\\b${key}\\b`).test(sources)) {
      problems.push(`unused setting ${key}`)
    }
  }
  return problems
}

describe('tools.json format', () => {
  test('matches the schema', () => {
    validate(manifest)
    expect(validate.errors).toBeNull()
  })

  test('lists exactly the tools on the setup page, once each', () => {
    expect(TOOL_IDS).toEqual(['gmail-to-drive-by-labels', 'calendar-to-sheets'])
  })

  test('can describe several files, an own manifest and Script Properties', () => {
    const tool = {
      ...clone(manifest.tools[0]),
      files: ['code.gs', 'config.gs', 'retention-logic.gs'],
      manifest: { file: 'appsscript.json' },
      install: { function: 'setupTriggers', instructions: 'Run it.' },
      stop: { function: 'stopAllTriggers', instructions: 'Run it.' },
      safety: { files: ['safety-sheet.gs', 'appsscript.json'] },
      settings: [
        {
          key: 'GEMINI_API_KEY',
          store: 'scriptProperty',
          importance: 'required',
          default: null,
          description: 'Your key.',
        },
        {
          key: 'GEMINI_MODELS',
          store: 'scriptProperty',
          importance: 'recommended',
          default: ['model-a', 'model-b'],
          description: 'Models to try, in order.',
        },
      ],
    }
    validate({ tools: [tool] })
    expect(validate.errors).toBeNull()
    expect(toolCatalogFromManifest({ tools: [tool] })).toHaveLength(1)
  })

  test.each([
    ['a missing field', (t) => delete t.risk],
    ['an unknown field', (t) => (t.extra = true)],
    ['no files', (t) => (t.files = [])],
    ['a path outside the tool folder', (t) => (t.files = ['../code.gs'])],
    [
      'a shipped starting settings file',
      (t) => t.files.push('safety-settings.gs'),
    ],
    ['an incomplete summary', (t) => delete t.touches.sends],
    ['a safety entry without files', (t) => (t.safety = { files: [] })],
    ['an unsafe safety file', (t) => (t.safety = { files: ['../a.gs'] })],
    ['an unknown risk level', (t) => (t.risk.level = 'none')],
    ['an unknown importance', (t) => (t.settings[0].importance = 'maybe')],
    ['a setting without a default', (t) => delete t.settings[0].default],
    ['a required setting with a default', (t) => (t.settings[0].default = 'x')],
    ['a bad function name', (t) => (t.run.function = 'a b')],
    ['a fixed time zone', (t) => (t.manifest.timeZone = 'Etc/UTC')],
    ['a multi-line text', (t) => (t.successCheck = 'one\ntwo')],
  ])('rejects %s', (_, change) => {
    const changed = clone(manifest)
    change(changed.tools[0])
    expect(validate(changed)).toBe(false)
  })
})

describe('tools.json against the code', () => {
  test.each(manifest.tools.map((tool) => [tool.id, tool]))(
    '%s matches src/',
    (_, tool) => expect(findMismatches(tool)).toEqual([])
  )

  test('reports files, functions, versions and settings that do not exist', () => {
    const tool = clone(manifest.tools[0])
    tool.files.push('nope.gs')
    tool.manifest = { file: 'appsscript.json' }
    tool.run.function = 'noRun'
    tool.install = { function: 'noInstall', instructions: 'x' }
    tool.stop.function = 'noStop'
    tool.safety = { files: ['safety-sheet.gs'] }
    tool.version = '0.0.0'
    tool.settings[0].key = 'noSetting'
    expect(findMismatches(tool)).toEqual([
      'missing file nope.gs',
      'missing file appsscript.json',
      'no safety.gs listed',
      'missing safety file safety-sheet.gs',
      'install instructions do not name the function',
      'stop instructions do not name the function',
      'missing function noRun',
      'missing function noInstall',
      'missing function noStop',
      'version is not 0.0.0',
      'unused setting noSetting',
    ])
  })

  test.each(manifest.tools.map((tool) => [tool.id, tool]))(
    '%s has the Apps Script manifest the page writes',
    (_, tool) => {
      expect(tool.manifest).toEqual({
        dependencies: {},
        exceptionLogging: 'STACKDRIVER',
        runtimeVersion: 'V8',
        executionApi: { access: 'MYSELF' },
      })
    }
  )

  test.each(manifest.tools.map((tool) => [tool.id, tool]))(
    'the Configure form of %s has the same settings and defaults',
    (id, tool) => {
      const defaults = Object.fromEntries(
        tool.settings.map((s) => [s.key, String(s.default ?? '')])
      )
      const form = configToFormValues(id, {})
      expect(defaults).toMatchObject(form)
      const notOnForm = tool.settings.filter((s) => !(s.key in form))
      expect(notOnForm.map((s) => s.importance)).not.toContain('required')
    }
  )

  test('batchSize falls back to the listed default', () => {
    const code = read('src', 'gmail-to-drive-by-labels', 'code.gs')
    const [source] = /function getBatchSize\([\s\S]*?\n\}/.exec(code)
    const getBatchSize = new Function(`${source}\nreturn getBatchSize`)()
    const setting = manifest.tools[0].settings.find(
      (s) => s.key === 'batchSize'
    )
    expect(getBatchSize({})).toBe(setting.default)
  })
})

describe('README settings tables', () => {
  test.each(manifest.tools.map((tool) => [tool.id, tool]))(
    '%s is up to date (run: node scripts/update-settings-tables.js)',
    (id, tool) => {
      const readme = read('src', id, 'README.md')
      expect(replaceSettingsTable(readme, tool)).toBe(readme)
    }
  )

  test('renders every kind of setting as an aligned table', () => {
    const setting = (key, store, importance, value, description) => ({
      key,
      store,
      importance,
      default: value,
      description,
    })
    expect(
      renderSettingsTable([
        setting('a', 'config', 'required', null, 'Either x|y.'),
        setting('B', 'scriptProperty', 'optional', ['m', 'n'], 'Models.'),
        setting('c', 'config', 'recommended', false, 'Flag.'),
        setting('d', 'config', 'optional', '', 'Text.'),
      ])
    ).toBe(
      [
        '| Setting | Needed      | Default | Set in          | What it does |',
        '| ------- | ----------- | ------- | --------------- | ------------ |',
        '| `a`     | Required    | None    | `config.gs`     | Either x\\|y. |',
        '| `B`     | Optional    | `m,n`   | Script Property | Models.      |',
        '| `c`     | Recommended | `false` | `config.gs`     | Flag.        |',
        '| `d`     | Optional    | Empty   | `config.gs`     | Text.        |',
      ].join('\n')
    )
  })

  test('a README without the markers is an error', () => {
    expect(() => replaceSettingsTable('# Tool', manifest.tools[0])).toThrow(
      'gmail-to-drive-by-labels'
    )
  })

  test('rewrites an outdated table and nothing else', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-tables-'))
    try {
      for (const { id } of manifest.tools) {
        const folder = path.join(root, 'src', id)
        fs.mkdirSync(folder, { recursive: true })
        fs.writeFileSync(
          path.join(folder, 'README.md'),
          read('src', id, 'README.md').replace('| Required ', '| Changed  ')
        )
      }
      updateReadmes(manifest, root)
      for (const id of TOOL_IDS) {
        expect(
          fs.readFileSync(path.join(root, 'src', id, 'README.md'), 'utf8')
        ).toBe(read('src', id, 'README.md'))
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
