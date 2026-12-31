// @ts-check
'use strict'

/**
 * Playwright tests for tools with several files, their own manifest, safety
 * settings and a Gemini key (#805). They use a made-up tool: the page offers
 * none like it yet. All Google and GitHub requests are mocked.
 */

const fs = require('fs')
const path = require('path')
const { test, expect } = require('@playwright/test')
const { PAGE_URL, TOOLS_URL, servePage } = require('./serve-page')
const { tools } = require('../../tools.json')

const REPO_ROOT = path.resolve(__dirname, '..', '..')
const BROWSER_ZONE = 'Europe/Berlin'
const RAW_BASE =
  'https://raw.githubusercontent.com/combsmith/organizerbot/main/src'
const PROJECT_URL = 'https://script.google.com/d/project-1/edit'
const STOPPED_CLAIM =
  /\b(has|is|was|been) (now )?(stopped|uninstalled|removed)/i

const SAMPLE = {
  id: 'sample-tool',
  name: 'Sample Tool',
  version: '2.0.0',
  description: 'Files sample mail.',
  files: ['code.gs', 'config.gs', 'rules.gs', 'safety.gs'],
  manifest: { file: 'appsscript.json' },
  scopes: ['https://www.googleapis.com/auth/gmail.modify'],
  settings: [
    {
      key: 'GEMINI_API_KEY',
      store: 'scriptProperty',
      importance: 'required',
      default: null,
      description: 'Your key.',
    },
  ],
  run: { function: 'runSample', schedule: 'Every 5 minutes' },
  install: {
    function: 'startSampleTriggers',
    instructions: 'Choose `startSampleTriggers` and click Run.',
  },
  stop: {
    function: 'uninstall',
    instructions: 'Choose `uninstall` and click Run.',
  },
  safety: { files: ['safety-sheet.gs', 'appsscript.json'] },
  risk: { level: 'high', reason: 'Can move sample mail to the trash.' },
  touches: {
    reads: 'Sample inbox mail.',
    changes: 'Sample labels.',
    sends: 'Sample text to Gemini.',
    trashes: 'Old sample mail.',
  },
  successCheck: 'It works.',
}

const OWN_MANIFEST = {
  timeZone: 'America/Chicago',
  dependencies: { enabledAdvancedServices: [{ userSymbol: 'Gmail' }] },
  runtimeVersion: 'V8',
}
const SAFE_MANIFEST = { ...OWN_MANIFEST, exceptionLogging: 'STACKDRIVER' }

/** Path below src/ → contents, as published on GitHub. */
const PUBLISHED = {
  'sample-tool/code.gs': '// @version 2.0.0\nfunction runSample() {}',
  'sample-tool/config.gs': '// new config',
  'sample-tool/rules.gs': '// new rules',
  'sample-tool/safety.gs': '// new safety',
  'sample-tool/appsscript.json': JSON.stringify(OWN_MANIFEST),
  'safety/optional/sample-tool/safety-sheet.gs': '// new sheet',
  'safety/optional/sample-tool/appsscript.json': JSON.stringify(SAFE_MANIFEST),
}

const script = (name, source) => ({ name, type: 'SERVER_JS', source })
const OLD_PROJECT = [
  { name: 'appsscript', type: 'JSON', source: '{"timeZone":"Asia/Tokyo"}' },
  script('code', '// @version 1.0.0\nfunction runSample() {}'),
  script('config', '// old config'),
  script('mine', '// custom'),
]

test.use({ timezoneId: BROWSER_ZONE })

/** Opens the page signed in. `files` are those of an earlier deploy. */
async function openPage(
  page,
  { tool = SAMPLE, files = null, published = PUBLISHED } = {}
) {
  const state = { files, puts: 0, created: 0, bodies: [], pageErrors: [] }
  page.on('pageerror', (err) => state.pageErrors.push(err.message))
  page.on('request', (request) => state.bodies.push(request.postData() || ''))

  await page.route(/^https?:/, (route) => route.abort())
  await servePage(page)
  await page.route(TOOLS_URL, (route) =>
    route.fulfill({ json: { tools: [...tools, tool] } })
  )
  await page.route('https://www.googleapis.com/**', (route) =>
    route.fulfill({
      json: route.request().url().includes('calendarList')
        ? { items: [] }
        : {
            files: files
              ? [{ id: 'project-1', name: `OrganizerBot – ${tool.name}` }]
              : [],
          },
    })
  )
  await page.route('https://gmail.googleapis.com/**', (route) =>
    route.fulfill({ json: { labels: [] } })
  )
  await page.route(`${RAW_BASE}/**`, (route) => {
    const file = route
      .request()
      .url()
      .slice(RAW_BASE.length + 1)
    const isRealTool = tools.some(({ id }) => file.startsWith(`${id}/`))
    const body = isRealTool
      ? fs.readFileSync(path.join(REPO_ROOT, 'src', file), 'utf8')
      : published[file]
    return body === undefined
      ? route.fulfill({ status: 404, body: 'Not Found' })
      : route.fulfill({ contentType: 'text/plain', body })
  })
  await page.route('https://script.googleapis.com/**', (route) => {
    const method = route.request().method()
    if (method === 'POST') {
      state.created++
      state.files = []
      return route.fulfill({ json: { scriptId: 'project-1' } })
    }
    if (method === 'PUT') {
      state.puts++
      state.files = JSON.parse(route.request().postData()).files
    }
    return route.fulfill({
      json: { scriptId: 'project-1', files: state.files },
    })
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
  return state
}

async function deploy(page, tool = SAMPLE) {
  await page.locator(`#script-${tool.id}`).check()
  await page.locator('#btn-deploy').click()
  await page.waitForSelector('.status-ok')
}

const sourceOf = (state, name) =>
  state.files.find((f) => f.name === name)?.source

test.describe('files', () => {
  test('a new project gets every listed file and starts in dry run', async ({
    page,
  }) => {
    const state = await openPage(page)
    await deploy(page)

    for (const file of SAMPLE.files) {
      expect(sourceOf(state, file.replace('.gs', '')), file).toBe(
        PUBLISHED[`sample-tool/${file}`]
      )
    }
    expect(sourceOf(state, 'safety-sheet')).toBe('// new sheet')
    expect(sourceOf(state, 'safety-settings')).toContain('"DRY_RUN": "true"')
    expect(sourceOf(state, 'safety-settings')).toContain(
      '"SAFETY_DEFAULTS": "safe"'
    )
    // The tool has its own install function, so there is no hourly setup.gs.
    expect(sourceOf(state, 'setup')).toBeUndefined()
    expect(JSON.parse(sourceOf(state, 'appsscript'))).toEqual({
      ...SAFE_MANIFEST,
      timeZone: BROWSER_ZONE,
    })
  })

  test('a tool without safety settings gets its own manifest', async ({
    page,
  }) => {
    const { safety: _, ...plain } = SAMPLE
    const state = await openPage(page, { tool: plain })
    await deploy(page, plain)
    expect(JSON.parse(sourceOf(state, 'appsscript'))).toEqual({
      ...OWN_MANIFEST,
      timeZone: BROWSER_ZONE,
    })
    expect(sourceOf(state, 'safety-settings')).toBeUndefined()
    expect(sourceOf(state, 'safety-sheet')).toBeUndefined()
  })

  for (const missing of Object.keys(PUBLISHED).filter(
    (name) => name !== 'sample-tool/appsscript.json'
  )) {
    test(`nothing is created when ${missing} cannot be fetched`, async ({
      page,
    }) => {
      const published = { ...PUBLISHED }
      delete published[missing]
      const state = await openPage(page, { published })
      await page.locator('#script-sample-tool').check()
      await page.locator('#btn-deploy').click()
      await expect(page.locator('.status-error')).toContainText(
        `Could not fetch ${missing.split('/').pop()}`
      )
      expect(state.created + state.puts).toBe(0)
    })
  }

  for (const [name, upload] of [
    ['Update', (page) => page.locator('#btn-update-project-1').click()],
    ['Re-deploy', (page) => deploy(page)],
  ]) {
    test(`${name} replaces all code and changes no settings`, async ({
      page,
    }) => {
      const state = await openPage(page, { files: OLD_PROJECT })
      await upload(page)
      await expect.poll(() => state.puts).toBe(1)
      expect(state.created).toBe(0)
      expect(state.files).toEqual([
        OLD_PROJECT[0],
        script('code', PUBLISHED['sample-tool/code.gs']),
        // This tool keeps no settings in config.gs, so it is code.
        script('config', '// new config'),
        OLD_PROJECT[3],
        script('rules', '// new rules'),
        script('safety', '// new safety'),
      ])
    })

    test(`${name} refreshes safety-sheet.gs where it exists`, async ({
      page,
    }) => {
      const settings = script('safety-settings', '// my settings')
      const state = await openPage(page, {
        files: [...OLD_PROJECT, script('safety-sheet', '// old'), settings],
      })
      await upload(page)
      await expect.poll(() => state.puts).toBe(1)
      expect(sourceOf(state, 'safety-sheet')).toBe('// new sheet')
      expect(state.files).toContainEqual(settings)
      expect(state.files[0]).toEqual(OLD_PROJECT[0])
    })
  }
})

test('Step 2 shows risk in words and what each tool touches', async ({
  page,
}) => {
  await openPage(page)
  for (const tool of [...tools, SAMPLE]) {
    const risk = page.locator(`#script-risk-${tool.id}`)
    await expect(risk).toBeVisible()
    await expect(risk).toContainText(new RegExp(`${tool.risk.level} risk`, 'i'))
    for (const text of [tool.risk.reason, ...Object.values(tool.touches)]) {
      await expect(risk).toContainText(text)
    }
    await expect(
      page.locator(`#script-${tool.id}`)
    ).toHaveAccessibleDescription(new RegExp(`${tool.risk.level} risk`, 'i'))
    // Not checked against the real consent screen, so never shown (#832).
    for (const scope of tool.scopes) await expect(risk).not.toContainText(scope)
  }
  await expect(page.locator('#script-risk-sample-tool')).toContainText(
    'A new install starts in dry run'
  )
  await expect(page.locator(`#script-risk-${tools[0].id}`)).not.toContainText(
    'dry run'
  )
})

test('risk labels meet WCAG AA contrast', async ({ page }) => {
  await openPage(page)
  const ratios = await page.evaluate(() => {
    const luminance = (color) => {
      const [r, g, b] = color
        .match(/\d+/g)
        .slice(0, 3)
        .map((c) => c / 255)
        .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
      return 0.2126 * r + 0.7152 * g + 0.0722 * b
    }
    return ['low', 'medium', 'high'].map((level) => {
      const el = document.createElement('span')
      el.className = `risk risk-${level}`
      document.body.append(el)
      const { color, backgroundColor } = getComputedStyle(el)
      const [a, b] = [luminance(color), luminance(backgroundColor)]
      return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
    })
  })
  for (const ratio of ratios) expect(ratio).toBeGreaterThanOrEqual(4.5)
})

test('Gemini key: numbered steps, and the page never takes the key', async ({
  page,
}) => {
  const state = await openPage(page)
  await deploy(page)
  const steps = page.locator('#key-section-project-1')
  await expect(steps.locator('ol > li').first()).toBeVisible()
  await expect(steps).toContainText('GEMINI_API_KEY')
  await expect(steps.locator(`a[href="${PROJECT_URL}"]`)).toBeVisible()
  await expect(steps.locator('input, textarea')).toHaveCount(0)
  // There is no settings form for this tool, so no Configure button either.
  await expect(page.locator('#btn-configure-project-1')).toHaveCount(0)
  expect(state.bodies.join()).not.toContain('GEMINI_API_KEY')
  expect(state.pageErrors).toEqual([])
})

test('a tool without a Gemini key shows no key steps', async ({ page }) => {
  await openPage(page)
  await deploy(page, tools[0])
  await expect(page.locator('#btn-configure-project-1')).toBeVisible()
  await expect(page.locator('#key-section-project-1')).toHaveCount(0)
})

test("install steps name the tool's own function", async ({ page }) => {
  await openPage(page)
  await deploy(page)
  const section = page.locator('#setup-section-project-1')
  await expect(section).toContainText('startSampleTriggers')
  await expect(section).toContainText('Every 5 minutes')
  await expect(section).not.toContainText(/hourly|setup/)

  // Keyboard only: the focused button goes away, so focus moves to the result.
  await section.getByRole('button', { name: /I ran/ }).focus()
  await page.keyboard.press('Enter')
  await expect(section).toContainText('Trigger previously activated')
  await expect(section).toBeFocused()
})

test('Uninstall walks through the steps and claims nothing', async ({
  page,
}) => {
  const state = await openPage(page)
  await deploy(page)
  await page
    .locator('#setup-section-project-1')
    .getByRole('button', { name: /I ran/ })
    .click()
  const before = JSON.stringify(state.files)

  const toggle = page.getByRole('button', { name: 'Uninstall Sample Tool' })
  const panel = page.locator('#uninstall-section-project-1')
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(panel).toBeHidden()
  await toggle.focus()
  await page.keyboard.press('Enter')
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await expect(toggle).toHaveAttribute(
    'aria-controls',
    'uninstall-section-project-1'
  )
  await expect(panel.locator('ol > li').first()).toBeVisible()
  await expect(panel).toContainText('Choose uninstall and click Run.')
  await expect(panel).toContainText('runSample')
  await expect(panel.locator(`a[href="${PROJECT_URL}"]`)).toBeVisible()

  const status = panel.getByRole('status')
  await expect(status).toBeEmpty()
  await panel.getByRole('button', { name: 'I did these steps' }).focus()
  await page.keyboard.press('Enter')
  await expect(status).toContainText('cannot check')
  await expect(status).toContainText('startSampleTriggers')
  await expect(page.locator('body')).not.toContainText(STOPPED_CLAIM)
  // It no longer says that the trigger is active.
  await expect(page.locator('#setup-section-project-1')).toBeHidden()

  await toggle.focus()
  await page.keyboard.press('Space')
  await expect(panel).toBeHidden()
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')

  // The project is left alone.
  expect(state.puts).toBe(1)
  expect(JSON.stringify(state.files)).toBe(before)

  // After a reload the install steps are back.
  await page.reload()
  await page.locator('#btn-signin').click()
  await expect(page.locator('#script-list')).toBeVisible()
  expect(await page.evaluate(() => isSetupDone('project-1'))).toBe(false)
})

test('Uninstall by hand for a tool without a stop function', async ({
  page,
}) => {
  await openPage(page)
  await deploy(page, tools[0])
  await page.getByRole('button', { name: `Uninstall ${tools[0].name}` }).click()
  const panel = page.locator('#uninstall-section-project-1')
  await expect(panel).toContainText('delete the trigger')
  await expect(panel).toContainText(tools[0].run.function)
})

test('status messages are in a live region from the start', async ({
  page,
}) => {
  await page.route(/^https?:/, (route) => route.abort())
  await servePage(page)
  await page.goto(PAGE_URL)
  await expect(page.locator('[role="status"]:has(> #status-area)')).toHaveCount(
    1
  )
})

test('tool text on the page is escaped and the key is never asked for', async ({
  page,
}) => {
  await openPage(page)
  const html = await page.evaluate(() => {
    const evil = {
      name: '<i>Name</i>',
      schedule: '<b>often</b>',
      triggerFn: 'run',
      install: { function: 'go', instructions: 'Go.' },
      stop: { instructions: 'Stop.' },
    }
    return {
      install: buildInstallStepsHtml(evil, 'project-1'),
      uninstall: buildUninstallStepsHtml(evil, 'project-1'),
      key: buildKeyStepsHtml('project-1'),
    }
  })
  expect(html.install).toContain('&lt;b&gt;often&lt;/b&gt;')
  expect(html.install).not.toContain('<b>often</b>')
  expect(html.uninstall).toContain('&lt;i&gt;Name&lt;/i&gt;')
  expect(html.uninstall).not.toContain('<i>Name</i>')
  expect(html.key).toContain('This page never asks for it, and cannot see it')
  expect(html.key).not.toMatch(/<(input|textarea|form)/)
  expect(html.key).not.toMatch(/paste (it|your key) (here|on this page)/i)
})
