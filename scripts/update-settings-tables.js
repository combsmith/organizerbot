#!/usr/bin/env node
'use strict'

/**
 * Writes the settings table in each tool's README from tools.json.
 *
 * Usage: node scripts/update-settings-tables.js
 *
 * A Jest test (scripts/tests/tools-manifest.test.js) fails when a table is out
 * of date.
 */

const fs = require('node:fs')
const path = require('node:path')

const REPO_ROOT = path.join(__dirname, '..')
const TABLE_BLOCK =
  /(<!-- settings-table:start[^\n]*-->\n)[\s\S]*?(<!-- settings-table:end -->)/

function formatDefault(value) {
  if (value === null) return 'None'
  return value === '' ? 'Empty' : `\`${value}\``
}

/**
 * Renders settings as a Markdown table, padded the way Prettier pads it.
 *
 * @param {Array<object>} settings - `settings` of a tool in tools.json.
 * @returns {string}
 */
function renderSettingsTable(settings) {
  const rows = [
    ['Setting', 'Needed', 'Default', 'Set in', 'What it does'],
    ...settings.map((s) => [
      `\`${s.key}\``,
      s.importance[0].toUpperCase() + s.importance.slice(1),
      formatDefault(s.default),
      s.store === 'config' ? '`config.gs`' : 'Script Property',
      s.description,
    ]),
  ].map((row) => row.map((cell) => cell.replaceAll('|', '\\|')))
  const widths = rows[0].map((_, i) =>
    Math.max(...rows.map((row) => row[i].length))
  )
  const lines = rows.map(
    (row) => `| ${row.map((cell, i) => cell.padEnd(widths[i])).join(' | ')} |`
  )
  const divider = `| ${widths.map((width) => '-'.repeat(width)).join(' | ')} |`
  return [lines[0], divider, ...lines.slice(1)].join('\n')
}

/**
 * Replaces the table between the settings-table markers.
 *
 * @param {string} readme - Contents of the tool's README.
 * @param {{id: string, settings: Array<object>}} tool - Entry in tools.json.
 * @returns {string} New contents.
 * @throws {Error} When the README has no markers.
 */
function replaceSettingsTable(readme, tool) {
  if (!TABLE_BLOCK.test(readme)) {
    throw new Error(`The README of ${tool.id} has no settings-table markers`)
  }
  return readme.replace(
    TABLE_BLOCK,
    (_, start, end) =>
      `${start}\n${renderSettingsTable(tool.settings)}\n\n${end}`
  )
}

/** Updates the README of every tool in the manifest under `root`. */
function updateReadmes(manifest, root) {
  for (const tool of manifest.tools) {
    const file = path.join(root, 'src', tool.id, 'README.md')
    fs.writeFileSync(
      file,
      replaceSettingsTable(fs.readFileSync(file, 'utf8'), tool)
    )
  }
}

if (require.main === module) {
  updateReadmes(require('../tools.json'), REPO_ROOT)
}

module.exports = { renderSettingsTable, replaceSettingsTable, updateReadmes }
