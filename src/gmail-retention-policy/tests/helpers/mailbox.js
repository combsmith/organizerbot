const {
  createGmailService,
  createLockService,
  createPropertyStore,
  createScriptApp,
  createSpreadsheetApp,
} = require('../../../../test-utils/mocks')

const {
  classifyAndTagThreads,
  executeRetentionRules,
} = require('../../src/index')

const DAY_MS = 24 * 60 * 60 * 1000
const UNIT_DAYS = { d: 1, m: 30, y: 365 }

const isSimpleName = (name) => /^[\w/ -]+$/.test(name)
// Seen in a real Gmail account: only these characters may be written as "-".
const asSearchTerm = (name) => name.toLowerCase().replace(/[\s/"&(){}|]/g, '-')

/** Whether a search holds, given what `holds(operator, value)` says of each part. */
function searchHolds(query, holds) {
  const words = query.match(/[(){}]|(?:[^\s"(){}]|"[^"]*")+/g)
  const readPart = (outer) => {
    const [, not, name, value] = /^(-?)(?:(\w+):)?(.*)$/.exec(words.shift())
    const operator = name || outer
    let result
    if (value === '(' || value === '{') {
      result = readGroup(value, operator)
    } else if (value === '') {
      result = readGroup(words.shift(), operator)
    } else {
      result = holds(operator, value)
    }
    return result !== (not === '-')
  }
  const readGroup = (start, operator) => {
    const results = []
    while (words.length > 0 && !/^[)}]$/.test(words[0])) {
      const isOr = words[0] === 'OR'
      if (isOr) words.shift()
      const result = readPart(operator)
      if (isOr) results.push(results.pop() || result)
      else results.push(result)
    }
    words.shift()
    return start === '{' ? results.includes(true) : !results.includes(false)
  }
  return readGroup('(')
}

/**
 * GmailApp over the same mail as the fake Gmail advanced service. Like Gmail,
 * search matches a thread when any ONE message meets every condition, returns
 * the newest thread first, and finds no label with brackets when it is quoted.
 * It knows label:, older_than:, from:, is:inbox, in:inbox, has:userlabels,
 * has:nouserlabels and words of the subject, with "-", OR, ( ) and { }.
 */
function createMailbox({ threads = {}, labels = {} } = {}) {
  const service = createGmailService({ threads, labels })
  let nextLabel = Object.keys(labels).length
  const idOf = (name) => Object.keys(labels).find((id) => labels[id] === name)
  const newest = (id) => Math.max(...threads[id].map((m) => m.date))

  const conditionHolds = (message, operator, value) => {
    if (!operator) {
      const word = value.replace(/"/g, '').toLowerCase()
      return message.subject.toLowerCase().includes(word)
    }
    if (operator === 'from') return message.from.includes(value)
    if (operator === 'has' && /^(no)?userlabels$/.test(value)) {
      const isLabelled = message.labelIds.some((id) => labels[id])
      return isLabelled === (value === 'userlabels')
    }
    if (operator === 'is' || operator === 'in') {
      return message.labelIds.includes(value.toUpperCase())
    }
    if (operator === 'older_than') {
      const [, count, unit] = /^(\d+)([dmy])$/.exec(value)
      return message.date < Date.now() - count * UNIT_DAYS[unit] * DAY_MS
    }
    if (operator !== 'label') throw new Error('Not supported: ' + operator)
    return message.labelIds.some((id) => {
      const name = labels[id]
      if (!name) return false
      return value.startsWith('"')
        ? isSimpleName(name) && `"${name}"` === value
        : asSearchTerm(name) === asSearchTerm(value)
    })
  }
  const matches = (message, query) =>
    searchHolds(query, (...part) => conditionHolds(message, ...part))

  const label = (id) => ({
    getName: () => labels[id],
    addToThreads: (list) =>
      list.forEach((t) => service.__modifyThread(t.getId(), [id], [])),
    removeFromThreads: (list) =>
      list.forEach((t) => service.__modifyThread(t.getId(), [], [id])),
  })
  const thread = (id) => {
    const has = (key) => threads[id].some((m) => m.labelIds.includes(key))
    return {
      getId: () => id,
      refresh: jest.fn(),
      isInInbox: () => has('INBOX'),
      getLastMessageDate: () => new Date(newest(id)),
      getLabels: () => Object.keys(labels).filter(has).map(label),
      getMessages: () =>
        threads[id].map((m) => ({
          getId: () => m.id,
          getFrom: () => m.from,
          getDate: () => new Date(m.date),
        })),
    }
  }

  const gmailApp = {
    search: jest.fn((query, offset, max) =>
      Object.keys(threads)
        .filter((id) =>
          threads[id].some(
            (m) => !m.labelIds.includes('TRASH') && matches(m, query)
          )
        )
        .sort((a, b) => newest(b) - newest(a))
        .slice(offset, offset + max)
        .map(thread)
    ),
    getUserLabels: () => Object.keys(labels).map(label),
    getUserLabelByName: (name) => (idOf(name) ? label(idOf(name)) : null),
    createLabel: jest.fn((name) => {
      const id = `L${++nextLabel}`
      labels[id] = name
      return label(id)
    }),
    moveThreadsToTrash: jest.fn((list) =>
      list.forEach((t) =>
        service.__modifyThread(t.getId(), ['TRASH'], ['INBOX'])
      )
    ),
    moveThreadsToArchive: jest.fn((list) =>
      list.forEach((t) => service.__modifyThread(t.getId(), [], ['INBOX']))
    ),
  }
  return {
    service,
    gmailApp,
    threads,
    labelsOf: (id) => [
      ...new Set(
        threads[id].flatMap((m) => m.labelIds).map((key) => labels[key] || key)
      ),
    ],
  }
}

let messageCount = 0
/** A message `ageDays` old. */
const mail = (ageDays, from = 'news@example.com', labelIds = ['INBOX']) => ({
  id: `m${++messageCount}`,
  from,
  subject: 'Weekly offers',
  labelIds: labelIds.slice(),
  date: Date.now() - ageDays * DAY_MS,
})

/** Everything the retention tool gets from code.gs, on fakes. */
function createProject({
  mailbox,
  rules,
  properties = {},
  userProperties = {},
  triggers = [],
  safetyContract = 1,
  hasSheetFile = true,
  ...options
}) {
  const script = createPropertyStore(properties)
  const user = createPropertyStore(userProperties)
  const scriptApp = createScriptApp(triggers)
  const lockService = createLockService()
  const spreadsheetApp = createSpreadsheetApp()
  const logs = []
  const logger = { log: (message) => logs.push(message) }
  // null stands for a config.gs from before the contract.
  const config = safetyContract === null ? rules : { ...rules, safetyContract }
  let uuid = 0
  const project = {
    config,
    gmailApp: mailbox.gmailApp,
    logger,
    classify: (list) => classifyAndTagThreads(list, mailbox.gmailApp, logger),
    execute: (list) => executeRetentionRules(list, mailbox.gmailApp, logger),
    sheetServices: hasSheetFile
      ? () => ({
          SpreadsheetApp: spreadsheetApp,
          Gmail: options.noGmailService ? null : mailbox.service,
          Utilities: {
            getUuid: () => `${String(++uuid).padStart(8, '0')}-0000`,
          },
        })
      : null,
    services: {
      PropertiesService: {
        getScriptProperties: () => script,
        getUserProperties: () => user,
      },
      ScriptApp: scriptApp,
      LockService: lockService,
      Logger: logger,
    },
    startingSettings: options.startingSettings,
  }
  return {
    project,
    script,
    scriptApp,
    lock: lockService.__script,
    userLock: lockService.__user,
    spreadsheetApp,
    logText: () => logs.join('\n'),
    rows: (tabName) => {
      const tab = spreadsheetApp.__files[0]?.getSheetByName(tabName)
      if (!tab) return []
      const [titles, ...rows] = tab.getDataRange().getValues()
      return rows.map((row) =>
        Object.fromEntries(titles.map((title, i) => [title, row[i] ?? '']))
      )
    },
  }
}

module.exports = { DAY_MS, createMailbox, createProject, mail }
