// Preview, trash off, protection, journal and undo in every function that can
// change mail or files (docs/adr/0002-adoption-safety-contract.md). Every test
// runs the real install detection, against both copies of the code.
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
const HOLD_LABEL = 'OrganizerBot/Review (classifier)'
const HOLD_TERM = 'OrganizerBot/Review--classifier-'
const NOW = new Date('2026-06-15T12:00:00Z')
const MINUTE = 60 * 1000

const LIVE = { DRY_RUN: 'false', RETENTION_PURGE_ENABLED: 'true' }
const LIVE_TRASH = { ...LIVE, TRASH_ENABLED: 'true' }

const KEEP = {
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
const ARCHIVE = { ...KEEP, category: 'Updates', action: 'archive' }
const TRASH = { ...KEEP, category: 'Promotions', action: 'trash' }

/** A search that understands the conditions these tests depend on. */
const mailbox =
  (threads) =>
  (query, offset = 0, max = 500) => {
    const lacks = (thread, label) =>
      thread.messages.some((m) => !m.labelIds.includes('L:' + label))
    const matches = (thread) => {
      const labels = thread.labelNames()
      if (query.includes('-label:' + HOLD_TERM) && !lacks(thread, HOLD_LABEL)) {
        return false
      }
      if (/(^|[( ])label:OrganizerBot/.test(query)) {
        return labels.includes(HOLD_LABEL)
      }
      if (query.includes('is:unread')) {
        return thread.has('INBOX') && thread.has('UNREAD')
      }
      if (query.includes('-label:Processed')) {
        return (
          labels.includes('AI/Needs-Retry') ||
          (thread.has('INBOX') && lacks(thread, 'Processed'))
        )
      }
      return true
    }
    return threads
      .filter((thread) => !thread.has('TRASH') && matches(thread))
      .slice(offset, offset + max)
  }

const originals = {
  PropertiesService: global.PropertiesService,
  getAiClassifierConfig: global.getAiClassifierConfig,
}

/** A new install with the safe-only file. `threads` is its mail. */
function openAccount({ threads = [], properties = {}, ...options } = {}) {
  const account = createAccount({
    search: mailbox(threads),
    properties: { GEMINI_API_KEY: 'test-key', ...properties },
    ...options,
  })
  global.PropertiesService = account.services.PropertiesService
  return account
}
const existingAccount = (options = {}) =>
  openAccount({ triggers: ALL_TRIGGERS, ...options })

const output = () =>
  [console.log, console.warn, console.error]
    .flatMap((spy) => spy.mock.calls.flat())
    .join('\n')

beforeEach(() => {
  forgetThreads()
  jest.useFakeTimers({ now: NOW })
  global.getAiClassifierConfig = getAiClassifierConfig
  Object.assign(global, sheetCode)
  for (const method of ['log', 'warn', 'error']) {
    jest.spyOn(console, method).mockImplementation(() => {})
  }
})

afterEach(() => {
  jest.useRealTimers()
  jest.restoreAllMocks()
  Object.assign(global, originals)
  Object.keys(sheetCode).forEach((name) => delete global[name])
})

describe.each(COPIES)('%s', (_name, mod) => {
  const process = (account) => mod[PROCESS](undefined, account.services)
  const purge = (account) => mod[PURGE](undefined, account.services)
  const reclassify = (account, options = {}, query = 'in:inbox') =>
    mod.reclassifyThreadsByQuery(query, options, null, account.services)
  const batch = (account, threads) =>
    mod.processThreadBatch(threads, getAiClassifierConfig(), account.services)
  const resume = (account) => account.script.deleteProperty('SAFETY_PAUSED')
  const lastRun = (account) => account.rows('Runs').pop()['Run ID']
  const statement = (options = {}) =>
    createThread({
      attachments: [createAttachment('statement.pdf')],
      ...options,
    })

  /** The recovery sweep takes no services, so it reads the Apps Script globals. */
  const recover = (account) => {
    const names = ['ScriptApp', 'LockService', 'Gmail', 'Drive']
    const before = names.map((name) => [name, global[name]])
    names.forEach((name) => (global[name] = account.services[name]))
    const real = global.safetySheetServices
    global.safetySheetServices = () => account.services.sheetServices
    try {
      return mod.revertAndQueueMissedCareerEmails(account.gmail)
    } finally {
      global.safetySheetServices = real
      before.forEach(([name, value]) => {
        if (value === undefined) delete global[name]
        else global[name] = value
      })
    }
  }

  // Every exported function that can change the account, with its first thread.
  const ENTRY_POINTS = [
    [PROCESS, (account) => process(account)],
    [PURGE, (account) => purge(account)],
    ['processThreadBatch', (account, thread) => batch(account, [thread])],
    [
      'reclassifyThreadsByQuery',
      (account) => reclassify(account, { dryRun: false }),
    ],
    [
      'runRealignmentAudit',
      (account) =>
        mod.runRealignmentAudit('x', { dryRun: false }, null, account.services),
    ],
    [
      'sweepAllUnreadInboxEmails',
      (account) => mod.sweepAllUnreadInboxEmails({}, null, account.services),
    ],
    [
      'runMissedEmailsSweep',
      (account) => mod.runMissedEmailsSweep(null, account.services),
    ],
    ['revertAndQueueMissedCareerEmails', (account) => recover(account)],
    [
      'runLiveAttachmentBackfill',
      (account) => mod.runLiveAttachmentBackfill({}, null, account.services),
    ],
    [
      'persistCanonicalAttachmentsToDrive',
      (account, thread) =>
        mod.persistCanonicalAttachmentsToDrive(
          thread,
          KEEP,
          getAiClassifierConfig(),
          account.services
        ),
    ],
    [
      'cleanConflictingLabels',
      (_account, thread) =>
        mod.cleanConflictingLabels(
          thread,
          KEEP.canonicalDomain,
          KEEP.subLabel,
          getAiClassifierConfig(),
          null,
          _account.services
        ),
    ],
  ]
  // The ones that can archive or trash.
  const MOVERS = ENTRY_POINTS.slice(0, 7)

  describe('dry run', () => {
    const ALLOWED_PROPERTIES = [
      'SAFETY_DEFAULTS',
      'SAFETY_SHEET_ID',
      'SAFETY_SCOPE_START',
      'SAFETY_DRY_RUN_CURSOR',
      'SAFETY_DAILY_COUNTERS',
      'GEMINI_BACKOFF_UNTIL',
      'GEMINI_BACKOFF_FAILURES',
    ]
    const PREVIEW = {
      TRASH_ENABLED: 'true',
      RETENTION_PURGE_ENABLED: 'true',
      AUDIT_DIGEST_EMAIL: 'owner@example.com',
    }

    describe.each(ENTRY_POINTS)('%s', (name, run) => {
      test.each([
        ['archive', ARCHIVE],
        ['trash', TRASH],
      ])('changes nothing and plans the %s', (_kind, answer) => {
        // The purge leaves filed threads alone, so there it is not filed.
        const thread = statement({
          labels: name === PURGE ? [] : ['Household/Property'],
        })
        const account = openAccount({
          threads: [thread],
          properties: PREVIEW,
          gemini: answer,
        })
        const before = account.snapshot()
        run(account, thread)
        expect(account.snapshot()).toBe(before)
        expect(account.gmail.createLabel).not.toHaveBeenCalled()
        expect(account.rows('Journal')).toEqual([])
        expect(account.rows('Plan')).toMatchObject([
          { 'Item ID': thread.getId(), Status: 'planned' },
        ])
        expect(account.rows('Plan')[0].Action).not.toBe('')
        expect(account.rows('Runs')[0].Function).toBe(name)
        expect(ALLOWED_PROPERTIES).toEqual(
          expect.arrayContaining([...new Set(account.script.writes)])
        )
        expect(account.scriptLock.held).toBe(false)
      })
    })

    test('wins on an existing install too', () => {
      const thread = statement()
      const account = existingAccount({
        threads: [thread],
        properties: { DRY_RUN: 'true' },
        gemini: TRASH,
      })
      const before = account.snapshot()
      process(account)
      reclassify(account, { dryRun: false })
      purge(account)
      expect(account.snapshot()).toBe(before)
      expect(account.rows('Plan')).toHaveLength(1)
    })

    test('the plan says what a live run does', () => {
      const thread = statement({ labels: ['Household/Property', 'Mine'] })
      const plan = openAccount({
        threads: [thread],
        properties: { ...PREVIEW, GITHUB_PAT: 'token' },
        gemini: ARCHIVE,
      })
      process(plan)
      const [row] = plan.rows('Plan')
      expect(row.Action).toBe(
        'Remove label Household/Property; Add label Finance/Banking; ' +
          'Save up to 1 attachment to 02_Finance_Legal/Banking in Drive; ' +
          'Write a note to GitHub; Archive; Move to the Updates tab; ' +
          'Add label Processed'
      )
      expect(row.Reason).toMatch(/archive.*0\.99/)

      const live = openAccount({
        threads: [thread],
        properties: LIVE_TRASH,
        gemini: ARCHIVE,
      })
      process(live)
      const [done] = live.rows('Journal')
      expect(done.Before).toBe(row.Before)
      expect(done.After).toBe(row.After)
      expect(JSON.parse(done.After)).toEqual({
        labels: ['Finance/Banking', 'Mine', 'Processed'],
        inInbox: false,
        inTrash: false,
        unread: true,
        category: 'CATEGORY_UPDATES',
      })
    })

    test('a filter is planned, not made', () => {
      const thread = createThread()
      const account = openAccount({ gemini: KEEP })
      const [result] = batch(account, [thread])
      expect(result.filterCreated).toBe(false)
      expect(account.services.Gmail.filters).toEqual([])
      expect(account.rows('Plan')[0].Action).toMatch(/Create a Gmail filter/)
    })

    test('the audit sends no mail and moves no position of a live run', () => {
      const thread = createThread({ labels: ['Processed'] })
      const account = openAccount({ threads: [thread], properties: PREVIEW })
      const report = mod[AUDIT](undefined, account.services)
      expect(report.flaggedCount).toBe(1)
      expect(account.gmail.sendEmail).not.toHaveBeenCalled()
      expect(account.script.getProperty('AUDIT_CLASSIFICATIONS_OFFSET')).toBe(
        null
      )
    })

    test('unzipExistingDriveArchive unpacks nothing', () => {
      const account = openAccount()
      const folder = account.drive.getRootFolder()
      folder.createFile(createAttachment('papers.zip'))
      const before = account.snapshot()
      expect(
        mod.unzipExistingDriveArchive('papers.zip', folder, account.services)
      ).toEqual([])
      expect(account.snapshot()).toBe(before)
      expect(account.rows('Plan')).toMatchObject([
        { 'Item type': 'file', Title: 'papers.zip', Status: 'planned' },
      ])
    })

    test('reclassify reports that it was a dry run', () => {
      const account = openAccount({ threads: [statement()], gemini: ARCHIVE })
      const report = reclassify(account, { dryRun: false })
      expect(report).toMatchObject({ dryRun: true, reclassified: 1 })
    })
  })

  describe('what a dry run sends to Gemini', () => {
    const many = (count) =>
      Array.from({ length: count }, (_, i) =>
        createThread({ id: 't' + i, subject: 'Statement ' + i })
      )
    const sent = (account) => account.requests.gemini.length

    test.each(ENTRY_POINTS.slice(0, 7).filter(([name]) => name !== PURGE))(
      '%s sends an unchanged thread once',
      (_entry, run) => {
        const thread = createThread()
        const account = openAccount({ threads: [thread], gemini: ARCHIVE })
        run(account, thread)
        const first = sent(account)
        expect(first).toBe(1)
        run(account, thread)
        expect(sent(account)).toBe(first)
        expect(account.rows('Plan')).toHaveLength(1)
        thread.reply('other@example.com')
        run(account, thread)
        expect(sent(account)).toBe(first + 1)
      }
    )

    test('a change of the prompt rules sends it again', () => {
      const account = openAccount({ threads: many(1), gemini: ARCHIVE })
      process(account)
      account.script.setProperty('CUSTOM_PROMPT_RULES', 'Be kind')
      process(account)
      expect(sent(account)).toBe(2)
    })

    test('new protection is previewed without a request', () => {
      const account = openAccount({ threads: many(2), gemini: ARCHIVE })
      process(account)
      expect(account.rows('Plan')[0].Action).toContain('Archive')
      account.script.setProperty('PROTECTED_SENDERS', 'example.com')
      process(account)
      expect(sent(account)).toBe(2)
      for (const row of account.rows('Plan')) {
        expect(row.Status).toBe('planned')
        expect(row.Action).not.toContain('Archive')
        expect(row.Reason).toContain('protected-sender')
      }
    })

    test('a row that no longer fits the scope plans nothing', () => {
      const account = openAccount({ threads: many(1), gemini: ARCHIVE })
      process(account)
      account.gmail.createLabel('Try me')
      account.script.setProperty('SCOPE_PRESET', 'test-label')
      account.script.setProperty('SCOPE_TEST_LABEL', 'Try me')
      account.gmail.search.mockImplementation(() => [])
      process(account)
      expect(account.rows('Plan')).toMatchObject([
        { Status: 'no change', Reason: expect.stringContaining('scope') },
      ])
    })

    test('makes at most 20 requests, and the next run goes on', () => {
      const account = openAccount({ threads: many(45), gemini: ARCHIVE })
      process(account)
      expect(sent(account)).toBe(20)
      expect(account.rows('Plan')).toHaveLength(20)
      process(account)
      process(account)
      expect(sent(account)).toBe(45)
      expect(account.rows('Plan')).toHaveLength(45)
      process(account)
      expect(sent(account)).toBe(45)
    })

    test('counts retries and fallback models', () => {
      const account = openAccount({ threads: many(30), gemini: () => null })
      process(account)
      expect(sent(account)).toBeGreaterThan(5)
      expect(sent(account)).toBeLessThanOrEqual(20)
      expect(
        JSON.parse(account.script.getProperty('SAFETY_DAILY_COUNTERS'))
          .geminiRequests
      ).toBe(sent(account))
    })

    test('gives up on a thread after 3 runs', () => {
      const account = openAccount({
        threads: many(1),
        properties: { GEMINI_BACKOFF_FAILURES: '0', SAFETY_DEFAULTS: 'safe' },
        gemini: () => ({ nonsense: true }),
      })
      const counts = []
      for (let i = 0; i < 5; i++) {
        process(account)
        counts.push(sent(account))
        account.script.deleteProperty('GEMINI_BACKOFF_UNTIL')
        account.script.deleteProperty('SAFETY_DAILY_COUNTERS')
      }
      expect(counts[2]).toBeGreaterThan(counts[1])
      expect(counts[4]).toBe(counts[2])
      expect(account.rows('Plan')).toMatchObject([
        { Status: 'failed', Note: expect.stringContaining('Attempt 3 of 3') },
      ])
    })

    test('looks at no more than 250 threads in one run', () => {
      const account = openAccount({ threads: many(300), gemini: ARCHIVE })
      process(account)
      const counters = () =>
        JSON.parse(account.script.getProperty('SAFETY_DAILY_COUNTERS'))
      expect(counters().items).toBeLessThanOrEqual(250)
    })

    test('a run that is killed counts as 6 minutes', () => {
      const account = openAccount({ threads: many(1) })
      let claimed = null
      account.services.classifyFn.mockImplementation(() => {
        claimed = JSON.parse(
          account.script.getProperty('SAFETY_DAILY_COUNTERS')
        ).dryRunMs
        return { ...ARCHIVE }
      })
      process(account)
      expect(claimed).toBe(6 * MINUTE)
      expect(
        JSON.parse(account.script.getProperty('SAFETY_DAILY_COUNTERS')).dryRunMs
      ).toBeLessThan(MINUTE)
    })

    const today = (counters) => ({
      SAFETY_DEFAULTS: 'safe',
      SAFETY_DAILY_COUNTERS: JSON.stringify({
        day: '2026-06-15',
        geminiRequests: 0,
        items: 0,
        dryRunMs: 0,
        ...counters,
      }),
    })

    test.each([
      ['too little run time left', today({ dryRunMs: 15 * MINUTE }), /daily/],
      ['no threads left today', today({ items: 2000 }), /daily/],
      ['no requests left today', today({ geminiRequests: 200 }), /limit/],
      [
        'counters that cannot be read',
        { SAFETY_DEFAULTS: 'safe', SAFETY_DAILY_COUNTERS: 'oops' },
        /SAFETY_DAILY_COUNTERS/,
      ],
      ['a Sheet that is gone', { SAFETY_SHEET_ID: 'gone' }, /review Sheet/],
    ])('sends nothing with %s', (_case, properties, message) => {
      const account = openAccount({
        threads: many(1),
        properties,
        gemini: ARCHIVE,
      })
      process(account)
      expect(sent(account)).toBe(0)
      expect(output()).toMatch(message)
      expect(account.scriptLock.held).toBe(false)
    })

    test('counters of another day start again', () => {
      const account = openAccount({
        threads: many(1),
        properties: today({ day: '2026-06-14', items: 2000 }),
        gemini: ARCHIVE,
      })
      process(account)
      expect(sent(account)).toBe(1)
    })

    test('a plan that cannot be written is not taken as done', () => {
      const account = openAccount({ threads: many(1), gemini: ARCHIVE })
      process(account)
      account.script.setProperty('CUSTOM_PROMPT_RULES', 'New')
      account.script.deleteProperty('SAFETY_DRY_RUN_CURSOR')
      account.userLock.available = false
      process(account)
      expect(account.script.getProperty('SAFETY_DRY_RUN_CURSOR')).toBeNull()
    })

    test('a full Plan stops new threads before they are sent', () => {
      const account = openAccount({ threads: many(1), gemini: ARCHIVE })
      const real = global.safetyReadPlan
      global.safetyReadPlan = (run) => ({ ...real(run), isFull: true })
      process(account)
      expect(sent(account)).toBe(0)
      expect(output()).toMatch(/Plan.*full/)
    })
  })

  describe('a missing part', () => {
    test.each([
      ['a new install', openAccount, {}, /safety-sheet\.gs.*legacy/],
      [
        'an existing install with DRY_RUN',
        existingAccount,
        { DRY_RUN: 'true' },
        /optIn\(\)/,
      ],
    ])('%s without safety-sheet.gs changes nothing', (...args) => {
      const [, open, properties, message] = args
      Object.keys(sheetCode).forEach((name) => delete global[name])
      const thread = statement()
      const account = open({ threads: [thread], properties, gemini: TRASH })
      const before = account.snapshot()
      ENTRY_POINTS.forEach(([, run]) => run(account, thread))
      expect(account.snapshot()).toBe(before)
      expect(account.requests.gemini).toEqual([])
      expect(output().replace(/\n/g, ' ')).toMatch(message)
    })

    test('nor does one without the Gmail advanced service', () => {
      const account = openAccount({ threads: [statement()], properties: LIVE })
      account.services.Gmail = null
      account.services.sheetServices.Gmail = null
      process(account)
      expect(output()).toMatch(/Gmail advanced service/)
      expect(account.gmail.createLabel).not.toHaveBeenCalled()
    })
  })

  describe('trash off', () => {
    describe.each(MOVERS.filter(([name]) => name !== 'processThreadBatch'))(
      '%s',
      (_entry, run) => {
        test.each([
          ['a new', openAccount, LIVE],
          ['an existing', existingAccount, { TRASH_ENABLED: 'false' }],
        ])('holds the thread instead on %s install', (_k, open, properties) => {
          const thread = createThread()
          const account = open({
            threads: [thread],
            properties,
            gemini: TRASH,
          })
          run(account, thread)
          expect(thread.labelNames()).toContain(HOLD_LABEL)
          expect(thread.actions).toEqual([])
          expect(thread.has('INBOX')).toBe(true)
          // Later runs leave it alone.
          const before = account.snapshot()
          const sent = account.requests.gemini.length
          run(account, thread)
          expect(account.snapshot()).toBe(before)
          expect(account.requests.gemini).toHaveLength(sent)
        })
      }
    )

    test('a newer message ends the hold on a new install', () => {
      const thread = createThread()
      const answers = [TRASH, KEEP]
      const account = openAccount({
        threads: [thread],
        properties: LIVE,
        gemini: () => answers.shift(),
      })
      process(account)
      expect(thread.labelNames()).toContain(HOLD_LABEL)
      thread.reply('friend@example.com')
      process(account)
      expect(answers).toEqual([])
      expect(thread.labelNames()).not.toContain(HOLD_LABEL)
    })

    test('a newer message that is unwanted too starts a new hold', () => {
      const thread = createThread()
      const account = openAccount({
        threads: [thread],
        properties: LIVE,
        gemini: TRASH,
      })
      process(account)
      thread.reply('friend@example.com')
      process(account)
      process(account)
      expect(account.requests.gemini).toHaveLength(2)
      expect(thread.labelNames()).toContain(HOLD_LABEL)
    })

    test('a hold stays on an existing install', () => {
      const thread = createThread()
      const account = existingAccount({
        threads: [thread],
        properties: { TRASH_ENABLED: 'false' },
        gemini: TRASH,
      })
      process(account)
      thread.reply('friend@example.com')
      process(account)
      expect(account.requests.gemini).toHaveLength(1)
      expect(thread.labelNames()).toContain(HOLD_LABEL)
    })

    test.each([
      ['trashed', TRASH, ['trash']],
      ['kept', KEEP, []],
    ])('once trash is on, a held thread that is %s is let go', (...args) => {
      const [, answer, actions] = args
      const thread = createThread({ labels: [HOLD_LABEL, 'Processed'] })
      const account = openAccount({
        threads: [thread],
        properties: LIVE_TRASH,
        gemini: answer,
      })
      process(account)
      expect(thread.actions).toEqual(actions)
      expect(thread.labelNames()).not.toContain(HOLD_LABEL)
    })

    test('once trash is on, the purge lets go what it may not trash', () => {
      const thread = createThread({ labels: [HOLD_LABEL, 'Finance/Banking'] })
      const account = openAccount({
        threads: [thread],
        properties: LIVE_TRASH,
      })
      purge(account)
      expect(thread.actions).toEqual([])
      expect(thread.labelNames()).toEqual(['Finance/Banking'])
    })

    test('a low confidence holds nothing', () => {
      const thread = createThread()
      const account = openAccount({
        threads: [thread],
        properties: LIVE,
        gemini: { ...TRASH, confidence: 0.5 },
      })
      process(account)
      expect(thread.labelNames()).not.toContain(HOLD_LABEL)
    })
  })

  describe('protection', () => {
    // A small random generator with a fixed seed, so a failure can be repeated.
    const generator = (seed) => () => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return seed / 2147483648
    }
    const OPEN_SENDERS = ['a@other.example.net', 'Shop <b@shop.example.org>']
    const KEPT_SENDERS = [
      'Friend <friend@example.com>',
      '"School, Office" <office@mail.school.example.com>',
      'FRIEND@EXAMPLE.COM',
    ]
    const KEPT_LABELS = ['Keep', 'keep/Nested', 'Receipts/Tax']

    test.each(MOVERS)('%s never moves a protected thread', (_entry, run) => {
      const random = generator(7)
      const pick = (items) => items[Math.floor(random() * items.length)]
      let moved = 0
      for (let round = 0; round < 24; round++) {
        forgetThreads()
        const from = Array.from({ length: 1 + Math.floor(random() * 4) }, () =>
          pick(OPEN_SENDERS)
        )
        const isProtected = random() < 0.6
        const byLabel = random() < 0.4
        const labels = random() < 0.5 ? ['Mine'] : []
        if (isProtected && byLabel) labels.push(pick(KEPT_LABELS))
        if (isProtected && !byLabel) {
          from[Math.floor(random() * from.length)] = pick(KEPT_SENDERS)
        }
        const thread = createThread({ id: 'round-' + round, from, labels })
        const trashOn = random() < 0.5
        const isNew = random() < 0.5
        const account = (isNew ? openAccount : existingAccount)({
          threads: [thread],
          properties: {
            ...(isNew ? LIVE : {}),
            TRASH_ENABLED: String(trashOn),
            PROTECTED_SENDERS: 'friend@example.com, school.example.com',
            PROTECTED_LABELS: 'Keep, Receipts/Tax',
          },
          gemini: pick([ARCHIVE, TRASH]),
        })
        run(account, thread)
        const kept = thread.labelNames()
        if (isProtected) {
          expect(thread.actions).toEqual([])
          expect(thread.has('INBOX')).toBe(true)
          expect(kept).not.toContain(HOLD_LABEL)
          labels.forEach((name) => expect(kept).toContain(name))
        } else if (thread.actions.length || kept.includes(HOLD_LABEL)) {
          moved++
        }
      }
      // The same runs do act on the threads that are not protected.
      expect(moved).toBeGreaterThan(0)
    })

    test.each([
      [PROCESS, process],
      ['reclassifyThreadsByQuery', (account) => reclassify(account)],
      ['processThreadBatch', (account, thread) => batch(account, [thread])],
    ])('%s never removes a protected label', (_entry, run) => {
      const thread = createThread({
        labels: ['Household/Property', 'Bills', 'Retention/Permanent'],
      })
      const account = existingAccount({
        threads: [thread],
        properties: { PROTECTED_LABELS: 'household, bills, retention' },
        gemini: ARCHIVE,
      })
      run(account, thread)
      expect(thread.labelNames()).toEqual(
        expect.arrayContaining([
          'Household/Property',
          'Bills',
          'Retention/Permanent',
          'Finance/Banking',
        ])
      )
      expect(thread.actions).toEqual([])
    })

    test('a list that cannot be read stops archive and trash', () => {
      const thread = createThread()
      const account = existingAccount({
        threads: [thread],
        properties: { PROTECTED_SENDERS: 'not an address' },
        gemini: TRASH,
      })
      process(account)
      expect(thread.actions).toEqual([])
    })

    test('a message that arrives while the change is recorded counts', () => {
      const thread = createThread()
      const account = openAccount({
        threads: [thread],
        properties: { ...LIVE_TRASH, PROTECTED_SENDERS: 'friend@example.com' },
        gemini: TRASH,
      })
      thread.refresh = () => {
        if (thread.messages.length === 1) thread.reply('friend@example.com')
      }
      process(account)
      expect(thread.actions).toEqual([])
      expect(account.rows('Journal')[0].Status).toBe('failed')
    })

    test.each([
      ['live', LIVE],
      ['dry', {}],
    ])('a %s run logs a protected label that does not exist', (...args) => {
      const account = openAccount({
        properties: { ...args[1], PROTECTED_LABELS: 'Tax Docs' },
      })
      process(account)
      expect(output()).toMatch(/match no label: tax docs/)
    })
  })

  describe('a live run on a new install', () => {
    test.each(MOVERS)('%s can be undone', (_entry, run) => {
      const thread = createThread({
        labels: ['Household/Property', 'Mine'],
        from: ['a@other.example.net', 'b@other.example.net'],
      })
      const own = createThread({ id: 'own', labels: ['Processed'] })
      if (run === purge || _entry === PURGE) {
        thread.modify([], ['L:Household/Property'])
      }
      const state = () => JSON.stringify(thread.messages.map(sorted))
      const sorted = (m) => ({ ...m, labelIds: [...m.labelIds].sort() })
      const before = state()
      const account = openAccount({
        threads: [thread],
        properties: LIVE_TRASH,
        gemini: TRASH,
      })
      run(account, thread)
      expect(state()).not.toBe(before)
      expect(account.rows('Journal')[0]).toMatchObject({
        'Item ID': thread.getId(),
        Status: 'done',
      })
      const result = mod.undoRun(lastRun(account), account.services)
      expect(result).toMatchObject({ ok: true, notUndone: 0, left: 0 })
      expect(state()).toBe(before)
      expect(own.labelNames()).toEqual(['Processed'])
    })

    test('undoRun() without an ID reads SAFETY_UNDO_RUN_ID', () => {
      const thread = createThread()
      const account = openAccount({
        threads: [thread],
        properties: LIVE_TRASH,
        gemini: TRASH,
      })
      process(account)
      expect(mod.undoRun(undefined, account.services).ok).toBe(false)
      expect(output()).toContain(lastRun(account))
      resume(account)
      account.script.setProperty('SAFETY_UNDO_RUN_ID', lastRun(account))
      mod.undoRun(undefined, account.services)
      expect(thread.has('TRASH')).toBe(false)
      expect(account.script.getProperty('SAFETY_PAUSED')).not.toBeNull()
    })

    test('undoRun() says so when the safe-only file is missing', () => {
      Object.keys(sheetCode).forEach((name) => delete global[name])
      const account = openAccount({ properties: LIVE })
      expect(mod.undoRun('run-1', account.services)).toEqual({
        ok: false,
        reason: 'no-sheet-file',
      })
    })

    test('a change that cannot be recorded is not made', () => {
      const thread = statement()
      const account = openAccount({
        threads: [thread],
        properties: LIVE_TRASH,
        gemini: TRASH,
      })
      process(account)
      resume(account)
      const next = createThread({ id: 'next' })
      account.gmail.search.mockImplementation(mailbox([next]))
      account.userLock.available = false
      process(account)
      expect(next.labelNames()).toEqual([])
      expect(next.actions).toEqual([])
    })

    test.each(ENTRY_POINTS)('%s takes the script lock once', (_entry, run) => {
      const thread = statement({ labels: ['Household/Property'] })
      const account = openAccount({
        threads: [thread],
        properties: LIVE_TRASH,
        gemini: KEEP,
      })
      run(account, thread)
      expect(account.scriptLock.waits).toHaveLength(1)
      expect(account.scriptLock.releases).toBe(1)
    })

    test.each(ENTRY_POINTS)('%s stops when the lock is busy', (_e, run) => {
      const thread = statement({ labels: ['Household/Property'] })
      const account = openAccount({
        threads: [thread],
        properties: LIVE_TRASH,
        gemini: TRASH,
      })
      account.scriptLock.available = false
      const before = account.snapshot()
      run(account, thread)
      expect(account.snapshot()).toBe(before)
    })

    test('an idle check of an unchanged thread writes no journal row', () => {
      const thread = createThread({
        from: 'owner@example.com',
        labels: ['Processed', 'Finance/Banking'],
        system: ['INBOX', 'UNREAD', 'CATEGORY_PERSONAL'],
      })
      const account = openAccount({
        threads: [thread],
        properties: {
          ...LIVE,
          FAMILY_EMAILS: 'owner@example.com',
        },
        gemini: KEEP,
      })
      process(account)
      const rows = account.rows('Journal').length
      process(account)
      expect(account.rows('Journal')).toHaveLength(rows)
    })

    test('the second search leaves half of the daily limit for new mail', () => {
      const thread = createThread({ labels: ['Processed'] })
      const account = openAccount({
        threads: [thread],
        properties: {
          ...LIVE,
          SAFETY_DEFAULTS: 'safe',
          SAFETY_DAILY_COUNTERS: JSON.stringify({
            day: '2026-06-15',
            geminiRequests: 0,
            items: 1000,
            dryRunMs: 0,
          }),
        },
      })
      process(account)
      expect(account.queries().some((q) => q.includes('is:unread'))).toBe(false)
    })

    test('the daily request limit leaves the thread untouched', () => {
      const thread = createThread()
      const account = openAccount({
        threads: [thread],
        properties: {
          ...LIVE,
          SAFETY_DEFAULTS: 'safe',
          SAFETY_DAILY_COUNTERS: JSON.stringify({
            day: '2026-06-15',
            geminiRequests: 199,
            items: 0,
            dryRunMs: 0,
          }),
        },
        gemini: () => null,
      })
      process(account)
      expect(account.requests.gemini).toHaveLength(1)
      expect(thread.labelNames()).toEqual([])
    })

    test('Runs lists what undo does not reverse', () => {
      const account = openAccount({
        threads: [statement()],
        properties: LIVE,
        gemini: KEEP,
      })
      batch(account, [statement()])
      expect(account.rows('Runs')[0].Note).toMatch(/filter.*attachments/i)
    })
  })

  describe('what is left for a later dry run', () => {
    const RECENT = new Date('2026-06-14T12:00:00Z')
    const mail = (count, options = {}) =>
      Array.from({ length: count }, (_, i) =>
        createThread({ id: 't' + i, date: RECENT, ...options })
      )
    const sent = (account) => account.requests.gemini.length
    const counters = (account) =>
      JSON.parse(account.script.getProperty('SAFETY_DAILY_COUNTERS'))
    const plan = (account) => account.rows('Plan')
    const editCell = (account, column, text) => {
      const tab = account.spreadsheets.__files[0].getSheetByName('Plan')
      const titles = tab.getDataRange().getValues()[0]
      tab.getRange(2, titles.indexOf(column) + 1, 1, 1).setValues([[text]])
    }

    test.each([
      ['processThreadBatch', batch],
      [
        'reclassifyThreadsByQuery',
        (account) => reclassify(account, { maxThreads: 50 }),
      ],
    ])('%s stops at 20 requests too, and goes on', (_entry, run) => {
      const threads = mail(30)
      const account = openAccount({ threads, gemini: ARCHIVE })
      run(account, threads)
      expect(sent(account)).toBe(20)
      expect(plan(account)).toHaveLength(20)
      run(account, threads)
      expect(sent(account)).toBe(30)
      expect(plan(account)).toHaveLength(30)
    })

    test('250 threads are looked at, and the next run takes the rest', () => {
      const account = openAccount({
        threads: mail(300, { from: 'mum@example.com', system: ['INBOX'] }),
        properties: { FAMILY_EMAILS: 'mum@example.com' },
      })
      process(account)
      expect(plan(account)).toHaveLength(250)
      process(account)
      expect(plan(account)).toHaveLength(300)
      expect(counters(account).items).toBe(300)
    })

    test('a search given more than 250 threads stops there', () => {
      const account = openAccount({
        threads: mail(300, { from: 'mum@example.com' }),
        properties: { FAMILY_EMAILS: 'mum@example.com' },
      })
      reclassify(account, { maxThreads: 1000 })
      expect(plan(account)).toHaveLength(250)
      expect(output()).toMatch(/limit of 250 threads/)
    })

    test.each([
      ['a preset', {}],
      [
        'an own query',
        { SCOPE_PRESET: 'custom', UNPROCESSED_QUERY: 'in:inbox' },
      ],
    ])('rows are updated after a change, with %s', (_case, properties) => {
      const account = openAccount({
        threads: mail(2),
        properties,
        gemini: ARCHIVE,
      })
      process(account)
      // The search finds them no longer, so only Plan knows them.
      account.gmail.search.mockImplementation(() => [])
      account.script.setProperty('PROTECTED_SENDERS', 'example.com')
      process(account)
      expect(sent(account)).toBe(2)
      plan(account).forEach((row) => {
        expect(row).toMatchObject({ Status: 'planned' })
        expect(row.Reason).toContain('protected-sender')
      })
    })

    test('rows are updated for the test label too', () => {
      const account = openAccount({
        threads: mail(1, { labels: ['Try me'] }),
        properties: { SCOPE_PRESET: 'test-label', SCOPE_TEST_LABEL: 'Try me' },
        gemini: ARCHIVE,
      })
      process(account)
      account.script.setProperty('TRASH_ENABLED', 'true')
      process(account)
      expect(sent(account)).toBe(1)
      expect(plan(account)).toMatchObject([{ Status: 'planned' }])
    })

    test('updating a row sends nothing, even without a usable answer', () => {
      const threads = mail(1)
      const account = openAccount({ threads, gemini: ARCHIVE })
      process(account)
      account.gmail.search.mockImplementation(() => [])
      account.script.setProperty('CUSTOM_PROMPT_RULES', 'New rules')
      account.script.setProperty('PROTECTED_SENDERS', 'example.com')
      process(account)
      expect(sent(account)).toBe(1)
      expect(plan(account)).toMatchObject([
        { Status: 'no change', Reason: expect.stringMatching(/later dry run/) },
      ])
      account.gmail.search.mockImplementation(mailbox(threads))
      process(account)
      expect(sent(account)).toBe(2)
      expect(plan(account)).toMatchObject([{ Status: 'planned' }])
    })

    test.each(['oops', '{}'])('an edited AI result %s is not used', (text) => {
      const account = openAccount({ threads: mail(1), gemini: ARCHIVE })
      process(account)
      editCell(account, 'AI result', text)
      process(account)
      expect(sent(account)).toBe(2)
    })

    test('a saved position past the end, or unreadable, starts again', () => {
      const threads = mail(25)
      const account = openAccount({ threads, gemini: ARCHIVE })
      process(account)
      threads.splice(5)
      process(account)
      expect(sent(account)).toBe(20)
      account.script.setProperty('SAFETY_DRY_RUN_CURSOR', 'oops')
      account.script.setProperty('CUSTOM_PROMPT_RULES', 'New rules')
      process(account)
      expect(sent(account)).toBe(25)
    })

    test('a new reply gives a failed thread new attempts', () => {
      const [thread] = mail(1)
      const account = openAccount({
        threads: [thread],
        gemini: () => ({ nonsense: true }),
      })
      const again = () => {
        account.script.deleteProperty('GEMINI_BACKOFF_UNTIL')
        account.script.deleteProperty('SAFETY_DAILY_COUNTERS')
        reclassify(account)
        return plan(account)[0].Note
      }
      expect(again()).toMatch(/^Attempt 1 of 3/)
      expect(again()).toMatch(/^Attempt 2 of 3/)
      expect(again()).toMatch(/^Attempt 3 of 3/)
      const before = sent(account)
      again()
      expect(sent(account)).toBe(before)
      thread.reply('friend@example.com')
      expect(again()).toMatch(/^Attempt 1 of 3/)
    })

    test('a thread is not blamed while Gemini is backing off', () => {
      const account = openAccount({
        threads: mail(1),
        properties: {
          SAFETY_DEFAULTS: 'safe',
          GEMINI_BACKOFF_UNTIL: String(NOW.getTime() + 60 * MINUTE),
        },
        gemini: ARCHIVE,
      })
      reclassify(account)
      process(account)
      expect(plan(account)).toEqual([])
      account.script.deleteProperty('GEMINI_BACKOFF_UNTIL')
      process(account)
      expect(plan(account)).toHaveLength(1)
    })

    test('unread mail that is filed already is listed as left alone', () => {
      const account = openAccount({
        threads: mail(1, { labels: ['Processed', 'Finance/Banking'] }),
        gemini: ARCHIVE,
      })
      process(account)
      expect(sent(account)).toBe(0)
      expect(plan(account)).toMatchObject([{ Status: 'no change' }])
    })

    test('the purge does not hide what the 5-minute run plans', () => {
      const account = openAccount({
        threads: mail(1, { labels: ['Household/Property'] }),
        properties: { RETENTION_PURGE_ENABLED: 'true' },
        gemini: ARCHIVE,
      })
      process(account)
      purge(account)
      expect(plan(account)).toMatchObject([
        { Function: PROCESS, Status: 'planned' },
      ])
    })

    test.each(ENTRY_POINTS.slice(0, 9))(
      '%s lists no new thread when Plan is full',
      (_entry, run) => {
        const [thread] = mail(1, {
          labels: ['Mine'],
          attachments: [createAttachment('statement.pdf')],
        })
        const account = openAccount({
          threads: [thread],
          properties: { RETENTION_PURGE_ENABLED: 'true' },
          gemini: ARCHIVE,
        })
        const real = global.safetyReadPlan
        global.safetyReadPlan = (run) => ({ ...real(run), isFull: true })
        run(account, thread)
        expect(plan(account)).toEqual([])
        expect(sent(account)).toBe(0)
      }
    )

    test('the plan of a backfill names the files', () => {
      const thread = statement({ labels: ['Finance/Banking'] })
      const other = statement({
        id: 'other',
        labels: ['Finance/Banking'],
        attachments: [createAttachment('invoice.pdf', 'Another text')],
      })
      const account = openAccount({ threads: [thread, other] })
      account.drive
        .getRootFolder()
        .createFolder('02_Finance_Legal')
        .createFolder('Banking')
        .createFile(createAttachment('statement.pdf'))
      mod.runLiveAttachmentBackfill({}, null, account.services)
      expect(plan(account).map((row) => row.Action)).toEqual([
        'Tag statement.pdf in 02_Finance_Legal/Banking in Drive',
        'Save invoice.pdf to 02_Finance_Legal/Banking in Drive',
      ])
    })

    test('a move of saved files is planned', () => {
      const account = openAccount({
        threads: [statement({ labels: ['Household/Property'] })],
        gemini: KEEP,
      })
      reclassify(account)
      expect(plan(account)[0].Action).toMatch(
        /Move or update its files in Drive that are filed as Household\/Property/
      )
    })
  })

  describe('a run that cannot go on', () => {
    test.each([
      ['process', process],
      ['reclassify', (account) => reclassify(account)],
      ['purge', purge],
      ['recover', recover],
      ['backfill', (a) => mod.runLiveAttachmentBackfill({}, null, a.services)],
      [
        'batch',
        (account) =>
          batch(
            account,
            ['t0', 't1', 't2'].map((id) => account.gmail.getThreadById(id))
          ),
      ],
    ])('%s stops at the daily limit of threads', (_entry, run) => {
      const threads = [0, 1, 2].map((n) => statement({ id: 't' + n }))
      const account = openAccount({
        threads,
        properties: {
          ...LIVE_TRASH,
          SAFETY_DEFAULTS: 'safe',
          SAFETY_DAILY_COUNTERS: JSON.stringify({
            day: '2026-06-15',
            geminiRequests: 0,
            items: 1999,
            dryRunMs: 0,
          }),
        },
        gemini: KEEP,
      })
      run(account)
      const counters = account.script.getProperty('SAFETY_DAILY_COUNTERS')
      expect(JSON.parse(counters).items).toBe(2000)
      expect(output()).toMatch(/daily limit of threads/)
      const isUntouched = (t) =>
        t.labelNames().length === 0 && t.actions.length === 0
      expect(threads.filter(isUntouched).length).toBeGreaterThanOrEqual(2)
    })

    test('a purge saves what it did before its time is up', () => {
      const threads = [0, 1, 2].map((n) => createThread({ id: 't' + n }))
      const account = openAccount({ threads, properties: LIVE_TRASH })
      const { getLabels } = threads[1]
      threads[1].getLabels = () => {
        jest.setSystemTime(NOW.getTime() + 5 * MINUTE)
        return getLabels()
      }
      expect(purge(account).trashedCount).toBe(2)
      expect(threads[2].actions).toEqual([])
      expect(account.rows('Journal').map((row) => row.Status)).toEqual([
        'done',
        'done',
      ])
    })

    test('counters that break during a run stop it, and free the lock', () => {
      const threads = [0, 1].map((n) => createThread({ id: 't' + n }))
      const account = openAccount({
        threads,
        properties: LIVE,
        gemini: () => {
          account.script.setProperty('SAFETY_DAILY_COUNTERS', '{"day":"x"}')
          return KEEP
        },
      })
      process(account)
      expect(account.requests.gemini).toHaveLength(1)
      expect(output()).toMatch(/Could not finish the run/)
      expect(account.scriptLock.held).toBe(false)
    })

    test('a run over midnight counts on the new day', () => {
      const account = openAccount({
        threads: [createThread()],
        gemini: () => {
          jest.setSystemTime(NOW.getTime() + 24 * 60 * MINUTE)
          return KEEP
        },
      })
      process(account)
      const counters = account.script.getProperty('SAFETY_DAILY_COUNTERS')
      expect(JSON.parse(counters).day).toBe('2026-06-16')
      expect(JSON.parse(counters).dryRunMs).toBe(24 * 60 * MINUTE)
    })

    test('a lock that cannot be read changes nothing', () => {
      const thread = createThread()
      const account = openAccount({ threads: [thread], properties: LIVE })
      account.services.LockService.getScriptLock = () => {
        throw new Error('Service error')
      }
      reclassify(account)
      expect(output()).toMatch(/Nothing was changed: Service error/)
      expect(thread.labelNames()).toEqual([])
    })

    test('labels that cannot be listed do not stop a run', () => {
      const thread = createThread()
      const account = existingAccount({
        threads: [thread],
        properties: { PROTECTED_LABELS: 'Keep' },
        gemini: ARCHIVE,
      })
      const list = account.gmail.getUserLabels
      account.gmail.getUserLabels = () => {
        account.gmail.getUserLabels = list
        throw new Error('Service error')
      }
      process(account)
      expect(output()).toMatch(/Could not check PROTECTED_LABELS/)
      expect(thread.actions).toEqual(['archive'])
    })

    test.each([
      [
        'unzipExistingDriveArchive',
        (a) => mod.unzipExistingDriveArchive('a.zip', null, a.services),
      ],
      ...ENTRY_POINTS.slice(-2),
    ])('%s stops while SAFETY_DEFAULTS is invalid', (_entry, run) => {
      const thread = statement({ labels: ['Household/Property'] })
      const account = openAccount({
        threads: [thread],
        properties: { ...LIVE, SAFETY_DEFAULTS: 'legcay' },
      })
      const before = account.snapshot()
      run(account, thread)
      expect(account.snapshot()).toBe(before)
      expect(account.script.writes).toEqual([])
    })

    test('unzipExistingDriveArchive stops while paused', () => {
      const account = openAccount({
        properties: { ...LIVE, SAFETY_PAUSED: '[]' },
      })
      const folder = account.drive.getRootFolder()
      folder.createFile(createAttachment('a.zip'))
      expect(
        mod.unzipExistingDriveArchive('a.zip', folder, account.services)
      ).toEqual([])
    })
  })

  describe('a change that fails', () => {
    test('a tab that cannot be set is recorded as failed', () => {
      const thread = createThread()
      const account = openAccount({
        threads: [thread],
        properties: LIVE,
        gemini: ARCHIVE,
      })
      account.services.Gmail.Users.Threads.modify.mockImplementation(() => {
        throw new Error('Quota')
      })
      process(account)
      expect(account.rows('Journal')).toMatchObject([
        { Status: 'failed', Note: 'Quota' },
      ])
    })

    test('reclassify and the purge do not count what was not recorded', () => {
      const thread = createThread()
      const account = openAccount({
        threads: [thread],
        properties: { ...LIVE_TRASH, SAFETY_DEFAULTS: 'safe' },
        gemini: TRASH,
      })
      process(account)
      mod.undoRun(lastRun(account), account.services)
      resume(account)
      account.userLock.available = false
      expect(reclassify(account).items).toEqual([])
      expect(purge(account).trashedCount).toBe(0)
      expect(batch(account, [thread])).toMatchObject([
        { status: 'not_changed', archived: false },
      ])
      expect(thread.has('TRASH')).toBe(false)
    })

    test('a hold stays while the journal cannot be read', () => {
      const thread = createThread()
      const account = openAccount({
        threads: [thread],
        properties: LIVE,
        gemini: TRASH,
      })
      process(account)
      thread.reply('friend@example.com')
      global.safetyFindEntries = () => {
        throw new Error('Sheet error')
      }
      process(account)
      expect(account.requests.gemini).toHaveLength(1)
      expect(batch(account, [thread])).toEqual([
        { threadId: 'thread-1', status: 'held' },
      ])
    })

    test('the purge skips a held thread that the search still finds', () => {
      const thread = createThread({ labels: [HOLD_LABEL] })
      const account = openAccount({ threads: [thread], properties: LIVE })
      account.gmail.search.mockImplementation((_q, offset) =>
        offset ? [] : [thread]
      )
      expect(purge(account)).toEqual({ trashedCount: 0, exemptedCount: 0 })
      expect(account.rows('Journal')).toEqual([])
    })

    test('a hold label the owner protects is not taken off', () => {
      const thread = createThread({ labels: [HOLD_LABEL, 'Processed'] })
      const account = openAccount({
        threads: [thread],
        properties: { ...LIVE_TRASH, PROTECTED_LABELS: 'OrganizerBot' },
        gemini: TRASH,
      })
      process(account)
      expect(thread.labelNames()).toContain(HOLD_LABEL)
      expect(account.requests.gemini).toEqual([])
    })

    test('held threads are found again with an own query too', () => {
      const thread = createThread({ labels: [HOLD_LABEL, 'Processed'] })
      const account = openAccount({
        threads: [thread],
        properties: {
          ...LIVE_TRASH,
          SCOPE_PRESET: 'custom',
          UNPROCESSED_QUERY: 'in:inbox -label:Processed',
        },
        gemini: TRASH,
      })
      process(account)
      expect(account.queries()).toContain(
        `label:${HOLD_TERM} newer_than:2y -label:AI/Manual-Review`
      )
      expect(thread.actions).toEqual(['trash'])
    })

    test('an unknown tab is left out of the record', () => {
      const thread = createThread()
      const account = openAccount({
        properties: LIVE,
        gemini: { ...KEEP, category: 'Other' },
      })
      batch(account, [thread])
      expect(JSON.parse(account.rows('Journal')[0].After).category).toBeNull()
    })
  })

  describe('edits to files that are already in Drive', () => {
    const HOUSE = {
      ...KEEP,
      canonicalDomain: '01_Household',
      canonical_label: '01_Household',
      subLabel: 'Household/Property',
    }
    /** Files the thread as HOUSE and then as `next`, live. */
    const fileTwice = (next, options = {}) => {
      const answers = [HOUSE, next]
      const thread = statement(options)
      const account = openAccount({
        threads: [thread],
        properties: LIVE,
        gemini: () => answers.shift(),
      })
      reclassify(account)
      const before = account.drive.tree()
      account.services.Gmail.Users.Threads.get.mockClear()
      reclassify(account)
      return { account, thread, before }
    }
    const fileRows = (account) =>
      account.rows('Journal').filter((row) => row['Item type'] !== 'thread')

    test('a move is recorded and undone, with its description', () => {
      const { account, before } = fileTwice(KEEP)
      const after = account.drive.tree()
      expect(Object.keys(after).join()).toMatch(/Banking\/[^,]*Statement/)
      expect(fileRows(account).length).toBeGreaterThan(0)
      fileRows(account).forEach((row) => expect(row.Status).toBe('done'))
      const undone = mod.undoRun(lastRun(account), account.services)
      expect(undone).toMatchObject({ ok: true, notUndone: 0, left: 0 })
      // New folders stay, the file is back as it was.
      expect(account.drive.tree()).toMatchObject(before)
    })

    test('a name that is taken is not changed before it is recorded', () => {
      const { account, before } = (() => {
        const answers = [HOUSE, KEEP]
        const thread = statement()
        const account = openAccount({
          threads: [thread],
          properties: LIVE,
          gemini: () => answers.shift(),
        })
        reclassify(account)
        const [name] = Object.keys(account.drive.tree())
          .filter((path) => path.endsWith('.pdf'))
          .map((path) => path.split('/').pop())
        const folder = account.drive
          .getRootFolder()
          .createFolder('02_Finance_Legal')
          .createFolder('Banking')
        folder.createFile(createAttachment(name, 'Another document'))
        const before = account.drive.tree()
        reclassify(account)
        return { account, before }
      })()
      expect(Object.keys(account.drive.tree()).join()).toContain('(v2).pdf')
      mod.undoRun(lastRun(account), account.services)
      expect(account.drive.tree()).toEqual(before)
    })

    test('a new label in the same folder updates the file, and undo restores it', () => {
      const { account, before } = fileTwice({
        ...HOUSE,
        subLabel: 'Household/Maintenance',
      })
      expect(fileRows(account).length).toBeGreaterThan(0)
      mod.undoRun(lastRun(account), account.services)
      expect(account.drive.tree()).toMatchObject(before)
    })

    test('a second thread with the same file is added to its description', () => {
      const first = statement()
      const second = statement({ id: 'thread-2' })
      const account = openAccount({
        threads: [first, second],
        properties: LIVE,
        gemini: KEEP,
      })
      batch(account, [first])
      const before = account.drive.tree()
      batch(account, [second])
      expect(JSON.stringify(account.drive.tree())).toContain('thread-2')
      expect(fileRows(account).length).toBeGreaterThan(0)
      mod.undoRun(lastRun(account), account.services)
      expect(account.drive.tree()).toEqual(before)
    })

    test('the backfill records the tag it puts on a file', () => {
      const thread = statement({ labels: ['Finance/Banking'] })
      const account = openAccount({ threads: [thread], properties: LIVE })
      const folder = account.drive
        .getRootFolder()
        .createFolder('02_Finance_Legal')
        .createFolder('Banking')
      folder.createFile(createAttachment('statement.pdf'))
      const before = account.drive.tree()
      const report = mod.runLiveAttachmentBackfill({}, null, account.services)
      expect(report.taggedCount).toBe(1)
      expect(JSON.stringify(account.drive.tree())).toContain('AI_INDEXED')
      mod.undoRun(lastRun(account), account.services)
      expect(account.drive.tree()).toEqual(before)
    })

    test('an edit that cannot be recorded is skipped', () => {
      const first = statement()
      const second = statement({ id: 'thread-2' })
      const account = openAccount({
        threads: [first, second],
        properties: LIVE,
        gemini: KEEP,
      })
      batch(account, [first])
      const before = JSON.stringify(account.drive.tree())
      account.services.Drive.Files.get.mockImplementation(() => {
        throw new Error('Drive is down')
      })
      batch(account, [second])
      expect(JSON.stringify(account.drive.tree())).toBe(before)
    })

    test('a move that cannot be recorded leaves the file, for a retry', () => {
      const answers = [HOUSE, KEEP]
      const thread = statement()
      const account = openAccount({
        threads: [thread],
        properties: LIVE,
        gemini: () => answers.shift(),
      })
      reclassify(account)
      const files = () =>
        Object.keys(account.drive.tree()).filter((p) => p.endsWith('.pdf'))
      const before = files()
      account.services.Drive.Files.get.mockImplementation(() => {
        throw new Error('Drive is down')
      })
      reclassify(account)
      expect(files()).toEqual(before)
      expect(thread.labelNames()).toContain('AI/Needs-Retry')
      expect(thread.labelNames()).not.toContain('Processed')
    })

    test('properties that cannot be set are recorded as failed', () => {
      const account = openAccount({ properties: LIVE, gemini: KEEP })
      batch(account, [statement()])
      Object.values(account.drive.store).forEach((file) => {
        file.properties = {}
      })
      account.services.Drive.Files.update.mockImplementation(() => {
        throw new Error('Drive is down')
      })
      batch(account, [statement()])
      expect(fileRows(account)).toMatchObject([{ Status: 'failed' }])
      expect(output()).toMatch(/repairIndexedFileProperties_.*not changed/)
    })

    test('an unpacked archive moves with its folder, and back', () => {
      const answers = [HOUSE, KEEP]
      const thread = statement({ attachments: [createAttachment('docs.zip')] })
      const account = openAccount({
        threads: [thread],
        properties: LIVE,
        gemini: () => answers.shift(),
      })
      account.services.Utilities.unzip = () => [
        createAttachment('inside.pdf', 'Inside'),
      ]
      reclassify(account)
      const before = account.drive.tree()
      expect(Object.keys(before).join()).toMatch(/inside\.pdf/)
      reclassify(account)
      expect(fileRows(account).map((row) => row['Item type'])).toContain(
        'folder'
      )
      const moved = Object.keys(account.drive.tree()).join()
      expect(moved).toMatch(/Banking\/[^,]*\/inside\.pdf/)
      mod.undoRun(lastRun(account), account.services)
      expect(account.drive.tree()).toMatchObject(before)
    })

    test('the backfill records the move out of an old folder', () => {
      const thread = statement({ labels: ['Finance/Receipts'] })
      const account = openAccount({ threads: [thread], properties: LIVE })
      account.drive
        .getRootFolder()
        .createFolder('02_Finance_Legal')
        // Where files with this label went before it got a shared folder.
        .createFolder('Receipts')
        .createFile(createAttachment('statement.pdf'))
      const before = account.drive.tree()
      mod.runLiveAttachmentBackfill({}, null, account.services)
      expect(
        fileRows(account).some((row) => row.Action.startsWith('Move to'))
      ).toBe(true)
      mod.undoRun(lastRun(account), account.services)
      expect(account.drive.tree()).toMatchObject(before)
    })
  })

  describe('what the review of this change found', () => {
    const RECENT = { date: new Date('2026-06-14T00:00:00Z') }
    const NEW_RULES = ['PROTECTED_SENDERS', 'other@example.org']
    const labelIds = (thread) =>
      thread.messages.map((m) => [...m.labelIds].sort())

    test.each([
      ['the trash', { TRASH_ENABLED: 'true' }, TRASH],
      ['the archive', {}, ARCHIVE],
      ['a hold', {}, TRASH],
    ])(
      'mail that arrives before the change is made stops %s',
      (_kind, properties, answer) => {
        const thread = createThread(RECENT)
        const account = openAccount({
          threads: [thread],
          properties: { ...LIVE, ...properties },
          gemini: answer,
        })
        thread.refresh = jest.fn(() => {
          if (thread.messages.length === 1)
            thread.reply('new@other.example.net')
        })
        process(account)
        expect(thread.messages).toHaveLength(2)
        expect(labelIds(thread)).toEqual([
          ['INBOX', 'UNREAD'],
          ['INBOX', 'UNREAD'],
        ])
        expect(account.rows('Journal')[0]).toMatchObject({
          Status: 'failed',
          Note: expect.stringContaining('A new message arrived'),
        })
        // The next run decides about all of it, and undo takes all of it back.
        process(account)
        expect(thread.labelNames()).toContain('Processed')
        mod.undoRun(lastRun(account), account.services)
        expect(labelIds(thread)).toEqual([
          ['INBOX', 'UNREAD'],
          ['INBOX', 'UNREAD'],
        ])
      }
    )

    test('a protected label that is added at the last moment counts', () => {
      const thread = createThread(RECENT)
      const account = openAccount({
        threads: [thread],
        properties: { ...LIVE_TRASH, PROTECTED_LABELS: 'Mine' },
        gemini: TRASH,
      })
      thread.refresh = () => thread.modify(['L:Mine'], [])
      process(account)
      expect(thread.actions).toEqual([])
      expect(account.rows('Journal')[0]).toMatchObject({
        Status: 'failed',
        Note: expect.stringContaining('No trash'),
      })
    })

    test('a thread whose state cannot be read is sent in 3 runs at most', () => {
      const thread = createThread(RECENT)
      const account = openAccount({ threads: [thread], gemini: KEEP })
      process(account)
      account.services.Gmail.Users.Threads.get.mockImplementation(() => {
        throw new Error('Try again later')
      })
      // Each newer message starts the count again.
      for (const from of ['a@other.example.net', 'b@other.example.net']) {
        thread.reply(from)
        account.requests.gemini.length = 0
        for (let i = 0; i < 6; i++) process(account)
        expect(account.rows('Plan')[0]).toMatchObject({
          Status: 'failed',
          Note: expect.stringMatching(/^Attempt 3 of 3/),
        })
        expect(account.requests.gemini.length).toBeLessThanOrEqual(3)
        expect(account.requests.gemini.length).toBeGreaterThan(0)
      }
    })

    test('a new message restarts the failure count of a purge', () => {
      const thread = createThread(RECENT)
      const account = openAccount({ threads: [thread], gemini: KEEP })
      process(account)
      account.services.Gmail.Users.Threads.get.mockImplementation(() => {
        throw new Error('Try again later')
      })
      for (let i = 0; i < 4; i++) purge(account)
      thread.reply('a@other.example.net')
      const notes = []
      for (let i = 0; i < 5; i++) {
        purge(account)
        notes.push(account.rows('Plan')[0].Note)
      }
      notes.forEach((note) => expect(note).not.toMatch(/Attempt [4-9] of 3/))
    })

    test('a dry run with trash on lists the threads a live run held', () => {
      const thread = createThread({
        ...RECENT,
        labels: [HOLD_LABEL, 'Processed'],
        system: ['INBOX'],
      })
      const account = openAccount({
        threads: [thread],
        properties: { TRASH_ENABLED: 'true' },
        gemini: TRASH,
      })
      process(account)
      expect(account.rows('Plan')).toMatchObject([
        { Status: 'planned', Action: expect.stringContaining('Move to trash') },
      ])
      account.script.setProperty('DRY_RUN', 'false')
      process(account)
      expect(thread.actions).toEqual(['trash'])
    })

    test.each([
      [PROCESS, (account) => process(account)],
      [
        'sweepAllUnreadInboxEmails',
        (account) => mod.sweepAllUnreadInboxEmails({}, null, account.services),
      ],
    ])('%s does not keep a held row out of date', (_entry, run) => {
      const thread = createThread(RECENT)
      const account = openAccount({ threads: [thread], gemini: TRASH })
      run(account)
      thread.modify(['L:' + HOLD_LABEL], [])
      account.script.setProperty(...NEW_RULES)
      run(account)
      expect(account.rows('Plan')).toMatchObject([
        { Status: 'no change', Reason: 'A live run leaves it as it is' },
      ])
    })

    test('the recovery sweep updates rows by the rule that made them', () => {
      const thread = createThread(RECENT)
      const account = openAccount({ gemini: ARCHIVE })
      let isFound = true
      account.gmail.search.mockImplementation((query) =>
        isFound && !query.includes('Employment') ? [thread] : []
      )
      mod.runMissedEmailsSweep(null, account.services)
      const [{ Action: planned }] = account.rows('Plan')
      expect(planned).toContain('Archive')
      isFound = false
      account.script.setProperty(...NEW_RULES)
      mod.runMissedEmailsSweep(null, account.services)
      expect(account.rows('Plan')).toMatchObject([
        { Status: 'planned', Action: planned },
      ])
    })

    test.each([
      ['the 5-minute run', (account) => process(account)],
      ['a batch', (account, thread) => batch(account, [thread])],
    ])('labels that cannot be read do not stop %s', (_entry, run) => {
      const thread = createThread()
      const account = existingAccount({ threads: [thread], gemini: KEEP })
      thread.getLabels = () => {
        throw new Error('Gmail is not available')
      }
      run(account, thread)
      expect(thread.labelNames()).toEqual(['Finance/Banking', 'Processed'])
    })

    test('a failed look for held threads does not stop an existing install', () => {
      const thread = createThread()
      const account = existingAccount({ threads: [thread], gemini: KEEP })
      const find = account.gmail.getUserLabelByName
      account.gmail.getUserLabelByName = (name) => {
        if (name === HOLD_LABEL) throw new Error('Gmail is not available')
        return find(name)
      }
      process(account)
      expect(thread.labelNames()).toContain('Processed')
    })

    describe('a thread that failed 3 times', () => {
      const failThreeTimes = (run = process) => {
        const thread = createThread({ ...RECENT, from: 'bills@example.net' })
        const account = openAccount({
          threads: [thread],
          gemini: () => null,
        })
        for (let i = 0; i < 3; i++) {
          run(account, [thread])
          account.script.deleteProperty('GEMINI_BACKOFF_UNTIL')
        }
        expect(account.rows('Plan')[0].Note).toMatch(/^Attempt 3 of 3/)
        account.requests.gemini.length = 0
        return { account, thread }
      }

      test.each([
        [PROCESS, process],
        ['processThreadBatch', batch],
      ])('stays failed in %s, without a request', (_entry, run) => {
        const { account, thread } = failThreeTimes(run)
        account.script.setProperty(...NEW_RULES)
        run(account, [thread])
        expect(account.requests.gemini).toEqual([])
        expect(account.rows('Plan')).toMatchObject([
          { Status: 'failed', Note: expect.stringMatching(/^Attempt 3 of 3/) },
        ])
      })

      test('is previewed once a rule files it without Gemini', () => {
        const { account } = failThreeTimes()
        account.script.setProperty('BILLING_SENDER_DOMAINS', 'example.net')
        process(account)
        expect(account.requests.gemini).toEqual([])
        expect(account.rows('Plan')).toMatchObject([
          { Status: 'planned', Action: expect.stringContaining('Add label') },
        ])
      })
    })
  })

  describe('what the second review of this change found', () => {
    const OLD = { from: 'news@example.net' }
    const RECENT = { date: new Date('2026-06-14T00:00:00Z') }
    /** Purges three threads, with `event` when the last one is looked at. */
    const purgeWith = (event, options = {}) => {
      const threads = [0, 1, 2].map((n) =>
        createThread({ ...OLD, id: 't' + n })
      )
      const account = openAccount({
        threads,
        properties: LIVE_TRASH,
        ...options,
      })
      const { getLabels } = threads[2]
      threads[2].getLabels = () => {
        threads[2].getLabels = getLabels
        event(threads, account)
        return getLabels()
      }
      return { account, threads, result: purge(account) }
    }

    test('a purge that saw a pause leaves its queue, even if the pause ends', () => {
      const isPaused = { now: false }
      const threads = [0, 1, 2].map((n) =>
        createThread({ ...OLD, id: 't' + n })
      )
      const account = openAccount({ threads, properties: LIVE_TRASH })
      const { getProperty } = account.script
      const { getMessages } = threads[1]
      threads[1].getMessages = () => {
        isPaused.now = true
        return getMessages()
      }
      // One read sees the pause. Then an install function has ended it.
      account.script.getProperty = (key) => {
        if (key !== 'SAFETY_PAUSED' || !isPaused.now) return getProperty(key)
        isPaused.now = false
        threads[1].getMessages = getMessages
        return '[]'
      }
      expect(purge(account).trashedCount).toBe(0)
      threads.forEach((thread) => expect(thread.actions).toEqual([]))
      expect(account.rows('Journal')).toEqual([])
      // The next purge starts with the threads that were left.
      expect(getProperty('RETENTION_PURGE_OFFSET')).toBe(null)
      expect(purge(account).trashedCount).toBe(3)
    })

    test.each([
      ['a new message', (t) => t.reply('news@example.net'), {}],
      ['a star', (t) => (t.hasStarredMessages = () => true), {}],
      [
        'a label of the classifier',
        (t) => t.addLabel({ getName: () => 'Finance/Banking' }),
        {},
      ],
      [
        'a reply of the owner',
        (t) => t.reply('owner@example.com'),
        { TRASH_ENABLED: 'false' },
      ],
    ])('%s keeps a thread that waits in the queue', (_what, edit, more) => {
      const { account, threads, result } = purgeWith(([first]) => edit(first), {
        properties: { ...LIVE_TRASH, ...more },
      })
      expect(result.trashedCount).toBe(more.TRASH_ENABLED ? 0 : 2)
      expect(threads[0].actions).toEqual([])
      expect(threads[0].labelNames()).not.toContain(HOLD_LABEL)
      expect(account.rows('Journal').map((row) => row.Status)).toEqual([
        'failed',
        'done',
        'done',
      ])
    })

    test('mail that arrives while Gemini answers stops the trash', () => {
      const thread = createThread(RECENT)
      const account = openAccount({
        threads: [thread],
        properties: LIVE_TRASH,
        gemini: () => {
          if (thread.messages.length === 1) thread.reply('friend@example.com')
          return TRASH
        },
      })
      process(account)
      expect(thread.actions).toEqual([])
      expect(account.rows('Journal')[0].Status).toBe('failed')
    })

    test('nothing is changed while the pause cannot be read', () => {
      const thread = createThread(RECENT)
      const account = openAccount({
        threads: [thread],
        properties: LIVE_TRASH,
        gemini: () => {
          const { getProperty } = account.script
          account.script.getProperty = (key) => {
            if (key === 'SAFETY_PAUSED') throw new Error('Service error')
            return getProperty(key)
          }
          return TRASH
        },
      })
      process(account)
      expect(thread.actions).toEqual([])
      expect(thread.labelNames()).toEqual([])
      expect(account.scriptLock.held).toBe(false)
    })

    test('no file is saved while the pause cannot be read', () => {
      const account = openAccount({ threads: [], properties: LIVE })
      const thread = statement(RECENT)
      const { getProperty } = account.script
      account.gmail.search.mockImplementation(mailbox([thread]))
      account.services.classifyFn = () => {
        account.script.getProperty = (key) => {
          if (key === 'SAFETY_PAUSED') throw new Error('Service error')
          return getProperty(key)
        }
        return { ...KEEP }
      }
      process(account)
      expect(account.drive.created).toEqual([])
    })

    test('a pause stops an archive that is being unpacked', () => {
      const thread = statement({
        ...RECENT,
        attachments: [createAttachment('docs.zip')],
      })
      const account = openAccount({
        threads: [thread],
        properties: LIVE,
        gemini: KEEP,
      })
      account.services.Utilities.unzip = () =>
        ['one.pdf', 'two.pdf'].map((name) => createAttachment(name, name))
      const { created } = account.drive
      created.push = (...names) => {
        if (/one/.test(names[0])) mod.pauseAll(account.services)
        return Array.prototype.push.apply(created, names)
      }
      const cache = { get: () => null, put: jest.fn(), remove: jest.fn() }
      account.services.CacheService = { getScriptCache: () => cache }
      process(account)
      // A pause is no failure of this thread.
      const keys = [...cache.put.mock.calls, ...cache.remove.mock.calls]
      expect(keys.flat().join()).not.toMatch(/retry_count_/)
      expect(created.join()).toMatch(/one/)
      expect(created.join()).not.toMatch(/two/)
      expect(thread.labelNames()).not.toContain('Processed')
    })

    test.each(['statement.pdf', 'docs.zip'])(
      'a pause stops the copies of %s, which two threads share',
      (name) => {
        const HOUSE = {
          ...KEEP,
          canonicalDomain: '01_Household',
          canonical_label: '01_Household',
          subLabel: 'Household/Property',
        }
        // What is made in Drive when the first thread gets another label.
        const madeWith = (pauseAfter) => {
          forgetThreads()
          let answer = HOUSE
          const threads = ['a', 'b'].map((id) =>
            createThread({
              ...RECENT,
              id,
              attachments: [createAttachment(name)],
            })
          )
          const account = openAccount({
            threads,
            properties: LIVE,
            gemini: () => answer,
          })
          account.services.Utilities.unzip = () => [
            createAttachment('one.pdf', 'one'),
          ]
          batch(account, threads)
          const { created } = account.drive
          const before = created.length
          created.push = (...names) => {
            Array.prototype.push.apply(created, names)
            if (created.length - before === pauseAfter) {
              mod.pauseAll(account.services)
            }
          }
          answer = KEEP
          account.gmail.search.mockImplementation(mailbox([threads[0]]))
          reclassify(account)
          return created.slice(before)
        }
        const all = madeWith(0)
        expect(all.at(-1)).toMatch(/^file/)
        for (let n = 1; n < all.length; n++) {
          expect(madeWith(n)).toEqual(all.slice(0, n))
        }
      }
    )

    test('a pause stops a Gmail filter', () => {
      const thread = createThread(RECENT)
      const account = openAccount({
        threads: [thread],
        properties: { ...LIVE, AUTO_FILTER_THRESHOLD: '0.5' },
        gemini: KEEP,
      })
      const { Filters } = account.services.Gmail.Users.Settings
      const create = jest.spyOn(Filters, 'create')
      const list = jest.spyOn(Filters, 'list').mockImplementation(() => {
        mod.pauseAll(account.services)
        return {}
      })
      batch(account, [thread])
      expect(list).toHaveBeenCalled()
      expect(create).not.toHaveBeenCalled()
    })

    test('the purge lists a thread that Gemini could not classify', () => {
      const thread = createThread({ ...OLD, ...RECENT })
      const account = openAccount({
        threads: [thread],
        properties: { TRASH_ENABLED: 'true', RETENTION_PURGE_ENABLED: 'true' },
        gemini: () => null,
      })
      const preview = () => {
        process(account)
        account.script.deleteProperty('GEMINI_BACKOFF_UNTIL')
      }
      for (let i = 0; i < 3; i++) preview()
      thread.getLastMessageDate = () => new Date('2020-01-01T00:00:00Z')
      purge(account)
      expect(account.rows('Plan')).toMatchObject([
        { Function: PURGE, Status: 'planned', Action: 'Move to trash' },
      ])
      // And the 5-minute run does not send it to Gemini once more.
      account.requests.gemini.length = 0
      preview()
      expect(account.requests.gemini).toEqual([])
      expect(account.rows('Plan')[0].Status).toBe('planned')
    })

    test('a preview after a live run shows that a held thread is skipped', () => {
      const thread = createThread(RECENT)
      const account = openAccount({ threads: [thread], gemini: TRASH })
      process(account)
      expect(account.rows('Plan')[0].Status).toBe('planned')
      account.script.setProperty('DRY_RUN', 'false')
      process(account)
      expect(thread.labelNames()).toContain(HOLD_LABEL)
      account.script.setProperty('DRY_RUN', 'true')
      process(account)
      expect(account.rows('Plan')[0].Status).toBe('no change')
    })

    test('a filed thread is not planned again when a setting changes', () => {
      const thread = createThread(RECENT)
      const account = openAccount({
        threads: [thread],
        properties: { PROTECTED_SENDERS: 'sender@example.com' },
        gemini: TRASH,
      })
      process(account)
      account.script.setProperty('DRY_RUN', 'false')
      process(account)
      expect(thread.labelNames()).toContain('Processed')
      account.script.setProperty('DRY_RUN', 'true')
      account.script.setProperty('PROTECTED_SENDERS', '')
      process(account)
      expect(account.rows('Plan')[0].Status).toBe('no change')
      account.script.setProperty('DRY_RUN', 'false')
      process(account)
      expect(thread.labelNames()).not.toContain(HOLD_LABEL)
    })

    test.each([
      ['waits for the review of the owner', ['L:AI/Manual-Review']],
      ['is filed and starred', ['L:Processed', 'STARRED']],
    ])('a thread that %s is not planned again', (_what, labelIds) => {
      const thread = createThread({ ...RECENT, subject: 'Offer Letter' })
      const account = openAccount({ threads: [thread], gemini: TRASH })
      process(account)
      expect(account.rows('Plan')[0].Status).toBe('planned')
      thread.modify(labelIds, [])
      account.script.setProperty('PROTECTED_LABELS', 'Mine')
      // No search of a live run finds it.
      account.gmail.search.mockImplementation(() => [])
      process(account)
      expect(account.rows('Plan')).toMatchObject([
        { Status: 'no change', Action: '' },
      ])
    })

    test('an answer that another function stored is no plan for mail in review', () => {
      const thread = createThread(RECENT)
      const account = openAccount({
        threads: [thread],
        properties: { TRASH_ENABLED: 'true' },
        gemini: TRASH,
      })
      process(account)
      expect(account.rows('Plan')[0].Action).toMatch(/trash/)
      thread.modify(['L:AI/Manual-Review'], [])
      // The other function previews it, and the 5-minute run finds a new reply.
      account.script.setProperty('PROTECTED_LABELS', 'Mine')
      process(account)
      expect(account.rows('Plan')[0].Action).toBe('')
      account.script.setProperty('DRY_RUN', 'false')
      process(account)
      expect(thread.actions).toEqual([])
    })

    test('a filed thread with an unread message that has no star is planned', () => {
      const thread = createThread({
        ...RECENT,
        subject: 'Offer Letter',
        from: ['a@example.com', 'b@example.com'],
        labels: ['Processed'],
      })
      thread.messages[0].labelIds.push('STARRED')
      const account = openAccount({ threads: [thread], gemini: TRASH })
      process(account)
      const [{ Status: status }] = account.rows('Plan')
      account.script.setProperty('PROTECTED_LABELS', 'Mine')
      account.gmail.search.mockImplementation(() => [])
      process(account)
      expect(status).toBe('planned')
      expect(account.rows('Plan')[0].Status).toBe('planned')
    })

    test.each([TRASH, ARCHIVE])(
      'an existing install finishes the thread it is changing (%#)',
      (answer) => {
        const labelsAfter = (pauseAt) => {
          forgetThreads()
          const threads = ['t0', 't1'].map((id) =>
            createThread({ ...RECENT, id, labels: ['Household/Property'] })
          )
          const account = existingAccount({ threads, gemini: answer })
          const { addLabel } = threads[0]
          let count = 0
          threads[0].addLabel = (label) => {
            addLabel(label)
            if (++count === pauseAt) mod.pauseAll(account.services)
          }
          process(account)
          expect(count).toBeGreaterThan(1)
          return threads.map((t) => t.messages[0].labelIds.slice().sort())
        }
        const [whole] = labelsAfter(0)
        const [first, second] = labelsAfter(1)
        expect(first).toEqual(whole)
        expect(second).not.toContain('L:Processed')
      }
    )

    test('a purge that is out of time does not read the rest of its queue', () => {
      const threads = Array.from({ length: 6 }, (_, n) =>
        createThread({ ...OLD, id: 't' + n })
      )
      const account = openAccount({ threads, properties: LIVE_TRASH })
      const { moveToTrash } = threads[0]
      let readsBefore = null
      const { get } = account.services.Gmail.Users.Threads
      threads[0].moveToTrash = () => {
        moveToTrash()
        jest.setSystemTime(Date.now() + 330 * 1000)
        readsBefore = get.mock.calls.length
      }
      purge(account)
      expect(threads.map((t) => t.has('TRASH'))).toEqual(
        threads.map((_t, n) => n === 0)
      )
      const statuses = account.rows('Journal').map((row) => row.Status)
      expect(statuses).toEqual(['done', ...Array(5).fill('undone')])
      // The first thread after the stop, and no other.
      const later = get.mock.calls.slice(readsBefore).map((call) => call[1])
      expect(new Set(later)).toEqual(new Set(['t1']))
    })

    test('a thread that cannot be opened does not stop the preview', () => {
      const threads = [0, 1].map((n) =>
        createThread({ ...RECENT, id: 't' + n })
      )
      const account = openAccount({ threads, gemini: ARCHIVE })
      process(account)
      account.script.setProperty('PROTECTED_SENDERS', 'example.com')
      threads.shift()
      const open = account.gmail.getThreadById.getMockImplementation()
      account.gmail.search.mockImplementation(() => [])
      account.gmail.getThreadById.mockImplementation((id) => {
        if (id === 't0') throw new Error('Invalid argument')
        return open(id)
      })
      process(account)
      const actions = account.rows('Plan').map((row) => row.Action)
      expect(actions[0]).toBe('')
      expect(actions[1]).toMatch(/Add label/)
      expect(actions[1]).not.toMatch(/Archive/)
    })

    test.each([
      ['NOTE_EXCLUDED_SUBLABELS', 'Finance/*'],
      ['AUTO_FILTER_THRESHOLD', '0.5'],
      ['ALLOW_DYNAMIC_SUBFOLDERS', 'true'],
      ['GITHUB_PAT', 'token'],
    ])('a change of %s marks the plan as out of date', (key, value) => {
      const thread = createThread(RECENT)
      const account = openAccount({ threads: [thread], gemini: ARCHIVE })
      process(account)
      const [{ 'Rules hash': hash }] = account.rows('Plan')
      account.script.setProperty(key, value)
      process(account)
      expect(account.rows('Plan')[0]['Rules hash']).not.toBe(hash)
    })

    test.each([
      ['true', true],
      ['false', false],
    ])(
      'with the purge %s, old held mail is left to it: %s',
      (value, isLeft) => {
        const thread = createThread({ labels: [HOLD_LABEL, 'Processed'] })
        const account = openAccount({
          threads: [thread],
          properties: { ...LIVE_TRASH, RETENTION_PURGE_ENABLED: value },
          gemini: TRASH,
        })
        process(account)
        const query = account
          .queries()
          .find((q) => q.includes('label:' + HOLD_TERM))
        expect(query.includes('newer_than:2y')).toBe(isLeft)
      }
    )

    test('Runs says what undo does not reverse, also when the counters break', () => {
      const thread = statement(RECENT)
      const account = openAccount({
        threads: [thread],
        properties: LIVE,
        gemini: () => {
          account.script.setProperty('SAFETY_DAILY_COUNTERS', '{}')
          return KEEP
        },
      })
      process(account)
      expect(account.rows('Runs')[0].Note).toMatch(/saved attachments/)
      expect(account.scriptLock.held).toBe(false)
    })

    test('reclassify stops when it cannot mark threads as processed', () => {
      const thread = createThread(RECENT)
      const account = openAccount({
        threads: [thread],
        properties: LIVE_TRASH,
        gemini: TRASH,
      })
      const create = account.gmail.createLabel.getMockImplementation()
      account.gmail.createLabel.mockImplementation((name) => {
        if (name === 'Processed') throw new Error('Quota')
        return create(name)
      })
      expect(() => reclassify(account)).toThrow('No label Processed')
      expect(thread.actions).toEqual([])
      expect(account.scriptLock.held).toBe(false)
    })
  })

  describe('pause, resume and uninstall', () => {
    test.each([
      ['a new', openAccount, LIVE_TRASH],
      ['an existing', existingAccount, {}],
    ])(
      'while paused, nothing runs on %s install',
      (_kind, open, properties) => {
        const thread = statement({ labels: ['Processed'] })
        const account = open({
          threads: [thread],
          properties: {
            ...properties,
            SAFETY_PAUSED: '[]',
            AUDIT_DIGEST_EMAIL: 'owner@example.com',
          },
          gemini: TRASH,
        })
        const before = account.snapshot()
        ENTRY_POINTS.forEach(([, run]) => run(account, thread))
        mod[AUDIT](undefined, account.services)
        expect(account.snapshot()).toBe(before)
        expect(account.requests.gemini).toEqual([])
        expect(output()).toMatch(/paused/)
      }
    )

    test.each([
      ['a new', openAccount, LIVE_TRASH],
      ['an existing', existingAccount, {}],
    ])(
      'a pause stops a run before its next thread on %s install',
      (...args) => {
        const [, open, properties] = args
        const threads = [1, 2, 3].map((n) => createThread({ id: 't' + n }))
        const account = open({
          threads,
          properties,
          gemini: () => {
            if (account.requests.gemini.length === 2) {
              mod.pauseAll(account.services)
            }
            return TRASH
          },
        })
        process(account)
        expect(account.requests.gemini).toHaveLength(2)
        expect(threads[0].actions).toEqual(['trash'])
        expect(threads[2].actions).toEqual([])
      }
    )

    test.each([
      ['a new', openAccount],
      ['an existing', existingAccount],
    ])('they touch only their own triggers on %s install', (_kind, open) => {
      const account = open()
      mod.setupFiveMinuteTrigger(account.services)
      account.scriptApp.newTrigger('mine').timeBased().create()
      const before = account.scriptApp.__handlers().sort()
      expect(before.length).toBeGreaterThan(2)
      expect(mod.pauseAll(account.services).ok).toBe(true)
      expect(account.scriptApp.__handlers()).toEqual(['mine'])
      expect(mod.resumeAll(account.services).ok).toBe(true)
      expect(account.scriptApp.__handlers().sort()).toEqual(before)
      expect(mod.uninstall(account.services).ok).toBe(true)
      expect(account.scriptApp.__handlers()).toEqual(['mine'])
      expect(output()).toMatch(/Gmail filters/)
    })

    test('resumeAll() restores the 4-hour audit', () => {
      const account = openAccount()
      mod.setupFiveMinuteTrigger(account.services)
      mod.setupFourHourAuditTrigger(account.services)
      mod.pauseAll(account.services)
      mod.resumeAll(account.services)
      const audit = account.scriptApp
        .getProjectTriggers()
        .find((t) => t.getHandlerFunction() === AUDIT)
      expect(audit.schedule).toEqual({ everyHours: 4 })
    })

    test('an install function ends the pause', () => {
      const account = openAccount()
      mod.setupFiveMinuteTrigger(account.services)
      mod.pauseAll(account.services)
      mod.setupFiveMinuteTrigger(account.services)
      expect(account.script.getProperty('SAFETY_PAUSED')).toBeNull()
    })

    test('a mixed set of files stops them', () => {
      global.safetySheetContractVersion = 0
      const account = openAccount()
      for (const name of ['pauseAll', 'resumeAll', 'uninstall']) {
        expect(mod[name](account.services).reason).toBe('contract-mismatch')
      }
      expect(mod.undoRun('x', account.services).reason).toBe(
        'contract-mismatch'
      )
      expect(account.script.writes).toEqual([])
    })
  })

  describe('an existing install', () => {
    test('files, archives and trashes without a Sheet or a new lock', () => {
      Object.keys(sheetCode).forEach((name) => delete global[name])
      const threads = [
        statement({ id: 'a', labels: ['Household/Property'] }),
        createThread({ id: 'b' }),
      ]
      const answers = [ARCHIVE, TRASH]
      const account = existingAccount({
        threads,
        gemini: () => answers.shift(),
      })
      process(account)
      expect(threads[0].actions).toEqual(['archive'])
      expect(threads[1].actions).toEqual(['trash'])
      expect(threads[0].labelNames().sort()).toEqual([
        'Finance/Banking',
        'Processed',
      ])
      expect(account.spreadsheets.__files).toEqual([])
      expect(account.scriptLock.waits).toHaveLength(1)
      // No journal, so what the purge and the manual run do is as before.
      purge(account)
      reclassify(account, { dryRun: false })
      expect(account.script.getProperty('SAFETY_DAILY_COUNTERS')).toBeNull()
      expect(account.script.writes).not.toContain('SAFETY_SHEET_ID')
    })

    test('the purge and the manual run do not wait for the script lock', () => {
      const thread = createThread()
      const account = existingAccount({ threads: [thread], gemini: TRASH })
      account.scriptLock.available = false
      purge(account)
      expect(thread.actions).toEqual(['trash'])
      const other = createThread({ id: 'other' })
      account.gmail.search.mockImplementation(mailbox([other]))
      reclassify(account)
      expect(other.actions).toEqual(['trash'])
    })

    test('FAMILY_EMAILS looks at the first message only', () => {
      const first = createThread({
        id: 'a',
        from: ['mum@example.com', 'x@other.example.net'],
      })
      const later = createThread({
        id: 'b',
        from: ['x@other.example.net', 'mum@example.com'],
      })
      const account = existingAccount({
        threads: [first, later],
        properties: { FAMILY_EMAILS: 'mum@example.com' },
        gemini: TRASH,
      })
      process(account)
      expect(first.labelNames()).toContain('Family/Correspondence')
      expect(first.actions).toEqual([])
      expect(later.actions).toEqual(['trash'])
    })
  })

  describe('what stays after undo is made last', () => {
    const SENDER = { from: 'news@example.net' }
    const filtersOf = (account) => account.services.Gmail.filters
    const note = (account) => account.rows('Runs')[0]?.Note ?? ''

    test('a filter is made once the change to the thread is done', () => {
      const thread = createThread(SENDER)
      const account = openAccount({
        threads: [thread],
        properties: LIVE,
        gemini: ARCHIVE,
      })
      const { Filters } = account.services.Gmail.Users.Settings
      const seen = []
      jest.spyOn(Filters, 'create').mockImplementation(() => {
        seen.push([account.rows('Journal')[0]?.Status, thread.has('INBOX')])
      })
      const [result] = batch(account, [thread])
      expect(seen).toEqual([['done', false]])
      expect(result.filterCreated).toBe(true)
      expect(note(account)).toMatch(/Settings > Filters and Blocked Addresses/)
    })

    test.each([
      ['a new message', (_account, thread) => thread.reply('b@example.net')],
      ['a pause', (account) => mod.pauseAll(account.services)],
    ])('%s that stops the change also stops the filter', (_why, event) => {
      const thread = createThread(SENDER)
      const account = openAccount({
        threads: [thread],
        properties: LIVE,
        gemini: ARCHIVE,
      })
      let isFirst = true
      thread.refresh = () => {
        if (isFirst) event(account, thread)
        isFirst = false
      }
      const [result] = batch(account, [thread])
      expect(thread.labelNames()).toEqual([])
      expect(result).toMatchObject({
        status: 'not_changed',
        filterCreated: false,
      })
      expect(filtersOf(account)).toEqual([])
      expect(note(account)).not.toMatch(/filter/i)
    })

    test.each([
      ['sender', { PROTECTED_SENDERS: 'news@example.net' }, []],
      ['label', { PROTECTED_LABELS: 'Mine' }, ['Mine']],
    ])('a protected %s gets no filter and no plan for one', (...args) => {
      const [, properties, labels] = args
      const thread = createThread({ ...SENDER, labels })
      const preview = openAccount({ properties, gemini: KEEP })
      batch(preview, [thread])
      expect(preview.rows('Plan')[0].Action).not.toMatch(/filter/i)

      const live = openAccount({
        properties: { ...LIVE, ...properties },
        gemini: KEEP,
      })
      const [result] = batch(live, [thread])
      expect(result).toMatchObject({
        status: 'classified',
        filterCreated: false,
      })
      expect(thread.labelNames()).toContain('Finance/Banking')
      expect(filtersOf(live)).toEqual([])
    })

    test('a label added during the commit stops the filter', () => {
      const thread = createThread(SENDER)
      const account = openAccount({
        threads: [thread],
        properties: { ...LIVE, PROTECTED_LABELS: 'Mine' },
        gemini: KEEP,
      })
      let isFirst = true
      thread.refresh = () => {
        if (isFirst) thread.addLabel({ getName: () => 'Mine' })
        isFirst = false
      }
      const [result] = batch(account, [thread])
      expect(result.filterCreated).toBe(false)
      expect(filtersOf(account)).toEqual([])
    })

    test('a filter is still made when an attachment has to be retried', () => {
      const thread = statement(SENDER)
      const account = openAccount({ properties: LIVE, gemini: KEEP })
      account.services.DriveApp = null
      const [result] = batch(account, [thread])
      expect(result).toMatchObject({
        status: 'attachment_persistence_failed',
        filterCreated: true,
      })
      expect(thread.labelNames()).toContain('AI/Needs-Retry')
    })

    test('Runs names a saved file that failed after it was made', () => {
      const thread = statement(SENDER)
      const account = openAccount({ properties: LIVE, gemini: KEEP })
      const { store } = account.drive
      const { formatDate } = account.services.Utilities
      account.services.Utilities.formatDate = (...args) => {
        if (Object.values(store).some(({ name }) => /pdf$/.test(name))) {
          throw new Error('Service error')
        }
        return formatDate(...args)
      }
      const [result] = batch(account, [thread])
      expect(result.status).toBe('attachment_persistence_failed')
      expect(note(account)).toMatch(/saved attachments/)
    })

    test('an existing install makes the filter when it always did', () => {
      const thread = statement(SENDER)
      const properties = { PROTECTED_SENDERS: 'news@example.net' }
      const account = existingAccount({ properties, gemini: KEEP })
      const { Filters } = account.services.Gmail.Users.Settings
      const filesThen = []
      jest.spyOn(Filters, 'create').mockImplementation(() => {
        filesThen.push(Object.keys(account.drive.store).length)
      })
      const filesBefore = Object.keys(account.drive.store).length
      const [result] = batch(account, [thread])
      expect(result.filterCreated).toBe(true)
      expect(filesThen).toEqual([filesBefore])
      expect(Object.keys(account.drive.store).length).toBeGreaterThan(
        filesBefore
      )
    })
  })
})
