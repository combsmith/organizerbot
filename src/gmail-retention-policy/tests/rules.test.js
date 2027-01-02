const tool = require('../src/index')
const {
  DAY_MS,
  createMailbox,
  createProject,
  mail,
} = require('./helpers/mailbox')

const HOLD = 'OrganizerBot/Review (retention)'
const PERMANENT = 'Retention/Permanent'
const LIVE = { DRY_RUN: 'false' }
const LIVE_TRASH = { DRY_RUN: 'false', TRASH_ENABLED: 'true' }
const NEWS = 'news@example.com'
const SHOP = 'shop@example.com'
const CLINIC = 'clinic@example.com'

const START = Date.parse('2027-01-01T12:00:00Z')
let now
beforeEach(() => {
  now = START
  jest.spyOn(Date, 'now').mockImplementation(() => (now += 1))
})
afterEach(() => jest.restoreAllMocks())

const sort = (taxonomyLabel, retentionTag, query) => ({
  taxonomyLabel,
  retentionTag,
  query,
})
const trash = (query, more) => ({ tag: 'T', action: 'trash', query, ...more })
const archive = (query) => ({ tag: 'A', action: 'archive', query })
const TRASH_30 = trash(
  'label:Retention/30-Days older_than:30d -label:Retention/Permanent'
)

const setUp = (threads, sortRules, executionRules, options = {}) => {
  const mailbox = createMailbox({ threads, labels: options.labels })
  const rules = { classificationRules: sortRules, executionRules }
  const env = { mailbox, ...createProject({ mailbox, rules, ...options }) }
  const run = () => tool.runRetentionTool(env.project)
  const plan = (id) => env.rows('Plan').find((row) => row['Item ID'] === id)
  const after = (id) => {
    const { labels, inInbox, inTrash } = JSON.parse(plan(id).After)
    return { labels, inInbox, inTrash }
  }
  const state = (id) => {
    const keys = mailbox.labelsOf(id)
    return {
      labels: keys
        .filter((key) => !/^(INBOX|TRASH)$/.test(key))
        .sort((a, b) => a.localeCompare(b)),
      inInbox: keys.includes('INBOX'),
      inTrash: keys.includes('TRASH'),
    }
  }
  const goLive = (properties = LIVE) =>
    Object.entries(properties).forEach((entry) =>
      env.script.setProperty(...entry)
    )
  return { ...env, run, plan, after, state, goLive }
}
const WITH_TRASH = { properties: { TRASH_ENABLED: 'true' } }

describe('two classification rules with the same taxonomy label', () => {
  const thirty = sort('Offers', 'Retention/30-Days', 'from:news@example.com')
  const permanent = sort('Offers', PERMANENT, 'from:clinic@example.com')
  const both = () => ({ t: [mail(90, NEWS), mail(80, CLINIC)] })

  test.each([
    ['first', [permanent, thirty]],
    ['last', [thirty, permanent]],
  ])('both give their tag, with the Permanent rule %s', (_name, rules) => {
    const env = setUp(both(), rules, [TRASH_30], WITH_TRASH)
    env.run()
    const planned = env.after('t')
    expect(planned.inTrash).toBe(false)
    env.goLive()
    env.run()
    env.run()
    expect(env.state('t')).toEqual(planned)
    expect(planned.labels).toContain(PERMANENT)
  })

  test('the taxonomy label comes last, so a failed tag is tried again', () => {
    const env = setUp(both(), [thirty, permanent], [TRASH_30], {
      properties: LIVE_TRASH,
    })
    const { createLabel } = env.mailbox.gmailApp
    const original = createLabel.getMockImplementation()
    createLabel.mockImplementation((name) => {
      if (name !== PERMANENT) return original(name)
      createLabel.mockImplementation(original)
      throw new Error('Gmail is busy')
    })
    env.run()
    expect(env.rows('Journal')[0].Status).toBe('failed')
    const isSorted = env.state('t').labels.includes('Offers')
    expect(env.state('t').labels.includes(PERMANENT)).toBe(isSorted)
    env.run()
    expect(env.state('t').labels).toContain(PERMANENT)
    expect(env.state('t').inTrash).toBe(false)
  })

  test('a thread the other rule sorted before is left alone, and it says so', () => {
    const env = setUp(
      {
        t: [
          mail(90, NEWS, ['INBOX', 'L1', 'L2']),
          // A reply that came after the thread got its labels.
          mail(80, CLINIC),
        ],
      },
      [thirty, permanent],
      [TRASH_30],
      { ...WITH_TRASH, labels: { L1: 'Offers', L2: 'Retention/30-Days' } }
    )
    env.run()
    expect(env.after('t').inTrash).toBe(false)
    expect(env.plan('t').Reason).toContain(`would also give it ${PERMANENT}`)
    env.goLive()
    env.run()
    expect(env.state('t').inTrash).toBe(false)
    expect(env.logText()).toContain(`would also give it ${PERMANENT}`)
  })

  test('a thread with mail of the last minutes waits for the next run', () => {
    const env = setUp({ t: [mail(0, NEWS)] }, [thirty, permanent], [], {
      properties: LIVE,
    })
    env.run()
    expect(env.state('t').labels).toEqual([])
    now += 60 * 60 * 1000
    env.run()
    expect(env.state('t').labels).toEqual(['Offers', 'Retention/30-Days'])
  })

  test('mail that arrives while the labels are added stops the change', () => {
    const env = setUp({ t: [mail(5, NEWS)] }, [thirty, permanent], [], {
      properties: LIVE,
    })
    const { search } = env.mailbox.gmailApp
    const original = search.getMockImplementation()
    search.mockImplementation((...args) =>
      original(...args).map((thread) => ({
        ...thread,
        refresh: () => env.mailbox.threads.t.push(mail(0, CLINIC)),
      }))
    )
    env.run()
    expect(env.state('t').labels).toEqual([])
  })

  test('nothing is labelled if there is no time to compare the rules', () => {
    const env = setUp(both(), [thirty, permanent], [TRASH_30], {
      properties: LIVE_TRASH,
    })
    const { search } = env.mailbox.gmailApp
    const original = search.getMockImplementation()
    search.mockImplementation((...args) => {
      now += 5 * 60 * 1000
      return original(...args)
    })
    env.run()
    expect(env.state('t').labels).toEqual([])
  })
})

describe('a rule that finds a thread after another one gave their label', () => {
  const offers = sort('Offers', 'Retention/30-Days', 'from:news@example.com')
  const shops = sort('Shops', 'Keep', 'from:news@example.com')
  const inEveryOrder = (rules) =>
    rules.length < 2
      ? [rules]
      : rules.flatMap((rule) =>
          inEveryOrder(rules.filter((r) => r !== rule)).map((rest) => [
            rule,
            ...rest,
          ])
        )

  test.each([
    ['one label', [shops, sort('Offers', PERMANENT, 'label:Shops')]],
    [
      'a label and a sender',
      [shops, sort('Offers', PERMANENT, 'label:Shops from:news@example.com')],
    ],
    [
      'a label at the end of a chain',
      [
        shops,
        sort('Big', 'Keep', 'label:Shops'),
        sort('Offers', PERMANENT, 'label:Big'),
      ],
    ],
    [
      'a label at the end of a chain, and a sender',
      [
        shops,
        sort('Big', 'Keep', 'label:Shops from:news@example.com'),
        sort('Offers', PERMANENT, 'label:Big from:news@example.com'),
      ],
    ],
    [
      'a label and a sender, next to a rule with the same two labels',
      [
        shops,
        sort('Offers', PERMANENT, 'from:news@example.com'),
        sort('Offers', PERMANENT, 'label:Shops from:news@example.com'),
      ],
    ],
  ])('if it asks for %s, it still gives its tag', (_name, others) => {
    for (const rules of inEveryOrder([offers, ...others])) {
      const env = setUp({ t: [mail(90, NEWS)] }, rules, [TRASH_30], {
        properties: LIVE_TRASH,
      })
      for (let i = 0; i < 8; i++) env.run()
      expect(env.state('t').labels).toContain(PERMANENT)
      expect(env.state('t').labels).toContain('Offers')
      expect(env.state('t').labels).toContain('Retention/30-Days')
      expect(env.state('t').inTrash).toBe(false)
    }
  })

  test.each([
    ['a label of that rule', 'label:Retention/30-Days from:news@example.com'],
    ['a greater age', 'from:news@example.com older_than:60d'],
    ['a label of the owner', 'label:Mine'],
  ])('if it asks for %s, the thread is left alone', (_name, query) => {
    for (const rules of inEveryOrder([
      offers,
      sort('Offers', PERMANENT, query),
    ])) {
      const env = setUp({ t: [mail(20, NEWS)] }, rules, [TRASH_30], {
        properties: LIVE_TRASH,
        labels: { L1: 'Mine' },
      })
      env.run()
      expect(env.state('t').labels).toEqual(['Offers', 'Retention/30-Days'])
      now += 70 * DAY_MS
      env.mailbox.threads.t[0].labelIds.push('L1')
      env.goLive({ DRY_RUN: 'true' })
      env.run()
      expect(env.after('t').inTrash).toBe(false)
      expect(env.plan('t').Reason).toContain(`would also give it ${PERMANENT}`)
      env.goLive()
      for (let i = 0; i < 3; i++) env.run()
      expect(env.state('t').inTrash).toBe(false)
      expect(env.logText()).toContain(`would also give it ${PERMANENT}`)
      // As the log says, without the label it is sorted again.
      env.mailbox.gmailApp
        .getUserLabelByName('Offers')
        .removeFromThreads([{ getId: () => 't' }])
      for (let i = 0; i < 3; i++) env.run()
      expect(env.state('t').labels).toContain(PERMANENT)
    }
  })
})

describe('classification rules that look at labels of other rules', () => {
  const news = sort('News', 'Retention/30-Days', 'from:news@example.com')

  test.each([
    ['a pattern', '-label:Retention/*'],
    ['a name', '-label:Retention/30-Days'],
  ])('leaving out %s, a rule takes effect after the others', (_name, part) => {
    const other = sort('Work', 'Keep', `from:example.com ${part}`)
    const env = setUp(
      { t: [mail(90, NEWS)], u: [mail(90, SHOP)] },
      [other, news],
      [TRASH_30],
      WITH_TRASH
    )
    env.run()
    const planned = [env.after('t'), env.after('u')]
    expect(planned.map(({ inTrash }) => inTrash)).toEqual([true, false])
    env.goLive()
    env.run()
    env.run()
    expect([env.state('t'), env.state('u')]).toEqual(planned)
    expect(planned[0].labels).toEqual(['News', 'Retention/30-Days'])
  })

  test('asking for a label of another rule, it is waited for', () => {
    const keep = sort('Kept', PERMANENT, 'label:News')
    const env = setUp({ t: [mail(90)] }, [keep, news], [TRASH_30], WITH_TRASH)
    env.run()
    const planned = env.after('t')
    expect(planned.labels).toContain(PERMANENT)
    env.goLive()
    const { search } = env.mailbox.gmailApp
    const original = search.getMockImplementation()
    // Gmail does not find the new label at once.
    search.mockImplementation((query, ...rest) =>
      query.startsWith('(label:News)') ? [] : original(query, ...rest)
    )
    env.run()
    expect(env.state('t').inTrash).toBe(false)
    expect(env.logText()).toContain('looks for labels that this run has just')
    search.mockImplementation(original)
    env.run()
    env.run()
    expect(env.state('t')).toEqual(planned)
  })

  test('the preview says when it cannot tell', () => {
    const keep = sort('Kept', PERMANENT, 'label:News from:news@example.com')
    const env = setUp({ t: [mail(90)] }, [keep, news], [TRASH_30])
    env.run()
    expect(env.plan('t').Note).toContain('The rule for Kept')
    expect(env.plan('t').Note).toContain('may differ')
  })
})

describe('classification rules that depend on each other in a chain', () => {
  test('a rule comes after the rules it depends on, in any order', () => {
    const a = sort('A', 'Retention/30-Days', 'from:news@example.com')
    const b = sort('B', 'Btag', 'label:A')
    const c = sort('C', PERMANENT, 'from:news@example.com -label:B')
    const env = setUp({ t: [mail(90, NEWS)] }, [c, b, a], [TRASH_30], {
      ...WITH_TRASH,
    })
    env.run()
    const planned = env.after('t')
    env.goLive()
    for (let i = 0; i < 4; i++) env.run()
    expect(env.state('t')).toEqual(planned)
    expect(planned.inTrash).toBe(true)
  })
})

describe('a classification rule with an age', () => {
  test('does not label a thread that is too new for it', () => {
    const env = setUp(
      { t: [mail(5, NEWS)], u: [mail(90, NEWS)] },
      [
        sort('News', 'Retention/30-Days', 'from:news@example.com'),
        sort('Old', PERMANENT, 'label:News older_than:30d'),
      ],
      [],
      { properties: LIVE }
    )
    now += 60 * 60 * 1000
    for (let i = 0; i < 3; i++) env.run()
    expect(env.state('t').labels).not.toContain(PERMANENT)
    expect(env.state('u').labels).toContain(PERMANENT)
  })
  test('the preview knows that one old message is enough for Gmail', () => {
    const env = setUp(
      { t: [mail(90, NEWS), mail(40, NEWS)] },
      [
        sort('News', 'Keep', 'from:news@example.com'),
        sort('Old', 'Retention/30-Days', 'label:News older_than:60d'),
      ],
      [TRASH_30],
      WITH_TRASH
    )
    env.run()
    const planned = env.after('t')
    env.goLive()
    for (let i = 0; i < 3; i++) env.run()
    expect(env.state('t').inTrash).toBe(true)
    expect(planned).toEqual(env.state('t'))
  })
})

describe('execution rules with groups, OR and "-"', () => {
  const labels = { L1: 'Old', L2: PERMANENT, L3: 'Other', L4: 'Keep (me)' }

  test.each([
    'label:Old older_than:30d -{label:Keep--me- label:Retention/Permanent}',
    'label:Old older_than:30d -(label:Keep--me- OR label:Retention/Permanent)',
    'label:Old older_than:30d -label:(Keep--me- OR Retention/Permanent)',
    '{label:Old label:Other} older_than:30d -label:Retention/Permanent',
    '(label:Old OR label:Other) older_than:30d -label:Retention/Permanent',
    'label:Old (from:news OR "offers") older_than:30d -label:Retention/Permanent',
    '((label:Old -label:Retention/Permanent) OR label:Nothing) older_than:30d',
    'label:Old older_than:30d -in:Retention/Permanent',
    'label:Old older_than:30d -label:Retention/*',
  ])('%s', (query) => {
    const env = setUp(
      {
        // Only one message has the label, so Gmail finds the other one.
        kept: [
          mail(90, NEWS, ['INBOX', 'L1']),
          mail(80, NEWS, ['INBOX', 'L1', 'L2']),
        ],
        due: [mail(90, NEWS, ['INBOX', 'L1'])],
      },
      [],
      [trash(query)],
      { labels, ...WITH_TRASH }
    )
    env.run()
    expect(env.after('kept').inTrash).toBe(false)
    expect(env.plan('kept').Reason).toContain('does not fit the whole thread')
    expect(env.after('due').inTrash).toBe(true)
    env.goLive()
    env.run()
    expect(env.state('kept').inTrash).toBe(false)
    expect(env.state('due').inTrash).toBe(true)
  })

  test.each([
    'label:Old older_than:30d (from:news',
    'label:Old older_than:30d from:news)',
    'label:Old older_than:30d "offers',
    'label:Old older_than:30d OR',
    'label:Old older_than:30d OR OR from:news',
    'label:Old older_than:30d from:a | from:news',
    'label:Old older_than:30d or from:news',
    'label:Old older_than:30d ()',
    'label: older_than:30d',
  ])('a search that cannot be read does nothing: %s', (query) => {
    const env = setUp(
      { t: [mail(90, NEWS, ['INBOX', 'L1'])] },
      [],
      [trash(query, { olderThan: '30d' })],
      { labels, ...WITH_TRASH }
    )
    const { search } = env.mailbox.gmailApp
    const original = search.getMockImplementation()
    search.mockImplementation((_query, ...rest) =>
      original('label:Old', ...rest)
    )
    env.run()
    expect(env.after('t').inTrash).toBe(false)
    expect(env.plan('t').Reason).toContain('its search cannot be read')
    env.goLive()
    env.run()
    expect(env.state('t').inTrash).toBe(false)
    expect(env.logText()).toContain('its search cannot be read')
  })

  test('an inbox condition counts for the whole thread', () => {
    const env = setUp(
      {
        t: [mail(90, NEWS, ['L1']), mail(80, NEWS, ['INBOX', 'L1'])],
        u: [mail(90, NEWS, ['L1'])],
      },
      [],
      [trash('label:Old older_than:30d -label:inbox')],
      { labels, properties: LIVE_TRASH }
    )
    env.run()
    expect(env.state('t').inTrash).toBe(false)
    expect(env.state('u').inTrash).toBe(true)
  })

  test('a thread with a label is not one without labels', () => {
    const env = setUp(
      { t: [mail(900, SHOP, ['L2']), mail(800, SHOP)], u: [mail(900, SHOP)] },
      [],
      [trash('-has:userlabels older_than:1y')],
      { labels, properties: LIVE_TRASH }
    )
    env.run()
    expect(env.state('t').inTrash).toBe(false)
    expect(env.state('u').inTrash).toBe(true)
  })

  test('a rule for labelled mail also counts for labels added first', () => {
    const env = setUp(
      { t: [mail(900, NEWS)] },
      [sort('News', 'Tag', 'from:news@example.com')],
      [trash('has:userlabels older_than:1y')],
      WITH_TRASH
    )
    env.run()
    const planned = env.after('t')
    expect(planned.inTrash).toBe(true)
    env.goLive()
    env.run()
    expect(env.state('t')).toEqual(planned)
  })

  test('a quoted label that Gmail cannot find is not promised', () => {
    const env = setUp(
      { t: [mail(90, NEWS)] },
      [sort('News', 'Keep (me)', 'from:news@example.com')],
      [trash('label:"Keep (me)" older_than:30d')],
      WITH_TRASH
    )
    env.run()
    const planned = env.after('t')
    expect(planned.inTrash).toBe(false)
    env.goLive()
    env.run()
    expect(env.state('t')).toEqual(planned)
  })
})

describe('ages', () => {
  test.each([
    ['older_than:30d -{label:a label:b}', { days: 30 }],
    ['older_than:30d -(label:a OR label:b)', { days: 30 }],
    ['older_than:(30d)', { days: 30 }],
    ['older_than:30d -{older_than:90d label:b}', null],
    ['label:a,older_than:30d', null],
    ['before:2020/13/1', null],
    ['before:2020/2/31', null],
  ])('%s', (query, expected) => {
    expect(tool.retentionCutoff({ query }, START)).toEqual(
      expected
        ? { readable: true, cutoff: START - expected.days * DAY_MS }
        : { readable: false, cutoff: null }
    )
  })
})

describe('trash rules and archive rules for the same thread', () => {
  const held = trash('label:Old older_than:30d')
  const moved = archive('label:Old older_than:30d is:inbox')
  const many = (labels) =>
    Object.fromEntries(
      Array.from({ length: 30 }, (_, i) => [`n${i}`, [mail(40, NEWS, labels)]])
    )

  test('a thread is held, not archived, whatever search finds it first', () => {
    const env = setUp(
      {
        // These keep the thread off the first page of the trash rule only.
        ...many(['INBOX', 'L2']),
        t: [mail(90, NEWS, ['INBOX', 'L1'])],
      },
      [],
      [moved, trash('{label:Old label:Other} older_than:30d')],
      { labels: { L1: 'Old', L2: 'Other' } }
    )
    env.run()
    const planned = env.after('t')
    expect(planned.inInbox).toBe(true)
    env.goLive()
    env.run()
    env.run()
    expect(env.state('t')).toEqual(planned)
    expect(planned.labels).toContain(HOLD)
  })

  test('a new message still ends the hold', () => {
    const env = setUp(
      { t: [mail(90, NEWS, ['INBOX', 'L1'])] },
      [],
      [moved, held],
      { labels: { L1: 'Old' }, properties: LIVE }
    )
    env.run()
    env.mailbox.threads.t.push(mail(31, NEWS, ['INBOX', 'L1']))
    env.run()
    expect(env.state('t').labels).toContain(HOLD)
    env.mailbox.threads.t.push(mail(1, NEWS))
    env.run()
    expect(env.state('t').labels).not.toContain(HOLD)
  })

  test('a damaged journal row does not stop the run, and the hold stays', () => {
    const env = setUp({ t: [mail(90, NEWS, ['INBOX', 'L1'])] }, [], [held], {
      labels: { L1: 'Old' },
      properties: LIVE,
    })
    env.run()
    const [file] = env.spreadsheetApp.__files
    const tab = file.getSheetByName('Journal')
    tab.getRange(2, 18, 1, 1).setValues([['oops']])
    env.mailbox.threads.t.push(mail(1, NEWS))
    expect(env.run().ok).toBe(true)
    expect(env.state('t').labels).toContain(HOLD)
  })

  test('the preview names a trash rule that only sees archived mail', () => {
    const env = setUp(
      { t: [mail(90, NEWS, ['INBOX', 'L1'])] },
      [],
      [moved, trash('label:Old older_than:30d -in:inbox')],
      { labels: { L1: 'Old' }, ...WITH_TRASH }
    )
    env.run()
    expect(env.after('t').inInbox).toBe(false)
    expect(env.plan('t').Note).toContain('a later run may apply it too')
  })

  test('threads that stay do not keep the archive rules waiting', () => {
    const env = setUp(
      {
        ...Object.fromEntries(
          Array.from({ length: 249 }, (_, i) => [
            `kept${i}`,
            [mail(90, NEWS, ['L2']), mail(2, NEWS)],
          ])
        ),
        ...many(['INBOX', 'L1']),
      },
      [],
      [
        archive('label:Old older_than:30d is:inbox'),
        trash('label:Other older_than:30d'),
      ],
      { labels: { L1: 'Old', L2: 'Other' }, properties: LIVE_TRASH }
    )
    for (let i = 0; i < 3; i++) env.run()
    for (let i = 0; i < 30; i++) expect(env.state(`n${i}`).inInbox).toBe(false)
  })
})

describe('a preview of mail that changes', () => {
  test('a row is out of date once no search finds the thread', () => {
    const env = setUp(
      { t: [mail(90, NEWS, ['INBOX', 'L1'])], u: [mail(90, SHOP)] },
      [],
      [trash('label:Old older_than:30d'), archive('older_than:60d')],
      { labels: { L1: 'Old' }, ...WITH_TRASH }
    )
    env.run()
    expect(env.plan('t').Status).toBe('planned')
    env.mailbox.threads.t = [mail(5, NEWS, ['INBOX'])]
    for (let i = 0; i < 3; i++) env.run()
    expect(env.plan('t').Status).toBe('out of date')
    expect(env.plan('u').Status).toBe('planned')
  })

  test('a rule whose search stopped finding the thread is dropped', () => {
    const env = setUp(
      { t: [mail(90, NEWS, ['INBOX', 'L1']), mail(80, CLINIC)] },
      [],
      [
        trash('from:clinic older_than:30d'),
        archive('label:Old older_than:30d'),
      ],
      { labels: { L1: 'Old' }, ...WITH_TRASH }
    )
    env.run()
    expect(env.after('t').inTrash).toBe(true)
    env.mailbox.threads.t.pop()
    for (let i = 0; i < 3; i++) env.run()
    const planned = env.after('t')
    expect(planned).toMatchObject({ inTrash: false, inInbox: false })
    env.goLive()
    env.run()
    expect(env.state('t')).toEqual(planned)
  })
})

describe('a preview of an existing install', () => {
  const legacy = (threads, sortRules, executionRules, labels) =>
    setUp(threads, sortRules, executionRules, {
      labels,
      properties: { SAFETY_DEFAULTS: 'legacy', DRY_RUN: 'true' },
    })

  test('only the first of two rules with one label applies', () => {
    const env = legacy(
      { t: [mail(90, NEWS), mail(80, CLINIC)] },
      [
        sort('Offers', 'Retention/30-Days', 'from:news@example.com'),
        sort('Offers', PERMANENT, 'from:clinic@example.com'),
      ],
      [TRASH_30]
    )
    env.run()
    const planned = env.after('t')
    expect(planned.inTrash).toBe(true)
    expect(env.plan('t').Note).toContain('may differ')
    env.goLive()
    env.run()
    expect(env.state('t').inTrash).toBe(true)
  })

  test('says it may differ for a rule that asks for any label', () => {
    const env = legacy(
      { t: [mail(61, CLINIC, ['INBOX', 'L2']), mail(61, NEWS)] },
      [sort('News', 'Retention/30-Days', 'from:news@example.com')],
      [trash('from:news has:userlabels older_than:30d')],
      { L2: 'Mine' }
    )
    env.run()
    expect(env.plan('t').Note).toContain('may not apply')
  })

  test('says that leaving out labels by a pattern may not work', () => {
    const env = legacy(
      { t: [mail(90, NEWS)] },
      [sort('News', 'Retention/30-Days', 'from:news@example.com')],
      [trash('from:news older_than:30d -label:Retention/*')]
    )
    env.run()
    expect(env.plan('t').Note).toContain('may not apply')
  })

  test.each([
    ['a label on one message', ['L2'], TRASH_30.query],
    ['its age in months', [], 'label:Retention/30-Days older_than:2m'],
  ])('says it may differ because of %s', (_name, labelIds, query) => {
    const env = legacy(
      { t: [mail(61, NEWS, ['INBOX', ...labelIds]), mail(61, NEWS)] },
      [sort('News', 'Retention/30-Days', 'from:news@example.com')],
      [trash(query)],
      { L2: PERMANENT }
    )
    env.run()
    expect(env.plan('t').Note).toContain('may not apply')
  })
})

describe('a mailbox in which something always stays or arrives', () => {
  /** Threads that were sorted and then got a message without the labels. */
  const sorted = (name, count, from, labelIds) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, i) => [
        `${name}${i}`,
        [mail(20, from, ['INBOX', ...labelIds]), mail(2, from)],
      ])
    )
  const labels = { L1: 'News', L2: 'Retention/30-Days', L3: 'Shops' }

  test('searches that take several runs do not stop trash for ever', () => {
    const env = setUp(
      {
        ...sorted('n', 200, NEWS, ['L1', 'L2']),
        ...sorted('s', 400, SHOP, ['L3', 'L2']),
        due: [mail(90, NEWS, ['INBOX', 'L1', 'L2'])],
      },
      [
        sort('News', 'Retention/30-Days', 'from:news@example.com'),
        sort('Shops', 'Retention/30-Days', 'from:shop@example.com'),
      ],
      [TRASH_30],
      { labels, properties: LIVE_TRASH }
    )
    // 600 threads at 250 a run, and one more run for the trash rule.
    for (let i = 0; i < 4; i++) env.run()
    expect(env.state('due').inTrash).toBe(true)
  })

  test('new mail in every run does not stop a rule that asks for a label', () => {
    const env = setUp(
      { due: [mail(90, NEWS, ['INBOX', 'L1', 'L2'])] },
      [
        sort('News', 'Retention/30-Days', 'from:news@example.com'),
        sort('Shops', PERMANENT, 'label:News from:shop@example.com'),
      ],
      [TRASH_30],
      { labels, properties: LIVE_TRASH }
    )
    for (let i = 0; i < 3; i++) {
      env.mailbox.threads[`new${i}`] = [mail(1, NEWS)]
      env.run()
    }
    expect(env.state('due').inTrash).toBe(true)
    env.run()
    expect(env.state('new2').labels).toContain('News')
  })

  test('too many threads without labels are tried again in each run', () => {
    const env = setUp(
      Object.fromEntries(
        Array.from({ length: 205 }, (_, i) => [`t${i}`, [mail(90)]])
      ),
      [sort('News', 'Retention/30-Days', 'from:news@example.com')],
      [TRASH_30],
      { properties: LIVE_TRASH }
    )
    const { createLabel } = env.mailbox.gmailApp
    const original = createLabel.getMockImplementation()
    createLabel.mockImplementation(() => {
      throw new Error('Gmail is busy')
    })
    env.run()
    expect(env.logText()).toContain('nothing is archived or trashed')
    createLabel.mockImplementation(original)
    for (let i = 0; i < 3; i++) env.run()
    expect(env.state('t0').inTrash).toBe(true)
  })
})

describe('what Gmail search does not know yet', () => {
  test('mail of the last minutes stops a rule without an age', () => {
    const env = setUp(
      { t: [mail(5, NEWS, ['INBOX', 'L1']), mail(0, CLINIC)] },
      [sort('Health', PERMANENT, 'from:clinic@example.com')],
      [archive('label:News is:inbox -label:Retention/Permanent')],
      { labels: { L1: 'News' }, properties: LIVE }
    )
    const { search } = env.mailbox.gmailApp
    const original = search.getMockImplementation()
    search.mockImplementation((query, ...rest) =>
      query.includes('from:clinic') ? [] : original(query, ...rest)
    )
    env.run()
    expect(env.state('t').inInbox).toBe(true)
    search.mockImplementation(original)
    now += 60 * 60 * 1000
    env.run()
    expect(env.state('t')).toMatchObject({
      labels: ['Health', 'News', PERMANENT],
      inInbox: true,
    })
  })

  test('a label the owner adds during the run keeps the thread', () => {
    const env = setUp(
      { t: [mail(90, NEWS, ['INBOX', 'L1'])] },
      [],
      [TRASH_30],
      {
        labels: { L1: 'Retention/30-Days', L2: PERMANENT },
        properties: LIVE_TRASH,
      }
    )
    const { search } = env.mailbox.gmailApp
    const original = search.getMockImplementation()
    search.mockImplementation((...args) =>
      original(...args).map((thread) => ({
        ...thread,
        refresh: () => env.mailbox.threads.t[0].labelIds.push('L2'),
      }))
    )
    env.run()
    expect(env.state('t').inTrash).toBe(false)
    expect(env.rows('Journal')[0].Note).toContain('different by now')
  })

  test('a missing label is noticed behind the first 500 threads too', () => {
    const labels = { L1: 'Retention/30-Days', L2: PERMANENT, L3: 'Health' }
    const env = setUp(
      {
        t: [mail(90, CLINIC, ['INBOX', 'L1'])],
        ...Object.fromEntries(
          Array.from({ length: 520 }, (_, i) => [
            `n${i}`,
            [mail(20, CLINIC, ['L2', 'L3']), mail(2, CLINIC)],
          ])
        ),
      },
      [sort('Health', PERMANENT, 'from:clinic@example.com')],
      [trash('label:Retention/30-Days older_than:30d')],
      { labels, properties: LIVE_TRASH }
    )
    const { search } = env.mailbox.gmailApp
    const original = search.getMockImplementation()
    // The label search went past the thread, for example after other mail moved.
    search.mockImplementation((query, offset, size) =>
      original(query, offset, size).filter(
        (thread) =>
          size >= 500 ||
          !query.startsWith('(from:clinic') ||
          thread.getId() !== 't'
      )
    )
    for (let i = 0; i < 5; i++) env.run()
    const ran = search.mock.calls.some(([q]) => q.startsWith('label:Retention'))
    expect(ran).toBe(true)
    expect(env.state('t').inTrash).toBe(false)
  })

  test('a label added a moment ago counts for a rule that leaves it out', () => {
    const env = setUp(
      { t: [mail(90, CLINIC)] },
      [
        sort('Other', 'Retention/30-Days', 'from:example.com -label:Health'),
        sort('Health', PERMANENT, 'from:clinic@example.com'),
      ],
      [trash('label:Retention/30-Days older_than:30d')],
      WITH_TRASH
    )
    env.run()
    const planned = env.after('t')
    expect(planned).toMatchObject({
      labels: ['Health', PERMANENT],
      inTrash: false,
    })
    env.goLive()
    const { search } = env.mailbox.gmailApp
    const original = search.getMockImplementation()
    search.mockImplementation((query, ...rest) =>
      original(query.replace(' -label:Health)', ')'), ...rest)
    )
    env.run()
    search.mockImplementation(original)
    env.run()
    expect(env.state('t')).toEqual(planned)
  })

  test('a classification search that cannot be read is waited for', () => {
    const env = setUp(
      { t: [mail(90, NEWS)] },
      [
        sort('Kept', PERMANENT, 'label:News or from:shop@example.com'),
        sort('News', 'Retention/30-Days', 'from:news@example.com'),
      ],
      [trash('from:news older_than:30d -label:Retention/Permanent')],
      WITH_TRASH
    )
    const { search } = env.mailbox.gmailApp
    const original = search.getMockImplementation()
    const find =
      (isReady) =>
      (query, ...rest) =>
        query.startsWith('(label:News or')
          ? original(isReady ? '(label:News) -label:Kept' : 'None', ...rest)
          : original(query, ...rest)
    search.mockImplementation(find(false))
    env.run()
    expect(env.plan('t').Note).toContain('cannot be read')
    expect(env.logText()).toContain('cannot be read')
    env.goLive()
    env.run()
    expect(env.state('t').inTrash).toBe(false)
    search.mockImplementation(find(true))
    for (let i = 0; i < 3; i++) env.run()
    expect(env.state('t').labels).toContain(PERMANENT)
    expect(env.state('t').inTrash).toBe(false)
  })

  test('it says so if there is no time to compare rules with one label', () => {
    const env = setUp(
      { t: [mail(90, NEWS)] },
      [
        sort('Offers', 'Retention/30-Days', 'from:news@example.com'),
        sort('Offers', PERMANENT, 'from:clinic@example.com'),
      ],
      [],
      { properties: LIVE }
    )
    const { search } = env.mailbox.gmailApp
    const original = search.getMockImplementation()
    search.mockImplementation((...args) => {
      now += 5 * 60 * 1000
      return original(...args)
    })
    env.run()
    expect(env.logText()).toContain('share a label find more threads')
  })
})

describe('searches for mail without labels', () => {
  test.each(['has:nouserlabels', '-has:userlabels'])(
    'a classification rule with %s comes after the others',
    (query) => {
      const env = setUp(
        { t: [mail(90, NEWS)], u: [mail(90, SHOP)] },
        [
          sort('Unsorted', 'Keep', query),
          sort('News', 'Retention/30-Days', 'from:news@example.com'),
        ],
        [TRASH_30, trash('label:Unsorted older_than:1y')],
        WITH_TRASH
      )
      env.run()
      const planned = [env.after('t'), env.after('u')]
      expect(planned.map(({ labels }) => labels)).toEqual([
        ['News', 'Retention/30-Days'],
        ['Keep', 'Unsorted'],
      ])
      env.goLive()
      env.run()
      env.run()
      expect([env.state('t'), env.state('u')]).toEqual(planned)
    }
  )
})

test('a thread on hold still counts as one without labels', () => {
  const env = setUp(
    { t: [mail(900, SHOP)] },
    [],
    [trash('has:nouserlabels older_than:1y')],
    { properties: LIVE }
  )
  env.run()
  expect(env.state('t').labels).toEqual([HOLD])
  env.goLive(LIVE_TRASH)
  const { search } = env.mailbox.gmailApp
  const original = search.getMockImplementation()
  search.mockImplementation((query, ...rest) =>
    query.startsWith('has:nouserlabels') ? [] : original(query, ...rest)
  )
  env.run()
  expect(env.state('t').inTrash).toBe(true)
})

describe('random rules and mail', () => {
  const TAGS = ['Retention/30-Days', PERMANENT, 'Keep (me)']
  const TAXONOMY = ['News', 'Shops (EU, UK)']
  const SENDERS = [NEWS, SHOP, CLINIC]
  const createRandom = (seed) => {
    let state = seed * 48271
    return () => (state = (state * 48271) % 2147483647) / 2147483647
  }
  const term = (name) => `label:${name.replace(/[\s()]/g, '-')}`

  /** Each rule comes with what it means, so that no test reads a search. */
  const createCase = (seed) => {
    const random = createRandom(seed)
    const pick = (list) => list[Math.floor(random() * list.length)]
    const sortRules = Array.from({ length: 3 }, () => {
      const senders = [pick(SENDERS), pick(SENDERS)]
      const query = pick([
        `from:${senders[0]}`,
        `from:(${senders.join(' OR ')})`,
        `{from:${senders.join(' from:')}}`,
      ])
      return sort(pick(TAXONOMY), pick(TAGS), query)
    })
    const executionRules = Array.from({ length: 2 }, () => {
      const [tag, left, other] = [pick(TAGS), pick(TAGS), pick(TAGS)]
      const days = pick([30, 60])
      const sender = pick(SENDERS)
      // The query and, apart from it, what it selects: labels of the thread and
      // the senders of its messages.
      const [wanted, selects] = pick([
        [term(tag), (names) => names.includes(tag)],
        [
          `{${term(tag)} ${term(other)}}`,
          (names) => names.includes(tag) || names.includes(other),
        ],
        [
          `(${term(tag)} OR from:${sender})`,
          (names, senders) => names.includes(tag) || senders.includes(sender),
        ],
      ])
      const leftOut = pick([`-${term(left)}`, `-{label:None ${term(left)}}`])
      const query = `${wanted} older_than:${days}d ${leftOut}`
      const action = pick(['trash', 'archive'])
      return { tag, action, query, days, left, selects }
    })
    const labels = Object.fromEntries(
      [...TAGS, ...TAXONOMY].map((name, i) => [`X${i}`, name])
    )
    const createMail = () =>
      mail(Math.floor(random() * 120) + 0.5, pick(SENDERS), [
        ...(random() < 0.7 ? ['INBOX'] : []),
        ...Object.keys(labels).filter(() => random() < 0.08),
      ])
    const threads = Object.fromEntries(
      Array.from({ length: 4 }, (_, i) => [
        `t${i}`,
        Array.from({ length: 1 + Math.floor(random() * 3) }, createMail),
      ])
    )
    const properties = random() < 0.6 ? { TRASH_ENABLED: 'true' } : {}
    return {
      threads,
      sortRules,
      executionRules,
      options: { labels, properties },
    }
  }

  test('a live run does what the preview says and nothing a rule forbids', () => {
    let changed = 0
    for (let seed = 1; seed <= 150; seed++) {
      const { threads, sortRules, executionRules, options } = createCase(seed)
      const env = setUp(threads, sortRules, executionRules, options)
      const before = structuredClone(threads)
      env.run()
      env.run()
      expect(threads).toEqual(before)
      const ids = Object.keys(threads).filter((id) => env.plan(id))
      const planned = ids.map((id) => [seed, id, env.after(id)])

      env.goLive()
      for (let i = 0; i < 3; i++) env.run()
      expect(ids.map((id) => [seed, id, env.state(id)])).toEqual(planned)
      for (const id of Object.keys(threads)) {
        const { labels, inInbox, inTrash } = env.state(id)
        const wasInInbox = before[id].some((m) => m.labelIds.includes('INBOX'))
        const action = inTrash || labels.includes(HOLD) ? 'trash' : 'archive'
        if (action === 'archive' && inInbox === wasInInbox) continue
        changed++
        const age =
          (START - Math.max(...threads[id].map((m) => m.date))) / DAY_MS
        const allowed = executionRules.some(
          (rule) =>
            rule.action === action &&
            age > rule.days - 1 / 24 &&
            !labels.includes(rule.left) &&
            rule.selects(
              labels,
              threads[id].map((m) => m.from)
            )
        )
        expect([seed, id, allowed]).toEqual([seed, id, true])
      }

      const runs = env.rows('Journal').map((row) => row['Run ID'])
      for (const id of [...new Set(runs)].reverse()) {
        tool.undoRetentionRun(env.project, id)
      }
      const keys = (all) =>
        Object.values(all).map((list) => list.map((m) => m.labelIds.sort()))
      expect([seed, keys(threads)]).toEqual([seed, keys(before)])
    }
    expect(changed).toBeGreaterThan(80)
  })
})

describe('classification rules that depend on a cycle of rules', () => {
  test('a rule that asks for a label of a cycle is searched after it', () => {
    const rules = [
      sort('C', 'Keep', 'label:A'),
      sort('A', 'Keep', 'label:B from:a@example.com'),
      sort('B', 'Keep', 'label:A from:b@example.com'),
    ]
    const env = setUp({ t: [mail(5, 'a@example.com')] }, rules, [TRASH_30], {
      properties: LIVE_TRASH,
    })
    const order = []
    const original = env.mailbox.gmailApp.search
    env.mailbox.gmailApp.search = (query, ...rest) => {
      order.push(query)
      return original.call(env.mailbox.gmailApp, query, ...rest)
    }
    env.run()
    const at = (text) => order.findIndex((q) => q.startsWith(text))
    expect(at('(label:B from:a@example.com)')).toBeGreaterThanOrEqual(0)
    expect(at('(label:B from:a@example.com)')).toBeLessThan(at('(label:A)'))
  })
})
