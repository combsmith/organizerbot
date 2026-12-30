/**
 * Deployment utilities for Google Apps Script projects.
 *
 * Provides functions for building project content and interacting with the
 * Google Apps Script REST API so that scripts from this repository can be
 * deployed directly from a user's web browser using their Google account.
 *
 * All API-calling functions accept an injectable `fetchFn` parameter so they
 * remain fully testable in Jest without mocking global `fetch`.
 */

'use strict'

const APPS_SCRIPT_API_BASE = 'https://script.googleapis.com/v1'

/**
 * Returns the catalog of deployable scripts included in this repository.
 * Each entry describes the script, its source files (relative to the
 * repository root `src/` directory), and the OAuth scopes it requires.
 *
 * @returns {Array<{id: string, name: string, description: string, files: string[], scopes: string[]}>}
 */
function getScriptCatalog() {
  return [
    {
      id: 'gmail-to-drive-by-labels',
      name: 'Gmail to Drive By Labels',
      description:
        'Automatically archives emails from specific Gmail labels into a ' +
        'Google Doc (text) and a Google Drive Folder (attachments). ' +
        'Features robust text cleaning and smart attachment de-duplication.',
      files: ['code.gs', 'config.gs'],
      scopes: [
        'https://www.googleapis.com/auth/gmail.modify',
        'https://www.googleapis.com/auth/drive',
        'https://www.googleapis.com/auth/documents',
        'https://www.googleapis.com/auth/script.external_request',
      ],
    },
    {
      id: 'calendar-to-sheets',
      name: 'Calendar to Sheets',
      description:
        'Syncs Google Calendar events into a Google Sheet, keeping rows ' +
        'up to date on changes and deletions.',
      files: ['code.gs', 'config.gs'],
      scopes: [
        'https://www.googleapis.com/auth/calendar.readonly',
        'https://www.googleapis.com/auth/spreadsheets',
      ],
    },
    {
      id: 'calendar-to-briefing-doc',
      name: 'Calendar to Briefing Doc',
      description:
        'Generates a weekly calendar briefing and emails it to configured ' +
        'recipients, grouped by day with times, locations, attendees, and ' +
        'conflict warnings. Shows which calendar each event comes from.',
      files: ['code.gs', 'config.gs'],
      scopes: [
        'https://www.googleapis.com/auth/calendar.readonly',
        'https://www.googleapis.com/auth/gmail.send',
      ],
    },
  ]
}

/**
 * Looks up a single script entry from the catalog by its `id`.
 *
 * @param {string} scriptId - The `id` of the script (e.g. 'calendar-to-sheets').
 * @returns {{id: string, name: string, description: string, files: string[], scopes: string[]}|null}
 *   The catalog entry, or `null` if not found.
 */
function getScriptById(scriptId) {
  if (!scriptId) return null
  const catalog = getScriptCatalog()
  return catalog.find((s) => s.id === scriptId) ?? null
}

/**
 * Builds the `files` array expected by the Apps Script REST API
 * (`projects.updateContent`).  Each file object has the shape:
 *   `{ name, type, source }`
 * where `type` is `'SERVER_JS'` for `.gs` files.
 *
 * @param {Array<{name: string, source: string}>} files
 *   File descriptors.  `name` should be the bare filename without extension
 *   (e.g. `'code'`).
 * @returns {{files: Array<{name: string, type: string, source: string}>}}
 * @throws {Error} When `files` is not a non-empty array or any entry is missing
 *   required fields.
 */
function buildProjectContent(files) {
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error('files must be a non-empty array')
  }
  for (const f of files) {
    if (!f || typeof f.name !== 'string' || !f.name) {
      throw new Error('Each file must have a non-empty string name')
    }
    if (typeof f.source !== 'string') {
      throw new TypeError('Each file must have a string source')
    }
  }
  return {
    files: files.map((f) => ({
      name: f.name,
      type: 'SERVER_JS',
      source: f.source,
    })),
  }
}

/**
 * Creates a new Apps Script project via the REST API.
 *
 * @param {Function} fetchFn - A `fetch`-compatible function (injectable for testing).
 * @param {string} accessToken - A valid OAuth 2.0 access token with the
 *   `https://www.googleapis.com/auth/script.projects` scope.
 * @param {string} title - The display title for the new project.
 * @returns {Promise<{scriptId: string, title: string, createTime: string, updateTime: string}>}
 * @throws {Error} On missing arguments or a non-OK HTTP response.
 */
async function createProject(fetchFn, accessToken, title) {
  if (typeof fetchFn !== 'function')
    throw new Error('fetchFn must be a function')
  if (!accessToken) throw new Error('accessToken is required')
  if (!title) throw new Error('title is required')

  const response = await fetchFn(`${APPS_SCRIPT_API_BASE}/projects`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ title }),
  })

  if (!response.ok) {
    const text = await response.text()
    throw new Error(`Failed to create project: ${response.status} ${text}`)
  }

  return response.json()
}

/**
 * Replaces the source files of an existing Apps Script project.
 *
 * @param {Function} fetchFn - A `fetch`-compatible function (injectable for testing).
 * @param {string} accessToken - A valid OAuth 2.0 access token.
 * @param {string} scriptId - The Apps Script project ID returned by `createProject`.
 * @param {{files: Array<{name: string, type: string, source: string}>}} content
 *   The project content object produced by `buildProjectContent`.
 * @returns {Promise<{files: Array}>} The updated project content as returned by
 *   the API.
 * @throws {Error} On missing arguments or a non-OK HTTP response.
 */
async function updateProjectContent(fetchFn, accessToken, scriptId, content) {
  if (typeof fetchFn !== 'function')
    throw new Error('fetchFn must be a function')
  if (!accessToken) throw new Error('accessToken is required')
  if (!scriptId) throw new Error('scriptId is required')
  if (!content || !Array.isArray(content.files)) {
    throw new Error('content must be an object with a files array')
  }

  const response = await fetchFn(
    `${APPS_SCRIPT_API_BASE}/projects/${scriptId}/content`,
    {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(content),
    }
  )

  if (!response.ok) {
    const text = await response.text()
    throw new Error(
      `Failed to update project content: ${response.status} ${text}`
    )
  }

  return response.json()
}

/**
 * High-level helper: creates a new Apps Script project and uploads the
 * provided source files in one call.
 *
 * @param {Function} fetchFn - A `fetch`-compatible function (injectable for testing).
 * @param {string} accessToken - A valid OAuth 2.0 access token with both
 *   `script.projects` and `script.projects.readonly` scopes.
 * @param {string} title - Display title for the project.
 * @param {Array<{name: string, source: string}>} files - File descriptors.
 * @returns {Promise<{scriptId: string, title: string, appsScriptUrl: string}>}
 *   A summary with the new project's ID and a direct link to open it.
 * @throws {Error} On any API or validation failure.
 */
async function deployScript(fetchFn, accessToken, title, files) {
  const project = await createProject(fetchFn, accessToken, title)
  const content = buildProjectContent(files)
  await updateProjectContent(fetchFn, accessToken, project.scriptId, content)
  return {
    scriptId: project.scriptId,
    title: project.title,
    appsScriptUrl: `https://script.google.com/d/${project.scriptId}/edit`,
  }
}

const GMAIL_API_BASE = 'https://gmail.googleapis.com/gmail/v1'

/**
 * Creates a new Gmail label in the authenticated user's account.
 *
 * @param {Function} fetchFn - A `fetch`-compatible function (injectable for testing).
 * @param {string} accessToken - A valid OAuth 2.0 access token with the
 *   `https://www.googleapis.com/auth/gmail.labels` scope.
 * @param {string} labelName - The name of the label to create. Nested labels
 *   use `/` as a separator (e.g. `"Projects/receipts"`).
 * @returns {Promise<{id: string, name: string}>} The created label object.
 * @throws {Error} On missing arguments or a non-OK HTTP response.
 */
async function createGmailLabel(fetchFn, accessToken, labelName) {
  if (typeof fetchFn !== 'function')
    throw new Error('fetchFn must be a function')
  if (!accessToken) throw new Error('accessToken is required')
  if (!labelName) throw new Error('labelName is required')

  const response = await fetchFn(`${GMAIL_API_BASE}/users/me/labels`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ name: labelName }),
  })

  if (!response.ok) {
    const text = await response.text()
    throw new Error(`Failed to create Gmail label: ${response.status} ${text}`)
  }

  return response.json()
}

/**
 * Escapes HTML special characters to prevent XSS injection.
 *
 * @param {string|null} str - The string to escape.
 * @returns {string} The escaped string, or empty string if input is null/undefined.
 */
function escapeHtml(str) {
  return String(str == null ? '' : str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#x27;')
}

/**
 * Builds the success banner HTML for a set of deployed projects.
 *
 * @param {Array<{scriptId: string, title: string, catalogId: string}>} deployedProjects
 * @returns {string} HTML string for the success banner.
 */
function buildDeploySuccessHtml(deployedProjects) {
  if (!Array.isArray(deployedProjects)) return ''

  const projectLinksHtml = deployedProjects
    .map((p) => {
      const safeId = escapeHtml(p.scriptId)
      return (
        `<div style="border:1px solid #c8e6c9;border-radius:6px;padding:12px 16px;margin-top:12px;">` +
        `<div style="font-size:13px;font-weight:600;color:#137333;">✅ Deployed successfully</div>` +
        `<a class="result-link" href="https://script.google.com/d/${safeId}/edit" ` +
        `target="_blank" rel="noopener noreferrer" style="margin-top:6px;display:block;">` +
        `${escapeHtml(p.title)} ↗</a>` +
        `</div>`
      )
    })
    .join('')

  const headline =
    deployedProjects.length === 1
      ? 'Script deployed!'
      : `${deployedProjects.length} scripts deployed!`

  return (
    `✅ <strong>${headline}</strong>` +
    `<span style="font-size:13px;color:#137333;display:block;margin-top:4px;">` +
    `Now configure each script below, then activate the trigger.</span>` +
    projectLinksHtml
  )
}

/**
 * Builds the failure banner HTML for a deployment error.
 *
 * @param {Error} err - The error that occurred.
 * @returns {string} HTML string for the error banner.
 */
function buildDeployErrorHtml(err) {
  if (!err) return '❌ Deployment failed: Unknown error'

  const isApiDisabled = err.message?.includes('Apps Script API')
  const errorDetail = err.stack || err.message || String(err)
  const safeErrorDetail = escapeHtml(errorDetail)
  const errorDetailBlock =
    `<details style="margin-top:6px;font-size:12px;">` +
    `<summary style="cursor:pointer;color:#888;">Error detail</summary>` +
    `<div class="error-detail">${safeErrorDetail}</div>` +
    // The browser decodes the escaped attribute, so dataset.copy is already the
    // original text. Never re-parse it as HTML (#595).
    `<button class="copy-btn" data-copy="${safeErrorDetail}"` +
    ` onclick="navigator.clipboard.writeText(this.dataset.copy).catch(()=>{})">` +
    `📋 Copy error</button>` +
    `</details>`

  if (isApiDisabled) {
    return (
      '❌ Deployment failed: User has not enabled the Apps Script API.' +
      '<a href="https://script.google.com/home/usersettings" target="_blank" rel="noopener noreferrer"' +
      ' style="display:block;margin-top:8px;">' +
      '👉 Enable it at script.google.com/home/usersettings' +
      '</a>' +
      '<span style="font-size:12px;color:#888;display:block;margin-top:4px;">' +
      'After enabling, wait a minute then try again.' +
      '</span>' +
      errorDetailBlock
    )
  }

  return (
    `❌ Deployment failed: ${escapeHtml(err.message || String(err))}` +
    errorDetailBlock
  )
}

/**
 * Builds the status badge HTML shown next to a script name in Step 2.
 *
 * @param {boolean} isDeployed - Whether the script is currently deployed.
 * @param {boolean} needsUpdate - Whether a newer catalog version is available.
 * @returns {string} HTML snippet (with leading space) or empty string.
 */
function buildDeployBadgeHtml(isDeployed, needsUpdate) {
  if (!isDeployed) return ''
  if (needsUpdate) {
    return ' <span class="deploy-badge" style="display:inline-block;background:#fff8e1;color:#e37400;font-size:11px;padding:2px 8px;border-radius:10px;margin-left:6px;">Update available</span>'
  }
  return ' <span class="deploy-badge" style="display:inline-block;background:#e6f4ea;color:#137333;font-size:11px;padding:2px 8px;border-radius:10px;margin-left:6px;">Deployed</span>'
}

/**
 * Computes the enabled/disabled state and text label for the Step 2 deploy
 * button, preserving the in-progress spinner when a deployment is active.
 *
 * @param {object} [params]
 * @param {boolean} [params.hasToken=false] - Whether an OAuth token is present.
 * @param {boolean} [params.isDeploying=false] - Whether a deployment is running.
 * @param {Iterable<string>} [params.checkedIds=[]] - Checked catalog IDs.
 * @param {Iterable<string>} [params.deployedIds=[]] - Deployed catalog IDs.
 * @param {Iterable<string>} [params.needsUpdateIds=[]] - Outdated catalog IDs.
 * @returns {{disabled: boolean, label: string|null}}
 *   `label` is `null` while `isDeploying` is true so callers keep the spinner HTML.
 */
function computeDeployButtonState({
  hasToken = false,
  isDeploying = false,
  checkedIds = [],
  deployedIds = [],
  needsUpdateIds = [],
} = {}) {
  if (isDeploying) {
    return { disabled: true, label: null }
  }

  const checkedList = Array.from(checkedIds)
  const hasScript = checkedList.length > 0
  const disabled = !(hasToken && hasScript)

  if (!hasScript) {
    return { disabled, label: 'Deploy to my account' }
  }

  const deployedSet = new Set(deployedIds)
  const needsUpdateSet = new Set(needsUpdateIds)
  const anyNeedsUpdate = checkedList.some((id) => needsUpdateSet.has(id))
  const allDeployed = checkedList.every((id) => deployedSet.has(id))

  if (anyNeedsUpdate) {
    return { disabled, label: 'Update & Deploy to my account' }
  }
  if (allDeployed) {
    return { disabled, label: 'Re-deploy to my account' }
  }
  return { disabled, label: 'Deploy to my account' }
}

// ── Project files and saved config ────────────────────────────────────────────
// Everything from here to the matching end marker is duplicated between
// src/deploy/index.js (tested) and deploy/index.html (a static page that cannot
// import modules). A Jest test fails if the two copies differ.

// Used when the browser does not report a usable IANA time zone.
const FALLBACK_TIME_ZONE = 'Etc/UTC'

/**
 * Returns `timeZone` when it looks like an IANA zone name, otherwise a fallback.
 * Browsers can report nothing, `Etc/Unknown`, or a bare offset such as `+05:30`,
 * none of which an Apps Script manifest accepts.
 *
 * @param {string|undefined} timeZone - Zone reported by the browser.
 * @returns {string} A zone that is safe to write to the manifest.
 */
function resolveTimeZone(timeZone) {
  const isZoneName =
    typeof timeZone === 'string' &&
    /^[A-Za-z][\w+-]*(\/[\w+-]+)*$/.test(timeZone) &&
    timeZone !== 'Etc/Unknown'
  return isZoneName ? timeZone : FALLBACK_TIME_ZONE
}

/**
 * Builds the appsscript.json manifest for a newly created project.
 * oauthScopes is intentionally omitted: Google infers the scopes from the
 * uploaded code, so runtime permissions are never accidentally restricted.
 * executionApi.access registers the project as API-executable on creation.
 *
 * @param {string} timeZone - IANA time zone for the project.
 * @returns {string} Manifest JSON.
 */
function buildManifest(timeZone) {
  return JSON.stringify({
    timeZone,
    dependencies: {},
    exceptionLogging: 'STACKDRIVER',
    runtimeVersion: 'V8',
    executionApi: { access: 'MYSELF' },
  })
}

/**
 * Reads the time zone from a project's manifest.
 *
 * @param {Array<{name: string, source: string}>} files - Project files.
 * @returns {string|null} The zone, or null when it cannot be read.
 */
function getManifestTimeZone(files) {
  const manifest = files.find((f) => f.name === 'appsscript')
  if (!manifest) return null
  try {
    const tz = JSON.parse(manifest.source).timeZone
    return typeof tz === 'string' ? tz : null
  } catch {
    return null
  }
}

/**
 * Builds the complete file list for a deploy. The API replaces the whole
 * project, so any file left out of this list is deleted.
 *
 * For an existing project only setup.gs and code.gs are replaced. The manifest
 * (which holds the time zone), config.gs and every file the deployer does not
 * own are sent back unchanged. A project holding nothing but the manifest was
 * created but never deployed to, so it is treated as new.
 *
 * @param {object} params
 * @param {Array<object>|null} params.existingFiles - Current files, or null for
 *   a project that was just created.
 * @param {Array<{name: string, source: string}>} params.sourceFiles - Latest
 *   `code` and `config` template sources.
 * @param {string} params.setupSource - Source for setup.gs.
 * @param {string} params.timeZone - Time zone for a new project.
 * @param {string} [params.catalogId] - Catalog id of the script. Lets the
 *   deploy recognise settings kept in a file that is not named `config`.
 * @returns {Array<{name: string, type: string, source: string}>}
 */
function buildDeployFiles({
  existingFiles,
  sourceFiles,
  setupSource,
  timeZone,
  catalogId,
}) {
  const latest = [
    { name: 'appsscript', type: 'JSON', source: buildManifest(timeZone) },
    { name: 'setup', type: 'SERVER_JS', source: setupSource },
    ...sourceFiles.map((f) => ({
      name: f.name,
      type: 'SERVER_JS',
      source: f.source,
    })),
  ]
  const existing = existingFiles || []
  if (existing.every((f) => f.name === 'appsscript')) return latest

  // An HTML file may share a name with one of ours; it is still the user's.
  const isSameFile = (a, b) =>
    a.name === b.name && (a.type === 'HTML') === (b.type === 'HTML')
  const kept = existing.map((file) => {
    const replacement = latest.find((f) => isSameFile(f, file))
    const isReplaced =
      replacement && (file.name === 'setup' || file.name === 'code')
    return isReplaced ? { ...file, source: replacement.source } : file
  })
  // Settings kept in another file (say `Config`) must not get a blank twin.
  const hasConfig = Boolean(findConfigFile(existing, catalogId))
  const missing = latest.filter(
    (f) =>
      !existing.some((e) => isSameFile(e, f)) &&
      !(hasConfig && f.name === 'config')
  )
  return [...kept, ...missing]
}

// Where each script's config.gs declares its array of entries, and how to
// declare it when the file does not.
const CONFIG_DECLARATIONS = {
  'calendar-to-briefing-doc': {
    name: 'BRIEFING_CONFIGS',
    pattern: /\bBRIEFING_CONFIGS\s*=\s*/,
    indent: '',
    declare: (entries) => `var BRIEFING_CONFIGS = ${entries}\n`,
  },
  'gmail-to-drive-by-labels': {
    name: 'getProcessConfig',
    pattern: /\bfunction\s+getProcessConfig\s*\(\s*\)\s*\{\s*return[ \t]*/,
    indent: '  ',
    declare: (entries) =>
      `function getProcessConfig() {\n  return ${entries}\n}\n`,
  },
  'calendar-to-sheets': {
    name: 'SYNC_CONFIGS',
    pattern: /\bSYNC_CONFIGS\s*=\s*/,
    indent: '',
    declare: (entries) => `var SYNC_CONFIGS = ${entries}\n`,
  },
}

// Form field → config.gs key. `fallback` is the value the script itself uses
// when the key is missing.
const CONFIG_FIELDS = {
  'calendar-to-briefing-doc': [
    { field: 'lookaheadDays', key: 'lookaheadDays', fallback: 7 },
    { field: 'email', key: 'emailRecipients', fallback: [] },
    { field: 'subject', key: 'emailSubject', fallback: 'Weekly Briefing' },
    { field: 'frequency', key: 'scheduleFrequency', fallback: 'weekly' },
    { field: 'triggerHour', key: 'scheduleHour', fallback: 7 },
    { field: 'triggerDay', key: 'scheduleDay', fallback: 'MONDAY' },
    { field: 'triggerInterval', key: 'scheduleIntervalDays', fallback: 1 },
  ],
  'gmail-to-drive-by-labels': [
    { field: 'triggerLabel', key: 'triggerLabel', fallback: '' },
    { field: 'processedLabel', key: 'processedLabel', fallback: '' },
    { field: 'docId', key: 'docId', fallback: '' },
    { field: 'folderId', key: 'folderId', fallback: '' },
  ],
  'calendar-to-sheets': [
    { field: 'spreadsheetId', key: 'spreadsheetId', fallback: '' },
    { field: 'sheetName', key: 'sheetName', fallback: 'Sheet1' },
    { field: 'calendarId', key: 'calendarId', fallback: '' },
  ],
}

/**
 * Blanks out comments and string contents without changing any offsets, so
 * code can be searched without matching text inside them.
 *
 * @param {string} source - JavaScript source.
 * @returns {string} Same-length source.
 */
function maskNonCode(source) {
  const blank = (text) => text.replace(/[^\n]/g, ' ')
  return source.replace(
    /\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\[\s\S]|[^'\\\n])*'|"(?:\\[\s\S]|[^"\\\n])*"|`(?:\\[\s\S]|[^`\\])*`/g,
    (match) =>
      match[0] === '/'
        ? blank(match)
        : match[0] + blank(match.slice(1, -1)) + match[0]
  )
}

/**
 * Whether the source contains a comment.
 *
 * @param {string} text - JavaScript source.
 * @returns {boolean}
 */
function hasComment(text) {
  const matches = text.matchAll(
    /\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\[\s\S]|[^'\\\n])*'|"(?:\\[\s\S]|[^"\\\n])*"|`(?:\\[\s\S]|[^`\\])*`/g
  )
  return Array.from(matches).some((match) => match[0][0] === '/')
}

/**
 * Whether the pattern matches in code outside any braces, so a local variable
 * inside a function is not taken for a declaration.
 *
 * @param {RegExp} re - Pattern to look for.
 * @param {string} source - JavaScript source.
 * @returns {boolean}
 */
function hasTopLevelMatch(re, source) {
  const masked = maskNonCode(source)
  const global = new RegExp(re.source, 'g')
  for (const match of masked.matchAll(global)) {
    const before = masked.slice(0, match.index)
    const depth = before.split('{').length - before.split('}').length
    if (depth <= 0) return true
  }
  return false
}

/**
 * Finds the file that holds a script's settings. That is `config`, or when
 * there is none, another script file (not code or setup) that declares the
 * script's settings, such as a manually created `Config.gs`.
 *
 * @param {Array<{name: string, type: string, source?: string}>} files
 * @param {string} [catalogId] - Catalog id of the script.
 * @returns {object|undefined} The file, or undefined when there is none.
 */
function findConfigFile(files, catalogId) {
  const scripts = files.filter((f) => f.type === 'SERVER_JS')
  const named = scripts.find((f) => f.name === 'config')
  const declaration = CONFIG_DECLARATIONS[catalogId]
  if (named || !declaration) return named
  const isNamed = (f) => f.name !== 'code' && f.name !== 'setup'
  // `=` that assigns; never `==`, `===`, `!=`, `<=` or `>=`.
  const assign = '\\s*=(?!=)'
  const main = new RegExp(
    `\\bfunction\\s+${declaration.name}\\b|\\b${declaration.name}${assign}`
  )
  const legacy = new RegExp(
    `\\b(?:SPREADSHEET_ID|SHEET_NAME|CALENDAR_ID)${assign}`
  )
  // The main declaration wins over the legacy variables in any file.
  const find = (re) =>
    scripts.find((f) => isNamed(f) && hasTopLevelMatch(re, f.source || ''))
  // A `config` file whose declaration is hidden by a regular expression is
  // still the settings file; reading it is refused rather than adding another.
  // A readable declaration in another file wins over it.
  const hidden = () =>
    scripts.find(
      (f) =>
        /^config$/i.test(f.name) &&
        (f.source || '').includes(declaration.name) &&
        maskNonCode(f.source || '').includes('/')
    )
  return (
    find(main) ||
    hidden() ||
    (catalogId === 'calendar-to-sheets' ? find(legacy) : undefined)
  )
}

/**
 * Parses the array, object, string, number, boolean or null literal at `start`.
 * config.gs is code from the user's project, so it is read, never executed.
 *
 * @param {string} source - JavaScript source.
 * @param {string} masked - `maskNonCode(source)`.
 * @param {number} start - Offset of the literal.
 * @returns {{value: *, end: number}} The value and the offset just after it.
 * @throws {Error} When the value is anything other than a plain literal.
 */
function parseConfigLiteral(source, masked, start) {
  const ESCAPES = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v' }
  const KEYWORDS = new Map([
    ['true', true],
    ['false', false],
    ['null', null],
    ['undefined', undefined],
  ])
  let pos = start

  const fail = () => {
    throw new SyntaxError(`Unsupported config value at offset ${pos}`)
  }
  const skipSpace = () => {
    while (/\s/.test(masked.charAt(pos))) pos++
  }
  const readToken = () => {
    const token = /^-?[\w.$]*(?:(?<=\d[eE])[+-]\d+)?/.exec(masked.slice(pos))[0]
    if (!token) fail()
    pos += token.length
    return token
  }
  const isQuote = () => /['"`]/.test(masked.charAt(pos))

  const readString = () => {
    const quote = masked.charAt(pos)
    const end = masked.indexOf(quote, pos + 1)
    const raw = source.slice(pos + 1, end)
    if (end < 0 || (quote === '`' && raw.includes('${'))) fail()
    // Reject malformed Unicode and hex escapes that would be misread.
    if (
      /\\u(?!\{[\da-fA-F]+\}|[\da-fA-F]{4})(?!$)|\\x(?![\da-fA-F]{2}(?![\da-fA-F]))/.test(
        raw
      )
    )
      fail()
    pos = end + 1
    return raw.replace(
      /\\(?:u\{([\da-fA-F]+)\}|u([\da-fA-F]{4})|x([\da-fA-F]{2})|([1-9]|0(?=\d))|(\r\n|[\s\S]))/g,
      (_, point, unit, byte, octal, char) => {
        // A legacy octal escape (`\141`) would be read wrongly, so refuse it.
        if (octal) fail()
        const code = point || unit || byte
        if (code) return String.fromCodePoint(Number.parseInt(code, 16))
        if (/[\r\n]/.test(char)) return ''
        return ESCAPES[char] || (char === '0' ? '\0' : char)
      }
    )
  }

  // Reads comma-separated items up to `close`, allowing a trailing comma.
  const readItems = (close, readItem) => {
    pos++
    skipSpace()
    while (masked.charAt(pos) !== close) {
      readItem()
      skipSpace()
      if (masked.charAt(pos) === ',') pos++
      else if (masked.charAt(pos) !== close) fail()
      skipSpace()
    }
    pos++
  }

  const readValue = () => {
    skipSpace()
    if (isQuote()) return readString()
    if (masked.charAt(pos) === '[') {
      const items = []
      readItems(']', () => items.push(readValue()))
      return items
    }
    if (masked.charAt(pos) === '{') {
      const object = {}
      readItems('}', () => {
        const key = isQuote() ? readString() : readToken()
        skipSpace()
        if (key === '__proto__' || masked.charAt(pos) !== ':') fail()
        pos++
        object[key] = readValue()
      })
      return object
    }
    const token = readToken()
    if (KEYWORDS.has(token)) return KEYWORDS.get(token)
    // A leading zero would be octal, so it is not read as decimal.
    if (!/^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/.test(token)) fail()
    const number = Number(token)
    // `1e999` reads as Infinity, which would be saved back as null.
    if (!Number.isFinite(number)) fail()
    return number
  }

  const value = readValue()
  return { value, end: pos }
}

/**
 * Whether an assignment sits at the top level of the file as its own
 * statement, so it always runs. Assignments inside blocks, functions or
 * conditions (`if (x) { A = 1 }`, `else A = 1`) are not effective settings.
 *
 * @param {string} masked - Source with strings and comments blanked.
 * @param {number} index - Where the assignment's variable name starts.
 * @returns {boolean}
 */
function isTopLevelAssignment(masked, index) {
  const before = masked.slice(0, index)
  let depth = 0
  for (const ch of before) {
    if ('{(['.includes(ch)) depth++
    else if ('})]'.includes(ch)) depth--
  }
  if (depth !== 0) return false
  if (/(^|[;},])\s*((var|let|const)\s+)?$/.test(before)) return true
  // A new line also ends a statement, unless a condition or `else` is open.
  if (!/\n\s*((var|let|const)\s+)?$/.test(before)) return false
  const head = before.replace(/\b(var|let|const)\s+$/, '')
  if (/(\belse|\bdo)\s*$/.test(head)) return false
  if (!/\)\s*$/.test(head)) return true
  // A `)` only opens a condition after if/while/for/with; `foo()` does not.
  let open = head.lastIndexOf(')')
  for (let level = 0; open >= 0; open--) {
    if (head[open] === ')') level++
    else if (head[open] === '(' && --level === 0) break
  }
  return !/\b(?:if|while|for|with)\s*(?:await\s*)?$/.test(head.slice(0, open))
}

/**
 * Reads the config entries from a script's config.gs.
 *
 * @param {string} catalogId - Catalog id of the script.
 * @param {string} source - Contents of config.gs.
 * @returns {{entries: object[], span: {start: number, end: number}|null}|null}
 *   The entries and the position of the array they came from (null when the
 *   file does not declare one), or null when the file contains code that
 *   cannot be read safely.
 */
function parseConfigSource(catalogId, source) {
  const declaration = CONFIG_DECLARATIONS[catalogId]
  const masked = maskNonCode(source)
  // A regular expression such as /"/ can hide later code from the masking, so
  // any `/` left outside strings and comments is refused.
  if (masked.includes('/')) return null
  const uses = masked.match(new RegExp(`\\b${declaration.name}\\b`, 'g')) || []
  let entries = []
  let span = null
  let legacyEntry = null
  try {
    if (uses.length > 0) {
      const match = declaration.pattern.exec(masked)
      // A second mention could change the array after it is declared.
      if (!match || uses.length > 1) return null
      // Only a declaration that always runs is the effective setting.
      if (!isTopLevelAssignment(masked, match.index)) return null
      const start = match.index + match[0].length
      const { value, end } = parseConfigLiteral(source, masked, start)
      const isEntryList =
        Array.isArray(value) &&
        value.every((e) => e && typeof e === 'object' && !Array.isArray(e))
      // Only a new statement may follow, so `[...].concat(x)` is refused.
      if (!isEntryList || !/^\s*($|[;}\w$])/.test(masked.slice(end))) {
        return null
      }
      entries = value
      span = { start, end }
    }
    if (entries.length === 0 && catalogId === 'calendar-to-sheets') {
      // Single-mapping variables that code.gs still falls back to.
      const legacyKeys = {
        SPREADSHEET_ID: 'spreadsheetId',
        SHEET_NAME: 'sheetName',
        CALENDAR_ID: 'calendarId',
      }
      const legacyUses =
        masked.match(/\b(SPREADSHEET_ID|SHEET_NAME|CALENDAR_ID)\b/g) || []
      let legacyWrites = 0
      for (const match of masked.matchAll(
        /\b(SPREADSHEET_ID|SHEET_NAME|CALENDAR_ID)\s*=\s*/g
      )) {
        const start = match.index + match[0].length
        const key = legacyKeys[match[1]]
        // A conditional, scoped or repeated assignment is not a plain setting.
        if (!isTopLevelAssignment(masked, match.index)) return null
        if (legacyEntry && key in legacyEntry) return null
        const { value, end } = parseConfigLiteral(source, masked, start)
        // Only a new statement may follow, so `'a' + 'b'` is refused.
        if (!/^\s*($|[;,}\w$])/.test(masked.slice(end))) return null
        legacyWrites++
        legacyEntry = { ...legacyEntry, [key]: value }
      }
      if (legacyUses.length !== legacyWrites) return null
    }
  } catch {
    return null
  }
  if (legacyEntry) entries = [legacyEntry]
  else if (!span && masked.trim()) return null
  return { entries, span }
}

/**
 * Whether a briefing config entry includes the given calendar.
 *
 * @param {object} entry - A BRIEFING_CONFIGS entry.
 * @param {{id: string, primary?: boolean}} calendar
 * @returns {boolean}
 */
function isCalendarIncluded(entry, calendar) {
  if (entry.useAllCalendars) {
    return !(entry.excludeCalendars || []).includes(calendar.id)
  }
  return (
    entry.calendarId === calendar.id ||
    (entry.calendarId === 'primary' && Boolean(calendar.primary))
  )
}

/**
 * Converts a config entry to the strings shown in the Configure form.
 *
 * @param {string} catalogId - Catalog id of the script.
 * @param {object} entry - A config entry; missing keys use the script's default.
 * @returns {Object<string, string>} Form field → value.
 */
function configToFormValues(catalogId, entry) {
  const values = {}
  for (const { field, key, fallback } of CONFIG_FIELDS[catalogId]) {
    // Hour 0 is midnight; every other falsy value means "use the default".
    const isSet =
      Boolean(entry[key]) || (field === 'triggerHour' && entry[key] === 0)
    const value = isSet ? entry[key] : fallback
    values[field] = (
      Array.isArray(value) ? value.join(', ') : String(value)
    ).trim()
  }
  return values
}

/**
 * Formats a config value as JavaScript source.
 *
 * @param {*} value - A value produced by parseConfigLiteral.
 * @param {string} indent - Indentation of the line the value starts on.
 * @returns {string}
 */
function formatConfigLiteral(value, indent) {
  if (!value || typeof value !== 'object') return String(JSON.stringify(value))
  const inner = indent + '  '
  if (Array.isArray(value)) {
    if (!value.some((item) => item && typeof item === 'object')) {
      return `[${value.map((item) => formatConfigLiteral(item, inner)).join(', ')}]`
    }
    const items = value.map(
      (item) => `${inner}${formatConfigLiteral(item, inner)},\n`
    )
    return `[\n${items.join('')}${indent}]`
  }
  const lines = Object.entries(value).map(([key, item]) => {
    const name = /^[A-Za-z_$][\w$]*$/.test(key) ? key : JSON.stringify(key)
    return `${inner}${name}: ${formatConfigLiteral(item, inner)},\n`
  })
  return `{\n${lines.join('')}${indent}}`
}

/**
 * Applies the Configure form to config.gs. Only the settings that differ from
 * the saved ones change: other entries, settings the form does not show, and
 * code around the array are kept. With no differences the source is returned
 * as is.
 *
 * @param {string} catalogId - Catalog id of the script.
 * @param {string} source - Current contents of config.gs.
 * @param {Object<string, string>} values - Form field → value.
 * @param {Array<{id: string, primary?: boolean, checked: boolean}>} [calendars]
 *   Calendars listed in the briefing form.
 * @returns {string} New contents of config.gs.
 * @throws {Error} When the current contents cannot be read safely.
 */
function applyFormToConfig(catalogId, source, values, calendars = []) {
  const config = parseConfigSource(catalogId, source)
  if (!config) {
    throw new Error(
      'config.gs contains code this page cannot read, so it was not changed'
    )
  }
  const { entries, span } = config
  const isNew = entries.length === 0
  const isBriefing = catalogId === 'calendar-to-briefing-doc'
  const newEntry = isBriefing
    ? { useAllCalendars: true, excludeCalendars: [] }
    : {}
  const entry = isNew ? newEntry : { ...entries[0] }
  const saved = configToFormValues(catalogId, entry)
  let changed = isNew && !span

  if (calendars.some((c) => c.checked !== isCalendarIncluded(entry, c))) {
    changed = true
    // Exclusions for calendars the form could not list must survive.
    const unlisted = (
      (entry.useAllCalendars && entry.excludeCalendars) ||
      []
    ).filter((id) => !calendars.some((c) => c.id === id))
    const unchecked = calendars.filter((c) => !c.checked).map((c) => c.id)
    entry.useAllCalendars = true
    entry.excludeCalendars = [...unlisted, ...unchecked]
    delete entry.calendarId
  }

  const unusedField =
    values.frequency === 'days' ? 'triggerDay' : 'triggerInterval'
  for (const { field, key, fallback } of CONFIG_FIELDS[catalogId]) {
    const value = (values[field] ?? saved[field]).trim()
    if (value !== saved[field]) changed = true
    else if (!isNew) continue
    if (isNew && field === unusedField) continue
    if (Array.isArray(fallback)) {
      entry[key] = value
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
    } else if (typeof fallback === 'number') {
      const number = Number.parseInt(value, 10)
      entry[key] = Number.isNaN(number) ? fallback : number
    } else {
      entry[key] = value || fallback
    }
  }
  if (!changed) return source

  const { indent, declare } = CONFIG_DECLARATIONS[catalogId]
  const literal = formatConfigLiteral([entry, ...entries.slice(1)], indent)
  if (span) {
    // Rewriting the array would drop every comment inside it.
    if (hasComment(source.slice(span.start, span.end))) {
      throw new Error(
        'config.gs has comments inside its settings list, and saving here would delete them, so it was not changed. Edit config.gs in the Apps Script editor instead.'
      )
    }
    return source.slice(0, span.start) + literal + source.slice(span.end)
  }
  const existing = source.trimEnd()
  return (existing ? existing + '\n\n' : '') + declare(literal)
}
// ── End of project files and saved config ─────────────────────────────────────

module.exports = {
  APPS_SCRIPT_API_BASE,
  GMAIL_API_BASE,
  getScriptCatalog,
  getScriptById,
  buildProjectContent,
  createProject,
  updateProjectContent,
  deployScript,
  createGmailLabel,
  escapeHtml,
  buildDeploySuccessHtml,
  buildDeployErrorHtml,
  buildDeployBadgeHtml,
  computeDeployButtonState,
  FALLBACK_TIME_ZONE,
  resolveTimeZone,
  buildManifest,
  getManifestTimeZone,
  buildDeployFiles,
  findConfigFile,
  hasComment,
  parseConfigSource,
  isCalendarIncluded,
  configToFormValues,
  applyFormToConfig,
}
