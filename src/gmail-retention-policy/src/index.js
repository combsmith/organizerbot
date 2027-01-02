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
// Gmail needs a moment before a search finds a message that has just arrived.
const retentionSettleMs = 10 * 60 * 1000
// A date in a search starts up to 14 hours earlier than in UTC.
const retentionDateMarginMs = 14 * 60 * 60 * 1000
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

/**
 * A date as Gmail search takes it: 2020/2/3, 2020-2-3 or seconds. Or null. A day
 * counts from its earliest start in any time zone, so no newer mail is touched.
 */
function retentionDate(text) {
  if (/^\d{9,}$/.test(text)) return Number(text) * 1000
  const match = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/.exec(text)
  if (!match) return null
  const [year, month, day] = match.slice(1).map(Number)
  const date = new Date(Date.UTC(year, month - 1, day))
  const isReal = date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  return isReal ? date.getTime() - retentionDateMarginMs : null
}

// Searches that were read before. A run needs each of them for every thread.
const retentionSearches = new Map()

/** See retentionParseSearch(). */
function retentionReadSearch(query) {
  const text = String(query)
  if (!retentionSearches.has(text)) {
    retentionSearches.set(text, retentionParseSearch(text))
  }
  return retentionSearches.get(text)
}

/**
 * Reads a search into a tree, or returns null if it cannot be read for certain.
 * A node is one of
 *
 *   { all: nodes }    every part must hold
 *   { any: nodes }    one part is enough: OR, or a group in { }
 *   { not: node }     a "-" in front
 *   { operator, value, isQuoted }   one condition, such as label:News
 *
 * As in Gmail, OR binds tighter than a space, and an operator in front of a group
 * counts for each word in it: label:(a OR b).
 */
function retentionParseSearch(text) {
  if ((text.match(/"/g) || []).length % 2 === 1) return null
  const words = text.match(/[(){}]|(?:[^\s"(){}]|"[^"]*")+/g) || []
  let position = 0

  const readWord = (word, outer) => {
    const [, minus, name, value] = /^(-?)(?:([a-z_]+):)?(.*)$/is.exec(word)
    const operator = name ? name.toLowerCase() : outer
    let node
    if (/^[({]$/.test(words[position]) && value === '') {
      node = readGroup(words[position++] === '(' ? ')' : '}', operator)
    } else if (value !== '') {
      node = {
        operator,
        value: value.replace(/"/g, ''),
        isQuoted: value.startsWith('"'),
      }
    }
    return node && minus ? { not: node } : node || null
  }
  const readGroup = (end, operator) => {
    const parts = []
    let isAfterOr = false
    while (words[position] !== end) {
      const word = words[position++]
      // Gmail does not document these, so what they do is not certain.
      if (!word || /^([)}|]|or|Or|NOT|AROUND)$/.test(word)) return null
      if (word === 'AND') continue
      if (word === 'OR') {
        if (parts.length === 0 || isAfterOr) return null
        isAfterOr = true
        continue
      }
      if (/^[({]$/.test(word)) position--
      const node = readWord(/^[({]$/.test(word) ? '' : word, operator)
      if (!node) return null
      if (isAfterOr) parts[parts.length - 1].push(node)
      else parts.push([node])
      isAfterOr = false
    }
    position++
    if (parts.length === 0 || isAfterOr) return null
    if (end === '}') return { any: parts.flat() }
    return { all: parts.map((p) => (p.length > 1 ? { any: p } : p[0])) }
  }
  return readGroup(undefined, '')
}

/**
 * Every condition of a search that was read. `isExcluded` is true for one that
 * must not hold. `isInNot` is true for one inside a group with a "-" in front.
 */
function retentionTerms(node, isExcluded = false, isInNot = false) {
  if (!node) return []
  if (node.not) {
    const isGroup = !node.not.operator && !('value' in node.not)
    return retentionTerms(node.not, !isExcluded, isInNot || isGroup)
  }
  const parts = node.all || node.any
  return parts
    ? parts.flatMap((part) => retentionTerms(part, isExcluded, isInNot))
    : [{ ...node, isExcluded, isInNot }]
}

const retentionAgeOperator =
  /^(older_than|newer_than|older|before|newer|after)$/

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
  const search = retentionReadSearch(rule.query)
  const cutoffs = search ? [] : [null]
  for (const term of retentionTerms(search)) {
    const { operator, value, isExcluded, isInNot, isQuoted } = term
    if (!retentionAgeOperator.test(operator)) {
      // An age stuck to another word, as in "label:News,older_than:30d".
      const isHidden = /(older|newer|before|after)(_than)?:/i.test(value)
      if (isHidden && !isQuoted) cutoffs.push(null)
      continue
    }
    // "Not" in front of a group turns the meaning of the ages in it around.
    if (isInNot) cutoffs.push(null)
    if (/^(older|before)/.test(operator) === isExcluded) continue
    const text = value.toLowerCase()
    const duration = retentionDuration(text)
    if (!operator.endsWith('_than')) cutoffs.push(retentionDate(text))
    else cutoffs.push(duration === null ? null : now - duration)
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

/** In quotes, Gmail finds no label whose name has one of these. */
function retentionFailsInQuotes(name) {
  return /[()[\]{},:+]/.test(name)
}

/** How Gmail search sees a label name. */
function retentionSpelling(name) {
  return retentionLabelTerm(name).replace(/\//g, '-').toLowerCase()
}

/** Whether Gmail search finds both labels with the same term. */
function retentionSameLabel(a, b) {
  return retentionSpelling(a) === retentionSpelling(b)
}

const retentionHasLabel = (names, name) =>
  names.some((other) => retentionSameLabel(other, name))

const retentionAnyLabelTerm = ({ operator, value }) =>
  operator === 'has' && /^(no)?userlabels$/i.test(value)

/** Whether a condition names a label of the owner, not one of Gmail's own. */
function retentionIsLabelTerm({ operator, value }) {
  const gmails =
    /^(\^.*|inbox|trash|spam|starred|unread|read|important|sent|drafts?|chats?|snoozed|muted|scheduled|archive|anywhere|all)$/i
  return /^(label|in)$/.test(operator) && !gmails.test(value)
}

/**
 * Whether the search of a rule asks for one of these labels, or leaves one out
 * if `isExcluded` is true. In a pattern such as Retention/* the text in front of
 * the star counts. `onlyPatterns` looks at nothing else. has:userlabels asks for
 * every label, and has:nouserlabels leaves every label out.
 */
function retentionMentions(rule, names, { isExcluded, onlyPatterns = false }) {
  return retentionTerms(retentionReadSearch(rule.query)).some((term) => {
    if (retentionAnyLabelTerm(term)) {
      const isNone = /^no/i.test(term.value)
      return (
        !onlyPatterns &&
        (term.isExcluded !== isNone) === isExcluded &&
        names.some((name) => name !== retentionHoldLabel)
      )
    }
    const [start, ...rest] = retentionSpelling(term.value).split('*')
    const isPattern = rest.length > 0
    return (
      term.isExcluded === isExcluded &&
      retentionIsLabelTerm(term) &&
      (isPattern || !onlyPatterns) &&
      names.some((name) =>
        isPattern
          ? retentionSpelling(name).startsWith(start)
          : retentionSpelling(name) === start
      )
    )
  })
}

/**
 * Whether a whole thread meets a rule's search, as 'yes', 'no' or 'unknown'.
 * Gmail looks at one message at a time, and cannot search for a label that a
 * preview has not added, so the conditions this can read are checked here.
 *
 * On a safe install a label the search leaves out counts for the whole thread,
 * wherever it stands in the search. `state` is { labels, added, inInbox, oldest,
 * newest, count }: names of labels, the ones of them that this run adds to every
 * message, the dates, and the number of messages. With `isAnyAge` an age counts
 * for single messages, as in Gmail.
 */
function retentionRuleMatch(ctx, rule, state) {
  const search = retentionReadSearch(rule.query)
  if (!search) return 'unknown'
  const { labels, added, inInbox, oldest, newest, count } = state
  if (ctx.isSafe && retentionMentions(rule, labels, { isExcluded: true })) {
    return 'no'
  }
  // How many messages meet a condition: 'all', 'some', 'none', or null.
  const some = count > 1 ? 'some' : 'all'
  const check = (term, isExcluded) => {
    const { operator, value, isQuoted } = term
    if (retentionIsLabelTerm(term)) {
      if (value.includes('*')) return null
      if (isQuoted && retentionFailsInQuotes(value)) return 'none'
      if (retentionHasLabel(added, value)) return 'all'
      return retentionHasLabel(labels, value) ? some : 'none'
    }
    if (/^(in|is|label)$/.test(operator) && /^inbox$/i.test(value)) {
      return inInbox ? some : 'none'
    }
    if (retentionAnyLabelTerm(term)) {
      const own = labels.filter((name) => name !== retentionHoldLabel)
      const isFor = !/^no/i.test(value)
      if (own.length === 0) return isFor ? 'none' : 'all'
      if (own.some((name) => added.includes(name)))
        return isFor ? 'all' : 'none'
      if (ctx.isSafe || count === 1) return isFor ? some : 'none'
      return null
    }
    if (!retentionAgeOperator.test(operator)) return null
    const isOld = /^(older|before)/.test(operator)
    if (isOld === isExcluded) return null
    // A safe install checks the age of the whole thread instead.
    if (ctx.isSafe && !state.isAnyAge) return isOld ? 'all' : 'none'
    const query = (isOld ? '' : '-') + operator + ':' + value
    const { cutoff } = retentionCutoff({ query }, ctx.now)
    if (cutoff === null) return null
    // How long a month is for Gmail, or when a day starts, is not certain.
    const slack = Math.max(24 * 60 * 60 * 1000, (ctx.now - cutoff) / 10)
    const isNear = (date) => date >= cutoff && date < cutoff + slack
    if (!/^\d+[dh]$/.test(value) && (isNear(oldest) || isNear(newest))) {
      return null
    }
    const isAll = newest < cutoff
    const isAny = oldest < cutoff
    if (isOld) return isAll ? 'all' : isAny ? 'some' : 'none'
    return isAll ? 'none' : isAny ? 'some' : 'all'
  }
  const howMany = (node, isExcluded) => {
    if (node.not) {
      const result = howMany(node.not, !isExcluded)
      if (result === 'some') return ctx.isSafe ? 'none' : null
      return { all: 'none', none: 'all' }[result] || null
    }
    if (!node.all && !node.any) return check(node, isExcluded)
    const results = (node.all || node.any).map((n) => howMany(n, isExcluded))
    const has = (result) => results.includes(result)
    if (node.any) {
      if (has('all')) return 'all'
      if (has('some')) return 'some'
      return has(null) ? null : 'none'
    }
    if (has('none')) return 'none'
    // Two conditions may hold for different messages, which Gmail does not find.
    const isSplit = results.filter((result) => result === 'some').length > 1
    if (has(null) || isSplit) return null
    return has('some') ? 'some' : 'all'
  }
  const result = howMany(search, false)
  if (result === null) return 'unknown'
  return result === 'none' ? 'no' : 'yes'
}

// --- Classification rules that depend on each other ------------------------

/** The names of the labels a classification rule gives. */
const retentionGives = (rule) => [rule.retentionTag, rule.taxonomyLabel]

/** Whether a rule may ask for a label of another one. True if it is unreadable. */
function retentionAsksFor(rule, other) {
  return (
    rule !== other &&
    (!retentionReadSearch(rule.query) ||
      retentionMentions(rule, retentionGives(other), { isExcluded: false }))
  )
}

/** Whether the search of a rule looks at a label that the other rule gives. */
function retentionDependsOn(rule, other) {
  return (
    retentionAsksFor(rule, other) ||
    (rule !== other &&
      retentionMentions(rule, retentionGives(other), { isExcluded: true }))
  )
}

/** The rules whose labels decide whether this one applies, also in a chain. */
function retentionAllBefore({ config }, rule) {
  const before = new Set()
  const add = (next) => {
    for (const other of config.classificationRules) {
      if (before.has(other) || !retentionDependsOn(next, other)) continue
      before.add(other)
      add(other)
    }
  }
  add(rule)
  return before
}

/** Whether two rules give the same taxonomy label with different tags. */
function retentionAreSharing(rule, other) {
  return (
    retentionSameLabel(other.taxonomyLabel, rule.taxonomyLabel) &&
    !retentionSameLabel(other.retentionTag, rule.retentionTag)
  )
}

/** Whether another rule gives the same taxonomy label with another tag. */
function retentionSharesLabel({ config }, rule) {
  return config.classificationRules.some((other) =>
    retentionAreSharing(rule, other)
  )
}

/**
 * The classification rules in the order they take effect. On a safe install the
 * ones that look at labels of other rules come last, so that the result does not
 * depend on how far each search got.
 */
function retentionTagOrder(ctx) {
  return retentionTagWaves(ctx).flat()
}

/**
 * The classification rules in groups that take effect one after the other. A
 * rule comes after every rule whose labels its search looks at, also through a
 * chain of rules. Rules in a cycle cannot be ordered, so each of them comes last
 * and alone, in the order of the config.
 */
function retentionTagWaves({ config, isSafe }) {
  const rules = config.classificationRules
  if (!isSafe) return [rules]
  const waves = []
  let left = rules
  while (left.length > 0) {
    const wave = left.filter(
      (rule) => !left.some((other) => retentionDependsOn(rule, other))
    )
    if (wave.length === 0) break
    waves.push(wave)
    left = left.filter((rule) => !wave.includes(rule))
  }
  // Rules in a cycle cannot be ordered, but a rule that depends on a cycle goes
  // after it, not in config order.
  const rest = []
  while (left.length > 0) {
    const next =
      left.find((rule) =>
        left.every(
          (other) =>
            !retentionDependsOn(rule, other) || retentionDependsOn(other, rule)
        )
      ) || left[0]
    rest.push([next])
    left = left.filter((rule) => rule !== next)
  }
  return [...waves, ...rest]
}

/**
 * The rules whose searches must be known together before a thread gets a label.
 * After the first of two rules with the same taxonomy label has given it, the
 * search of the second no longer finds the thread.
 */
function retentionLinkedRules(ctx) {
  const rules = ctx.config.classificationRules
  const sharing = rules.filter((rule) => retentionSharesLabel(ctx, rule))
  const before = sharing.flatMap((rule) => [...retentionAllBefore(ctx, rule)])
  return rules.filter((rule) => [...sharing, ...before].includes(rule))
}

/**
 * Takes out the rules that have to wait for a later run: they would give their
 * taxonomy label before it is clear whether a rule that shares it applies too,
 * and that rule would never find the thread again. `unclear` are the rules that
 * look for a label of this run, which only the next run can search for.
 */
function retentionWithoutEarly(ctx, rules, unclear, recent) {
  if (unclear.length === 0) return rules
  const early = new Set()
  for (const late of ctx.config.classificationRules) {
    const before = retentionAllBefore(ctx, late)
    const isUnclear = unclear.some((rule) => rule === late || before.has(rule))
    const isShared = rules.some((rule) => retentionAreSharing(rule, late))
    const giving = rules.filter((rule) =>
      retentionSameLabel(rule.taxonomyLabel, late.taxonomyLabel)
    )
    // If it looks for a label of theirs, waiting would not end.
    if (!isUnclear || !isShared || giving.some((r) => before.has(r))) continue
    giving.forEach((rule) => early.add(rule))
  }
  const left = rules.filter((rule) => !early.has(rule))
  // A thread that gets no label at all in this run would wait for ever.
  return left.length > 0 || recent.length > 0 ? left : rules
}

/** Whether a rule leaves out labels by a pattern such as -label:Retention/*. */
function retentionLeavesOutPattern(rule, names) {
  return retentionMentions(rule, names, {
    isExcluded: true,
    onlyPatterns: true,
  })
}

/**
 * Of the classification rules whose search finds a thread, the ones that did not
 * give it their labels yet. While there is one, nothing may archive or trash the
 * thread, as the missing label may be the one that keeps it.
 */
function retentionOpenRules(ctx, rules, names, given = []) {
  return rules.filter((rule) => {
    // Its search does not find the thread any more once it has these labels.
    if (retentionMentions(rule, given, { isExcluded: true })) return false
    if (retentionLeavesOutPattern(rule, names)) return false
    if (!retentionHasLabel(names, rule.taxonomyLabel)) return true
    // The rule it shares the label with may have given it.
    return (
      retentionSharesLabel(ctx, rule) &&
      !retentionHasLabel(names, rule.retentionTag)
    )
  })
}

/**
 * The labels that the classification rules add to a thread, tags first: as long
 * as the taxonomy label is missing, the searches find the thread again. `recent`
 * are the labels this run gave the thread before, which a search may not know.
 */
function retentionNewLabels(ctx, tagRules, labels, makeState, recent) {
  const tags = []
  const taxonomy = []
  const rules = []
  const unclear = []
  const notes = new Set()
  const note = (rule, text) =>
    notes.add('The rule for ' + rule.taxonomyLabel + ' ' + text)

  // One message that is old enough is enough for these rules.
  const stateWith = (added) => ({ ...makeState(added), isAnyAge: true })

  /** Whether the rule applies to the thread as it is with the labels so far. */
  const applies = (rule) => {
    const given = [...tags, ...taxonomy]
    // An existing install adds them all again, also to messages that lack them.
    const added = ctx.isSafe
      ? given.filter((name) => !retentionHasLabel(labels, name))
      : given
    const isFound = tagRules.includes(rule)
    // A thread with the taxonomy label was sorted before. If it has another
    // Retention label by now, the owner chose that. An existing install sorts it
    // again as soon as one message lacks the label.
    const isSorted = retentionHasLabel(labels, rule.taxonomyLabel)
    if (isSorted && ctx.isSafe) return false
    if (!retentionReadSearch(rule.query) && added.length > 0) {
      note(
        rule,
        'has a search that cannot be read. It may look at the labels added ' +
          'here, so the result may differ'
      )
    }
    if (!isFound) {
      if (!retentionMentions(rule, added, { isExcluded: false })) {
        const isLate =
          retentionMentions(rule, recent, { isExcluded: false }) &&
          retentionRuleMatch(ctx, rule, stateWith(added)) !== 'no'
        if (isLate) unclear.push(rule)
        return false
      }
      const match = retentionRuleMatch(ctx, rule, stateWith(added))
      if (match === 'no') return false
      if (match === 'unknown' || isSorted) {
        unclear.push(rule)
        note(
          rule,
          'looks for a label that is not added yet, so it may apply too and ' +
            'the result may differ'
        )
        return false
      }
    }
    // Whether Gmail knows patterns is not certain, so a safe install checks them.
    if (retentionLeavesOutPattern(rule, [...labels, ...added])) {
      if (ctx.isSafe) return false
      note(
        rule,
        'leaves out labels by a pattern, which Gmail may not know, so the ' +
          'result may differ'
      )
    }
    // The labels added so far are on every message, so its search stops finding
    // the thread.
    if (retentionMentions(rule, added, { isExcluded: true })) return false
    const isTaken =
      !ctx.isSafe &&
      !retentionFailsInQuotes(rule.taxonomyLabel) &&
      retentionHasLabel(added, rule.taxonomyLabel)
    // An existing install gives only the labels of the rule that comes first.
    if (isTaken && !retentionHasLabel(added, rule.retentionTag)) {
      note(
        rule,
        'shares its label with another one. Only the first that finds the ' +
          'thread applies, so the result may differ'
      )
    }
    return !isTaken
  }

  let count
  do {
    count = rules.length
    for (const rule of ctx.tagOrder) {
      if (rules.includes(rule) || !applies(rule)) continue
      rules.push(rule)
      tags.push(rule.retentionTag)
      taxonomy.push(rule.taxonomyLabel)
    }
    // On a safe install, a rule that asks for a label waits until it is there.
  } while (ctx.isSafe && rules.length > count)
  const isLive = ctx.isSafe && !ctx.settings.dryRun
  const ready = isLive
    ? retentionWithoutEarly(ctx, rules, unclear, recent)
    : rules
  const namesOf = (key) => ready.map((rule) => rule[key])
  return {
    given: [
      ...new Set([...namesOf('retentionTag'), ...namesOf('taxonomyLabel')]),
    ],
    rules: ready,
    notes: [...notes],
  }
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
  const { settings, config } = ctx
  const { thread, tagRules, foundRules, heldMessages } = candidate
  const labels = thread.getLabels().map((label) => label.getName())
  const hasLabel = (name) =>
    labels.some((label) => label.toLowerCase() === name.toLowerCase())
  const messages = thread.getMessages()
  const dates = messages.map((message) => message.getDate().getTime())
  const newest = Math.max(...dates)

  const oldest = Math.min(...dates)
  const makeState = (given, names = labels) => ({
    labels: [...names, ...given],
    added: given,
    inInbox: thread.isInInbox(),
    oldest,
    newest,
    count: messages.length,
  })
  const recent = ctx.newLabels.get(thread.getId()) || []
  const newLabels = retentionNewLabels(ctx, tagRules, labels, makeState, recent)
  const added = newLabels.given.filter((name) => !hasLabel(name))
  // An existing install adds them all again, also to messages that lack them.
  const given = ctx.isSafe ? added : newLabels.given
  const labelsAfter = [...labels, ...added]
  const state = makeState(given)
  const openRules = retentionOpenRules(ctx, tagRules, labelsAfter, given)
  // The thread as it is once the labels are added, for the protection check.
  const view = {
    getMessages: () => messages,
    getLabels: () => labelsAfter.map((name) => ({ getName: () => name })),
  }
  const ask = (action, labelName) =>
    safetyMayAct({ action, settings, thread: view, labelName }).whenLive

  const edit = {}
  const steps = []
  const reasons = newLabels.rules.map((rule) => 'Search: ' + rule.query)
  const notes = newLabels.notes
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
    const isChanged = given.length > 0 || Boolean(edit.archive)
    const match = retentionRuleMatch(ctx, rule, {
      ...state,
      inInbox: state.inInbox && !edit.archive,
    })
    // Whether its search finds the thread only after the steps before it. Only a
    // preview has to work that out: a live run searches again.
    const isForAddedLabel =
      settings.dryRun &&
      isChanged &&
      match !== 'no' &&
      (match !== retentionRuleMatch(ctx, rule, makeState([])) ||
        (match === 'unknown' &&
          (Boolean(edit.archive) ||
            retentionMentions(rule, given, { isExcluded: false }))))
    if (!isFound && !isForAddedLabel && !reviewsHold) return
    if (ctx.isSafe && !retentionReadSearch(rule.query)) {
      isUnclear = true
      reasons.push(rule.tag + ': its search cannot be read')
      retentionWarnOnce(
        ctx,
        rule,
        'The rule for ' +
          rule.tag +
          ' does nothing, because its search cannot be read. Use only ' +
          'conditions, "-", OR, ( ) and { } in it.'
      )
      return
    }
    if (match === 'no' && (ctx.isSafe || !isFound || isChanged)) {
      if (isFound) {
        reasons.push(rule.tag + ': its search does not fit the whole thread')
      }
      return
    }
    if (ctx.isSafe) {
      const { readable, cutoff } = retentionCutoff(rule, ctx.now)
      if (!readable) {
        reasons.push(rule.tag + ': its age cannot be read')
        retentionWarnOnce(
          ctx,
          rule,
          'The rule for ' +
            rule.tag +
            ' does nothing, because the age in it cannot be read. Add ' +
            "olderThan: '30d' (or another age) to the rule in config.gs."
        )
        return
      }
      if (cutoff !== null && !(newest < cutoff)) {
        reasons.push(rule.tag + ': the newest message is not old enough')
        return
      }
    }
    if (match === 'unknown' && !isFound && !isForAddedLabel) {
      isUnclear = true
      return
    }
    // On an existing install, its search may stop finding the thread.
    const mayStop =
      !ctx.isSafe &&
      isChanged &&
      (Boolean(edit.archive) ||
        retentionMentions(rule, given, { isExcluded: true }))
    if (match === 'unknown' && (!isFound || mayStop)) {
      notes.push(
        'The search of ' +
          rule.tag +
          ' has parts that can be checked only after the steps before it, so ' +
          'it may not apply'
      )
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
  const isBlocked = ctx.isSafe && openRules.length > 0
  if (isBlocked && settings.dryRun) reasons.push(retentionOpenText(openRules))
  if (!isWaiting && !onlyLabels && !isBlocked) {
    for (const rule of retentionExecutionSteps(ctx).flat()) {
      if (!isDecided) consider(rule)
    }
    const isNext = (rule) => {
      const { cutoff } = retentionCutoff(rule, ctx.now)
      const isOld = cutoff === null || (ctx.isSafe ? newest : oldest) < cutoff
      const archived = { ...state, inInbox: false }
      return (
        isOld &&
        retentionRuleMatch(ctx, rule, state) === 'no' &&
        retentionRuleMatch(ctx, rule, archived) !== 'no'
      )
    }
    const isEarly = ctx.isSafe && edit.archive
    for (const rule of isEarly ? config.executionRules.filter(isNext) : []) {
      notes.push(
        'The rule for ' +
          rule.tag +
          ' looks at mail outside the inbox, so a later run may apply it too'
      )
    }
  }

  const isHeldAgain = (edit.addLabels || []).includes(retentionHoldLabel)
  const endsHold = edit.trash
    ? isOnHold
    : reviewsHold && isOnHold && !isHeldAgain && !isUnclear && !isBlocked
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

/**
 * The execution rules in the order they take effect. On a safe install all trash
 * rules come first. A thread on hold is not archived, and one that is archived
 * can drop out of the search of a trash rule, so any other order would make the
 * result depend on how far each search got.
 */
function retentionExecutionSteps({ config, isSafe }) {
  const rules = config.executionRules
  if (!isSafe) return [rules]
  return [
    rules.filter((rule) => rule.action === 'trash'),
    rules.filter((rule) => rule.action !== 'trash'),
  ]
}

/** Why a thread with open classification rules is left alone. */
function retentionOpenText(rules) {
  const names = [...new Set(rules.map((rule) => rule.retentionTag))].join(', ')
  return (
    'Not archived or trashed: a classification rule would also give it ' +
    names +
    '. To have it sorted again, remove the label ' +
    [...new Set(rules.map((rule) => rule.taxonomyLabel))].join(', ')
  )
}

/** Logs something about a rule once in each run. */
function retentionWarnOnce(ctx, rule, text) {
  if (ctx.warnedRules.has(rule)) return
  ctx.warnedRules.add(rule)
  ctx.logger.log('[retention] ' + text)
}

/** Makes the change, after checking that it is still the right one. */
function retentionApply(ctx, candidate, decision) {
  const { gmailApp, logger } = ctx
  const { thread } = candidate
  const { edit } = decision
  const isLinked = candidate.tagRules.some((rule) =>
    ctx.linkedRules.includes(rule)
  )
  if (ctx.isSafe && (candidate.tagRules.length === 0 || isLinked)) {
    thread.refresh()
    if (retentionIsUnsettled(ctx, candidate, edit)) {
      throw new Error('Not changed: new mail arrived')
    }
    const current = retentionDecide(ctx, candidate)
    if (JSON.stringify(current.edit) !== JSON.stringify(edit)) {
      throw new Error('Not changed: the thread is different by now')
    }
  }
  for (const name of edit.addLabels || []) {
    getOrCreateLabel(name, gmailApp, logger).addToThreads([thread])
    const id = thread.getId()
    ctx.newLabels.set(id, [...(ctx.newLabels.get(id) || []), name])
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
  const { offsets, unlabelled, lastKept, passes, done } = ctx.cursor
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
        if (search.tagRule) done[key] = true
        delete offsets[key]
        passes[key] = (passes[key] || 0) + 1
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

/**
 * The searches of the classification rules. An existing install has the label in
 * quotes, see classifyAndTagThreads().
 */
function retentionTagSearches({ config, isSafe }) {
  return config.classificationRules.map((rule, i) => ({
    key: 'c' + i,
    tagRule: rule,
    query:
      '(' +
      rule.query +
      ') -label:' +
      (isSafe
        ? retentionLabelTerm(rule.taxonomyLabel)
        : '"' + rule.taxonomyLabel + '"'),
  }))
}

/**
 * Searches for threads that a rule finds only after another one gave them the
 * taxonomy label they share. The searches above do not find those any more.
 */
function retentionMissedSearches(ctx) {
  if (!ctx.isSafe) return []
  return ctx.config.classificationRules
    .map((rule, i) => ({
      key: 's' + i,
      tagRule: rule,
      query:
        '(' +
        rule.query +
        ') label:' +
        retentionLabelTerm(rule.taxonomyLabel) +
        ' -label:' +
        retentionLabelTerm(rule.retentionTag),
    }))
    .filter(({ tagRule }) => retentionSharesLabel(ctx, tagRule))
}

/** The searches of the execution rules, and the one for threads on hold. */
function retentionActionSearches(ctx) {
  const { config, settings, gmailApp } = ctx
  const holdTerm = 'label:' + retentionLabelTerm(retentionHoldLabel)
  const searches = config.executionRules.map((rule, i) => ({
    key: 'e' + i,
    rule,
    query: settings.trashEnabled
      ? rule.query
      : '(' + rule.query + ') -' + holdTerm,
  }))
  // Without a journal a hold lasts until trash is turned on (ADR decision 1).
  const mayEndHolds = settings.trashEnabled || ctx.isSafe
  if (mayEndHolds && gmailApp.getUserLabelByName(retentionHoldLabel)) {
    searches.push({ key: 'h', isHeld: true, query: holdTerm })
  }
  return searches
}

/** The message IDs recorded when each of these threads was last held. */
function retentionHeldMessages(ctx, threads) {
  const held = new Map()
  const ids = threads.map((thread) => thread.getId())
  for (const entry of safetyFindEntries(ctx.run, ids)) {
    if (entry.action !== retentionHoldAction || entry.status === 'undone') {
      continue
    }
    try {
      held.set(entry.id, Object.keys(JSON.parse(entry.prior).messages))
    } catch {
      // The row was edited. Without it the hold stays.
      held.delete(entry.id)
    }
  }
  return held
}

/**
 * The rules whose search found a thread, as Plan keeps them: 'c0.3,e2.1' for two
 * of them. After the dot is how often that search had reached its end before.
 */
function retentionRuleKeys(candidate) {
  return Object.entries(candidate.keys)
    .map(([key, pass]) => key + '.' + pass)
    .join(',')
}

/** Reads such a list from the Fingerprint cell of a Plan row. */
function retentionReadKeys(fingerprint) {
  const list = fingerprint.split(':').pop().split(',').filter(Boolean)
  return Object.fromEntries(
    list.map((item) => {
      const [key, pass] = item.split('.')
      return [key, Number(pass) || 0]
    })
  )
}

/** Whether a search went through all its results since and did not find it. */
function retentionIsGone({ cursor }, [key, pass]) {
  return (cursor.passes[key] || 0) > pass + 1
}

/** The rules that earlier previews found for a thread, and still find. */
function retentionPlannedRules(ctx, id) {
  const fingerprint = (ctx.planned && ctx.planned.get(id)) || ''
  const entries = Object.entries(retentionReadKeys(fingerprint)).filter(
    (entry) => !retentionIsGone(ctx, entry)
  )
  const keys = Object.fromEntries(entries)
  const find = (rules, ...letters) =>
    rules.filter((_rule, i) => letters.some((letter) => letter + i in keys))
  return {
    keys,
    tagRules: find(ctx.config.classificationRules, 'c', 's'),
    foundRules: find(ctx.config.executionRules, 'e'),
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
 * The classification rules that find each thread, by thread ID. This reads only
 * IDs, 500 at a time. Null if the time ran out.
 */
function retentionFindRules(ctx, rules, searches = retentionTagSearches(ctx)) {
  const found = new Map()
  for (const { query, tagRule } of searches) {
    if (!rules.includes(tagRule)) continue
    for (let offset = 0, size = retentionSearchPageSize; ; offset += size) {
      if (retentionMustStop(ctx)) return null
      const page = ctx.gmailApp.search(query, offset, size)
      for (const thread of page) {
        const id = thread.getId()
        found.set(id, [...new Set([...(found.get(id) || []), tagRule])])
      }
      if (page.length < size) break
    }
  }
  return found
}

/** Whether a classification rule finds the thread but its label is missing. */
function retentionLacksLabel(ctx, thread) {
  const rules = ctx.stillFinding.get(thread.getId()) || []
  if (rules.length === 0) return false
  const names = thread.getLabels().map((label) => label.getName())
  const open = retentionOpenRules(ctx, rules, names)
  for (const rule of open) {
    if (retentionHasLabel(names, rule.taxonomyLabel)) {
      retentionWarnOnce(ctx, rule, retentionOpenText([rule]))
    }
  }
  return open.length > 0
}

/**
 * Whether a message arrived so lately that the searches may not know it yet. Then
 * a label may be missing that keeps the thread, or one of the rules that depend
 * on each other. Other changes need not wait.
 */
function retentionIsUnsettled(ctx, { thread, tagRules }, edit) {
  if (ctx.settings.dryRun || !ctx.isSafe) return false
  const isLinked = tagRules.some((rule) => ctx.linkedRules.includes(rule))
  if (!isLinked && !edit.archive && !edit.trash) return false
  return thread
    .getMessages()
    .some(
      (message) => message.getDate().getTime() > ctx.now - retentionSettleMs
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
    const isLinked = ctx.linkedRules.includes(search.tagRule)
    const linked = (isLinked && ctx.linkedFinding.get(id)) || []
    // Gmail may still find it for a rule that leaves out a label of this run.
    const isCurrent = (rule) =>
      !retentionMentions(rule, ctx.newLabels.get(id) || [], {
        isExcluded: true,
      })
    const candidate = {
      thread,
      keys: { ...known.keys, [search.key]: ctx.cursor.passes[search.key] || 0 },
      tagRules: [
        ...new Set([...withRule(known.tagRules, search.tagRule), ...linked]),
      ].filter(isCurrent),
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
      const decided = retentionDecide(ctx, candidate)
      if (retentionIsUnsettled(ctx, candidate, decided.edit)) {
        const reason = 'It has new mail, so a later run looks at it'
        const decision = { edit: {}, action: 'None', reason }
        return { id, candidate, decision, isUnread: true }
      }
      return { id, candidate, decision: decided }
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
        retentionRuleKeys(candidate),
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
  const fresh = {
    rules,
    offsets: {},
    lastKept: {},
    unlabelled: {},
    passes: {},
    done: {},
    step: 0,
  }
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

/**
 * Gives all threads their labels. Returns whether nothing is left to label. A
 * search that got to its end waits until the archive and trash rules had their
 * turn. Otherwise threads that stay in the results, or new mail in every run,
 * could keep those waiting for ever.
 */
function retentionTagAll(ctx, tagSearches, change) {
  const { config, cursor, linkedRules, logger } = ctx
  const rules = config.classificationRules
  const open = tagSearches.filter(({ key }) => !cursor.done[key])
  if (open.some(({ tagRule }) => linkedRules.includes(tagRule))) {
    ctx.linkedFinding = retentionFindRules(ctx, linkedRules)
    if (!ctx.linkedFinding) {
      logger.log(
        '[retention] Nothing was changed: the classification rules that ' +
          'share a label find more threads than one run can compare. If this ' +
          'goes on, give each rule its own taxonomyLabel.'
      )
      return false
    }
  }
  const steps = retentionTagWaves(ctx)
    .map((wave) => open.filter(({ tagRule }) => wave.includes(tagRule)))
    .filter((searches) => searches.length > 0)
  for (const searches of steps) {
    if (!retentionScan(ctx, searches, change)) return false
  }
  const asksForLabel = rules.some((rule) =>
    rules.some((other) => retentionAsksFor(rule, other))
  )
  if (!asksForLabel || ctx.newLabels.size === 0) return true
  logger.log(
    '[retention] A classification rule looks for labels that this run has just ' +
      'added. The next runs archive and trash, once Gmail finds them.'
  )
  return false
}

/** Searches, decides and then plans or changes. */
function retentionProcess(ctx) {
  const tagSearches = retentionTagSearches(ctx)
  if (ctx.isSafe) {
    for (const rule of ctx.config.classificationRules) {
      if (retentionReadSearch(rule.query)) continue
      retentionWarnOnce(
        ctx,
        rule,
        'The search of the rule for ' +
          rule.taxonomyLabel +
          ' cannot be read, so its label may come later than others.'
      )
    }
  }
  if (ctx.settings.dryRun) {
    const outOfDate = safetyMarkPlanOutOfDate(
      ctx.run,
      ctx.cursor.rules,
      (fingerprint) =>
        Object.entries(retentionReadKeys(fingerprint)).some((entry) =>
          retentionIsGone(ctx, entry)
        )
    )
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
    const all = [
      ...tagSearches,
      ...retentionMissedSearches(ctx),
      ...retentionActionSearches(ctx),
    ]
    retentionScan(ctx, all, (...page) => retentionPlanPage(ctx, ...page))
    return
  }
  const { cursor } = ctx
  const change = (...page) => retentionChangePage(ctx, ...page)
  if (ctx.isSafe) {
    // Another rule may still mark a thread as permanent, so nothing is archived
    // or trashed until every new thread has its labels.
    if (!retentionTagAll(ctx, tagSearches, change)) return
    const { size } = retentionUnlabelled(ctx)
    if (size > 0) {
      const isTooMany = size > retentionUnlabelledLimit
      ctx.logger.log(
        '[retention] Some threads could not get all labels. Until they have ' +
          'them, ' +
          (isTooMany ? 'nothing is' : 'they are not') +
          ' archived or trashed. The next runs try again.'
      )
      if (isTooMany) {
        cursor.done = {}
        return
      }
    }
    // A thread can come up in front of the saved position of a search after a run
    // went past it, so the searches are read again.
    ctx.stillFinding = retentionFindRules(ctx, ctx.config.classificationRules, [
      ...tagSearches,
      ...retentionMissedSearches(ctx),
    ])
    if (!ctx.stillFinding) return
    // These rules have a whole run now, so the next one can label again.
    if (ctx.looked === 0) cursor.done = {}
  } else {
    ctx.classify(ctx.config.classificationRules)
  }
  const searches = retentionActionSearches(ctx)
  const steps = retentionExecutionSteps(ctx).map((rules, i) =>
    searches.filter((s) => rules.includes(s.rule) || (s.isHeld && i === 0))
  )
  // A run goes on with the step the last one stopped in, so that a step with many
  // threads that stay does not keep the next one waiting.
  for (let i = cursor.step; i < steps.length; i++) {
    cursor.step = i
    if (!retentionScan(ctx, steps[i], change)) return
  }
  cursor.step = 0
  cursor.done = {}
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
    warnedRules: new Set(),
    linkedFinding: new Map(),
    newLabels: new Map(),
    run: null,
    stopped: null,
    failure: null,
  }
  ctx.tagOrder = retentionTagOrder(ctx)
  ctx.linkedRules = isSafe ? retentionLinkedRules(ctx) : []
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
