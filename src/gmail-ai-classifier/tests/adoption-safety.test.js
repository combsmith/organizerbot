// The classifier's side of docs/adr/0002-adoption-safety-contract.md. Every test
// runs the real install detection, against both copies of the code.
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
const PROCESS = 'processEmailsWithAiClassifier'
const PURGE = 'purgeExpiredEmailsByRetentionPolicy'
const AUDIT = 'auditEmailClassifications'
const ALL_TRIGGERS = [PROCESS, PURGE, AUDIT]

const NOW = new Date('2026-06-15T12:00:00Z')
const SCOPE_START = NOW.getTime() / 1000 - 7 * 24 * 60 * 60
const NEW_MAIL = `after:${SCOPE_START}`
const NEW_MAIL_QUERY =
  `${NEW_MAIL} (label:AI/Needs-Retry OR (in:inbox -label:Processed)) ` +
  '-label:AI/Manual-Review'
const UNREAD_INBOX = 'in:inbox is:unread -is:starred -from:me'
const SECOND_SEARCH = `${UNREAD_INBOX} -label:AI/Manual-Review`
const TODAYS_QUERY =
  'label:AI/Needs-Retry OR (in:inbox -label:Processed -label:AI/Manual-Review) ' +
  'OR (newer_than:14d -label:Processed -label:AI/Manual-Review -from:me)'
const HOLD_LABEL = 'OrganizerBot/Review (classifier)'
// Gmail finds no label when a name with brackets is in quotes.
const HOLD_LABEL_TERM = 'OrganizerBot/Review--classifier-'

const FINANCE = {
  canonicalDomain: '02_Finance_Legal',
  canonical_label: '02_Finance_Legal',
  subLabel: 'Finance/Banking',
  category: 'Primary',
  action: 'keep',
  confidence: 0.99,
  title: 'Statement',
  summary: 'A statement',
  reasoning: 'It is a statement',
}

const originals = {
  PropertiesService: global.PropertiesService,
  getAiClassifierConfig: global.getAiClassifierConfig,
}

/** An account whose Script Properties config.gs reads, as in Apps Script. */
function openAccount({ properties = {}, ...options } = {}) {
  const account = createAccount({
    properties: { GEMINI_API_KEY: 'test-key', ...properties },
    ...options,
  })
  global.PropertiesService = account.services.PropertiesService
  return account
}

/** A new install whose owner has turned the preview off. */
const liveAccount = ({ properties, ...options } = {}) =>
  openAccount({ properties: { DRY_RUN: 'false', ...properties }, ...options })

const existingAccount = (options = {}) =>
  openAccount({ triggers: ALL_TRIGGERS, ...options })

beforeEach(() => {
  forgetThreads()
  // safety-sheet.gs, which a new or opted-in install has.
  Object.assign(global, sheetCode)
  jest.useFakeTimers({ now: NOW })
  global.getAiClassifierConfig = getAiClassifierConfig
  jest.spyOn(console, 'log').mockImplementation(() => {})
  jest.spyOn(console, 'warn').mockImplementation(() => {})
  jest.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  jest.useRealTimers()
  jest.restoreAllMocks()
  Object.assign(global, originals)
  delete global.SAFETY_STARTING_SETTINGS
  Object.keys(sheetCode).forEach((name) => delete global[name])
})

const warnings = () => console.warn.mock.calls.flat().join('\n')

describe.each(COPIES)('%s', (_name, mod) => {
  describe('triggers', () => {
    test('a new install gets no purge trigger', () => {
      const account = openAccount()
      mod.setupFiveMinuteTrigger(account.services)
      expect(account.scriptApp.__handlers().sort()).toEqual([AUDIT, PROCESS])
      expect(account.script.getProperty('SAFETY_DEFAULTS')).toBe('safe')
    })

    test('the purge has its own install function', () => {
      const account = openAccount()
      mod.setupWeeklyRetentionTrigger(account.services)
      const triggers = account.scriptApp.getProjectTriggers()
      expect(triggers.map((t) => [t.getHandlerFunction(), t.schedule])).toEqual(
        [[PURGE, { onWeekDay: 'WeekDay.SUNDAY', atHour: 1 }]]
      )
      expect(account.script.getProperty('SAFETY_DEFAULTS')).toBe('safe')
    })

    test('running the setup again keeps a purge the owner installed', () => {
      const account = openAccount()
      mod.setupFiveMinuteTrigger(account.services)
      mod.setupWeeklyRetentionTrigger(account.services)
      mod.setupFiveMinuteTrigger(account.services)
      expect(account.scriptApp.__handlers().sort()).toEqual(
        [...ALL_TRIGGERS].sort()
      )
    })

    test('an existing install gets the same three triggers as before', () => {
      const account = existingAccount({ triggers: [...ALL_TRIGGERS, 'other'] })
      mod.setupFiveMinuteTrigger(account.services)
      const schedules = Object.fromEntries(
        account.scriptApp
          .getProjectTriggers()
          .map((t) => [t.getHandlerFunction(), t.schedule])
      )
      expect(account.scriptApp.__handlers()).toHaveLength(4)
      expect(schedules).toEqual({
        other: {},
        [PROCESS]: { everyMinutes: 5 },
        [PURGE]: { onWeekDay: 'WeekDay.SUNDAY', atHour: 1 },
        [AUDIT]: { everyDays: 1, atHour: 6 },
      })
      expect(account.script.getProperty('SAFETY_DEFAULTS')).toBe('legacy')
    })

    test.each([
      'setupFiveMinuteTrigger',
      'setupWeeklyRetentionTrigger',
      'setupDailyAuditTrigger',
      'setupFourHourAuditTrigger',
    ])('%s changes nothing while SAFETY_DEFAULTS is invalid', (setup) => {
      const account = existingAccount({
        properties: { SAFETY_DEFAULTS: 'legcay' },
      })
      const before = account.scriptApp.getProjectTriggers()
      mod[setup](account.services)
      expect(account.scriptApp.getProjectTriggers()).toEqual(before)
      expect(account.script.writes).toEqual([])
    })

    test('stopAllTriggers saves the mode before it removes the evidence', () => {
      const account = existingAccount()
      mod.stopAllTriggers(account.services)
      expect(account.scriptApp.__handlers()).toEqual([])
      expect(account.script.getProperty('SAFETY_DEFAULTS')).toBe('legacy')
    })

    test('stopAllTriggers still stops when SAFETY_DEFAULTS is invalid', () => {
      const account = existingAccount({
        properties: { SAFETY_DEFAULTS: 'legcay' },
      })
      mod.stopAllTriggers(account.services)
      expect(account.scriptApp.__handlers()).toEqual([])
      expect(account.script.writes).toEqual([])
    })

    test('stopAllTriggers changes nothing when the mode cannot be saved', () => {
      const account = existingAccount()
      account.userLock.available = false
      mod.stopAllTriggers(account.services)
      expect(account.scriptApp.__handlers()).toEqual(ALL_TRIGGERS)
    })
  })

  describe('weekly purge', () => {
    const oldPromo = (options) => createThread({ id: 'old-promo', ...options })
    const LIVE = { DRY_RUN: 'false', TRASH_ENABLED: 'true' }

    test('does nothing on a new install, even when run by hand', () => {
      const thread = oldPromo()
      const account = openAccount({
        properties: LIVE,
        search: () => [thread],
      })
      expect(mod[PURGE](undefined, account.services)).toEqual({
        trashedCount: 0,
        exemptedCount: 0,
      })
      expect(account.gmail.search).not.toHaveBeenCalled()
      expect(thread.actions).toEqual([])
      expect(account.script.getProperty('RETENTION_PURGE_OFFSET')).toBeNull()
    })

    test('works as before on an existing install', () => {
      const thread = oldPromo()
      const account = existingAccount({ search: () => [thread] })
      mod[PURGE]({ triggerUid: '1' }, account.services)
      expect(thread.actions).toEqual(['trash'])
      expect(account.script.getProperty('RETENTION_PURGE_OFFSET')).toBe('0')
    })

    test('an existing install can switch it off', () => {
      const thread = oldPromo()
      const account = existingAccount({
        properties: { RETENTION_PURGE_ENABLED: 'false' },
        search: () => [thread],
      })
      mod[PURGE](undefined, account.services)
      expect(thread.actions).toEqual([])
    })

    describe('from an old trigger, after optIn()', () => {
      test('does nothing while the setting is unset', () => {
        const thread = oldPromo()
        const account = existingAccount({
          properties: LIVE,
          search: () => [thread],
        })
        expect(mod.optIn(account.services)).toEqual({ ok: true, reason: null })
        mod[PURGE]({ triggerUid: '1' }, account.services)
        expect(account.scriptApp.__handlers()).toContain(PURGE)
        expect(thread.actions).toEqual([])
      })

      test('runs when the owner had already set it to true', () => {
        const thread = oldPromo()
        const account = existingAccount({
          properties: { ...LIVE, RETENTION_PURGE_ENABLED: 'true' },
          search: () => [thread],
        })
        mod.optIn(account.services)
        mod[PURGE]({ triggerUid: '1' }, account.services)
        expect(thread.actions).toEqual(['trash'])
      })

      test.each([
        ['DRY_RUN', { TRASH_ENABLED: 'true' }],
        ['TRASH_ENABLED', { DRY_RUN: 'false' }],
      ])('but still obeys the safe default of %s', (_setting, others) => {
        const thread = oldPromo()
        const account = existingAccount({
          properties: { ...others, RETENTION_PURGE_ENABLED: 'true' },
          search: () => [thread],
        })
        mod.optIn(account.services)
        mod[PURGE]({ triggerUid: '1' }, account.services)
        expect(thread.actions).toEqual([])
        expect(account.script.getProperty('RETENTION_PURGE_OFFSET')).toBeNull()
      })

      test('but still keeps protected threads', () => {
        const kept = oldPromo({
          id: 'a',
          from: 'Shop <deals@shop.example.com>',
        })
        const labelled = oldPromo({ id: 'b', labels: ['Keep/Me'] })
        const trashed = oldPromo({ id: 'c' })
        const account = existingAccount({
          properties: {
            ...LIVE,
            RETENTION_PURGE_ENABLED: 'true',
            PROTECTED_SENDERS: 'shop.example.com',
            PROTECTED_LABELS: 'Keep',
          },
          search: () => [kept, labelled, trashed],
        })
        mod.optIn(account.services)
        const result = mod[PURGE]({ triggerUid: '1' }, account.services)
        expect(kept.actions).toEqual([])
        expect(labelled.actions).toEqual([])
        expect(trashed.actions).toEqual(['trash'])
        expect(result).toEqual({ trashedCount: 1, exemptedCount: 2 })
      })
    })
  })

  describe('Retention/* labels', () => {
    const LABELS = ['Retention/Permanent', 'Retention/1-Year', 'Finance']
    // Every function that reaches cleanConflictingLabels.
    const RUNS = [
      [PROCESS, (account) => mod[PROCESS](undefined, account.services)],
      [
        'reclassifyThreadsByQuery',
        (account) =>
          mod.reclassifyThreadsByQuery('in:inbox', {}, null, account.services),
      ],
      [
        'processThreadBatch',
        (account, thread) =>
          mod.processThreadBatch([thread], getAiClassifierConfig(), {
            ...account.services,
            UrlFetchApp: {
              fetch: () => ({
                getResponseCode: () => 200,
                getContentText: () =>
                  JSON.stringify({
                    candidates: [
                      {
                        content: { parts: [{ text: JSON.stringify(FINANCE) }] },
                      },
                    ],
                  }),
              }),
            },
          }),
      ],
    ]

    test.each(RUNS)('%s keeps them on a new install', (_run, run) => {
      const thread = createThread({ labels: LABELS })
      const account = liveAccount({
        search: () => [thread],
        classification: FINANCE,
      })
      run(account, thread)
      expect(thread.labelNames()).toEqual(
        expect.arrayContaining(['Retention/Permanent', 'Retention/1-Year'])
      )
      // The thread was filed, so label cleaning did run.
      expect(thread.labelNames()).toContain('Processed')
      expect(thread.labelNames()).not.toContain('Finance')
    })

    test.each(RUNS)(
      '%s removes only Retention/Permanent on an existing install',
      (_run, run) => {
        const thread = createThread({ labels: LABELS })
        const account = existingAccount({
          search: () => [thread],
          classification: FINANCE,
        })
        run(account, thread)
        expect(thread.labelNames()).not.toContain('Retention/Permanent')
        expect(thread.labelNames()).toContain('Retention/1-Year')
      }
    )
  })

  describe('SAVE_ATTACHMENTS', () => {
    const RUNS = [
      [PROCESS, (services) => mod[PROCESS](undefined, services)],
      [
        'reclassifyThreadsByQuery',
        (services) => mod.reclassifyThreadsByQuery('x', {}, null, services),
      ],
      [
        'sweepAllUnreadInboxEmails',
        (services) => mod.sweepAllUnreadInboxEmails({}, null, services),
      ],
      [
        'runMissedEmailsSweep',
        (services) => mod.runMissedEmailsSweep(null, services),
      ],
      [
        'runLiveAttachmentBackfill',
        (services) => mod.runLiveAttachmentBackfill({}, null, services),
      ],
      [
        'persistCanonicalAttachmentsToDrive',
        (services) =>
          mod.persistCanonicalAttachmentsToDrive(
            services.GmailApp.search()[0],
            FINANCE,
            getAiClassifierConfig(),
            services
          ),
      ],
    ]
    const openWithStatement = (open, properties) => {
      const thread = createThread({
        labels: ['Finance/Banking'],
        attachments: [createAttachment('statement.pdf')],
      })
      const account = open({
        properties,
        search: () => [thread],
        classification: FINANCE,
      })
      return { thread, account }
    }

    describe.each(RUNS)('%s', (_run, run) => {
      test.each([
        ['a new', liveAccount],
        ['an existing', existingAccount],
      ])('saves by default on %s install', (_kind, open) => {
        const { account } = openWithStatement(open, {})
        run(account.services)
        expect(account.drive.created.join()).toMatch(/file .*\.pdf/)
      })

      test.each([
        ['false', liveAccount],
        ['false', existingAccount],
        ['not-a-value', existingAccount],
      ])('creates nothing in Drive when it is %s', (value, open) => {
        const { account } = openWithStatement(open, { SAVE_ATTACHMENTS: value })
        run(account.services)
        expect(account.drive.created).toEqual([])
      })
    })

    test('the thread is still filed, and not queued for a retry', () => {
      const { account, thread } = openWithStatement(liveAccount, {
        SAVE_ATTACHMENTS: 'false',
      })
      mod[PROCESS](undefined, account.services)
      expect(thread.labelNames().sort()).toEqual([
        'Finance/Banking',
        'Processed',
      ])
    })

    test('the backfill becomes a report of what is missing', () => {
      const { account } = openWithStatement(liveAccount, {
        SAVE_ATTACHMENTS: 'false',
      })
      const report = mod.runLiveAttachmentBackfill({}, null, account.services)
      expect(report).toMatchObject({
        dryRun: true,
        backfilledCount: 0,
        missingFromDrive: 1,
      })
    })
  })

  describe('mail scope', () => {
    const TEST_LABEL = {
      SCOPE_PRESET: 'test-label',
      SCOPE_TEST_LABEL: 'Try me/First',
    }
    const scopes = (account) => {
      mod[PROCESS](undefined, account.services)
      return account.queries()
    }

    test('a new install looks only at new mail, in both searches', () => {
      expect(scopes(openAccount())).toEqual([
        NEW_MAIL_QUERY,
        `${NEW_MAIL} (${SECOND_SEARCH})`,
      ])
    })

    test('the start of new mail does not move on later runs', () => {
      const account = openAccount()
      scopes(account)
      jest.setSystemTime(NOW.getTime() + 30 * 24 * 60 * 60 * 1000)
      expect(scopes(account).slice(2)).toEqual([
        NEW_MAIL_QUERY,
        `${NEW_MAIL} (${SECOND_SEARCH})`,
      ])
    })

    test('test-label looks only at that label, in both searches', () => {
      const account = openAccount({
        properties: TEST_LABEL,
        gmailLabels: ['Try me/First'],
      })
      expect(scopes(account)).toEqual([
        'label:"Try me/First" (label:AI/Needs-Retry OR -label:Processed) ' +
          '-label:AI/Manual-Review',
        `label:"Try me/First" (${SECOND_SEARCH})`,
      ])
    })

    // What a search in a real Gmail account found, for each kind of name.
    test.each([
      ['Try-me/First_1', 'Try-me/First_1'],
      ["Mom's & Dad's café v1.2", '"Mom\'s & Dad\'s café v1.2"'],
      ['Review (me)', 'Review--me-'],
      ['Bills & fees (old, paid)', 'Bills---fees--old,-paid-'],
      ['Work: now', 'Work:-now'],
      ['One+two', 'One+two'],
      ['[Team]', '[Team]'],
    ])('the label %s is searched as %s', (name, term) => {
      const account = openAccount({
        properties: { ...TEST_LABEL, SCOPE_TEST_LABEL: name },
        gmailLabels: [name],
      })
      expect(scopes(account)[0]).toBe(
        `label:${term} (label:AI/Needs-Retry OR -label:Processed) ` +
          '-label:AI/Manual-Review'
      )
    })

    test('the presets use the configured label names', () => {
      const account = openAccount({
        properties: {
          PROCESSED_LABEL: 'All done',
          RETRY_LABEL: 'Again',
          MANUAL_REVIEW_LABEL: 'Look at',
        },
      })
      expect(scopes(account)[0]).toBe(
        `${NEW_MAIL} (label:Again OR (in:inbox -label:"All done")) ` +
          '-label:"Look at"'
      )
    })

    test('custom uses the query of the owner exactly as written', () => {
      const query = 'label:mine OR from:school.example.com'
      const account = openAccount({
        properties: { SCOPE_PRESET: 'custom', UNPROCESSED_QUERY: query },
      })
      expect(scopes(account)).toEqual([query, `(${query}) (${SECOND_SEARCH})`])
    })

    test('a preset wins over UNPROCESSED_QUERY, and the log says so', () => {
      const account = openAccount({
        properties: { UNPROCESSED_QUERY: 'in:anywhere' },
      })
      expect(scopes(account)[0]).toBe(NEW_MAIL_QUERY)
      expect(warnings()).toMatch(/UNPROCESSED_QUERY is ignored.*optIn\(\)/)
    })

    test.each([
      ['an unknown preset', { SCOPE_PRESET: 'everything' }],
      ['test-label without a name', { SCOPE_PRESET: 'test-label' }],
      ['test-label with a label that does not exist', TEST_LABEL],
      ['custom without a query', { SCOPE_PRESET: 'custom' }],
      [
        'custom with a blank query',
        { SCOPE_PRESET: 'custom', UNPROCESSED_QUERY: '  ' },
      ],
      ['an unreadable start time', { SAFETY_SCOPE_START: 'yesterday' }],
    ])('%s processes nothing', (_case, properties) => {
      const account = openAccount({ properties })
      mod[PROCESS](undefined, account.services)
      const sweep = mod.sweepAllUnreadInboxEmails({}, null, account.services)
      const missed = mod.runMissedEmailsSweep(null, account.services)
      expect(account.gmail.search).not.toHaveBeenCalled()
      expect(account.gmail.createLabel).not.toHaveBeenCalled()
      expect(sweep).toMatchObject({ scanned: 0, reclassified: 0, items: [] })
      expect(missed).toMatchObject({ scanned: 0, reclassified: 0, items: [] })
    })

    test('new-mail on an existing install asks for optIn() first', () => {
      const account = existingAccount({
        properties: { SCOPE_PRESET: 'new-mail' },
      })
      expect(scopes(account)).toEqual([])
      expect(warnings()).toContain('optIn()')
      expect(account.script.getProperty('SAFETY_SCOPE_START')).toBeNull()
    })

    test('an existing install searches as before', () => {
      expect(scopes(existingAccount())).toEqual([TODAYS_QUERY, SECOND_SEARCH])
      const own = existingAccount({
        properties: { UNPROCESSED_QUERY: 'label:mine' },
      })
      expect(scopes(own)).toEqual(['label:mine', SECOND_SEARCH])
    })

    test('optIn() keeps the query of the owner', () => {
      const account = existingAccount({
        properties: { UNPROCESSED_QUERY: 'label:mine' },
      })
      mod.optIn(account.services)
      expect(scopes(account)[0]).toBe('label:mine')
    })

    test('the manual sweeps stay inside the scope', () => {
      const account = openAccount()
      mod.sweepAllUnreadInboxEmails({}, null, account.services)
      expect(account.queries()).toEqual([`${NEW_MAIL} (${UNREAD_INBOX})`])
      account.gmail.search.mockClear()
      mod.runMissedEmailsSweep(null, account.services)
      expect(account.queries()).toHaveLength(3)
      account
        .queries()
        .forEach((query) => expect(query).toMatch(/^after:\d{10} \(.*\)$/))
    })

    test('the recovery sweep alone also stays inside the scope', () => {
      const account = openAccount()
      // It takes no services, so it reads the Apps Script globals.
      const names = ['ScriptApp', 'LockService']
      names.forEach((name) => (global[name] = account.services[name]))
      global.safetySheetServices = () => account.services.sheetServices
      try {
        mod.revertAndQueueMissedCareerEmails(account.gmail)
      } finally {
        names.forEach((name) => delete global[name])
      }
      expect(account.queries()).toHaveLength(1)
      expect(account.queries()[0]).toMatch(/^after:\d{10} \(newer_than:14d/)
    })

    test('the manual sweeps search as before on an existing install', () => {
      const account = existingAccount()
      mod.sweepAllUnreadInboxEmails({}, null, account.services)
      mod.runMissedEmailsSweep(null, account.services)
      expect(account.queries()[0]).toBe(UNREAD_INBOX)
      expect(account.queries()[1]).toMatch(/^newer_than:14d/)
      expect(account.queries()[3]).toMatch(/^label:AI\/Needs-Retry OR /)
    })

    test('a query the owner types is used as it is', () => {
      const account = openAccount()
      mod.reclassifyThreadsByQuery('older_than:5y', {}, null, account.services)
      expect(account.queries()).toEqual(['older_than:5y'])
    })
  })

  describe('built-in searches of the sweeps', () => {
    const TEST_LABEL = {
      SCOPE_PRESET: 'test-label',
      SCOPE_TEST_LABEL: 'Try me/First',
    }
    const SWEEPS = [
      [
        'runRealignmentAudit',
        (services) => mod.runRealignmentAudit(undefined, {}, null, services),
      ],
      [
        'auditAndBackfillCanonicalAttachments',
        (services) =>
          mod.auditAndBackfillCanonicalAttachments({}, null, services),
      ],
    ]

    describe.each(SWEEPS)('%s', (_name, run) => {
      test('starts with the new-mail limit on a new install', () => {
        const account = openAccount()
        run(account.services)
        expect(account.queries()).toHaveLength(1)
        expect(account.queries()[0].startsWith(NEW_MAIL + ' (')).toBe(true)
      })

      test('starts with the test label on test-label', () => {
        const account = openAccount({
          properties: TEST_LABEL,
          gmailLabels: ['Try me/First'],
        })
        run(account.services)
        expect(account.queries()[0].startsWith('label:"Try me/First" (')).toBe(
          true
        )
      })

      test('searches nothing when the test label does not exist', () => {
        const account = openAccount({ properties: TEST_LABEL })
        run(account.services)
        expect(account.queries()).toEqual([])
      })

      test('is not limited on an existing install', () => {
        const account = existingAccount()
        run(account.services)
        expect(account.queries()).toHaveLength(1)
        expect(account.queries()[0]).not.toMatch(/after:|Try me/)
      })
    })

    test('runRealignmentAudit uses the own query of the owner as written', () => {
      const account = openAccount()
      mod.runRealignmentAudit('label:mine', {}, null, account.services)
      expect(account.queries()).toEqual(['label:mine'])
    })

    test('the backfill uses the own query of the owner as written', () => {
      const account = openAccount()
      mod.auditAndBackfillCanonicalAttachments(
        { query: 'label:mine' },
        null,
        account.services
      )
      expect(account.queries()).toEqual(['label:mine'])
    })
  })

  describe('SAVE_ATTACHMENTS=false in the sweeps', () => {
    test.each([
      ['false', 0],
      ['true', 1],
    ])('unzipExistingDriveArchive with %s', (saves, lookups) => {
      const account = liveAccount({
        properties: { SAVE_ATTACHMENTS: saves },
      })
      const folder = { getFilesByName: jest.fn(() => null) }
      expect(
        mod.unzipExistingDriveArchive('any.zip', folder, account.services)
      ).toEqual([])
      expect(folder.getFilesByName).toHaveBeenCalledTimes(lookups)
    })

    test.each([
      ['false', false],
      ['true', true],
    ])('a live reclassifyThreadsByQuery with %s', (saves, hasSaved) => {
      const thread = createThread({
        attachments: [createAttachment('statement.pdf')],
      })
      const account = liveAccount({ search: () => [thread] })
      const sortAs = (classification) => {
        account.services.classifyFn.mockReturnValue({ ...classification })
        mod.reclassifyThreadsByQuery(
          'x',
          { dryRun: false },
          undefined,
          account.services
        )
      }
      // The attachment is saved first, so that there is a file to move.
      sortAs({
        ...FINANCE,
        canonicalDomain: '01_Household',
        canonical_label: '01_Household',
        subLabel: 'Household/Property',
      })
      const before = account.drive.created.length
      expect(before).toBeGreaterThan(0)

      account.script.setProperty('SAVE_ATTACHMENTS', saves)
      sortAs(FINANCE)
      expect(thread.labelNames()).toContain('Finance/Banking')
      expect(account.drive.created.length > before).toBe(hasSaved)
    })

    test('the backfill says that saving is off', () => {
      const account = liveAccount({
        properties: { SAVE_ATTACHMENTS: 'false' },
      })
      const report = mod.auditAndBackfillCanonicalAttachments(
        { dryRun: false },
        undefined,
        account.services
      )
      expect(report.dryRun).toBe(true)
      expect(warnings()).toMatch(/SAVE_ATTACHMENTS is off/)
    })
  })

  describe('PROTECTED_LABELS that match no label', () => {
    test('the purge logs them', () => {
      const account = existingAccount({
        properties: {
          DRY_RUN: 'false',
          TRASH_ENABLED: 'true',
          PROTECTED_LABELS: 'Tax Docs',
        },
        gmailLabels: ['Tax-Docs'],
      })
      mod[PURGE](undefined, account.services)
      expect(console.log.mock.calls.flat().join('\n')).toMatch(
        /match no label: tax docs/
      )
    })

    test('the purge logs nothing when every label matches', () => {
      const account = existingAccount({
        properties: {
          DRY_RUN: 'false',
          TRASH_ENABLED: 'true',
          PROTECTED_LABELS: 'Tax-Docs',
        },
        gmailLabels: ['Tax-Docs'],
      })
      mod[PURGE](undefined, account.services)
      expect(console.log.mock.calls.flat().join('\n')).not.toMatch(
        /match no label/
      )
    })
  })

  test('a run no longer warns that it ignores the settings', () => {
    mod[PROCESS](undefined, openAccount().services)
    mod[PROCESS](undefined, liveAccount().services)
    expect(warnings()).not.toMatch(/apply only to the weekly purge/)
  })

  describe('one trace of an existing install is enough', () => {
    const PROPERTIES = [
      'GEMINI_BACKOFF_UNTIL',
      'GEMINI_BACKOFF_FAILURES',
      'SECONDARY_SWEEP_OFFSET',
      'AUDIT_CLASSIFICATIONS_OFFSET',
      'RETENTION_PURGE_OFFSET',
      'GITHUB_SYNC_LAST_STATUS',
    ]
    test.each(ALL_TRIGGERS)('the trigger %s alone', (handler) => {
      const account = openAccount({ triggers: [handler] })
      mod[PROCESS](undefined, account.services)
      expect(account.script.getProperty('SAFETY_DEFAULTS')).toBe('legacy')
    })

    test.each(PROPERTIES)('the property %s alone', (name) => {
      const account = openAccount({ properties: { [name]: '1' } })
      mod[PROCESS](undefined, account.services)
      expect(account.script.getProperty('SAFETY_DEFAULTS')).toBe('legacy')
    })
  })

  describe('held threads', () => {
    const held = (count, prefix = 'held') =>
      Array.from({ length: count }, (_, i) =>
        createThread({ id: `${prefix}-${i}`, labels: [HOLD_LABEL] })
      )
    const mailbox =
      (threads, lateReplies = []) =>
      (query, offset, max) => {
        if (query.includes(UNREAD_INBOX)) return []
        const found = query.includes(`-label:${HOLD_LABEL_TERM}`)
          ? // Gmail matches messages, so a reply without the label is found.
            [
              ...lateReplies,
              ...threads.filter((t) => !t.labelNames().includes(HOLD_LABEL)),
            ]
          : [...lateReplies, ...threads]
        return found.slice(offset, offset + max)
      }

    test('do not hide the mail behind them', () => {
      const waiting = createThread({ id: 'waiting' })
      const threads = held(10)
      const account = liveAccount({
        search: mailbox([...threads, waiting]),
        classification: FINANCE,
      })
      mod[PROCESS](undefined, account.services)
      expect(waiting.labelNames()).toContain('Processed')
      threads.forEach((thread) =>
        expect(thread.labelNames()).toEqual([HOLD_LABEL])
      )
      expect(account.queries()).toEqual([
        NEW_MAIL_QUERY,
        `(${NEW_MAIL_QUERY}) -label:${HOLD_LABEL_TERM}`,
      ])
    })

    test('do not hide it when they got a new reply either', () => {
      const waiting = createThread({ id: 'waiting' })
      const account = liveAccount({
        search: mailbox([waiting], held(60)),
        classification: FINANCE,
      })
      mod[PROCESS](undefined, account.services)
      expect(waiting.labelNames()).toContain('Processed')
    })

    test('are left alone by the second search', () => {
      const [thread] = held(1)
      const account = liveAccount({
        search: (query) => (query.includes(UNREAD_INBOX) ? [thread] : []),
        classification: FINANCE,
      })
      mod[PROCESS](undefined, account.services)
      expect(thread.labelNames()).toEqual([HOLD_LABEL])
      expect(account.services.classifyFn).not.toHaveBeenCalled()
    })

    test('are evaluated again once trash is on', () => {
      const [thread] = held(1)
      const account = liveAccount({
        properties: { TRASH_ENABLED: 'true' },
        search: mailbox([thread]),
        classification: FINANCE,
      })
      mod[PROCESS](undefined, account.services)
      expect(thread.labelNames()).toContain('Processed')
    })
  })

  describe('before any change', () => {
    const ENTRY_POINTS = [
      [PROCESS, (s) => mod[PROCESS](undefined, s)],
      [PURGE, (s) => mod[PURGE](undefined, s)],
      [AUDIT, (s) => mod[AUDIT](undefined, s)],
      [
        'processThreadBatch',
        (s) => mod.processThreadBatch([createThread()], undefined, s),
      ],
      [
        'reclassifyThreadsByQuery',
        (s) => mod.reclassifyThreadsByQuery('x', {}, null, s),
      ],
      ['runRealignmentAudit', (s) => mod.runRealignmentAudit('x', {}, null, s)],
      [
        'sweepAllUnreadInboxEmails',
        (s) => mod.sweepAllUnreadInboxEmails({}, null, s),
      ],
      ['runMissedEmailsSweep', (s) => mod.runMissedEmailsSweep(null, s)],
      [
        'runDryRunAttachmentAudit',
        (s) => mod.runDryRunAttachmentAudit({}, null, s),
      ],
      [
        'runLiveAttachmentBackfill',
        (s) => mod.runLiveAttachmentBackfill({}, null, s),
      ],
    ]

    test.each(ENTRY_POINTS)('%s works out the mode', (_entry, run) => {
      const account = openAccount()
      run(account.services)
      // First, so that nothing it writes later can be read as a trace.
      expect(account.script.writes[0]).toBe('SAFETY_DEFAULTS')
      expect(account.script.getProperty('SAFETY_DEFAULTS')).toBe('safe')
    })

    test.each(ENTRY_POINTS)('%s stops when the mode is invalid', (_e, run) => {
      const account = existingAccount({
        properties: { SAFETY_DEFAULTS: 'legcay' },
        search: () => [createThread()],
      })
      run(account.services)
      expect(account.gmail.search).not.toHaveBeenCalled()
      expect(account.gmail.createLabel).not.toHaveBeenCalled()
      expect(account.script.writes).toEqual([])
    })

    test('the starting settings file is read', () => {
      global.SAFETY_STARTING_SETTINGS = {
        SAFETY_DEFAULTS: 'safe',
        DRY_RUN: 'false',
        SAVE_ATTACHMENTS: 'false',
      }
      const account = openAccount({
        search: () => [
          createThread({ attachments: [createAttachment('statement.pdf')] }),
        ],
        classification: FINANCE,
      })
      mod[PROCESS](undefined, account.services)
      expect(account.gmail.search).toHaveBeenCalled()
      expect(account.drive.created).toEqual([])
    })
  })
})

describe('a mixed set of files', () => {
  const versions = (version) => ({ safetyContractVersion: version })
  const MIXES = [
    ['a newer safety.gs', '../safety.gs', versions(2)],
    [
      'an old config.gs',
      '../config.gs',
      { classifierContractVersion: undefined },
    ],
  ]

  describe.each(MIXES)('%s', (_mix, file, change) => {
    test.each(['../code.gs', '../src/index.js'])('stops %s', (copy) => {
      jest.isolateModules(() => {
        jest.doMock(file, () => ({ ...jest.requireActual(file), ...change }))
        const mod = require(copy)
        jest.dontMock(file)
        const account = existingAccount({ search: () => [createThread()] })
        mod[PROCESS](undefined, account.services)
        mod.setupFiveMinuteTrigger(account.services)
        expect(mod.optIn(account.services).ok).toBe(false)
        expect(account.gmail.search).not.toHaveBeenCalled()
        expect(account.script.writes).toEqual([])
        expect(console.error.mock.calls.flat().join()).toContain(
          '[contract-mismatch]'
        )
        // The emergency stop still works.
        mod.stopAllTriggers(account.services)
        expect(account.scriptApp.__handlers()).toEqual([])
      })
    })
  })

  test.each(COPIES)('an old safety-sheet.gs stops %s', (_name, mod) => {
    global.safetySheetContractVersion = 0
    try {
      const account = openAccount()
      mod.setupFiveMinuteTrigger(account.services)
      expect(account.scriptApp.__handlers()).toEqual([])
    } finally {
      delete global.safetySheetContractVersion
    }
  })
})

describe('as Apps Script loads it', () => {
  const DIR = path.resolve(__dirname, '..')
  const FILES = ['code.gs', 'config.gs', 'gitHubSync.gs', 'safety.gs']
  const SHEET = '../safety/optional/gmail-ai-classifier/safety-sheet.gs'
  const load = (files, account) => {
    const context = vm.createContext({
      console,
      ...account.services,
      SpreadsheetApp: account.spreadsheets,
      Session: { getEffectiveUser: () => null },
    })
    files.forEach((file) =>
      vm.runInContext(fs.readFileSync(path.join(DIR, file), 'utf8'), context, {
        filename: file,
      })
    )
    return context
  }

  // There is no `require` there: the files find each other in one global scope.
  test.each([
    ['in order', [...FILES, SHEET]],
    ['in reverse', [SHEET, ...FILES].reverse()],
  ])('the files work together, loaded %s', (_order, files) => {
    const account = openAccount()
    const context = load(files, account)
    context.setupFiveMinuteTrigger()
    context[PROCESS]({ triggerUid: '1' })
    expect(account.scriptApp.__handlers().sort()).toEqual([AUDIT, PROCESS])
    expect(account.queries()[0]).toMatch(/^after:\d{10} /)
    expect(context.optIn().ok).toBe(true)
  })

  test('a live run there can be undone, and uninstall() works', () => {
    const thread = createThread()
    const account = liveAccount({
      search: () => [thread],
      classification: FINANCE,
    })
    const context = load([...FILES, SHEET], account)
    context.classifyWithGemini = () => ({ ...FINANCE })
    context.setupFiveMinuteTrigger()
    context[PROCESS]({ triggerUid: '1' })
    expect(thread.labelNames()).toContain('Processed')
    const undone = context.undoRun(account.rows('Runs')[0]['Run ID'])
    expect(undone).toMatchObject({ ok: true, undone: 1 })
    expect(thread.labelNames()).toEqual([])
    expect(context.uninstall().ok).toBe(true)
    expect(account.scriptApp.__handlers()).toEqual([])
  })

  test('without safety-sheet.gs an existing install runs as before', () => {
    const thread = createThread()
    const account = existingAccount({ search: () => [thread] })
    const context = load(FILES, account)
    context.classifyWithGemini = () => ({ ...FINANCE })
    context[PROCESS]({ triggerUid: '1' })
    expect(thread.labelNames()).toContain('Processed')
  })

  test('nothing runs when safety.gs is missing', () => {
    const account = existingAccount()
    const context = load(
      FILES.filter((file) => file !== 'safety.gs'),
      account
    )
    context.setupFiveMinuteTrigger()
    context[PROCESS]({ triggerUid: '1' })
    expect(account.gmail.search).not.toHaveBeenCalled()
    expect(account.script.writes).toEqual([])
    expect(console.error.mock.calls.flat().join()).toContain(
      '[contract-mismatch]'
    )
  })
})
