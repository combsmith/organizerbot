// Minimal, opinionated mocks for Google Apps Script services used in tests

const makeIterator = (arr) => {
  let i = 0
  return {
    hasNext: () => i < arr.length,
    next: () => arr[i++],
  }
}

function createLabel(name) {
  const threads = []
  return {
    getName: () => name,
    getThreads: () => threads.slice(),
    addThread: (thread) => {
      if (!threads.includes(thread)) threads.push(thread)
    },
    addToThread: (thread) => {
      if (!threads.includes(thread)) threads.push(thread)
    },
    removeFromThread: (thread) => {
      const idx = threads.indexOf(thread)
      if (idx !== -1) threads.splice(idx, 1)
    },
  }
}

// Counter for generating unique thread IDs
let threadIdCounter = 0

function createThread(messages, id) {
  const threadId = id || `thread_${++threadIdCounter}`
  const thread = {
    getId: () => threadId,
    getMessages: () => messages.slice(),
    addLabel: (label) => label.addThread(thread),
    // The real API uses Label methods to add/remove; we keep simple
  }
  return thread
}

function createMessage({
  subject = '',
  body = '',
  date = new Date(),
  attachments = [],
} = {}) {
  return {
    getSubject: () => subject,
    getPlainBody: () => body,
    getDate: () => date,
    getAttachments: () => attachments.slice(),
  }
}

function createBlob(bytesOrBuffer, name = 'file.bin') {
  const buf = Buffer.isBuffer(bytesOrBuffer)
    ? bytesOrBuffer
    : Buffer.from(bytesOrBuffer || '')
  return {
    getBytes: () => buf,
    getName: () => name,
    setName: function (newName) {
      name = newName
    },
    copyBlob: function () {
      // Return a new blob with the same content
      return createBlob(buf, name)
    },
    bytes: buf, // Direct buffer access for tests that need it without method call
    asBuffer: () => buf,
  }
}

function createDriveFolder(id = 'root') {
  const files = []
  return {
    id,
    getFilesByName: (name) =>
      makeIterator(files.filter((f) => f.getName() === name)),
    getFiles: () => makeIterator(files.slice()),
    createFile: (blob) => {
      const file = createFile(blob.getName ? blob.getName() : 'file', blob)
      files.push(file)
      return file
    },
    // helper for tests
    __getFiles: () => files,
  }
}

function createFile(name, blob) {
  let _name = name || blob?.getName?.() || 'file'
  const bytes =
    blob && typeof blob.getBytes === 'function'
      ? blob.getBytes()
      : Buffer.from('')
  return {
    getName: () => _name,
    getSize: () => bytes.length,
    getBlob: () => ({ getBytes: () => bytes }),
    setName: (n) => {
      _name = n
    },
  }
}

function createDocument(id = 'doc1') {
  const paragraphs = []
  return {
    id,
    getId: () => id,
    getBody: () => ({
      appendParagraph: (text) => {
        const para = {
          text,
          setHeading: (h) => {
            para.heading = h
          },
          setAttributes: (s) => {
            para.attrs = s
          },
          getText: () => para.text,
          removeFromParent: () => {
            const idx = paragraphs.indexOf(para)
            if (idx !== -1) paragraphs.splice(idx, 1)
          },
        }
        paragraphs.push(para)
        return para
      },
      clear: () => {
        paragraphs.length = 0
      },
      getParagraphs: () => paragraphs.slice(),
      getText: () => paragraphs.map((p) => p.getText()).join('\n'),
      getImages: () => [],
      getNumChildren: () => paragraphs.length,
      getChild: (index) => paragraphs[index],
      removeChild: (child) => {
        const idx = paragraphs.indexOf(child)
        if (idx !== -1) paragraphs.splice(idx, 1)
      },
      setText: (text) => {
        // Replace the body content: clear all existing paragraphs
        paragraphs.length = 0
        // If text is non-empty, add it as a single new paragraph
        if (text) {
          paragraphs.push({
            text,
            setHeading: () => {},
            setAttributes: () => {},
            getText: () => text,
            removeFromParent: () => {
              paragraphs.length = 0
            },
          })
        }
      },
      insertParagraph: (childIndex, text) => {
        // Validate childIndex like Apps Script does
        if (
          typeof childIndex !== 'number' ||
          childIndex < 0 ||
          childIndex > paragraphs.length
        ) {
          throw new Error('Invalid childIndex: ' + childIndex)
        }
        const para = {
          text,
          setHeading: (h) => {
            para.heading = h
          },
          setAttributes: (s) => {
            para.attrs = s
          },
          setText: (t) => {
            para.text = t
          },
          getText: () => para.text,
          removeFromParent: () => {
            const idx = paragraphs.indexOf(para)
            if (idx !== -1) paragraphs.splice(idx, 1)
          },
        }
        paragraphs.splice(childIndex, 0, para)
        return para
      },
    }),
  }
}

function createGmailApp() {
  const labels = new Map()
  const sentEmails = []
  return {
    __labels: labels,
    __sentEmails: sentEmails,
    getUserLabelByName: (name) => labels.get(name) || null,
    createLabel: (name) => {
      if (labels.has(name)) return labels.get(name)
      const l = createLabel(name)
      labels.set(name, l)
      return l
    },
    sendEmail: (to, subject, body) => sentEmails.push({ to, subject, body }),
    // Helpers for tests
    __addThreadWithLabels: (labelNames, messages) => {
      const thread = createThread(messages || [])
      labelNames.forEach((ln) => {
        let l = labels.get(ln)
        if (!l) {
          l = createLabel(ln)
          labels.set(ln, l)
        }
        l.addThread(thread)
      })
      return thread
    },
    // Reset
    __reset: () => {
      labels.clear()
      sentEmails.length = 0
      threadIdCounter = 0
    },
  }
}

// Minimal Calendar and Spreadsheet mocks for tests
function createCalendarEvent({
  id,
  title = '',
  start = new Date(),
  end = new Date(),
  description = '',
  location = '',
  attendees = [],
  allDay = false,
} = {}) {
  return {
    getId: () => id,
    getTitle: () => title,
    getStartTime: () => start,
    getEndTime: () => end,
    getDescription: () => description,
    getLocation: () => location,
    getGuestList: () => (attendees || []).map((a) => ({ getEmail: () => a })),
    isAllDayEvent: () => allDay,
  }
}

function createCalendar(id = 'primary', name = id) {
  const calName = name || id
  const events = []
  return {
    id,
    __events: events,
    getId: () => id,
    getName: () => calName,
    getEvents: (start, end) =>
      events.filter(
        (e) => e.getStartTime() >= start && e.getStartTime() <= end
      ),
    __addEvent: (evt) => {
      events.push(evt)
    },
    __reset: () => {
      events.length = 0
    },
  }
}

// What a cell holds after setValues: text that looks like a formula is run, and
// text that looks like a number becomes one unless the cell is plain text.
function toCellValue(value, isPlainText) {
  if (typeof value !== 'string') return value
  if (value.startsWith('=')) return '#ERROR!'
  return !isPlainText && /^\d+(\.\d+)?(e\d+)?$/i.test(value)
    ? Number(value)
    : value
}

function createSheet(name = 'Sheet1') {
  const headers = []
  const rows = []
  const plainTextRows = new Set()
  let maxRows = 1000
  let maxColumns = 26
  let frozenRows = 0
  return {
    getName: () => name,
    setName: (newName) => {
      name = newName
    },
    getMaxRows: () => maxRows,
    getMaxColumns: () => maxColumns,
    setFrozenRows: (count) => {
      frozenRows = count
    },
    insertRowsAfter: (_row, count) => {
      maxRows += count
    },
    deleteColumns: (_column, count) => {
      maxColumns -= count
    },
    deleteRows: (rowIndex, count) => {
      if (maxRows - count <= frozenRows) {
        throw new Error('It is not possible to delete all non-frozen rows')
      }
      rows.splice(rowIndex - 1 - (headers.length ? 1 : 0), count)
      plainTextRows.clear()
      maxRows -= count
    },
    getDataRange: () => ({
      getValues: () =>
        headers.length
          ? [headers.slice(), ...rows.map((r) => r.slice())]
          : rows.map((r) => r.slice()),
    }),
    getLastRow: () => rows.length + (headers.length ? 1 : 0),
    appendRow: (row) => {
      rows.push(row.slice())
    },
    insertRowBefore: (rowIndex) => {
      // Insert a new row before the given rowIndex (1-based)
      if (rowIndex === 1 && headers.length === 0 && rows.length > 0) {
        // Inserting before row 1 when no header but data exists
        // Insert empty row at beginning to preserve existing data
        rows.splice(0, 0, [])
      } else if (rowIndex === 1 && headers.length === 0) {
        // Inserting before row 1 when no header and no data - no-op
        // setValues will handle setting the header
      } else {
        const idx = rowIndex - 1 - (headers.length ? 1 : 0)
        if (idx >= 0) {
          rows.splice(idx, 0, [])
        }
      }
    },
    getRange: (row, col, numRows, numCols) => {
      const start = row - 1 - (headers.length ? 1 : 0)
      if (row + (numRows || 1) - 1 > maxRows) {
        throw new Error('The coordinates are outside the sheet')
      }
      const range = {
        getValues: () => {
          const all = headers.length ? [headers, ...rows] : rows
          return Array.from({ length: numRows }, (_r, r) =>
            Array.from(
              { length: numCols },
              (_c, c) => all[row - 1 + r]?.[col - 1 + c] ?? ''
            )
          )
        },
        setNumberFormat: (format) => {
          for (let r = 0; r < numRows; r++) {
            if (format === '@') plainTextRows.add(row + r)
          }
          return range
        },
        setValues: (vals) => {
          // Special case: if row is 1 and headers are empty, we're setting the header
          if (row === 1 && headers.length === 0) {
            // Setting the header row (works for empty sheet or sheet with data)
            headers.length = 0
            vals[0].forEach((x) => headers.push(x))
            // If we had a placeholder row from insertRowBefore, remove it
            if (rows.length > 0 && rows[0].length === 0) {
              rows.shift()
            }
          } else if (row === 1 && start === -1) {
            // Setting the header row when it already exists
            headers.length = 0
            vals[0].forEach((x) => headers.push(x))
          } else {
            for (let r = 0; r < vals.length; r++) {
              const dest = start + r
              rows[dest] = rows[dest] || []
              for (let c = 0; c < vals[r].length; c++)
                rows[dest][col - 1 + c] = toCellValue(
                  vals[r][c],
                  plainTextRows.has(row + r)
                )
            }
          }
        },
      }
      return range
    },
    deleteRow: (rowIndex) => {
      const idx = rowIndex - 1 - (headers.length ? 1 : 0)
      if (idx >= 0 && idx < rows.length) rows.splice(idx, 1)
    },
    __setHeader: (h) => {
      headers.length = 0
      h.forEach((x) => headers.push(x))
    },
    __getRows: () => rows,
    __reset: () => {
      headers.length = 0
      rows.length = 0
    },
  }
}

/**
 * `createsMissing: false` makes getSheetByName return null for an unknown name,
 * as Google Sheets does. By default the mock creates the tab.
 */
function createSpreadsheet(id = 'ss1', { createsMissing = true } = {}) {
  // Always have a default first sheet
  const firstSheet = createSheet('Sheet1')
  let sheets = [firstSheet]
  const find = (name) => sheets.find((s) => s.getName() === name) || null
  const insertSheet = (name) => {
    const existing = find(name)
    if (existing) return existing
    const sheet = createSheet(name)
    sheets.push(sheet)
    return sheet
  }

  return {
    id,
    getId: () => id,
    getSheetByName: createsMissing ? insertSheet : find,
    insertSheet,
    deleteSheet: (sheet) => {
      if (sheets.length === 1) throw new Error('Cannot delete the only sheet')
      sheets = sheets.filter((s) => s !== sheet)
    },
    getSheets: () => sheets.slice(),
    __reset: () => {
      firstSheet.__reset()
      sheets = [firstSheet]
    },
  }
}

/** SpreadsheetApp that creates real files and can be made to fail. */
function createSpreadsheetApp() {
  const files = []
  return {
    __files: files,
    create: (name) => {
      const id = `sheet_${files.length + 1}`
      const file = createSpreadsheet(id, { createsMissing: false })
      files.push(Object.assign(file, { name }))
      return file
    },
    openById: (id) => {
      const file = files.find((f) => f.getId() === id)
      if (!file) throw new Error('Requested entity was not found.')
      return file
    },
    flush: jest.fn(),
  }
}

/**
 * Gmail advanced service (v1). `threads` maps a thread ID to its messages,
 * [{ id, labelIds, from, subject }]; `labels` maps user label IDs to names.
 */
function createGmailService({ threads = {}, labels = {} } = {}) {
  const notFound = () => new Error('Requested entity was not found.')
  const findMessage = (id) => {
    const message = Object.values(threads)
      .flat()
      .find((m) => m.id === id)
    if (!message) throw notFound()
    return message
  }
  const modify = (id, add = [], remove = []) => {
    const message = findMessage(id)
    message.labelIds = [
      ...message.labelIds.filter(
        (l) => !remove.includes(l) && !add.includes(l)
      ),
      ...add,
    ]
  }
  return {
    __threads: threads,
    __labels: labels,
    __modifyThread: (id, add, remove) =>
      threads[id].forEach((m) => modify(m.id, add, remove)),
    Users: {
      Labels: {
        list: jest.fn(() => ({
          labels: [
            { id: 'INBOX', name: 'INBOX', type: 'system' },
            ...Object.entries(labels).map(([id, name]) => ({
              id,
              name,
              type: 'user',
            })),
          ],
        })),
      },
      Threads: {
        get: jest.fn((_user, id) => {
          if (!threads[id]) throw notFound()
          return {
            id,
            messages: threads[id].map((m) => ({
              id: m.id,
              labelIds: m.labelIds.slice(),
              payload: {
                headers: [
                  { name: 'From', value: m.from },
                  { name: 'Subject', value: m.subject },
                ],
              },
            })),
          }
        }),
      },
      Messages: {
        untrash: jest.fn((_user, id) => modify(id, [], ['TRASH'])),
        batchModify: jest.fn(({ ids, addLabelIds, removeLabelIds }) =>
          ids.forEach((id) => modify(id, addLabelIds, removeLabelIds))
        ),
      },
    },
  }
}

/** Drive advanced service (v3). `files` maps a file ID to its metadata. */
function createDriveService(files = {}) {
  const find = (id) => {
    if (!files[id]) throw new Error(`File not found: ${id}.`)
    return files[id]
  }
  return {
    __files: files,
    Files: {
      get: jest.fn((id) => structuredClone({ id, ...find(id) })),
      update: jest.fn((body, id, _blob, options = {}) => {
        const { properties = {}, ...rest } = body
        const file = Object.assign(find(id), rest)
        file.properties = { ...file.properties, ...properties }
        for (const key of Object.keys(properties)) {
          if (properties[key] === null) delete file.properties[key]
        }
        const split = (ids) => (ids ? ids.split(',') : [])
        const removed = split(options.removeParents)
        file.parents = [
          ...(file.parents || []).filter((p) => !removed.includes(p)),
          ...split(options.addParents),
        ]
      }),
    },
  }
}

function createDriveApp() {
  const folders = new Map()
  return {
    __folders: folders,
    getFolderById: (id) => {
      if (!folders.has(id)) folders.set(id, createDriveFolder(id))
      return folders.get(id)
    },
    __reset: () => folders.clear(),
  }
}

function createDocumentApp() {
  const docs = new Map()
  return {
    openById: (id) => {
      if (!docs.has(id)) docs.set(id, createDocument(id))
      return docs.get(id)
    },
    __reset: () => docs.clear(),
    // Apps Script DocumentApp enums
    ParagraphHeading: { HEADING_3: 'HEADING_3' },
    Attribute: { BOLD: 'BOLD' },
  }
}

function createPropertiesService() {
  const userProperties = new Map()
  return {
    getUserProperties: () => ({
      getProperty: (key) =>
        userProperties.has(key) ? userProperties.get(key) : null,
      setProperty: (key, value) => userProperties.set(key, value),
      deleteProperty: (key) => userProperties.delete(key),
      __reset: () => userProperties.clear(),
    }),
    __reset: () => userProperties.clear(),
  }
}

/**
 * In-memory Properties store. `writes` records every change, in order, so a
 * test can assert that nothing was written.
 */
function createPropertyStore(initial = {}) {
  const values = new Map(Object.entries(initial))
  const writes = []
  return {
    writes,
    getProperty: (key) => (values.has(key) ? values.get(key) : null),
    getProperties: () => Object.fromEntries(values),
    setProperty: (key, value) => {
      writes.push(key)
      values.set(key, String(value))
    },
    deleteProperty: (key) => {
      writes.push(key)
      values.delete(key)
    },
  }
}

/** ScriptApp with real trigger bookkeeping. `initial` lists handler names. */
function createScriptApp(initial = []) {
  const makeTrigger = (handler, schedule = {}) => ({
    getHandlerFunction: () => handler,
    schedule,
  })
  const triggers = initial.map((handler) => makeTrigger(handler))
  return {
    WeekDay: { SUNDAY: 'WeekDay.SUNDAY' },
    getProjectTriggers: () => triggers.slice(),
    deleteTrigger: (trigger) => {
      const idx = triggers.indexOf(trigger)
      if (idx !== -1) triggers.splice(idx, 1)
    },
    newTrigger: (handler) => {
      const schedule = {}
      const builder = { timeBased: () => builder }
      const steps = [
        'everyMinutes',
        'everyHours',
        'everyDays',
        'onWeekDay',
        'atHour',
      ]
      steps.forEach((step) => {
        builder[step] = (value) => {
          schedule[step] = value
          return builder
        }
      })
      builder.create = () => {
        const trigger = makeTrigger(handler, schedule)
        triggers.push(trigger)
        return trigger
      }
      return builder
    },
    __handlers: () => triggers.map((t) => t.getHandlerFunction()),
  }
}

/**
 * LockService whose locks can be made unavailable (`available = false`) and
 * that runs `onAcquire` once a lock is taken, to simulate an overlapping run.
 */
function createLockService() {
  const createLock = () => {
    const lock = {
      available: true,
      held: false,
      waits: [],
      releases: 0,
      onAcquire: null,
      hasLock: () => lock.held,
      tryLock: (ms) => {
        lock.waits.push(ms)
        if (!lock.available) return false
        lock.held = true
        if (lock.onAcquire) lock.onAcquire()
        return true
      },
      releaseLock: () => {
        lock.held = false
        lock.releases++
      },
    }
    return lock
  }
  const script = createLock()
  const user = createLock()
  return {
    __script: script,
    __user: user,
    getScriptLock: () => script,
    getUserLock: () => user,
  }
}

/** Gmail thread with one message per `from` entry and the named labels. */
function createMailThread({ from = [], labels = [] } = {}) {
  return {
    getMessages: () => from.map((sender) => ({ getFrom: () => sender })),
    getLabels: () => labels.map((name) => createLabel(name)),
  }
}

function installGlobals(globals) {
  const gmail = createGmailApp()
  const drive = createDriveApp()
  const docs = createDocumentApp()
  const calendar = createCalendar()
  const spreadsheet = createSpreadsheet()
  const properties = createPropertiesService()
  const calendars = [calendar]

  globals.GmailApp = gmail
  globals.DriveApp = drive
  globals.DocumentApp = docs
  globals.CalendarApp = {
    getDefaultCalendar: () => calendar,
    getCalendarById: (id) => calendars.find((c) => c.id === id) || calendar,
    getAllCalendars: () => calendars.slice(),
    __addCalendar: (cal) => calendars.push(cal),
    __resetCalendars: () => {
      calendars.length = 0
      calendars.push(calendar)
    },
  }
  globals.SpreadsheetApp = {
    openById: (id) => spreadsheet,
    getActiveSpreadsheet: () => spreadsheet,
  }
  globals.PropertiesService = properties

  globals.__mocks = {
    gmail,
    drive,
    docs,
    calendar,
    spreadsheet,
    properties,
    createMessage,
    createBlob,
    createCalendarEvent,
  }
}

function resetAll(globals) {
  if (globals.__mocks) {
    globals.__mocks.gmail.__reset()
    globals.__mocks.drive.__reset()
    globals.__mocks.docs.__reset()
    globals.__mocks.calendar.__reset()
    globals.__mocks.spreadsheet.__reset()
    globals.__mocks.properties.__reset()
    if (globals.CalendarApp?.__resetCalendars) {
      globals.CalendarApp.__resetCalendars()
    }
  }
}

module.exports = {
  installGlobals,
  resetAll,
  createMessage,
  createBlob,
  createCalendarEvent,
  createCalendar,
  createPropertyStore,
  createScriptApp,
  createLockService,
  createMailThread,
  createSpreadsheetApp,
  createGmailService,
  createDriveService,
}
