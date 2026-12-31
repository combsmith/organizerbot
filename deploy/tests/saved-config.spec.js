// @ts-check
'use strict'

/**
 * Playwright tests for what deploy/index.html does to projects that already
 * exist: time zone, saved config.gs and custom files (#782).
 *
 * All Google and GitHub requests are mocked. The Apps Script API mock keeps
 * project files in memory, so tests check what is left in the project.
 */

const { test, expect } = require('@playwright/test')
const fs = require('fs')
const path = require('path')
const { PAGE_URL, servePage } = require('./serve-page')

const REPO_ROOT = path.resolve(__dirname, '..', '..')
const BROWSER_ZONE = 'Europe/Berlin'
const PROJECT_ZONE = 'Asia/Tokyo'

const TOOLS = {
  gmail: {
    id: 'gmail-to-drive-by-labels',
    title: 'OrganizerBot – Gmail to Drive By Labels',
    triggerFn: 'storeEmailsAndAttachments',
  },
  sheets: {
    id: 'calendar-to-sheets',
    title: 'OrganizerBot – Calendar to Sheets',
    triggerFn: 'syncAllCalendarsToSheetsGAS',
  },
}

// No longer offered (#795), but copies deployed earlier still exist.
const REMOVED_TOOL = {
  id: 'calendar-to-briefing-doc',
  title: 'OrganizerBot – Calendar to Briefing Doc',
  triggerFn: 'generateWeeklyBriefing',
}

test.use({ timezoneId: BROWSER_ZONE })

/** Files of a project deployed earlier, with an outdated code.gs. */
function deployedFiles(tool, config, extra = []) {
  return [
    {
      name: 'appsscript',
      type: 'JSON',
      source: JSON.stringify({ timeZone: PROJECT_ZONE, runtimeVersion: 'V8' }),
    },
    {
      name: 'code',
      type: 'SERVER_JS',
      source: `// @version 0.0.1\nfunction ${tool.triggerFn}() {}`,
    },
    { name: 'setup', type: 'SERVER_JS', source: '// old setup' },
    { name: 'config', type: 'SERVER_JS', source: config },
    ...extra,
  ]
}

/**
 * Mocks every service and opens the page signed in. With `files`, a project
 * for `tool` already exists. `stored` seeds the project IDs this browser
 * recorded on earlier deploys. Returns the live state.
 */
async function openPage(
  page,
  { tool = null, files = null, stored = null } = {}
) {
  const state = {
    files,
    puts: 0,
    created: 0,
    /** Overrides the response to a content read: { status, body }. */
    contentResponse: null,
    /** A promise that keeps every upload waiting until it resolves. */
    holdPut: null,
    /** Overrides the response to a project lookup: { status, body }. */
    projectResponse: null,
    /** Makes every upload fail with this HTTP status. */
    putStatus: null,
    /** Every request to a Google API that is not a plain read. */
    writes: [],
    /** Uncaught errors on the page. */
    pageErrors: [],
  }
  page.on('pageerror', (err) => state.pageErrors.push(err.message))
  page.on('request', (request) => {
    const { hostname, pathname } = new URL(request.url())
    if (hostname.endsWith('.googleapis.com') && request.method() !== 'GET') {
      state.writes.push(`${request.method()} ${pathname}`)
    }
  })
  const json = (route, body, status = 200) =>
    route.fulfill({
      status,
      contentType: 'application/json',
      body: JSON.stringify(body),
    })

  await page.route(/^https?:/, (route) => route.abort())
  await servePage(page)
  await page.route('https://www.googleapis.com/**', (route) => {
    const url = route.request().url()
    if (url.includes('calendarList')) {
      return json(route, {
        items: [
          { id: 'me@example.com', summary: 'Mine', primary: true },
          { id: 'work-cal', summary: 'Work' },
          { id: 'family-cal', summary: 'Family' },
        ],
      })
    }
    return json(route, {
      files: tool && files ? [{ id: 'project-1', name: tool.title }] : [],
    })
  })
  await page.route('https://gmail.googleapis.com/**', (route) =>
    json(route, {
      labels: [
        { name: 'receipts', type: 'user' },
        { name: 'receipts-archived', type: 'user' },
      ],
    })
  )
  await page.route('https://raw.githubusercontent.com/**', (route) => {
    const [, id, name] = /\/src\/([^/]+)\/([^/]+)$/.exec(route.request().url())
    return route.fulfill({
      status: 200,
      contentType: 'text/plain',
      body: fs.readFileSync(path.join(REPO_ROOT, 'src', id, name), 'utf8'),
    })
  })
  await page.route('https://script.googleapis.com/**', async (route) => {
    const method = route.request().method()
    if (method === 'POST') {
      state.created++
      state.files = []
      return json(route, { scriptId: 'project-1' })
    }
    if (!route.request().url().endsWith('/content')) {
      if (state.projectResponse) {
        return json(
          route,
          state.projectResponse.body,
          state.projectResponse.status
        )
      }
      return json(route, { scriptId: 'project-1' })
    }
    if (method === 'PUT') {
      state.puts++
      if (state.holdPut) await state.holdPut
      if (state.putStatus) return json(route, {}, state.putStatus)
      state.files = JSON.parse(route.request().postData()).files
      return json(route, { files: state.files })
    }
    if (state.contentResponse) {
      return json(
        route,
        state.contentResponse.body,
        state.contentResponse.status
      )
    }
    return json(route, { files: state.files })
  })

  await page.addInitScript(() => {
    window.google = {
      accounts: {
        oauth2: {
          initTokenClient: (config) => ({
            requestAccessToken: () => config.callback({ access_token: 'mock' }),
          }),
        },
      },
    }
  })
  await page.goto(PAGE_URL)
  if (stored) {
    await page.evaluate(
      (map) =>
        localStorage.setItem('gas_copilot_deployed', JSON.stringify(map)),
      stored
    )
  }
  await page.locator('#btn-signin').click()
  await page.waitForSelector('body[data-deployments-loaded="true"]')
  await page.waitForFunction(
    () => userCalendars.length && userGmailLabels.length
  )
  return state
}

const sourceOf = (state, name) =>
  state.files.find((f) => f.name === name)?.source

const zoneOf = (state) => JSON.parse(sourceOf(state, 'appsscript')).timeZone

async function deploy(page, tool) {
  await page.locator(`#script-${tool.id}`).check()
  await page.locator('#btn-deploy').click()
}

async function openForm(page) {
  await page.locator('#btn-configure-project-1').click()
  return page.locator('#config-form-project-1')
}

const field = (form, key) => form.locator(`[data-key="${key}"]`)

async function save(form) {
  await form.locator('.btn-primary').click()
  await expect(form.locator('.btn-primary')).toContainText('Saved')
}

const GMAIL_CONFIG = `// my notes
function getProcessConfig() {
  return [
    {
      triggerLabel: 'old label',
      processedLabel: 'receipts-archived',
      docId: 'doc-1',
      folderId: 'folder-1',
      batchSize: 50,
    },
    { triggerLabel: 'second', processedLabel: 'done', docId: 'd2', folderId: 'f2' },
  ]
}
`
const SHEETS_CONFIG =
  "var SYNC_CONFIGS = [{ spreadsheetId: 'sheet-1', sheetName: 'Events', calendarId: 'shared-cal' }]\n"
const REMOVED_CONFIG =
  "var BRIEFING_CONFIGS = [{ emailRecipients: ['a@example.com'] }]\n"

test.describe('Step 1', () => {
  test('says the Apps Script API must be on before anything fails', async ({
    page,
  }) => {
    await servePage(page)
    await page.goto(PAGE_URL)
    const step1 = page.locator('.card').first()
    await expect(step1).toContainText('Apps Script API')
    await expect(
      step1.locator('a[href="https://script.google.com/home/usersettings"]')
    ).toBeVisible()
  })
})

test.describe('time zone', () => {
  test('a new project uses the browser zone', async ({ page }) => {
    const state = await openPage(page)
    await deploy(page, TOOLS.sheets)
    await page.waitForSelector('.status-ok')
    expect(state.created).toBe(1)
    expect(zoneOf(state)).toBe(BROWSER_ZONE)
  })

  test('Update keeps the project zone and config', async ({ page }) => {
    const state = await openPage(page, {
      tool: TOOLS.sheets,
      files: deployedFiles(TOOLS.sheets, SHEETS_CONFIG),
    })
    await page.locator('#btn-update-project-1').click()
    await expect.poll(() => state.puts).toBe(1)
    expect(zoneOf(state)).toBe(PROJECT_ZONE)
    expect(sourceOf(state, 'config')).toBe(SHEETS_CONFIG)
  })
})

test.describe('redeploy', () => {
  const custom = [
    { name: 'wrapper', type: 'SERVER_JS', source: 'function mine() {}' },
    { name: 'page', type: 'HTML', source: '<p>mine</p>' },
  ]

  test('keeps config, manifest and custom .gs and .html files', async ({
    page,
  }) => {
    const before = deployedFiles(TOOLS.gmail, GMAIL_CONFIG, custom)
    const state = await openPage(page, { tool: TOOLS.gmail, files: before })
    await deploy(page, TOOLS.gmail)
    await page.waitForSelector('.status-ok')

    expect(state.created).toBe(0)
    expect(state.files.map((f) => f.name)).toEqual(before.map((f) => f.name))
    for (const name of ['appsscript', 'config', 'wrapper', 'page']) {
      expect(state.files.find((f) => f.name === name)).toEqual(
        before.find((f) => f.name === name)
      )
    }
    expect(sourceOf(state, 'code')).not.toContain('@version 0.0.1')
    expect(sourceOf(state, 'setup')).toContain(TOOLS.gmail.triggerFn)
  })

  test('keeps settings in Config.gs and adds no second config', async ({
    page,
  }) => {
    const before = deployedFiles(TOOLS.gmail, '', custom).map((f) =>
      f.name === 'config' ? { ...f, name: 'Config', source: GMAIL_CONFIG } : f
    )
    const state = await openPage(page, { tool: TOOLS.gmail, files: before })
    await deploy(page, TOOLS.gmail)
    await page.waitForSelector('.status-ok')
    expect(state.files.map((f) => f.name)).toEqual(before.map((f) => f.name))
    expect(state.files.find((f) => f.name === 'Config')).toEqual(
      before.find((f) => f.name === 'Config')
    )
  })

  for (const [name, files] of Object.entries({
    'an empty list': [],
    'a list without a manifest': [
      { name: 'code', type: 'SERVER_JS', source: '// code' },
    ],
  })) {
    test(`uploads nothing when the project returns ${name}`, async ({
      page,
    }) => {
      const before = deployedFiles(TOOLS.gmail, GMAIL_CONFIG)
      const state = await openPage(page, { tool: TOOLS.gmail, files: before })
      state.contentResponse = { status: 200, body: { files } }
      await deploy(page, TOOLS.gmail)
      await expect(page.locator('.status-error')).toContainText(
        'nothing was uploaded'
      )
      expect(state.puts).toBe(0)
      expect(state.files).toEqual(before)
    })
  }

  for (const [name, contentResponse] of Object.entries({
    'is refused': { status: 500, body: { error: { message: 'Backend' } } },
    'is not found': { status: 404, body: { error: { message: 'Missing' } } },
    'has no file list': { status: 200, body: {} },
  })) {
    test(`uploads nothing when the content read ${name}`, async ({ page }) => {
      const before = deployedFiles(TOOLS.gmail, GMAIL_CONFIG, custom)
      const state = await openPage(page, { tool: TOOLS.gmail, files: before })
      state.contentResponse = contentResponse
      await deploy(page, TOOLS.gmail)
      await expect(page.locator('.status-error')).toContainText(
        'nothing was uploaded'
      )
      expect(state.puts).toBe(0)
      expect(state.created).toBe(0)
      expect(state.files).toEqual(before)
    })
  }

  test('a stored project that cannot be read is not replaced', async ({
    page,
  }) => {
    const state = await openPage(page)
    await page.evaluate(
      ([id, title]) => storeScriptId(id, title, 'project-1'),
      [TOOLS.gmail.id, TOOLS.gmail.title]
    )
    state.contentResponse = { status: 404, body: {} }
    await deploy(page, TOOLS.gmail)
    await expect(page.locator('.status-error')).toContainText(
      'nothing was uploaded'
    )
    expect(state.puts).toBe(0)
    expect(state.created).toBe(0)
  })
})

test.describe('Configure', () => {
  test('Gmail: loads saved values, saves nothing unless edited', async ({
    page,
  }) => {
    const state = await openPage(page, {
      tool: TOOLS.gmail,
      files: deployedFiles(TOOLS.gmail, GMAIL_CONFIG),
    })
    const form = await openForm(page)
    // Not one of the user's current labels, so it must be added to the list.
    await expect(field(form, 'triggerLabel')).toHaveValue('old label')
    await expect(field(form, 'processedLabel')).toHaveValue('receipts-archived')
    await expect(field(form, 'docId')).toHaveValue('doc-1')
    await expect(field(form, 'folderId')).toHaveValue('folder-1')
    await expect(form).toContainText('2 configurations')

    await save(form)
    expect(state.puts).toBe(0)

    await expect(form.locator('.btn-primary')).toBeEnabled()
    await field(form, 'docId').fill('doc-2')
    await save(form)
    expect(state.puts).toBe(1)
    const saved = new Function(
      `${sourceOf(state, 'config')}\nreturn getProcessConfig()`
    )()
    expect(saved).toEqual([
      {
        triggerLabel: 'old label',
        processedLabel: 'receipts-archived',
        docId: 'doc-2',
        folderId: 'folder-1',
        batchSize: 50,
      },
      {
        triggerLabel: 'second',
        processedLabel: 'done',
        docId: 'd2',
        folderId: 'f2',
      },
    ])

    // The form now matches what was just saved, so it can be saved again.
    await expect(form.locator('.btn-primary')).toBeEnabled()
    await field(form, 'docId').fill('doc-3')
    await save(form)
    expect(sourceOf(state, 'config')).toContain('doc-3')
  })

  test('Calendar to Sheets: loads saved values, no-op save', async ({
    page,
  }) => {
    const state = await openPage(page, {
      tool: TOOLS.sheets,
      files: deployedFiles(TOOLS.sheets, SHEETS_CONFIG),
    })
    const form = await openForm(page)
    await expect(field(form, 'calendarId')).toHaveValue('shared-cal')
    await expect(field(form, 'spreadsheetId')).toHaveValue('sheet-1')
    await expect(field(form, 'sheetName')).toHaveValue('Events')
    await save(form)
    expect(state.puts).toBe(0)
  })

  test('Calendar to Sheets: the calendar picker lists and saves a calendar', async ({
    page,
  }) => {
    const state = await openPage(page, {
      tool: TOOLS.sheets,
      files: deployedFiles(TOOLS.sheets, 'var SYNC_CONFIGS = []\n'),
    })
    const form = await openForm(page)
    await expect(field(form, 'calendarId').locator('option')).toHaveText([
      'Mine (primary)',
      'Work',
      'Family',
    ])
    await field(form, 'calendarId').selectOption('work-cal')
    await save(form)
    expect(sourceOf(state, 'config')).toContain('calendarId: "work-cal"')
  })

  test('changing a text field back after a save is saved again', async ({
    page,
  }) => {
    const state = await openPage(page, {
      tool: TOOLS.gmail,
      files: deployedFiles(TOOLS.gmail, GMAIL_CONFIG),
    })
    const form = await openForm(page)
    await field(form, 'docId').fill('doc-WRONG')
    await save(form)
    expect(sourceOf(state, 'config')).toContain('doc-WRONG')
    await field(form, 'docId').fill('doc-1')
    await save(form)
    expect(sourceOf(state, 'config')).toContain('doc-1')
    expect(sourceOf(state, 'config')).not.toContain('doc-WRONG')
  })

  test('changing a dropdown back after a save is saved again', async ({
    page,
  }) => {
    const state = await openPage(page, {
      tool: TOOLS.gmail,
      files: deployedFiles(TOOLS.gmail, GMAIL_CONFIG),
    })
    const form = await openForm(page)
    await field(form, 'processedLabel').selectOption('receipts')
    await save(form)
    expect(sourceOf(state, 'config')).toMatch(
      /processedLabel: ["']receipts["']/
    )
    await field(form, 'processedLabel').selectOption('receipts-archived')
    await save(form)
    expect(sourceOf(state, 'config')).toContain('receipts-archived')
    expect(sourceOf(state, 'config')).not.toMatch(
      /processedLabel: ["']receipts["']/
    )
  })

  test('config the page cannot read is shown as such and never saved', async ({
    page,
  }) => {
    const state = await openPage(page, {
      tool: TOOLS.sheets,
      files: deployedFiles(TOOLS.sheets, 'var SYNC_CONFIGS = loadMine()'),
    })
    const form = await openForm(page)
    await expect(form).toContainText('cannot read')
    await expect(form.locator('.btn-primary')).toHaveCount(0)
    expect(state.puts).toBe(0)
  })

  test('a failed load offers a retry instead of default values', async ({
    page,
  }) => {
    const state = await openPage(page, {
      tool: TOOLS.sheets,
      files: deployedFiles(TOOLS.sheets, SHEETS_CONFIG),
    })
    state.contentResponse = { status: 500, body: {} }
    const form = await openForm(page)
    await expect(form).toContainText('Could not load')
    await expect(form.locator('.cfg-field')).toHaveCount(0)
    state.contentResponse = null
    await form.getByRole('button', { name: 'Try again' }).click()
    await expect(field(form, 'spreadsheetId')).toHaveValue('sheet-1')
  })

  test('does not overwrite config changed elsewhere since the form opened', async ({
    page,
  }) => {
    const state = await openPage(page, {
      tool: TOOLS.sheets,
      files: deployedFiles(TOOLS.sheets, SHEETS_CONFIG),
    })
    const form = await openForm(page)
    await field(form, 'sheetName').fill('Mine')
    const edited = SHEETS_CONFIG.replace('sheet-1', 'sheet-2')
    state.files = deployedFiles(TOOLS.sheets, edited)
    await form.locator('.btn-primary').click()
    await expect(page.locator('.status-error')).toContainText('changed')
    expect(state.puts).toBe(0)

    await page.locator('#btn-configure-project-1').click()
    await page.locator('#btn-configure-project-1').click()
    await expect(field(form, 'spreadsheetId')).toHaveValue('sheet-2')
  })

  test('saving adds config.gs when the project has none', async ({ page }) => {
    const files = deployedFiles(TOOLS.sheets, '').filter(
      (f) => f.name !== 'config'
    )
    const state = await openPage(page, { tool: TOOLS.sheets, files })
    const form = await openForm(page)
    await expect(field(form, 'calendarId')).toHaveValue('me@example.com')
    await field(form, 'spreadsheetId').fill('sheet-9')
    await save(form)
    expect(sourceOf(state, 'config')).toContain('spreadsheetId: "sheet-9"')
  })

  test('a config in Config.gs is edited in place, with no second config', async ({
    page,
  }) => {
    const before = deployedFiles(TOOLS.gmail, '').map((f) =>
      f.name === 'config' ? { ...f, name: 'Config', source: GMAIL_CONFIG } : f
    )
    const state = await openPage(page, { tool: TOOLS.gmail, files: before })
    const form = await openForm(page)
    await expect(field(form, 'docId')).toHaveValue('doc-1')
    await field(form, 'docId').fill('doc-2')
    await save(form)
    expect(state.files.map((f) => f.name)).toEqual(before.map((f) => f.name))
    expect(sourceOf(state, 'Config')).toContain('doc-2')
  })

  test('refuses to save when the settings list has comments', async ({
    page,
  }) => {
    const config = `var SYNC_CONFIGS = [
  { spreadsheetId: 'a', sheetName: 'S1' }, // main
  // { spreadsheetId: 'old-doc-id', sheetName: 'Old' },
]
`
    const files = deployedFiles(TOOLS.sheets, config)
    const state = await openPage(page, { tool: TOOLS.sheets, files })
    const form = await openForm(page)
    await field(form, 'sheetName').fill('Other')
    await form.locator('.btn-primary').click()
    await expect(page.locator('.status-error')).toContainText(
      'Apps Script editor'
    )
    await expect(page.locator('.status-error')).toContainText('comments')
    expect(state.puts).toBe(0)
    expect(state.files).toEqual(files)
  })

  test('Gmail: saving keeps custom script and HTML files unchanged', async ({
    page,
  }) => {
    const custom = [
      { name: 'wrapper', type: 'SERVER_JS', source: 'function mine() {}' },
      { name: 'page', type: 'HTML', source: '<p>mine</p>' },
    ]
    const before = deployedFiles(TOOLS.gmail, GMAIL_CONFIG, custom)
    const state = await openPage(page, { tool: TOOLS.gmail, files: before })
    const form = await openForm(page)
    await field(form, 'docId').fill('doc-2')
    await save(form)
    expect(state.puts).toBe(1)
    expect(state.files.map((f) => f.name)).toEqual(before.map((f) => f.name))
    for (const name of ['appsscript', 'code', 'setup', 'wrapper', 'page']) {
      expect(state.files.find((f) => f.name === name)).toEqual(
        before.find((f) => f.name === name)
      )
    }
  })

  test('a sheet name with a newline survives a save that edits another field', async ({
    page,
  }) => {
    const config = SHEETS_CONFIG.replace("'Events'", "'My\\nevents'")
    const state = await openPage(page, {
      tool: TOOLS.sheets,
      files: deployedFiles(TOOLS.sheets, config),
    })
    const form = await openForm(page)
    await save(form)
    expect(state.puts).toBe(0)

    await expect(form.locator('.btn-primary')).toBeEnabled()
    await field(form, 'spreadsheetId').fill('sheet-2')
    await save(form)
    expect(state.puts).toBe(1)
    expect(sourceOf(state, 'config')).toContain('sheetName: "My\\nevents"')
    expect(sourceOf(state, 'config')).toContain('sheet-2')
  })
})

test.describe('uploads do not overlap', () => {
  const openHeld = async (page) => {
    const state = await openPage(page, {
      tool: TOOLS.sheets,
      files: deployedFiles(TOOLS.sheets, SHEETS_CONFIG),
    })
    const form = await openForm(page)
    await expect(field(form, 'sheetName')).toHaveValue('Events')
    let release
    state.holdPut = new Promise((resolve) => (release = resolve))
    return { state, form, release }
  }

  test('Save and Update are refused during a deploy', async ({ page }) => {
    const { state, form, release } = await openHeld(page)
    await field(form, 'sheetName').fill('Mine')
    await deploy(page, TOOLS.sheets)
    await expect.poll(() => state.puts).toBe(1)

    await form.locator('.btn-primary').click()
    await expect(page.locator('.status-error')).toContainText(
      'Another upload is running'
    )
    await page.evaluate((id) => updateScript('project-1', id), TOOLS.sheets.id)
    expect(state.puts).toBe(1)

    release()
    await page.waitForSelector('.status-ok')
    expect(state.puts).toBe(1)
    expect(sourceOf(state, 'config')).toBe(SHEETS_CONFIG)
  })

  test('Deploy is blocked during a save', async ({ page }) => {
    const { state, form, release } = await openHeld(page)
    await field(form, 'sheetName').fill('Mine')
    await form.locator('.btn-primary').click()
    await expect.poll(() => state.puts).toBe(1)

    await page.locator(`#script-${TOOLS.sheets.id}`).check()
    await expect(page.locator('#btn-deploy')).toBeDisabled()
    await page.evaluate(() => handleDeploy())
    await expect(page.locator('.status-error')).toContainText(
      'save or update is running'
    )
    expect(state.puts).toBe(1)

    release()
    await expect(form.locator('.btn-primary')).toContainText('Saved')
    expect(sourceOf(state, 'config')).toContain('sheetName: "Mine"')
  })
})

test.describe('project lookups and escaping', () => {
  for (const status of [403, 500]) {
    test(`a ${status} on the project lookup creates no second project`, async ({
      page,
    }) => {
      const state = await openPage(page)
      await page.evaluate(
        ([id, title]) => storeScriptId(id, title, 'project-1'),
        [TOOLS.gmail.id, TOOLS.gmail.title]
      )
      state.projectResponse = { status, body: {} }
      await deploy(page, TOOLS.gmail)
      await expect(page.locator('.status-error')).toBeVisible()
      expect(state.created).toBe(0)
      expect(state.puts).toBe(0)
    })
  }

  test('a saved value added to a dropdown is text, not markup', async ({
    page,
  }) => {
    const label = '<img id="evil" src=x>'
    await openPage(page, {
      tool: TOOLS.gmail,
      files: deployedFiles(
        TOOLS.gmail,
        `function getProcessConfig() { return [{ triggerLabel: 'a', processedLabel: '${label}', docId: 'd', folderId: 'f' }] }\n`
      ),
    })
    const form = await openForm(page)
    await expect(field(form, 'processedLabel')).toHaveValue(label)
    await expect(page.locator('#evil')).toHaveCount(0)
  })

  test('a file list without a manifest is not a stored project', async ({
    page,
  }) => {
    const state = await openPage(page)
    await page.evaluate(
      ([id, title]) => storeScriptId(id, title, 'project-1'),
      [TOOLS.gmail.id, TOOLS.gmail.title]
    )
    state.files = deployedFiles(TOOLS.gmail, GMAIL_CONFIG).filter(
      (f) => f.name !== 'appsscript'
    )
    const found = await page.evaluate(() => findStoredDeployments([]))
    expect(found).toEqual([])
  })

  test('a file list without a manifest cannot be linked', async ({ page }) => {
    const state = await openPage(page)
    state.files = deployedFiles(TOOLS.gmail, GMAIL_CONFIG).filter(
      (f) => f.name !== 'appsscript'
    )
    await page.evaluate((id) => {
      document.getElementById('recover-catalog-id').value = id
      document.getElementById('recover-script-id').value = 'project-1'
      return linkExistingProject()
    }, TOOLS.gmail.id)
    await expect(page.locator('.status-error')).toContainText(
      'incomplete file list'
    )
    expect(
      await page.evaluate(
        ([id, title]) => getStoredScriptId(id, title),
        [TOOLS.gmail.id, TOOLS.gmail.title]
      )
    ).toBeFalsy()
  })
})

test.describe('write lock', () => {
  test('the lock is released after a failed save', async ({ page }) => {
    const state = await openPage(page, {
      tool: TOOLS.sheets,
      files: deployedFiles(TOOLS.sheets, SHEETS_CONFIG),
    })
    const form = await openForm(page)
    await field(form, 'sheetName').fill('Mine')
    state.putStatus = 500
    await form.locator('.btn-primary').click()
    await expect(page.locator('.status-error')).toContainText('Failed to save')
    expect(await page.evaluate(() => projectWriteInFlight)).toBe(false)
    state.putStatus = null
    await save(form)
    expect(sourceOf(state, 'config')).toContain('sheetName: "Mine"')
  })

  test('the lock is released after Update, and Update keeps custom files', async ({
    page,
  }) => {
    const custom = [
      { name: 'wrapper', type: 'SERVER_JS', source: 'function mine() {}' },
      { name: 'page', type: 'HTML', source: '<p>mine</p>' },
    ]
    const before = deployedFiles(TOOLS.sheets, SHEETS_CONFIG, custom)
    const state = await openPage(page, { tool: TOOLS.sheets, files: before })
    await page.locator('#btn-update-project-1').click()
    await expect.poll(() => state.puts).toBe(1)
    await expect
      .poll(() => page.evaluate(() => projectWriteInFlight))
      .toBe(false)
    for (const name of ['appsscript', 'config', 'wrapper', 'page']) {
      expect(state.files.find((f) => f.name === name)).toEqual(
        before.find((f) => f.name === name)
      )
    }
    const form = await openForm(page)
    await field(form, 'sheetName').fill('Mine')
    await save(form)
    expect(sourceOf(state, 'config')).toContain('sheetName: "Mine"')
  })

  test('Save is refused while Update runs', async ({ page }) => {
    const state = await openPage(page, {
      tool: TOOLS.sheets,
      files: deployedFiles(TOOLS.sheets, SHEETS_CONFIG),
    })
    const form = await openForm(page)
    await field(form, 'sheetName').fill('Mine')
    let release
    state.holdPut = new Promise((resolve) => (release = resolve))
    await page.locator('#btn-update-project-1').click()
    await expect.poll(() => state.puts).toBe(1)
    await form.locator('.btn-primary').click()
    await expect(page.locator('.status-error')).toContainText(
      'Another upload is running'
    )
    expect(state.puts).toBe(1)
    release()
    await expect
      .poll(() => page.evaluate(() => projectWriteInFlight))
      .toBe(false)
    expect(sourceOf(state, 'config')).toBe(SHEETS_CONFIG)
  })
})

test.describe('Update checks the project first', () => {
  async function openUpdatable(page) {
    const state = await openPage(page, {
      tool: TOOLS.sheets,
      files: deployedFiles(TOOLS.sheets, SHEETS_CONFIG),
    })
    await expect(page.locator('#btn-update-project-1')).toBeVisible()
    return state
  }

  async function expectRefused(page, state, message) {
    const btn = page.locator('#btn-update-project-1')
    await btn.click()
    await expect(page.locator('.status-error')).toContainText(message)
    expect(state.puts).toBe(0)
    await expect(btn).toBeEnabled()
    await expect(btn).toHaveText('Update')
    await expect
      .poll(() => page.evaluate(() => projectWriteInFlight))
      .toBe(false)
  }

  test('a project whose code.gs was renamed is left alone', async ({
    page,
  }) => {
    const state = await openUpdatable(page)
    state.files = state.files.map((f) =>
      f.name === 'code' ? { ...f, name: 'Main' } : f
    )
    await expectRefused(page, state, 'does not contain this tool')
  })

  test('a project that holds another tool is left alone', async ({ page }) => {
    const state = await openUpdatable(page)
    state.files = deployedFiles(TOOLS.gmail, GMAIL_CONFIG)
    await expectRefused(page, state, 'does not contain this tool')
  })

  test('a project without a settings file is left alone', async ({ page }) => {
    const state = await openUpdatable(page)
    state.files = state.files.filter((f) => f.name !== 'config')
    await expectRefused(page, state, 'Could not find your settings file')
  })

  test('a failed project read sends nothing', async ({ page }) => {
    const state = await openUpdatable(page)
    state.contentResponse = { status: 500, body: {} }
    await expectRefused(page, state, 'Update failed')
  })

  test('a project read without files sends nothing', async ({ page }) => {
    const state = await openUpdatable(page)
    state.contentResponse = { status: 200, body: {} }
    await expectRefused(page, state, 'no file list')
  })
})

test('the project card fits a 375px phone with Update showing', async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 800 })
  await openPage(page, {
    tool: TOOLS.sheets,
    files: deployedFiles(TOOLS.sheets, SHEETS_CONFIG),
  })
  await expect(page.locator('#btn-update-project-1')).toBeVisible()
  await expect(page.locator('#btn-uninstall-project-1')).toBeVisible()
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth)
  ).toBeLessThanOrEqual(375)
})

test('the Uninstall label escapes the tool name', async ({ page }) => {
  await openPage(page, {
    tool: TOOLS.sheets,
    files: deployedFiles(TOOLS.sheets, SHEETS_CONFIG),
  })
  const label = await page.evaluate(() => {
    const id = 'calendar-to-sheets'
    scriptCatalog.find((s) => s.id === id).name = '<i>Evil</i>"'
    document.getElementById('config-card-project-1').remove()
    renderedConfigCards.clear()
    renderConfigCards([{ scriptId: 'project-1', catalogId: id, title: 'T' }])
    return document
      .getElementById('btn-uninstall-project-1')
      .getAttribute('aria-label')
  })
  expect(label).toBe('Uninstall <i>Evil</i>"')
  expect(await page.locator('#config-card-project-1 i').count()).toBe(0)
})

test.describe('a tool that is no longer offered (#795)', () => {
  const files = () => deployedFiles(REMOVED_TOOL, REMOVED_CONFIG)

  test('its deployed project causes no error and is left alone', async ({
    page,
  }) => {
    const stored = {
      [`${REMOVED_TOOL.id}\n${REMOVED_TOOL.title}`]: 'project-1',
    }
    const state = await openPage(page, {
      tool: REMOVED_TOOL,
      files: files(),
      stored,
    })
    await expect(page.locator('#script-list')).toBeVisible()
    await expect(page.locator('#script-list')).not.toContainText('Briefing')
    await expect(page.locator('#recover-catalog-id option')).toHaveCount(2)
    await expect(page.locator('#step3-card')).toBeHidden()
    await expect(page.locator('#status-area')).toBeHidden()
    expect(state.pageErrors).toEqual([])
    expect(state.writes).toEqual([])
    expect(state.files).toEqual(files())
    expect(
      await page.evaluate(() =>
        JSON.parse(localStorage.getItem('gas_copilot_deployed'))
      )
    ).toEqual(stored)
  })

  test('deploying another tool never uploads into its project', async ({
    page,
  }) => {
    // The stored ID for Calendar to Sheets wrongly points at the old project.
    const state = await openPage(page, {
      files: files(),
      stored: { [`${TOOLS.sheets.id}\n${TOOLS.sheets.title}`]: 'old-briefing' },
    })
    await deploy(page, TOOLS.sheets)
    await page.waitForSelector('.status-ok')
    expect(state.writes).toEqual([
      'POST /v1/projects',
      'PUT /v1/projects/project-1/content',
    ])
  })

  test('its project cannot be linked as another tool', async ({ page }) => {
    const state = await openPage(page, { files: files() })
    await page.evaluate((id) => {
      document.getElementById('recover-catalog-id').value = id
      document.getElementById('recover-script-id').value = 'old-briefing'
      return linkExistingProject()
    }, TOOLS.sheets.id)
    await expect(page.locator('.status-error')).toContainText(
      'Calendar to Briefing Doc, which this page no longer offers'
    )
    expect(state.writes).toEqual([])
  })
})
