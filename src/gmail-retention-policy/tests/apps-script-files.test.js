const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const {
  createLockService,
  createPropertyStore,
  createScriptApp,
} = require('../../../test-utils/mocks')
const { createMailbox, mail } = require('./helpers/mailbox')

const SCRIPT_DIR = path.resolve(__dirname, '..')
const read = (file) => fs.readFileSync(path.join(SCRIPT_DIR, file), 'utf8')

/** Files named, in order, by the numbered list under "Files to paste". */
function getReadmeFiles() {
  const section = read('README.md').split('### Files to paste')[1] || ''
  const list = section.split(/^#/m)[0]
  return [...list.matchAll(/^\d+\. \[`([^`]+)`\]\(\.\/([^)]+)\)/gm)].map(
    ([, name, link]) => {
      expect(link).toBe(name)
      return name
    }
  )
}

/**
 * Evaluates the files the README says to paste in one shared global scope, as
 * Apps Script does. `module` and `require` are deliberately absent.
 */
function loadPastedProject(services = {}) {
  const context = vm.createContext({ ...services })
  getReadmeFiles()
    .filter((file) => file.endsWith('.gs'))
    .forEach((file) => vm.runInContext(read(file), context, { filename: file }))
  return context
}

/** The services of an existing install. */
function createServices(threadsForQuery = () => []) {
  const scriptProperties = createPropertyStore({ SAFETY_DEFAULTS: 'legacy' })
  const userProperties = createPropertyStore()
  const label = { addToThreads: jest.fn() }
  const triggerBuilder = {
    timeBased: jest.fn(() => triggerBuilder),
    everyHours: jest.fn(() => triggerBuilder),
    create: jest.fn(),
  }
  return {
    label,
    triggerBuilder,
    globals: {
      Logger: { log: jest.fn() },
      LockService: createLockService(),
      PropertiesService: {
        getScriptProperties: () => scriptProperties,
        getUserProperties: () => userProperties,
      },
      Session: {
        getEffectiveUser: () => ({ getEmail: () => 'user@example.com' }),
      },
      GmailApp: {
        search: jest.fn(threadsForQuery),
        getUserLabelByName: jest.fn(() => label),
        createLabel: jest.fn(() => label),
        moveThreadsToTrash: jest.fn(),
        moveThreadsToArchive: jest.fn(),
      },
      ScriptApp: {
        getProjectTriggers: jest.fn(() => []),
        deleteTrigger: jest.fn(),
        newTrigger: jest.fn(() => triggerBuilder),
      },
    },
  }
}

describe('gmail-retention-policy files pasted into Apps Script', () => {
  test('README lists exactly the runtime files that ship in the folder', () => {
    const shipped = fs
      .readdirSync(SCRIPT_DIR)
      .filter((file) => /\.(gs|js|json)$/.test(file))

    expect([...getReadmeFiles()].sort()).toEqual(shipped.sort())
  })

  test('pasted files define every function code.gs calls', () => {
    const code = read('code.gs')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '')
    const called = [
      ...code.matchAll(/(?<!function\s+)(?<![.\w$])([A-Za-z_$][\w$]*)\s*\(/g),
    ].map(([, name]) => name)
    expect(called).toEqual(
      expect.arrayContaining(['getRetentionConfig', 'classifyAndTagThreads'])
    )

    const project = loadPastedProject()
    const missing = called.filter((name) => typeof project[name] !== 'function')

    expect(missing).toEqual([])
  })

  test('runGmailRetentionAutomation tags, trashes and archives when pasted', () => {
    const thread = { getLastMessageDate: () => new Date('2025-01-01') }
    const { globals, label } = createServices(() => [thread])
    const project = loadPastedProject(globals)

    project.runGmailRetentionAutomation()

    const { classificationRules, executionRules } = project.getRetentionConfig()
    expect(label.addToThreads).toHaveBeenCalledTimes(
      classificationRules.length * 2
    )
    expect(classificationRules).toEqual([
      {
        taxonomyLabel: 'Subscriptions/Newsletters',
        retentionTag: 'Retention/30-Days',
        query:
          'from:(newsletters@example.com OR daily-news@example.com OR digest@example.com)',
      },
      {
        taxonomyLabel: 'Social/Broadcasts',
        retentionTag: 'Retention/30-Days',
        query:
          'category:social -from:family@example.com -from:friend@example.com',
      },
      {
        taxonomyLabel: 'Promotions/Retail',
        retentionTag: 'Retention/90-Days',
        query:
          'category:promotions -invoice -receipt -bill -billing -payment -statement -tax -order -purchase -bank -chase -paypal -venmo -square -stripe -amount -confirmation',
      },
      {
        taxonomyLabel: 'Forums/Newsletters',
        retentionTag: 'Retention/1-Year',
        query:
          'category:forums -invoice -receipt -bill -billing -payment -statement -tax -order -purchase -bank -chase -paypal -venmo -square -stripe -amount -confirmation',
      },
      {
        taxonomyLabel: 'System/Alerts',
        retentionTag: 'Retention/2-Years',
        query:
          'category:updates from:notifications@example.com -bank -invoice -receipt -bill -billing -payment -statement -tax -order -purchase',
      },
      {
        taxonomyLabel: 'Travel/Bookings',
        retentionTag: 'Retention/3-Years',
        query: 'from:travel-provider@example.com',
      },
      {
        taxonomyLabel: 'Family/Personal-Health',
        retentionTag: 'Retention/Permanent',
        query: 'from:(health-provider@example.com OR wellness@example.com)',
      },
      {
        taxonomyLabel: 'Family/Kids/Camp',
        retentionTag: 'Retention/Permanent',
        query: 'from:camp-provider@example.com',
      },
      {
        taxonomyLabel: 'Projects/Business',
        retentionTag: 'Retention/Archive-60-Days',
        query: 'from:business-supplies@example.com OR from:etsy.com',
      },
      {
        taxonomyLabel: 'Finance/Purchases',
        retentionTag: 'Retention/Permanent',
        query:
          'from:(store@example.com OR merchant@example.com) ("receipt" OR "order" OR "shipped" OR "delivered")',
      },
      {
        taxonomyLabel: 'Finance/Bills',
        retentionTag: 'Retention/Permanent',
        query:
          'from:utility@example.com ("statement" OR "bill" OR "payment" OR "due")',
      },
      {
        taxonomyLabel: 'Work/Core',
        retentionTag: 'Retention/Archive-60-Days',
        query:
          '(from:work-domain.com OR to:work-domain.com) -label:Retention/*',
      },
    ])
    const guard = '-label:Retention/Permanent'
    expect(executionRules).toEqual([
      {
        tag: 'Retention/30-Days',
        action: 'trash',
        query: `label:Retention/30-Days older_than:30d ${guard}`,
      },
      {
        tag: 'Retention/90-Days',
        action: 'trash',
        query: `label:Retention/90-Days older_than:90d ${guard}`,
      },
      {
        tag: 'Retention/1-Year',
        action: 'trash',
        query: `label:Retention/1-Year older_than:1y ${guard}`,
      },
      {
        tag: 'Retention/2-Years',
        action: 'trash',
        query: `label:Retention/2-Years older_than:2y ${guard}`,
      },
      {
        tag: 'Retention/3-Years',
        action: 'trash',
        query: `label:Retention/3-Years older_than:3y ${guard}`,
      },
      {
        tag: 'Retention/Archive-60-Days',
        action: 'archive',
        query: 'label:Retention/Archive-60-Days older_than:60d is:inbox',
      },
    ])
    expect(globals.GmailApp.moveThreadsToTrash).toHaveBeenCalledTimes(5)
    expect(globals.GmailApp.moveThreadsToArchive).toHaveBeenCalledTimes(1)

    // Classification must finish before any purge runs.
    const lastClassify = Math.max(
      ...label.addToThreads.mock.invocationCallOrder
    )
    const firstPurge = Math.min(
      ...globals.GmailApp.moveThreadsToTrash.mock.invocationCallOrder,
      ...globals.GmailApp.moveThreadsToArchive.mock.invocationCallOrder
    )
    expect(lastClassify).toBeLessThan(firstPurge)
  })

  test('createHourlyTrigger schedules an entry point that exists when pasted', () => {
    const { globals, triggerBuilder } = createServices()
    const project = loadPastedProject(globals)

    project.createHourlyTrigger()

    const [handler] = globals.ScriptApp.newTrigger.mock.calls[0]
    expect(typeof project[handler]).toBe('function')
    expect(triggerBuilder.everyHours).toHaveBeenCalledWith(1)
    expect(triggerBuilder.create).toHaveBeenCalledTimes(1)
  })

  test('retention-logic.gs is identical to the unit-tested src/index.js', () => {
    // On failure, edit src/index.js and copy it over retention-logic.gs.
    expect(read('retention-logic.gs')).toBe(read('src/index.js'))
  })

  test('manifest selects the V8 runtime the pasted code needs', () => {
    const manifest = JSON.parse(read('appsscript.json'))
    expect(manifest.runtimeVersion).toBe('V8')
    expect(manifest.exceptionLogging).toBe('STACKDRIVER')
  })
})

describe('gmail-retention-policy entry points when pasted', () => {
  const SHEET_FILE = '../safety/optional/gmail-retention-policy/safety-sheet.gs'
  const ENTRY_POINTS = [
    'runGmailRetentionAutomation',
    'createHourlyTrigger',
    'optIn',
    'pauseAll',
    'resumeAll',
    'uninstall',
    'undoRun',
  ]

  const setUp = ({ properties = {}, triggers = [], without = [] } = {}) => {
    const script = createPropertyStore(properties)
    const user = createPropertyStore()
    const scriptApp = createScriptApp(triggers)
    const mailbox = createMailbox({ threads: { old: [mail(900)] } })
    const logs = []
    const globals = {
      ...createServices().globals,
      GmailApp: mailbox.gmailApp,
      ScriptApp: scriptApp,
      Logger: { log: (message) => logs.push(message) },
      PropertiesService: {
        getScriptProperties: () => script,
        getUserProperties: () => user,
      },
    }
    const project = vm.createContext(globals)
    getReadmeFiles()
      .filter((file) => file.endsWith('.gs') && !without.includes(file))
      .forEach((file) => vm.runInContext(read(file), project))
    return { project, script, scriptApp, mailbox, logs }
  }

  test('the tool can be installed, paused, resumed and uninstalled', () => {
    const { project, script, scriptApp } = setUp()
    const handler = ['runGmailRetentionAutomation']
    project.createHourlyTrigger()
    expect(script.getProperty('SAFETY_DEFAULTS')).toBe('safe')
    expect(scriptApp.__handlers()).toEqual(handler)
    project.pauseAll()
    expect(scriptApp.__handlers()).toEqual([])
    project.resumeAll()
    expect(scriptApp.__handlers()).toEqual(handler)
    project.uninstall()
    expect(scriptApp.__handlers()).toEqual([])
    expect(script.getProperty('SAFETY_PAUSED')).not.toBeNull()
  })

  test('optIn() turns an existing install into a safe one', () => {
    const { project, script, mailbox, logs } = setUp({
      properties: { SAFETY_DEFAULTS: 'legacy' },
    })
    project.optIn()
    expect(script.getProperty('SAFETY_DEFAULTS')).toBe('safe')
    project.runGmailRetentionAutomation()
    expect(mailbox.labelsOf('old')).toEqual(['INBOX'])
    expect(logs.join()).toContain('safety-sheet.gs')
  })

  test('safety-sheet.gs is found when it is there', () => {
    const { project, logs } = setUp()
    project.Utilities = {}
    vm.runInContext(read(SHEET_FILE), project)
    project.undoRun()
    expect(logs.join()).toContain('this install has no review Sheet')
  })

  test.each([
    ['safety.gs is missing', ['safety.gs'], ''],
    [
      'retention-logic.gs is an older version',
      ['retention-logic.gs'],
      'function classifyAndTagThreads() {}',
    ],
    [
      'safety-sheet.gs is another version',
      [],
      'const safetySheetContractVersion = 99',
    ],
  ])('nothing runs when %s', (_name, without, code) => {
    const { project, script, scriptApp, mailbox, logs } = setUp({
      without,
      triggers: ['runGmailRetentionAutomation'],
    })
    vm.runInContext(code, project)
    for (const name of ENTRY_POINTS) {
      logs.length = 0
      project[name]()
      expect(logs.join()).toContain('[contract-mismatch]')
    }
    expect(script.writes).toEqual([])
    expect(scriptApp.__handlers()).toHaveLength(1)
    expect(mailbox.labelsOf('old')).toEqual(['INBOX'])
  })

  // Google works out permissions from the code an owner pastes.
  test('an existing install is not asked for more access', () => {
    for (const file of getReadmeFiles()) {
      expect(read(file)).not.toMatch(
        /SpreadsheetApp|DriveApp|UrlFetchApp|\bGmail\.Users/
      )
    }
  })

  test('the sample config is marked as a new one', () => {
    const { project } = setUp()
    expect(project.getRetentionConfig().safetyContract).toBe(1)
  })
})

describe('gmail-retention-policy README', () => {
  const readme = read('README.md')

  test('documents every setting and function an owner needs', () => {
    for (const name of [
      'DRY_RUN',
      'TRASH_ENABLED',
      'PROTECTED_SENDERS',
      'PROTECTED_LABELS',
      'SAFETY_DEFAULTS',
      'SAFETY_UNDO_RUN_ID',
      'optIn()',
      'pauseAll()',
      'resumeAll()',
      'uninstall()',
      'undoRun()',
      'OrganizerBot/Review (retention)',
    ]) {
      expect(readme).toContain('`' + name + '`')
    }
  })

  test('the "no preview mode" warning is only for existing installs', () => {
    const warning = readme.match(/> \[!WARNING\]\n(?:>.*\n)+/)[0]
    expect(warning).toMatch(/existing install/i)
    expect(warning).toContain('opted in')
  })

  test('the update steps do not turn a new install into an existing one', () => {
    const steps = readme.split(/^## Updating$/m)[1].split(/^###/m)[0]
    const step = steps.match(/^1\. .*$/m)[0]
    expect(step).toContain('`SAFETY_DEFAULTS`')
    expect(step).toContain('no value')
    expect(step).toMatch(/do not change/i)
  })

  test('only new and opting-in owners are told to add the Sheet file', () => {
    const [before, after] = readme.split('### New install or opting in')
    expect(before).not.toContain('(../safety/optional/')
    expect(after.split(/^##/m)[0]).toContain('safety-sheet.gs')
    expect(after.split(/^##/m)[0]).toMatch(/authoriz/i)
  })
})

describe('gmail-retention-policy README warning', () => {
  // Join the quoted lines so the assertions do not depend on line wrapping.
  const getWarning = () =>
    (read('README.md').match(/> \[!WARNING\]\n(?:>.*\n)+/) || [''])[0]
      .replace(/^> ?/gm, '')
      .replace(/\s+/g, ' ')

  // Each "- " list item of the warning, so a match cannot cross bullets.
  const getWarningBullets = () =>
    (read('README.md').match(/> \[!WARNING\]\n(?:>.*\n)+/) || [''])[0]
      .replace(/^> ?/gm, '')
      .split(/^- /m)
      .slice(1)
      .map((item) => item.split(/\n\s*\n/)[0].replace(/\s+/g, ' '))

  test('states the same-run trashing, missing preview and rule review', () => {
    const warning = getWarning()
    expect(warning).toMatch(/same hourly run/)
    expect(warning).toMatch(/no preview mode/)
    expect(warning).toMatch(/review.*before.*`createHourlyTrigger\(\)`/i)
  })

  test.each([
    ['Promotions', 'category:promotions', 90],
    ['Social', 'category:social', 30],
  ])('%s retention matches the sample rules', (name, category, days) => {
    const project = loadPastedProject(createServices().globals)
    const config = project.getRetentionConfig()
    const { retentionTag } = config.classificationRules.find((rule) =>
      rule.query.startsWith(category)
    )
    const execution = config.executionRules.find(
      (rule) => rule.tag === retentionTag
    )

    expect(execution.action).toBe('trash')
    expect(execution.query).toContain(`older_than:${days}d`)
    const bullets = getWarningBullets().filter((bullet) =>
      bullet.includes(`**${name}**`)
    )
    expect(bullets).toHaveLength(1)
    expect(bullets[0]).toMatch(new RegExp(`older than ${days} days`))
  })
})
