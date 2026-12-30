// @version 1.0.1
/**
 * GAS wrapper for Calendar to Sheets.
 *
 * Place configuration in `config.gs` using `SYNC_CONFIGS` (preferred) or the legacy
 * `SPREADSHEET_ID`/`SHEET_NAME`/`CALENDAR_ID` vars for a single mapping.
 * This file is primarily a wrapper that can run in Google Apps Script.
 *
 * Checkpoint logic processes data in chunks to work around timeouts found in personal GAS plans.
 */

const CHECKPOINT_PREFIX = 'calendar_to_sheets_last_sync_'
const DEFAULT_SYNC_WINDOW_MS = 365 * 24 * 60 * 60 * 1000 // 1 year in milliseconds
const TAIL_MERGE_WINDOW_MS = 10 * 60 * 1000 // 10 minutes
const DELETED_IDS_ALL = '*' // history unknown or too large: block all adoption
const DELETED_IDS_MAX_BYTES = 8000 // script properties hold about 9 KB (bytes)
// Column headings, in the same order as the values returned by eventToRowGAS
const HEADER_ROW = [
  'id',
  'title',
  'start',
  'end',
  'description',
  'location',
  'attendees',
]

function getConfigs() {
  if (typeof SYNC_CONFIGS !== 'undefined' && Array.isArray(SYNC_CONFIGS)) {
    // If SYNC_CONFIGS is an empty array, fall back to legacy mode
    if (SYNC_CONFIGS.length === 0) {
      return [
        {
          spreadsheetId:
            typeof SPREADSHEET_ID !== 'undefined' ? SPREADSHEET_ID : null,
          sheetName: typeof SHEET_NAME !== 'undefined' ? SHEET_NAME : 'Sheet1',
          calendarId: typeof CALENDAR_ID !== 'undefined' ? CALENDAR_ID : null,
        },
      ]
    }
    return SYNC_CONFIGS
  }
  // Legacy single-config support
  return [
    {
      spreadsheetId:
        typeof SPREADSHEET_ID !== 'undefined' ? SPREADSHEET_ID : null,
      sheetName: typeof SHEET_NAME !== 'undefined' ? SHEET_NAME : 'Sheet1',
      calendarId: typeof CALENDAR_ID !== 'undefined' ? CALENDAR_ID : null,
    },
  ]
}

function getConfig() {
  const cfgs = getConfigs()
  return cfgs[0] || null
}

/**
 * Get the checkpoint key for a given config.
 * Used to store/retrieve last sync timestamp for a calendar.
 */
function getCheckpointKey(cfg) {
  return CHECKPOINT_PREFIX + ((cfg && cfg.calendarId) || 'default')
}

/**
 * Load the last sync timestamp from properties storage.
 * If never synced, defaults to epoch.
 * If the stored checkpoint is invalid (NaN or corrupt), resets to epoch.
 */
function getLastSyncTime(cfg) {
  const key = getCheckpointKey(cfg)
  const stored = PropertiesService.getUserProperties().getProperty(key)
  // Check if a value exists (null means no property set)
  if (stored !== null && stored !== undefined) {
    const parsedTime = parseInt(stored)
    // Validate the parsed timestamp
    if (isNaN(parsedTime)) {
      console.log(
        '[getLastSyncTime] Invalid checkpoint detected (NaN), resetting to epoch'
      )
      return new Date(0)
    }
    const date = new Date(parsedTime)
    // Check if the date is valid (not Invalid Date)
    if (isNaN(date.getTime())) {
      console.log(
        '[getLastSyncTime] Invalid checkpoint detected (Invalid Date), resetting to epoch'
      )
      return new Date(0)
    }
    return date
  }

  // Default to epoch if no checkpoint exists
  const defaultStart = new Date(0)
  console.log(
    '[getLastSyncTime] Defaulting to epoch:',
    defaultStart.toISOString()
  )
  return defaultStart
}

/**
 * Save the current sync timestamp to properties storage.
 */
function saveLastSyncTime(cfg, timestamp) {
  const key = getCheckpointKey(cfg)
  console.log(
    '[saveLastSyncTime] Saving checkpoint for calendar:',
    cfg?.calendarId || 'default',
    'timestamp:',
    timestamp.toISOString()
  )
  PropertiesService.getUserProperties().setProperty(
    key,
    timestamp.getTime().toString()
  )
  console.log('[saveLastSyncTime] Checkpoint saved with key:', key)
}

/**
 * Properties key for the IDs whose rows earlier chunks of an unfinished run
 * deleted. Kept next to the checkpoint so a resumed run still knows them.
 */
function getDeletedIdsKey(cfg) {
  return getCheckpointKey(cfg) + '_deletedIds'
}

/**
 * Load the deleted-ID history saved with the checkpoint. A value that cannot
 * be read is treated as "unknown", which blocks all non-recurring adoption
 * ('*') rather than risking a note on the wrong event.
 */
function loadDeletedIds(cfg) {
  const stored = PropertiesService.getUserProperties().getProperty(
    getDeletedIdsKey(cfg)
  )
  if (stored === null || stored === undefined) return new Set()
  try {
    const ids = JSON.parse(stored)
    if (Array.isArray(ids)) return new Set(ids)
  } catch (e) {
    // fall through to the conservative result
  }
  return new Set([DELETED_IDS_ALL])
}

/**
 * Length of a string in UTF-8 bytes (the property limit is in bytes, and IDs
 * may hold non-ASCII characters).
 */
function utf8ByteLength(str) {
  let bytes = 0
  for (const ch of str) {
    const cp = ch.codePointAt(0)
    bytes += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4
  }
  return bytes
}

/**
 * Save the deleted-ID history with the checkpoint. A script property holds
 * about 9 KB, so an oversized history collapses to '*' (block all adoption).
 */
function saveDeletedIds(cfg, deletedIds) {
  const props = PropertiesService.getUserProperties()
  const key = getDeletedIdsKey(cfg)
  if (!deletedIds || deletedIds.size === 0) {
    props.deleteProperty(key)
    return
  }
  let json = JSON.stringify([...deletedIds])
  if (utf8ByteLength(json) > DELETED_IDS_MAX_BYTES) {
    json = JSON.stringify([DELETED_IDS_ALL])
  }
  props.setProperty(key, json)
}

/**
 * Clear checkpoint for a calendar (useful for full re-sync).
 */
function clearCheckpoint(cfg) {
  const key = getCheckpointKey(cfg)
  PropertiesService.getUserProperties().deleteProperty(getDeletedIdsKey(cfg))
  console.log(
    '[clearCheckpoint] Clearing checkpoint for calendar:',
    cfg?.calendarId || 'default'
  )
  PropertiesService.getUserProperties().deleteProperty(key)
  console.log('[clearCheckpoint] Checkpoint cleared with key:', key)
}

/**
 * Sanitize a value to prevent formula injection in spreadsheets.
 * If a string effectively starts with =, +, -, or @ (ignoring leading
 * whitespace/control characters), prefix it with a single quote
 * to force it to be treated as literal text rather than a formula.
 */
function sanitizeValue(val) {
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
  return isNaN(date.getTime()) ? null : date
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

/**
 * Non-recurring events keep a stable identity across moves: the sync adopts
 * their existing row even when the start changed, if only one row could match.
 */
function isNonRecurringGAS(event) {
  return (
    typeof event.isRecurringEvent === 'function' &&
    event.isRecurringEvent() === false
  )
}

/**
 * Whether a row is inside the synced window. getEvents excludes events starting
 * at the window end, so the end is exclusive.
 */
function isRowStartInWindow(ex, start, end) {
  const eventStart = ex.values[2] ? new Date(ex.values[2]) : null
  return !!eventStart && eventStart >= start && eventStart < end
}

/**
 * Re-key existing rows that moved so the sync updates them in place and keeps
 * notes in extra columns. Rows are keyed on ID plus start. When it is unclear
 * which row an occurrence belongs to, nothing is paired and the sync deletes
 * and inserts instead: a lost note is visible, a note on the wrong event is not.
 *  - Non-recurring event: adopts the unmatched row with its ID, wherever that
 *    row sits, but only when there is exactly one. A series that became a
 *    one-off can leave several; those all stay deletable. An ID whose rows
 *    were deleted in an earlier chunk of the same run is never adopted into,
 *    since the one row left may be a remainder of those several.
 *  - Recurring event: pairs only when the ID has exactly one deletable row
 *    that is no longer wanted and exactly one wanted row with no match.
 */
function reconcileMovedOccurrencesGAS(
  desiredMap,
  existingMap,
  isDeletable,
  nonRecurringIds,
  deletedIds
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
    if (nonRecurringIds?.has(id)) {
      if (deletedIds?.has(id) || deletedIds?.has(DELETED_IDS_ALL)) continue
    } else {
      candidates = candidates.filter(([, ex]) => isDeletable(ex))
    }
    if (candidates.length !== 1) continue
    const [oldKey, ex] = candidates[0]
    existingMap.delete(oldKey)
    existingMap.set(adds[0][0], ex)
  }
}

function eventToRowGAS(event) {
  const id = event.getId()
  const title = sanitizeValue(event.getTitle())
  const start = event.getStartTime().toISOString()
  const end = event.getEndTime().toISOString()
  const description = sanitizeValue(event.getDescription() || '')
  const location = sanitizeValue(event.getLocation() || '')
  const attendees = sanitizeValue(
    (event.getGuestList() || []).map((g) => g.getEmail()).join(',')
  )
  return [id, title, start, end, description, location, attendees]
}

function getOrCreateSheet(ss, sheetName) {
  const resolvedName = sheetName || 'Sheet1'
  let sheet = ss.getSheetByName(resolvedName)
  if (!sheet && typeof ss.insertSheet === 'function') {
    sheet = ss.insertSheet(resolvedName)
  }
  return sheet || ss.getSheets()[0]
}

function _syncCalendarToSheetGAS(cfg, start, end, deletedIds) {
  console.log('[_syncCalendarToSheetGAS] Starting sync with config:', {
    calendarId: cfg?.calendarId,
    spreadsheetId: cfg?.spreadsheetId,
    sheetName: cfg?.sheetName,
  })
  console.log('[_syncCalendarToSheetGAS] Date range:', { start, end })

  const calendar =
    cfg && cfg.calendarId
      ? CalendarApp.getCalendarById(cfg.calendarId)
      : CalendarApp.getDefaultCalendar()
  const ss =
    cfg && cfg.spreadsheetId
      ? SpreadsheetApp.openById(cfg.spreadsheetId)
      : SpreadsheetApp.getActiveSpreadsheet()
  const sheet = getOrCreateSheet(
    ss,
    cfg && cfg.sheetName ? cfg.sheetName : 'Sheet1'
  )

  const events = calendar.getEvents(start, end)
  console.log('[_syncCalendarToSheetGAS] Fetched events:', events.length)
  const desired = events.map(eventToRowGAS)
  const nonRecurringIds = new Set(
    events.filter(isNonRecurringGAS).map((e) => e.getId())
  )
  const desiredMap = new Map(desired.map((r) => [getRowKey(r), r]))

  // Ensure the header row exists before reading data so the first event
  // row is never mistaken for a header on a brand-new/empty sheet.
  if (typeof ensureHeader === 'function') {
    ensureHeader(sheet)
  }
  let data = sheet.getDataRange().getValues()
  // Ensure header row exists; if sheet is empty or first row is blank, create headers.
  if (
    !data ||
    data.length === 0 ||
    (data.length === 1 &&
      data[0].every(function (cell) {
        return cell === '' || cell === null
      }))
  ) {
    sheet.getRange(1, 1, 1, HEADER_ROW.length).setValues([HEADER_ROW])
    data = sheet.getDataRange().getValues()
  }
  const body = data.slice(1)
  console.log('[_syncCalendarToSheetGAS] Existing rows in sheet:', body.length)

  const existingMap = new Map()
  for (let i = 0; i < body.length; i++) {
    const r = body[i]
    if (!r || !r[0]) continue
    existingMap.set(getRowKey(r), {
      rowIndex: i + 2,
      values: r,
    })
  }
  reconcileMovedOccurrencesGAS(
    desiredMap,
    existingMap,
    (ex) => isRowStartInWindow(ex, start, end),
    nonRecurringIds,
    deletedIds
  )

  // Upsert
  let updateCount = 0
  let insertCount = 0
  for (const [key, row] of desiredMap.entries()) {
    if (existingMap.has(key)) {
      const ex = existingMap.get(key)
      // shallow compare
      let equal = true
      for (let i = 0; i < row.length; i++) {
        const cell = ex.values[i]
        // Sheets may return start/end cells as Dates; rows hold ISO strings
        const value = cell instanceof Date ? cell.toISOString() : cell
        if (value !== row[i]) {
          equal = false
          break
        }
      }
      if (!equal) {
        console.log('[_syncCalendarToSheetGAS] Updating event:', key)
        sheet.getRange(ex.rowIndex, 1, 1, row.length).setValues([row])
        updateCount++
      }
    } else {
      console.log('[_syncCalendarToSheetGAS] Inserting new event:', key)
      sheet.appendRow(row)
      insertCount++
    }
  }
  console.log(
    '[_syncCalendarToSheetGAS] Updates:',
    updateCount,
    'Inserts:',
    insertCount
  )

  // Delete removed events that fall within the sync window [start, end)
  // This prevents wiping historical events outside the current sync range.
  const toDelete = []
  for (const [key, ex] of existingMap.entries()) {
    if (!desiredMap.has(key)) {
      // Only delete if the event's start time falls within the sync window
      if (isRowStartInWindow(ex, start, end)) {
        toDelete.push(ex.rowIndex)
        if (deletedIds) deletedIds.add(ex.values[0])
      }
    }
  }
  console.log('[_syncCalendarToSheetGAS] Deleting rows:', toDelete.length)
  // Save the history before deleting: a run killed mid-delete must not lose it
  if (toDelete.length > 0 && deletedIds) saveDeletedIds(cfg, deletedIds)
  toDelete.sort((a, b) => b - a).forEach((r) => sheet.deleteRow(r))
  console.log('[_syncCalendarToSheetGAS] Sync complete')
}

function syncCalendarToSheetGAS(startIso, endIso) {
  const cfg = getConfig()
  const checkpoint = getLastSyncTime(cfg)
  const now = new Date()
  const explicitStart = parseDateArg(startIso)
  let start = explicitStart || checkpoint
  const end = parseDateArg(endIso) || now

  // Validate: if checkpoint is in the future, reset it
  if (start > end) {
    console.log(
      '[syncCalendarToSheetGAS] Warning: start time is after end time, resetting checkpoint'
    )
    clearCheckpoint(cfg)
    start = getLastSyncTime(cfg)
  }

  if (
    explicitStart &&
    now.getTime() - start.getTime() <= DEFAULT_SYNC_WINDOW_MS
  ) {
    start = new Date(start.getTime() - DEFAULT_SYNC_WINDOW_MS)
  }

  // Sync in chunks to prevent timeouts
  // After each chunk, checkpoint progress so we can resume if interrupted
  let currentStart = start
  let iterationCount = 0
  const maxIterations = 100 // Safety limit to prevent infinite loops
  const deletedIds = loadDeletedIds(cfg) // IDs whose rows earlier chunks deleted

  while (currentStart < end && iterationCount < maxIterations) {
    // Calculate the end of this chunk (SYNC_WINDOW from current start, but not beyond target end)
    const chunkEnd = new Date(currentStart.getTime() + DEFAULT_SYNC_WINDOW_MS)
    let effectiveEnd = chunkEnd < end ? chunkEnd : end
    if (
      chunkEnd < end &&
      end.getTime() - chunkEnd.getTime() <= TAIL_MERGE_WINDOW_MS
    ) {
      effectiveEnd = end
    }

    console.log('[syncCalendarToSheetGAS] Syncing chunk:', {
      start: currentStart.toISOString(),
      end: effectiveEnd.toISOString(),
    })

    _syncCalendarToSheetGAS(cfg, currentStart, effectiveEnd, deletedIds)

    // Checkpoint after each successful chunk
    saveDeletedIds(cfg, deletedIds)
    saveLastSyncTime(cfg, effectiveEnd)
    console.log(
      '[syncCalendarToSheetGAS] Checkpointed:',
      effectiveEnd.toISOString()
    )

    // Move to next chunk
    currentStart = effectiveEnd
    iterationCount++
  }

  if (currentStart >= end) {
    // Run finished: the history only matters for resuming an interrupted run
    saveDeletedIds(cfg, null)
  }

  if (iterationCount >= maxIterations) {
    console.log(
      '[syncCalendarToSheetGAS] Warning: reached maximum iteration limit'
    )
  }
}

/**
 * Sync every configured calendar. Can be scheduled directly as a time-driven
 * trigger: the event object it receives is not a date, so it is ignored.
 *
 * @param {string|Date} [startIso] - Window start; defaults to the checkpoint
 * @param {string|Date} [endIso] - Window end; defaults to now
 */
function syncAllCalendarsToSheetsGAS(startIso, endIso) {
  const cfgs = getConfigs()
  for (let i = 0; i < cfgs.length; i++) {
    try {
      const checkpoint = getLastSyncTime(cfgs[i])
      const now = new Date()
      let start = parseDateArg(startIso) || checkpoint
      const end = parseDateArg(endIso) || now

      // Validate: if checkpoint is in the future, reset it
      if (start > end) {
        console.log(
          '[syncAllCalendarsToSheetsGAS] Warning: start time is after end time for calendar',
          cfgs[i].calendarId,
          ', resetting checkpoint'
        )
        clearCheckpoint(cfgs[i])
        start = getLastSyncTime(cfgs[i])
      }

      if (now.getTime() - start.getTime() <= DEFAULT_SYNC_WINDOW_MS) {
        start = new Date(start.getTime() - DEFAULT_SYNC_WINDOW_MS)
      }

      // Sync in 1-year chunks to prevent timeouts
      // After each chunk, checkpoint progress so we can resume if interrupted
      let currentStart = start
      let iterationCount = 0
      const maxIterations = 100 // Safety limit to prevent infinite loops
      const deletedIds = loadDeletedIds(cfgs[i]) // IDs whose rows earlier chunks deleted

      while (currentStart < end && iterationCount < maxIterations) {
        // Calculate the end of this chunk (1 year from current start, but not beyond target end)
        const chunkEnd = new Date(
          currentStart.getTime() + DEFAULT_SYNC_WINDOW_MS
        )
        let effectiveEnd = chunkEnd < end ? chunkEnd : end
        if (
          chunkEnd < end &&
          end.getTime() - chunkEnd.getTime() <= TAIL_MERGE_WINDOW_MS
        ) {
          effectiveEnd = end
        }

        console.log(
          '[syncAllCalendarsToSheetsGAS] Syncing chunk for calendar',
          cfgs[i].calendarId,
          ':',
          { start: currentStart.toISOString(), end: effectiveEnd.toISOString() }
        )

        _syncCalendarToSheetGAS(cfgs[i], currentStart, effectiveEnd, deletedIds)

        // Checkpoint after each successful chunk
        saveDeletedIds(cfgs[i], deletedIds)
        saveLastSyncTime(cfgs[i], effectiveEnd)
        console.log(
          '[syncAllCalendarsToSheetsGAS] Checkpointed calendar',
          cfgs[i].calendarId,
          ':',
          effectiveEnd.toISOString()
        )

        // Move to next chunk
        currentStart = effectiveEnd
        iterationCount++
      }

      if (currentStart >= end) {
        saveDeletedIds(cfgs[i], null)
      }

      if (iterationCount >= maxIterations) {
        console.log(
          '[syncAllCalendarsToSheetsGAS] Warning: reached maximum iteration limit for calendar',
          cfgs[i].calendarId
        )
      }
    } catch (e) {
      // Log and continue with other calendars; do not advance checkpoint on failure
      if (typeof Logger !== 'undefined' && Logger.log) {
        Logger.log(
          'Error syncing calendar "' +
            ((cfgs[i] && cfgs[i].calendarId) || 'default') +
            '": ' +
            e
        )
      }
    }
  }
}

/**
 * Full resync: clears the sheet and checkpoint(s), then resyncs calendar(s) from the beginning of time (epoch).
 *
 * @param {number|null} configIndex - Index of specific config to resync, or null/undefined to resync all
 *
 * Uses chunking logic to process large date ranges in 1-year increments, preventing timeouts.
 * Checkpoints are saved after each chunk, allowing resumption if interrupted.
 */
function fullResyncCalendarToSheetGAS(configIndex) {
  const cfgs = getConfigs()
  const start = new Date(0)
  const end = new Date()

  // If configIndex is specified, sync only that config
  if (configIndex !== null && configIndex !== undefined) {
    const cfg = cfgs[configIndex]
    if (cfg) {
      clearCheckpoint(cfg)
      // Clear sheet content (except header) before full resync
      const ss =
        cfg && cfg.spreadsheetId
          ? SpreadsheetApp.openById(cfg.spreadsheetId)
          : SpreadsheetApp.getActiveSpreadsheet()
      const sheet = getOrCreateSheet(
        ss,
        cfg && cfg.sheetName ? cfg.sheetName : 'Sheet1'
      )
      const data = sheet.getDataRange().getValues()
      if (data.length > 1) {
        sheet.deleteRows(2, data.length - 1)
      }
      _syncCalendarToSheetGAS(cfg, start, end)
      saveLastSyncTime(cfg, new Date())
    }
  } else {
    // Otherwise, sync all configs
    // First loop: clear checkpoints and sheets for all configs
    for (let i = 0; i < cfgs.length; i++) {
      try {
        clearCheckpoint(cfgs[i])
        // Clear sheet content (except header) before full resync
        const ss =
          cfgs[i] && cfgs[i].spreadsheetId
            ? SpreadsheetApp.openById(cfgs[i].spreadsheetId)
            : SpreadsheetApp.getActiveSpreadsheet()
        const sheet = getOrCreateSheet(
          ss,
          cfgs[i] && cfgs[i].sheetName ? cfgs[i].sheetName : 'Sheet1'
        )
        const data = sheet.getDataRange().getValues()
        if (data.length > 1) {
          sheet.deleteRows(2, data.length - 1)
        }
      } catch (e) {
        if (typeof Logger !== 'undefined' && Logger.log) {
          Logger.log(
            'Error clearing calendar "' +
              ((cfgs[i] && cfgs[i].calendarId) || 'default') +
              '": ' +
              e
          )
        }
      }
    }
    // Use syncAllCalendarsToSheetsGAS which handles chunking and error handling
    syncAllCalendarsToSheetsGAS(start.toISOString(), end.toISOString())
  }
}

// Export for testing in Node environments
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    getConfigs,
    getConfig,
    eventToRowGAS,
    sanitizeValue,
    syncCalendarToSheetGAS,
    syncAllCalendarsToSheetsGAS,
    getLastSyncTime,
    saveLastSyncTime,
    clearCheckpoint,
    getCheckpointKey,
    getDeletedIdsKey,
    loadDeletedIds,
    saveDeletedIds,
    fullResyncCalendarToSheetGAS,
  }
}
