const safety = require('../index')
const { TOOLS, createInstall } = require('./helpers/install')

const MIRROR = 'SAFETY_DEFAULTS_MIRROR'
const modeOf = (install) => install.script.getProperty('SAFETY_DEFAULTS')
const mirrorOf = (install) => install.user.getProperty(MIRROR)

/** Simulates "clear all Script Properties". */
const clearProperties = (install) =>
  Object.keys(install.script.getProperties()).forEach((key) =>
    install.script.deleteProperty(key)
  )

const expectStoppedWithoutWrites = (install, result, reason) => {
  expect(result).toMatchObject({ ok: false, reason, settings: null })
  expect(install.script.writes).toEqual([])
  expect(install.user.writes).toEqual([])
}

const SAFE_DEFAULTS = { dryRun: true, trashEnabled: false }
const LEGACY_DEFAULTS = { dryRun: false, trashEnabled: true }

describe('ADR 0002 worked cases', () => {
  const everyTrigger = Object.values(TOOLS).flatMap((tool) =>
    Object.keys(tool.triggers).map((handler) => [tool.name, handler])
  )

  test.each(everyTrigger)(
    'A: existing %s install with a %s trigger is legacy',
    (toolName, handler) => {
      const install = createInstall(toolName, {
        triggers: [handler],
        config: toolName === 'retention' ? {} : undefined,
      })

      const result = safety.safetyStartRun(install)

      expect(result).toMatchObject({ ok: true, mode: 'legacy' })
      expect(result.settings).toMatchObject(LEGACY_DEFAULTS)
      expect(modeOf(install)).toBe('legacy')
      expect(mirrorOf(install)).toBe('legacy')
    }
  )

  test('B: retention run by hand with an old config stops and asks', () => {
    const install = createInstall('retention', { config: { rules: [] } })
    const result = safety.safetyStartRun(install)
    expectStoppedWithoutWrites(install, result, 'mode-unclear')
    expect(install.logText()).toMatch(/SAFETY_DEFAULTS.*safe.*legacy/)
  })

  test('B: the same install continues once the owner answers', () => {
    const install = createInstall('retention', {
      config: {},
      properties: { SAFETY_DEFAULTS: 'legacy' },
    })
    expect(safety.safetyStartRun(install)).toMatchObject({
      ok: true,
      mode: 'legacy',
    })
  })

  test.each(Object.keys(TOOLS))(
    'C: new %s install stays safe after creating its own triggers',
    (toolName) => {
      const install = createInstall(toolName)
      expect(safety.safetyStartRun(install).mode).toBe('safe')

      Object.keys(TOOLS[toolName].triggers).forEach((handler) =>
        install.scriptApp.newTrigger(handler).timeBased().create()
      )

      const later = safety.safetyStartRun(install)
      expect(later.mode).toBe('safe')
      expect(later.settings).toMatchObject(SAFE_DEFAULTS)
    }
  )

  test('D: opting in switches unset settings to safe and keeps set ones', () => {
    const install = createInstall('classifier', {
      triggers: ['processEmailsWithAiClassifier'],
      properties: {
        UNPROCESSED_QUERY: 'in:inbox',
        TRASH_ENABLED: 'true',
      },
    })
    expect(safety.safetyStartRun(install).mode).toBe('legacy')

    expect(safety.safetyOptIn(install)).toMatchObject({ ok: true })

    const { mode, settings } = safety.safetyStartRun(install)
    expect(mode).toBe('safe')
    expect(settings).toMatchObject({
      dryRun: true,
      trashEnabled: true,
      retentionPurgeEnabled: false,
      scopePreset: 'custom',
    })
  })

  test('D: setting the property back to legacy restores the old behaviour', () => {
    const install = createInstall('ingester', {
      triggers: ['processDriveFilesWithAiIngester'],
    })
    safety.safetyOptIn(install)
    install.script.setProperty('SAFETY_DEFAULTS', 'legacy')

    const result = safety.safetyStartRun(install)

    expect(result.settings).toMatchObject(LEGACY_DEFAULTS)
    expect(mirrorOf(install)).toBe('legacy')
  })

  test('E: setting only protection leaves the rest legacy', () => {
    const install = createInstall('classifier', {
      triggers: ['processEmailsWithAiClassifier'],
      properties: { PROTECTED_SENDERS: 'friend@example.com' },
    })
    const { mode, settings } = safety.safetyStartRun(install)
    expect(mode).toBe('legacy')
    expect(settings).toMatchObject({
      ...LEGACY_DEFAULTS,
      protectedSenders: ['friend@example.com'],
    })
  })

  test('F: the starting settings file wins over traces', () => {
    const install = createInstall('classifier', {
      triggers: ['processEmailsWithAiClassifier'],
      startingSettings: { SAFETY_DEFAULTS: 'safe' },
    })
    expect(safety.safetyStartRun(install).mode).toBe('safe')
    expect(modeOf(install)).toBe('safe')
  })

  test.each([
    ['pauseAll', 'safetyPauseAll'],
    ['uninstall', 'safetyUninstall'],
  ])('G: %s first saves legacy, then removes the triggers', (_name, fn) => {
    const install = createInstall('ingester', {
      triggers: ['processDriveFilesWithAiIngester'],
    })
    expect(safety[fn](install).ok).toBe(true)
    expect(install.scriptApp.__handlers()).toEqual([])
    expect(modeOf(install)).toBe('legacy')
    expect(safety.safetyStartRun(install).mode).toBe('legacy')
  })

  test.each(['classifier', 'ingester'])(
    'H: %s run only by hand has no trace, so it is safe',
    (toolName) => {
      const install = createInstall(toolName, {
        properties: { GEMINI_API_KEY: 'placeholder' },
      })
      expect(safety.safetyStartRun(install).mode).toBe('safe')
    }
  )

  test('I: safe install that blanks SAFETY_DEFAULTS stays safe', () => {
    const install = createInstall('classifier')
    safety.safetyStartRun(install)
    install.scriptApp
      .newTrigger('processEmailsWithAiClassifier')
      .timeBased()
      .create()
    install.script.setProperty('SAFETY_DEFAULTS', '  ')

    expect(safety.safetyStartRun(install).mode).toBe('safe')
    expect(modeOf(install)).toBe('safe')
  })

  test.each(['SAFETY_SHEET_ID', 'SAFETY_SCOPE_START', 'SAFETY_DAILY_COUNTERS'])(
    'I: without a mirror, %s proves the install was safe',
    (key) => {
      const install = createInstall('classifier', {
        triggers: ['processEmailsWithAiClassifier'],
        properties: { [key]: '1' },
      })
      expect(safety.safetyStartRun(install).mode).toBe('safe')
    }
  )

  test('I: a safe-only property counts when it exists with an empty value', () => {
    const install = createInstall('classifier', {
      triggers: ['processEmailsWithAiClassifier'],
      properties: { SAFETY_SHEET_ID: '' },
    })
    expect(safety.safetyStartRun(install).mode).toBe('safe')
  })

  test('J: a reporting function detects before it writes its own trace', () => {
    const install = createInstall('classifier')
    safety.safetyStartRun(install)
    install.script.setProperty('AUDIT_CLASSIFICATIONS_OFFSET', '20')
    expect(safety.safetyStartRun(install).mode).toBe('safe')
  })

  test('K: an opted-in install that clears its properties stays safe', () => {
    const install = createInstall('retention', {
      config: {},
      triggers: ['runGmailRetentionAutomation'],
    })
    safety.safetyOptIn(install)
    clearProperties(install)
    expect(safety.safetyStartRun(install).mode).toBe('safe')
  })

  test('K: a legacy install that clears its properties stays legacy', () => {
    const install = createInstall('classifier', {
      triggers: ['processEmailsWithAiClassifier'],
    })
    safety.safetyStartRun(install)
    safety.safetyPauseAll(install)
    clearProperties(install)
    expect(safety.safetyStartRun(install).mode).toBe('legacy')
  })

  test.each([
    'SAFETY_PAUSED',
    'SAFETY_PAUSE_REQUESTED_AT',
    'SAFETY_TRIGGER_SCHEDULES',
    'SAFETY_UNDO_RUN_ID',
  ])('K: %s is not proof of a safe install', (key) => {
    const install = createInstall('ingester', {
      triggers: ['processDriveFilesWithAiIngester'],
      properties: { [key]: '[]' },
    })
    expect(safety.safetyStartRun(install).mode).toBe('legacy')
  })

  test('L: new retention config with a hand-added trigger stops and asks', () => {
    const install = createInstall('retention', {
      config: { safetyContract: 1 },
      triggers: ['runGmailRetentionAutomation'],
    })
    const result = safety.safetyStartRun(install)
    expectStoppedWithoutWrites(install, result, 'mode-unclear')
    expect(install.logText()).toMatch(/SAFETY_DEFAULTS.*safe.*legacy/)
  })

  test.each(['safe', 'legacy'])(
    'L: the install continues as %s once the owner answers',
    (answer) => {
      const install = createInstall('retention', {
        triggers: ['runGmailRetentionAutomation'],
      })
      safety.safetyStartRun(install)
      install.script.setProperty('SAFETY_DEFAULTS', answer)
      expect(safety.safetyStartRun(install).mode).toBe(answer)
    }
  )

  test('M: a mistyped mode stops the run, then clearing it restores legacy', () => {
    const install = createInstall('classifier', {
      triggers: ['processEmailsWithAiClassifier'],
      properties: { SAFETY_DEFAULTS: 'legcay' },
      userProperties: { [MIRROR]: 'legacy' },
    })
    const stopped = safety.safetyStartRun(install)
    expectStoppedWithoutWrites(install, stopped, 'invalid-mode')
    expect(install.logText()).toMatch(/\[invalid-setting\] SAFETY_DEFAULTS/)

    install.script.setProperty('SAFETY_DEFAULTS', '')
    expect(safety.safetyStartRun(install).mode).toBe('legacy')
  })
})

describe('hand-added triggers', () => {
  // The ADR accepts this gap: no code can tell such a trigger from an old one.
  test.each([
    ['classifier', 'processEmailsWithAiClassifier', undefined],
    ['ingester', 'processDriveFilesWithAiIngester', undefined],
    ['retention', 'runGmailRetentionAutomation', {}],
  ])('new %s install starts legacy', (toolName, handler, config) => {
    const install = createInstall(toolName, { triggers: [handler], config })
    expect(safety.safetyStartRun(install).mode).toBe('legacy')
  })

  test("a trigger for the owner's own function is not a trace", () => {
    const install = createInstall('classifier', {
      triggers: ['myOwnFunction'],
    })
    expect(safety.safetyStartRun(install).mode).toBe('safe')
  })

  test('a setup-page install is not affected', () => {
    const install = createInstall('retention', {
      triggers: ['runGmailRetentionAutomation'],
      startingSettings: { SAFETY_DEFAULTS: 'safe' },
    })
    expect(safety.safetyStartRun(install).mode).toBe('safe')
  })
})

describe('traces and order of evidence', () => {
  const traceNames = [
    ...TOOLS.classifier.traceProperties.map((key) => ['classifier', key]),
    ['ingester', 'DRIVE_INGESTER_CONTINUATION_TOKEN'],
    ['ingester', 'DRIVE_INGESTER_PENDING_TAGGING'],
    ['ingester', 'DRIVE_INGESTER_PENDING_CURSOR'],
  ]

  test.each(traceNames)('%s: %s alone means legacy', (toolName, key) => {
    const install = createInstall(toolName, { properties: { [key]: '0' } })
    expect(safety.safetyStartRun(install).mode).toBe('legacy')
  })

  test.each([
    'GEMINI_API_KEY',
    'DRIVE_ROOT_FOLDER_ID',
    'NOTE_LOG_SHARDING',
    'CUSTOM_NOTE_PATHS',
  ])('%s is typed by a person, so it is not a trace', (key) => {
    const install = createInstall('ingester', { properties: { [key]: 'x' } })
    expect(safety.safetyStartRun(install).mode).toBe('safe')
  })

  test('the Script Property wins over the mirror and repairs it', () => {
    const install = createInstall('ingester', {
      properties: { SAFETY_DEFAULTS: 'legacy' },
      userProperties: { [MIRROR]: 'safe' },
    })
    expect(safety.safetyStartRun(install).mode).toBe('legacy')
    expect(mirrorOf(install)).toBe('legacy')
  })

  test('the mirror wins over the starting settings file', () => {
    const install = createInstall('ingester', {
      userProperties: { [MIRROR]: 'legacy' },
      startingSettings: { SAFETY_DEFAULTS: 'safe' },
    })
    expect(safety.safetyStartRun(install).mode).toBe('legacy')
  })

  test('an unusable mirror is skipped', () => {
    const install = createInstall('ingester', {
      userProperties: { [MIRROR]: 'legcay' },
    })
    expect(safety.safetyStartRun(install).mode).toBe('safe')
  })

  test('an invalid mode in the starting settings file stops the run', () => {
    const install = createInstall('ingester', {
      startingSettings: { SAFETY_DEFAULTS: 'on' },
    })
    const result = safety.safetyStartRun(install)
    expectStoppedWithoutWrites(install, result, 'invalid-mode')
  })

  test('with no mirror, an invalid mode is to be corrected, not cleared', () => {
    const install = createInstall('ingester', {
      properties: { SAFETY_DEFAULTS: 'legcay' },
    })
    safety.safetyStartRun(install)
    expect(install.logText()).toMatch(/do not clear it/i)
  })
})

describe('saving the mode', () => {
  test('nothing is written when nothing changed', () => {
    const install = createInstall('ingester')
    safety.safetyStartRun(install)
    const before = install.script.writes.length
    safety.safetyStartRun(install)
    expect(install.script.writes).toHaveLength(before)
    expect(install.userLock.waits).toHaveLength(1)
    expect(install.userLock.held).toBe(false)
  })

  test('an opt-in during detection is not overwritten', () => {
    const install = createInstall('ingester', {
      triggers: ['processDriveFilesWithAiIngester'],
    })
    install.userLock.onAcquire = () => {
      install.script.setProperty('SAFETY_DEFAULTS', 'safe')
      install.user.setProperty(MIRROR, 'safe')
    }

    // This run keeps the mode it read; the next one sees the newer value.
    expect(safety.safetyStartRun(install).mode).toBe('legacy')
    expect(modeOf(install)).toBe('safe')
    expect(mirrorOf(install)).toBe('safe')

    install.userLock.onAcquire = null
    expect(safety.safetyStartRun(install).mode).toBe('safe')
  })

  test('a safe run does not mark an install that became legacy meanwhile', () => {
    const install = createInstall('classifier')
    install.userLock.onAcquire = () =>
      install.script.setProperty('SAFETY_DEFAULTS', 'legacy')
    safety.safetyStartRun(install)
    expect(install.script.getProperty('SAFETY_SCOPE_START')).toBeNull()
  })

  test('the run stops when the user lock is not available', () => {
    const install = createInstall('ingester')
    install.userLock.available = false
    const result = safety.safetyStartRun(install)
    expectStoppedWithoutWrites(install, result, 'error')
    expect(install.userLock.waits).toEqual([10000])
  })

  test('the run stops and releases the lock when a save fails', () => {
    const install = createInstall('ingester')
    install.user.setProperty = () => {
      throw new Error('quota')
    }
    const result = safety.safetyStartRun(install)
    expect(result).toMatchObject({ ok: false, reason: 'error' })
    expect(install.logText()).toMatch(/quota/)
    expect(install.userLock.held).toBe(false)
  })

  test('the run stops when a check throws', () => {
    const install = createInstall('ingester')
    install.scriptApp.getProjectTriggers = () => {
      throw new Error('no access')
    }
    const result = safety.safetyStartRun(install)
    expectStoppedWithoutWrites(install, result, 'error')
  })

  test('the run stops when the retention config was not passed in', () => {
    const install = createInstall('retention')
    install.config = null
    const result = safety.safetyStartRun(install)
    expectStoppedWithoutWrites(install, result, 'error')
  })
})

describe('SAFETY_SCOPE_START', () => {
  const NOW = Date.UTC(2030, 0, 8)
  const WEEK_EARLIER = String(Date.UTC(2030, 0, 1) / 1000)
  beforeEach(() => jest.spyOn(Date, 'now').mockReturnValue(NOW))
  afterEach(() => jest.restoreAllMocks())

  const scopeOf = (install) => install.script.getProperty('SAFETY_SCOPE_START')

  test('a safe classifier saves it once, 7 days back', () => {
    const install = createInstall('classifier')
    safety.safetyStartRun(install)
    expect(scopeOf(install)).toBe(WEEK_EARLIER)
    Date.now.mockReturnValue(NOW + 1e9)
    safety.safetyStartRun(install)
    expect(scopeOf(install)).toBe(WEEK_EARLIER)
  })

  test('opting in saves it', () => {
    const install = createInstall('classifier', {
      triggers: ['processEmailsWithAiClassifier'],
    })
    safety.safetyStartRun(install)
    expect(scopeOf(install)).toBeNull()
    safety.safetyOptIn(install)
    expect(scopeOf(install)).toBe(WEEK_EARLIER)
  })

  test('a tool without a scope preset never saves it', () => {
    const install = createInstall('retention')
    safety.safetyStartRun(install)
    expect(scopeOf(install)).toBeNull()
  })
})

describe('safetyOptIn', () => {
  const optedIn = (properties, startingSettings) => {
    const install = createInstall('classifier', {
      triggers: ['processEmailsWithAiClassifier'],
      properties,
      startingSettings,
    })
    expect(safety.safetyOptIn(install)).toEqual({ ok: true, reason: null })
    return install
  }

  test('without a query the install gets new-mail', () => {
    const install = optedIn({ UNPROCESSED_QUERY: ' ' })
    expect(install.script.getProperty('SCOPE_PRESET')).toBeNull()
    const { settings } = safety.safetyStartRun(install)
    expect(settings.scopePreset).toBe('new-mail')
  })

  test('a preset the owner chose is kept', () => {
    const install = optedIn({
      UNPROCESSED_QUERY: 'in:inbox',
      SCOPE_PRESET: 'test-label',
    })
    expect(install.script.getProperty('SCOPE_PRESET')).toBe('test-label')
  })

  test('a preset in the starting settings file is kept', () => {
    const install = optedIn(
      { UNPROCESSED_QUERY: 'in:inbox' },
      { SCOPE_PRESET: 'new-mail' }
    )
    expect(install.script.getProperty('SCOPE_PRESET')).toBeNull()
  })

  test('a tool without scope presets ignores UNPROCESSED_QUERY', () => {
    const install = createInstall('ingester', {
      properties: { UNPROCESSED_QUERY: 'in:inbox' },
    })
    safety.safetyOptIn(install)
    expect(install.script.getProperty('SCOPE_PRESET')).toBeNull()
  })

  test('it reports failure when the mirror cannot be written', () => {
    const install = createInstall('ingester', {
      properties: { SAFETY_DEFAULTS: 'legacy' },
      userProperties: { [MIRROR]: 'legacy' },
    })
    install.user.setProperty = () => {
      throw new Error('quota')
    }
    expect(safety.safetyOptIn(install)).toEqual({ ok: false, reason: 'error' })
    expect(install.logText()).toMatch(/run optIn\(\) again/)
  })

  test('it writes the mode only while it holds the user lock', () => {
    const install = createInstall('classifier', {
      triggers: ['processEmailsWithAiClassifier'],
    })
    const heldAtWrite = []
    const original = install.script.setProperty
    install.script.setProperty = (key, value) => {
      if (key === 'SAFETY_DEFAULTS') heldAtWrite.push(install.userLock.held)
      return original(key, value)
    }
    expect(safety.safetyOptIn(install).ok).toBe(true)
    expect(heldAtWrite[heldAtWrite.length - 1]).toBe(true)
    expect(heldAtWrite).toEqual(heldAtWrite.map(() => true))
    expect(install.userLock.held).toBe(false)
  })

  test('it changes nothing when the user lock is not available', () => {
    const install = createInstall('classifier', {
      properties: { SAFETY_DEFAULTS: 'legacy' },
      userProperties: { [MIRROR]: 'legacy' },
    })
    install.userLock.available = false
    expect(safety.safetyOptIn(install)).toEqual({ ok: false, reason: 'error' })
    expect(install.script.getProperty('SAFETY_DEFAULTS')).toBe('legacy')
  })

  test('it changes nothing while the mode is invalid', () => {
    const install = createInstall('ingester', {
      properties: { SAFETY_DEFAULTS: 'legcay' },
    })
    expect(safety.safetyOptIn(install)).toEqual({
      ok: false,
      reason: 'invalid-mode',
    })
    expect(install.script.writes).toEqual([])
  })
})
