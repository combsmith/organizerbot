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
  // An address counts only if the From header parser would return it unchanged.
  // Any other entry could never match, and would protect nothing silently.
  // Wildcards and a leading "-" or "#" are legal in an address, but in a list
  // they are far more likely a mistake.
  return at > 0
    ? /^['_a-z0-9][^*?%|]*$/.test(entry) &&
        safetyParseAddressPart(entry) === entry
    : safetyIsHost(entry.slice(at + 1))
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
  // Only separators, such as ",": a list was meant, but nothing can be read.
  if (items.length && !entries.length && !unreadable.length) {
    unreadable.push(raw)
  }
  return { entries, unreadable }
}

/**
 * Reads every contract setting the tool uses. Settings the tool does not use are
 * null, or empty lists. `scopePreset` is null when a legacy install has none, and
 * 'nothing' when its value is not accepted: then no mail may be processed.
 */
function safetyReadSettings(tool, mode, properties, startingSettings, logger) {
  // Anything but a clear 'legacy' gets the safe defaults.
  const isSafe = mode !== 'legacy'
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
    const value = raw('SCOPE_PRESET') || (isSafe ? 'new-mail' : null)
    if (value === null) return null
    const start = safetyText(properties, 'SAFETY_SCOPE_START')
    if (value === 'new-mail' && start !== null && !/^\d{10}$/.test(start)) {
      safetyLogInvalid(
        logger,
        'SAFETY_SCOPE_START',
        'must be a time in seconds. Clear it to start again from the last 7 ' +
          'days. No mail is processed.'
      )
      return 'nothing'
    }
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
  return (
    Number.isFinite(usedMs) &&
    usedMs >= 0 &&
    usedMs + safetyDryRunClaimMs <= safetyDryRunDailyCapMs
  )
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
    !safetyText(script.getProperties(), 'SAFETY_SCOPE_START')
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
    !safetyText(properties, 'SAFETY_SCOPE_START')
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

/** Whether `host` is a plain ASCII host name that ends in a top-level domain. */
function safetyIsHost(host) {
  const labels = host.split('.')
  if (
    labels.length < 2 ||
    !labels.every((label) => /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(label))
  ) {
    return false
  }
  const tld = labels[labels.length - 1]
  // A punycode top-level domain holds digits and hyphens too.
  return tld.startsWith('xn--')
    ? tld.length > 4 && !tld.endsWith('-')
    : /^[a-z]{2,}$/.test(tld)
}

/** The text without quoted display names, or null if a quote is not closed. */
function safetyWithoutDisplayNames(text) {
  let result = ''
  let i = 0
  while (i < text.length) {
    if (text[i] !== '"') {
      result += text[i++]
      continue
    }
    let quoted = ''
    i++
    while (i < text.length && text[i] !== '"') {
      if (text[i] === '\\' && i + 1 < text.length) i++
      quoted += text[i++]
    }
    if (i >= text.length) return null
    i++
    // A quoted name before "<" is a display name. Any other quoted text may be
    // part of an address ("friend"@example.com), so it is read as text.
    if (!/^\s*</.test(text.slice(i))) result += quoted
  }
  return result
}

/** The address in one piece of a header, or null if it cannot be read whole. */
function safetyParseAddressPart(part) {
  let token = part.startsWith('mailto:') ? part.slice('mailto:'.length) : part
  // An apostrophe is a wrapper only when the token is closed by one too;
  // otherwise it belongs to the local part ('alerts@example.com).
  if (token.length > 1 && token.startsWith("'") && token.endsWith("'")) {
    token = token.replace(/^'+/, '')
  }
  // Only ASCII punctuation is dropped. Any other character makes it unreadable.
  while (/[!-/:-@[-`{-~]$/.test(token)) token = token.slice(0, -1)
  const at = token.lastIndexOf('@')
  const local = token.slice(0, at)
  const isLocal =
    at > 0 &&
    !local.includes('=?') &&
    /^[a-z0-9!#$%&'*+/=?^_`|~-]+(\.[a-z0-9!#$%&'*+/=?^_`|~-]+)*$/.test(local)
  return isLocal && safetyIsHost(token.slice(at + 1)) ? token : null
}

/**
 * Every address in a From header, lower-case, outside quoted display names. The
 * header is `unreadable` when a quote is not closed, no address was found, or a
 * part that holds "@" is not a whole address with an ASCII host. A missed
 * address here means unprotected mail, so doubt counts as unreadable.
 */
function safetySenderAddresses(from) {
  const text = safetyWithoutDisplayNames(
    String(from || '')
      .trim()
      .toLowerCase()
  )
  if (text === null) return { addresses: [], unreadable: true }
  const addresses = []
  // A comment inside a word (john.(team)doe@example.com) would drop part of
  // the mailbox, so the header cannot be trusted.
  let unreadable = /[^\s<>,;(]\([^()]*\)[^\s<>,;()]/.test(text)
  for (const part of text.split(/[\s<>,;()]+/)) {
    if (!part.includes('@')) continue
    const address = safetyParseAddressPart(part)
    if (address === null) unreadable = true
    else addresses.push(address)
  }
  return { addresses, unreadable: unreadable || addresses.length === 0 }
}

/** The first address in a From header, or '' if there is none. */
function safetySenderAddress(from) {
  return safetySenderAddresses(from).addresses[0] || ''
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
 * protection list, which works as it always has. A list with an entry that
 * cannot be read protects every thread.
 */
function safetyCheckThread(thread, settings) {
  const { protectedSenders, protectedLabels } = settings
  if (
    settings.sendersUnreadable === true ||
    settings.labelsUnreadable === true
  ) {
    return { protected: true, reason: 'unreadable' }
  }
  const hasList = protectedSenders.length > 0 || protectedLabels.length > 0
  if (settings.mode === 'legacy' && !hasList) {
    return { protected: false, reason: null }
  }
  try {
    const headers = thread
      .getMessages()
      .map((message) => safetySenderAddresses(message.getFrom()))
    const labels = safetyReadAll(thread.getLabels(), (label) => label.getName())
    if (headers.length === 0) throw new Error('No messages')
    const addresses = headers.flatMap((header) => header.addresses)
    if (addresses.some((a) => safetyMatchesSender(a, protectedSenders))) {
      return { protected: true, reason: 'protected-sender' }
    }
    if (headers.some((header) => header.unreadable)) {
      throw new Error('A sender cannot be read')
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
  // Gmail's own labels move mail, so they are not label changes.
  const isSystemLabel = /^(inbox|trash|spam)$/i.test(
    String(labelName ?? '').trim()
  )
  if (/^(add|remove)Label$/.test(action) && isSystemLabel) {
    return 'unknown-action'
  }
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
 * SAFETY_DEFAULTS is invalid or step 5 of the detection rule stopped the tool.
 * They save no mode then.
 */
function safetyRunLifecycle(install, name, worksWhenInvalid, action) {
  const { reason } = safetyResolveMode(install)
  const isStopped = reason === 'invalid-mode' || reason === 'mode-unclear'
  if (reason && !(worksWhenInvalid && isStopped)) {
    return { ok: false, reason }
  }
  let hadTrigger = false
  try {
    hadTrigger = safetyOwnTriggers(install).length > 0
  } catch (error) {
    hadTrigger = false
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
  let removedTrigger = false
  if (hadTrigger) {
    try {
      removedTrigger = safetyOwnTriggers(install).length === 0
    } catch (error) {
      removedTrigger = false
    }
  }
  if (failure === 'error' || failure === 'triggers-left') {
    install.services.Logger.log(
      '[safety] ' + name + '() did not finish. Please run it again.'
    )
  }
  if (reason === 'mode-unclear') {
    // A removed trigger was part of the evidence for the mode.
    install.services.Logger.log(
      '[safety] The owner must set the Script Property SAFETY_DEFAULTS to safe ' +
        'or legacy before using the tool again.' +
        (removedTrigger
          ? ' ' +
            name +
            '() removed the trigger that showed how this install was set up.'
          : '')
    )
  }
  return { ok: failure === null, reason: failure }
}

/** Stops the tool. It does not wait for a run in progress, which sees the flag. */
function safetyPauseAll(install) {
  const requestedAt = Date.now()
  const { PropertiesService } = install.services
  return safetyRunLifecycle(install, 'pauseAll', true, () => {
    // Saved before the flag is read: a resumeAll() in progress may delete the
    // flag straight after, and then looks for this time.
    // Never replaces a newer request with this older one.
    const script = PropertiesService.getScriptProperties()
    const current = Number(script.getProperty('SAFETY_PAUSE_REQUESTED_AT'))
    if (!(current >= requestedAt)) {
      script.setProperty('SAFETY_PAUSE_REQUESTED_AT', String(requestedAt))
    }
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
function safetyRestoreTriggers(install, names, existing) {
  const { ScriptApp, Logger } = install.services
  const schedules = safetySavedSchedules(install)
  for (const handler of new Set(names)) {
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

/** Whether a pauseAll() was requested later than `requestedAt`. */
function safetyPausedSince(install, requestedAt) {
  const script = install.services.PropertiesService.getScriptProperties()
  return Number(script.getProperty('SAFETY_PAUSE_REQUESTED_AT')) > requestedAt
}

/** Stops a resumeAll() for a later pause. `names` are the triggers to save. */
function safetyYieldToPause(install, names) {
  const { PropertiesService, Logger } = install.services
  const script = PropertiesService.getScriptProperties()
  const flag = JSON.stringify([...new Set(names)])
  // The flag comes first: the pause may be about to save the triggers it finds,
  // and must not save a list that is missing the ones removed here.
  if (script.getProperty('SAFETY_PAUSED') !== flag) {
    script.setProperty('SAFETY_PAUSED', flag)
  }
  const removedAll = safetyRemoveTriggers(install)
  Logger.log(
    '[safety] Nothing was resumed: pauseAll() was requested after this ' +
      'resumeAll(). The tool stays paused.' +
      (removedAll
        ? ''
        : ' Some triggers are left. Please run pauseAll() again.')
  )
}

/**
 * Creates the triggers and deletes the flag, unless a later pause is found.
 * Returns null, or 'paused' if it gave way. The caller holds the script lock.
 */
function safetyFinishResume(install, names, existing, requestedAt) {
  const { PropertiesService, Logger } = install.services
  try {
    safetyRestoreTriggers(install, names, existing)
    if (!safetyPausedSince(install, requestedAt)) {
      PropertiesService.getScriptProperties().deleteProperty('SAFETY_PAUSED')
    }
  } catch (error) {
    // A later pause must win over a resume that failed halfway too.
    if (!safetyPausedSince(install, requestedAt)) throw error
    Logger.log('[safety] resumeAll() failed: ' + safetyErrorText(error))
  }
  // Checked again, because pauseAll() takes no lock and may have run since.
  if (!safetyPausedSince(install, requestedAt)) return null
  safetyYieldToPause(install, [...names, ...existing])
  return 'paused'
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
      const names = JSON.parse(savedNames)
      if (!Array.isArray(names)) throw new Error('SAFETY_PAUSED is not a list')
      const existing = safetyOwnHandlers(install)
      try {
        failure = safetyFinishResume(install, names, existing, requestedAt)
      } catch (error) {
        // The flag may be deleted already, and a later pauseAll() may be done and
        // rely on it. Until a resume succeeds, the tool is paused.
        safetySetPaused(install, [...new Set([...names, ...existing])])
        throw error
      }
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
  // Merged, so installing one trigger keeps the schedule of another.
  const saved = safetySavedSchedules(install)
  const kept = saved && typeof saved === 'object' && !Array.isArray(saved)
  script.setProperty(
    'SAFETY_TRIGGER_SCHEDULES',
    JSON.stringify({ ...(kept ? saved : {}), ...schedules })
  )
  script.deleteProperty('SAFETY_PAUSED')
  script.deleteProperty('SAFETY_PAUSE_REQUESTED_AT')
  script.deleteProperty('SAFETY_UNINSTALLED_AT')
}

// Node.js/Jest only: `module` is undefined in Apps Script.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    safetyContractVersion,
    // Used by safety-sheet.gs, which shares this scope in Apps Script.
    safetyUserLockWaitMs,
    safetyScriptLockWaitMs,
    safetyErrorText,
    safetyHas,
    safetyWithLock,
    safetyRawSetting,
    safetyReadSettings,
    safetyDryRunClaimMs,
    safetyDryRunMayStart,
    safetyStartRun,
    safetyOptIn,
    safetySenderAddress,
    safetySenderAddresses,
    safetyMatchesSender,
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
