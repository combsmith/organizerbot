const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const safety = require('../index')
const sheet = require('../sheet')
const { createInstall } = require('./helpers/install')

const SRC = path.resolve(__dirname, '../..')
const TOOL_DIRS = [
  'gmail-ai-classifier',
  'gmail-retention-policy',
  'drive-ai-ingester',
]
const read = (file) => fs.readFileSync(path.join(SRC, file), 'utf8')
const readJson = (file) => JSON.parse(read(file))
const topLevelNames = (code) =>
  [
    ...code.matchAll(
      /^(?:async\s+)?(?:function\*?|var|let|const|class)\s+([\w$]+)/gm
    ),
  ].map(([, name]) => name)

const COPIES = TOOL_DIRS.flatMap((dir) => [
  [`${dir}/safety.gs`, 'safety/index.js'],
  [`safety/optional/${dir}/safety-sheet.gs`, 'safety/sheet.js'],
])

describe('copies shipped to Apps Script', () => {
  test.each(COPIES)('%s is identical to the tested %s', (copy, source) => {
    if (read(copy) !== read(source)) {
      throw new Error(
        `src/${copy} differs. Edit src/${source}, then run from the repository root:\n` +
          `cp src/${source} src/${copy}`
      )
    }
  })

  test('both shared files carry the same contract version', () => {
    expect(sheet.safetySheetContractVersion).toBe(safety.safetyContractVersion)
  })
})

describe('one global scope', () => {
  test.each(['safety/index.js', 'safety/sheet.js'])(
    'every top-level name in %s starts with "safety"',
    (file) => {
      const names = topLevelNames(read(file))
      expect(names.length).toBeGreaterThan(0)
      expect(names.filter((name) => !name.startsWith('safety'))).toEqual([])
    }
  )

  test.each(TOOL_DIRS)('%s loads together with the shared files', (dir) => {
    const files = fs
      .readdirSync(path.join(SRC, dir))
      .filter((file) => file.endsWith('.gs'))
      .map((file) => `${dir}/${file}`)
    files.push(`safety/optional/${dir}/safety-sheet.gs`)

    // Functions may silently replace each other, so compare names as well.
    const names = files.flatMap((file) => topLevelNames(read(file)))
    const shared = names.filter((name) => name.startsWith('safety'))
    expect(shared).toContain('safetyMayAct')
    expect(new Set(shared).size).toBe(shared.length)

    const context = vm.createContext({ console })
    // The registry must exist before the ingester's config and code read it.
    files.sort((a, b) => b.includes('profiles') - a.includes('profiles'))
    files.forEach((file) =>
      vm.runInContext(read(file), context, { filename: file })
    )
    expect(typeof context.safetyMayAct).toBe('function')
  })

  test('the shared file works with no Apps Script global in scope', () => {
    const context = vm.createContext({})
    vm.runInContext(read('gmail-ai-classifier/safety.gs'), context)
    const install = createInstall('classifier', {
      triggers: ['processEmailsWithAiClassifier'],
    })
    expect(context.safetyStartRun(install).mode).toBe('legacy')
    expect(context.safetyOptIn(install).ok).toBe(true)
    expect(context.safetyPauseAll(install).ok).toBe(true)
    expect(context.safetyResumeAll(install).ok).toBe(true)
    expect(context.safetyUninstall(install).ok).toBe(true)
  })
})

describe('OAuth scopes', () => {
  const SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets'

  // Google works out scopes from the code, so existing installs must not get
  // any reference to the review Sheet.
  test.each(TOOL_DIRS)('%s gains no Sheets reference', (dir) => {
    expect(read(`${dir}/safety.gs`)).not.toMatch(/SpreadsheetApp|spreadsheets/)
    expect(read(`${dir}/appsscript.json`)).not.toContain(SHEETS_SCOPE)
    expect(fs.existsSync(path.join(SRC, dir, 'safety-sheet.gs'))).toBe(false)
  })

  test('the safe ingester manifest adds only the Sheets scope', () => {
    const manifest = readJson('drive-ai-ingester/appsscript.json')
    manifest.oauthScopes.push(SHEETS_SCOPE)
    expect(
      readJson('safety/optional/drive-ai-ingester/appsscript.json')
    ).toEqual(manifest)
  })

  test('the safe retention manifest adds only Gmail v1', () => {
    const manifest = readJson('gmail-retention-policy/appsscript.json')
    manifest.dependencies.enabledAdvancedServices = [
      { userSymbol: 'Gmail', serviceId: 'gmail', version: 'v1' },
    ]
    expect(
      readJson('safety/optional/gmail-retention-policy/appsscript.json')
    ).toEqual(manifest)
  })
})

test('clasp pushes only runtime files from the retention folder', () => {
  const ignored = read('gmail-retention-policy/.claspignore').split('\n')
  expect(ignored).toEqual(
    expect.arrayContaining(['**/tests/**', '**/src/index.js'])
  )
})

test.each(TOOL_DIRS)('the READMEs list safety.gs for %s', (dir) => {
  expect(read(`${dir}/README.md`)).toContain('safety.gs')
  const row = read('../README.md')
    .split('\n')
    .find((line) => line.startsWith(`| [\`src/${dir}\`]`))
  expect(row).toContain('`safety.gs`')
})
