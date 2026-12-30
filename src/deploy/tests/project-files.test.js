'use strict'

const fs = require('fs')
const path = require('path')
const {
  FALLBACK_TIME_ZONE,
  getScriptCatalog,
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
} = require('../index')

const REPO_ROOT = path.join(__dirname, '..', '..', '..')
const readRepoFile = (...parts) =>
  fs.readFileSync(path.join(REPO_ROOT, ...parts), 'utf8')

const BRIEFING = 'calendar-to-briefing-doc'
const GMAIL = 'gmail-to-drive-by-labels'
const SHEETS = 'calendar-to-sheets'

/** Runs config source the way Apps Script would and returns its entries. */
function evaluate(catalogId, source) {
  const result = {
    [BRIEFING]: 'BRIEFING_CONFIGS',
    [GMAIL]: 'getProcessConfig()',
    [SHEETS]: 'SYNC_CONFIGS',
  }[catalogId]
  return new Function(`${source}\nreturn ${result}`)()
}

describe('time zone', () => {
  test.each(['Europe/Berlin', 'America/Argentina/Buenos_Aires', 'UTC'])(
    'keeps the IANA zone %s',
    (zone) => expect(resolveTimeZone(zone)).toBe(zone)
  )

  test.each([undefined, null, '', 'Etc/Unknown', '+05:30', 'a b', '"x"'])(
    'falls back for %p',
    (zone) => expect(resolveTimeZone(zone)).toBe(FALLBACK_TIME_ZONE)
  )

  test('manifest carries the zone and reads back', () => {
    const source = buildManifest('Asia/Tokyo')
    expect(JSON.parse(source)).toEqual({
      timeZone: 'Asia/Tokyo',
      dependencies: {},
      exceptionLogging: 'STACKDRIVER',
      runtimeVersion: 'V8',
      executionApi: { access: 'MYSELF' },
    })
    expect(getManifestTimeZone([{ name: 'appsscript', source }])).toBe(
      'Asia/Tokyo'
    )
  })

  test('unreadable or missing manifest has no zone', () => {
    expect(getManifestTimeZone([])).toBeNull()
    expect(
      getManifestTimeZone([{ name: 'appsscript', source: '{}' }])
    ).toBeNull()
    expect(
      getManifestTimeZone([{ name: 'appsscript', source: 'nope' }])
    ).toBeNull()
  })
})

describe('buildDeployFiles', () => {
  const deploy = (existingFiles) =>
    buildDeployFiles({
      existingFiles,
      sourceFiles: [
        { name: 'code', source: 'new code' },
        { name: 'config', source: 'template' },
      ],
      setupSource: 'new setup',
      timeZone: 'Europe/Berlin',
    })
  const manifest = {
    name: 'appsscript',
    type: 'JSON',
    source: '{"timeZone":"America/New_York"}',
  }

  test('new project gets the manifest, setup, code and config template', () => {
    const files = deploy(null)
    expect(files.map((f) => [f.name, f.type])).toEqual([
      ['appsscript', 'JSON'],
      ['setup', 'SERVER_JS'],
      ['code', 'SERVER_JS'],
      ['config', 'SERVER_JS'],
    ])
    expect(getManifestTimeZone(files)).toBe('Europe/Berlin')
    expect(files[3].source).toBe('template')
  })

  test('a project holding only the manifest is treated as new', () => {
    expect(deploy([manifest])).toEqual(deploy(null))
  })

  test('redeploy replaces only setup and code', () => {
    const config = { name: 'config', type: 'SERVER_JS', source: 'mine' }
    const wrapper = { name: 'wrapper', type: 'SERVER_JS', source: 'custom' }
    const page = { name: 'page', type: 'HTML', source: '<p>custom</p>' }
    const files = deploy([
      manifest,
      { name: 'code', type: 'SERVER_JS', source: 'old code' },
      config,
      wrapper,
      page,
      { name: 'setup', type: 'SERVER_JS', source: 'old setup' },
    ])
    expect(files).toEqual([
      manifest,
      { name: 'code', type: 'SERVER_JS', source: 'new code' },
      config,
      wrapper,
      page,
      { name: 'setup', type: 'SERVER_JS', source: 'new setup' },
    ])
  })

  test('redeploy keeps an emptied config and adds files that are missing', () => {
    const config = { name: 'config', type: 'SERVER_JS', source: '' }
    const files = deploy([manifest, config])
    expect(files).toEqual([
      manifest,
      config,
      { name: 'setup', type: 'SERVER_JS', source: 'new setup' },
      { name: 'code', type: 'SERVER_JS', source: 'new code' },
    ])
  })

  test('an HTML file named like one of ours is kept', () => {
    const page = { name: 'code', type: 'HTML', source: '<p>mine</p>' }
    const files = deploy([manifest, page])
    expect(files).toContainEqual(page)
    expect(files).toContainEqual({
      name: 'code',
      type: 'SERVER_JS',
      source: 'new code',
    })
  })
})

describe('settings kept in a file not named config', () => {
  const manifest = { name: 'appsscript', type: 'JSON', source: '{}' }
  const settings = (name) => ({
    name,
    type: 'SERVER_JS',
    source: "var SYNC_CONFIGS = [{ spreadsheetId: 'mine' }]\n",
  })
  const redeploy = (existingFiles, catalogId = SHEETS) =>
    buildDeployFiles({
      existingFiles,
      sourceFiles: [
        { name: 'code', source: 'new code' },
        { name: 'config', source: 'template' },
      ],
      setupSource: 'new setup',
      timeZone: 'UTC',
      catalogId,
    })

  test('findConfigFile prefers config, then a file declaring the settings', () => {
    const config = { name: 'config', type: 'SERVER_JS', source: '' }
    const other = settings('Config')
    expect(findConfigFile([manifest, other, config], SHEETS)).toBe(config)
    expect(findConfigFile([manifest, other], SHEETS)).toBe(other)
    expect(findConfigFile([manifest, { ...config, type: 'HTML' }])).toBe(
      undefined
    )
  })

  test.each([
    [BRIEFING, 'var BRIEFING_CONFIGS = []'],
    [GMAIL, 'function getProcessConfig() { return [] }'],
    [SHEETS, 'var SYNC_CONFIGS = []'],
    [SHEETS, "var SPREADSHEET_ID = 'x'"],
  ])('findConfigFile recognises the %s declaration', (id, source) => {
    const file = { name: 'Mine', type: 'SERVER_JS', source }
    expect(findConfigFile([manifest, file], id)).toBe(file)
  })

  test('findConfigFile ignores a variable local to a function', () => {
    const helper = {
      name: 'Helper',
      type: 'SERVER_JS',
      source:
        'function f() {\n  var SYNC_CONFIGS = []\n  return SYNC_CONFIGS\n}\n',
    }
    expect(findConfigFile([manifest, helper], SHEETS)).toBeUndefined()
    const top = { ...helper, source: `${helper.source}var SYNC_CONFIGS = []` }
    expect(findConfigFile([manifest, top], SHEETS)).toBe(top)
  })

  test('findConfigFile does not take a comparison for the settings file', () => {
    const helper = {
      name: 'Helper',
      type: 'SERVER_JS',
      source:
        'if (BRIEFING_CONFIGS === undefined) {}\nif (SYNC_CONFIGS == 1) {}',
    }
    const real = {
      name: 'Config',
      type: 'SERVER_JS',
      source: 'var SYNC_CONFIGS = []',
    }
    expect(findConfigFile([manifest, helper], SHEETS)).toBeUndefined()
    expect(findConfigFile([manifest, helper], BRIEFING)).toBeUndefined()
    expect(findConfigFile([manifest, helper, real], SHEETS)).toBe(real)
  })

  test('findConfigFile prefers the main declaration over legacy variables', () => {
    const helper = {
      name: 'Helper',
      type: 'SERVER_JS',
      source: "var SHEET_NAME = 'Log'",
    }
    const real = {
      name: 'Config',
      type: 'SERVER_JS',
      source: 'var SYNC_CONFIGS = []',
    }
    const legacy = {
      name: 'Old',
      type: 'SERVER_JS',
      source: "var SPREADSHEET_ID = 'x'",
    }
    expect(findConfigFile([manifest, helper, real], SHEETS)).toBe(real)
    expect(findConfigFile([manifest, helper, legacy], SHEETS)).toBe(helper)
  })

  test('findConfigFile ignores code, setup, comments and unrelated files', () => {
    const files = [
      manifest,
      { name: 'code', type: 'SERVER_JS', source: 'var SYNC_CONFIGS = []' },
      { name: 'setup', type: 'SERVER_JS', source: 'var SYNC_CONFIGS = []' },
      { name: 'notes', type: 'SERVER_JS', source: '// var SYNC_CONFIGS = []' },
      { name: 'empty', type: 'SERVER_JS' },
      { name: 'page', type: 'HTML', source: 'var SYNC_CONFIGS = []' },
    ]
    expect(findConfigFile(files, SHEETS)).toBeUndefined()
    expect(findConfigFile(files, 'unknown-script')).toBeUndefined()
  })

  test('redeploy does not add the config template next to Config.gs', () => {
    const files = redeploy([manifest, settings('Config')])
    expect(files.map((f) => f.name)).toEqual([
      'appsscript',
      'Config',
      'setup',
      'code',
    ])
    expect(files[1]).toEqual(settings('Config'))
  })

  test('redeploy still adds the template when no file has the settings', () => {
    const other = {
      name: 'Other',
      type: 'SERVER_JS',
      source: 'function a() {}',
    }
    expect(redeploy([manifest, other]).map((f) => f.name)).toContain('config')
  })
})

describe('hasComment', () => {
  test.each([
    ['// note', true],
    ['[1, /* note */ 2]', true],
    ['[\'// not a comment\', "/* nor this */", `//`]', false],
    ['[1, 2]', false],
  ])('%s', (text, expected) => {
    expect(hasComment(text)).toBe(expected)
  })
})

describe('parseConfigSource', () => {
  test.each([
    ['a legacy octal escape', "var SYNC_CONFIGS = [{ sheetName: '\\141' }]"],
    [
      'an octal escape with a leading zero',
      "var SYNC_CONFIGS = [{ sheetName: '\\012' }]",
    ],
    [
      'a regex hiding a double quote',
      `var x = /"/; var SYNC_CONFIGS = [{ sheetName: 'a' }]; SYNC_CONFIGS = []; "`,
    ],
    [
      'a regex hiding a single quote',
      `var x = /'/; var SYNC_CONFIGS = [{ sheetName: 'a' }]; SYNC_CONFIGS = []; '`,
    ],
    [
      'a settings array in a condition',
      "if (false) { var SYNC_CONFIGS = [{ sheetName: 'a' }] }",
    ],
    [
      'a legacy assignment after an unbraced if',
      "if (x)\nvar SPREADSHEET_ID = 'a'",
    ],
    [
      'a legacy assignment after an unbraced if, no var',
      "if (x)\nSPREADSHEET_ID = 'a'",
    ],
    ['a legacy assignment after else', "else\nvar SPREADSHEET_ID = 'a'"],
    [
      'a legacy assignment in an if block',
      "if (x) {\n  SPREADSHEET_ID = 'a'\n}",
    ],
  ])('refuses %s', (_, source) => {
    expect(parseConfigSource(SHEETS, source)).toBeNull()
  })

  test('refuses a briefing array and a getProcessConfig that are not top level', () => {
    expect(
      parseConfigSource(
        BRIEFING,
        "if (false) { var BRIEFING_CONFIGS = [{ recipient: 'a' }] }"
      )
    ).toBeNull()
    expect(
      parseConfigSource(
        GMAIL,
        'if (x) function getProcessConfig() { return [] }'
      )
    ).toBeNull()
  })

  test('still loads a lone \\0, URLs in strings and ordinary comments', () => {
    const source =
      "// see http://x.test/a\nvar SYNC_CONFIGS = [{ sheetName: 'a\\0b', calendarId: 'http://x.test/a' }] /* c */\n"
    const { entries } = parseConfigSource(SHEETS, source)
    expect(entries).toEqual([
      { sheetName: 'a\0b', calendarId: 'http://x.test/a' },
    ])
  })

  test.each([
    ['var', "foo()\nvar SYNC_CONFIGS = [{ sheetName: 'a' }]"],
    ['const', "foo()\nconst SYNC_CONFIGS = [{ sheetName: 'a' }]"],
    ['a nested call', "foo(bar())\nvar SYNC_CONFIGS = [{ sheetName: 'a' }]"],
    ['a loop-looking name', "xif()\nvar SYNC_CONFIGS = [{ sheetName: 'a' }]"],
  ])('loads a declaration after a call statement (%s)', (_, source) => {
    expect(parseConfigSource(SHEETS, source).entries).toEqual([
      { sheetName: 'a' },
    ])
  })

  test.each(['while (x)', 'for (;;)', 'if (f(x))', 'for await (y of z)'])(
    'refuses a declaration after %s',
    (head) => {
      expect(
        parseConfigSource(SHEETS, `${head}\nvar SYNC_CONFIGS = []`)
      ).toBeNull()
    }
  )

  test('findConfigFile prefers a readable declaration over a hidden Config file', () => {
    const hidden = {
      name: 'Config',
      type: 'SERVER_JS',
      source: `var x = /"/; var SYNC_CONFIGS = []; "`,
    }
    const readable = {
      name: 'settings',
      type: 'SERVER_JS',
      source: 'var SYNC_CONFIGS = []',
    }
    expect(findConfigFile([hidden, readable], SHEETS)).toBe(readable)
  })

  test('findConfigFile treats a Config file hiding its declaration behind a regex as the settings file', () => {
    const hidden = {
      name: 'Config',
      type: 'SERVER_JS',
      source: `var x = /"/; var SYNC_CONFIGS = []; "`,
    }
    const other = { name: 'helper', type: 'SERVER_JS', source: 'var y = 1' }
    expect(findConfigFile([other, hidden], SHEETS)).toBe(hidden)
    const code = {
      name: 'code',
      type: 'SERVER_JS',
      source: 'SYNC_CONFIGS; a / b',
    }
    expect(findConfigFile([code], SHEETS)).toBeUndefined()
  })

  test.each([
    [BRIEFING, 1],
    [GMAIL, 0],
    [SHEETS, 0],
  ])('reads the shipped %s template', (catalogId, count) => {
    const source = readRepoFile('src', catalogId, 'config.gs')
    const { entries, span } = parseConfigSource(catalogId, source)
    expect(entries).toHaveLength(count)
    expect(entries).toEqual(evaluate(catalogId, source))
    expect(source.slice(span.start, span.end)).toMatch(/^\[[\s\S]*\]$/)
  })

  test('reads every literal form exactly as JavaScript does', () => {
    const source = String.raw`
      // var SYNC_CONFIGS = [{ spreadsheetId: 'commented' }]
      /* SYNC_CONFIGS */
      var SYNC_CONFIGS = [
        {
          spreadsheetId: 'it\'s // not a comment', // trailing
          "sheetName": "tab\there\u0041\x42\u{1F600}\q\0",
          calendarId: ${'`multi\nline`'},
          n: [1, -2.5, 0, true, false, null, undefined],
          joined: 'a\
b',
          nested: { 'odd-key': {}, list: [] },
        },
      ];
      function helper() {}`
    const { entries } = parseConfigSource(SHEETS, source)
    expect(entries).toEqual(evaluate(SHEETS, source))
  })

  test.each([
    ['a computed value', 'var SYNC_CONFIGS = [{ calendarId: getId() }]'],
    ['an expression', 'var SYNC_CONFIGS = [{ n: 7 * 2 }]'],
    ['an octal number', 'var SYNC_CONFIGS = [{ n: 010 }]'],
    ['a template expression', 'var SYNC_CONFIGS = [{ n: `${x}` }]'],
    ['an unterminated string', "var SYNC_CONFIGS = [{ n: 'x }]"],
    ['an unterminated array', 'var SYNC_CONFIGS = [{ n: 1 }'],
    ['a spread', 'var SYNC_CONFIGS = [...others]'],
    ['a shorthand key', 'var SYNC_CONFIGS = [{ calendarId }]'],
    ['a __proto__ key', 'var SYNC_CONFIGS = [{ __proto__: {} }]'],
    ['a chained call', 'var SYNC_CONFIGS = [].concat(others)'],
    ['a later change', 'var SYNC_CONFIGS = []\nSYNC_CONFIGS.push({})'],
    ['a non-array', 'var SYNC_CONFIGS = {}'],
    ['non-object entries', 'var SYNC_CONFIGS = [[1]]'],
    ['a use with no declaration', 'fill(SYNC_CONFIGS)'],
    ['unrelated code', 'function other() {}'],
    ['a computed legacy value', 'var SPREADSHEET_ID = getId()'],
    ['a concatenated legacy value', "var SPREADSHEET_ID = 'sheet-' + '123'"],
    [
      'a conditional legacy assignment',
      "var SPREADSHEET_ID = 'prod'; if (false) { SPREADSHEET_ID = 'test'; }",
    ],
    [
      'a function-local legacy assignment',
      "function f() { var SHEET_NAME = 'Tab' }",
    ],
    ['an unbraced conditional legacy assignment', "if (x) SHEET_NAME = 'Tab'"],
    ['a repeated legacy assignment', "var SHEET_NAME = 'a'; SHEET_NAME = 'b'"],
    [
      'a compound legacy update',
      "var SPREADSHEET_ID = 'sheet-'; SPREADSHEET_ID += '123';",
    ],
  ])('refuses %s', (_, source) => {
    expect(parseConfigSource(SHEETS, source)).toBeNull()
  })

  test('reads exponent notation written by the formatter', () => {
    const source = 'var SYNC_CONFIGS = [{ a: 1e-7, b: 1.5E+21, c: 2e3 }]'
    expect(parseConfigSource(SHEETS, source).entries).toEqual(
      evaluate(SHEETS, source)
    )
    const saved = applyFormToConfig(
      SHEETS,
      'var SYNC_CONFIGS = [{ custom: 0.0000001 }]',
      { sheetName: 'Tab' }
    )
    expect(parseConfigSource(SHEETS, saved).entries[0].custom).toBe(1e-7)
  })

  test('reads back values containing backslashes unchanged', () => {
    for (const sheetName of ['C:\\users\\x', 'Team \\xmas']) {
      const saved = applyFormToConfig(
        SHEETS,
        'var SYNC_CONFIGS = [{ custom: 1 }]',
        { sheetName }
      )
      expect(parseConfigSource(SHEETS, saved).entries[0].sheetName).toBe(
        sheetName
      )
    }
  })

  test('refuses a number too large to save back', () => {
    expect(
      parseConfigSource(SHEETS, 'var SYNC_CONFIGS = [{ a: 1e999 }]')
    ).toBeNull()
  })

  test('refuses a getProcessConfig that does more than return an array', () => {
    const source = 'function getProcessConfig() { log(); return [] }'
    expect(parseConfigSource(GMAIL, source)).toBeNull()
  })

  test('a file with no code has no entries', () => {
    const empty = { entries: [], span: null }
    expect(parseConfigSource(SHEETS, '// config')).toEqual(empty)
    expect(parseConfigSource(BRIEFING, '')).toEqual(empty)
  })

  test('reads the legacy Calendar to Sheets variables', () => {
    const source =
      "var SPREADSHEET_ID = 'sheet-1', SHEET_NAME = 'Tab'\nvar CALENDAR_ID = 'cal-1'\n"
    const entry = {
      spreadsheetId: 'sheet-1',
      sheetName: 'Tab',
      calendarId: 'cal-1',
    }
    expect(parseConfigSource(SHEETS, source).entries).toEqual([entry])
    expect(
      parseConfigSource(SHEETS, source + 'var SYNC_CONFIGS = []').entries
    ).toEqual([entry])
  })
})

describe('configToFormValues', () => {
  test('missing settings show the defaults the script uses', () => {
    expect(configToFormValues(BRIEFING, {})).toEqual({
      lookaheadDays: '7',
      email: '',
      subject: 'Weekly Briefing',
      frequency: 'weekly',
      triggerHour: '7',
      triggerDay: 'MONDAY',
      triggerInterval: '1',
    })
    expect(configToFormValues(SHEETS, {}).sheetName).toBe('Sheet1')
  })

  test('midnight and several recipients are shown', () => {
    const values = configToFormValues(BRIEFING, {
      scheduleHour: 0,
      emailRecipients: ['a@example.com', 'b@example.com'],
    })
    expect(values.triggerHour).toBe('0')
    expect(values.email).toBe('a@example.com, b@example.com')
  })
})

describe('isCalendarIncluded', () => {
  test('follows useAllCalendars, excludeCalendars and calendarId', () => {
    const all = { useAllCalendars: true, excludeCalendars: ['b'] }
    expect(isCalendarIncluded(all, { id: 'a' })).toBe(true)
    expect(isCalendarIncluded(all, { id: 'b' })).toBe(false)
    expect(isCalendarIncluded({ useAllCalendars: true }, { id: 'a' })).toBe(
      true
    )
    expect(isCalendarIncluded({ calendarId: 'a' }, { id: 'a' })).toBe(true)
    expect(isCalendarIncluded({ calendarId: 'a' }, { id: 'b' })).toBe(false)
    const primary = { calendarId: 'primary' }
    expect(isCalendarIncluded(primary, { id: 'a', primary: true })).toBe(true)
    expect(isCalendarIncluded(primary, { id: 'b' })).toBe(false)
  })
})

describe('applyFormToConfig', () => {
  const savedBriefing = `// my notes
var BRIEFING_CONFIGS = [
  {
    useAllCalendars: true,
    excludeCalendars: ['hidden', 'work'],
    emailRecipients: ['a@example.com', 'b@example.com'],
    emailSubject: 'Digest',
    lookaheadDays: 21,
    scheduleFrequency: 'days',
    scheduleIntervalDays: 4,
    scheduleHour: 0,
    custom: { keep: true },
  },
  { useAllCalendars: false, calendarId: 'second' },
]
function helper() {}
`
  const calendars = [
    { id: 'home', checked: true },
    { id: 'work', checked: false },
  ]

  test.each([
    [BRIEFING, savedBriefing, calendars],
    [
      GMAIL,
      "function getProcessConfig() {\n  return [{ triggerLabel: ' a ', batchSize: 5 }]\n}\n",
      [],
    ],
    [SHEETS, "var SYNC_CONFIGS = [{ spreadsheetId: 's' }]", []],
    [SHEETS, "var SPREADSHEET_ID = 's'", []],
    [GMAIL, readRepoFile('src', GMAIL, 'config.gs'), []],
  ])('saving %s without edits changes nothing', (catalogId, source, cals) => {
    const { entries } = parseConfigSource(catalogId, source)
    const values = configToFormValues(catalogId, entries[0] || {})
    expect(applyFormToConfig(catalogId, source, values, cals)).toBe(source)
  })

  test('an edit changes only that setting', () => {
    const before = evaluate(BRIEFING, savedBriefing)
    const values = configToFormValues(BRIEFING, before[0])
    const result = applyFormToConfig(
      BRIEFING,
      savedBriefing,
      { ...values, subject: "It's Monday" },
      calendars
    )
    const [first, second] = evaluate(BRIEFING, result)
    expect(first).toEqual({ ...before[0], emailSubject: "It's Monday" })
    expect(second).toEqual(before[1])
    expect(result).toContain('// my notes')
    expect(result).toContain('function helper() {}')
  })

  test('calendar edits keep exclusions the form could not list', () => {
    const result = applyFormToConfig(BRIEFING, savedBriefing, {}, [
      { id: 'home', checked: false },
      { id: 'work', checked: true },
    ])
    expect(evaluate(BRIEFING, result)[0].excludeCalendars).toEqual([
      'hidden',
      'home',
    ])
  })

  test('calendar edits convert a single-calendar entry', () => {
    const source =
      "var BRIEFING_CONFIGS = [{ useAllCalendars: false, calendarId: 'home' }]"
    expect(applyFormToConfig(BRIEFING, source, {}, calendars)).toBe(source)
    const result = applyFormToConfig(BRIEFING, source, {}, [
      { id: 'home', checked: true },
      { id: 'work', checked: true },
      { id: 'other', checked: false },
    ])
    expect(evaluate(BRIEFING, result)).toEqual([
      { useAllCalendars: true, excludeCalendars: ['other'] },
    ])
  })

  test.each([
    ['weekly', { scheduleDay: 'FRIDAY' }],
    ['days', { scheduleIntervalDays: 3 }],
  ])('writes a first %s briefing config', (frequency, schedule) => {
    const result = applyFormToConfig(BRIEFING, '// config', {
      email: 'a@example.com, b@example.com',
      subject: '',
      lookaheadDays: 'x',
      frequency,
      triggerHour: '0',
      triggerDay: 'FRIDAY',
      triggerInterval: '3',
    })
    expect(evaluate(BRIEFING, result)).toEqual([
      {
        useAllCalendars: true,
        excludeCalendars: [],
        lookaheadDays: 7,
        emailRecipients: ['a@example.com', 'b@example.com'],
        emailSubject: 'Weekly Briefing',
        scheduleFrequency: frequency,
        scheduleHour: 0,
        ...schedule,
      },
    ])
  })

  test('writes the first Gmail config into the template', () => {
    const values = {
      triggerLabel: 'receipts',
      processedLabel: 'receipts-archived',
      docId: 'doc "1"',
      folderId: 'folder-1',
    }
    const template = readRepoFile('src', GMAIL, 'config.gs')
    const result = applyFormToConfig(GMAIL, template, values)
    expect(evaluate(GMAIL, result)).toEqual([values])
    expect(evaluate(GMAIL, applyFormToConfig(GMAIL, '', values))).toEqual([
      values,
    ])
  })

  test('editing legacy Calendar to Sheets variables adds SYNC_CONFIGS', () => {
    const source = "var SPREADSHEET_ID = 's'\nvar CALENDAR_ID = 'c'\n"
    const result = applyFormToConfig(SHEETS, source, { sheetName: 'Tab' })
    expect(evaluate(SHEETS, result)).toEqual([
      { spreadsheetId: 's', calendarId: 'c', sheetName: 'Tab' },
    ])
  })

  test('unusual kept values are written back intact', () => {
    const source =
      "var SYNC_CONFIGS = [{ 'odd-key': [[1], { a: null }], b: undefined }]"
    const result = applyFormToConfig(SHEETS, source, { spreadsheetId: 's' })
    expect(evaluate(SHEETS, result)).toEqual([
      { 'odd-key': [[1], { a: null }], b: undefined, spreadsheetId: 's' },
    ])
  })

  test('refuses to rewrite an array that holds comments', () => {
    const source = `var SYNC_CONFIGS = [
  { spreadsheetId: 'a', sheetName: 'S1' }, // main
  // { spreadsheetId: 'old-doc-id', sheetName: 'Old' },
  { spreadsheetId: 'b', sheetName: 'S2' },
]
`
    expect(() =>
      applyFormToConfig(SHEETS, source, { spreadsheetId: 'z' })
    ).toThrow(/comments.*Apps Script editor/)
    // Nothing to save, so the comments are never at risk.
    expect(applyFormToConfig(SHEETS, source, {})).toBe(source)
  })

  test('comments outside the array do not block an edit', () => {
    const source =
      '/* mine */\nvar SYNC_CONFIGS = [{ spreadsheetId: "a" }]\n// end\n'
    const result = applyFormToConfig(SHEETS, source, { spreadsheetId: 'z' })
    expect(result).toContain('/* mine */')
    expect(result).toContain('// end')
    expect(evaluate(SHEETS, result)[0].spreadsheetId).toBe('z')
  })

  test.each([
    [BRIEFING, 'calendar-to-briefing-doc', { email: 'x@example.com' }],
    [GMAIL, 'gmail-to-drive-by-labels', { docId: 'doc' }],
    [SHEETS, 'calendar-to-sheets', { spreadsheetId: 'sheet' }],
  ])(
    'a config made from our own %s template can be configured',
    (id, dir, values) => {
      const template = readRepoFile('src', dir, 'config.gs')
      const result = applyFormToConfig(id, template, values)
      expect(result).not.toBe(template)
      expect(evaluate(id, result)).toHaveLength(1)
    }
  )

  test('refuses to touch a config it cannot read', () => {
    expect(() =>
      applyFormToConfig(SHEETS, 'var SYNC_CONFIGS = load()', {})
    ).toThrow('cannot read')
  })
})

describe('deploy/index.html', () => {
  const page = readRepoFile('deploy', 'index.html')

  test('mirrors the project file and config helpers', () => {
    const extract = (text) => {
      const block =
        /\/\/ ── Project files and saved config ─[\s\S]*?\/\/ ── End of project files and saved config ─/.exec(
          text
        )
      expect(block).not.toBeNull()
      // Prettier wraps the more deeply indented copy differently; whitespace
      // inside string and regular-expression literals is kept so changed defaults are detected.
      return block[0]
        .replace(/^\s*(\/\/|\/?\*).*$/gm, '')
        .replace(
          /((?<=[(,=>:[!&|?{};]\s*|\breturn\s*)\/(?![/*])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/[a-z]*|'(?:\\[\s\S]|[^'\\\n])*'|"(?:\\[\s\S]|[^"\\\n])*"|`(?:\\[\s\S]|[^`\\])*`)|((?<=[\w$])\s+(?=[\w$])|(?<=\+)\s+(?=\+)|(?<=-)\s+(?=-))|\s+/g,
          // Whitespace that separates tokens (`return value`, `- -x`) stays as
          // one space, so copies that tokenize differently do not compare equal.
          (_, literal, separator) => literal || (separator ? ' ' : '')
        )
        .replace(/,(?=[)\]}])/g, '')
    }
    expect(extract(page)).toBe(extract(readRepoFile('src/deploy/index.js')))
  })

  test.each(getScriptCatalog().map((s) => s.id))(
    'catalog version of %s matches its @version header',
    (id) => {
      const catalogVersion = new RegExp(
        `id: '${id}',[\\s\\S]*?version: '([^']+)'`
      ).exec(page)[1]
      expect(readRepoFile('src', id, 'code.gs')).toMatch(
        `// @version ${catalogVersion}\n`
      )
    }
  )
})
