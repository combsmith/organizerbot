'use strict'

/**
 * Serves the setup page and tools.json the way GitHub Pages does: from the
 * repo root of one https origin. The page fetches tools.json, which a browser
 * refuses for file:// pages.
 */

const path = require('path')

const REPO_ROOT = path.resolve(__dirname, '..', '..')
const ORIGIN = 'https://organizerbot.example.com'
const PAGE_URL = `${ORIGIN}/deploy/`
const TOOLS_URL = `${ORIGIN}/tools.json`

/** Call before page.goto(PAGE_URL), after any catch-all route. */
async function servePage(page) {
  await page.route(PAGE_URL, (route) =>
    route.fulfill({
      contentType: 'text/html; charset=utf-8',
      path: path.join(REPO_ROOT, 'deploy', 'index.html'),
    })
  )
  await page.route(TOOLS_URL, (route) =>
    route.fulfill({
      contentType: 'application/json',
      path: path.join(REPO_ROOT, 'tools.json'),
    })
  )
}

module.exports = { PAGE_URL, TOOLS_URL, servePage }
