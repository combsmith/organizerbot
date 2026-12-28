/**
 * Calendar to Sheets utilities.
 *
 * Designed to be testable outside of Google Apps Script by accepting
 * calendar and sheet objects that match the minimal interfaces used.
 */

function sanitizeValue(val) {
  // Prevent formula injection by prefixing formula metacharacters with '
  // Also catches leading whitespace/control chars followed by formula chars
  if (typeof val === 'string' && /^[\x00-\x20]*[=+\-@]/.test(val)) {
    return "'" + val
  }
  return val
}

/**
 * Parse a caller-supplied date bound. Returns null for anything that is not a
 * valid Date or date string, such as the event object that time-driven triggers
 * pass as the first argument, so callers can fall back to their default.
 */
function parseDateArg(value) {
  if (typeof value !== 'string' && !(value instanceof Date)) return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

/**
 * Build the key that identifies a row: event ID plus start time. All occurrences
 * of a recurring event share one ID, so the ID alone is not unique. The start is
 * normalized because Sheets may return the cell as a Date instead of a string.
 */
function getRowKey(row) {
  const id = row[0]
  const start = row[2]
  if (!start) return id
  const date = parseDateArg(start)
  return id + '|' + (date ? date.toISOString() : start)
}

function eventToRow(event) {
  const id = event.getId()
  const title = sanitizeValue(event.getTitle())
  const start = event.getStartTime().toISOString()
  const end = event.getEndTime().toISOString()
  const description = sanitizeValue(event.getDescription() || '')
  const location = sanitizeValue(event.getLocation() || '')
  const attendees = (event.getGuestList() || [])
    .map((g) => g.getEmail())
    .join(',')
  return [id, title, start, end, description, location, attendees]
}

/**
 * Events the calendar reports as non-recurring keep a stable identity: the event
 * ID alone, so a moved event updates its row in place. Recurring events (and
 * events that do not say) are keyed on ID plus start, one row per occurrence.
 */
function isNonRecurring(event) {
  return (
    typeof event.isRecurringEvent === 'function' &&
    event.isRecurringEvent() === false
  )
}

function getEventKey(event, row) {
  return isNonRecurring(event) ? row[0] : getRowKey(row)
}

function rowsToMap(rows, idKeyed) {
  // rows is array of arrays in eventToRow column order. IDs in idKeyed (a Set of
  // non-recurring event IDs) are keyed on the ID alone.
  const m = new Map()
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]
    if (!r?.[0]) continue
    const key = idKeyed?.has(r[0]) ? r[0] : getRowKey(r)
    m.set(key, { rowIndex: i + 2, values: r }) // assume header at row 1
  }
  return m
}

/**
 * Pair occurrences of a recurring event that moved inside the sync window: an
 * existing row that is about to be deleted and a desired row with no existing
 * match, both for the same event ID. Re-keying the existing row makes the sync
 * update it in place, so notes in extra columns survive. Rows are paired in
 * start order, and only rows the sync would delete anyway are touched.
 */
function reconcileMovedOccurrences(desiredMap, existingMap, isDeletable) {
  const added = [...desiredMap.entries()]
    .filter(([key]) => !existingMap.has(key))
    .sort((a, b) => new Date(a[1][2]) - new Date(b[1][2]))
  const gone = [...existingMap.entries()]
    .filter(([key, ex]) => !desiredMap.has(key) && isDeletable(ex))
    .sort((a, b) => new Date(a[1].values[2]) - new Date(b[1].values[2]))
  for (const [newKey, row] of added) {
    const i = gone.findIndex(([, ex]) => ex.values[0] === row[0])
    if (i === -1) continue
    const [[oldKey, ex]] = gone.splice(i, 1)
    existingMap.delete(oldKey)
    existingMap.set(newKey, ex)
  }
}

function rowsEqual(a, b) {
  // Compare only the first a.length columns. This allows b to have extra trailing
  // columns (e.g., user notes) without affecting equality.
  // If b is shorter than a, b[i] will be undefined and won't match a[i].
  for (let i = 0; i < a.length; i++) {
    const valA = a[i]
    const valB = b[i]

    if (valA === valB) continue

    // Handle Date comparison (a is ISO string, b is Date object from sheet)
    if (typeof valA === 'string' && valB instanceof Date) {
      const dateA = new Date(valA)
      if (!Number.isNaN(dateA.getTime()) && dateA.getTime() === valB.getTime())
        continue
    }

    // Handle sanitized formula comparison (a has leading ', b does not)
    if (
      typeof valA === 'string' &&
      valA.startsWith("'") &&
      valA.slice(1) === valB
    ) {
      continue
    }

    return false
  }
  return true
}

function ensureHeader(sheet) {
  // Ensure the sheet has a proper header row. If the sheet is empty or the first row
  // doesn't look like our expected header, create/replace it.
  const expectedHeader = [
    'id',
    'title',
    'start',
    'end',
    'description',
    'location',
    'attendees',
  ]

  const data = sheet.getDataRange().getValues()

  // If sheet is completely empty, add header
  if (!data || data.length === 0) {
    sheet.getRange(1, 1, 1, expectedHeader.length).setValues([expectedHeader])
    return
  }

  // Check if first row matches expected header
  const firstRow = data[0]
  const isValidHeader =
    firstRow &&
    firstRow.length >= expectedHeader.length &&
    firstRow[0] === 'id' &&
    firstRow[1] === 'title' &&
    firstRow[2] === 'start' &&
    firstRow[3] === 'end'

  // If first row doesn't look like a header, insert one at the top
  if (!isValidHeader) {
    sheet.insertRowBefore(1)
    sheet.getRange(1, 1, 1, expectedHeader.length).setValues([expectedHeader])
  }
}

/**
 * Upsert desired rows into the sheet: update rows whose content changed and
 * collect brand-new rows for insertion.
 *
 * @param {Map} desiredMap - Map of row key -> desired row
 * @param {Map} existingMap - Map of row key -> { rowIndex, values }
 * @param {Object} sheet - Sheet object
 * @returns {{ updateCount: number, rowsToInsert: Array }}
 */
function applyUpserts(desiredMap, existingMap, sheet) {
  let updateCount = 0
  const rowsToInsert = []

  for (const [key, row] of desiredMap.entries()) {
    if (!existingMap.has(key)) {
      rowsToInsert.push(row)
      continue
    }
    const ex = existingMap.get(key)
    if (!rowsEqual(row, ex.values)) {
      // update
      console.log('[syncCalendarToSheet] Updating row for event:', key)
      sheet.getRange(ex.rowIndex, 1, 1, row.length).setValues([row])
      updateCount++
    }
  }

  return { updateCount, rowsToInsert }
}

/**
 * Append new rows to the sheet, using a single batched setValues when possible
 * and falling back to appendRow for minimal sheet mocks.
 *
 * @param {Object} sheet - Sheet object
 * @param {Array} rowsToInsert - Rows to append
 */
function insertNewRows(sheet, rowsToInsert) {
  if (rowsToInsert.length === 0) return

  console.log(
    '[syncCalendarToSheet] Inserting new events:',
    rowsToInsert.length
  )
  if (typeof sheet.getLastRow === 'function') {
    sheet
      .getRange(
        sheet.getLastRow() + 1,
        1,
        rowsToInsert.length,
        rowsToInsert[0].length
      )
      .setValues(rowsToInsert)
  } else {
    rowsToInsert.forEach((row) => sheet.appendRow(row))
  }
}

/**
 * Determine which existing rows should be deleted: rows for events no longer
 * present, but only when their start time falls inside the synced [start,end]
 * window. Rows outside the window or with invalid dates are preserved.
 *
 * @param {Map} existingMap - Map of row key -> { rowIndex, values }
 * @param {Map} desiredMap - Map of row key -> desired row
 * @param {Date} start - Sync window start
 * @param {Date} end - Sync window end
 * @returns {Array<number>} Row indexes to delete
 */
/**
 * Whether a sheet row falls inside the synced window. getEvents excludes events
 * starting at the window end, so the end is exclusive. An event is included when
 * it overlaps the window; a zero-length event counts when it starts at `start`.
 */
function isRowInWindow(ex, start, end) {
  const rowStart = ex.values[2] // start is at index 2
  const rowEnd = ex.values[3] // end is at index 3
  if (!rowStart || !rowEnd) return false
  const rowStartTime = new Date(rowStart)
  const rowEndTime = new Date(rowEnd)
  return (
    !Number.isNaN(rowStartTime.getTime()) &&
    !Number.isNaN(rowEndTime.getTime()) &&
    rowStartTime < end &&
    (rowEndTime > start || rowStartTime.getTime() === start.getTime())
  )
}

function computeDeletableRows(existingMap, desiredMap, start, end) {
  const toDelete = []
  for (const [key, ex] of existingMap.entries()) {
    if (desiredMap.has(key)) continue
    if (isRowInWindow(ex, start, end)) {
      console.log('[syncCalendarToSheet] Marking event for deletion:', key)
      toDelete.push(ex.rowIndex)
    } else {
      // Missing/invalid dates or outside the window: preserve historical data
      console.log('[syncCalendarToSheet] Preserving event outside window:', key)
    }
  }
  return toDelete
}

async function syncCalendarToSheet(
  calendar,
  sheet,
  { start: startArg, end: endArg } = {}
) {
  const start = parseDateArg(startArg) || new Date(0)
  const end =
    parseDateArg(endArg) || new Date(Date.now() + 365 * 24 * 60 * 60 * 1000)

  // Ensure header row exists
  ensureHeader(sheet)
  console.log('[syncCalendarToSheet] Starting sync with date range:', {
    start,
    end,
  })
  // Fetch events
  const events = calendar.getEvents(start, end)
  console.log('[syncCalendarToSheet] Fetched events:', events.length)
  const desired = events.map(eventToRow)
  const desiredMap = new Map(
    desired.map((r, i) => [getEventKey(events[i], r), r])
  )
  const idKeyed = new Set(events.filter(isNonRecurring).map((e) => e.getId()))

  // Read existing rows
  const data = sheet.getDataRange().getValues()
  const body = data.slice(1)
  console.log('[syncCalendarToSheet] Existing rows:', body.length)
  const existingMap = rowsToMap(body, idKeyed)
  reconcileMovedOccurrences(desiredMap, existingMap, (ex) =>
    isRowInWindow(ex, start, end)
  )

  // Upsert: update changed rows, collect new rows, then insert them
  const { updateCount, rowsToInsert } = applyUpserts(
    desiredMap,
    existingMap,
    sheet
  )
  insertNewRows(sheet, rowsToInsert)

  console.log(
    '[syncCalendarToSheet] Updates:',
    updateCount,
    'Inserts:',
    rowsToInsert.length
  )

  // Delete rows for events that no longer exist, but only if they fall within
  // the synced time window to avoid deleting rows from events outside [start,end]
  const toDelete = computeDeletableRows(existingMap, desiredMap, start, end)
  // delete from bottom to top
  console.log('[syncCalendarToSheet] Deleting rows:', toDelete.length)
  toDelete
    .slice()
    .sort((a, b) => b - a)
    .forEach((r) => sheet.deleteRow(r))
  console.log('[syncCalendarToSheet] Sync complete')
}

module.exports = {
  eventToRow,
  syncCalendarToSheet,
  rowsEqual,
  rowsToMap,
  ensureHeader,
}
