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

const REPO_ROOT = path.resolve(__dirname, '..', '..')
const PAGE_URL = `file://${path.join(REPO_ROOT, 'deploy', 'index.html')}`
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
  briefing: {
    id: 'calendar-to-briefing-doc',
    title: 'OrganizerBot – Calendar to Briefing Doc',
    triggerFn: 'generateWeeklyBriefing',
  },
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
 * for `tool` already exists. Returns the live state.
 */
async function openPage(page, { tool = null, files = null } = {}) {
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
  }
  const json = (route, body, status = 200) =>
    route.fulfill({
      status,
      contentType: 'application/json',
      body: JSON.stringify(body),
    })

  await page.route(/^https?:/, (route) => route.abort())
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
    if (url.includes('userinfo'))
      return json(route, { email: 'me@example.com' })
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
  await page.locator('#btn-signin').click()
  await page.waitForSelector('body[data-deployments-loaded="true"]')
  await page.waitForFunction(
    () => userEmail && userCalendars.length && userGmailLabels.length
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
const BRIEFING_CONFIG = `var BRIEFING_CONFIGS = [
  {
    useAllCalendars: true,
    excludeCalendars: ['work-cal', 'unlisted-cal'],
    lookaheadDays: 21,
    emailRecipients: ['a@example.com', 'b@example.com'],
    emailSubject: 'My digest',
    scheduleFrequency: 'days',
    scheduleHour: 0,
    scheduleIntervalDays: 4,
  },
]
`

test.describe('Step 1', () => {
  test('says the Apps Script API must be on before anything fails', async ({
    page,
  }) => {
    await page.goto(PAGE_URL)
    const step1 = page.locator('.card').first()
    await expect(step1).toContainText('Apps Script API')
    await expect(
      step1.locator('a[href="https://script.google.com/home/usersettings"]')
    ).toBeVisible()
  })
})

test.describe('time zone', () => {
  test('a new project uses the browser zone and the form agrees', async ({
    page,
  }) => {
    const state = await openPage(page)
    await deploy(page, TOOLS.briefing)
    await page.waitForSelector('.status-ok')
    expect(state.created).toBe(1)
    expect(zoneOf(state)).toBe(BROWSER_ZONE)
    await expect(await openForm(page)).toContainText(
      `Times are in ${BROWSER_ZONE}`
    )
  })

  test('Update keeps the zone and the form shows the project zone', async ({
    page,
  }) => {
    const state = await openPage(page, {
      tool: TOOLS.briefing,
      files: deployedFiles(TOOLS.briefing, BRIEFING_CONFIG),
    })
    await page.locator('#btn-update-project-1').click()
    await expect.poll(() => state.puts).toBe(1)
    expect(zoneOf(state)).toBe(PROJECT_ZONE)
    expect(sourceOf(state, 'config')).toBe(BRIEFING_CONFIG)
    await expect(await openForm(page)).toContainText(
      `Times are in ${PROJECT_ZONE}`
    )
  })

  test('the form names no zone when the manifest has none', async ({
    page,
  }) => {
    const files = deployedFiles(TOOLS.briefing, BRIEFING_CONFIG)
    files[0].source = '{}'
    await openPage(page, { tool: TOOLS.briefing, files })
    const form = await openForm(page)
    await expect(form).toContainText("project's time zone")
    await expect(form).not.toContainText(BROWSER_ZONE)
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

  test('Briefing: loads saved values, no-op save', async ({ page }) => {
    const state = await openPage(page, {
      tool: TOOLS.briefing,
      files: deployedFiles(TOOLS.briefing, BRIEFING_CONFIG),
    })
    const form = await openForm(page)
    await expect(field(form, 'email')).toHaveValue(
      'a@example.com, b@example.com'
    )
    await expect(field(form, 'subject')).toHaveValue('My digest')
    await expect(field(form, 'lookaheadDays')).toHaveValue('21')
    await expect(field(form, 'frequency')).toHaveValue('days')
    await expect(field(form, 'triggerInterval')).toBeVisible()
    await expect(field(form, 'triggerInterval')).toHaveValue('4')
    await expect(field(form, 'triggerDay')).toBeHidden()
    await expect(field(form, 'triggerHour')).toHaveValue('0')
    await expect(
      form.locator('.cfg-calendar[value="work-cal"]')
    ).not.toBeChecked()
    await expect(
      form.locator('.cfg-calendar[value="family-cal"]')
    ).toBeChecked()
    await save(form)
    expect(state.puts).toBe(0)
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

  test('clearing the placeholder recipient removes the placeholder address', async ({
    page,
  }) => {
    const state = await openPage(page, {
      tool: TOOLS.briefing,
      files: deployedFiles(
        TOOLS.briefing,
        "var BRIEFING_CONFIGS = [{ emailRecipients: ['you@example.com'] }]\n"
      ),
    })
    const form = await openForm(page)
    await field(form, 'email').fill('')
    await save(form)
    expect(state.puts).toBe(1)
    expect(sourceOf(state, 'config')).not.toContain('you@example.com')
  })

  test('Briefing: the template placeholder becomes the signed-in address', async ({
    page,
  }) => {
    const state = await openPage(page)
    await deploy(page, TOOLS.briefing)
    await page.waitForSelector('.status-ok')
    const form = await openForm(page)
    await expect(field(form, 'email')).toHaveValue('me@example.com')
    await save(form)
    expect(sourceOf(state, 'config')).toContain(
      'emailRecipients: ["me@example.com"]'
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

  test('a subject with a newline survives a save that edits another field', async ({
    page,
  }) => {
    const config = BRIEFING_CONFIG.replace("'My digest'", "'My\\ndigest'")
    const state = await openPage(page, {
      tool: TOOLS.briefing,
      files: deployedFiles(TOOLS.briefing, config),
    })
    const form = await openForm(page)
    await save(form)
    expect(state.puts).toBe(0)

    await expect(form.locator('.btn-primary')).toBeEnabled()
    await field(form, 'email').fill('new@example.com')
    await save(form)
    expect(state.puts).toBe(1)
    expect(sourceOf(state, 'config')).toContain('emailSubject: "My\\ndigest"')
    expect(sourceOf(state, 'config')).toContain('new@example.com')
  })

  test('the calendar list says that changing a box covers all calendars', async ({
    page,
  }) => {
    await openPage(page, {
      tool: TOOLS.briefing,
      files: deployedFiles(TOOLS.briefing, BRIEFING_CONFIG),
    })
    const form = await openForm(page)
    await expect(form).toContainText('covers all calendars except')
    await expect(form).toContainText('does not show')
    await expect(form).toContainText('add later')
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

test.describe('hidden schedule fields', () => {
  const WEEKLY = 'var BRIEFING_CONFIGS = []\n'

  test('an unused interval is written once it is shown and saved', async ({
    page,
  }) => {
    const state = await openPage(page, {
      tool: TOOLS.briefing,
      files: deployedFiles(TOOLS.briefing, WEEKLY),
    })
    const form = await openForm(page)
    await field(form, 'frequency').selectOption('days')
    await field(form, 'triggerInterval').selectOption('5')
    await field(form, 'frequency').selectOption('weekly')
    await save(form)
    expect(sourceOf(state, 'config')).not.toContain('scheduleIntervalDays')
    await field(form, 'frequency').selectOption('days')
    await save(form)
    expect(sourceOf(state, 'config')).toMatch(/scheduleIntervalDays: 5/)
  })

  test('an unused weekday is written once it is shown and saved', async ({
    page,
  }) => {
    const state = await openPage(page, {
      tool: TOOLS.briefing,
      files: deployedFiles(TOOLS.briefing, WEEKLY),
    })
    const form = await openForm(page)
    await field(form, 'triggerDay').selectOption('FRIDAY')
    await field(form, 'frequency').selectOption('days')
    await save(form)
    expect(sourceOf(state, 'config')).not.toContain('FRIDAY')
    await field(form, 'frequency').selectOption('weekly')
    await save(form)
    expect(sourceOf(state, 'config')).toContain('FRIDAY')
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

  test('the project time zone is escaped', async ({ page }) => {
    const files = deployedFiles(TOOLS.briefing, BRIEFING_CONFIG)
    files[0].source = JSON.stringify({ timeZone: '<i id="tz">x</i>' })
    await openPage(page, { tool: TOOLS.briefing, files })
    const form = await openForm(page)
    await expect(page.locator('#tz')).toHaveCount(0)
    await expect(form).toContainText('<i id="tz">x</i>')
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

test.describe('write lock and calendars', () => {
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

  test('a calendar ticked, saved, then unticked and saved is written', async ({
    page,
  }) => {
    const state = await openPage(page, {
      tool: TOOLS.briefing,
      files: deployedFiles(TOOLS.briefing, BRIEFING_CONFIG),
    })
    const form = await openForm(page)
    const box = form.locator('.cfg-calendar[value="work-cal"]')
    await box.check()
    await save(form)
    expect(sourceOf(state, 'config')).not.toContain('work-cal')
    await box.uncheck()
    await save(form)
    expect(sourceOf(state, 'config')).toContain('work-cal')
  })
})
