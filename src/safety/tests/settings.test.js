const safety = require('../index')
const { createInstall } = require('./helpers/install')

/** Settings of an install whose mode is already known. */
function read(toolName, mode, properties = {}, startingSettings) {
  const install = createInstall(toolName, {
    properties: { SAFETY_DEFAULTS: mode, ...properties },
    startingSettings,
  })
  const { settings } = safety.safetyStartRun(install)
  return { settings, log: install.logText() }
}

describe('defaults', () => {
  test('safe classifier', () => {
    expect(read('classifier', 'safe').settings).toEqual({
      mode: 'safe',
      dryRun: true,
      trashEnabled: false,
      protectsThreads: true,
      protectedSenders: [],
      protectedLabels: [],
      sendersUnreadable: false,
      labelsUnreadable: false,
      retentionPurgeEnabled: false,
      saveAttachments: true,
      scopePreset: 'new-mail',
      scopeTestLabel: null,
      driveRootFolderId: null,
    })
  })

  test('legacy classifier', () => {
    expect(read('classifier', 'legacy').settings).toEqual({
      mode: 'legacy',
      dryRun: false,
      trashEnabled: true,
      protectsThreads: true,
      protectedSenders: [],
      protectedLabels: [],
      sendersUnreadable: false,
      labelsUnreadable: false,
      retentionPurgeEnabled: true,
      saveAttachments: true,
      scopePreset: null,
      scopeTestLabel: null,
      driveRootFolderId: null,
    })
  })

  test('a tool ignores settings the ADR does not give it', () => {
    const { settings, log } = read('ingester', 'safe', {
      PROTECTED_SENDERS: '???',
      PROTECTED_LABELS: 'Keep',
      RETENTION_PURGE_ENABLED: 'true',
      SAVE_ATTACHMENTS: 'true',
      SCOPE_PRESET: 'custom',
      SCOPE_TEST_LABEL: 'Test',
      DRIVE_ROOT_FOLDER_ID: 'folder-1',
    })
    expect(settings).toMatchObject({
      protectsThreads: false,
      protectedSenders: [],
      protectedLabels: [],
      sendersUnreadable: false,
      retentionPurgeEnabled: null,
      saveAttachments: null,
      scopePreset: null,
      scopeTestLabel: null,
      driveRootFolderId: 'folder-1',
    })
    expect(log).not.toMatch(/invalid-setting/)
  })
})

describe('reading values', () => {
  test('the Script Property wins, then the starting settings file', () => {
    const file = { DRY_RUN: 'false', TRASH_ENABLED: 'true' }
    const { settings } = read('retention', 'safe', { DRY_RUN: 'true' }, file)
    expect(settings).toMatchObject({ dryRun: true, trashEnabled: true })
  })

  test('a blank Script Property counts as unset', () => {
    const file = { DRY_RUN: 'false' }
    const { settings } = read('retention', 'safe', { DRY_RUN: '  ' }, file)
    expect(settings.dryRun).toBe(false)
  })

  test('names inherited by the settings object are not settings', () => {
    const file = Object.create({ DRY_RUN: 'false' })
    expect(read('retention', 'safe', {}, file).settings.dryRun).toBe(true)
  })

  test('an empty value in the starting settings file counts as unset', () => {
    const file = { DRY_RUN: null }
    expect(read('retention', 'safe', {}, file).settings.dryRun).toBe(true)
  })

  test.each([
    [' TRUE ', true],
    ['False', false],
  ])('%j ignores case and spaces', (value, expected) => {
    const { settings } = read('retention', 'legacy', { DRY_RUN: value })
    expect(settings.dryRun).toBe(expected)
  })

  test.each([
    ['DRY_RUN', 'dryRun', true],
    ['TRASH_ENABLED', 'trashEnabled', false],
    ['RETENTION_PURGE_ENABLED', 'retentionPurgeEnabled', false],
    ['SAVE_ATTACHMENTS', 'saveAttachments', false],
  ])('an invalid %s uses the cautious value on legacy', (key, field, value) => {
    const { settings, log } = read('classifier', 'legacy', { [key]: 'yes' })
    expect(settings[field]).toBe(value)
    expect(log).toContain('[invalid-setting] ' + key)
  })

  test.each(['new-mail', 'test-label', 'custom'])(
    'SCOPE_PRESET %s is accepted',
    (preset) => {
      const { settings } = read('classifier', 'legacy', {
        SCOPE_PRESET: preset,
        SCOPE_TEST_LABEL: ' My Test ',
      })
      expect(settings.scopePreset).toBe(preset)
      expect(settings.scopeTestLabel).toBe('My Test')
    }
  )

  test('an unknown SCOPE_PRESET processes nothing', () => {
    const { settings, log } = read('classifier', 'legacy', {
      SCOPE_PRESET: 'everything',
    })
    expect(settings.scopePreset).toBe('nothing')
    expect(log).toContain('[invalid-setting] SCOPE_PRESET')
  })
})

describe('lists', () => {
  const readList = (key, value) => read('retention', 'legacy', { [key]: value })

  test('senders are trimmed, lower-cased and split on commas', () => {
    const { settings } = readList(
      'PROTECTED_SENDERS',
      ' Friend@Example.com, @school.example.com ,example.com,'
    )
    expect(settings.protectedSenders).toEqual([
      'friend@example.com',
      '@school.example.com',
      'example.com',
    ])
    expect(settings.sendersUnreadable).toBe(false)
  })

  test('a JSON array allows a label name with a comma', () => {
    const { settings } = readList(
      'PROTECTED_LABELS',
      '["Bills, 2030", "Family", " "]'
    )
    expect(settings.protectedLabels).toEqual(['bills, 2030', 'family'])
    expect(settings.labelsUnreadable).toBe(false)
  })

  test.each([
    '*.example.com',
    'Friend <friend@example.com>',
    'friend@',
    '@',
    'a@b@example.com',
    'example',
    'exa mple.com',
    '.example.com',
    'example.com.',
    'example.com;friend@example.org',
    'mailto:friend@example.com',
    'from:friend@example.com',
    'fri\u200bend@example.com',
    'foo;bar@example.com',
    '=?utf-8?q?a?=@example.com',
    'friend@example.com.',
    'example.c0m',
    'jos\u00e9@acme.es',
    '["friend@example.com", 5]',
    '["friend@example.com"',
    '*@bank.com',
    '%@bank.com',
    'a*@bank.com',
    '-alerts@bank.com',
    '#alerts@bank.com',
    '-bank.com',
    ',',
    '[""]',
  ])('sender list %j is reported, not ignored', (value) => {
    const { settings, log } = readList('PROTECTED_SENDERS', value)
    expect(settings.sendersUnreadable).toBe(true)
    expect(log).toContain('[invalid-setting] PROTECTED_SENDERS')
  })

  test.each([
    ['friend@example.com', 'friend@example.com'],
    ["o'neil@acme.com", "o'neil@acme.com"],
    ['ann.doe+x@acme.co.uk', 'ann.doe+x@acme.co.uk'],
    ['a_b-c@acme.com', 'a_b-c@acme.com'],
    ["'alerts@example.com", "'alerts@example.com"],
    ['@school.example.com', 'kid@school.example.com'],
    ['example.com', 'kid@example.com'],
    ['example.xn--p1ai', 'kid@example.xn--p1ai'],
  ])('entry %j is accepted and protects %j', (entry, from) => {
    const { settings } = readList('PROTECTED_SENDERS', entry)
    expect(settings.sendersUnreadable).toBe(false)
    expect(settings.protectedSenders).toEqual([entry])
    const { addresses, unreadable } = safety.safetySenderAddresses(from)
    expect(unreadable).toBe(false)
    expect(
      safety.safetyMatchesSender(addresses[0], settings.protectedSenders)
    ).toBe(true)
  })

  test('one bad entry keeps the good ones and is named in the log', () => {
    const { settings, log } = readList(
      'PROTECTED_SENDERS',
      'example.com, *.example.org'
    )
    expect(settings.protectedSenders).toEqual(['example.com'])
    expect(settings.sendersUnreadable).toBe(true)
    expect(log).toContain('*.example.org')
  })

  test('a list of only separators is reported even with a starting list', () => {
    const install = createInstall('retention', {
      properties: { SAFETY_DEFAULTS: 'legacy', PROTECTED_SENDERS: ',' },
      startingSettings: { PROTECTED_SENDERS: 'bank.com' },
    })
    const { settings } = safety.safetyStartRun(install)
    expect(settings.sendersUnreadable).toBe(true)
  })

  test('an empty JSON list is valid', () => {
    const { settings } = readList('PROTECTED_SENDERS', '[]')
    expect(settings.sendersUnreadable).toBe(false)
  })

  test('a label list with an entry that is not text is unreadable', () => {
    const { settings } = readList('PROTECTED_LABELS', '["Family", null]')
    expect(settings.protectedLabels).toEqual(['family'])
    expect(settings.labelsUnreadable).toBe(true)
  })
})

describe('safetyDryRunMayStart', () => {
  const MINUTE = 60 * 1000
  // A run claims 6 minutes at its start, so less than that must not start.
  test.each([
    [0, true],
    [14 * MINUTE, true],
    [14 * MINUTE + 1, false],
    [20 * MINUTE, false],
    [Number.NaN, false],
    [-1, false],
    [null, false],
    ['', false],
    [undefined, false],
  ])('%d ms used today: %s', (used, expected) => {
    expect(safety.safetyDryRunMayStart(used)).toBe(expected)
  })
})

describe('unknown mode and damaged scope start', () => {
  const tool = {
    settings: [
      'DRY_RUN',
      'TRASH_ENABLED',
      'RETENTION_PURGE_ENABLED',
      'SCOPE_PRESET',
    ],
  }
  const logger = { log: jest.fn() }
  test.each([null, undefined, 'Safe'])(
    'mode %j gets the safe defaults',
    (mode) => {
      const settings = safety.safetyReadSettings(tool, mode, {}, {}, logger)
      expect(settings.dryRun).toBe(true)
      expect(settings.trashEnabled).toBe(false)
      expect(settings.retentionPurgeEnabled).toBe(false)
    }
  )

  test.each(['0', '1', '-5', 'abc'])(
    'SAFETY_SCOPE_START %j processes nothing',
    (value) => {
      const { settings, log } = read('classifier', 'safe', {
        SAFETY_SCOPE_START: value,
      })
      expect(settings.scopePreset).toBe('nothing')
      expect(log).toContain('SAFETY_SCOPE_START')
    }
  )

  test('a 10-digit or missing start is new-mail', () => {
    expect(
      read('classifier', 'safe', { SAFETY_SCOPE_START: '1700000000' }).settings
        .scopePreset
    ).toBe('new-mail')
    expect(read('classifier', 'safe').settings.scopePreset).toBe('new-mail')
  })

  test('a single space is replaced by safetyStartRun', () => {
    const install = createInstall('classifier', {
      properties: { SAFETY_DEFAULTS: 'safe', SAFETY_SCOPE_START: ' ' },
    })
    const { settings } = safety.safetyStartRun(install)
    expect(settings.scopePreset).toBe('new-mail')
    expect(
      install.services.PropertiesService.getScriptProperties().getProperty(
        'SAFETY_SCOPE_START'
      )
    ).toMatch(/^\d{10}$/)
  })

  test('a damaged start on a legacy install without a preset changes nothing', () => {
    const { settings } = read('retention', 'legacy', {
      SAFETY_SCOPE_START: 'abc',
    })
    expect(settings.scopePreset).toBeNull()
  })
})
