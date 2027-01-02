/**
 * The safe-only part of the shared safety code: the review Sheet, the journal and
 * undo (docs/adr/0002-adoption-safety-contract.md, decisions 3 and 5).
 *
 * It is kept apart from src/safety/index.js because Google works out a project's
 * permissions from its code. Only new and opted-in installs add this file, so an
 * existing install is never asked for access to Google Sheets. For the same
 * reason this file must not name DriveApp, GmailApp or the Drive service: the
 * retention tool would then ask for access to Drive.
 *
 * Exact copies ship as src/safety/optional/<tool>/safety-sheet.gs, and a test
 * enforces it. Edit this file, then run this from the repository root:
 *
 *   for tool in gmail-ai-classifier gmail-retention-policy drive-ai-ingester; do
 *     cp src/safety/sheet.js "src/safety/optional/$tool/safety-sheet.gs"
 *   done
 *
 * It uses functions of safety.gs, which shares its global scope in Apps Script.
 * The `install` is the one described there, with these additions:
 *
 *   services.SpreadsheetApp, .Gmail, .Utilities   from safetySheetServices()
 *   services.Drive     the Drive advanced service (v3), for tools that change files
 *   forgetPendingFile  optional function(fileId) that takes a file off the
 *                      ingester's pending queue, so undo is not itself undone
 *
 * A run: safetyOpenRun, then safetyPlanItems (dry run) or safetyApplyChanges
 * (live) as often as needed, then safetyCloseRun. The caller of a live run holds
 * the script lock throughout. This code takes only the user lock, for one write
 * at a time, so it can neither wait for nor release the lock of the run.
 *
 * Both take a list of items:
 *
 *   type, id           'thread', 'file' or 'folder', and its Gmail or Drive ID
 *   edit               what changes. Thread: { addLabels, removeLabels (names),
 *                      archive, moveToInbox, trash, markRead, category (such as
 *                      'CATEGORY_UPDATES') }. File or folder: { name, parentId,
 *                      trash, description, properties (null removes one) }
 *   action, reason     the edit in plain words, and the rule behind it
 *   apply              live run only: function that makes exactly this change. An
 *                      error with `isNotStarted` says that it changed nothing
 *                      and that the run has stopped: no later item is started
 *   skipUnchanged      live run only, optional: when nothing would change, the
 *                      item is 'done' without a journal row
 *   status, note, failureNote, fingerprint, aiResult, rulesHash   dry run only,
 *                      all optional; failureNote goes before the error text
 */

const safetySheetContractVersion = 1

const safetySheetColumns = [
  ['entryId', 'Entry ID'],
  ['runId', 'Run ID'],
  ['time', 'Time'],
  ['functionName', 'Function'],
  ['type', 'Item type'],
  ['id', 'Item ID'],
  ['link', 'Link'],
  ['title', 'Title'],
  ['from', 'From'],
  ['action', 'Action'],
  ['reason', 'Reason'],
  ['before', 'Before'],
  ['after', 'After'],
  ['status', 'Status'],
  ['note', 'Note'],
  ['fingerprint', 'Fingerprint'],
  ['aiResult', 'AI result'],
  ['prior', 'Prior state'],
  ['rulesHash', 'Rules hash'],
]
const safetySheetTitles = safetySheetColumns.map(([, title]) => title)
const safetyRunTitles = [
  'Run ID',
  'Time',
  'Function',
  'Mode',
  'Counts',
  'Gemini requests',
  'Note',
]
// The columns that say which item a row is about: Entry ID to Item ID.
const safetyIndexColumns = 6
const safetyTimeColumn = 3
const safetyStatusColumn = 14

const safetyGroupSize = 50
const safetyPlanRowLimit = 10000
const safetyJournalRowLimit = 50000
const safetyJournalKeepMs = 30 * 24 * 60 * 60 * 1000
const safetyCellTextLimit = 50000
const safetyDisplayTextLimit = 1000
// Google's limit is 10 million cells. This leaves room for the owner's own tabs.
const safetySheetCellLimit = 9500000
// Apps Script stops a run after 6 minutes.
const safetyUndoTimeLimitMs = 5 * 60 * 1000

/**
 * The services only this file may name. Spreadsheet calls are written out in
 * full, because Google finds the needed permission by reading the code.
 */
function safetySheetServices() {
  return {
    SpreadsheetApp: {
      create: (name) => SpreadsheetApp.create(name),
      openById: (id) => SpreadsheetApp.openById(id),
      flush: () => SpreadsheetApp.flush(),
    },
    Gmail: typeof Gmail === 'undefined' ? null : Gmail,
    Utilities,
  }
}

// ---------------------------------------------------------------------------
// Reading and writing the Sheet
// ---------------------------------------------------------------------------

/** Runs one write under the user lock and saves it. Throws if it fails. */
function safetyWriteSheet(install, action) {
  const { LockService, SpreadsheetApp } = install.services
  let result
  const locked = safetyWithLock(
    LockService.getUserLock(),
    safetyUserLockWaitMs,
    () => {
      result = action()
      SpreadsheetApp.flush()
    }
  )
  if (!locked) throw new Error('Another run is writing to the review Sheet')
  return result
}

/**
 * Writes rows as plain text, so that an ID of digits is not read as a number.
 * Google runs text that starts with "=" as a formula, so it gets an apostrophe.
 */
function safetyWriteCells(tab, row, column, rows) {
  const values = rows.map((cells) =>
    cells.map((cell) => String(cell ?? '').replace(/^(?=[=+])/, "'"))
  )
  tab
    .getRange(row, column, values.length, values[0].length)
    .setNumberFormat('@')
    .setValues(values)
}

/** The data rows of a tab, without its header. */
function safetyReadCells(tab, column, columnCount) {
  const count = tab.getLastRow() - 1
  return count > 0
    ? tab.getRange(2, column, count, columnCount).getValues()
    : []
}

function safetyCheckTitles(tab, titles) {
  const found = tab.getRange(1, 1, 1, titles.length).getValues()[0]
  if (titles.some((title, i) => found[i] !== title)) {
    throw new Error(
      'The column titles of the tab ' + tab.getName() + ' were changed'
    )
  }
}

/** The tab with this name and these columns, created if it is not there. */
function safetyEnsureTab(spreadsheet, name, titles) {
  const tab = spreadsheet.getSheetByName(name) || spreadsheet.insertSheet(name)
  if (tab.getLastRow() > 0) {
    safetyCheckTitles(tab, titles)
    return tab
  }
  safetyWriteCells(tab, 1, 1, [titles])
  tab.setFrozenRows(1)
  // Empty columns count towards the size limit too.
  const extra = tab.getMaxColumns() - titles.length
  if (extra > 0) tab.deleteColumns(titles.length + 1, extra)
  return tab
}

function safetyAppendRows(spreadsheet, tab, rows) {
  const start = tab.getLastRow() + 1
  const missing = start + rows.length - 1 - tab.getMaxRows()
  if (missing > 0) {
    const cells = spreadsheet
      .getSheets()
      .reduce((sum, s) => sum + s.getMaxRows() * s.getMaxColumns(), 0)
    if (cells + missing * tab.getMaxColumns() > safetySheetCellLimit) {
      throw new Error("The review Sheet is near Google's size limit")
    }
    tab.insertRowsAfter(tab.getMaxRows(), missing)
  }
  safetyWriteCells(tab, start, 1, rows)
}

/** Groups neighbouring row numbers: [2, 3, 7] becomes [[2, 3], [7]]. */
function safetyRowBlocks(rowNumbers) {
  const blocks = []
  for (const row of [...rowNumbers].sort((a, b) => a - b)) {
    const last = blocks[blocks.length - 1]
    if (last && last[last.length - 1] === row - 1) last.push(row)
    else blocks.push([row])
  }
  return blocks
}

function safetyDeleteRows(tab, rowNumbers) {
  // Google does not allow every row below the frozen header to be deleted.
  if (rowNumbers.length >= tab.getMaxRows() - 1) {
    tab.insertRowsAfter(tab.getMaxRows(), 1)
  }
  for (const block of safetyRowBlocks(rowNumbers).reverse()) {
    tab.deleteRows(block[0], block.length)
  }
}

/** The tabs Journal, Journal 2 and so on, oldest first. */
function safetyJournalTabs(spreadsheet) {
  const numberOf = (tab) => {
    const match = /^Journal(?: (\d+))?$/.exec(tab.getName())
    return match ? Number(match[1] || 1) : 0
  }
  return spreadsheet
    .getSheets()
    .filter((tab) => numberOf(tab) > 0)
    .sort((a, b) => numberOf(a) - numberOf(b))
}

/** The journal tab with room for `count` more rows. */
function safetyCurrentJournal(spreadsheet, count) {
  const tabs = safetyJournalTabs(spreadsheet)
  const last = tabs[tabs.length - 1]
  let name = last ? last.getName() : 'Journal'
  if (last && last.getLastRow() - 1 + count > safetyJournalRowLimit) {
    name = 'Journal ' + (Number(name.split(' ')[1] || 1) + 1)
  }
  return safetyEnsureTab(spreadsheet, name, safetySheetTitles)
}

/** Writes Status and Note. Rows are found by Entry ID, as they may have moved. */
function safetySaveStatuses(install, spreadsheet, updates) {
  if (updates.length === 0) return
  safetyWriteSheet(install, () => {
    const open = new Map(updates.map((update) => [update.entryId, update]))
    // The newest tab first: it nearly always has all of them.
    for (const tab of safetyJournalTabs(spreadsheet).reverse()) {
      if (open.size === 0) break
      safetyCheckTitles(tab, safetySheetTitles)
      const found = new Map()
      safetyReadCells(tab, 1, 1).forEach(([entryId], i) => {
        if (!open.has(entryId)) return
        found.set(i + 2, open.get(entryId))
        open.delete(entryId)
      })
      for (const block of safetyRowBlocks(found.keys())) {
        const values = block.map((row) => [
          found.get(row).status,
          found.get(row).note.slice(0, safetyDisplayTextLimit),
        ])
        safetyWriteCells(tab, block[0], safetyStatusColumn, values)
      }
    }
    if (open.size > 0) {
      throw new Error('Not in the Sheet: ' + [...open.keys()].join(', '))
    }
  })
}

// ---------------------------------------------------------------------------
// The state of an item
// ---------------------------------------------------------------------------

/** What `read` returns, or null if the item does not exist. */
function safetyReadOrNull(read) {
  try {
    return read()
  } catch (error) {
    const code = error && error.details && error.details.code
    if (code === 404 || /not found/i.test(safetyErrorText(error))) return null
    throw error
  }
}

/** Translates between the names and the IDs of the owner's Gmail labels. */
function safetyReadLabels(install) {
  const { labels } = install.services.Gmail.Users.Labels.list('me')
  const own = labels.filter((label) => label.type === 'user')
  const names = new Map(own.map((label) => [label.id, label.name]))
  const ids = new Map(own.map((label) => [label.name.toLowerCase(), label.id]))
  return {
    isOwn: (key) => names.has(key),
    nameOf: (key) => names.get(key) || key,
    // A label that does not exist yet keeps its name until the run creates it.
    idOf: (key) =>
      names.has(key) ? key : ids.get(String(key).toLowerCase()) || key,
  }
}

function safetyReadMessages(install, threadId) {
  const { Gmail } = install.services
  if (!Gmail) throw new Error('The Gmail advanced service is not turned on')
  const thread = Gmail.Users.Threads.get('me', threadId, {
    format: 'metadata',
    metadataHeaders: ['From', 'Subject'],
  })
  return (thread.messages || []).map((message) => {
    const headers = (message.payload && message.payload.headers) || []
    const header = (name) =>
      (headers.find((h) => h.name.toLowerCase() === name) || { value: '' })
        .value
    return {
      id: message.id,
      labelIds: message.labelIds || [],
      from: header('from'),
      subject: header('subject'),
    }
  })
}

const safetyCategoryIds = [
  'CATEGORY_PERSONAL',
  'CATEGORY_SOCIAL',
  'CATEGORY_PROMOTIONS',
  'CATEGORY_UPDATES',
  'CATEGORY_FORUMS',
]

/**
 * Gmail keeps every part of a thread's state as labels on its messages, its own
 * labels (INBOX, TRASH, UNREAD, CATEGORY_*) included. So an edit is two lists.
 */
function safetyLabelEdit(edit, labels) {
  const add = (edit.addLabels || []).map(labels.idOf)
  const remove = (edit.removeLabels || []).map(labels.idOf).filter(labels.isOwn)
  if (edit.moveToInbox) add.push('INBOX')
  if (edit.archive || edit.trash) remove.push('INBOX')
  if (edit.trash) add.push('TRASH')
  if (edit.markRead) remove.push('UNREAD')
  if (edit.category) {
    add.push(edit.category)
    remove.push(...safetyCategoryIds.filter((id) => id !== edit.category))
  }
  return { add, remove }
}

/** Whether a message has the label `key` once the edit is made. */
function safetyHasLabelAfter(prior, messageId, key) {
  if (prior.remove.includes(key)) return false
  return prior.add.includes(key) || prior.messages[messageId].includes(key)
}

/** The state of a whole thread, from the label IDs of each message. */
function safetyThreadState(labelLists, labels, newLabels) {
  const all = new Set(labelLists.flat())
  const isListed = (key) => labels.isOwn(key) || newLabels.includes(key)
  return {
    labels: [...all]
      .filter(isListed)
      .map((key) => labels.nameOf(key))
      .sort((a, b) => a.localeCompare(b)),
    inInbox: all.has('INBOX'),
    inTrash: all.has('TRASH'),
    unread: all.has('UNREAD'),
    category: safetyCategoryIds.find((id) => all.has(id)) || null,
  }
}

function safetyDescribeThread(context, item) {
  const messages = safetyReadMessages(context.install, item.id)
  if (messages.length === 0) throw new Error('The thread has no messages')
  const labels = context.labels()
  const prior = {
    messages: Object.fromEntries(messages.map((m) => [m.id, m.labelIds])),
    ...safetyLabelEdit(item.edit, labels),
  }
  const newLabels = (item.edit.addLabels || []).map(labels.idOf)
  const after = messages.map(({ id, labelIds }) =>
    [...new Set([...labelIds, ...prior.add])].filter((key) =>
      safetyHasLabelAfter(prior, id, key)
    )
  )
  return {
    link: 'https://mail.google.com/mail/#all/' + item.id,
    title: messages[0].subject,
    from: messages[0].from,
    before: safetyThreadState(Object.values(prior.messages), labels, []),
    after: safetyThreadState(after, labels, newLabels),
    prior,
  }
}

function safetyReadFile(install, fileId) {
  const file = install.services.Drive.Files.get(fileId, {
    fields: 'id,name,parents,trashed,description,properties,webViewLink',
    supportsAllDrives: true,
  })
  return {
    link: file.webViewLink,
    name: file.name,
    parents: (file.parents || []).slice().sort(),
    inTrash: file.trashed === true,
    description: file.description || '',
    properties: file.properties || {},
  }
}

function safetyDescribeFile(context, item) {
  const { edit } = item
  const edited = edit.properties || {}
  const { link, ...file } = safetyReadFile(context.install, item.id)
  const before = {
    ...file,
    // Other properties belong to the owner or to other apps.
    properties: Object.fromEntries(
      Object.entries(file.properties).filter(
        ([key]) => key.startsWith('ai_') || safetyHas(edited, key)
      )
    ),
  }
  const after = {
    name: edit.name ?? before.name,
    parents: edit.parentId ? [edit.parentId] : before.parents,
    inTrash: Boolean(edit.trash) || before.inTrash,
    description: edit.description ?? before.description,
    properties: Object.fromEntries(
      Object.entries({ ...before.properties, ...edited }).filter(
        ([, value]) => value !== null
      )
    ),
  }
  return {
    link: link || 'https://drive.google.com/open?id=' + item.id,
    title: before.name,
    from: '',
    before,
    after,
    prior: { description: before.description, properties: before.properties },
  }
}

// ---------------------------------------------------------------------------
// A run
// ---------------------------------------------------------------------------

/** What is needed to read items. Label names are read once, when first used. */
function safetyItemContext(install) {
  let labels = null
  return {
    install,
    labels: () => {
      labels = labels || safetyReadLabels(install)
      return labels
    },
  }
}

/** The install's review Sheet, created if it never had one. */
function safetyOpenSpreadsheet(install) {
  const { PropertiesService, SpreadsheetApp } = install.services
  const script = PropertiesService.getScriptProperties()
  const savedId = () => (script.getProperty('SAFETY_SHEET_ID') || '').trim()
  const id = savedId()
  if (id) return SpreadsheetApp.openById(id)
  return safetyWriteSheet(install, () => {
    // Another run may have created it while this one waited for the lock.
    const current = savedId()
    if (current) return SpreadsheetApp.openById(current)
    const created = SpreadsheetApp.create(
      'OrganizerBot Review - ' + install.tool.name
    )
    script.setProperty('SAFETY_SHEET_ID', created.getId())
    created.getSheets()[0].setName('Plan')
    return created
  })
}

/** Deletes rows older than 30 days. A row whose time cannot be read is kept. */
function safetyPrune(install, spreadsheet) {
  safetyWriteSheet(install, () => {
    const oldest = Date.now() - safetyJournalKeepMs
    const prune = (tab, titles, timeColumn) => {
      safetyCheckTitles(tab, titles)
      const old = []
      safetyReadCells(tab, timeColumn, 1).forEach(([time], i) => {
        if (Date.parse(time) < oldest) old.push(i + 2)
      })
      if (old.length > 0) safetyDeleteRows(tab, old)
    }
    const runs = spreadsheet.getSheetByName('Runs')
    if (runs) prune(runs, safetyRunTitles, 2)
    for (const tab of safetyJournalTabs(spreadsheet)) {
      prune(tab, safetySheetTitles, safetyTimeColumn)
      if (tab.getLastRow() <= 1) spreadsheet.deleteSheet(tab)
    }
  })
}

/**
 * Starts a run. `settings` come from safetyStartRun. If `ok` is false the Sheet
 * cannot be used, and the tool must neither plan nor change anything.
 */
function safetyOpenRun(install, { functionName, settings }) {
  const { Logger, Utilities } = install.services
  const dryRun = settings.dryRun !== false
  let spreadsheet = null
  try {
    spreadsheet = safetyOpenSpreadsheet(install)
  } catch (error) {
    Logger.log(
      '[safety] Nothing was changed: cannot open the review Sheet. If you ' +
        'deleted it, delete the Script Property SAFETY_SHEET_ID to get a new ' +
        'one. ' +
        safetyErrorText(error)
    )
    return { ok: false, reason: 'sheet-error', run: null }
  }
  if (!dryRun) {
    try {
      safetyPrune(install, spreadsheet)
    } catch (error) {
      Logger.log(
        '[safety] Could not remove old rows from the review Sheet. The next ' +
          'run tries again. ' +
          safetyErrorText(error)
      )
    }
  }
  const time = new Date(Date.now()).toISOString()
  const run = {
    id:
      'run-' +
      time.replace(/\.\d+|[-:]/g, '') +
      '-' +
      Utilities.getUuid().slice(0, 8),
    time,
    install,
    spreadsheet,
    functionName,
    dryRun,
    entryCount: 0,
    counts: {},
    isRecorded: false,
  }
  return { ok: true, reason: null, run }
}

/** Writes the row of this run in Runs. The caller holds the user lock. */
function safetyWriteRunRow(run, geminiRequests, note) {
  const tab = safetyEnsureTab(run.spreadsheet, 'Runs', safetyRunTitles)
  const counts = Object.entries(run.counts)
    .map(([status, count]) => status + ': ' + count)
    .join(', ')
  const row = [
    run.id,
    run.time,
    run.functionName,
    run.dryRun ? 'dry run' : 'live',
    counts,
    geminiRequests,
    note,
  ]
  const index = safetyReadCells(tab, 1, 1).findIndex(([id]) => id === run.id)
  if (index === -1) safetyAppendRows(run.spreadsheet, tab, [row])
  else safetyWriteCells(tab, index + 2, 1, [row])
}

function safetyCount(run, status) {
  run.counts[status] = (run.counts[status] || 0) + 1
}

/**
 * Ends a run by completing its row in Runs. `note` should say when the run did
 * something undo does not reverse: GitHub notes, saved attachments or filters.
 */
function safetyCloseRun(run, { geminiRequests = 0, note = '' } = {}) {
  if (!run.isRecorded && !note) return { ok: true }
  try {
    safetyWriteSheet(run.install, () =>
      safetyWriteRunRow(run, geminiRequests, note)
    )
    return { ok: true }
  } catch (error) {
    run.install.services.Logger.log(
      '[safety] The summary of ' +
        run.id +
        ' could not be saved. ' +
        safetyErrorText(error)
    )
    return { ok: false }
  }
}

/** The row for an item as it is now. Throws if the item cannot be read. */
function safetyMakeEntry(run, context, item) {
  const describe =
    item.type === 'thread' ? safetyDescribeThread : safetyDescribeFile
  const { before, after, prior, ...shown } = describe(context, item)
  return {
    ...safetyMakeBareEntry(run, item),
    ...shown,
    before: JSON.stringify(before),
    after: JSON.stringify(after),
    prior: JSON.stringify(prior),
  }
}

/** The state of an item as it is now, as saved in the Before cell. */
function safetyMakeEntryState(run, item, entry) {
  const describe =
    item.type === 'thread' ? safetyDescribeThread : safetyDescribeFile
  const state = describe(safetyItemContext(run.install), item).before
  return JSON.stringify(state)
}

/** The row for an item without anything that has to be read from the account. */
function safetyMakeBareEntry(run, item) {
  run.entryCount++
  return {
    entryId: run.id + '-' + run.entryCount,
    runId: run.id,
    time: new Date(Date.now()).toISOString(),
    functionName: run.functionName,
    type: item.type,
    id: item.id,
    action: item.action,
    reason: item.reason,
  }
}

/** The cells of a row. Text that is only for reading is cut to a fair length. */
function safetyEntryCells(entry) {
  const shown = ['title', 'from', 'action', 'reason', 'note']
  return safetySheetColumns.map(([key]) => {
    const text = String(entry[key] ?? '')
    return shown.includes(key) ? text.slice(0, safetyDisplayTextLimit) : text
  })
}

/** Whether an item already is as its edit would leave it. */
function safetyIsUnchanged(item, entry) {
  if (item.type !== 'thread') return entry.before === entry.after
  // Message by message: a new reply does not have the labels of the thread yet.
  const { messages, add, remove } = JSON.parse(entry.prior)
  return Object.values(messages).every(
    (labelIds) =>
      add.every((key) => labelIds.includes(key)) &&
      !remove.some((key) => labelIds.includes(key))
  )
}

function safetyCheckSize(entry) {
  if (safetyEntryCells(entry).some((t) => t.length > safetyCellTextLimit)) {
    throw new Error('Its state is too large to record in the review Sheet')
  }
}

function safetyInGroups(items) {
  const groups = []
  for (let i = 0; i < items.length; i += safetyGroupSize) {
    groups.push(items.slice(i, i + safetyGroupSize))
  }
  return groups
}

// ---------------------------------------------------------------------------
// Dry run: the Plan tab
// ---------------------------------------------------------------------------

function safetyPlanEntry(run, context, item) {
  try {
    const entry = {
      ...safetyMakeEntry(run, context, item),
      note: item.note,
      fingerprint: item.fingerprint,
      aiResult: item.aiResult,
      rulesHash: item.rulesHash,
    }
    safetyCheckSize(entry)
    entry.status =
      item.status || (entry.before === entry.after ? 'no change' : 'planned')
    return entry
  } catch (error) {
    return {
      ...safetyMakeBareEntry(run, item),
      status: 'failed',
      // The tool can count its attempts in `failureNote`.
      note: (item.failureNote || '') + safetyErrorText(error),
      fingerprint: item.fingerprint,
      rulesHash: item.rulesHash,
      isBare: true,
    }
  }
}

/**
 * What Plan knows about each item, by item ID: the cells a tool needs to decide
 * whether it must look at the item again. Throws if Plan cannot be read.
 */
function safetyReadPlan(run) {
  const tab = run.spreadsheet.getSheetByName('Plan')
  const items = new Map()
  if (tab && tab.getLastRow() > 1) {
    safetyCheckTitles(tab, safetySheetTitles)
    // Column by column, because the cells in between can be very large.
    const keys = [
      'functionName',
      'status',
      'note',
      'fingerprint',
      'aiResult',
      'rulesHash',
    ]
    const read = (key) => {
      const column = safetySheetColumns.findIndex(([name]) => name === key) + 1
      return safetyReadCells(tab, column, 1)
    }
    const columns = keys.map(read)
    read('id').forEach(([id], i) => {
      const cells = keys.map((key, k) => [key, String(columns[k][i][0])])
      items.set(id, Object.fromEntries(cells))
    })
  }
  return { items, isFull: items.size >= safetyPlanRowLimit }
}

/** Writes planned entries. Returns how many did not fit. Holds the user lock. */
function safetyWritePlan(run, entries) {
  const tab = safetyEnsureTab(run.spreadsheet, 'Plan', safetySheetTitles)
  const index = safetyReadCells(tab, 1, safetyIndexColumns)
  const known = new Map(index.map((cells, i) => [cells[5], i]))
  const added = []
  for (const entry of entries) {
    const i = known.get(entry.id)
    if (i === undefined) {
      added.push(entry)
    } else if (entry.isBare) {
      // The item could not be read: keep what Plan already knew about it.
      const cells = safetyEntryCells(entry)
      safetyWriteCells(tab, i + 2, 2, [cells.slice(1, 3)])
      safetyWriteCells(tab, i + 2, 14, [cells.slice(13, 15)])
      // The attempts in the note and the settings are those of this fingerprint,
      // and a stored answer is only good for its own one.
      const saved = tab.getRange(i + 2, 16, 1, 1).getValues()[0][0]
      if (entry.fingerprint && saved !== entry.fingerprint) {
        safetyWriteCells(tab, i + 2, 16, [[entry.fingerprint, '']])
      }
      if (entry.rulesHash) safetyWriteCells(tab, i + 2, 19, [cells.slice(18)])
    } else {
      const cells = safetyEntryCells({ ...entry, entryId: index[i][0] })
      safetyWriteCells(tab, i + 2, 1, [cells])
    }
  }
  const room = Math.max(0, safetyPlanRowLimit - index.length)
  const fitting = added.slice(0, room)
  if (fitting.length > 0) {
    safetyAppendRows(run.spreadsheet, tab, fitting.map(safetyEntryCells))
  }
  const left = new Set(added.slice(room))
  entries.filter((e) => !left.has(e)).forEach((e) => safetyCount(run, e.status))
  safetyWriteRunRow(run, 0, '')
  return left.size
}

/**
 * Lists in Plan what a live run would do. It changes nothing in the account. An
 * item that is in Plan already gets its row updated. `skipped` counts items that
 * are not listed, because Plan is full or could not be written.
 */
function safetyPlanItems(run, items) {
  const { Logger } = run.install.services
  const context = safetyItemContext(run.install)
  const latest = new Map(items.map((item) => [item.id, item]))
  const result = { ok: true, written: 0, skipped: 0 }
  for (const group of safetyInGroups([...latest.values()])) {
    const entries = group.map((item) => safetyPlanEntry(run, context, item))
    try {
      const left = safetyWriteSheet(run.install, () =>
        safetyWritePlan(run, entries)
      )
      run.isRecorded = true
      result.written += entries.length - left
      result.skipped += left
      if (left > 0) {
        Logger.log(
          '[safety] The Plan tab is full, so ' +
            left +
            ' new items were not listed. Delete rows to make room.'
        )
      }
    } catch (error) {
      result.ok = false
      result.skipped += entries.length
      Logger.log('[safety] Could not write the plan. ' + safetyErrorText(error))
    }
  }
  return result
}

/**
 * Marks the Plan rows that were worked out with other settings as out of date
 * (ADR decision 6). Returns how many rows are out of date now.
 */
function safetyMarkPlanOutOfDate(run, rulesHash) {
  try {
    const tab = run.spreadsheet.getSheetByName('Plan')
    if (!tab || tab.getLastRow() <= 1) return 0
    return safetyWriteSheet(run.install, () => {
      safetyCheckTitles(tab, safetySheetTitles)
      const hashes = safetyReadCells(tab, safetySheetColumns.length, 1)
      const statuses = safetyReadCells(tab, safetyStatusColumn, 1)
      const rows = hashes.flatMap(([hash], i) => {
        const status = statuses[i]?.[0]
        return hash && hash !== rulesHash && status !== 'out of date'
          ? [i + 2]
          : []
      })
      for (const block of safetyRowBlocks(rows)) {
        const values = block.map(() => ['out of date'])
        safetyWriteCells(tab, block[0], safetyStatusColumn, values)
      }
      return rows.length
    })
  } catch (error) {
    run.install.services.Logger.log(
      '[safety] Could not mark old rows in Plan. The next dry run tries again. ' +
        safetyErrorText(error)
    )
    return 0
  }
}

// ---------------------------------------------------------------------------
// Live run: record first, then change
// ---------------------------------------------------------------------------

/** Splits into groups of at most 50, never with the same item twice. */
function safetyChangeGroups(items) {
  const groups = []
  let ids = new Set()
  for (const item of items) {
    const group = groups[groups.length - 1]
    if (!group || group.length === safetyGroupSize || ids.has(item.id)) {
      groups.push([item])
      ids = new Set([item.id])
    } else {
      group.push(item)
      ids.add(item.id)
    }
  }
  return groups
}

function safetyApplyGroup(run, items) {
  const { install, spreadsheet } = run
  const { Logger } = install.services
  const context = safetyItemContext(install)
  const results = items.map(({ id }) => ({ id, status: 'skipped', note: '' }))
  const skip = (result, error) => {
    result.note = safetyErrorText(error)
    Logger.log(
      '[safety] Nothing was changed in ' + result.id + ': ' + result.note
    )
  }

  try {
    if (safetyIsPaused(install)) {
      results.forEach((result) => skip(result, 'The tool is paused'))
      return results
    }
  } catch (error) {
    results.forEach((result) => skip(result, error))
    return results
  }

  const recorded = []
  items.forEach((item, i) => {
    try {
      const entry = {
        ...safetyMakeEntry(run, context, item),
        status: 'pending',
      }
      if (item.skipUnchanged && safetyIsUnchanged(item, entry)) {
        results[i].status = 'done'
        return
      }
      safetyCheckSize(entry)
      recorded.push({ item, entry, result: results[i] })
    } catch (error) {
      skip(results[i], error)
    }
  })
  if (recorded.length === 0) return results

  try {
    safetyWriteSheet(install, () => {
      if (!run.isRecorded) safetyWriteRunRow(run, 0, '')
      const tab = safetyCurrentJournal(spreadsheet, recorded.length)
      const rows = recorded.map(({ entry }) => safetyEntryCells(entry))
      safetyAppendRows(spreadsheet, tab, rows)
    })
  } catch (error) {
    recorded.forEach(({ result }) => skip(result, error))
    return results
  }
  run.isRecorded = true

  // Once the run has stopped, the rest of the group is not even read: that could
  // take longer than the run has left, and then no result would be saved.
  let stopped = null
  for (const { item, entry, result } of recorded) {
    if (stopped) {
      skip(result, stopped)
      continue
    }
    // The owner may have edited the item while earlier changes were made. Undo
    // restores the recorded state, so it must still be the state right now.
    try {
      const current = safetyMakeEntryState(run, item, entry)
      if (current !== entry.before) {
        skip(
          result,
          'Not started, because it was changed since it was recorded'
        )
        continue
      }
      // Last, because a pause may have come while the item was read. Once seen it
      // counts for the whole group, even if an install function ends it.
      if (safetyIsPaused(install)) {
        stopped = 'Not started, because the tool was paused'
        skip(result, stopped)
        continue
      }
    } catch (error) {
      skip(result, error)
      continue
    }
    try {
      item.apply()
      result.status = 'done'
    } catch (error) {
      if (error && error.isNotStarted) {
        stopped = error
        skip(result, error)
        continue
      }
      result.status = 'failed'
      result.note = safetyErrorText(error)
    }
    safetyCount(run, result.status)
  }

  try {
    const updates = recorded.map(({ entry, result }) => ({
      entryId: entry.entryId,
      // Never started, so there is nothing to undo.
      status: result.status === 'skipped' ? 'undone' : result.status,
      note: result.note,
    }))
    safetySaveStatuses(install, spreadsheet, updates)
  } catch (error) {
    Logger.log(
      '[safety] The result of some changes could not be saved. They can still ' +
        'be undone while their rows are in the Sheet. ' +
        safetyErrorText(error)
    )
  }
  return results
}

/**
 * Makes changes, each only after its original state is saved in the journal.
 * Returns { id, status, note } for each item: 'done', 'failed' (it may be partly
 * changed) or 'skipped' (it was not recorded or not started, because the tool
 * was paused, so it was left alone).
 */
function safetyApplyChanges(run, items) {
  if (run.dryRun) {
    return items.map(({ id }) => ({ id, status: 'skipped', note: 'Dry run' }))
  }
  return safetyChangeGroups(items).flatMap((group) =>
    safetyApplyGroup(run, group)
  )
}

// ---------------------------------------------------------------------------
// Undo
// ---------------------------------------------------------------------------

/** Statuses of changes that may still be in effect. */
function safetyIsActive(entry) {
  return ['pending', 'done', 'failed'].includes(entry.status)
}

/** Oldest first. The owner may sort the Sheet, so row numbers say nothing. */
function safetyCompareEntries(a, b) {
  if (a.runId === b.runId) {
    const numberOf = ({ entryId }) => Number(entryId.split('-').pop())
    return numberOf(a) - numberOf(b)
  }
  if (a.time !== b.time) return a.time < b.time ? -1 : 1
  return a.runId < b.runId ? -1 : 1
}

/** The journal tabs, each with the cells that say which item a row is about. */
function safetyReadJournalIndex(spreadsheet) {
  return safetyJournalTabs(spreadsheet).map((tab) => {
    safetyCheckTitles(tab, safetySheetTitles)
    return { tab, index: safetyReadCells(tab, 1, safetyIndexColumns) }
  })
}

/** The entries for these item IDs, oldest first. */
function safetyReadEntries(tabs, ids) {
  const entries = []
  for (const { tab, index } of tabs) {
    const rows = []
    index.forEach((cells, i) => {
      if (ids.has(cells[5])) rows.push(i + 2)
    })
    for (const block of safetyRowBlocks(rows)) {
      const width = safetySheetColumns.length
      const values = tab.getRange(block[0], 1, block.length, width).getValues()
      for (const cells of values) {
        const pairs = safetySheetColumns.map(([key], i) => [key, cells[i]])
        entries.push(Object.fromEntries(pairs))
      }
    }
  }
  return entries.sort(safetyCompareEntries)
}

/**
 * Every journal entry, of any run, for the items that `runId` changed. Cells are
 * read in full only for these, because a journal can be very large.
 */
function safetyReadJournal(spreadsheet, runId) {
  const tabs = safetyReadJournalIndex(spreadsheet)
  const ids = new Set()
  for (const { index } of tabs) {
    index.filter((c) => c[1] === runId).forEach((c) => ids.add(c[5]))
  }
  return safetyReadEntries(tabs, ids)
}

/** Every journal entry for these item IDs, oldest first, during a run. */
function safetyFindEntries(run, itemIds) {
  return safetyReadEntries(
    safetyReadJournalIndex(run.spreadsheet),
    new Set(itemIds)
  )
}

function safetyBlockedBy(entry) {
  return {
    waiting: [
      'Changed again by ' +
        entry.runId +
        '. Undo that run first, then undo this one again.',
    ],
  }
}

/** Takes the label changes of one journal entry back, message by message. */
function safetyUndoThread(context, entry, later) {
  const { install, settings } = context
  const gone = { problems: ['The thread no longer exists'] }
  const messages = safetyReadOrNull(() => safetyReadMessages(install, entry.id))
  if (!messages) return gone

  const labels = context.labels()
  const readPrior = (e) => {
    const { add, remove, ...prior } = JSON.parse(e.prior)
    return {
      ...prior,
      add: add.map(labels.idOf),
      remove: remove.map(labels.idOf),
    }
  }
  const prior = readPrior(entry)
  const now = new Map(messages.map((m) => [m.id, m.labelIds]))
  // Only the recorded messages count. A reply that came later is not an edit.
  const ids = Object.keys(prior.messages).filter((id) => now.has(id))
  if (ids.length === 0) return gone

  const hadBefore = (id, key) => prior.messages[id].includes(key)
  const hasNow = (id, key) => now.get(id).includes(key)
  const isAsLeft = (id, key) =>
    hasNow(id, key) === safetyHasLabelAfter(prior, id, key)

  const blocker = later.find((other) => {
    const { add, remove } = readPrior(other)
    return [...add, ...remove].some((key) =>
      ids.some((id) => !isAsLeft(id, key))
    )
  })
  if (blocker) return safetyBlockedBy(blocker)

  const problems = []
  // Gmail gives a draft a new ID each time it is edited.
  const deleted = Object.keys(prior.messages).filter(
    (id) => !now.has(id) && !hadBefore(id, 'DRAFT')
  )
  if (deleted.length > 0) {
    problems.push(deleted.length + ' message(s) no longer exist')
  }

  // A label the run created was recorded by name, so a rename hides it.
  const labelsAfter = JSON.parse(entry.after).labels || []
  const lost = prior.add.filter(
    (key) => labelsAfter.includes(key) && !labels.isOwn(key)
  )
  if (entry.status !== 'failed' && lost.length > 0) {
    problems.push(
      'Not removed, as it was renamed or deleted since: ' + lost.join(', ')
    )
  }

  const isProtected = () => {
    const thread = {
      getMessages: () => messages.map((m) => ({ getFrom: () => m.from })),
      getLabels: () =>
        [...new Set(messages.flatMap((m) => m.labelIds))]
          .filter((key) => labels.isOwn(key))
          .map((key) => ({ getName: () => labels.nameOf(key) })),
    }
    return safetyCheckThread(thread, settings).protected
  }
  const problemWith = (key, unchanged) => {
    const name = labels.nameOf(key)
    const isAdded = prior.add.includes(key)
    if (unchanged.some((id) => !isAsLeft(id, key))) {
      return name + ' was changed since'
    }
    if (isAdded && key === 'INBOX' && isProtected()) {
      return 'The thread is protected, so it was not archived'
    }
    if (isAdded && labels.isOwn(key) && !safetyMayRemoveLabel(name, settings)) {
      return name + ' is a protected label, so it was not removed'
    }
    if (!isAdded && !labels.isOwn(key) && !/^[A-Z_]+$/.test(key)) {
      return 'A label the run removed no longer exists'
    }
    return null
  }

  const undoes = new Map(ids.map((id) => [id, { add: [], remove: [] }]))
  for (const key of new Set([...prior.add, ...prior.remove])) {
    const isChanged = (id) =>
      hadBefore(id, key) !== safetyHasLabelAfter(prior, id, key)
    const toRestore = ids.filter((id) => isChanged(id) && isAsLeft(id, key))
    if (toRestore.length === 0) continue
    const problem = problemWith(
      key,
      ids.filter((id) => !isChanged(id))
    )
    if (problem) {
      problems.push(problem)
      continue
    }
    for (const id of toRestore) {
      undoes.get(id)[hadBefore(id, key) ? 'add' : 'remove'].push(key)
    }
  }
  safetyRestoreLabels(install, undoes)
  return { problems }
}

/** Applies { add, remove } per message ID, with one request per distinct edit. */
function safetyRestoreLabels(install, undoes) {
  const { Messages } = install.services.Gmail.Users
  const batches = new Map()
  for (const [id, { add, remove }] of undoes) {
    // Gmail has its own request for this. GmailThread has none.
    if (remove.includes('TRASH')) Messages.untrash('me', id)
    const removeLabelIds = remove.filter((key) => key !== 'TRASH')
    if (add.length === 0 && removeLabelIds.length === 0) continue
    const key = JSON.stringify([add, removeLabelIds])
    const batch = batches.get(key) || {
      ids: [],
      addLabelIds: add,
      removeLabelIds,
    }
    batch.ids.push(id)
    batches.set(key, batch)
  }
  for (const batch of batches.values()) Messages.batchModify(batch, 'me')
}

/** The parts of a file's state that undo compares one by one, as text. */
function safetyFileParts(state) {
  const parts = {
    name: state.name,
    folder: JSON.stringify(state.parents),
    trash: String(state.inTrash),
    description: state.description,
  }
  for (const [key, value] of Object.entries(state.properties)) {
    parts['property ' + key] = value
  }
  return parts
}

function safetyUndoFile(context, entry, later) {
  const { install } = context
  const file = safetyReadOrNull(() => safetyReadFile(install, entry.id))
  if (!file) return { problems: ['The item no longer exists'] }

  const read = (e) => {
    const before = safetyFileParts(JSON.parse(e.before))
    const after = safetyFileParts(JSON.parse(e.after))
    const all = new Set([...Object.keys(before), ...Object.keys(after)])
    const changed = [...all].filter((part) => before[part] !== after[part])
    return { before, after, changed }
  }
  const { before, after, changed } = read(entry)
  const now = safetyFileParts(file)
  const blocker = later.find((other) =>
    read(other).changed.some((part) => now[part] !== after[part])
  )
  if (blocker) return safetyBlockedBy(blocker)

  // Or the ingester would rename and tag the file again from its queue.
  if (install.forgetPendingFile) install.forgetPendingFile(entry.id)

  const problems = []
  const waiting = []
  const body = {}
  let needsUpdate = false
  const options = { supportsAllDrives: true }
  const restoreFolder = () => {
    const original = JSON.parse(before.folder)
    const folders = original.map((id) =>
      safetyReadOrNull(() => safetyReadFile(install, id))
    )
    if (folders.length === 0 || folders.includes(null)) {
      problems.push('The original folder no longer exists or is not known')
    } else if (folders.some((folder) => folder.inTrash)) {
      waiting.push(
        'The original folder is in the trash. Restore it, then undo this run ' +
          'again.'
      )
    } else {
      const added = original.filter((id) => !file.parents.includes(id))
      const removed = file.parents.filter((id) => !original.includes(id))
      if (added.length > 0) options.addParents = added.join(',')
      if (removed.length > 0) options.removeParents = removed.join(',')
      needsUpdate = true
    }
  }
  for (const part of changed) {
    if (now[part] === before[part]) continue
    if (now[part] !== after[part]) {
      problems.push('The ' + part + ' was changed since')
    } else if (part === 'name') {
      body.name = before.name
    } else if (part === 'folder') {
      restoreFolder()
    } else if (part === 'trash') {
      body.trashed = false
    } else if (part === 'description') {
      body.description = before.description
    } else {
      body.properties = body.properties || {}
      body.properties[part.replace('property ', '')] = before[part] ?? null
    }
  }
  if (needsUpdate || Object.keys(body).length > 0) {
    install.services.Drive.Files.update(body, entry.id, null, options)
  }
  return { problems, waiting }
}

/**
 * Undoes one entry and sets its new status and note. Only what can never be
 * restored is 'not undone'. Anything that may work later keeps its status, so
 * the next undo of the run tries it again.
 */
function safetyUndoEntry(context, entry, later) {
  let outcome
  try {
    const undo = entry.type === 'thread' ? safetyUndoThread : safetyUndoFile
    outcome = undo(context, entry, later)
  } catch (error) {
    outcome = { waiting: ['Not undone yet: ' + safetyErrorText(error)] }
  }
  const { problems = [], waiting = [] } = outcome
  if (waiting.length === 0) {
    entry.status = problems.length > 0 ? 'not undone' : 'undone'
  }
  entry.note = [...waiting, ...problems].join('. ')
}

/** Logs the live runs that can be undone, newest first. */
function safetyLogRecentRuns(install, spreadsheet) {
  const tab = spreadsheet.getSheetByName('Runs')
  const runs = (tab ? safetyReadCells(tab, 1, safetyRunTitles.length) : [])
    .filter((cells) => cells[3] === 'live')
    .sort((a, b) => (a[1] < b[1] ? 1 : -1))
    .slice(0, 10)
    .map((cells) => [cells[0], cells[2], cells[4]].join('  '))
  install.services.Logger.log(
    '[safety] Nothing was undone. Set the Script Property SAFETY_UNDO_RUN_ID to ' +
      'one of these run IDs, then run undoRun() again:\n' +
      (runs.join('\n') || '(no runs are recorded)')
  )
}

/** Undoes the entries of a run, newest first. The caller holds the script lock. */
function safetyUndoEntries(install, settings, spreadsheet, runId, deadline) {
  const context = { ...safetyItemContext(install), settings }
  const entries = safetyReadJournal(spreadsheet, runId)
  // Index entries by id once, so finding later entries is not a scan per item.
  const position = new Map()
  const byId = new Map()
  entries.forEach((entry, index) => {
    position.set(entry, index)
    if (!byId.has(entry.id)) byId.set(entry.id, [])
    byId.get(entry.id).push(entry)
  })
  const open = entries
    .filter((entry) => entry.runId === runId && safetyIsActive(entry))
    .reverse()
  const result = { ok: true, reason: null, undone: 0, notUndone: 0, left: 0 }
  for (const group of safetyInGroups(open)) {
    let handled = []
    for (const entry of group) {
      // Save what is done before the older change to the same item is reversed,
      // or a failed save would make a retry see the owner's edit in our own.
      if (handled.some((done) => done.id === entry.id)) {
        safetySaveStatuses(install, spreadsheet, handled)
        handled = []
      }
      if (Date.now() > deadline) {
        result.ok = false
        result.reason = 'out-of-time'
        break
      }
      const later = (byId.get(entry.id) || []).filter(
        (other) =>
          position.get(other) > position.get(entry) && safetyIsActive(other)
      )
      safetyUndoEntry(context, entry, later)
      handled.push(entry)
    }
    // If this fails, the next undo finds these items restored and says so.
    safetySaveStatuses(install, spreadsheet, handled)
  }
  result.undone = open.filter((e) => e.status === 'undone').length
  result.notUndone = open.filter((e) => e.status === 'not undone').length
  result.left = open.length - result.undone - result.notUndone
  return result
}

/**
 * Takes back what a live run changed, for a tool's undoRun(). It pauses the tool
 * first, or the next trigger could make the same changes again. Without a run ID
 * it reads SAFETY_UNDO_RUN_ID, because the Run button passes no arguments.
 *
 * `undone` and `notUndone` count items of this call. `left` counts items that
 * another undo of the same run tries again. The Sheet says why for each item.
 */
function safetyUndoRun(install, runId) {
  const { PropertiesService, SpreadsheetApp, LockService, Logger } =
    install.services
  const stop = (reason) => ({
    ok: false,
    reason,
    undone: 0,
    notUndone: 0,
    left: 0,
  })
  const deadline = Date.now() + safetyUndoTimeLimitMs
  const started = safetyStartRun(install)
  if (!started.ok) return stop(started.reason)
  const script = PropertiesService.getScriptProperties()
  const saved = (key) => (script.getProperty(key) || '').trim()
  const sheetId = saved('SAFETY_SHEET_ID')
  if (!sheetId) {
    Logger.log('[safety] Nothing to undo: this install has no review Sheet.')
    return stop('no-sheet')
  }
  try {
    const spreadsheet = SpreadsheetApp.openById(sheetId)
    const id = runId ? String(runId).trim() : saved('SAFETY_UNDO_RUN_ID')
    if (!id || safetyReadJournal(spreadsheet, id).length === 0) {
      if (id) Logger.log('[safety] The journal has no run ' + id + '.')
      safetyLogRecentRuns(install, spreadsheet)
      return stop(id ? 'unknown-run' : 'no-run-id')
    }
    const paused = safetyPauseAll(install)
    if (!paused.ok) return stop(paused.reason)

    let result = null
    let wasResumed = false
    const lock = LockService.getScriptLock()
    const locked = safetyWithLock(lock, safetyScriptLockWaitMs, () => {
      // resumeAll() may have finished while this waited for the lock.
      if (!safetyIsPaused(install)) {
        wasResumed = true
        return
      }
      result = safetyUndoEntries(
        install,
        started.settings,
        spreadsheet,
        id,
        deadline
      )
    })
    if (!locked) {
      Logger.log(
        '[safety] Nothing was undone because a run is in progress. The tool is ' +
          'paused. Please run undoRun() again in a few minutes.'
      )
      return stop('locked')
    }
    if (wasResumed) {
      Logger.log(
        '[safety] Nothing was undone because resumeAll() ran meanwhile. Please ' +
          'run undoRun() again.'
      )
      return stop('resumed')
    }
    Logger.log(
      '[safety] Undo of ' +
        id +
        ': ' +
        result.undone +
        ' undone, ' +
        result.notUndone +
        ' not undone, ' +
        result.left +
        ' left. The Journal tab says why. ' +
        (result.ok ? '' : 'Time ran out. Run undoRun() again to continue. ') +
        'The tool is paused. Change its settings before you run resumeAll().'
    )
    return result
  } catch (error) {
    Logger.log(
      '[safety] The undo did not finish. Please run undoRun() again. ' +
        safetyErrorText(error)
    )
    return stop('sheet-error')
  }
}

// Node.js/Jest only: `module` is undefined in Apps Script.
if (typeof module !== 'undefined' && module.exports) {
  // Apps Script puts the functions of safety.gs in the same scope.
  Object.assign(globalThis, require('./index'))
  module.exports = {
    safetyCompareEntries,
    safetySheetContractVersion,
    safetySheetServices,
    safetyReadPlan,
    safetyOpenRun,
    safetyPlanItems,
    safetyMarkPlanOutOfDate,
    safetyApplyChanges,
    safetyCloseRun,
    safetyFindEntries,
    safetyUndoRun,
  }
}
