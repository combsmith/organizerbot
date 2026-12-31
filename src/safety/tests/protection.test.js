const safety = require('../index')
const {
  extractSenderAddress_,
} = require('../../gmail-ai-classifier/src/index.js')
const { createMailThread } = require('../../../test-utils/mocks')

const settingsWith = (overrides = {}) => ({
  mode: 'legacy',
  dryRun: false,
  trashEnabled: true,
  protectsThreads: true,
  protectedSenders: [],
  protectedLabels: [],
  sendersUnreadable: false,
  labelsUnreadable: false,
  ...overrides,
})

const failing = () => {
  throw new Error('Gmail is unavailable')
}

test('a comment inside a word makes the From header unreadable', () => {
  const { unreadable } = safety.safetySenderAddresses(
    'john.(team)doe@example.com'
  )
  expect(unreadable).toBe(true)
})

describe('sender address', () => {
  test.each([
    'friend@example.com',
    'Friend <Friend@Example.com>',
    '"Last, First" <first.last@mail.example.com>',
    'friend@example.com (Friend)',
    "'friend@example.com'",
    '"friend@example.com"',
    'no address here',
    'user@localhost',
    '',
  ])('%j reads as the classifier reads it', (from) => {
    expect(safety.safetySenderAddress(from)).toBe(extractSenderAddress_(from))
  })

  test('an address inside the display name does not hide the real one', () => {
    expect(
      safety.safetySenderAddress('"x <other@example.org>" <me@example.com>')
    ).toBe('me@example.com')
  })

  test('an apostrophe is part of the address', () => {
    expect(safety.safetySenderAddress("o'neil@example.com")).toBe(
      "o'neil@example.com"
    )
  })

  test('a leading apostrophe in the local part is kept', () => {
    expect(safety.safetySenderAddress("'alerts@example.com")).toBe(
      "'alerts@example.com"
    )
    expect(safety.safetySenderAddress("'alerts@example.com'")).toBe(
      'alerts@example.com'
    )
  })

  test('punctuation before the closing bracket is dropped', () => {
    expect(safety.safetySenderAddress('<me@example.com.>')).toBe(
      'me@example.com'
    )
    expect(safety.safetySenderAddress('<me@example.com,>')).toBe(
      'me@example.com'
    )
  })

  test('a punycode top-level domain is kept whole', () => {
    expect(safety.safetySenderAddress('user@example.xn--p1ai')).toBe(
      'user@example.xn--p1ai'
    )
  })
})

describe('every address in a header', () => {
  const settings = settingsWith({ protectedSenders: ['friend@example.com'] })
  const verdict = (from, overrides = {}) =>
    safety.safetyMayAct({
      action: 'trash',
      settings: { ...settings, ...overrides },
      thread: createMailThread({ from: [from] }),
    })

  test.each([
    'Friend <friend@example.com>, Other <o@example.org>',
    'Other <o@example.org>, Friend <friend@example.com>',
    'o@example.org, friend@example.com',
    'friend@example.com (via <o@example.org>)',
    'o@example.org (via <friend@example.com>)',
    'Other <o@example.org>; friend@example.com',
    "<'friend@example.com'>",
    '<mailto:friend@example.com>',
    '<MAILTO:Friend@Example.com>',
    '<"friend"@example.com>',
    '"friend"@example.com',
    '"Other" <o@example.org>, <"friend"@example.com>',
  ])('%s is protected, and neither archive nor trash is allowed', (from) => {
    expect(safety.safetySenderAddresses(from).addresses).toContain(
      'friend@example.com'
    )
    ;['archive', 'trash'].forEach((action) => {
      const result = safety.safetyMayAct({
        action,
        settings,
        thread: createMailThread({ from: [from] }),
      })
      expect(result.whenLive).toEqual({
        allowed: false,
        reason: 'protected-sender',
      })
      expect(result.allowed).toBe(false)
    })
  })

  test('every address is returned', () => {
    expect(
      safety.safetySenderAddresses('A <a@example.com>, B <b@example.org>')
    ).toEqual({
      addresses: ['a@example.com', 'b@example.org'],
      unreadable: false,
    })
  })

  test('an address inside a quoted display name is not a sender', () => {
    expect(
      safety.safetySenderAddresses('"x <friend@example.com>" <me@example.org>')
    ).toEqual({ addresses: ['me@example.org'], unreadable: false })
    expect(
      verdict('"x <friend@example.com>" <me@example.org>').whenLive
    ).toEqual({ allowed: true, reason: null })
  })

  test.each([
    '<u@bücher.example>',
    'u@bücher.example',
    'Other <o@example.org>, <u@bücher.example>',
    'user@localhost',
    'a@b@',
    '<@example.com>',
    'Friends:friend@example.com;',
    '<smtp:friend@example.com>',
    'From:friend@example.com',
    '<friend\u200b@example.com>',
    '<\u202afriend@example.com\u202c>',
    '<friend\u200e@example.com>',
    '<friend\u2060@example.com>',
    '<friend\xad@example.com>',
    '<friend\x00@example.com>',
    '\u2018friend@example.com\u2019',
    '\u201cfriend@example.com\u201d',
    '<\uff46riend@example.com>',
    '{friend@example.com}',
    '=?utf-8?Q?friend@example.com?=',
    'john .doe@example.com',
    'john(c).doe@example.com',
    '<u@mail.example.\u0440\u0444>',
    '<friend@mail.example.\uff43\uff4f\uff4d>',
    'jos\u00e9@acme.es',
    '"unclosed <friend@example.com>',
    'no address here',
    '',
  ])('%j cannot be read, so the thread is protected', (from) => {
    const result = safety.safetyCheckThread(
      createMailThread({ from: [from] }),
      settings
    )
    expect(result).toEqual({ protected: true, reason: 'unreadable' })
    expect(verdict(from).allowed).toBe(false)
  })

  test('a punycode host matches a punycode entry, a Unicode host is unreadable', () => {
    const idn = { protectedSenders: ['xn--bcher-kva.example'] }
    expect(
      safety.safetyCheckThread(
        createMailThread({ from: ['<u@xn--bcher-kva.example>'] }),
        settingsWith(idn)
      )
    ).toEqual({ protected: true, reason: 'protected-sender' })
    expect(
      safety.safetyCheckThread(
        createMailThread({ from: ['<u@bücher.example>'] }),
        settingsWith(idn)
      ).protected
    ).toBe(true)
  })
})

describe('sender protection', () => {
  const isProtected = (entry, ...from) =>
    safety.safetyCheckThread(
      createMailThread({ from }),
      settingsWith({ protectedSenders: [entry] })
    ).protected

  test.each([
    ['example.com', 'user@example.com', true],
    ['example.com', 'user@mail.example.com', true],
    ['example.com', 'User <USER@EXAMPLE.COM>', true],
    ['@example.com', 'user@mail.example.com', true],
    ['example.com', 'user@notexample.com', false],
    ['@example.com', 'user@notexample.com', false],
    ['example.com', 'user@example.com.example.org', false],
    ['friend@example.com', 'Friend@Example.com', true],
    ['friend@example.com', 'other@example.com', false],
    ['friend@example.com', 'friend@mail.example.com', false],
    ['friend@example.com', 'bestfriend@example.com', false],
  ])('%s against %s: %s', (entry, from, expected) => {
    expect(isProtected(entry, from)).toBe(expected)
  })

  test.each([0, 1, 2])('message %d of the thread is checked', (position) => {
    const from = ['a@example.org', 'b@example.org', 'c@example.org']
    from[position] = 'friend@example.com'
    expect(isProtected('example.com', ...from)).toBe(true)
  })
})

describe('label protection', () => {
  const settings = settingsWith({ protectedLabels: ['family'] })

  test.each([
    ['Family', false],
    ['FAMILY', false],
    ['Family/Kids', false],
    ['Family Tree', true],
    ['Work/Family', true],
    ['', false],
    [undefined, false],
  ])('label %j may be removed: %s', (label, expected) => {
    expect(safety.safetyMayRemoveLabel(label, settings)).toBe(expected)
  })

  test.each([
    ['Family', true],
    ['family/kids', true],
    ['Family Tree', false],
  ])('a thread carrying %s is protected: %s', (label, expected) => {
    const thread = createMailThread({
      from: ['a@example.org'],
      labels: ['Work', label],
    })
    expect(safety.safetyCheckThread(thread, settings).protected).toBe(expected)
  })

  test('no label may be removed while the list has an unreadable entry', () => {
    const broken = settingsWith({ labelsUnreadable: true })
    expect(safety.safetyMayRemoveLabel('Work', broken)).toBe(false)
  })

  test('names that match no label are reported', () => {
    const labels = createMailThread({
      labels: ['Family/Kids', 'Work'],
    }).getLabels()
    const logs = []
    const names = safety.safetyUnmatchedLabels(
      settingsWith({ protectedLabels: ['family', 'wrok'] }),
      { getUserLabels: () => labels },
      { log: (message) => logs.push(message) }
    )
    expect(names).toEqual(['wrok'])
    expect(logs.join()).toMatch(/PROTECTED_LABELS.*wrok/)
  })
})

describe('a list that cannot be read', () => {
  const thread = createMailThread({ from: ['a@example.org'] })

  test.each([{ sendersUnreadable: true }, { labelsUnreadable: true }])(
    'a legacy install with only unreadable entries is protected: %j',
    (flags) => {
      expect(safety.safetyCheckThread(thread, settingsWith(flags))).toEqual({
        protected: true,
        reason: 'unreadable',
      })
    }
  )

  test('an undefined protectsThreads counts as protection', () => {
    const settings = settingsWith({ protectedLabels: ['family'] })
    delete settings.protectsThreads
    const friend = createMailThread({
      from: ['a@example.org'],
      labels: ['Family'],
    })
    ;['archive', 'trash'].forEach((action) =>
      expect(
        safety.safetyMayAct({ action, settings, thread: friend }).allowed
      ).toBe(false)
    )
    expect(
      safety.safetyMayAct({ action: 'archive', settings, thread: friend })
        .whenLive.reason
    ).toBe('protected-label')
  })
})

describe('threads that cannot be read', () => {
  const readable = createMailThread({ from: ['a@example.org'] })
  const unreadable = [
    ['no thread', undefined],
    ['messages throw', { ...readable, getMessages: failing }],
    ['no messages', { ...readable, getMessages: () => [] }],
    ['messages missing', { ...readable, getMessages: () => null }],
    [
      'a sender throws',
      { ...readable, getMessages: () => [{ getFrom: failing }] },
    ],
    ['a sender is empty', createMailThread({ from: ['a@example.org', ''] })],
    ['labels throw', { ...readable, getLabels: failing }],
    ['labels missing', { ...readable, getLabels: () => null }],
    [
      'a label has no name',
      { ...readable, getLabels: () => [{ getName: () => '' }] },
    ],
  ]

  test.each(unreadable)('%s: protected on a safe install', (_name, thread) => {
    expect(
      safety.safetyCheckThread(thread, settingsWith({ mode: 'safe' }))
    ).toEqual({ protected: true, reason: 'unreadable' })
  })

  test.each(unreadable)(
    '%s: protected on legacy with a list',
    (_name, thread) => {
      const lists = [
        { protectedSenders: ['example.com'] },
        { protectedLabels: ['family'] },
      ]
      lists.forEach((list) =>
        expect(
          safety.safetyCheckThread(thread, settingsWith(list)).protected
        ).toBe(true)
      )
    }
  )

  test.each(unreadable)(
    '%s: as today on legacy without lists',
    (_name, thread) => {
      expect(safety.safetyCheckThread(thread, settingsWith()).protected).toBe(
        false
      )
    }
  )
})

describe('safetyMayAct', () => {
  const thread = createMailThread({ from: ['a@example.org'], labels: ['Work'] })
  const friend = createMailThread({ from: ['friend@example.com'] })
  const protectFriend = { protectedSenders: ['friend@example.com'] }
  const ask = (action, overrides, extra) =>
    safety.safetyMayAct({
      action,
      settings: settingsWith(overrides),
      thread,
      ...extra,
    })
  const no = (reason) => ({
    allowed: false,
    reason,
    whenLive: { allowed: false, reason },
  })
  const yes = {
    allowed: true,
    reason: null,
    whenLive: { allowed: true, reason: null },
  }

  test.each(['archive', 'trash', 'hold', 'addLabel'])(
    '%s is allowed on an unprotected thread',
    (action) => expect(ask(action)).toEqual(yes)
  )

  test.each(['archive', 'trash', 'hold'])(
    '%s is refused on a protected thread',
    (action) =>
      expect(ask(action, protectFriend, { thread: friend })).toEqual(
        no('protected-sender')
      )
  )

  test('other labels may still be added to a protected thread', () => {
    expect(ask('addLabel', protectFriend, { thread: friend })).toEqual(yes)
  })

  test('trash off blocks trash only', () => {
    const off = { trashEnabled: false }
    expect(ask('trash', off)).toEqual(no('trash-off'))
    expect(ask('archive', off)).toEqual(yes)
    expect(ask('hold', off)).toEqual(yes)
  })

  test('protection is reported before trash off, so no hold label is added', () => {
    const settings = { ...protectFriend, trashEnabled: false }
    expect(ask('trash', settings, { thread: friend })).toEqual(
      no('protected-sender')
    )
  })

  test('removing a protected label is refused, other labels are not', () => {
    const settings = { protectedLabels: ['work'] }
    expect(ask('removeLabel', settings, { labelName: 'Work' })).toEqual(
      no('protected-label')
    )
    expect(ask('removeLabel', settings, { labelName: 'Other' })).toEqual(yes)
  })

  test.each(['archive', 'trash', 'hold', 'addLabel', 'removeLabel'])(
    'a dry run refuses %s but tells the preview what would happen',
    (action) =>
      expect(ask(action, { dryRun: true }, { labelName: 'Other' })).toEqual({
        allowed: false,
        reason: 'dry-run',
        whenLive: { allowed: true, reason: null },
      })
  )

  test.each(['sendersUnreadable', 'labelsUnreadable'])(
    '%s stops archive and trash for every thread',
    (flag) => {
      expect(ask('archive', { [flag]: true })).toEqual(no('unreadable-list'))
      expect(ask('trash', { [flag]: true })).toEqual(no('unreadable-list'))
      expect(ask('addLabel', { [flag]: true })).toEqual(yes)
    }
  )

  test('a tool without thread protection needs no thread', () => {
    const settings = { protectsThreads: false, mode: 'safe' }
    expect(ask('trash', settings, { thread: undefined })).toEqual(yes)
  })

  test('an unknown action or missing settings is refused', () => {
    expect(ask('delete').allowed).toBe(false)
    expect(safety.safetyMayAct({ action: 'trash', thread }).allowed).toBe(false)
  })

  test('a setting that is missing counts as cautious', () => {
    expect(ask('trash', { dryRun: undefined }).allowed).toBe(false)
    expect(ask('trash', { trashEnabled: undefined }).allowed).toBe(false)
  })
})

describe('generated threads and rules', () => {
  /** Small seeded generator (mulberry32), so a failure can be repeated. */
  const createRandom = (seed) => () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }

  const HOSTS = [
    'example.com',
    'mail.example.com',
    'notexample.com',
    'example.org',
    'a.b.example.org',
  ]
  const USERS = ['friend', 'bestfriend', 'news']
  const WRAPPERS = [
    (a) => a,
    (a) => `Name <${a}>`,
    (a) => `<${a}>`,
    (a) => `<'${a}'>`,
    (a) => `<mailto:${a}>`,
    (a) => `"Name, Jr." <${a}>`,
    (a) => `"${a.split('@')[0]}"@${a.split('@')[1]}`,
    (a) => `<"${a.split('@')[0]}"@${a.split('@')[1]}>`,
    (a, others) => `${a} (via <${others[0] || 'x@example.invalid'}>)`,
  ]
  const LABELS = ['Family', 'Family/Kids', 'Family Tree', 'Work', 'Work/Family']

  // The expected answer is worked out from structured data, not by parsing.
  const senderMatches = (sender, rule) =>
    rule.user
      ? rule.user === sender.user && rule.host === sender.host
      : `.${sender.host}`.endsWith(`.${rule.host}`)
  const labelMatches = (label, rule) =>
    `${label}/`.toLowerCase().startsWith(`${rule}/`.toLowerCase())

  test('archive and trash are never allowed on a protected thread', () => {
    const random = createRandom(798)
    const pick = (list) => list[Math.floor(random() * list.length)]
    const wrap = (address, position, all) =>
      pick(WRAPPERS)(
        address,
        all
          .filter((_, other) => other !== position)
          .map((a) => `${a.user}@${a.host}`)
      )
    const some = (max, make) =>
      Array.from({ length: Math.floor(random() * (max + 1)) }, make)
    const flip = (text) => (random() < 0.5 ? text.toUpperCase() : text)
    const seen = { protected: 0, allowed: 0 }

    for (let i = 0; i < 5000; i++) {
      // Each message has one to three addresses.
      const messages = Array.from(
        { length: 1 + Math.floor(random() * 3) },
        () =>
          Array.from({ length: 1 + Math.floor(random() * 3) }, () => ({
            user: pick(USERS),
            host: pick(HOSTS),
          }))
      )
      const senders = messages.flat()
      const labels = some(3, () => pick(LABELS))
      const senderRules = some(2, () => ({
        user: random() < 0.5 ? pick(USERS) : '',
        host: pick(HOSTS),
        at: random() < 0.5 ? '@' : '',
      }))
      const labelRules = some(2, () => pick(LABELS))
      const broken = random() < 0.1
      const mode = pick(['safe', 'legacy'])

      const thread = createMailThread({
        from: messages.map((addresses) =>
          flip(
            addresses
              .map(({ user, host }, position) =>
                wrap(`${user}@${host}`, position, addresses)
              )
              .join(pick([', ', '; ']))
          )
        ),
        labels: labels.map(flip),
      })
      if (broken) thread[pick(['getMessages', 'getLabels'])] = failing

      const settings = safety.safetyReadSettings(
        {
          settings: [
            'DRY_RUN',
            'TRASH_ENABLED',
            'PROTECTED_SENDERS',
            'PROTECTED_LABELS',
          ],
        },
        mode,
        {
          DRY_RUN: pick(['true', 'false', '', 'maybe']),
          TRASH_ENABLED: pick(['true', 'false', '', 'maybe']),
          PROTECTED_SENDERS: senderRules
            .map(({ user, host, at }) =>
              flip(user ? `${user}@${host}` : at + host)
            )
            .join(', '),
          PROTECTED_LABELS: JSON.stringify(labelRules.map(flip)),
        },
        null,
        { log: () => {} }
      )

      const matched =
        senders.some((s) => senderRules.some((r) => senderMatches(s, r))) ||
        labels.some((l) => labelRules.some((r) => labelMatches(l, r)))
      const hasLists = senderRules.length + labelRules.length > 0
      const isProtected = matched || (broken && (mode === 'safe' || hasLists))

      const results = ['archive', 'trash'].map((action) =>
        safety.safetyMayAct({ action, settings, thread })
      )
      const context = JSON.stringify({
        i,
        senders,
        labels,
        senderRules,
        labelRules,
        mode,
        broken,
      })
      if (isProtected) {
        seen.protected++
        results.forEach((result) =>
          expect({
            context,
            live: result.whenLive.allowed,
            now: result.allowed,
          }).toEqual({
            context,
            live: false,
            now: false,
          })
        )
      } else {
        // The check must also not protect everything, or this proves nothing.
        expect({ context, live: results[0].whenLive.allowed }).toEqual({
          context,
          live: true,
        })
        if (results[1].allowed) seen.allowed++
      }
      results.forEach((result) => {
        if (settings.dryRun) expect(result.allowed).toBe(false)
      })
      if (!settings.trashEnabled) expect(results[1].allowed).toBe(false)
    }

    expect(seen.protected).toBeGreaterThan(500)
    expect(seen.allowed).toBeGreaterThan(100)
  })
})

describe('system labels are not label changes', () => {
  const settings = settingsWith()
  const thread = createMailThread({ from: ['a@example.org'] })
  test.each([
    ['removeLabel', 'INBOX'],
    ['addLabel', 'TRASH'],
    ['addLabel', 'Spam'],
  ])('%s %s is refused', (action, labelName) => {
    const result = safety.safetyMayAct({ action, settings, thread, labelName })
    expect(result.allowed).toBe(false)
    expect(result.whenLive.reason).toBe('unknown-action')
  })

  test('an ordinary label is still allowed', () => {
    expect(
      safety.safetyMayAct({
        action: 'addLabel',
        settings,
        thread,
        labelName: 'Receipts',
      }).allowed
    ).toBe(true)
  })
})
