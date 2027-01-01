const safety = require('../index')
const { createInstall } = require('./helpers/install')

const CLASSIFIER_TRIGGERS = [
  'processEmailsWithAiClassifier',
  'purgeExpiredEmailsByRetentionPolicy',
  'auditEmailClassifications',
]
const OTHER = 'myOwnFunction'

const classifier = (options = {}) =>
  createInstall('classifier', {
    triggers: [OTHER, ...CLASSIFIER_TRIGGERS],
    ...options,
  })
const pausedNames = (install) =>
  JSON.parse(install.script.getProperty('SAFETY_PAUSED'))
const schedulesByHandler = (install) =>
  Object.fromEntries(
    install.scriptApp
      .getProjectTriggers()
      .map((trigger) => [trigger.getHandlerFunction(), trigger.schedule])
  )

describe('safetyPauseAll', () => {
  test("removes the tool's own triggers and leaves others alone", () => {
    const install = classifier()
    expect(safety.safetyIsPaused(install)).toBe(false)

    expect(safety.safetyPauseAll(install)).toEqual({ ok: true, reason: null })

    expect(install.scriptApp.__handlers()).toEqual([OTHER])
    expect(pausedNames(install)).toEqual(CLASSIFIER_TRIGGERS)
    expect(safety.safetyIsPaused(install)).toBe(true)
  })

  test('saves the flag before it removes a trigger', () => {
    const install = classifier()
    const flags = []
    const original = install.scriptApp.deleteTrigger
    install.scriptApp.deleteTrigger = (trigger) => {
      flags.push(install.script.getProperty('SAFETY_PAUSED'))
      original(trigger)
    }
    safety.safetyPauseAll(install)
    expect(flags).toHaveLength(3)
    expect(flags.every(Boolean)).toBe(true)
  })

  test('saves the request time once, before the flag and any removal', () => {
    const install = classifier({
      properties: { SAFETY_DEFAULTS: 'legacy' },
      userProperties: { SAFETY_DEFAULTS_MIRROR: 'legacy' },
    })
    const writesAtRemoval = []
    const original = install.scriptApp.deleteTrigger
    install.scriptApp.deleteTrigger = (trigger) => {
      writesAtRemoval.push([...install.script.writes])
      original(trigger)
    }
    safety.safetyPauseAll(install)
    const expected = ['SAFETY_PAUSE_REQUESTED_AT', 'SAFETY_PAUSED']
    expect(writesAtRemoval).toEqual([expected, expected, expected])
  })

  test('does not wait for the script lock', () => {
    const install = classifier()
    install.scriptLock.available = false
    expect(safety.safetyPauseAll(install).ok).toBe(true)
    expect(install.scriptLock.waits).toEqual([])
  })

  test('a second pause keeps the saved names', () => {
    const install = classifier()
    safety.safetyPauseAll(install)
    safety.safetyPauseAll(install)
    expect(pausedNames(install)).toEqual(CLASSIFIER_TRIGGERS)
  })

  test('saves a name once when a function has two triggers', () => {
    const install = createInstall('ingester', {
      triggers: [
        'processDriveFilesWithAiIngester',
        'processDriveFilesWithAiIngester',
      ],
    })
    safety.safetyPauseAll(install)
    expect(pausedNames(install)).toEqual(['processDriveFilesWithAiIngester'])
    expect(install.scriptApp.__handlers()).toEqual([])
  })

  test('pauses a tool that has no triggers', () => {
    const install = createInstall('ingester')
    safety.safetyPauseAll(install)
    expect(safety.safetyIsPaused(install)).toBe(true)
  })

  test('removes nothing when the flag cannot be saved', () => {
    const install = classifier({
      properties: { SAFETY_DEFAULTS: 'legacy' },
      userProperties: { SAFETY_DEFAULTS_MIRROR: 'legacy' },
    })
    install.script.setProperty = () => {
      throw new Error('quota')
    }
    expect(safety.safetyPauseAll(install)).toEqual({
      ok: false,
      reason: 'error',
    })
    expect(install.scriptApp.__handlers()).toHaveLength(4)
  })

  test('tries every trigger and reports one it cannot remove', () => {
    const install = classifier()
    const original = install.scriptApp.deleteTrigger
    install.scriptApp.deleteTrigger = (trigger) => {
      if (trigger.getHandlerFunction() === CLASSIFIER_TRIGGERS[0]) {
        throw new Error('busy')
      }
      original(trigger)
    }
    expect(safety.safetyPauseAll(install)).toEqual({
      ok: false,
      reason: 'triggers-left',
    })
    expect(install.scriptApp.__handlers()).toEqual([
      OTHER,
      CLASSIFIER_TRIGGERS[0],
    ])
    expect(install.logText()).toMatch(/processEmailsWithAiClassifier.*busy/)
  })
})

describe('with an invalid SAFETY_DEFAULTS', () => {
  test.each([
    ['pauseAll', 'safetyPauseAll'],
    ['uninstall', 'safetyUninstall'],
  ])('%s still works and saves no mode', (_name, fn) => {
    const install = classifier({ properties: { SAFETY_DEFAULTS: 'legcay' } })
    expect(safety[fn](install).ok).toBe(true)
    expect(install.scriptApp.__handlers()).toEqual([OTHER])
    expect(install.script.getProperty('SAFETY_DEFAULTS')).toBe('legcay')
    expect(install.user.writes).toEqual([])
    expect(install.logText()).toMatch(/\[invalid-setting\].*do not clear it/i)
  })

  test('resumeAll stops', () => {
    const install = createInstall('ingester', {
      properties: {
        SAFETY_DEFAULTS: 'legcay',
        SAFETY_PAUSED: '["processDriveFilesWithAiIngester"]',
      },
    })
    expect(safety.safetyResumeAll(install)).toEqual({
      ok: false,
      reason: 'invalid-mode',
    })
    expect(install.scriptApp.__handlers()).toEqual([])
    expect(safety.safetyIsPaused(install)).toBe(true)
  })
})

describe('while step 5 of the detection rule stops the retention tool', () => {
  // Case L: a trigger and a current config.gs. Case B: no trigger, old config.
  const caseL = (options = {}) =>
    createInstall('retention', {
      triggers: ['runGmailRetentionAutomation'],
      ...options,
    })
  const caseB = () => createInstall('retention', { config: {} })

  test('resumeAll stops and changes nothing', () => {
    const install = caseL()
    expect(safety.safetyResumeAll(install)).toEqual({
      ok: false,
      reason: 'mode-unclear',
    })
    expect(install.scriptApp.__handlers()).toEqual([
      'runGmailRetentionAutomation',
    ])
    expect(install.script.writes).toEqual([])
  })

  test('pauseAll works in case L and saves no mode', () => {
    const install = caseL()
    expect(safety.safetyPauseAll(install)).toEqual({ ok: true, reason: null })
    expect(install.scriptApp.__handlers()).toEqual([])
    expect(pausedNames(install)).toEqual(['runGmailRetentionAutomation'])
    expect(install.script.getProperty('SAFETY_DEFAULTS')).toBeNull()
    expect(install.user.writes).toEqual([])
    expect(install.logText()).toMatch(/must set .*SAFETY_DEFAULTS/i)
  })

  test('uninstall works in case L and saves no mode', () => {
    const install = caseL()
    expect(safety.safetyUninstall(install)).toEqual({ ok: true, reason: null })
    expect(install.scriptApp.__handlers()).toEqual([])
    expect(safety.safetyIsPaused(install)).toBe(true)
    expect(install.script.getProperty('SAFETY_DEFAULTS')).toBeNull()
    expect(install.user.writes).toEqual([])
    expect(install.logText()).toMatch(/must set .*SAFETY_DEFAULTS/i)
  })

  test.each(['safetyPauseAll', 'safetyUninstall'])(
    '%s works in case B and saves no mode',
    (fn) => {
      const install = caseB()
      expect(safety[fn](install).ok).toBe(true)
      expect(safety.safetyIsPaused(install)).toBe(true)
      expect(install.script.getProperty('SAFETY_DEFAULTS')).toBeNull()
      expect(install.user.writes).toEqual([])
      expect(install.logText()).toMatch(/must set .*SAFETY_DEFAULTS/i)
    }
  )

  test.each(['safetyPauseAll', 'safetyUninstall'])(
    '%s does not act when only the mode check fails',
    (fn) => {
      // New install (no mode saved yet): the check must save the mode, and the
      // busy user lock makes that save fail. Triggers and pausing work fine.
      const install = classifier()
      install.userLock.available = false
      expect(safety[fn](install)).toEqual({ ok: false, reason: 'error' })
      expect(install.scriptApp.__handlers()).toContain(
        'processEmailsWithAiClassifier'
      )
      expect(safety.safetyIsPaused(install)).toBe(false)
    }
  )

  test('a case B log names the owner step and no removed trigger', () => {
    const install = caseB()
    safety.safetyPauseAll(install)
    expect(install.logText()).toMatch(/must set .*SAFETY_DEFAULTS/i)
    expect(install.logText()).not.toMatch(/removed the trigger/)
  })

  test('a case L log does not say removed when deleteTrigger throws', () => {
    const install = caseL()
    install.scriptApp.deleteTrigger = () => {
      throw new Error('busy')
    }
    safety.safetyPauseAll(install)
    expect(install.logText()).not.toMatch(/removed the trigger/)
  })

  test('a case L log says the trigger was removed', () => {
    const install = caseL()
    safety.safetyPauseAll(install)
    expect(install.logText()).toMatch(/removed the trigger/)
  })

  test('a later run of an install left with nothing resolves to safe', () => {
    const install = caseL()
    safety.safetyUninstall(install)
    expect(safety.safetyStartRun(install).mode).toBe('safe')
  })
})

describe('safetyResumeAll', () => {
  test('restores the triggers on their normal schedules', () => {
    const install = classifier()
    safety.safetyPauseAll(install)

    expect(safety.safetyResumeAll(install)).toEqual({ ok: true, reason: null })

    expect(schedulesByHandler(install)).toEqual({
      [OTHER]: {},
      processEmailsWithAiClassifier: { everyMinutes: 5 },
      purgeExpiredEmailsByRetentionPolicy: {
        onWeekDay: 'WeekDay.SUNDAY',
        atHour: 1,
      },
      auditEmailClassifications: { everyDays: 1, atHour: 6 },
    })
    expect(safety.safetyIsPaused(install)).toBe(false)
    expect(install.scriptLock.waits).toEqual([30000])
    expect(install.scriptLock.held).toBe(false)
    expect(install.logText()).toMatch(/auditEmailClassifications.*everyDays/)
  })

  test('uses the schedule the install function saved', () => {
    const install = classifier()
    safety.safetyRecordInstall(install, {
      auditEmailClassifications: { everyHours: 4 },
    })
    safety.safetyPauseAll(install)
    safety.safetyResumeAll(install)
    expect(schedulesByHandler(install)).toMatchObject({
      auditEmailClassifications: { everyHours: 4 },
      processEmailsWithAiClassifier: { everyMinutes: 5 },
    })
  })

  test('falls back to normal schedules when the saved ones are damaged', () => {
    const install = classifier({
      properties: { SAFETY_TRIGGER_SCHEDULES: '{oops' },
    })
    safety.safetyPauseAll(install)
    expect(safety.safetyResumeAll(install).ok).toBe(true)
    expect(schedulesByHandler(install).processEmailsWithAiClassifier).toEqual({
      everyMinutes: 5,
    })
    expect(install.logText()).toMatch(/SAFETY_TRIGGER_SCHEDULES/)
  })

  test('creates nothing when the tool is not paused', () => {
    const install = classifier()
    expect(safety.safetyResumeAll(install)).toEqual({
      ok: false,
      reason: 'not-paused',
    })
    expect(install.scriptApp.__handlers()).toHaveLength(4)
  })

  test('changes nothing without the script lock', () => {
    const install = classifier()
    safety.safetyPauseAll(install)
    install.scriptLock.available = false
    expect(safety.safetyResumeAll(install)).toEqual({
      ok: false,
      reason: 'locked',
    })
    expect(install.scriptApp.__handlers()).toEqual([OTHER])
    expect(safety.safetyIsPaused(install)).toBe(true)
    expect(install.logText()).toMatch(/run resumeAll\(\) again/i)
  })

  test("never creates a trigger for a function that is not the tool's", () => {
    const install = createInstall('ingester', {
      properties: {
        SAFETY_PAUSED: '["processDriveFilesWithAiIngester","myOwnFunction"]',
      },
    })
    safety.safetyResumeAll(install)
    expect(install.scriptApp.__handlers()).toEqual([
      'processDriveFilesWithAiIngester',
    ])
  })

  test('creates one trigger when SAFETY_PAUSED names a handler twice', () => {
    const install = createInstall('ingester', {
      properties: {
        SAFETY_PAUSED:
          '["processDriveFilesWithAiIngester","processDriveFilesWithAiIngester"]',
      },
    })
    safety.safetyResumeAll(install)
    expect(install.scriptApp.__handlers()).toEqual([
      'processDriveFilesWithAiIngester',
    ])
  })

  test.each(['not json', '{"a":1}'])(
    'keeps the pause when the saved names are damaged: %s',
    (value) => {
      const install = createInstall('ingester', {
        properties: { SAFETY_PAUSED: value },
      })
      expect(safety.safetyResumeAll(install)).toEqual({
        ok: false,
        reason: 'error',
      })
      expect(safety.safetyIsPaused(install)).toBe(true)
      expect(install.scriptLock.held).toBe(false)
    }
  )

  test('a rerun after a failure does not create a trigger twice', () => {
    const install = classifier()
    safety.safetyPauseAll(install)
    const original = install.scriptApp.newTrigger
    install.scriptApp.newTrigger = (handler) => {
      if (handler === CLASSIFIER_TRIGGERS[1]) throw new Error('quota')
      return original(handler)
    }
    expect(safety.safetyResumeAll(install).ok).toBe(false)
    expect(safety.safetyIsPaused(install)).toBe(true)

    install.scriptApp.newTrigger = original
    expect(safety.safetyResumeAll(install).ok).toBe(true)
    expect(install.scriptApp.__handlers().sort()).toEqual(
      [OTHER, ...CLASSIFIER_TRIGGERS].sort()
    )
  })
})

describe('a pause that overlaps a resume', () => {
  const PAUSED_AT = 1000
  const RESUME_AT = 2000
  const LATER = 3000
  let clock

  beforeEach(() => {
    clock = jest.spyOn(Date, 'now').mockReturnValue(PAUSED_AT)
  })
  afterEach(() => clock.mockRestore())

  /** A paused install whose owner is about to run resumeAll(). */
  const pausedInstall = (options) => {
    const install = classifier(options)
    safety.safetyPauseAll(install)
    clock.mockReturnValue(RESUME_AT)
    return install
  }

  /** Runs pauseAll() once, as the owner would from a second editor tab. */
  const pauseOnce = (install) => {
    let result = null
    return {
      run: () => {
        if (result) return
        clock.mockReturnValue(LATER)
        result = { ok: null }
        Object.assign(result, safety.safetyPauseAll(install))
      },
      result: () => result,
    }
  }

  /** Calls `hook` before or after the nth trigger is created. */
  const onCreate = (install, { before, after }) => {
    const original = install.scriptApp.newTrigger
    let count = 0
    install.scriptApp.newTrigger = (handler) => {
      count++
      if (before) before(count)
      const builder = original(handler)
      const create = builder.create
      builder.create = () => {
        const trigger = create()
        if (after) after(count)
        return trigger
      }
      return builder
    }
  }

  /** Calls the hooks around the moment resumeAll() deletes the flag. */
  const onFlagDelete = (install, { before, after }) => {
    const original = install.script.deleteProperty
    install.script.deleteProperty = (key) => {
      if (key === 'SAFETY_PAUSED' && before) before()
      original(key)
      if (key === 'SAFETY_PAUSED' && after) after()
    }
  }

  const expectPaused = (install) => {
    expect(install.scriptApp.__handlers()).toEqual([OTHER])
    expect(safety.safetyIsPaused(install)).toBe(true)
    expect(pausedNames(install).sort()).toEqual([...CLASSIFIER_TRIGGERS].sort())
    expect(install.scriptLock.held).toBe(false)
  }

  const STEPS = [
    [
      'while it waits for the lock',
      (install, pause) => {
        install.scriptLock.onAcquire = pause
      },
    ],
    [
      'before the first trigger',
      (install, pause) => onCreate(install, { before: pause }),
    ],
    [
      'between two triggers',
      (install, pause) =>
        onCreate(install, { after: (count) => count === 1 && pause() }),
    ],
    [
      'after the last trigger',
      (install, pause) =>
        onCreate(install, { after: (count) => count === 3 && pause() }),
    ],
    [
      'just before the flag is deleted',
      (install, pause) => onFlagDelete(install, { before: pause }),
    ],
    [
      'just after the flag is deleted',
      (install, pause) => onFlagDelete(install, { after: pause }),
    ],
  ]

  describe.each(['safe', 'legacy'])('on a %s install', (mode) => {
    test.each(STEPS)('wins %s', (_step, arrange) => {
      const install = pausedInstall({ properties: { SAFETY_DEFAULTS: mode } })
      const pause = pauseOnce(install)
      arrange(install, pause.run)

      expect(safety.safetyResumeAll(install)).toEqual({
        ok: false,
        reason: 'paused',
      })

      expect(pause.result()).toEqual({ ok: true, reason: null })
      expectPaused(install)
      expect(install.logText()).toMatch(/pauseAll\(\) was requested after/)

      // Nothing is lost: a new resume restores every trigger.
      clock.mockReturnValue(LATER + 1)
      expect(safety.safetyResumeAll(install)).toEqual({
        ok: true,
        reason: null,
      })
      expect(install.scriptApp.__handlers().sort()).toEqual(
        [OTHER, ...CLASSIFIER_TRIGGERS].sort()
      )
    })
  })

  test('wins when the resume runs in the middle of the pause', () => {
    const install = pausedInstall()
    const original = install.script.setProperty
    install.script.setProperty = (key, value) => {
      original(key, value)
      if (key !== 'SAFETY_PAUSE_REQUESTED_AT') return
      install.script.setProperty = original
      // Requested before the pause, but it only gets to run now.
      clock.mockReturnValue(RESUME_AT)
      expect(safety.safetyResumeAll(install).reason).toBe('paused')
    }
    clock.mockReturnValue(LATER)
    expect(safety.safetyPauseAll(install).ok).toBe(true)
    expectPaused(install)
  })

  test('does not delete the flag once it has seen the pause', () => {
    const install = pausedInstall()
    const pause = pauseOnce(install)
    const deleted = jest.fn()
    onCreate(install, { before: pause.run })
    onFlagDelete(install, { before: deleted })
    safety.safetyResumeAll(install)
    expect(deleted).not.toHaveBeenCalled()
  })

  test('also saves a trigger that was added while the tool was paused', () => {
    const install = pausedInstall({ triggers: [CLASSIFIER_TRIGGERS[0]] })
    install.scriptApp.newTrigger(CLASSIFIER_TRIGGERS[2]).timeBased().create()
    onCreate(install, { before: pauseOnce(install).run })
    safety.safetyResumeAll(install)
    expect(install.scriptApp.__handlers()).toEqual([])
    expect(pausedNames(install)).toEqual([
      CLASSIFIER_TRIGGERS[0],
      CLASSIFIER_TRIGGERS[2],
    ])
  })

  test('wins over a resume that then fails', () => {
    const install = pausedInstall()
    const pause = pauseOnce(install)
    onCreate(install, {
      before: (count) => {
        if (count === 1) pause.run()
        if (count === 3) throw new Error('quota')
      },
    })
    expect(safety.safetyResumeAll(install).reason).toBe('paused')
    expectPaused(install)
    expect(install.logText()).toMatch(/quota/)
  })

  // The pause has finished and reported success, and the flag is deleted. One
  // failing service call must not leave the tool running without its names.
  test.each([
    ['reading the request time', 'getProperty', 'SAFETY_PAUSE_REQUESTED_AT'],
    ['restoring the flag', 'setProperty', 'SAFETY_PAUSED'],
  ])('stays paused when %s fails after the flag is deleted', (_n, fn, name) => {
    const install = pausedInstall()
    const pause = pauseOnce(install)
    const original = install.script[fn]
    onFlagDelete(install, {
      before: pause.run,
      after: () => {
        install.script[fn] = (key, ...rest) => {
          if (key !== name) return original(key, ...rest)
          install.script[fn] = original
          throw new Error('service unavailable')
        }
      },
    })
    expect(safety.safetyResumeAll(install)).toEqual({
      ok: false,
      reason: 'error',
    })
    expect(pause.result()).toEqual({ ok: true, reason: null })
    expectPaused(install)
  })

  test('sets the flag before it removes a trigger for the pause', () => {
    const install = pausedInstall()
    // The pause has only saved its request time so far.
    onFlagDelete(install, {
      after: () =>
        install.script.setProperty('SAFETY_PAUSE_REQUESTED_AT', String(LATER)),
    })
    const flags = []
    const original = install.scriptApp.deleteTrigger
    install.scriptApp.deleteTrigger = (trigger) => {
      flags.push(safety.safetyIsPaused(install))
      original(trigger)
    }
    expect(safety.safetyResumeAll(install).reason).toBe('paused')
    expect(flags).toEqual([true, true, true])
    expectPaused(install)
  })

  test('says so when a trigger cannot be removed', () => {
    const install = pausedInstall()
    const pause = pauseOnce(install)
    onFlagDelete(install, {
      after: () => {
        pause.run()
        install.scriptApp
          .newTrigger(CLASSIFIER_TRIGGERS[0])
          .timeBased()
          .create()
        install.scriptApp.deleteTrigger = () => {
          throw new Error('busy')
        }
      },
    })
    expect(safety.safetyResumeAll(install).reason).toBe('paused')
    expect(safety.safetyIsPaused(install)).toBe(true)
    expect(install.logText()).toMatch(/run pauseAll\(\) again/i)
  })

  test('the request time of the pause is taken before the mode check', () => {
    const install = classifier()
    const original = install.services.PropertiesService.getUserProperties
    install.services.PropertiesService.getUserProperties = () => {
      clock.mockReturnValue(LATER)
      return original()
    }
    safety.safetyPauseAll(install)
    expect(install.script.getProperty('SAFETY_PAUSE_REQUESTED_AT')).toBe(
      String(PAUSED_AT)
    )
  })

  test('an older pause does not replace a newer request time', () => {
    const install = classifier()
    install.script.setProperty('SAFETY_PAUSE_REQUESTED_AT', String(LATER))
    safety.safetyPauseAll(install)
    expect(install.script.getProperty('SAFETY_PAUSE_REQUESTED_AT')).toBe(
      String(LATER)
    )
  })

  test('installing again clears the request time', () => {
    const install = pausedInstall()
    safety.safetyRecordInstall(install, {})
    expect(install.script.getProperty('SAFETY_PAUSE_REQUESTED_AT')).toBeNull()
  })

  test('uninstall() saves no pause request', () => {
    const install = classifier()
    safety.safetyUninstall(install)
    expect(install.script.getProperty('SAFETY_PAUSE_REQUESTED_AT')).toBeNull()
  })
})

describe('on a legacy install without an overlap', () => {
  test('pause and resume work as before, plus the request time', () => {
    const install = classifier({
      properties: { SAFETY_DEFAULTS: 'legacy' },
      userProperties: { SAFETY_DEFAULTS_MIRROR: 'legacy' },
    })

    expect(safety.safetyPauseAll(install)).toEqual({ ok: true, reason: null })
    expect(install.script.getProperties()).toEqual({
      SAFETY_DEFAULTS: 'legacy',
      SAFETY_PAUSED: JSON.stringify(CLASSIFIER_TRIGGERS),
      SAFETY_PAUSE_REQUESTED_AT: expect.stringMatching(/^\d+$/),
    })
    expect(install.scriptApp.__handlers()).toEqual([OTHER])

    expect(safety.safetyResumeAll(install)).toEqual({ ok: true, reason: null })
    expect(install.script.getProperties()).toEqual({
      SAFETY_DEFAULTS: 'legacy',
      SAFETY_PAUSE_REQUESTED_AT: expect.stringMatching(/^\d+$/),
    })
    expect(schedulesByHandler(install)).toEqual({
      [OTHER]: {},
      processEmailsWithAiClassifier: { everyMinutes: 5 },
      purgeExpiredEmailsByRetentionPolicy: {
        onWeekDay: 'WeekDay.SUNDAY',
        atHour: 1,
      },
      auditEmailClassifications: { everyDays: 1, atHour: 6 },
    })
    expect(install.user.writes).toEqual([])
    expect(safety.safetyStartRun(install).mode).toBe('legacy')
  })
})

describe('safetyUninstall', () => {
  const settings = {
    SAFETY_TRIGGER_SCHEDULES: '{}',
    SAFETY_DRY_RUN_CURSOR: '{}',
    SAFETY_SHEET_ID: 'sheet-1',
    GEMINI_API_KEY: 'placeholder',
    GITHUB_PAT: 'placeholder',
    DRY_RUN: 'true',
  }

  test('removes only what the ADR lists', () => {
    const install = classifier({ properties: settings })

    expect(safety.safetyUninstall(install)).toEqual({ ok: true, reason: null })

    expect(install.scriptApp.__handlers()).toEqual([OTHER])
    const left = install.script.getProperties()
    expect(left).toMatchObject({
      SAFETY_SHEET_ID: 'sheet-1',
      GEMINI_API_KEY: 'placeholder',
      GITHUB_PAT: 'placeholder',
      DRY_RUN: 'true',
      SAFETY_DEFAULTS: 'safe',
      SAFETY_PAUSED: JSON.stringify(CLASSIFIER_TRIGGERS),
    })
    expect(Number(left.SAFETY_UNINSTALLED_AT)).toBeGreaterThan(0)
    expect(left).not.toHaveProperty('SAFETY_TRIGGER_SCHEDULES')
    expect(left).not.toHaveProperty('SAFETY_DRY_RUN_CURSOR')
    expect(install.scriptLock.waits).toEqual([30000])
    expect(install.scriptLock.held).toBe(false)
    expect(install.logText()).toMatch(/left in place/i)
  })

  test('keeps the names an earlier pause saved', () => {
    const install = classifier()
    safety.safetyPauseAll(install)
    safety.safetyUninstall(install)
    expect(pausedNames(install)).toEqual(CLASSIFIER_TRIGGERS)
  })

  test('undoes a resume that finished while it waited for the lock', () => {
    const install = createInstall('ingester', {
      triggers: ['processDriveFilesWithAiIngester'],
    })
    install.scriptLock.onAcquire = () => {
      install.scriptApp
        .newTrigger('processDriveFilesWithAiIngester')
        .timeBased()
        .create()
      install.script.deleteProperty('SAFETY_PAUSED')
    }
    expect(safety.safetyUninstall(install).ok).toBe(true)
    expect(install.scriptApp.__handlers()).toEqual([])
    expect(pausedNames(install)).toEqual(['processDriveFilesWithAiIngester'])
  })

  test('keeps the names when a resume clears an earlier pause meanwhile', () => {
    const install = createInstall('ingester', {
      properties: { SAFETY_PAUSED: '["processDriveFilesWithAiIngester"]' },
    })
    install.scriptLock.onAcquire = () => {
      install.scriptApp
        .newTrigger('processDriveFilesWithAiIngester')
        .timeBased()
        .create()
      install.script.deleteProperty('SAFETY_PAUSED')
    }
    expect(safety.safetyUninstall(install).ok).toBe(true)
    expect(pausedNames(install)).toEqual(['processDriveFilesWithAiIngester'])
  })

  test('without the lock it sweeps again and asks to be run again', () => {
    const install = createInstall('ingester', {
      triggers: ['processDriveFilesWithAiIngester'],
      properties: { SAFETY_TRIGGER_SCHEDULES: '{}' },
    })
    install.scriptLock.tryLock = () => {
      // A resumeAll() that holds the lock recreates the trigger meanwhile.
      install.scriptApp
        .newTrigger('processDriveFilesWithAiIngester')
        .timeBased()
        .create()
      install.script.deleteProperty('SAFETY_PAUSED')
      return false
    }
    expect(safety.safetyUninstall(install)).toEqual({
      ok: false,
      reason: 'locked',
    })
    expect(install.scriptApp.__handlers()).toEqual([])
    expect(safety.safetyIsPaused(install)).toBe(true)
    expect(install.script.getProperty('SAFETY_UNINSTALLED_AT')).toBeNull()
    expect(install.script.getProperty('SAFETY_TRIGGER_SCHEDULES')).toBe('{}')
    expect(install.logText()).toMatch(/run uninstall\(\) again/i)
  })

  test('is not complete while one of its triggers is left', () => {
    const install = createInstall('ingester', {
      triggers: ['processDriveFilesWithAiIngester'],
    })
    install.scriptApp.deleteTrigger = () => {
      throw new Error('busy')
    }
    expect(safety.safetyUninstall(install)).toEqual({
      ok: false,
      reason: 'triggers-left',
    })
    expect(install.script.getProperty('SAFETY_UNINSTALLED_AT')).toBeNull()
  })

  test('reports an error and releases the lock', () => {
    const install = createInstall('ingester', { properties: settings })
    install.script.deleteProperty = () => {
      throw new Error('quota')
    }
    expect(safety.safetyUninstall(install)).toEqual({
      ok: false,
      reason: 'error',
    })
    expect(install.scriptLock.held).toBe(false)
  })

  test('a resume requested before the uninstall finished does nothing', () => {
    const install = classifier()
    safety.safetyPauseAll(install)
    install.scriptLock.onAcquire = () => {
      install.scriptLock.onAcquire = null
      install.script.setProperty(
        'SAFETY_UNINSTALLED_AT',
        String(Date.now() + 5000)
      )
    }
    expect(safety.safetyResumeAll(install)).toEqual({
      ok: false,
      reason: 'uninstalled',
    })
    expect(install.scriptApp.__handlers()).toEqual([OTHER])
    expect(safety.safetyIsPaused(install)).toBe(true)
  })

  test('a resume the owner starts afterwards restores the triggers', () => {
    const install = classifier()
    const clock = jest.spyOn(Date, 'now').mockReturnValue(1000)
    safety.safetyUninstall(install)
    clock.mockReturnValue(2000)
    const result = safety.safetyResumeAll(install)
    clock.mockRestore()
    expect(result.ok).toBe(true)
    expect(install.scriptApp.__handlers()).toHaveLength(4)
  })

  test('installing again clears the pause and the uninstall time', () => {
    const install = classifier()
    safety.safetyUninstall(install)
    safety.safetyRecordInstall(install, {
      processEmailsWithAiClassifier: { everyMinutes: 5 },
    })
    const left = install.script.getProperties()
    expect(left).not.toHaveProperty('SAFETY_PAUSED')
    expect(left).not.toHaveProperty('SAFETY_UNINSTALLED_AT')
    expect(JSON.parse(left.SAFETY_TRIGGER_SCHEDULES)).toEqual({
      processEmailsWithAiClassifier: { everyMinutes: 5 },
    })
  })

  test('installing one trigger keeps the schedule of another', () => {
    const install = classifier()
    safety.safetyRecordInstall(install, {
      auditEmailClassifications: { everyHours: 4 },
    })
    safety.safetyRecordInstall(install, {
      processEmailsWithAiClassifier: { everyMinutes: 5 },
    })
    safety.safetyPauseAll(install)
    expect(safety.safetyResumeAll(install).ok).toBe(true)
    const schedules = schedulesByHandler(install)
    expect(schedules.auditEmailClassifications).toEqual({ everyHours: 4 })
    expect(schedules.processEmailsWithAiClassifier).toEqual({ everyMinutes: 5 })
  })

  test('a damaged saved list is replaced by the new schedules', () => {
    const install = classifier({
      properties: { SAFETY_TRIGGER_SCHEDULES: '[1,2]' },
    })
    safety.safetyRecordInstall(install, { a: { everyDays: 1 } })
    expect(
      JSON.parse(install.script.getProperty('SAFETY_TRIGGER_SCHEDULES'))
    ).toEqual({ a: { everyDays: 1 } })
  })

  test('stops the tool before it waits for the script lock', () => {
    const install = classifier()
    let atRequest = null
    const original = install.scriptLock.tryLock
    install.scriptLock.tryLock = (ms) => {
      atRequest = {
        paused: safety.safetyIsPaused(install),
        handlers: install.scriptApp.__handlers(),
      }
      return original(ms)
    }
    safety.safetyUninstall(install)
    expect(atRequest).toEqual({ paused: true, handlers: [OTHER] })
  })

  test('a waiting resume is judged by the time it was requested', () => {
    const install = classifier()
    safety.safetyPauseAll(install)
    const clock = jest.spyOn(Date, 'now').mockReturnValue(1000)
    // The uninstall finishes at 2000, while the resume waits for the lock.
    install.scriptLock.onAcquire = () => {
      install.scriptLock.onAcquire = null
      install.script.setProperty('SAFETY_UNINSTALLED_AT', '2000')
      clock.mockReturnValue(3000)
    }
    const result = safety.safetyResumeAll(install)
    clock.mockRestore()
    expect(result).toEqual({ ok: false, reason: 'uninstalled' })
    expect(install.scriptApp.__handlers()).toEqual([OTHER])
  })

  test('the request time is taken before the mode check', () => {
    const install = classifier()
    safety.safetyPauseAll(install)
    const clock = jest.spyOn(Date, 'now').mockReturnValue(1000)
    // The mode check is slow: the uninstall finishes during it.
    const original = install.services.PropertiesService.getUserProperties
    install.services.PropertiesService.getUserProperties = () => {
      install.script.setProperty('SAFETY_UNINSTALLED_AT', '2000')
      clock.mockReturnValue(3000)
      install.services.PropertiesService.getUserProperties = original
      return original()
    }
    const result = safety.safetyResumeAll(install)
    clock.mockRestore()
    expect(result).toEqual({ ok: false, reason: 'uninstalled' })
  })
})
