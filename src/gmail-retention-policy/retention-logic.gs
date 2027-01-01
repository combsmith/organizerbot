/**
 * Shared retention logic for both GAS and test environments.
 * Functions are injected with GAS services as parameters for testability.
 * Note: similar function structure is intentional for readability and maintainability
 *
 * This file ships twice: src/index.js (unit-tested) and retention-logic.gs (pasted
 * into Apps Script). They must stay identical, and a test enforces it. Edit
 * src/index.js, then copy it over retention-logic.gs.
 *
 * An existing install that uses none of the safety settings runs only the first
 * part of this file. Everything else implements
 * docs/adr/0002-adoption-safety-contract.md with the functions of safety.gs and,
 * on a new or opted-in install, safety-sheet.gs.
 */

const retentionLogicContractVersion = 1

function processRulesForThreads(
  rules,
  gmailApp,
  logger,
  searchModifier,
  handler
) {
  const maxThreads = 50
  for (const rule of rules) {
    const query = searchModifier(rule)
    const threads = gmailApp.search(query, 0, maxThreads)
    if (threads.length > 0) {
      threads.sort((a, b) => b.getLastMessageDate() - a.getLastMessageDate())
      handler(rule, threads, logger, gmailApp)
    }
  }
}

function classifyAndTagThreads(rules, gmailApp, logger) {
  processRulesForThreads(
    rules,
    gmailApp,
    logger,
    function (rule) {
      return '(' + rule.query + ') -label:"' + rule.taxonomyLabel + '"'
    },
    function (rule, threads, logger, gmailApp) {
      logger.log(
        'Tagging ' +
          threads.length +
          ' threads with [' +
          rule.taxonomyLabel +
          '] + [' +
          rule.retentionTag +
          ']...'
      )
      const taxLabel = getOrCreateLabel(rule.taxonomyLabel, gmailApp, logger)
      const retLabel = getOrCreateLabel(rule.retentionTag, gmailApp, logger)
      taxLabel.addToThreads(threads)
      retLabel.addToThreads(threads)
    }
  )
}

function executeRetentionRules(execRules, gmailApp, logger) {
  processRulesForThreads(
    execRules,
    gmailApp,
    logger,
    function (rule) {
      return rule.query
    },
    function (rule, threads, logger, gmailApp) {
      if (rule.action === 'trash') {
        logger.log(
          'Trashing ' + threads.length + ' threads for ' + rule.tag + '...'
        )
        gmailApp.moveThreadsToTrash(threads)
      } else if (rule.action === 'archive') {
        logger.log(
          'Archiving ' +
            threads.length +
            ' threads out of Inbox for ' +
            rule.tag +
            '...'
        )
        gmailApp.moveThreadsToArchive(threads)
      }
    }
  )
}

function getOrCreateLabel(labelName, gmailApp, logger) {
  let label = gmailApp.getUserLabelByName(labelName)
  if (!label) {
    logger.log('Creating new label: ' + labelName)
    label = gmailApp.createLabel(labelName)
  }
  return label
}

function createAndManageTrigger(scriptApp, logger, handlerFunction) {
  const existingTriggers = scriptApp.getProjectTriggers()
  for (const trigger of existingTriggers) {
    if (trigger.getHandlerFunction() === handlerFunction) {
      scriptApp.deleteTrigger(trigger)
      logger.log('Removed old trigger.')
    }
  }

  scriptApp.newTrigger(handlerFunction).timeBased().everyHours(1).create()

  logger.log('SUCCESS: Hourly trigger created!')
}

// ---------------------------------------------------------------------------
// Safety contract (ADR 0002)
// ---------------------------------------------------------------------------

const retentionEntryPoint = 'runGmailRetentionAutomation'
const retentionHoldLabel = 'OrganizerBot/Review (retention)'
// Also how the journal row of a hold is recognized, so it must not change.
const retentionHoldAction = 'Add label ' + retentionHoldLabel

const retentionPageSize = 50
// Recording each change takes longer, and a page is always finished once begun.
const retentionRecordedPageSize = 25
const retentionLegacyActionsPerRule = 50
const retentionItemsPerRun = 250
const retentionItemsPerDay = 2000
// Their IDs are saved in a Script Property, which holds 9 KB.
const retentionUnlabelledLimit = 200
// Gmail returns at most 500 threads for one search.
const retentionSearchPageSize = 500
// How far a saved position may have moved and still be found again.
const retentionResumeWindow = 50
// Apps Script stops a run after 6 minutes.
const retentionTimeLimitMs = 4 * 60 * 1000

const retentionTool = {
  name: 'gmail-retention-policy',
  triggers: { [retentionEntryPoint]: { everyHours: 1 } },
  traceProperties: [],
  tracePropertyPrefixes: [],
  checksConfigContract: true,
  settings: [
    'DRY_RUN',
    'TRASH_ENABLED',
    'PROTECTED_SENDERS',
    'PROTECTED_LABELS',
  ],
}

/**
 * What the shared safety code needs to know about this project. The `project`
 * comes from code.gs:
 *
 *   services, startingSettings   see safety.gs
 *   sheetServices      safetySheetServices, or null without safety-sheet.gs
 *   config             getRetentionConfig()
 *   gmailApp, logger   GmailApp and Logger
 *   classify, execute  the two steps of an existing install, given their rules
 */
function retentionInstall(project) {
  const sheetServices = project.sheetServices ? project.sheetServices() : {}
  return {
    services: { ...project.services, ...sheetServices },
    tool: retentionTool,
    startingSettings: project.startingSettings,
    config: project.config,
  }
}

// --- Rules -----------------------------------------------------------------

/** '30d' in milliseconds, or null. Months and years count as their longest. */
function retentionDuration(text) {
  const match = /^(\d+)([hdmy])$/.exec(String(text).trim().toLowerCase())
  if (!match) return null
  const hours = { h: 1, d: 24, m: 31 * 24, y: 366 * 24 }
  return Number(match[1]) * hours[match[2]] * 60 * 60 * 1000
}

/** A date as Gmail search takes it: 2020/2/3, 2020-2-3 or seconds. Or null. */
function retentionDate(text) {
  if (/^\d{9,}$/.test(text)) return Number(text) * 1000
  const match = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/.exec(text)
  if (!match) return null
  return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
}

/**
 * The time every message of a thread must be older than for this rule to act. It
 * is read from the rule's search, so rules an owner wrote keep working, and from
 * its `olderThan` ('30d') if it has one. With several ages the oldest one
 * counts. `cutoff` is null for a rule without an age. If there is an age
 * that cannot be read, `readable` is false and the rule must not act.
 */
function retentionCutoff(rule, now) {
  if (rule.olderThan !== undefined) {
    const duration = retentionDuration(rule.olderThan)
    if (duration === null) return { readable: false, cutoff: null }
    const own = now - duration
    const { cutoff } = retentionCutoff({ query: rule.query }, now)
    return { readable: true, cutoff: Math.min(own, cutoff ?? own) }
  }
  const cutoffs = []
  const addDuration = (text) => {
    const duration = retentionDuration(text)
    cutoffs.push(duration === null ? null : now - duration)
  }
  const query = String(rule.query).toLowerCase()
  const pattern =
    /(-?)\b(older_than|newer_than|older|before|newer|after):"?([^\s(){}"]*)/g
  const terms = [...query.matchAll(pattern)]
  // "Not" in front of a group turns the meaning of the ages in it around.
  if (terms.length > 0 && /-[({]/.test(query)) cutoffs.push(null)
  for (const [, not, operator, value] of terms) {
    if (/^(older|before)/.test(operator) === (not === '-')) continue
    if (operator.endsWith('_than')) addDuration(value)
    else cutoffs.push(retentionDate(value))
  }
  if (cutoffs.includes(null)) return { readable: false, cutoff: null }
  return {
    readable: true,
    cutoff: cutoffs.length > 0 ? Math.min(...cutoffs) : null,
  }
}

/**
 * A label name as a search term. In quotes, Gmail finds no label whose name has
 * brackets or a comma. Without quotes it does, with a hyphen for each space,
 * bracket, "&" and "|". Other punctuation must stay as it is.
 */
function retentionLabelTerm(name) {
  return String(name).replace(/[\s"&(){}|]/g, '-')
}

/** Gmail treats these spellings of a label name as equal. */
function retentionSameLabel(a, b) {
  const normalize = (name) =>
    name.toLowerCase().replace(/[^\p{L}\p{N}_]/gu, '-')
  return normalize(a) === normalize(b)
}

/** The conditions of a search as { not, operator, value }, or null if it has OR. */
function retentionSearchTerms(query) {
  const words = String(query).match(/(?:[^\s"]|"[^"]*")+/g) || []
  if (words.some((word) => /[(){}|]|^or$/i.test(word))) return null
  return words.map((word) => {
    const match = /^(-?)([a-z_]+):"?([^"]*)"?$/i.exec(word)
    return match
      ? {
          not: match[1] === '-',
          operator: match[2].toLowerCase(),
          value: match[3],
        }
      : { not: false, operator: '', value: word }
  })
}

/**
 * Whether a whole thread meets a rule's search, as 'yes', 'no' or 'unknown'.
 * Gmail looks at one message at a time, and cannot search for a label that a
 * preview has not added, so the conditions this can read are checked here.
 */
function retentionRuleMatch(ctx, rule, thread, labels, oldestMessage) {
  const terms = retentionSearchTerms(rule.query)
  if (terms === null) return 'unknown'
  const check = ({ not, operator, value }) => {
    if (operator === 'label' && !value.includes('*')) {
      return labels.some((name) => retentionSameLabel(name, value)) !== not
    }
    if (/^(in|is)$/.test(operator) && /^inbox$/i.test(value)) {
      return thread.isInInbox() !== not
    }
    if (/^(older|before)/.test(operator) && !not) {
      // A safe install checks the age of the whole thread instead.
      if (ctx.isSafe) return true
      const { readable, cutoff } = retentionCutoff(rule, ctx.now)
      return readable ? oldestMessage < cutoff : null
    }
    return null
  }
  const results = terms.map(check)
  if (results.includes(false)) return 'no'
  return results.includes(null) ? 'unknown' : 'yes'
}

// --- Deciding about one thread ---------------------------------------------

/**
 * Works out everything to do with one thread. A candidate is
 *
 *   thread
 *   tagRules      classification rules whose search found it
 *   foundRules    execution rules whose search found it
 *   isHeld        true if the search for held threads found it
 *   heldMessages  IDs of its messages when it was held, if that is recorded
 *
 * Returns { edit, action, reason, note }, with the edit as safety-sheet.gs takes
 * it. An empty edit means: leave the thread alone.
 */
function retentionDecide(ctx, candidate) {
  const { settings, config, logger } = ctx
  const { thread, tagRules, foundRules, heldMessages } = candidate
  const labels = thread.getLabels().map((label) => label.getName())
  const hasLabel = (name) =>
    labels.some((label) => label.toLowerCase() === name.toLowerCase())
  const messages = thread.getMessages()
  const dates = messages.map((message) => message.getDate().getTime())
  const newest = Math.max(...dates)

  // A thread with the taxonomy label was sorted before. If it has another
  // Retention label by now, the owner chose that.
  const newTags = tagRules.filter((rule) => !hasLabel(rule.taxonomyLabel))
  const added = [
    ...new Set(
      newTags.flatMap((rule) => [rule.retentionTag, rule.taxonomyLabel])
    ),
  ].filter((name) => !hasLabel(name))
  const labelsAfter = [...labels, ...added]
  // The thread as it is once the labels are added, for the protection check.
  const view = {
    getMessages: () => messages,
    getLabels: () => labelsAfter.map((name) => ({ getName: () => name })),
  }
  const ask = (action, labelName) =>
    safetyMayAct({ action, settings, thread: view, labelName }).whenLive

  const edit = {}
  const steps = []
  const reasons = newTags.map((rule) => 'Search: ' + rule.query)
  const notes = []
  if (added.length > 0) {
    edit.addLabels = added
    steps.push('Add labels ' + added.join(', '))
  }

  const isOnHold = hasLabel(retentionHoldLabel)
  const holdEnded =
    isOnHold &&
    Boolean(heldMessages) &&
    messages.some((message) => !heldMessages.includes(message.getId()))
  const isWaiting = isOnHold && !settings.trashEnabled && !holdEnded
  const reviewsHold = candidate.isHeld && !isWaiting
  let isUnclear = false
  let isDecided = false
  if (isWaiting) reasons.push('Held back while TRASH_ENABLED is off')

  const consider = (rule) => {
    const isFound = foundRules.includes(rule)
    const match = retentionRuleMatch(
      ctx,
      rule,
      thread,
      labelsAfter,
      Math.min(...dates)
    )
    const terms = retentionSearchTerms(rule.query)
    // A search too complex to split up is taken to look for the rule's tag.
    const searched = terms
      ? terms
          .filter((t) => t.operator === 'label' && !t.not)
          .map((t) => t.value)
      : [rule.tag]
    const isForAddedLabel = added.some((name) =>
      searched.some((value) => retentionSameLabel(name, value))
    )
    if (!isFound && !isForAddedLabel && !reviewsHold) return
    if (match === 'no' && (ctx.isSafe || !isFound)) return
    if (match === 'unknown' && !isFound) {
      if (!isForAddedLabel) {
        isUnclear = true
        return
      }
      notes.push(
        'The search of ' +
          rule.tag +
          ' has parts that can be checked only after the labels are added, so ' +
          'it may not apply'
      )
    }
    if (ctx.isSafe) {
      const { readable, cutoff } = retentionCutoff(rule, ctx.now)
      if (!readable) {
        reasons.push(rule.tag + ': its age cannot be read')
        if (!ctx.unreadableRules.has(rule)) {
          ctx.unreadableRules.add(rule)
          logger.log(
            '[retention] The rule for ' +
              rule.tag +
              ' does nothing, because the age in it cannot be read. Add ' +
              "olderThan: '30d' (or another age) to the rule in config.gs."
          )
        }
        return
      }
      if (cutoff !== null && !(newest < cutoff)) {
        reasons.push(rule.tag + ': the newest message is not old enough')
        return
      }
    }
    const reason = rule.tag + ': ' + rule.query
    if (rule.action === 'archive') {
      if (!thread.isInInbox() || edit.archive) return
      const { allowed, reason: refusal } = ask('archive')
      reasons.push(allowed ? reason : rule.tag + ': ' + refusal)
      if (!allowed) return
      edit.archive = true
      steps.push('archive')
    } else if (rule.action === 'trash') {
      const { allowed, reason: refusal } = ask('trash')
      if (allowed) {
        edit.trash = true
        steps.push('move to Trash')
        reasons.push(reason)
        isDecided = true
      } else if (refusal === 'trash-off' && ask('hold').allowed) {
        edit.addLabels = [...added, retentionHoldLabel]
        steps.push(retentionHoldAction)
        reasons.push(reason + ' (not trashed: TRASH_ENABLED is off)')
        isDecided = true
      } else {
        reasons.push(rule.tag + ': ' + refusal)
      }
    }
  }
  // A live run adds the labels of all rules before any of them takes effect.
  const onlyLabels = tagRules.length > 0 && !settings.dryRun
  if (!isWaiting && !onlyLabels) {
    for (const rule of config.executionRules) {
      if (!isDecided) consider(rule)
    }
  }

  const isHeldAgain = (edit.addLabels || []).includes(retentionHoldLabel)
  const endsHold = edit.trash
    ? isOnHold
    : reviewsHold && isOnHold && !isHeldAgain && !isUnclear
  if (endsHold && ask('removeLabel', retentionHoldLabel).allowed) {
    edit.removeLabels = [retentionHoldLabel]
    steps.push('remove label ' + retentionHoldLabel)
    if (!edit.trash) reasons.push('The hold has ended')
  }

  const text = steps.join(', then ')
  return {
    edit,
    action: text ? text[0].toUpperCase() + text.slice(1) : 'None',
    reason: reasons.join('. '),
    note: notes.join('. '),
  }
}

/** Makes the change, after checking that it is still the right one. */
function retentionApply(ctx, candidate, decision) {
  const { gmailApp, logger } = ctx
  const { thread } = candidate
  const { edit } = decision
  if (ctx.isSafe && candidate.tagRules.length === 0) {
    thread.refresh()
    const current = retentionDecide(ctx, candidate)
    if (JSON.stringify(current.edit) !== JSON.stringify(edit)) {
      throw new Error('Not changed: the thread is different by now')
    }
  }
  for (const name of edit.addLabels || []) {
    getOrCreateLabel(name, gmailApp, logger).addToThreads([thread])
  }
  if (edit.archive) gmailApp.moveThreadsToArchive([thread])
  if (edit.trash) gmailApp.moveThreadsToTrash([thread])
  for (const name of edit.removeLabels || []) {
    getOrCreateLabel(name, gmailApp, logger).removeFromThreads([thread])
  }
}

// --- Searching -------------------------------------------------------------

/** Whether the run has to end now. The reason is logged once. */
function retentionMustStop(ctx) {
  if (ctx.stopped) return true
  if (safetyIsPaused(ctx.install)) ctx.stopped = 'the tool was paused'
  else if (Date.now() > ctx.deadline) ctx.stopped = 'the run is out of time'
  else if (ctx.budget <= 0) ctx.stopped = 'the run reached its item limit'
  if (!ctx.stopped) return false
  ctx.logger.log(
    '[retention] Stopped early: ' + ctx.stopped + '. The next run continues.'
  )
  return true
}

/**
 * Goes through the results of several searches, a page of each in turn, so that
 * a long one does not keep the others waiting. `handlePage(search, threads)`
 * returns the threads the search would still find. The position moves past only
 * those, and is kept for the next run if this one ends early.
 * Returns whether every search was followed to its end.
 */
function retentionScan(ctx, searches, handlePage) {
  const { offsets, unlabelled, lastKept } = ctx.cursor
  const seen = new Map(searches.map(({ key }) => [key, new Set()]))
  const actionsLeft = new Map(
    searches.map(({ key }) => [key, ctx.actionsPerRule])
  )
  for (const search of searches) {
    if (search.tagRule && !ctx.settings.dryRun) retentionResume(ctx, search)
  }
  let open = searches
  let isComplete = true
  while (open.length > 0) {
    const share = Math.floor(ctx.budget / open.length)
    const largest = ctx.run ? retentionRecordedPageSize : retentionPageSize
    const pageSize = Math.min(largest, Math.max(1, share))
    const unfinished = []
    for (const search of open) {
      if (retentionMustStop(ctx)) return false
      const { key } = search
      const size = Math.min(pageSize, actionsLeft.get(key))
      // A search that starts from the top finds its failed threads again.
      if (offsets[key] === undefined) delete unlabelled[key]
      const offset = offsets[key] || 0
      const page = ctx.gmailApp.search(search.query, offset, size)
      const threads = page.filter(
        (thread) => !seen.get(key).has(thread.getId())
      )
      threads.forEach((thread) => seen.get(key).add(thread.getId()))
      threads.sort((a, b) => b.getLastMessageDate() - a.getLastMessageDate())
      ctx.budget -= threads.length
      ctx.looked += threads.length
      const kept = threads.length > 0 ? handlePage(search, threads) : []
      if (ctx.stopped) return false
      offsets[key] = offset + kept.length
      if (kept.length > 0) lastKept[key] = kept[kept.length - 1].getId()
      actionsLeft.set(key, actionsLeft.get(key) - threads.length + kept.length)
      if (page.length < size) {
        delete offsets[key]
      } else if (threads.length === 0 || actionsLeft.get(key) <= 0) {
        // Gmail still lists threads that were changed a moment ago.
        isComplete = false
      } else {
        unfinished.push(search)
      }
    }
    open = unfinished
  }
  return isComplete
}

/**
 * Finds the saved position of a label search again. If the owner deleted mail in
 * front of it, the same number would skip threads that no run has looked at, and
 * they could be trashed without the label of a Permanent rule.
 */
function retentionResume(ctx, { key, query }) {
  const { offsets, lastKept } = ctx.cursor
  if (!offsets[key]) return
  const start = Math.max(0, offsets[key] - retentionResumeWindow)
  const index = ctx.gmailApp
    .search(query, start, 2 * retentionResumeWindow)
    .findIndex((thread) => thread.getId() === lastKept[key])
  if (index === -1) delete offsets[key]
  else offsets[key] = start + index + 1
}

function retentionTagSearches(config) {
  return config.classificationRules.map((rule, i) => ({
    key: 'classify ' + i,
    tagRule: rule,
    query:
      '(' + rule.query + ') -label:' + retentionLabelTerm(rule.taxonomyLabel),
  }))
}

/** The searches of the execution rules, and the one for threads on hold. */
function retentionActionSearches(ctx) {
  const { config, settings, gmailApp } = ctx
  const holdTerm = 'label:' + retentionLabelTerm(retentionHoldLabel)
  const searches = config.executionRules.map((rule, i) => ({
    key: 'execute ' + i,
    rule,
    query: settings.trashEnabled
      ? rule.query
      : '(' + rule.query + ') -' + holdTerm,
  }))
  // Without a journal a hold lasts until trash is turned on (ADR decision 1).
  const mayEndHolds = settings.trashEnabled || ctx.isSafe
  if (mayEndHolds && gmailApp.getUserLabelByName(retentionHoldLabel)) {
    searches.push({ key: 'held', isHeld: true, query: holdTerm })
  }
  return searches
}

/** The message IDs recorded when each of these threads was last held. */
function retentionHeldMessages(ctx, threads) {
  const held = new Map()
  const ids = threads.map((thread) => thread.getId())
  for (const entry of safetyFindEntries(ctx.run, ids)) {
    if (entry.action === retentionHoldAction && entry.status !== 'undone') {
      held.set(entry.id, Object.keys(JSON.parse(entry.prior).messages))
    }
  }
  return held
}

/** The rules a thread matched, as Plan keeps them: 'c0,e2' for two of them. */
function retentionRuleKeys({ config }, { tagRules, foundRules }) {
  return [
    ...tagRules.map((rule) => 'c' + config.classificationRules.indexOf(rule)),
    ...foundRules.map((rule) => 'e' + config.executionRules.indexOf(rule)),
  ].join(',')
}

/** The rules that earlier previews found for a thread. */
function retentionPlannedRules({ config, planned }, id) {
  const fingerprint = (planned && planned.get(id)) || ''
  const keys = fingerprint.split(':').pop().split(',')
  const find = (rules, letter) =>
    rules.filter((_rule, i) => keys.includes(letter + i))
  return {
    tagRules: find(config.classificationRules, 'c'),
    foundRules: find(config.executionRules, 'e'),
  }
}

/** The threads that a classification rule found but could not label. */
function retentionUnlabelled(ctx) {
  return new Set(Object.values(ctx.cursor.unlabelled).flat())
}

/** Remembers such threads, as the missing label may be the one that keeps them. */
function retentionNoteUnlabelled(ctx, { key }, ids) {
  const { unlabelled } = ctx.cursor
  const own = unlabelled[key] || []
  delete unlabelled[key]
  const room = retentionUnlabelledLimit + 1 - retentionUnlabelled(ctx).size
  unlabelled[key] = [...new Set([...own, ...ids])].slice(0, Math.max(0, room))
}

/**
 * The classification rules that still find each thread, by thread ID. A thread
 * can come up in front of the saved position of a search after a run went past
 * it, so this is read again before anything is archived or trashed. Null if the
 * time ran out.
 */
function retentionRulesStillFinding(ctx) {
  const found = new Map()
  for (const { query, tagRule } of retentionTagSearches(ctx.config)) {
    for (let offset = 0, size = retentionSearchPageSize; ; offset += size) {
      if (retentionMustStop(ctx)) return null
      const page = ctx.gmailApp.search(query, offset, size)
      for (const thread of page) {
        const id = thread.getId()
        found.set(id, [...(found.get(id) || []), tagRule])
      }
      if (page.length < size) break
    }
  }
  return found
}

/** Whether a classification rule finds the thread but its label is missing. */
function retentionLacksLabel(ctx, thread) {
  const rules = ctx.stillFinding.get(thread.getId()) || []
  const names = rules.length > 0 ? thread.getLabels() : []
  return rules.some(
    (rule) =>
      !names.some((label) =>
        retentionSameLabel(label.getName(), rule.taxonomyLabel)
      )
  )
}

/** Turns a page of results into candidates, each with its decision. */
function retentionDecidePage(ctx, search, threads) {
  const held =
    search.isHeld && ctx.run && !ctx.settings.trashEnabled
      ? retentionHeldMessages(ctx, threads)
      : new Map()
  const unlabelled = search.tagRule ? new Set() : retentionUnlabelled(ctx)
  const withRule = (rules, rule) =>
    rule ? [...new Set([...rules, rule])] : rules
  return threads.map((thread) => {
    const id = thread.getId()
    // A preview remembers what earlier searches found, to show the sum of it.
    const known = ctx.candidates.get(id) || retentionPlannedRules(ctx, id)
    const candidate = {
      thread,
      tagRules: withRule(known.tagRules, search.tagRule),
      foundRules: withRule(known.foundRules, search.rule),
      isHeld: search.isHeld || known.isHeld,
      heldMessages: held.get(id) || known.heldMessages,
    }
    if (ctx.settings.dryRun) ctx.candidates.set(id, candidate)
    try {
      const isChecked = ctx.isSafe && !ctx.settings.dryRun && !search.tagRule
      if (
        unlabelled.has(id) ||
        (isChecked && retentionLacksLabel(ctx, thread))
      ) {
        const reason = 'It could not get all its labels yet'
        return { id, candidate, decision: { edit: {}, action: 'None', reason } }
      }
      return { id, candidate, decision: retentionDecide(ctx, candidate) }
    } catch (error) {
      const reason = 'The thread cannot be read: ' + safetyErrorText(error)
      ctx.logger.log('[retention] Left ' + id + ' alone. ' + reason)
      const decision = { edit: {}, action: 'None', reason }
      return { id, candidate, decision, isUnread: true }
    }
  })
}

function retentionPlanPage(ctx, search, threads) {
  const items = retentionDecidePage(ctx, search, threads).map(
    ({ id, candidate, decision }) => ({
      type: 'thread',
      id,
      ...decision,
      fingerprint: [
        id,
        retentionNewestId(candidate.thread),
        retentionRuleKeys(ctx, candidate),
      ].join(':'),
      rulesHash: ctx.cursor.rules,
    })
  )
  if (!safetyPlanItems(ctx.run, items).ok) {
    ctx.stopped = 'the plan could not be written'
    ctx.failure = 'sheet-error'
  }
  // A preview changes nothing, so the search finds all of them again.
  return threads
}

/** The ID of the last message, or '' if the thread cannot be read. */
function retentionNewestId(thread) {
  try {
    const messages = thread.getMessages()
    return messages[messages.length - 1].getId()
  } catch {
    return ''
  }
}

/** Makes changes without a journal, as an existing install always did. */
function retentionApplyUnrecorded(ctx, items) {
  return items.map(({ id, apply }) => {
    if (safetyIsPaused(ctx.install)) return { id, status: 'skipped' }
    try {
      apply()
      return { id, status: 'done' }
    } catch (error) {
      ctx.logger.log(
        '[retention] Could not change ' + id + ': ' + safetyErrorText(error)
      )
      return { id, status: 'failed' }
    }
  })
}

function retentionChangePage(ctx, search, threads) {
  const decided = retentionDecidePage(ctx, search, threads)
  const items = decided
    .filter(({ decision }) => Object.keys(decision.edit).length > 0)
    .map(({ id, candidate, decision }) => ({
      type: 'thread',
      id,
      ...decision,
      apply: () => retentionApply(ctx, candidate, decision),
    }))
  const results = ctx.run
    ? safetyApplyChanges(ctx.run, items)
    : retentionApplyUnrecorded(ctx, items)
  const isGone = ({ edit }, i) => {
    if (results[i].status !== 'done') return false
    if (edit.trash || search.tagRule) return true
    if (search.isHeld) return Boolean(edit.removeLabels)
    if (edit.addLabels) return true
    return /\b(in|is):inbox\b/i.test(search.query)
  }
  const gone = new Set(items.filter(isGone).map(({ id }) => id))
  if (search.tagRule) {
    const missed = [
      ...decided.filter(({ isUnread }) => isUnread),
      ...results.filter(({ status }) => status !== 'done'),
    ]
    retentionNoteUnlabelled(
      ctx,
      search,
      missed.map(({ id }) => id)
    )
  }
  const done = results.filter(({ status }) => status === 'done').length
  if (done > 0) {
    ctx.logger.log(
      '[retention] Changed ' + done + ' threads for: ' + search.query
    )
  }
  return threads.filter((thread) => !gone.has(thread.getId()))
}

// --- Daily caps and the saved position -------------------------------------

/** Today's counters. Null, with a log entry, if they cannot be read. */
function retentionReadCounters(install) {
  const date = new Date(Date.now())
  const pad = (number) => String(number).padStart(2, '0')
  // Apps Script uses the time zone of the script here.
  const day = [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
  ].join('-')
  const saved =
    install.services.PropertiesService.getScriptProperties().getProperty(
      'SAFETY_DAILY_COUNTERS'
    )
  const fresh = { day, geminiRequests: 0, items: 0, dryRunMs: 0 }
  if (!saved) return fresh
  try {
    const counters = JSON.parse(saved)
    if (counters.day !== day) return fresh
    if (Number.isFinite(counters.items) && Number.isFinite(counters.dryRunMs)) {
      return counters
    }
  } catch {
    // Reported below.
  }
  install.services.Logger.log(
    '[safety] Nothing was done: the Script Property SAFETY_DAILY_COUNTERS ' +
      'cannot be read. Delete it to start the count again.'
  )
  return null
}

function retentionSaveJson(install, key, value) {
  install.services.PropertiesService.getScriptProperties().setProperty(
    key,
    JSON.stringify(value)
  )
}

/** A short fingerprint of everything that shapes the decisions. */
function retentionRulesHash(config, settings) {
  const text = JSON.stringify([
    config.classificationRules,
    config.executionRules,
    settings,
  ])
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0
  }
  return hash.toString(16)
}

/** Where the last run stopped. Other rules or settings start from the top. */
function retentionReadCursor(install, rules) {
  const saved =
    install.services.PropertiesService.getScriptProperties().getProperty(
      'SAFETY_DRY_RUN_CURSOR'
    )
  const fresh = { rules, offsets: {}, lastKept: {}, unlabelled: {} }
  try {
    const cursor = JSON.parse(saved)[retentionEntryPoint]
    if (cursor.rules === rules) return { ...fresh, ...cursor }
  } catch {
    // None yet, or not readable: start from the top.
  }
  return fresh
}

// --- Runs ------------------------------------------------------------------

/** Whether the install uses none of the settings, so that nothing may change. */
function retentionIsUnchanged(install, { mode, settings }) {
  const properties =
    install.services.PropertiesService.getScriptProperties().getProperties()
  return (
    mode === 'legacy' &&
    !retentionTool.settings.some((key) =>
      safetyRawSetting(key, properties, install.startingSettings)
    ) &&
    !settings.dryRun
  )
}

/** One run exactly as it was before the safety contract, except for a pause. */
function retentionRunUnchanged(install, { config, classify, execute }) {
  const forEachRule = (rules, action) => {
    for (const rule of rules) {
      if (safetyIsPaused(install)) return
      action([rule])
    }
  }
  forEachRule(config.classificationRules, classify)
  forEachRule(config.executionRules, execute)
}

/** Searches, decides and then plans or changes. */
function retentionProcess(ctx) {
  const tagSearches = retentionTagSearches(ctx.config)
  if (ctx.settings.dryRun) {
    const outOfDate = safetyMarkPlanOutOfDate(ctx.run, ctx.cursor.rules)
    if (outOfDate > 0) {
      ctx.logger.log(
        '[retention] ' +
          outOfDate +
          ' rows in Plan are out of date. Runs ' +
          'refresh the ones a rule still finds.'
      )
    }
    ctx.planned = safetyReadFingerprints(ctx.run, ctx.cursor.rules)
    if (!ctx.planned) {
      ctx.failure = 'sheet-error'
      return
    }
    const all = [...tagSearches, ...retentionActionSearches(ctx)]
    retentionScan(ctx, all, (...page) => retentionPlanPage(ctx, ...page))
    return
  }
  const change = (...page) => retentionChangePage(ctx, ...page)
  if (ctx.isSafe) {
    // Another rule may still mark a thread as permanent, so nothing is archived
    // or trashed until every new thread has its labels.
    if (!retentionScan(ctx, tagSearches, change)) return
    const { size } = retentionUnlabelled(ctx)
    if (size > 0) {
      const isTooMany = size > retentionUnlabelledLimit
      ctx.logger.log(
        '[retention] Some threads could not get all labels. Until they have ' +
          'them, ' +
          (isTooMany ? 'nothing is' : 'they are not') +
          ' archived or trashed. The next runs try again.'
      )
      if (isTooMany) return
    }
    ctx.stillFinding = retentionRulesStillFinding(ctx)
    if (!ctx.stillFinding) return
  } else {
    ctx.classify(ctx.config.classificationRules)
  }
  retentionScan(ctx, retentionActionSearches(ctx), change)
}

/** Why a run that needs the review Sheet cannot start, or null. */
function retentionSheetProblem(project, install, isSafe) {
  if (!project.sheetServices) {
    project.logger.log(
      '[safety] Nothing was changed: this project has no safety-sheet.gs. ' +
        (isSafe
          ? 'Add that file (see "New install or opting in" in the README). If ' +
            'you used this tool before it had a preview, you can instead set ' +
            'the Script Property SAFETY_DEFAULTS to legacy to work as before.'
          : 'DRY_RUN needs it. Add the file and run optIn().')
    )
    return 'no-sheet-file'
  }
  if (!install.services.Gmail) {
    project.logger.log(
      '[safety] Nothing was changed: the Gmail advanced service is off. Use ' +
        'the appsscript.json for new installs (see the README).'
    )
    return 'no-gmail-service'
  }
  return null
}

/** A run with any part of the contract in use. Holds the script lock. */
function retentionRunSafely(project, install, { mode, settings }) {
  const { config, gmailApp, logger, classify } = project
  const startedAt = Date.now()
  const isSafe = mode === 'safe'
  const usesSheet = isSafe || settings.dryRun
  const ctx = {
    install,
    config,
    settings,
    gmailApp,
    logger,
    classify,
    isSafe,
    now: startedAt,
    deadline: startedAt + retentionTimeLimitMs,
    budget: Infinity,
    looked: 0,
    actionsPerRule: isSafe ? Infinity : retentionLegacyActionsPerRule,
    cursor: retentionReadCursor(install, retentionRulesHash(config, settings)),
    candidates: new Map(),
    planned: null,
    stillFinding: null,
    unreadableRules: new Set(),
    run: null,
    stopped: null,
    failure: null,
  }
  const saveCursor = () =>
    retentionSaveJson(install, 'SAFETY_DRY_RUN_CURSOR', {
      [retentionEntryPoint]: ctx.cursor,
    })
  if (!usesSheet) {
    retentionProcess(ctx)
    saveCursor()
    return null
  }

  const problem = retentionSheetProblem(project, install, isSafe)
  if (problem) return problem
  const counters = retentionReadCounters(install)
  if (!counters) return 'daily-cap'
  const itemsLeft = retentionItemsPerDay - counters.items
  if (
    itemsLeft <= 0 ||
    (settings.dryRun && !safetyDryRunMayStart(counters.dryRunMs))
  ) {
    logger.log('[safety] The daily limit is reached. Runs continue tomorrow.')
    return 'daily-cap'
  }
  ctx.budget = Math.min(retentionItemsPerRun, itemsLeft)

  // A run that is killed counts in full, so it is counted before it starts.
  const count = (items, dryRunMs) =>
    retentionSaveJson(install, 'SAFETY_DAILY_COUNTERS', {
      ...counters,
      items: counters.items + items,
      dryRunMs: counters.dryRunMs + (settings.dryRun ? dryRunMs : 0),
    })
  count(ctx.budget, safetyDryRunClaimMs)
  try {
    const opened = safetyOpenRun(install, {
      functionName: retentionEntryPoint,
      settings,
    })
    if (!opened.ok) return opened.reason
    ctx.run = opened.run
    try {
      retentionProcess(ctx)
    } finally {
      saveCursor()
      safetyCloseRun(ctx.run)
    }
    logger.log(
      '[retention] Looked at ' +
        ctx.looked +
        ' threads. ' +
        (settings.dryRun
          ? 'This was a preview: nothing was changed. See the Plan tab of '
          : 'The changes are in the Journal tab of ') +
        '"OrganizerBot Review - ' +
        retentionTool.name +
        '" in your Google Drive.'
    )
    return ctx.failure
  } finally {
    count(ctx.looked, Date.now() - startedAt)
  }
}

/** One run of the tool, for runGmailRetentionAutomation(). */
function runRetentionTool(project) {
  const { gmailApp, logger } = project
  const install = retentionInstall(project)
  const started = safetyStartRun(install)
  const { mode, settings } = started
  if (!started.ok) return { ok: false, reason: started.reason, mode }

  let reason = null
  const lock = install.services.LockService.getScriptLock()
  const locked = safetyWithLock(lock, safetyScriptLockWaitMs, () => {
    if (safetyIsPaused(install)) {
      logger.log('[safety] Nothing was done: the tool is paused.')
      reason = 'paused'
      return
    }
    if (settings.protectedLabels.length > 0) {
      safetyUnmatchedLabels(settings, gmailApp, logger)
    }
    if (retentionIsUnchanged(install, started)) {
      retentionRunUnchanged(install, project)
    } else {
      reason = retentionRunSafely(project, install, started)
    }
  })
  if (!locked) {
    logger.log('[safety] Nothing was done: another run is still in progress.')
    reason = 'locked'
  }
  return { ok: reason === null, reason, mode }
}

/** Creates the hourly trigger, for createHourlyTrigger(). */
function createRetentionTrigger(project) {
  const install = retentionInstall(project)
  // Before the trigger exists, or a new install would look like an old one.
  const { ok, reason } = safetyStartRun(install)
  if (!ok) return { ok, reason }
  createAndManageTrigger(
    install.services.ScriptApp,
    project.logger,
    retentionEntryPoint
  )
  safetyRecordInstall(install, retentionTool.triggers)
  return { ok: true, reason: null }
}

/** Takes back what a live run changed, for undoRun(). */
function undoRetentionRun(project, runId) {
  if (!project.sheetServices) {
    project.logger.log(
      '[safety] Nothing was undone: this project has no safety-sheet.gs, so ' +
        'its runs were not recorded.'
    )
    return { ok: false, reason: 'no-sheet-file' }
  }
  return safetyUndoRun(retentionInstall(project), runId)
}

// Node.js/Jest only: `module` is undefined in Apps Script.
if (typeof module !== 'undefined' && module.exports) {
  // Apps Script puts the functions of these files in the same scope.
  Object.assign(
    globalThis,
    require('../../safety/index'),
    require('../../safety/sheet')
  )
  module.exports = {
    classifyAndTagThreads,
    executeRetentionRules,
    getOrCreateLabel,
    createAndManageTrigger,
    processRulesForThreads,
    retentionLogicContractVersion,
    retentionInstall,
    retentionCutoff,
    runRetentionTool,
    createRetentionTrigger,
    undoRetentionRun,
  }
}
