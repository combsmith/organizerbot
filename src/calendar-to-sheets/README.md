# calendar-to-sheets

Google Apps Script that syncs events from a user's primary Google Calendar into a Google Sheet.

Features:

- Writes full event details (id, title, start, end, description, location, attendees) into a sheet row.
- Writes one row per occurrence of a recurring event. Rows are matched on event ID plus start time.
- Updates existing rows when an event changes (no duplicates).
- Keeps notes you added in extra columns when an event moves, within these limits. A **non-recurring event** keeps its row and note when only one old row could match, even if it moves back to an earlier sync chunk or its old row is older than the sync window. The note is lost when the event moves to a later chunk (for example, from before the last sync to after it) or past the end of the sync window (for example, postponed to a future date). An **occurrence of a recurring event** keeps its note only when the old and new times fall in the same sync chunk and it is the single removed row and single added row for that event. In any unclear case the row is deleted and re-added, so the note is lost rather than attached to the wrong occurrence. A row is only removed when its start is inside the sync window (the window end is exclusive, like Google Calendar).
  - **A cancelled occurrence looks like a move.** Its note can move to another occurrence of the same event that first appears in the same sync, including one that has simply started since the last sync.
  - **A one-off that starts later can still get an old note.** If a series becomes a one-off on a future date while exactly one old row is older than the sync window, a later sync gives the one-off that row and its note. Clear the note by hand.
  - **When a series becomes a one-off event**, the row with the same start keeps its note. If the event also moved and several old rows could match, no note is carried over. Rows older than the sync window stay in the sheet until you clear the checkpoint and run a normal sync.
- Removes rows when events are deleted from the calendar.

## Sync Process

```mermaid
sequenceDiagram
    participant GAS as Apps Script<br/>(Trigger)
    participant Cal as Google Calendar
    participant Sheet as Google Sheet
    participant Props as Script Properties

    GAS->>Props: Get last sync timestamp
    Props-->>GAS: Return checkpoint

    loop Each SYNC_WINDOW chunk
        GAS->>Cal: Fetch events for chunk
        Cal-->>GAS: Return events

        GAS->>GAS: Match events to<br/>existing rows

        GAS->>Sheet: Insert new event rows
        GAS->>Sheet: Update changed rows
        GAS->>Sheet: Delete removed rows
        Sheet-->>GAS: Rows updated

        GAS->>Props: Save chunk checkpoint
        Props-->>GAS: Checkpoint saved
    end
```

Testing & development

- Unit tests are implemented with Jest. Run `npm test` from the repo root.
- Tests are designed to run locally using the repository's `test-utils` mocks.

Usage

- The runnable Apps Script entry points live in `code.gs` and configuration values are in `config.gs`.
- Configuration now supports multiple calendar->sheet mappings via `SYNC_CONFIGS` in `config.gs` (preferred). Legacy single mapping using `SPREADSHEET_ID`, `SHEET_NAME`, and `CALENDAR_ID` is still supported.
- Use the GAS wrapper `syncCalendarToSheetGAS(startIso, endIso)` for a single mapping (legacy behavior) or `syncAllCalendarsToSheetsGAS(startIso, endIso)` to sync all mappings defined in `SYNC_CONFIGS`. Both functions accept optional `startIso`/`endIso` ISO timestamps (or `Date` objects); any other value is ignored and the default is used.
- To run on a schedule, point a time-driven trigger directly at `syncAllCalendarsToSheetsGAS`. No wrapper function is needed: the event object that triggers pass in is ignored and the sync resumes from its checkpoint.
- The core, testable logic lives under `src/` (`eventToRow`, `syncCalendarToSheet`, etc.) and is exercised by the included Jest tests.

## Sync window

By default a sync ends at **now**, so **upcoming events are not included**. An event is added by the first sync that runs after it starts. To include upcoming events, run a sync with an explicit end date, for example `syncAllCalendarsToSheetsGAS('2026-01-01', '2026-12-31')`. The next scheduled run resets a checkpoint that is in the future and re-syncs from the beginning.

## Sheet columns

New sheets get this header row, in the same order as the data:

`id`, `title`, `start`, `end`, `description`, `location`, `attendees`

Existing sheets are not changed. If your sheet has the 11 headings written by an earlier version (`Event ID`, `Title`, … `Guests`), replace row 1 with the 7 headings above; the data rows are already in this order.

Earlier versions also kept only one row per recurring event. Scheduled syncs add the missing occurrences from roughly the last year; to add older ones, clear the checkpoint and run a normal sync; this keeps your notes. `fullResyncCalendarToSheetGAS(0)` also works but deletes and rewrites every data row, including any notes you added in extra columns.

## Configuration

<!-- settings-table:start (generated from tools.json by scripts/update-settings-tables.js) -->

| Setting         | Needed      | Default  | Set in      | What it does                                                              |
| --------------- | ----------- | -------- | ----------- | ------------------------------------------------------------------------- |
| `spreadsheetId` | Required    | None     | `config.gs` | ID of the Google Sheet that receives the events.                          |
| `calendarId`    | Recommended | None     | `config.gs` | ID of the calendar to sync. When it is empty, your main calendar is used. |
| `sheetName`     | Optional    | `Sheet1` | `config.gs` | Name of the tab to write to. It is created if it does not exist.          |

<!-- settings-table:end -->

### Option A — Web-based configuration (recommended)

If you deployed the script via the browser-based deployment page (`deploy/index.html`), a **Step 4: Configure** panel appears automatically after deployment. Use the calendar dropdown to select your Google Calendar and the Drive Picker to choose the destination spreadsheet, then click **Save Configuration**. This writes `config.gs` directly to your Apps Script project — no manual editing required.

### Option B — Manual configuration

Edit `config.gs` in the Apps Script editor and update the `SYNC_CONFIGS` array:

```javascript
var SYNC_CONFIGS = [
  {
    // The Google Calendar ID to sync (find it in Google Calendar Settings → Integrate calendar)
    // Use "primary" for your main calendar
    calendarId: 'primary',

    // The Google Spreadsheet ID (found in the Sheet URL between /d/ and /edit)
    spreadsheetId: 'YOUR_SPREADSHEET_ID',

    // The name of the sheet tab to write events into (created if it does not exist)
    sheetName: 'Sheet1',
  },
  // Add more entries to sync additional calendars to different sheets:
  // { calendarId: 'work@example.com', spreadsheetId: 'ANOTHER_ID', sheetName: 'Work' },
]
```

To find your **Spreadsheet ID**: open the sheet in your browser and copy the string between `/d/` and `/edit` in the URL.

To find your **Calendar ID**: in Google Calendar, click the three-dot menu next to a calendar → **Settings and sharing** → scroll down to **Integrate calendar** → copy the **Calendar ID**.

## Checkpoint logic (performance optimization)

To prevent timeouts with large calendars, the script implements **checkpoint logic**:

- **First run:** Syncs events from epoch to now (upcoming events are not included) when no checkpoint exists.
- **Subsequent runs:** Syncs only from the last sync time to present, processing only new/updated events based on the configured lookback window.
- **Result:** Each sync is incremental and resumes from the last checkpoint.
- **Full history sync:** Use `fullResyncCalendarToSheetGAS(0)` if you need to wipe and resync.

### Functions

- `getLastSyncTime(cfg)` — Returns the last sync timestamp for a config (or epoch if never synced).
- `saveLastSyncTime(cfg, timestamp)` — Saves checkpoint after successful sync (called automatically).
- `clearCheckpoint(cfg)` — Manually reset checkpoint to resync from epoch.
- `fullResyncCalendarToSheetGAS(configIndex)` — Full resync for a specific config (index in `SYNC_CONFIGS`).

### Example: Manual resync

```javascript
// In Google Apps Script Editor, run this for a full historical sync:

// Full historical resync (clears checkpoint and syncs from epoch)
fullResyncCalendarToSheetGAS(0)

// For a manual one-off window, call the sync function with explicit dates:
// syncAllCalendarsToSheetsGAS('2025-01-01', '2025-12-31');
```
