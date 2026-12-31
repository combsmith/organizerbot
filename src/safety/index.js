/**
 * Shared safety code for the tools that change existing mail and files.
 * It implements docs/adr/0002-adoption-safety-contract.md.
 *
 * This file ships four times: src/safety/index.js (unit-tested) and a copy named
 * safety.gs in each tool's folder. They must stay identical, and a test enforces
 * it. Edit src/safety/index.js, then run this from the repository root:
 *
 *   for tool in gmail-ai-classifier gmail-retention-policy drive-ai-ingester; do
 *     cp src/safety/index.js "src/$tool/safety.gs"
 *   done
 *
 * All files of an Apps Script project share one global scope, so every top-level
 * name here starts with "safety". Nothing here reads an Apps Script global.
 * Instead, most functions take an `install`:
 *
 *   services          { PropertiesService, ScriptApp, LockService, Logger }
 *   tool              what is specific to the tool:
 *     triggers              its trigger functions and their normal schedules,
 *                           e.g. { runIt: { everyDays: 1, atHour: 6 } }
 *     traceProperties       properties only the tool itself writes
 *     tracePropertyPrefixes the same, for names that start with a prefix
 *     settings              the contract settings it uses (ADR decision 1)
 *     checksConfigContract  true for the retention tool (ADR decision 2, step 5)
 *   startingSettings  SAFETY_STARTING_SETTINGS if the project has it
 *   config            getRetentionConfig(), for the retention tool only
 *
 * Functions that return `ok` do not throw. They log the problem and return
 * `ok: false` with a reason, and the caller must then change nothing.
 */

const safetyContractVersion = 1

const safetyUserLockWaitMs = 10 * 1000
const safetyScriptLockWaitMs = 30 * 1000
const safetyScopeLookbackMs = 7 * 24 * 60 * 60 * 1000
const safetyDryRunClaimMs = 6 * 60 * 1000
const safetyDryRunDailyCapMs = 20 * 60 * 1000

function safetyErrorText(error) {
  return String((error && error.message) || error)
}

function safetyHas(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key)
}

// ---------------------------------------------------------------------------
// Settings (ADR decision 1)
// ---------------------------------------------------------------------------

/** A setting as trimmed text, or null when it is absent or blank. */
function safetyText(source, key) {
  if (!source || !safetyHas(source, key)) return null
  const value = source[key]
  if (value === null || value === undefined) return null
  return String(value).trim() || null
}

/** The Script Property if set, otherwise the starting settings file. */
function safetyRawSetting(key, properties, startingSettings) {
  return safetyText(properties, key) || safetyText(startingSettings, key)
}

function safetyLogInvalid(logger, key, message) {
  logger.log('[invalid-setting] ' + key + ': ' + message)
}

function safetyIsSenderEntry(entry) {
  const at = entry.lastIndexOf('@')
  const user = entry.slice(0, Math.max(at, 0))
  return (
    /^[^\s@<>,"()*]*$/.test(user) &&
    /^[a-z0-9_-]+(\.[a-z0-9_-]+)+$/.test(entry.slice(at + 1))
  )
}

/** Splits a list setting into lower-case entries and ones it cannot read. */
function safetyParseList(raw, isValidEntry) {
  if (raw === null) return { entries: [], unreadable: [] }
  let items = null
  if (raw.startsWith('[')) {
    try {
      items = JSON.parse(raw)
    } catch {
      return { entries: [], unreadable: [raw] }
    }
  } else {
    items = raw.split(',')
  }
  const entries = []
  const unreadable = []
  for (const item of items) {
    const entry = typeof item === 'string' ? item.trim().toLowerCase() : null
    if (entry === '') continue
    if (entry !== null && isValidEntry(entry)) entries.push(entry)
    else unreadable.push(typeof item === 'string' ? item : JSON.stringify(item))
  }
  return { entries, unreadable }
}

/**
 * Reads every contract setting the tool uses. Settings the tool does not use are
 * null, or empty lists. `scopePreset` is null when a legacy install has none, and
 * 'nothing' when its value is not accepted: then no mail may be processed.
 */
function safetyReadSettings(tool, mode, properties, startingSettings, logger) {
  const isSafe = mode === 'safe'
  const uses = (key) => tool.settings.includes(key)
  const raw = (key) =>
    uses(key) ? safetyRawSetting(key, properties, startingSettings) : null

  const readSwitch = (key, safeDefault, legacyDefault, cautious) => {
    if (!uses(key)) return null
    const value = raw(key)
    if (value === null) return isSafe ? safeDefault : legacyDefault
    if (/^true$/i.test(value)) return true
    if (/^false$/i.test(value)) return false
    safetyLogInvalid(
      logger,
      key,
      'must be true or false. Using ' + cautious + '.'
    )
    return cautious
  }

  const readList = (key, isValidEntry) => {
    const list = safetyParseList(raw(key), isValidEntry)
    list.unreadable.forEach((entry) =>
      safetyLogInvalid(
        logger,
        key,
        'cannot read the entry ' +
          entry +
          '. Nothing is archived or trashed until it is corrected.'
      )
    )
    return list
  }

  const readScopePreset = () => {
    if (!uses('SCOPE_PRESET')) return null
    const value = raw('SCOPE_PRESET')
    if (value === null) return isSafe ? 'new-mail' : null
    if (['new-mail', 'test-label', 'custom'].includes(value)) return value
    safetyLogInvalid(
      logger,
      'SCOPE_PRESET',
      'must be new-mail, test-label or custom. No mail is processed.'
    )
    return 'nothing'
  }

  const senders = readList('PROTECTED_SENDERS', safetyIsSenderEntry)
  const labels = readList('PROTECTED_LABELS', () => true)
  return {
    mode,
    dryRun: readSwitch('DRY_RUN', true, false, true),
    trashEnabled: readSwitch('TRASH_ENABLED', false, true, false),
    protectsThreads: uses('PROTECTED_SENDERS') || uses('PROTECTED_LABELS'),
    protectedSenders: senders.entries,
    protectedLabels: labels.entries,
    sendersUnreadable: senders.unreadable.length > 0,
    labelsUnreadable: labels.unreadable.length > 0,
    retentionPurgeEnabled: readSwitch(
      'RETENTION_PURGE_ENABLED',
      false,
      true,
      false
    ),
    saveAttachments: readSwitch('SAVE_ATTACHMENTS', true, true, false),
    scopePreset: readScopePreset(),
    scopeTestLabel: raw('SCOPE_TEST_LABEL'),
    driveRootFolderId: raw('DRIVE_ROOT_FOLDER_ID'),
  }
}

/**
 * Whether a dry run may start, given the dry-run time already used today. Each
 * run claims a full 6 minutes at its start, so it must not start with less left:
 * otherwise it could pass the daily cap (ADR decision 6).
 */
function safetyDryRunMayStart(usedMs) {
  return usedMs + safetyDryRunClaimMs <= safetyDryRunDailyCapMs
}

// ---------------------------------------------------------------------------
// New or existing install (ADR decision 2)
// ---------------------------------------------------------------------------

function safetyIsMode(value) {
  return value === 'safe' || value === 'legacy'
}

/** The tool's own triggers. Any other trigger in the project is left out. */
function safetyOwnTriggers(install) {
  return install.services.ScriptApp.getProjectTriggers().filter((trigger) =>
    safetyHas(install.tool.triggers, trigger.getHandlerFunction())
  )
}

function safetyHasTraceProperty(tool, properties) {
  return Object.keys(properties).some(
    (key) =>
      tool.traceProperties.includes(key) ||
      tool.tracePropertyPrefixes.some((prefix) => key.startsWith(prefix))
  )
}

/**
 * Works out the mode without writing anything. The numbered steps are the ADR's.
 * Returns 'safe', 'legacy', 'invalid' or 'unclear'.
 */
function safetyDetectMode(install, properties, mirror) {
  // 1. The Script Property
  const saved = safetyText(properties, 'SAFETY_DEFAULTS')
  if (saved !== null) {
    return safetyIsMode(saved) ? saved : 'invalid'
  }
  // 2. The mirror
  if (safetyIsMode(mirror)) return mirror
  // 3. The starting settings file
  const starting = safetyText(install.startingSettings, 'SAFETY_DEFAULTS')
  if (starting !== null) return safetyIsMode(starting) ? starting : 'invalid'
  // 4. Properties that only a safe install has
  const wasSafe = [
    'SAFETY_SHEET_ID',
    'SAFETY_SCOPE_START',
    'SAFETY_DAILY_COUNTERS',
  ].some((key) => safetyHas(properties, key))
  if (wasSafe) return 'safe'
  // 5. Retention tool: the trigger and config.gs must tell the same story
  const hasTrigger = safetyOwnTriggers(install).length > 0
  if (install.tool.checksConfigContract) {
    if (!install.config) throw new Error('The retention config is missing')
    const isOldConfig = install.config.safetyContract === undefined
    if (hasTrigger !== isOldConfig) return 'unclear'
  }
  // 6. Any trace of earlier use, 7. otherwise a new install
  return hasTrigger || safetyHasTraceProperty(install.tool, properties)
    ? 'legacy'
    : 'safe'
}

/** Runs `action` under a lock. Returns false if the lock is not available. */
function safetyWithLock(lock, waitMs, action) {
  if (!lock.tryLock(waitMs)) return false
  try {
    action()
  } finally {
    lock.releaseLock()
  }
  return true
}

/** Runs `action` under the user lock, which guards every write of the mode. */
function safetyWithModeLock(install, action) {
  const lock = install.services.LockService.getUserLock()
  if (!safetyWithLock(lock, safetyUserLockWaitMs, action)) {
    throw new Error('Another run holds the user lock')
  }
}

/** Writes the mode and its mirror. The caller holds the user lock. */
function safetyWriteMode(install, mode) {
  const { PropertiesService } = install.services
  const script = PropertiesService.getScriptProperties()
  const user = PropertiesService.getUserProperties()
  if (script.getProperty('SAFETY_DEFAULTS') !== mode) {
    script.setProperty('SAFETY_DEFAULTS', mode)
  }
  if (user.getProperty('SAFETY_DEFAULTS_MIRROR') !== mode) {
    user.setProperty('SAFETY_DEFAULTS_MIRROR', mode)
  }
  if (
    mode === 'safe' &&
    install.tool.settings.includes('SCOPE_PRESET') &&
    !script.getProperty('SAFETY_SCOPE_START')
  ) {
    const start = Math.floor((Date.now() - safetyScopeLookbackMs) / 1000)
    script.setProperty('SAFETY_SCOPE_START', String(start))
  }
}

/** Saves a detected mode, unless the owner changed it since it was read. */
function safetySaveDetectedMode(install, mode, properties, mirror) {
  const needsScopeStart =
    mode === 'safe' &&
    install.tool.settings.includes('SCOPE_PRESET') &&
    !properties.SAFETY_SCOPE_START
  if (
    properties.SAFETY_DEFAULTS === mode &&
    mirror === mode &&
    !needsScopeStart
  ) {
    return
  }
  safetyWithModeLock(install, () => {
    const current =
      install.services.PropertiesService.getScriptProperties().getProperties()
    if (
      safetyText(current, 'SAFETY_DEFAULTS') ===
      safetyText(properties, 'SAFETY_DEFAULTS')
    ) {
      safetyWriteMode(install, mode)
    }
  })
}

/**
 * Works out and saves the mode. Every public entry point does this first, before
 * it writes a property or touches a trigger. `reason` is 'invalid-mode',
 * 'mode-unclear' or 'error' when `ok` is false.
 */
function safetyResolveMode(install) {
  const { PropertiesService, Logger } = install.services
  try {
    const properties = PropertiesService.getScriptProperties().getProperties()
    const mirror = PropertiesService.getUserProperties().getProperty(
      'SAFETY_DEFAULTS_MIRROR'
    )
    const mode = safetyDetectMode(install, properties, mirror)
    if (mode === 'invalid') {
      safetyLogInvalid(
        Logger,
        'SAFETY_DEFAULTS',
        'must be exactly safe or legacy. No item is processed. ' +
          (safetyIsMode(mirror)
            ? 'Correct the value, or clear it to return to ' + mirror + '.'
            : 'Correct the value. Do not clear it: no earlier mode was saved.')
      )
      return { ok: false, reason: 'invalid-mode', mode: null, properties }
    }
    if (mode === 'unclear') {
      Logger.log(
        '[safety] Stopped, nothing was changed: cannot tell whether this ' +
          'install is new. Set the Script Property SAFETY_DEFAULTS to safe ' +
          '(preview first) or legacy (work as before), then run this again.'
      )
      return { ok: false, reason: 'mode-unclear', mode: null, properties }
    }
    safetySaveDetectedMode(install, mode, properties, mirror)
    return { ok: true, reason: null, mode, properties }
  } catch (error) {
    Logger.log(
      '[safety] Stopped, nothing was changed: cannot work out ' +
        'SAFETY_DEFAULTS. ' +
        safetyErrorText(error)
    )
    return { ok: false, reason: 'error', mode: null, properties: null }
  }
}

/**
 * Starts a run: resolves the mode and reads the settings once, from the same
 * snapshot, so an edit in the middle of a run cannot mix modes.
 */
function safetyStartRun(install) {
  const { ok, reason, mode, properties } = safetyResolveMode(install)
  const settings = ok
    ? safetyReadSettings(
        install.tool,
        mode,
        properties,
        install.startingSettings,
        install.services.Logger
      )
    : null
  return { ok, reason, mode, settings }
}

/** Turns an existing install into a safe one, keeping the owner's own query. */
function safetyOptIn(install) {
  const { PropertiesService, Logger } = install.services
  const resolved = safetyResolveMode(install)
  if (!resolved.ok) return { ok: false, reason: resolved.reason }
  try {
    safetyWithModeLock(install, () => {
      const script = PropertiesService.getScriptProperties()
      const properties = script.getProperties()
      if (
        install.tool.settings.includes('SCOPE_PRESET') &&
        safetyText(properties, 'UNPROCESSED_QUERY') &&
        !safetyRawSetting('SCOPE_PRESET', properties, install.startingSettings)
      ) {
        script.setProperty('SCOPE_PRESET', 'custom')
      }
      safetyWriteMode(install, 'safe')
    })
  } catch (error) {
    Logger.log(
      '[safety] Opting in did not finish. Please run optIn() again. ' +
        safetyErrorText(error)
    )
    return { ok: false, reason: 'error' }
  }
  Logger.log('[safety] This install now uses the safe defaults.')
  return { ok: true, reason: null }
}

// ---------------------------------------------------------------------------
// Protection (ADR decision 1)
// ---------------------------------------------------------------------------

function safetyIsLetter(ch) {
  return ch >= 'a' && ch <= 'z'
}

function safetyIsDomainChar(ch) {
  return (
    safetyIsLetter(ch) || (ch >= '0' && ch <= '9') || ch === '.' || ch === '-'
  )
}

/** End of the longest domain that starts at `start`, or -1 if there is none. */
function safetyDomainEnd(token, start) {
  let domainEnd = start
  while (domainEnd < token.length && safetyIsDomainChar(token[domainEnd])) {
    domainEnd++
  }
  for (let dot = domainEnd - 1; dot > start; dot--) {
    if (
      token[dot] === '.' &&
      safetyIsLetter(token[dot + 1]) &&
      safetyIsLetter(token[dot + 2])
    ) {
      let end = dot + 1
      if (token.startsWith('xn--', end)) {
        // A punycode top-level domain holds digits and hyphens too.
        end = domainEnd
        while (end > dot + 5 && token[end - 1] === '-') end--
        return end
      }
      while (end < domainEnd && safetyIsLetter(token[end])) end++
      return end
    }
  }
  return -1
}

/**
 * The lower-case address in a From header, or '' if there is none. This is the
 * classifier's extractSenderAddress_ with two changes, because a missed address
 * here means unprotected mail: the last <address> counts, since a display name
 * can contain one too, and an apostrophe inside an address is part of it.
 */
function safetySenderAddress(from) {
  const text = String(from || '')
    .trim()
    .toLowerCase()
  const inBrackets = [...text.matchAll(/<([^<>@\s]+@[^<>@\s]+)>/g)]
  if (inBrackets.length > 0) {
    // Punctuation before the closing bracket is not part of the host.
    let addr = inBrackets[inBrackets.length - 1][1]
    while (addr.length > 0 && !/[a-z0-9]$/.test(addr)) {
      addr = addr.slice(0, -1)
    }
    return addr
  }
  for (const part of text.split(/[\s<>,"]+/)) {
    // A leading apostrophe is a wrapper only when the part is also closed by
    // one; otherwise it belongs to the local part ('alerts@example.com).
    const token =
      part.startsWith("'") && part.endsWith("'")
        ? part.replace(/^'+/, '')
        : part
    for (
      let at = token.lastIndexOf('@');
      at > 0;
      at = token.lastIndexOf('@', at - 1)
    ) {
      const end = safetyDomainEnd(token, at + 1)
      if (end !== -1) return token.slice(0, end)
    }
  }
  return ''
}

/** `example.com` and `@example.com` cover subdomains, `a@example.com` is exact. */
function safetyMatchesSender(address, entries) {
  const host = address.slice(address.lastIndexOf('@') + 1)
  return entries.some((entry) => {
    if (entry.indexOf('@') > 0) return address === entry
    const domain = entry.replace('@', '')
    return host === domain || host.endsWith('.' + domain)
  })
}

/** An entry covers the label it names and the labels nested under it. */
function safetyMatchesLabel(labelName, entries) {
  const name = labelName.toLowerCase()
  return entries.some((entry) => name === entry || name.startsWith(entry + '/'))
}

/** Whether a label may be taken off a thread. */
function safetyMayRemoveLabel(labelName, settings) {
  return (
    Boolean(labelName) &&
    !settings.labelsUnreadable &&
    !safetyMatchesLabel(labelName, settings.protectedLabels)
  )
}

/** Logs and returns the protected label names that match no label in Gmail. */
function safetyUnmatchedLabels(settings, gmailApp, logger) {
  const names = gmailApp.getUserLabels().map((label) => label.getName())
  const unmatched = settings.protectedLabels.filter(
    (entry) => !names.some((name) => safetyMatchesLabel(name, [entry]))
  )
  if (unmatched.length > 0) {
    logger.log(
      '[safety] PROTECTED_LABELS has names that match no label: ' +
        unmatched.join(', ')
    )
  }
  return unmatched
}

/** Non-empty text for each item. Throws if any of it cannot be read. */
function safetyReadAll(items, readText) {
  return items.map((item) => {
    const text = readText(item)
    if (!text) throw new Error('Empty value')
    return text
  })
}

/**
 * Whether a thread may not be archived or trashed. If its senders or labels
 * cannot be read it counts as protected, except on a legacy install that has no
 * protection list, which works as it always has.
 */
function safetyCheckThread(thread, settings) {
  const { protectedSenders, protectedLabels } = settings
  const hasList = protectedSenders.length > 0 || protectedLabels.length > 0
  if (settings.mode === 'legacy' && !hasList) {
    return { protected: false, reason: null }
  }
  try {
    const addresses = safetyReadAll(thread.getMessages(), (message) =>
      safetySenderAddress(message.getFrom())
    )
    const labels = safetyReadAll(thread.getLabels(), (label) => label.getName())
    if (addresses.length === 0) throw new Error('No messages')
    if (addresses.some((a) => safetyMatchesSender(a, protectedSenders))) {
      return { protected: true, reason: 'protected-sender' }
    }
    if (labels.some((name) => safetyMatchesLabel(name, protectedLabels))) {
      return { protected: true, reason: 'protected-label' }
    }
    return { protected: false, reason: null }
  } catch {
    return { protected: true, reason: 'unreadable' }
  }
}

/** Why an action is refused when dry run is off, or null if it is allowed. */
function safetyRefusal({ action, settings, thread, labelName }) {
  if (action === 'addLabel') return null
  if (action === 'removeLabel') {
    return safetyMayRemoveLabel(labelName, settings) ? null : 'protected-label'
  }
  if (!['archive', 'trash', 'hold'].includes(action)) return 'unknown-action'
  if (settings.sendersUnreadable || settings.labelsUnreadable) {
    return 'unreadable-list'
  }
  if (settings.protectsThreads !== false) {
    const check = safetyCheckThread(thread, settings)
    if (check.protected) return check.reason
  }
  return action === 'trash' && settings.trashEnabled !== true
    ? 'trash-off'
    : null
}

/**
 * The one check before a change: may this tool do this to this item now?
 *
 * `action` is 'archive', 'trash', 'hold' (add the tool's own hold label),
 * 'addLabel' or 'removeLabel' (with `labelName`). `thread` is not needed for a
 * tool that has no thread protection, which is the ingester.
 *
 * `whenLive` is the answer without dry run, for the preview. A `reason` of
 * 'trash-off' there means the item is held back instead of trashed.
 */
function safetyMayAct(request) {
  const refusal = request.settings ? safetyRefusal(request) : 'missing-settings'
  const whenLive = { allowed: refusal === null, reason: refusal }
  if (whenLive.allowed && request.settings.dryRun !== false) {
    return { allowed: false, reason: 'dry-run', whenLive }
  }
  return { ...whenLive, whenLive }
}

// ---------------------------------------------------------------------------
// Pause, resume and uninstall (ADR decision 7)
// ---------------------------------------------------------------------------

/**
 * Whether the tool is paused. A run checks this after it takes the script lock
 * and before each item.
 */
function safetyIsPaused(install) {
  return (
    install.services.PropertiesService.getScriptProperties().getProperty(
      'SAFETY_PAUSED'
    ) !== null
  )
}

/** Sets the pause flag, unless it is set already: the first names are kept. */
function safetySetPaused(install, handlers) {
  if (safetyIsPaused(install)) return
  install.services.PropertiesService.getScriptProperties().setProperty(
    'SAFETY_PAUSED',
    JSON.stringify(handlers)
  )
}

function safetyOwnHandlers(install) {
  const handlers = safetyOwnTriggers(install).map((trigger) =>
    trigger.getHandlerFunction()
  )
  return [...new Set(handlers)]
}

/** Removes the tool's own triggers. Returns false if any could not be removed. */
function safetyRemoveTriggers(install) {
  const { ScriptApp, Logger } = install.services
  let removedAll = true
  for (const trigger of safetyOwnTriggers(install)) {
    try {
      ScriptApp.deleteTrigger(trigger)
    } catch (error) {
      removedAll = false
      Logger.log(
        '[safety] Could not remove the trigger for ' +
          trigger.getHandlerFunction() +
          ': ' +
          safetyErrorText(error)
      )
    }
  }
  return removedAll
}

/**
 * Runs a lifecycle function after the mode check. `action` returns null when it
 * succeeded, or the reason it did not. The emergency stops also work while
 * SAFETY_DEFAULTS is invalid.
 */
function safetyRunLifecycle(install, name, worksWhenInvalid, action) {
  const { reason } = safetyResolveMode(install)
  if (reason && !(worksWhenInvalid && reason === 'invalid-mode')) {
    return { ok: false, reason }
  }
  let failure = null
  try {
    failure = action()
  } catch (error) {
    failure = 'error'
    install.services.Logger.log(
      '[safety] ' + name + '() failed: ' + safetyErrorText(error)
    )
  }
  if (failure === 'error' || failure === 'triggers-left') {
    install.services.Logger.log(
      '[safety] ' + name + '() did not finish. Please run it again.'
    )
  }
  return { ok: failure === null, reason: failure }
}

/** Stops the tool. It does not wait for a run in progress, which sees the flag. */
function safetyPauseAll(install) {
  return safetyRunLifecycle(install, 'pauseAll', true, () => {
    safetySetPaused(install, safetyOwnHandlers(install))
    if (!safetyRemoveTriggers(install)) return 'triggers-left'
    install.services.Logger.log(
      '[safety] Paused. Run resumeAll() to start the tool again.'
    )
    return null
  })
}

function safetyCreateTrigger(scriptApp, handler, schedule) {
  let builder = scriptApp.newTrigger(handler).timeBased()
  for (const step of Object.keys(schedule)) {
    const value = schedule[step]
    builder = builder[step](
      step === 'onWeekDay' ? scriptApp.WeekDay[value] : value
    )
  }
  builder.create()
}

/** Schedules saved by the install functions, or {} if there are none. */
function safetySavedSchedules(install) {
  const { PropertiesService, Logger } = install.services
  const saved = PropertiesService.getScriptProperties().getProperty(
    'SAFETY_TRIGGER_SCHEDULES'
  )
  try {
    return JSON.parse(saved) || {}
  } catch {
    Logger.log(
      '[safety] Cannot read SAFETY_TRIGGER_SCHEDULES. Using normal schedules.'
    )
    return {}
  }
}

/** Creates the triggers a pause saved. The caller holds the script lock. */
function safetyRestoreTriggers(install, savedNames) {
  const { ScriptApp, Logger } = install.services
  const names = JSON.parse(savedNames)
  if (!Array.isArray(names)) throw new Error('SAFETY_PAUSED is not a list')
  const schedules = safetySavedSchedules(install)
  const existing = safetyOwnHandlers(install)
  for (const handler of names) {
    if (!safetyHas(install.tool.triggers, handler)) continue
    if (existing.includes(handler)) {
      Logger.log('[safety] Kept the existing trigger for ' + handler)
      continue
    }
    const schedule = schedules[handler] || install.tool.triggers[handler]
    safetyCreateTrigger(ScriptApp, handler, schedule)
    Logger.log(
      '[safety] Restored ' + handler + ' with ' + JSON.stringify(schedule)
    )
  }
}

/** Restores the triggers that safetyPauseAll or safetyUninstall removed. */
function safetyResumeAll(install) {
  const requestedAt = Date.now()
  const { PropertiesService, LockService, Logger } = install.services
  return safetyRunLifecycle(install, 'resumeAll', false, () => {
    let failure = null
    const lock = LockService.getScriptLock()
    const locked = safetyWithLock(lock, safetyScriptLockWaitMs, () => {
      const script = PropertiesService.getScriptProperties()
      if (Number(script.getProperty('SAFETY_UNINSTALLED_AT')) > requestedAt) {
        failure = 'uninstalled'
        Logger.log(
          '[safety] Nothing was resumed: the tool was uninstalled after this ' +
            'was requested.'
        )
        return
      }
      const savedNames = script.getProperty('SAFETY_PAUSED')
      if (savedNames === null) {
        failure = 'not-paused'
        Logger.log('[safety] Nothing to resume: the tool is not paused.')
        return
      }
      safetyRestoreTriggers(install, savedNames)
      script.deleteProperty('SAFETY_PAUSED')
    })
    if (locked) return failure
    Logger.log(
      '[safety] Nothing was changed because a run is in progress. Please run ' +
        'resumeAll() again in a few minutes.'
    )
    return 'locked'
  })
}

/**
 * Stops the tool for good and keeps everything the owner may still want. It
 * leaves the pause flag set, so a run that waits for the lock changes nothing.
 */
function safetyUninstall(install) {
  const { PropertiesService, LockService, Logger } = install.services
  return safetyRunLifecycle(install, 'uninstall', true, () => {
    // Repeated later, because a resumeAll() in progress can undo it. The names
    // are read again each time, so they include the triggers it recreated.
    const stopTool = () => {
      safetySetPaused(install, safetyOwnHandlers(install))
      return safetyRemoveTriggers(install)
    }
    stopTool()

    let removedAll = false
    const lock = LockService.getScriptLock()
    const locked = safetyWithLock(lock, safetyScriptLockWaitMs, () => {
      removedAll = stopTool()
      if (!removedAll) return
      const script = PropertiesService.getScriptProperties()
      script.deleteProperty('SAFETY_TRIGGER_SCHEDULES')
      script.deleteProperty('SAFETY_DRY_RUN_CURSOR')
      script.setProperty('SAFETY_UNINSTALLED_AT', String(Date.now()))
    })
    if (!locked) {
      stopTool()
      Logger.log(
        '[safety] The tool is stopped, but a run is still in progress. ' +
          'Please run uninstall() again in a few minutes to finish.'
      )
      return 'locked'
    }
    if (!removedAll) return 'triggers-left'
    Logger.log(
      '[safety] Uninstalled. Left in place: this project, its settings and ' +
        'keys, the review Sheet, and all labels, folders, mail and files. ' +
        'To remove them, delete the keys under Project Settings > Script ' +
        'Properties, then the Sheet and this project in Google Drive.'
    )
    return null
  })
}

/**
 * For a tool's install function, after it has created its triggers: saves their
 * schedules, which Apps Script cannot read back, and ends a pause or uninstall.
 */
function safetyRecordInstall(install, schedules) {
  const script = install.services.PropertiesService.getScriptProperties()
  script.setProperty('SAFETY_TRIGGER_SCHEDULES', JSON.stringify(schedules))
  script.deleteProperty('SAFETY_PAUSED')
  script.deleteProperty('SAFETY_UNINSTALLED_AT')
}

// Node.js/Jest only: `module` is undefined in Apps Script.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    safetyContractVersion,
    safetyReadSettings,
    safetyDryRunMayStart,
    safetyStartRun,
    safetyOptIn,
    safetySenderAddress,
    safetyMayRemoveLabel,
    safetyUnmatchedLabels,
    safetyCheckThread,
    safetyMayAct,
    safetyIsPaused,
    safetyPauseAll,
    safetyResumeAll,
    safetyUninstall,
    safetyRecordInstall,
  }
}
