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
 * Events the calendar reports as non-recurring keep a stable identity across
 * moves: the sync adopts their existing row even when the start changed.
 */
function isNonRecurring(event) {
  return (
    typeof event.isRecurringEvent === 'function' &&
    event.isRecurringEvent() === false
  )
}

function rowsToMap(rows) {
  // rows is array of arrays in eventToRow column order, keyed on ID plus start.
  const m = new Map()
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]
    if (!r?.[0]) continue
    m.set(getRowKey(r), { rowIndex: i + 2, values: r }) // assume header at row 1
  }
  return m
}

/**
 * Re-key existing rows that moved so the sync updates them in place and keeps
 * notes in extra columns. Rows are keyed on ID plus start. When it is unclear
 * which row an occurrence belongs to, nothing is paired and the sync deletes
 * and inserts instead: a lost note is visible, a note on the wrong event is not.
 *  - Non-recurring event: adopts one unmatched row with its ID (the first by
 *    row), wherever that row sits. Any other rows with that ID stay deletable.
 *  - Recurring event: pairs only when the ID has exactly one deletable row
 *    that is no longer wanted and exactly one wanted row with no match.
 */
function reconcileMovedOccurrences(
  desiredMap,
  existingMap,
  isDeletable,
  nonRecurringIds
) {
  const groupById = (entries) => {
    const m = new Map()
    for (const [key, v] of entries) {
      const id = Array.isArray(v) ? v[0] : v.values[0]
      if (!m.has(id)) m.set(id, [])
      m.get(id).push([key, v])
    }
    return m
  }
  const added = groupById(
    [...desiredMap.entries()].filter(([key]) => !existingMap.has(key))
  )
  const unmatched = [...existingMap.entries()].filter(
    ([key]) => !desiredMap.has(key)
  )
  const unmatchedById = groupById(unmatched)
  for (const [id, adds] of added) {
    if (adds.length !== 1) continue
    let candidates = unmatchedById.get(id) || []
    let pick = null
    if (nonRecurringIds && nonRecurringIds.has(id)) {
      pick = candidates.slice().sort((a, b) => a[1].rowIndex - b[1].rowIndex)[0]
    } else {
      candidates = candidates.filter(([, ex]) => isDeletable(ex))
      if (candidates.length === 1) pick = candidates[0]
    }
    if (!pick) continue
    existingMap.delete(pick[0])
    existingMap.set(adds[0][0], pick[1])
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

/**
 * Determine which existing rows should be deleted: rows for events no longer
 * present, but only when they fall inside the synced [start,end) window. Rows
 * outside the window or with invalid dates are preserved.
 *
 * @param {Map} existingMap - Map of row key -> { rowIndex, values }
 * @param {Map} desiredMap - Map of row key -> desired row
 * @param {Date} start - Sync window start
 * @param {Date} end - Sync window end
 * @returns {Array<number>} Row indexes to delete
 */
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
  const desiredMap = new Map(desired.map((r) => [getRowKey(r), r]))
  const nonRecurringIds = new Set(
    events.filter(isNonRecurring).map((e) => e.getId())
  )

  // Read existing rows
  const data = sheet.getDataRange().getValues()
  const body = data.slice(1)
  console.log('[syncCalendarToSheet] Existing rows:', body.length)
  const existingMap = rowsToMap(body)
  reconcileMovedOccurrences(
    desiredMap,
    existingMap,
    (ex) => isRowInWindow(ex, start, end),
    nonRecurringIds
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
