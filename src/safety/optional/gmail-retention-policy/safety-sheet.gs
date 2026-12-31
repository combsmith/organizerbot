/**
 * The safe-only part of the shared safety code: the review Sheet, the journal and
 * undo (docs/adr/0002-adoption-safety-contract.md, decisions 3 and 5).
 *
 * It holds only the contract version so far. Issue #799 adds the rest.
 *
 * It is kept apart from src/safety/index.js because Google works out a project's
 * permissions from its code. Only new and opted-in installs add this file, so an
 * existing install is never asked for access to Google Sheets.
 *
 * Exact copies ship as src/safety/optional/<tool>/safety-sheet.gs, and a test
 * enforces it. Edit this file, then run this from the repository root:
 *
 *   for tool in gmail-ai-classifier gmail-retention-policy drive-ai-ingester; do
 *     cp src/safety/sheet.js "src/safety/optional/$tool/safety-sheet.gs"
 *   done
 */

const safetySheetContractVersion = 1

// Node.js/Jest only: `module` is undefined in Apps Script.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { safetySheetContractVersion }
}
