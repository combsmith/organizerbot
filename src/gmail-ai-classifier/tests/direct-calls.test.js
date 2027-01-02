// What a function does when the owner picks it in the Run menu or calls it from
// their own code, outside a run (docs/adr/0002-adoption-safety-contract.md), and
// what is left of a thread when one of its files cannot be moved.
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { getAiClassifierConfig } = require('../config.gs')
const sheetCode = require('../../safety/sheet')
const {
  createAccount,
  createThread,
  createAttachment,
  forgetThreads,
} = require('./helpers/account')

const COPIES = [
  ['code.gs', require('../code.gs')],
  ['src/index.js', require('../src/index.js')],
]
const FILES = [
  '../safety.gs',
  '../config.gs',
  '../gitHubSync.gs',
  '../code.gs',
  '../../safety/optional/gmail-ai-classifier/safety-sheet.gs',
].map((file) => fs.readFileSync(path.join(__dirname, file), 'utf8'))
// The Run menu leaves out names that end in an underscore.
const RUN_MENU = FILES.flatMap((code) =>
  [...code.matchAll(/^function (\w*[^_\W])\(/gm)].map(([, name]) => name)
)
const SERVICES = [
  ...['PropertiesService', 'LockService', 'ScriptApp', 'UrlFetchApp'],
  ...['GmailApp', 'Gmail', 'DriveApp', 'Drive', 'Utilities'],
]
const LIVE = { DRY_RUN: 'false' }
const KEEP = {
  canonicalDomain: '02_Finance_Legal',
  canonical_label: '02_Finance_Legal',
  subLabel: 'Finance/Banking',
  category: 'Primary',
  action: 'keep',
  confidence: 0.99,
}
const HOUSE = {
  ...KEEP,
  canonicalDomain: '01_Household',
  canonical_label: '01_Household',
  subLabel: 'Household/Property',
}

/** The files of the project in one scope, as in Apps Script. */
function openProject(account) {
  const quiet = { log: () => {}, warn: () => {}, error: () => {} }
  const scope = {
    console: quiet,
    Buffer,
    Session: { getEffectiveUser: () => ({ getEmail: () => 'me@example.com' }) },
    SpreadsheetApp: account.services.sheetServices.SpreadsheetApp,
  }
  SERVICES.forEach((name) => (scope[name] = account.services[name]))
  const project = vm.createContext(scope)
  FILES.forEach((code) => vm.runInContext(code, project))
  return project
}

const saved = {}
beforeEach(() => {
  forgetThreads()
  ;[...SERVICES, 'getAiClassifierConfig'].forEach((name) => {
    saved[name] = global[name]
  })
  global.getAiClassifierConfig = getAiClassifierConfig
  Object.assign(global, sheetCode)
  for (const method of ['log', 'warn', 'error']) {
    jest.spyOn(console, method).mockImplementation(() => {})
  }
})

afterEach(() => {
  jest.restoreAllMocks()
  Object.keys(sheetCode).forEach((name) => delete global[name])
  Object.entries(saved).forEach(([name, value]) => {
    if (value === undefined) delete global[name]
    else global[name] = value
  })
})

describe('the Run menu of a new install', () => {
  const press = (name) => {
    const thread = createThread({ labels: ['Household/Property'] })
    const account = createAccount({
      gemini: null,
      properties: { GEMINI_API_KEY: 'test-key' },
      search: () => [thread],
    })
    const before = account.snapshot()
    const project = openProject(account)
    try {
      project[name]()
    } catch {
      // Without its arguments it may fail, but not after a change.
    }
    return { account, project, before }
  }

  test('lists the functions', () => {
    expect(RUN_MENU).toEqual(
      expect.arrayContaining(['ensureDriveTaxonomyFolder', 'optIn'])
    )
  })

  test.each(RUN_MENU)('%s changes nothing, and it stays new', (name) => {
    const { account, project, before } = press(name)
    expect(account.snapshot()).toBe(before)
    project.processEmailsWithAiClassifier()
    expect(account.script.getProperty('SAFETY_DEFAULTS')).toBe('safe')
    expect(account.snapshot()).toBe(before)
  })
})

describe('a note that is written from own code', () => {
  const PROPERTIES = {
    GITHUB_PAT: 'test-token',
    GITHUB_REPO_OWNER: 'example',
    GITHUB_REPO_NAME: 'notes',
  }
  const write = (properties, call) => {
    const account = createAccount({ properties })
    const methods = []
    account.services.UrlFetchApp = {
      fetch: (_url, { method }) => {
        methods.push(method)
        return {
          getResponseCode: () => (method === 'get' ? 404 : 201),
          getContentText: () => '',
        }
      },
    }
    call(openProject(account))
    return methods
  }
  const CALLS = [
    [
      'appendMarkdownEntryToGitHubRepo',
      (p) => p.appendMarkdownEntryToGitHubRepo('a.md', '- Entry', 'feat: a'),
    ],
    [
      'executeGitHubCommit',
      (p) => p.executeGitHubCommit('a.md', '- Entry', 'feat: a', 'test-token'),
    ],
  ]

  test.each(CALLS)('%s obeys DRY_RUN', (_name, call) => {
    expect(write(PROPERTIES, call)).not.toContain('put')
    expect(write({ ...PROPERTIES, ...LIVE }, call)).toContain('put')
  })
})

describe.each(COPIES)('%s', (_name, mod) => {
  const openAccount = (options) => {
    const account = createAccount(options)
    SERVICES.forEach((name) => (global[name] = account.services[name]))
    jest
      .spyOn(global, 'safetySheetServices')
      .mockImplementation(() => account.services.sheetServices)
    return account
  }
  const archive = () => createAttachment('papers.zip')

  // Helpers that the run uses, called with the services the owner has.
  const HELPERS = [
    ['ensureGmailLabel', () => mod.ensureGmailLabel('Mine/New', GmailApp)],
    [
      'createPermanentGmailFilter',
      () =>
        mod.createPermanentGmailFilter('a@example.com', 'New', Gmail, GmailApp),
    ],
    [
      'setGmailCategoryTab',
      (thread) => mod.setGmailCategoryTab(thread, 'Updates', Gmail),
    ],
    [
      'ensureDriveTaxonomyFolder',
      () => mod.ensureDriveTaxonomyFolder('01_Household', 'Bills', DriveApp),
    ],
    [
      'extractZipArchiveToSubfolder',
      () =>
        mod.extractZipArchiveToSubfolder(DriveApp.getRootFolder(), archive()),
    ],
  ]

  describe.each(HELPERS)('%s in own code', (_helper, call) => {
    const run = (options) => {
      const thread = createThread()
      const account = openAccount(options)
      account.services.Utilities.unzip = () => [
        createAttachment('inside.pdf', 'Inside'),
      ]
      const before = account.snapshot()
      try {
        call(thread)
      } catch (e) {
        expect(e.message).toMatch(/Not started/)
      }
      return { account, hasChanged: account.snapshot() !== before }
    }
    const existing = { triggers: ['processEmailsWithAiClassifier'] }

    test.each([
      ['a new install', {}],
      ['DRY_RUN', { ...existing, properties: { DRY_RUN: 'true' } }],
      ['a pause', { ...existing, properties: { SAFETY_PAUSED: '[]' } }],
      ['an invalid mode', { properties: { SAFETY_DEFAULTS: 'x', ...LIVE } }],
    ])('changes nothing with %s', (_case, options) => {
      expect(run(options).hasChanged).toBe(false)
    })

    test.each([
      ['a live new install', { properties: LIVE }],
      ['an existing install', existing],
    ])('works on %s', (_case, options) => {
      expect(run(options).hasChanged).toBe(true)
    })
  })

  test('a tab that own code sets is recorded, and undone', () => {
    const thread = createThread({
      system: ['INBOX', 'UNREAD', 'CATEGORY_PERSONAL'],
    })
    const account = openAccount({ properties: LIVE })
    const before = account.snapshot()
    mod.setGmailCategoryTab(thread, 'Updates', account.services.Gmail)
    const [row] = account.rows('Journal')
    expect(row).toMatchObject({
      Function: 'setGmailCategoryTab',
      Status: 'done',
    })
    mod.undoRun(row['Run ID'], account.services)
    expect(account.snapshot()).toBe(before)
  })

  test('mail that could not be listed at first is not trashed unseen', () => {
    const thread = createThread()
    const real = thread.getMessages
    let calls = 0
    thread.getMessages = () => {
      if (++calls === 1) throw new Error('Gmail is down')
      return real()
    }
    const account = openAccount({
      properties: {
        ...LIVE,
        TRASH_ENABLED: 'true',
        GEMINI_API_KEY: 'test-key',
      },
      search: (query) => (query.includes('is:unread') ? [] : [thread]),
      gemini: () => {
        thread.reply('someone@example.com')
        return { ...KEEP, category: 'Promotions', action: 'trash' }
      },
    })
    mod.processEmailsWithAiClassifier(undefined, account.services)
    expect(thread.actions).toEqual([])
  })

  describe('a file that cannot be moved', () => {
    const openFiled = () => {
      const thread = createThread({
        attachments: [createAttachment('statement.pdf')],
      })
      const answers = [HOUSE]
      const account = openAccount({
        properties: { ...LIVE, GEMINI_API_KEY: 'test-key' },
        search: () => [thread],
        gemini: () => answers.shift() || KEEP,
      })
      const reclassify = () =>
        mod.reclassifyThreadsByQuery('x', {}, null, account.services)
      const files = () =>
        Object.keys(account.drive.tree()).filter((p) => p.endsWith('.pdf'))
      reclassify()
      const [filed] = files()
      const { get } = account.services.Drive.Files
      const real = get.getMockImplementation()
      get.mockImplementation(() => {
        throw new Error('Drive is down')
      })
      const report = reclassify()
      get.mockImplementation(real)
      return { account, thread, files, filed, reclassify, report }
    }

    test('keeps its label, so that a later run finds and moves it', () => {
      const { thread, files, filed, reclassify, report } = openFiled()
      expect(files()).toEqual([filed])
      expect(report.reclassified).toBe(0)
      expect(thread.labelNames()).toContain('Household/Property')
      expect(thread.labelNames()).not.toContain('Finance/Banking')
      reclassify()
      expect(files()).toHaveLength(1)
      expect(files()[0]).toMatch(/02_Finance_Legal\/Banking/)
      expect(thread.labelNames()).toContain('Finance/Banking')
    })

    test('waits for the owner: the 5-minute run would save it again', () => {
      const { thread } = openFiled()
      // Both searches of that run leave this label out.
      expect(thread.labelNames()).toContain('AI/Manual-Review')
    })
  })
})
