const tool = require('../src/index')
const {
  DAY_MS,
  createMailbox,
  createProject,
  mail,
} = require('./helpers/mailbox')

const HOLD = 'OrganizerBot/Review (retention)'
const NEWS = 'Subscriptions/Newsletters'
const RULES = {
  classificationRules: [
    {
      taxonomyLabel: NEWS,
      retentionTag: 'Retention/30-Days',
      query: 'from:news@example.com',
    },
    {
      taxonomyLabel: 'Projects/Business',
      retentionTag: 'Retention/Archive-60-Days',
      query: 'from:shop@example.com',
    },
    {
      taxonomyLabel: 'Family/Health',
      retentionTag: 'Retention/Permanent',
      query: 'from:clinic@example.com',
    },
  ],
  executionRules: [
    {
      tag: 'Retention/30-Days',
      action: 'trash',
      query:
        'label:Retention/30-Days older_than:30d -label:Retention/Permanent',
    },
    {
      tag: 'Retention/Archive-60-Days',
      action: 'archive',
      query: 'label:Retention/Archive-60-Days older_than:60d is:inbox',
    },
  ],
}
const LIVE = { DRY_RUN: 'false' }
const LIVE_TRASH = { DRY_RUN: 'false', TRASH_ENABLED: 'true' }

const setUp = (threads, { rules = RULES, labels, ...options } = {}) => {
  const mailbox = createMailbox({ threads, labels })
  return { mailbox, ...createProject({ mailbox, rules, ...options }) }
}
const run = ({ project }) => tool.runRetentionTool(project)
const planFor = (env, id) =>
  env.rows('Plan').find((row) => row['Item ID'] === id)
const range = (count, make) =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => make(i)))
/** Label IDs for threads that were tagged by an earlier run. */
const TAGGED = { T1: NEWS, T2: 'Retention/30-Days' }
const tagged = (ageDays, from) => mail(ageDays, from, ['INBOX', 'T1', 'T2'])

let now
beforeEach(() => {
  now = Date.parse('2027-01-01T12:00:00Z')
  jest.spyOn(Date, 'now').mockImplementation(() => (now += 1))
})
afterEach(() => jest.restoreAllMocks())

describe('the first run of a new install (AC 1)', () => {
  test('changes nothing in the mailbox', () => {
    const env = setUp({
      old: [mail(90)],
      shop: [mail(90, 'shop@example.com')],
      fresh: [mail(1)],
    })
    const before = JSON.stringify(env.mailbox.threads)

    expect(run(env).ok).toBe(true)

    expect(JSON.stringify(env.mailbox.threads)).toBe(before)
    expect(env.mailbox.gmailApp.createLabel).not.toHaveBeenCalled()
    expect(env.mailbox.gmailApp.moveThreadsToTrash).not.toHaveBeenCalled()
    expect(env.mailbox.gmailApp.moveThreadsToArchive).not.toHaveBeenCalled()
    expect(env.rows('Journal')).toEqual([])
    expect([...new Set(env.script.writes)].sort()).toEqual([
      'SAFETY_DAILY_COUNTERS',
      'SAFETY_DEFAULTS',
      'SAFETY_DRY_RUN_CURSOR',
      'SAFETY_SHEET_ID',
    ])
  })

  test('lists threads that would be labelled and then archived or held', () => {
    const env = setUp({
      old: [mail(90)],
      shop: [mail(90, 'shop@example.com')],
      fresh: [mail(1)],
      health: [mail(900, 'clinic@example.com')],
    })
    run(env)

    const held = planFor(env, 'old')
    expect(held.Status).toBe('planned')
    expect(held.Action).toContain('Retention/30-Days')
    expect(held.Action).toContain(HOLD)
    expect(held.Reason).toContain('TRASH_ENABLED is off')
    expect(JSON.parse(held.After)).toMatchObject({
      inInbox: true,
      inTrash: false,
    })
    expect(JSON.parse(planFor(env, 'shop').After).inInbox).toBe(false)
    expect(planFor(env, 'shop').Action).toMatch(/^Add labels .*, then archive$/)
    expect(planFor(env, 'fresh').Action).toBe(
      `Add labels Retention/30-Days, ${NEWS}`
    )
    expect(planFor(env, 'health').Action).toBe(
      'Add labels Retention/Permanent, Family/Health'
    )
  })

  test('with trash on, lists threads that would be labelled and trashed', () => {
    const env = setUp(
      { old: [mail(90)], recent: [mail(90), mail(2)] },
      { properties: { TRASH_ENABLED: 'true' } }
    )
    run(env)
    expect(planFor(env, 'old').Action).toMatch(/, then move to Trash$/)
    expect(JSON.parse(planFor(env, 'old').After).inTrash).toBe(true)
    expect(planFor(env, 'recent').Action).not.toContain('Trash')
    expect(planFor(env, 'recent').Reason).toContain('newest message')
  })

  test('a thread two rules match gets the result of both', () => {
    const env = setUp(
      { both: [mail(900), mail(800, 'clinic@example.com')] },
      { properties: { TRASH_ENABLED: 'true' } }
    )
    run(env)
    expect(env.rows('Plan')).toHaveLength(1)
    expect(planFor(env, 'both').Action).toContain('Retention/Permanent')
    expect(planFor(env, 'both').Action).not.toContain('Trash')
  })

  test('says so when a search has parts the preview cannot check', () => {
    const rules = {
      ...RULES,
      executionRules: [
        {
          tag: 'Retention/30-Days',
          action: 'trash',
          query: 'label:Retention/30-Days older_than:30d from:news@example.com',
        },
      ],
    }
    const env = setUp({ old: [mail(90)] }, { rules })
    run(env)
    expect(planFor(env, 'old').Action).toContain(HOLD)
    expect(planFor(env, 'old').Note).toContain('may not')
  })

  test('works through a large mailbox over several runs', () => {
    const env = setUp(range(600, (i) => [`t${i}`, [mail(40 + i / 10)]]))
    run(env)
    expect(env.rows('Plan')).toHaveLength(250)
    expect(JSON.parse(env.script.getProperty('SAFETY_DAILY_COUNTERS'))).toEqual(
      expect.objectContaining({ items: 250 })
    )
    run(env)
    run(env)
    expect(env.rows('Plan')).toHaveLength(600)
  })

  test('marks rows out of date after a settings change, then refreshes them', () => {
    const env = setUp({ old: [mail(90)], gone: [mail(90)] })
    run(env)
    env.script.setProperty('PROTECTED_SENDERS', 'example.com')
    delete env.mailbox.threads.gone
    run(env)
    expect(planFor(env, 'old').Status).toBe('planned')
    expect(planFor(env, 'old').Action).not.toContain(HOLD)
    expect(planFor(env, 'old').Reason).toContain('protected-sender')
    expect(planFor(env, 'gone').Status).toBe('out of date')
  })
})

describe('trash off (AC 2)', () => {
  test('a thread is held instead of trashed and is not picked up again', () => {
    const env = setUp({ old: [mail(90)] }, { properties: LIVE })
    run(env)
    expect(env.mailbox.labelsOf('old')).toEqual(
      expect.arrayContaining(['INBOX', HOLD, NEWS, 'Retention/30-Days'])
    )
    const rows = env.rows('Journal').length
    run(env)
    run(env)
    expect(env.rows('Journal')).toHaveLength(rows)
    expect(env.mailbox.gmailApp.moveThreadsToTrash).not.toHaveBeenCalled()
    const queries = env.mailbox.gmailApp.search.mock.calls.map(([q]) => q)
    expect(
      queries.some((q) => q.includes('-label:OrganizerBot/Review--retention-'))
    ).toBe(true)
  })

  test('a new message ends the hold', () => {
    const env = setUp({ old: [mail(90)] }, { properties: LIVE })
    run(env)
    env.mailbox.threads.old.push(mail(0, 'friend@example.com'))
    run(env)
    expect(env.mailbox.labelsOf('old')).not.toContain(HOLD)
  })

  test('a new message that is old too gets a new hold record', () => {
    const env = setUp({ old: [mail(90)] }, { properties: LIVE })
    run(env)
    env.mailbox.threads.old.push(mail(35, 'friend@example.com'))
    run(env)
    expect(env.mailbox.labelsOf('old')).toContain(HOLD)
    const holds = () =>
      env.rows('Journal').filter((row) => row.Action === `Add label ${HOLD}`)
    expect(holds()).toHaveLength(2)
    run(env)
    expect(holds()).toHaveLength(2)
  })

  test('without its journal row a hold stays', () => {
    const env = setUp(
      { old: [mail(90, 'news@example.com', ['H1']), mail(1)] },
      { properties: LIVE, labels: { H1: HOLD } }
    )
    run(env)
    expect(env.mailbox.labelsOf('old')).toContain(HOLD)
  })

  test('turning trash on trashes what is due and releases the rest', () => {
    const env = setUp(
      { due: [mail(90)], kept: [mail(90)] },
      { properties: LIVE }
    )
    run(env)
    env.script.setProperty('TRASH_ENABLED', 'true')
    env.mailbox.threads.kept.push(mail(1, 'friend@example.com', []))
    run(env)
    expect(env.mailbox.labelsOf('due')).toContain('TRASH')
    expect(env.mailbox.labelsOf('due')).not.toContain(HOLD)
    expect(env.mailbox.labelsOf('kept')).not.toContain('TRASH')
    expect(env.mailbox.labelsOf('kept')).not.toContain(HOLD)
  })

  test('a hold stays when it is unclear whether a rule still applies', () => {
    const rules = {
      classificationRules: [],
      executionRules: [
        { tag: 'x', action: 'trash', query: 'older_than:30d from:other' },
      ],
    }
    const env = setUp(
      { old: [mail(90, 'news@example.com', ['H1'])] },
      { rules, properties: LIVE_TRASH, labels: { H1: HOLD } }
    )
    run(env)
    expect(env.mailbox.labelsOf('old')).toContain(HOLD)
  })
})

describe('whole-thread age (AC 3)', () => {
  test.each([
    ['trashes when the newest message is older', [90, 31], true],
    ['keeps when the newest message is recent', [90, 29], false],
  ])('%s', (_name, ages, isTrashed) => {
    const env = setUp(
      { t: ages.map((age) => tagged(age)) },
      { labels: { ...TAGGED }, properties: LIVE_TRASH }
    )
    run(env)
    expect(env.mailbox.labelsOf('t').includes('TRASH')).toBe(isTrashed)
  })

  test('a reply that arrives during the run stops the change', () => {
    const env = setUp(
      { t: [tagged(90)] },
      { labels: { ...TAGGED }, properties: LIVE_TRASH }
    )
    const { search } = env.mailbox.gmailApp
    const original = search.getMockImplementation()
    search.mockImplementation((...args) =>
      original(...args).map((thread) => ({
        ...thread,
        refresh: () => env.mailbox.threads.t.push(mail(0)),
      }))
    )
    run(env)
    expect(env.mailbox.labelsOf('t')).not.toContain('TRASH')
  })

  test('the same age rule applies to archiving', () => {
    const env = setUp(
      {
        t: [mail(90, 'a@example.com', ['INBOX', 'A1']), mail(1)],
      },
      {
        labels: { A1: 'Retention/Archive-60-Days' },
        properties: LIVE_TRASH,
      }
    )
    run(env)
    expect(env.mailbox.labelsOf('t')).toContain('INBOX')
  })

  const DAY = DAY_MS
  const AT = Date.parse('2027-01-01T12:00:00Z')
  test.each([
    ['older_than:30d', 30 * DAY],
    ['label:x older_than:2m', 62 * DAY],
    ['older_than:1y', 366 * DAY],
    ['older_than:30d OR older_than:90d', 90 * DAY],
    ['-newer_than:10d', 10 * DAY],
    ['older_than:"12h"', DAY / 2],
  ])('reads the age in %s', (query, ms) => {
    expect(tool.retentionCutoff({ query }, AT)).toEqual({
      readable: true,
      cutoff: AT - ms,
    })
  })

  test.each([
    ['older_than:90d', '30d', 90],
    ['older_than:30d', '90d', 90],
    ['from:news@example.com', '30d', 30],
  ])(
    'with %s and olderThan %s the oldest age counts',
    (query, olderThan, days) => {
      expect(tool.retentionCutoff({ query, olderThan }, AT)).toEqual({
        readable: true,
        cutoff: AT - days * DAY,
      })
    }
  )

  test('reads dates, and an olderThan field first', () => {
    // Midnight comes first in the time zone that is 14 hours ahead of UTC.
    const date = Date.UTC(2020, 1, 2, 10)
    expect(tool.retentionCutoff({ query: 'before:2020/2/3' }, AT).cutoff).toBe(
      date
    )
    expect(tool.retentionCutoff({ query: 'older:1500000000' }, AT).cutoff).toBe(
      1500000000000
    )
    expect(
      tool.retentionCutoff({ query: 'before:oops', olderThan: '5d' }, AT)
    ).toEqual({ readable: true, cutoff: AT - 5 * DAY })
  })

  test('a search without an age has no limit', () => {
    expect(
      tool.retentionCutoff({ query: 'label:x newer_than:5d' }, AT)
    ).toEqual({ readable: true, cutoff: null })
  })

  test.each([
    [{ query: 'older_than:soon' }],
    [{ query: 'before:2/3/2020' }],
    [{ query: '-(newer_than:30d)' }],
    [{ query: 'older_than:1y', olderThan: 30 }],
  ])('leaves mail alone when the age in %j cannot be read', (rule) => {
    expect(tool.retentionCutoff(rule, AT).readable).toBe(false)
    if (rule.query !== 'older_than:1y') return
    const rules = {
      classificationRules: [],
      executionRules: [{ tag: 'x', action: 'trash', ...rule }],
    }
    const env = setUp({ t: [mail(900)] }, { rules, properties: LIVE_TRASH })
    run(env)
    expect(env.mailbox.labelsOf('t')).not.toContain('TRASH')
    expect(env.logText()).toContain('olderThan')
  })
})

describe('labels with brackets or a comma', () => {
  test('are found again, so a thread is labelled only once', () => {
    const name = 'Shops (EU, UK)'
    const rules = {
      classificationRules: [
        { ...RULES.classificationRules[0], taxonomyLabel: name },
      ],
      executionRules: [],
    }
    const env = setUp({ t: [mail(1)] }, { rules, properties: LIVE })
    run(env)
    expect(env.mailbox.labelsOf('t')).toContain(name)
    expect(env.mailbox.gmailApp.search.mock.calls[0][0]).toContain(
      '-label:Shops--EU,-UK-'
    )
    expect(
      env.mailbox.gmailApp.search('label:Shops--EU,-UK-', 0, 9)
    ).toHaveLength(1)
    run(env)
    expect(env.rows('Journal')).toHaveLength(1)
  })
})

describe('protection (AC 4)', () => {
  const many = () =>
    Object.assign(
      range(120, (i) => [`safe${i}`, [tagged(40, 'Mum <mum@example.com>')]]),
      { behind: [tagged(400)] }
    )

  test('protected threads stay, and threads behind them are reached', () => {
    const env = setUp(many(), {
      labels: { ...TAGGED },
      properties: { ...LIVE_TRASH, PROTECTED_SENDERS: 'mum@example.com' },
    })
    run(env)
    expect(env.mailbox.labelsOf('behind')).toContain('TRASH')
    expect(env.mailbox.labelsOf('safe0')).not.toContain('TRASH')
    expect(env.mailbox.gmailApp.moveThreadsToTrash).toHaveBeenCalledTimes(1)
  })

  test('the position is kept when one run cannot reach them', () => {
    const env = setUp(
      Object.assign(
        range(400, (i) => [`safe${i}`, [tagged(40, 'mum@example.com')]]),
        { behind: [tagged(400)] }
      ),
      {
        labels: { ...TAGGED },
        properties: { ...LIVE_TRASH, PROTECTED_SENDERS: 'mum@example.com' },
      }
    )
    run(env)
    expect(env.mailbox.labelsOf('behind')).not.toContain('TRASH')
    run(env)
    expect(env.mailbox.labelsOf('behind')).toContain('TRASH')
  })

  test('works on an existing install too, with no Sheet', () => {
    const env = setUp(many(), {
      labels: { ...TAGGED },
      hasSheetFile: false,
      properties: {
        SAFETY_DEFAULTS: 'legacy',
        PROTECTED_SENDERS: 'mum@example.com',
      },
    })
    run(env)
    expect(env.mailbox.labelsOf('behind')).toContain('TRASH')
    expect(env.mailbox.labelsOf('safe0')).not.toContain('TRASH')
    expect(env.script.getProperty('SAFETY_DAILY_COUNTERS')).toBeNull()
  })

  test('a protected label is obeyed, also when this run would add it', () => {
    const properties = { PROTECTED_LABELS: 'Subscriptions' }
    const env = setUp({ old: [mail(90)] }, { properties })
    run(env)
    expect(planFor(env, 'old').Action).not.toContain(HOLD)
    Object.entries(LIVE_TRASH).forEach((entry) =>
      env.script.setProperty(...entry)
    )
    run(env)
    expect(env.mailbox.labelsOf('old')).toContain(NEWS)
    expect(env.mailbox.labelsOf('old')).not.toContain('TRASH')
  })

  test('a protected label name that matches no label is logged', () => {
    const env = setUp({}, { properties: { PROTECTED_LABELS: 'Bilsl' } })
    run(env)
    expect(env.logText()).toContain('match no label: bilsl')
  })

  test('the owner moving a thread to Retention/Permanent is respected', () => {
    const env = setUp(
      {
        t: [
          mail(900, 'news@example.com', ['T1', 'P1']),
          mail(800, 'news@example.com', []),
        ],
      },
      {
        labels: { T1: NEWS, P1: 'Retention/Permanent' },
        properties: LIVE_TRASH,
      }
    )
    run(env)
    expect(env.mailbox.labelsOf('t').sort()).toEqual([
      'Retention/Permanent',
      NEWS,
    ])
  })
})

describe('journal and undo (AC 5)', () => {
  test('a live run is recorded and can be undone', () => {
    const env = setUp(
      { old: [mail(90)], shop: [mail(90, 'shop@example.com')] },
      { properties: LIVE_TRASH }
    )
    run(env)
    expect(env.mailbox.labelsOf('old')).toContain('TRASH')
    expect(env.mailbox.labelsOf('shop')).not.toContain('INBOX')
    const journal = env.rows('Journal')
    expect(journal.every((row) => row.Status === 'done')).toBe(true)

    tool.undoRetentionRun(env.project, journal[0]['Run ID'])
    expect(env.mailbox.labelsOf('old')).toEqual(['INBOX'])
    expect(env.mailbox.labelsOf('shop')).toEqual(['INBOX'])
    expect(env.script.getProperty('SAFETY_PAUSED')).not.toBeNull()
  })

  test('undo says which file it needs', () => {
    const env = setUp({}, { hasSheetFile: false })
    expect(tool.undoRetentionRun(env.project).ok).toBe(false)
    expect(env.logText()).toContain('safety-sheet.gs')
  })

  test('the script lock is taken once and released once', () => {
    const env = setUp({ old: [mail(90)] }, { properties: LIVE_TRASH })
    run(env)
    expect(env.lock.waits).toHaveLength(1)
    expect(env.lock.releases).toBe(1)
  })

  test('labels are all added before anything is trashed', () => {
    const env = setUp(
      range(300, (i) => [`t${i}`, [mail(90 + i)]]),
      { properties: LIVE_TRASH }
    )
    run(env)
    expect(env.mailbox.gmailApp.moveThreadsToTrash).not.toHaveBeenCalled()
    run(env)
    expect(env.mailbox.gmailApp.moveThreadsToTrash).toHaveBeenCalled()
  })

  test('a change that fails is recorded and does not stop the others', () => {
    const env = setUp(
      { a: [tagged(50)], b: [tagged(60)] },
      { labels: { ...TAGGED }, properties: LIVE_TRASH }
    )
    env.mailbox.gmailApp.moveThreadsToTrash.mockImplementationOnce(() => {
      throw new Error('Gmail is busy')
    })
    run(env)
    expect(env.rows('Journal').map((row) => row.Status)).toEqual([
      'failed',
      'done',
    ])
  })
})

describe('when a run must not start or continue', () => {
  const untouched = (env) => {
    expect(env.mailbox.labelsOf('old')).toEqual(['INBOX'])
  }
  const old = () => ({ old: [mail(90)] })

  test('safety-sheet.gs is missing on a new install', () => {
    const env = setUp(old(), { hasSheetFile: false, properties: LIVE_TRASH })
    expect(run(env).reason).toBe('no-sheet-file')
    untouched(env)
    expect(env.logText()).toContain('safety-sheet.gs')
    expect(env.logText()).toContain('SAFETY_DEFAULTS to legacy')
  })

  test('DRY_RUN on an existing install that lacks safety-sheet.gs', () => {
    const env = setUp(old(), {
      hasSheetFile: false,
      properties: { SAFETY_DEFAULTS: 'legacy', DRY_RUN: 'true' },
    })
    expect(run(env).reason).toBe('no-sheet-file')
    untouched(env)
    expect(env.logText()).toContain('optIn()')
  })

  test('the Gmail advanced service is off', () => {
    const env = setUp(old(), { noGmailService: true, properties: LIVE_TRASH })
    expect(run(env).reason).toBe('no-gmail-service')
    untouched(env)
    expect(env.logText()).toContain('appsscript.json')
  })

  test('the review Sheet cannot be opened', () => {
    const env = setUp(old(), {
      properties: { ...LIVE_TRASH, SAFETY_SHEET_ID: 'gone' },
    })
    expect(run(env).reason).toBe('sheet-error')
    untouched(env)
  })

  test('the plan cannot be written', () => {
    const env = setUp(old())
    run(env)
    env.userLock.available = false
    expect(run(env).reason).toBe('sheet-error')
  })

  test('another run holds the lock', () => {
    const env = setUp(old(), { properties: LIVE_TRASH })
    env.lock.available = false
    expect(run(env).reason).toBe('locked')
    untouched(env)
  })

  test('the tool was paused while the run waited for the lock', () => {
    const env = setUp(old(), { properties: LIVE_TRASH })
    env.lock.onAcquire = () => env.script.setProperty('SAFETY_PAUSED', '[]')
    expect(run(env).reason).toBe('paused')
    untouched(env)
  })

  test('the setting SAFETY_DEFAULTS is mistyped', () => {
    const env = setUp(old(), { properties: { SAFETY_DEFAULTS: 'legcay' } })
    expect(run(env).reason).toBe('invalid-mode')
    untouched(env)
  })

  test('no more time: the rest waits for the next run', () => {
    const env = setUp(old(), { properties: LIVE_TRASH })
    const { search } = env.mailbox.gmailApp
    const original = search.getMockImplementation()
    search.mockImplementation((...args) => {
      now += 5 * 60 * 1000
      return original(...args)
    })
    run(env)
    expect(env.logText()).toContain('out of time')
    expect(env.mailbox.labelsOf('old')).not.toContain('TRASH')
  })

  test('a search that fails is reported and frees the lock', () => {
    const env = setUp(old())
    env.mailbox.gmailApp.search.mockImplementation(() => {
      throw new Error('Gmail is down')
    })
    expect(() => run(env)).toThrow('Gmail is down')
    expect(env.lock.held).toBe(false)
    const counters = JSON.parse(env.script.getProperty('SAFETY_DAILY_COUNTERS'))
    expect(counters.items).toBe(0)
  })

  test('a thread that cannot be read is left alone', () => {
    const env = setUp(old(), { properties: LIVE_TRASH })
    const { search } = env.mailbox.gmailApp
    const original = search.getMockImplementation()
    search.mockImplementation((...args) =>
      original(...args).map((thread) => ({
        ...thread,
        getLabels: () => {
          throw new Error('Try later')
        },
      }))
    )
    run(env)
    untouched(env)
    expect(env.logText()).toContain('Try later')
  })

  test('a thread that cannot be read is listed as failed in the preview', () => {
    const env = setUp(old())
    const { search } = env.mailbox.gmailApp
    const original = search.getMockImplementation()
    search.mockImplementation((...args) =>
      original(...args).map((thread) => ({
        ...thread,
        getMessages: () => {
          throw new Error('Try later')
        },
      }))
    )
    run(env)
    expect(planFor(env, 'old').Reason).toContain('cannot be read')
  })
})

describe('daily caps', () => {
  // The tool counts days in the local time zone, so the fixtures must too.
  const localDay = () => {
    const date = new Date(now)
    const pad = (n) => String(n).padStart(2, '0')
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
  }
  const counters = (values) => ({
    SAFETY_DAILY_COUNTERS: JSON.stringify({
      day: localDay(),
      geminiRequests: 0,
      items: 0,
      dryRunMs: 0,
      ...values,
    }),
  })

  test('2,000 items stop live runs as well', () => {
    const env = setUp(
      { old: [mail(90)] },
      { properties: { ...LIVE_TRASH, ...counters({ items: 2000 }) } }
    )
    expect(run(env).reason).toBe('daily-cap')
    expect(env.mailbox.labelsOf('old')).toEqual(['INBOX'])
  })

  test('a dry run needs 6 free minutes of its 20, a live run does not', () => {
    const properties = counters({ dryRunMs: 15 * 60 * 1000 })
    const dry = setUp({ old: [mail(90)] }, { properties })
    expect(run(dry).reason).toBe('daily-cap')
    const live = setUp(
      { old: [mail(90)] },
      { properties: { ...properties, ...LIVE_TRASH } }
    )
    expect(run(live).ok).toBe(true)
  })

  test('the next day starts again', () => {
    const properties = counters({ items: 2000, day: '2026-12-31' })
    expect(run(setUp({ old: [mail(90)] }, { properties })).ok).toBe(true)
  })

  test.each(['oops', '{"day":"TODAY","items":"many"}', 'null'])(
    'counters that cannot be read (%s) stop the run',
    (text) => {
      const saved = text.replace('TODAY', localDay())
      const env = setUp({}, { properties: { SAFETY_DAILY_COUNTERS: saved } })
      expect(run(env).reason).toBe('daily-cap')
      expect(env.logText()).toContain('SAFETY_DAILY_COUNTERS')
    }
  )

  test('a run claims its time and items first and settles them after', () => {
    const env = setUp({ old: [mail(90)] })
    let claimed
    const { search } = env.mailbox.gmailApp
    const original = search.getMockImplementation()
    search.mockImplementation((...args) => {
      claimed = JSON.parse(env.script.getProperty('SAFETY_DAILY_COUNTERS'))
      return original(...args)
    })
    run(env)
    expect(claimed).toMatchObject({ items: 250, dryRunMs: 6 * 60 * 1000 })
    const after = JSON.parse(env.script.getProperty('SAFETY_DAILY_COUNTERS'))
    expect(after.items).toBe(1)
    expect(after.dryRunMs).toBeLessThan(60 * 1000)
  })
})

describe('an existing install (AC 6)', () => {
  const legacy = (threads, properties = {}, options = {}) =>
    setUp(threads, {
      triggers: ['runGmailRetentionAutomation'],
      safetyContract: null,
      hasSheetFile: false,
      properties,
      ...options,
    })

  test('labels and trashes in one run, with the searches it always used', () => {
    const env = legacy({
      recent: [mail(90), mail(1)],
      shop: [mail(90, 'shop@example.com')],
    })
    const log = env.project.logger
    const expected = createMailbox({
      threads: structuredClone(env.mailbox.threads),
    })
    tool.classifyAndTagThreads(
      RULES.classificationRules,
      expected.gmailApp,
      log
    )
    tool.executeRetentionRules(RULES.executionRules, expected.gmailApp, log)

    expect(run(env).mode).toBe('legacy')

    expect(env.mailbox.gmailApp.search.mock.calls).toEqual(
      expected.gmailApp.search.mock.calls
    )
    expect(env.mailbox.threads).toEqual(expected.threads)
    // Any one old message is enough, as before.
    expect(env.mailbox.labelsOf('recent')).toContain('TRASH')
    expect(env.script.writes).toEqual(['SAFETY_DEFAULTS'])
  })

  test('a pause stops it before the next rule', () => {
    const env = legacy({ old: [mail(90)] })
    const { search } = env.mailbox.gmailApp
    const original = search.getMockImplementation()
    search.mockImplementationOnce((...args) => {
      env.script.setProperty('SAFETY_PAUSED', '[]')
      return original(...args)
    })
    run(env)
    expect(env.mailbox.labelsOf('old')).not.toContain('TRASH')
    expect(search).toHaveBeenCalledTimes(1)
  })

  test('TRASH_ENABLED=false holds without a journal, true releases', () => {
    const env = legacy({ old: [mail(90)] }, { TRASH_ENABLED: 'false' })
    run(env)
    expect(env.mailbox.labelsOf('old')).toContain(HOLD)
    run(env)
    expect(env.mailbox.labelsOf('old')).not.toContain('TRASH')
    env.script.setProperty('TRASH_ENABLED', 'true')
    run(env)
    expect(env.mailbox.labelsOf('old')).toContain('TRASH')
    expect(env.mailbox.labelsOf('old')).not.toContain(HOLD)
    expect(env.spreadsheetApp.__files).toHaveLength(0)
  })

  test('with protection set, still acts on at most 50 threads per rule', () => {
    const env = legacy(
      range(80, (i) => [`t${i}`, [tagged(90 + i)]]),
      { PROTECTED_SENDERS: 'mum@example.com' },
      { labels: { ...TAGGED } }
    )
    run(env)
    expect(env.mailbox.gmailApp.moveThreadsToTrash).toHaveBeenCalledTimes(50)
  })

  test('one failed change does not stop the others', () => {
    const env = legacy(
      { a: [tagged(50)], b: [tagged(60)] },
      { PROTECTED_SENDERS: 'mum@example.com' },
      { labels: { ...TAGGED } }
    )
    env.mailbox.gmailApp.moveThreadsToTrash.mockImplementationOnce(() => {
      throw new Error('Gmail is busy')
    })
    run(env)
    expect(env.mailbox.labelsOf('a')).not.toContain('TRASH')
    expect(env.mailbox.labelsOf('b')).toContain('TRASH')
    expect(env.logText()).toContain('Gmail is busy')
  })

  test('a preview without opting in uses its own rule: any old message', () => {
    const env = legacy(
      { mixed: [mail(90), mail(1)], fresh: [mail(1)] },
      { DRY_RUN: 'true' },
      { hasSheetFile: true }
    )
    run(env)
    expect(planFor(env, 'mixed').Action).toContain('move to Trash')
    expect(planFor(env, 'fresh').Action).not.toContain('move to Trash')
    expect(env.mailbox.gmailApp.moveThreadsToTrash).not.toHaveBeenCalled()
  })

  test('run by hand with an old config.gs, it stops and asks', () => {
    const env = legacy({ old: [mail(90)] }, {}, { triggers: [] })
    expect(run(env).reason).toBe('mode-unclear')
    expect(env.mailbox.labelsOf('old')).toEqual(['INBOX'])
  })
})

describe('createRetentionTrigger', () => {
  test('a new install stays safe after creating its trigger', () => {
    const env = setUp({ old: [mail(90)] })
    expect(tool.createRetentionTrigger(env.project).ok).toBe(true)
    expect(env.scriptApp.__handlers()).toEqual(['runGmailRetentionAutomation'])
    expect(env.script.getProperty('SAFETY_TRIGGER_SCHEDULES')).toBe(
      '{"runGmailRetentionAutomation":{"everyHours":1}}'
    )
    expect(run(env).mode).toBe('safe')
  })

  test('creates nothing when the mode is unclear', () => {
    const env = setUp({}, { safetyContract: null })
    expect(tool.createRetentionTrigger(env.project).ok).toBe(false)
    expect(env.scriptApp.__handlers()).toEqual([])
  })
})

describe('a thread that not every rule could label', () => {
  const both = () => ({
    both: [mail(900), mail(800, 'clinic@example.com')],
    old: [mail(90)],
  })
  /** Changes what a search returns, and says if it is the Permanent rule's. */
  const onClinicSearch = (env, change) => {
    const { search } = env.mailbox.gmailApp
    const original = search.getMockImplementation()
    search.mockImplementation((query, ...rest) =>
      change(query.includes('clinic@'), original(query, ...rest))
    )
  }

  test('is not trashed when its journal row could not be written', () => {
    const env = setUp(both(), { properties: LIVE_TRASH })
    let isOnce = true
    onClinicSearch(env, (isClinic, threads) => {
      env.userLock.available = !(isClinic && isOnce)
      if (isClinic) isOnce = false
      return threads
    })
    run(env)
    expect(env.mailbox.labelsOf('both')).not.toContain('Retention/Permanent')
    expect(env.mailbox.labelsOf('both')).not.toContain('TRASH')
    expect(env.mailbox.labelsOf('old')).toContain('TRASH')
    expect(env.logText()).toContain('could not get all labels')
    run(env)
    expect(env.mailbox.labelsOf('both')).toContain('Retention/Permanent')
    expect(env.mailbox.labelsOf('both')).not.toContain('TRASH')
    const saved = JSON.parse(env.script.getProperty('SAFETY_DRY_RUN_CURSOR'))
    const { unlabelled } = saved.runGmailRetentionAutomation
    expect(Object.values(unlabelled).flat()).toEqual([])
  })

  test('is not trashed when it could not be read', () => {
    const env = setUp(both(), { properties: LIVE_TRASH })
    onClinicSearch(env, (isClinic, threads) =>
      threads.map((thread) =>
        isClinic
          ? {
              ...thread,
              getLabels: () => {
                throw new Error('Try later')
              },
            }
          : thread
      )
    )
    run(env)
    expect(env.mailbox.labelsOf('both')).not.toContain('TRASH')
    expect(env.mailbox.labelsOf('old')).toContain('TRASH')
  })

  test('is remembered when the searches take more than one run', () => {
    const env = setUp(
      Object.assign(
        both(),
        range(400, (i) => [`c${i}`, [mail(1000 + i, 'clinic@example.com')]])
      ),
      { properties: LIVE_TRASH }
    )
    const { createLabel } = env.mailbox.gmailApp
    const original = createLabel.getMockImplementation()
    createLabel.mockImplementation((name) => {
      if (name !== 'Retention/Permanent') return original(name)
      createLabel.mockImplementation(original)
      throw new Error('Gmail is busy')
    })
    run(env)
    expect(env.mailbox.gmailApp.moveThreadsToTrash).not.toHaveBeenCalled()
    run(env)
    expect(env.mailbox.labelsOf('old')).toContain('TRASH')
    expect(env.mailbox.labelsOf('both')).not.toContain('TRASH')
    run(env)
    expect(env.mailbox.labelsOf('both')).toContain('Retention/Permanent')
  })

  test('is found too if the owner deleted mail since the last run', () => {
    const replied = (i) => [
      mail(50 + i / 1000, 'clinic@example.com', ['H1', 'P1']),
      mail(1 + i / 1000, 'clinic@example.com', []),
    ]
    const env = setUp(
      Object.assign(
        range(300, (i) => [`k${i}`, replied(i)]),
        both()
      ),
      {
        labels: { H1: 'Family/Health', P1: 'Retention/Permanent' },
        properties: LIVE_TRASH,
      }
    )
    run(env)
    expect(env.mailbox.labelsOf('both')).toContain('Retention/30-Days')
    for (let i = 0; i < 80; i++) delete env.mailbox.threads[`k${i}`]
    for (let i = 0; i < 4; i++) run(env)
    expect(env.mailbox.labelsOf('both')).toContain('Retention/Permanent')
    expect(env.mailbox.labelsOf('both')).not.toContain('TRASH')
    expect(env.mailbox.labelsOf('old')).toContain('TRASH')
  })

  test('is found too if the owner deleted only a few', () => {
    const env = setUp(
      Object.assign(
        range(300, (i) => [
          `k${i}`,
          [
            mail(50, 'clinic@example.com', ['H1', 'P1']),
            mail(1 + i / 1000, 'clinic@example.com', []),
          ],
        ]),
        both()
      ),
      {
        labels: { H1: 'Family/Health', P1: 'Retention/Permanent' },
        properties: LIVE_TRASH,
      }
    )
    run(env)
    const before = env.mailbox.gmailApp.search.mock.calls.length
    for (let i = 0; i < 5; i++) delete env.mailbox.threads[`k${i}`]
    run(env)
    const offsets = env.mailbox.gmailApp.search.mock.calls
      .slice(before)
      .filter(([query]) => query.includes('clinic@'))
      .map(([, offset]) => offset)
    // It looks around the saved position, then goes on from there.
    expect(offsets[1]).toBe(offsets[0] + 50 - 5)
    expect(env.mailbox.labelsOf('both')).toContain('Retention/Permanent')
  })

  test('is found too if it comes up in front of the saved position', () => {
    const env = setUp(
      range(300, (i) => [
        `k${i}`,
        [
          mail(50, 'clinic@example.com', ['H1', 'P1']),
          mail(1 + i / 1000, 'clinic@example.com', []),
        ],
      ]),
      {
        labels: {
          H1: 'Family/Health',
          P1: 'Retention/Permanent',
          T1: NEWS,
          T2: 'Retention/30-Days',
        },
        properties: LIVE_TRASH,
      }
    )
    Object.assign(env.mailbox.threads, { old: [tagged(90)] })
    run(env)
    // Gmail lists threads by their newest message, so these are in front only
    // because the search order is changed here.
    const { search } = env.mailbox.gmailApp
    const original = search.getMockImplementation()
    env.mailbox.threads.late = [tagged(90, 'clinic@example.com')]
    search.mockImplementation((query, offset, max) => {
      const all = original(query, 0, 9999)
      const isLate = (thread) => thread.getId() === 'late'
      return [...all.filter(isLate), ...all.filter((t) => !isLate(t))].slice(
        offset,
        offset + max
      )
    })
    run(env)
    expect(env.mailbox.labelsOf('old')).toContain('TRASH')
    expect(env.mailbox.labelsOf('late')).not.toContain('TRASH')
    for (let i = 0; i < 3; i++) run(env)
    expect(env.mailbox.labelsOf('late')).toContain('Retention/Permanent')
    expect(env.mailbox.labelsOf('late')).not.toContain('TRASH')
  })

  test('nothing is trashed if the last look at the searches is cut short', () => {
    const env = setUp(
      { old: [tagged(90)] },
      {
        labels: TAGGED,
        properties: LIVE_TRASH,
      }
    )
    const { search } = env.mailbox.gmailApp
    const original = search.getMockImplementation()
    search.mockImplementation((query, offset, max) => {
      if (max === 500) env.script.setProperty('SAFETY_PAUSED', 'true')
      return original(query, offset, max)
    })
    run(env)
    expect(env.mailbox.labelsOf('old')).not.toContain('TRASH')
  })

  test('with very many of them, nothing is archived or trashed', () => {
    const env = setUp(
      Object.assign(
        { old: [tagged(90)] },
        range(220, (i) => [`c${i}`, [mail(100, 'clinic@example.com')]])
      ),
      { labels: { ...TAGGED }, properties: LIVE_TRASH }
    )
    env.mailbox.gmailApp.createLabel.mockImplementation(() => {
      throw new Error('Gmail is busy')
    })
    run(env)
    expect(env.mailbox.labelsOf('old')).not.toContain('TRASH')
    const saved = env.script.getProperty('SAFETY_DRY_RUN_CURSOR')
    // 200 IDs of 16 characters must fit in one Script Property of 9 KB.
    expect(
      Object.values(
        JSON.parse(saved).runGmailRetentionAutomation.unlabelled
      ).flat()
    ).toHaveLength(201)
  })
})

describe('a preview that takes several runs', () => {
  test('keeps the results of every rule that matches a thread', () => {
    const env = setUp(
      Object.assign(
        range(400, (i) => [`s${i}`, [mail(10, 'shop@example.com')]]),
        { both: [mail(200), mail(190, 'shop@example.com')] }
      ),
      { properties: { TRASH_ENABLED: 'true' } }
    )
    const actions = Array.from({ length: 4 }, () => {
      run(env)
      return planFor(env, 'both').Action
    })
    expect(actions[0]).not.toContain('Projects/Business')
    for (const action of actions.slice(1)) {
      expect(action).toContain(NEWS)
      expect(action).toContain('Projects/Business')
      expect(action).toMatch(/move to Trash$/)
    }
  })

  test('still says Trash when a later run finds only a rule without effect', () => {
    const env = setUp(
      Object.assign(
        range(300, (i) => [`n${i}`, [mail(10 + i / 100)]]),
        range(600, (i) => [`a${i}`, [mail(300, 'x@example.com', ['A1'])]]),
        { t: [mail(200, 'news@example.com', ['A1'])] }
      ),
      {
        labels: { A1: 'Retention/Archive-60-Days' },
        rules: {
          classificationRules: RULES.classificationRules,
          executionRules: [
            RULES.executionRules[0],
            {
              tag: 'Retention/Archive-60-Days',
              action: 'archive',
              query: 'label:Retention/Archive-60-Days older_than:60d',
            },
          ],
        },
        properties: { TRASH_ENABLED: 'true' },
      }
    )
    const actions = Array.from({ length: 12 }, () => {
      env.script.deleteProperty('SAFETY_DAILY_COUNTERS')
      run(env)
      return planFor(env, 't').Action
    })
    expect(actions[0]).toBe('None')
    const first = actions.findIndex((action) => /Trash$/.test(action))
    expect(first).toBeGreaterThan(0)
    expect(actions.slice(first).every((a) => /Trash$/.test(a))).toBe(true)
  })

  test('stops when Plan cannot be read', () => {
    const env = setUp({ old: [mail(90)] })
    run(env)
    const [file] = env.spreadsheetApp.__files
    file
      .getSheetByName('Plan')
      .getRange(1, 1, 1, 1)
      .setValues([['Other']])
    expect(run(env).reason).toBe('sheet-error')
    expect(env.logText()).toContain('Could not read the plan')
  })
})

describe('rules the other tests would not notice', () => {
  test('a protected thread is not archived either', () => {
    const env = setUp(
      { shop: [mail(90, 'shop@example.com')] },
      { properties: { ...LIVE_TRASH, PROTECTED_SENDERS: 'example.com' } }
    )
    run(env)
    expect(env.mailbox.labelsOf('shop')).toContain('Retention/Archive-60-Days')
    expect(env.mailbox.labelsOf('shop')).toContain('INBOX')
  })

  test('nothing is trashed while one label search is not finished', () => {
    const env = setUp(
      { old: [mail(90)], other: [mail(1, 'x@example.com')] },
      { properties: LIVE_TRASH }
    )
    const { search } = env.mailbox.gmailApp
    const original = search.getMockImplementation()
    // Gmail still lists threads that were labelled a moment ago.
    search.mockImplementation((query, offset, size) =>
      query.includes('clinic@')
        ? Array(size).fill(original('from:x@example.com', 0, 1)[0])
        : original(query, offset, size)
    )
    run(env)
    expect(env.mailbox.labelsOf('old')).toEqual(
      expect.arrayContaining(['Retention/30-Days', NEWS])
    )
    expect(env.mailbox.labelsOf('old')).not.toContain('TRASH')
  })

  test('Retention/Permanent on one message keeps the whole thread', () => {
    const env = setUp(
      { t: [tagged(90), mail(80, 'x@example.com', ['P1'])] },
      {
        labels: { ...TAGGED, P1: 'Retention/Permanent' },
        properties: LIVE_TRASH,
      }
    )
    run(env)
    expect(env.mailbox.labelsOf('t')).not.toContain('TRASH')
  })

  test('a pause stops an existing install between two threads', () => {
    const env = setUp(
      { a: [tagged(50)], b: [tagged(60)] },
      {
        labels: { ...TAGGED },
        hasSheetFile: false,
        properties: {
          SAFETY_DEFAULTS: 'legacy',
          PROTECTED_SENDERS: 'mum@example.com',
        },
      }
    )
    const { moveThreadsToTrash } = env.mailbox.gmailApp
    const original = moveThreadsToTrash.getMockImplementation()
    moveThreadsToTrash.mockImplementationOnce((list) => {
      original(list)
      env.script.setProperty('SAFETY_PAUSED', '[]')
    })
    run(env)
    expect(moveThreadsToTrash).toHaveBeenCalledTimes(1)
  })
})

describe('label names as Gmail searches them', () => {
  test.each([
    ["Mom's & Dad's", "Mom's---Dad's"],
    ['Work: now', 'Work:-now'],
    ['One+two [x]', 'One+two-[x]'],
  ])('%s is found, so a finished thread is left out', (name, term) => {
    const rules = {
      ...RULES,
      classificationRules: [
        { ...RULES.classificationRules[0], taxonomyLabel: name },
      ],
    }
    const env = setUp(
      { done: [mail(1, undefined, ['INBOX', 'T1'])] },
      { rules, labels: { T1: name }, properties: LIVE }
    )
    run(env)
    const query = env.mailbox.gmailApp.search.mock.calls[0][0]
    expect(query).toContain(`-label:${term}`)
    expect(env.mailbox.gmailApp.search(query, 0, 9)).toEqual([])
  })

  test('a rule with a quoted label name still acts', () => {
    const rules = {
      classificationRules: [],
      executionRules: [
        {
          tag: 'Old News',
          action: 'trash',
          query: 'label:"Old News" older_than:30d -label:"Keep this"',
        },
      ],
    }
    const env = setUp(
      {
        old: [mail(90, undefined, ['INBOX', 'T1'])],
        kept: [
          mail(90, undefined, ['INBOX', 'T1']),
          mail(80, undefined, ['T2']),
        ],
      },
      {
        rules,
        labels: { T1: 'Old News', T2: 'Keep this' },
        properties: LIVE_TRASH,
      }
    )
    run(env)
    expect(env.mailbox.labelsOf('old')).toContain('TRASH')
    expect(env.mailbox.labelsOf('kept')).not.toContain('TRASH')
  })
})
