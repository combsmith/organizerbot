// @ts-check
'use strict'

/** Playwright tests for how deploy/index.html loads tools.json (#804). */

const { test, expect } = require('@playwright/test')
const { PAGE_URL, TOOLS_URL, servePage } = require('./serve-page')
const manifest = require('../../tools.json')

const PLAIN_MESSAGE =
  '❌ The list of tools could not be loaded. Check your internet connection, then reload this page.'

/** Opens the page. `answer` replaces the response to the tools.json request. */
async function openPage(page, answer = null) {
  await page.route(/^https?:/, (route) => route.abort())
  await servePage(page)
  if (answer) await page.route(TOOLS_URL, answer)
  await page.addInitScript(() => {
    window.google = {
      accounts: {
        oauth2: {
          initTokenClient: (config) => {
            window.__scope = config.scope
            return {
              requestAccessToken: () =>
                config.callback({ access_token: 'mock' }),
            }
          },
        },
      },
    }
  })
  await page.goto(PAGE_URL)
}

test('lists the tools in tools.json', async ({ page }) => {
  await openPage(page)
  await page.locator('#btn-signin').click()

  const options = page.locator('.script-option')
  await expect(options).toHaveCount(manifest.tools.length)
  for (const [i, tool] of manifest.tools.entries()) {
    await expect(options.nth(i).locator('strong')).toHaveText(tool.name)
    await expect(options.nth(i)).toContainText(tool.description)
  }
  await expect(page.locator('#recover-catalog-id option')).toHaveText(
    manifest.tools.map((tool) => tool.name)
  )
})

test('shows a tool added to tools.json without a page change', async ({
  page,
}) => {
  const added = {
    ...manifest.tools[0],
    id: 'new-tool',
    name: 'New <b>Tool</b>',
  }
  await openPage(page, (route) =>
    route.fulfill({ json: { tools: [...manifest.tools, added] } })
  )
  await page.locator('#btn-signin').click()
  await expect(page.locator('.script-option').last()).toContainText(
    'New <b>Tool</b>'
  )
})

test('asks for the same OAuth scopes as before', async ({ page }) => {
  await openPage(page)
  await page.locator('#btn-signin').click()
  expect((await page.evaluate(() => window.__scope)).split(' ')).toEqual([
    'https://www.googleapis.com/auth/script.projects',
    'https://www.googleapis.com/auth/drive.file',
    'https://www.googleapis.com/auth/gmail.labels',
    'https://www.googleapis.com/auth/calendar.readonly',
    'email',
  ])
})

test('sign-in waits for the list of tools', async ({ page }) => {
  let release = () => {}
  const held = new Promise((resolve) => (release = () => resolve(null)))
  await openPage(page, async (route) => {
    await held
    await route.fallback()
  })
  await expect(page.locator('#btn-signin')).toBeDisabled()
  release()
  await expect(page.locator('#btn-signin')).toBeEnabled()
  await expect(page.locator('#status-area')).toBeHidden()
})

for (const [name, answer] of [
  ['there is no connection', (route) => route.abort()],
  [
    'the server answers with an error',
    (route) =>
      route.fulfill({ status: 500, json: { error: { message: 'secret' } } }),
  ],
  [
    'the file is not JSON',
    (route) => route.fulfill({ body: '{"tools": [ <html>' }),
  ],
  [
    'the file has another shape',
    (route) => route.fulfill({ json: { error: { message: 'secret' } } }),
  ],
]) {
  test(`shows a plain message when ${name}`, async ({ page }) => {
    const pageErrors = []
    page.on('pageerror', (err) => pageErrors.push(err.message))
    await openPage(page, answer)
    await expect(page.locator('#status-msg')).toHaveText(PLAIN_MESSAGE)
    await expect(page.locator('#btn-signin')).toBeDisabled()
    expect(pageErrors).toEqual([])
  })
}
