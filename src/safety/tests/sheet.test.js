const fs = require('node:fs')
const path = require('node:path')
const safety = require('../index')
const sheet = require('../sheet')
const classifierTool = require('../../gmail-ai-classifier/src/index')
const { createSheetInstall } = require('./helpers/install')

const DAY_MS = 24 * 60 * 60 * 1000
const COLUMNS = [
  'Entry ID',
  'Run ID',
  'Time',
  'Function',
  'Item type',
  'Item ID',
  'Link',
  'Title',
  'From',
  'Action',
  'Reason',
  'Before',
  'After',
  'Status',
  'Note',
  'Fingerprint',
  'AI result',
  'Prior state',
  'Rules hash',
]
const LABELS = { L1: 'Bills', L2: 'Processed', L3: 'Newsletters' }

const message = (id, labelIds, extra = {}) => ({
  id,
  labelIds,
  from: 'Shop <shop@example.com>',
  subject: 'Your order',
  ...extra,
})
const mailbox = () => ({
  labels: { ...LABELS },
  threads: {
    t1: [message('m1', ['INBOX', 'UNREAD', 'L3']), message('m2', ['L3'])],
    t2: [message('m3', ['INBOX', 'CATEGORY_UPDATES'])],
  },
})
const driveFiles = () => ({
  folderA: { name: 'Inbox', parents: ['root'] },
  folderB: { name: 'Filed', parents: ['root'] },
  f1: {
    name: 'scan.pdf',
    parents: ['folderA'],
    trashed: false,
    description: 'My note',
    properties: { ai_domain: 'Old', color: 'blue' },
  },
})

const classifier = (options = {}) =>
  createSheetInstall('classifier', { mail: mailbox(), ...options })
const ingester = (options = {}) =>
  createSheetInstall('ingester', { files: driveFiles(), ...options })

const openRun = (install, functionName = 'runIt') => {
  const { settings } = safety.safetyStartRun(install)
  return sheet.safetyOpenRun(install, { functionName, settings })
}
const spreadsheetOf = (install) => install.services.SpreadsheetApp.__files[0]
/** The rows of a tab as objects keyed by column title. */
const rowsOf = (install, tabName) => {
  const tab = spreadsheetOf(install)?.getSheetByName(tabName)
  if (!tab) return []
  const [titles, ...rows] = tab.getDataRange().getValues()
  return rows.map((row) =>
    Object.fromEntries(titles.map((title, i) => [title, row[i] ?? '']))
  )
}
const labelIds = (install, threadId) =>
  install.services.Gmail.__threads[threadId].map((m) =>
    m.labelIds.slice().sort()
  )

/** A thread change whose `apply` does to the fake Gmail what a tool would do. */
const threadChange = (install, id, edit, [add = [], remove = []] = []) => ({
  type: 'thread',
  id,
  edit,
  action: 'Change the thread',
  reason: 'Rule 1',
  apply: () => install.services.Gmail.__modifyThread(id, add, remove),
})
const archive = (install, id = 't1') =>
  threadChange(install, id, { archive: true }, [[], ['INBOX']])
const addBills = (install, id = 't1') =>
  threadChange(install, id, { addLabels: ['Bills'] }, [['L1']])
const trash = (install, id = 't1') =>
  threadChange(install, id, { trash: true }, [['TRASH'], ['INBOX']])
const fileChange = (install, edit, id = 'f1') => ({
  type: 'file',
  id,
  edit,
  action: 'Change the file',
  reason: 'Rule 1',
  apply: () => {
    const body = { ...edit }
    delete body.parentId
    delete body.trash
    if (edit.trash) body.trashed = true
    const file = install.services.Drive.__files[id]
    const options = edit.parentId
      ? { addParents: edit.parentId, removeParents: file.parents.join(',') }
      : {}
    install.services.Drive.Files.update(body, id, null, options)
    install.services.Drive.Files.update.mockClear()
  },
})
/** One complete live run. Returns its ID. */
const liveRun = (install, ...changes) => {
  const { run } = openRun(install)
  const results = sheet.safetyApplyChanges(run, changes)
  sheet.safetyCloseRun(run)
  install.services.PropertiesService.getScriptProperties().deleteProperty(
    'SAFETY_PAUSED'
  )
  return { runId: run.id, results }
}
const undo = (install, runId) => {
  const result = sheet.safetyUndoRun(install, runId)
  install.services.PropertiesService.getScriptProperties().deleteProperty(
    'SAFETY_PAUSED'
  )
  return result
}

let now
beforeEach(() => {
  now = Date.parse('2027-01-01T12:00:00Z')
  // Each reading moves on a little, as a real clock does.
  jest.spyOn(Date, 'now').mockImplementation(() => (now += 5))
})
afterEach(() => jest.restoreAllMocks())

describe('opening the review Sheet', () => {
  test('creates one Sheet for the install and saves its ID', () => {
    const install = classifier()
    expect(openRun(install).ok).toBe(true)
    expect(openRun(install).ok).toBe(true)
    expect(install.services.SpreadsheetApp.__files).toHaveLength(1)
    expect(spreadsheetOf(install).name).toBe('OrganizerBot Review - classifier')
    expect(install.script.getProperty('SAFETY_SHEET_ID')).toBe(
      spreadsheetOf(install).getId()
    )
  })

  test('two first runs that overlap share one Sheet', () => {
    const install = classifier()
    const { settings } = safety.safetyStartRun(install)
    install.userLock.onAcquire = () => {
      install.userLock.onAcquire = null
      // The other run got the lock first and has just finished.
      const other = install.services.SpreadsheetApp.create('other')
      install.script.setProperty('SAFETY_SHEET_ID', other.getId())
    }
    expect(
      sheet.safetyOpenRun(install, { functionName: 'runIt', settings }).ok
    ).toBe(true)
    expect(install.services.SpreadsheetApp.__files).toHaveLength(1)
  })

  test('a Sheet that cannot be opened stops the run and is not replaced', () => {
    const install = classifier({ properties: { SAFETY_SHEET_ID: 'gone' } })
    expect(openRun(install)).toEqual({
      ok: false,
      reason: 'sheet-error',
      run: null,
    })
    expect(install.services.SpreadsheetApp.__files).toHaveLength(0)
    expect(install.logText()).toContain('SAFETY_SHEET_ID')
  })

  test('stops when the user lock is busy', () => {
    const install = classifier()
    const { settings } = safety.safetyStartRun(install)
    install.userLock.available = false
    expect(
      sheet.safetyOpenRun(install, { functionName: 'runIt', settings }).ok
    ).toBe(false)
  })
})

describe('rows worked out with other settings', () => {
  const plan = (install, ...items) => {
    const { run } = openRun(install)
    sheet.safetyPlanItems(
      run,
      items.map(([id, rulesHash]) => ({
        ...archive(install, id),
        rulesHash,
      }))
    )
    return run
  }
  const statuses = (install) =>
    rowsOf(install, 'Plan').map((row) => [row['Item ID'], row.Status])
  const dry = () => classifier({ properties: { DRY_RUN: 'true' } })

  test('are marked as out of date until they are planned again', () => {
    const install = dry()
    const run = plan(install, ['t1', 'old'], ['t2', 'new'])
    expect(sheet.safetyMarkPlanOutOfDate(run, 'new')).toBe(1)
    expect(statuses(install)).toEqual([
      ['t1', 'out of date'],
      ['t2', 'planned'],
    ])
    plan(install, ['t1', 'new'])
    expect(sheet.safetyMarkPlanOutOfDate(run, 'new')).toBe(0)
    expect(statuses(install)[0]).toEqual(['t1', 'planned'])
  })

  test('an empty Plan has none', () => {
    const { run } = openRun(dry())
    expect(sheet.safetyMarkPlanOutOfDate(run, 'new')).toBe(0)
  })

  test('a Sheet that is busy is logged and left for the next run', () => {
    const install = dry()
    const run = plan(install, ['t1', 'old'])
    install.userLock.available = false
    expect(sheet.safetyMarkPlanOutOfDate(run, 'new')).toBe(0)
    expect(statuses(install)).toEqual([['t1', 'planned']])
    expect(install.logText()).toContain('Could not mark old rows')
  })
})

test('a run can look up what the journal knows about an item', () => {
  const install = classifier()
  liveRun(install, archive(install, 't1'), archive(install, 't2'))
  liveRun(install, addBills(install, 't1'))
  const { run } = openRun(install)
  const entries = sheet.safetyFindEntries(run, ['t1'])
  expect(entries.map(({ id, status }) => [id, status])).toEqual([
    ['t1', 'done'],
    ['t1', 'done'],
  ])
  expect(JSON.parse(entries[1].after).labels).toContain('Bills')
  expect(sheet.safetyFindEntries(run, ['t9'])).toEqual([])
})

describe('what a tool can read and leave out', () => {
  const dry = () => classifier({ properties: { DRY_RUN: 'true' } })

  test('a run can read what Plan knows about each item', () => {
    const install = dry()
    const { run } = openRun(install, 'preview')
    expect(sheet.safetyReadPlan(run).items.size).toBe(0)
    sheet.safetyPlanItems(run, [
      {
        ...archive(install),
        fingerprint: 'f1',
        aiResult: '{"a":1}',
        rulesHash: 'r1',
        note: 'Look',
      },
    ])
    const { items, isFull } = sheet.safetyReadPlan(run)
    expect(isFull).toBe(false)
    expect([...items]).toEqual([
      [
        't1',
        {
          functionName: 'preview',
          status: 'planned',
          note: 'Look',
          fingerprint: 'f1',
          aiResult: '{"a":1}',
          rulesHash: 'r1',
        },
      ],
    ])
  })

  test('a failed item keeps the count of the tool and its rules hash', () => {
    const install = dry()
    const { run } = openRun(install)
    const item = { ...archive(install), fingerprint: 'f1', rulesHash: 'r1' }
    sheet.safetyPlanItems(run, [item])
    install.services.Gmail.Users.Threads.get.mockImplementationOnce(() => {
      throw new Error('Gmail is down')
    })
    sheet.safetyPlanItems(run, [
      { ...item, rulesHash: 'r2', failureNote: 'Attempt 1 of 3: ' },
    ])
    expect(rowsOf(install, 'Plan')).toMatchObject([
      {
        Status: 'failed',
        Note: 'Attempt 1 of 3: Gmail is down',
        Fingerprint: 'f1',
        'Rules hash': 'r2',
      },
    ])
  })

  test('skipUnchanged leaves an item without a row only if nothing changes', () => {
    const install = classifier()
    const { run } = openRun(install)
    const same = {
      ...threadChange(install, 't1', { addLabels: ['Newsletters'] }),
      apply: jest.fn(),
      skipUnchanged: true,
    }
    expect(sheet.safetyApplyChanges(run, [same])[0].status).toBe('done')
    expect(same.apply).not.toHaveBeenCalled()
    expect(rowsOf(install, 'Journal')).toEqual([])
    // m2 is not in the inbox, m1 is: the thread still changes.
    const part = { ...archive(install), skipUnchanged: true }
    sheet.safetyApplyChanges(run, [part])
    expect(rowsOf(install, 'Journal')).toHaveLength(1)
  })

  test('skipUnchanged works for files', () => {
    const install = ingester()
    const { run } = openRun(install)
    const same = { ...fileChange(install, { name: 'scan.pdf' }) }
    sheet.safetyApplyChanges(run, [{ ...same, skipUnchanged: true }])
    expect(rowsOf(install, 'Journal')).toEqual([])
  })

  test('a run that only did what undo cannot reverse is listed too', () => {
    const install = classifier()
    const { run } = openRun(install)
    sheet.safetyCloseRun(run, { note: 'Saved attachments' })
    expect(rowsOf(install, 'Runs')).toMatchObject([
      { 'Run ID': run.id, Note: 'Saved attachments' },
    ])
  })
})

describe('the plan of a dry run', () => {
  const dry = (options = {}) =>
    classifier({ properties: { DRY_RUN: 'true' }, ...options })

  test('writes what would change and why, in the columns of ADR 0002', () => {
    const install = dry()
    const { run } = openRun(install, 'processEmailsWithAiClassifier')
    const result = sheet.safetyPlanItems(run, [
      {
        type: 'thread',
        id: 't1',
        edit: { addLabels: ['Bills', 'New label'], trash: true },
        action: 'Add label Bills and move to trash',
        reason: 'AI: receipt',
        fingerprint: 't1:m2:abc',
        aiResult: '{"label":"Bills"}',
        rulesHash: 'r1',
      },
    ])
    sheet.safetyCloseRun(run, { geminiRequests: 3, note: 'Saved nothing' })

    expect(result).toEqual({ ok: true, written: 1, skipped: 0 })
    const tab = spreadsheetOf(install).getSheetByName('Plan')
    expect(tab.getDataRange().getValues()[0]).toEqual(COLUMNS)
    const [row] = rowsOf(install, 'Plan')
    expect(row).toMatchObject({
      'Entry ID': `${run.id}-1`,
      'Run ID': run.id,
      Time: expect.stringMatching(/^2027-01-01T12:00:00\.\d{3}Z$/),
      Function: 'processEmailsWithAiClassifier',
      'Item type': 'thread',
      'Item ID': 't1',
      Link: 'https://mail.google.com/mail/#all/t1',
      Title: 'Your order',
      From: 'Shop <shop@example.com>',
      Action: 'Add label Bills and move to trash',
      Reason: 'AI: receipt',
      Status: 'planned',
      Note: '',
      Fingerprint: 't1:m2:abc',
      'AI result': '{"label":"Bills"}',
      'Rules hash': 'r1',
    })
    expect(JSON.parse(row.Before)).toEqual({
      labels: ['Newsletters'],
      inInbox: true,
      inTrash: false,
      unread: true,
      category: null,
    })
    expect(JSON.parse(row.After)).toEqual({
      labels: ['Bills', 'New label', 'Newsletters'],
      inInbox: false,
      inTrash: true,
      unread: true,
      category: null,
    })
    expect(rowsOf(install, 'Runs')).toEqual([
      {
        'Run ID': run.id,
        Time: expect.any(String),
        Function: 'processEmailsWithAiClassifier',
        Mode: 'dry run',
        Counts: 'planned: 1',
        'Gemini requests': '3',
        Note: 'Saved nothing',
      },
    ])
  })

  test('changes nothing in the account and refuses live changes', () => {
    const install = dry()
    const before = JSON.stringify(install.services.Gmail.__threads)
    const { run } = openRun(install)
    sheet.safetyPlanItems(run, [archive(install)])
    const [result] = sheet.safetyApplyChanges(run, [archive(install)])
    expect(result.status).toBe('skipped')
    expect(JSON.stringify(install.services.Gmail.__threads)).toBe(before)
    expect(rowsOf(install, 'Journal')).toEqual([])
  })

  test('updates the row of an item it has planned before', () => {
    const install = dry()
    const first = openRun(install).run
    sheet.safetyPlanItems(first, [archive(install), archive(install, 't2')])
    const second = openRun(install).run
    sheet.safetyPlanItems(second, [
      archive(install, 't2'),
      { ...archive(install, 't2'), edit: {}, reason: 'Protected' },
    ])
    const rows = rowsOf(install, 'Plan')
    expect(rows.map((row) => row['Item ID'])).toEqual(['t1', 't2'])
    expect(rows[1]).toMatchObject({
      'Entry ID': `${first.id}-2`,
      'Run ID': second.id,
      Status: 'no change',
      Reason: 'Protected',
    })
  })

  test('a failed read keeps what Plan already knew about the item', () => {
    const install = dry()
    const first = openRun(install).run
    sheet.safetyPlanItems(first, [
      {
        ...archive(install),
        fingerprint: 'fp1',
        aiResult: '{"a":1}',
        rulesHash: 'r1',
      },
    ])
    const second = openRun(install).run
    const broken = { ...archive(install), fingerprint: 'fp1' }
    install.services.Gmail.Users.Threads.get.mockImplementationOnce(() => {
      throw new Error('Gmail is down')
    })
    sheet.safetyPlanItems(second, [broken])
    expect(rowsOf(install, 'Plan')).toHaveLength(1)
    expect(rowsOf(install, 'Plan')[0]).toMatchObject({
      'Run ID': second.id,
      Status: 'failed',
      Note: 'Gmail is down',
      Title: 'Your order',
      Fingerprint: 'fp1',
      'AI result': '{"a":1}',
      'Rules hash': 'r1',
    })
    expect(JSON.parse(rowsOf(install, 'Plan')[0].Before)).toMatchObject({
      inInbox: true,
    })
  })

  test('a failed read does not mix new settings with an old fingerprint', () => {
    const install = dry()
    const { run } = openRun(install)
    sheet.safetyPlanItems(run, [
      {
        ...archive(install),
        fingerprint: 'fp1',
        aiResult: '{"a":1}',
        rulesHash: 'r1',
      },
    ])
    install.services.Gmail.Users.Threads.get.mockImplementationOnce(() => {
      throw new Error('Gmail is down')
    })
    sheet.safetyPlanItems(run, [
      { ...archive(install), fingerprint: 'fp2', rulesHash: 'r2' },
    ])
    expect(rowsOf(install, 'Plan')).toMatchObject([
      {
        Status: 'failed',
        Fingerprint: 'fp2',
        'AI result': '',
        'Rules hash': 'r2',
      },
    ])
  })

  test('records a status and note from the tool, and items it cannot read', () => {
    const install = dry()
    const { run } = openRun(install)
    sheet.safetyPlanItems(run, [
      { ...archive(install), status: 'failed', note: 'Attempt 1' },
      archive(install, 'missing'),
    ])
    expect(rowsOf(install, 'Plan')).toMatchObject([
      { Status: 'failed', Note: 'Attempt 1' },
      {
        Status: 'failed',
        Before: '',
        Note: expect.stringMatching(/not found/),
      },
    ])
  })

  test('keeps text from other people as text', () => {
    const mail = mailbox()
    mail.threads['12345678901234567'] = [
      message('m9', ['INBOX'], {
        subject: '=IMPORTDATA("https://example.com")',
      }),
    ]
    const install = dry({ mail })
    const { run } = openRun(install)
    const item = archive(install, '12345678901234567')
    sheet.safetyPlanItems(run, [{ ...item, reason: 'x'.repeat(5000) }])
    const [row] = rowsOf(install, 'Plan')
    expect(row.Title).toBe('\'=IMPORTDATA("https://example.com")')
    expect(row['Item ID']).toBe('12345678901234567')
    expect(row.Reason.length).toBeLessThanOrEqual(1000)
  })

  test('an item with too much state is listed as failed', () => {
    const install = dry()
    const { run } = openRun(install)
    sheet.safetyPlanItems(run, [
      { ...archive(install), aiResult: 'x'.repeat(50001) },
    ])
    expect(rowsOf(install, 'Plan')).toMatchObject(
      [{ Status: 'failed', 'AI result': '', Note: /too large/ }].map((row) => ({
        ...row,
        Note: expect.stringMatching(row.Note),
      }))
    )
  })

  test('a full tab takes no new items and still updates old ones', () => {
    const install = dry()
    const { run } = openRun(install)
    sheet.safetyPlanItems(run, [archive(install)])
    const tab = spreadsheetOf(install).getSheetByName('Plan')
    const rows = tab.__getRows()
    while (rows.length < 10000) rows.push([`e${rows.length}`])
    tab.insertRowsAfter(1000, 9500)
    expect(
      sheet.safetyPlanItems(run, [
        { ...archive(install), reason: 'Rule 2' },
        archive(install, 't2'),
      ])
    ).toEqual({ ok: true, written: 1, skipped: 1 })
    expect(rows).toHaveLength(10000)
    expect(rows[0][10]).toBe('Rule 2')
    expect(install.logText()).toContain('Plan tab is full')
  })

  test('reports that nothing was planned when the Sheet cannot be written', () => {
    const install = dry()
    const { run } = openRun(install)
    install.userLock.available = false
    expect(sheet.safetyPlanItems(run, [archive(install)])).toEqual({
      ok: false,
      written: 0,
      skipped: 1,
    })
    expect(sheet.safetyCloseRun(run).ok).toBe(true)
  })

  test('lists a file with its name, folder and ai_* properties', () => {
    const install = ingester({ properties: { DRY_RUN: 'true' } })
    const { run } = openRun(install)
    sheet.safetyPlanItems(run, [
      fileChange(install, {
        name: 'bill.pdf',
        parentId: 'folderB',
        properties: { ai_domain: null, ai_org: 'Shop' },
      }),
    ])
    const [row] = rowsOf(install, 'Plan')
    expect(row).toMatchObject({ Title: 'scan.pdf', From: '' })
    expect(row.Link).toContain('f1')
    expect(JSON.parse(row.Before)).toEqual({
      name: 'scan.pdf',
      parents: ['folderA'],
      inTrash: false,
      description: 'My note',
      properties: { ai_domain: 'Old' },
    })
    expect(JSON.parse(row.After)).toEqual({
      name: 'bill.pdf',
      parents: ['folderB'],
      inTrash: false,
      description: 'My note',
      properties: { ai_org: 'Shop' },
    })
  })
})

describe('recording before changing', () => {
  test('the row is saved as pending before the change, then done', () => {
    const install = classifier()
    const { run } = openRun(install)
    const seen = []
    const change = archive(install)
    const apply = change.apply
    install.services.SpreadsheetApp.flush.mockClear()
    change.apply = () => {
      seen.push(rowsOf(install, 'Journal')[0].Status)
      expect(install.services.SpreadsheetApp.flush).toHaveBeenCalledTimes(1)
      expect(install.userLock.held).toBe(false)
      apply()
    }
    expect(sheet.safetyApplyChanges(run, [change])).toEqual([
      { id: 't1', status: 'done', note: '' },
    ])
    expect(seen).toEqual(['pending'])
    const [row] = rowsOf(install, 'Journal')
    expect(row.Status).toBe('done')
    expect(JSON.parse(row['Prior state']).messages).toEqual({
      m1: ['INBOX', 'UNREAD', 'L3'],
      m2: ['L3'],
    })
    expect(rowsOf(install, 'Runs')).toMatchObject([{ Mode: 'live' }])
  })

  test.each([
    [
      'the Sheet write fails',
      (install) =>
        install.services.SpreadsheetApp.flush.mockImplementation(() => {
          throw new Error('Service error')
        }),
    ],
    [
      'the user lock is busy',
      (install) => {
        install.userLock.available = false
      },
    ],
    [
      'the columns were changed by hand',
      (install) =>
        spreadsheetOf(install)
          .insertSheet('Journal')
          .__setHeader(['Something else']),
    ],
    [
      'the Sheet is near the size limit',
      (install) => {
        // The journal needs more rows, and the owner's own tab is huge.
        spreadsheetOf(install).insertSheet('Journal').deleteRows(2, 999)
        spreadsheetOf(install).insertSheet('Mine').insertRowsAfter(1, 400000)
      },
    ],
  ])('makes no change when %s', (_name, breakSheet) => {
    const install = classifier()
    const { run } = openRun(install)
    breakSheet(install)
    const change = { ...archive(install), apply: jest.fn() }
    const [result] = sheet.safetyApplyChanges(run, [change])
    expect(result).toMatchObject({ id: 't1', status: 'skipped' })
    expect(change.apply).not.toHaveBeenCalled()
    expect(install.logText()).toContain('Nothing was changed')
  })

  test('leaves alone an item whose state cannot be read or stored', () => {
    const mail = mailbox()
    mail.threads.big = Array.from({ length: 3000 }, (_m, i) =>
      message(`message-${i}`, ['INBOX'])
    )
    mail.threads.empty = []
    const install = classifier({ mail })
    const { run } = openRun(install)
    const changes = ['big', 'empty', 'missing', 't2'].map((id) => ({
      ...archive(install, id),
      apply: jest.fn(),
    }))
    const results = sheet.safetyApplyChanges(run, changes)
    expect(results.map((r) => r.status)).toEqual([
      'skipped',
      'skipped',
      'skipped',
      'done',
    ])
    expect(results[0].note).toContain('too large')
    expect(changes.map((c) => c.apply.mock.calls.length)).toEqual([0, 0, 0, 1])
    expect(rowsOf(install, 'Journal')).toHaveLength(1)
  })

  test('changes no mail when the Gmail advanced service is off', () => {
    const install = classifier()
    install.services.Gmail = null
    const { run } = openRun(install)
    const change = { ...archive(install), apply: jest.fn() }
    const [result] = sheet.safetyApplyChanges(run, [change])
    expect(result.note).toContain('Gmail advanced service')
    expect(change.apply).not.toHaveBeenCalled()
  })

  test('a change that throws is recorded as failed', () => {
    const install = classifier()
    const change = archive(install)
    change.apply = () => {
      throw new Error('Gmail is down')
    }
    const { results } = liveRun(install, change, archive(install, 't2'))
    expect(results.map((r) => r.status)).toEqual(['failed', 'done'])
    expect(rowsOf(install, 'Journal')[0]).toMatchObject({
      Status: 'failed',
      Note: 'Gmail is down',
    })
    expect(rowsOf(install, 'Runs')[0].Counts).toBe('failed: 1, done: 1')
  })

  test('a pause stops the run before its next item', () => {
    const install = classifier()
    const { run } = openRun(install)
    const first = archive(install)
    const apply = first.apply
    first.apply = () => {
      apply()
      safety.safetyPauseAll(install)
    }
    const second = { ...archive(install, 't2'), apply: jest.fn() }
    const results = sheet.safetyApplyChanges(run, [first, second])
    expect(results.map((r) => r.status)).toEqual(['done', 'skipped'])
    expect(second.apply).not.toHaveBeenCalled()
  })

  test('undo leaves alone an item that a pause stopped before it started', () => {
    const install = classifier()
    const { run } = openRun(install)
    const first = archive(install)
    const apply = first.apply
    first.apply = () => {
      apply()
      safety.safetyPauseAll(install)
    }
    sheet.safetyApplyChanges(run, [first, archive(install, 't2')])
    sheet.safetyCloseRun(run)
    // The owner archives t2 by hand.
    install.services.Gmail.__modifyThread('t2', [], ['INBOX'])
    expect(rowsOf(install, 'Journal')[1]).toMatchObject({
      'Item ID': 't2',
      Status: 'undone',
      Note: 'Not started, because the tool was paused',
    })
    undo(install, run.id)
    expect(labelIds(install, 't2')[0]).not.toContain('INBOX')
    expect(labelIds(install, 't1')[0]).toContain('INBOX')
  })

  test('a paused run records no new groups', () => {
    const install = classifier()
    const { run } = openRun(install)
    const many = Array.from({ length: 160 }, (_, i) => {
      install.services.Gmail.__threads['x' + i] = [message('mx' + i, ['INBOX'])]
      return { ...archive(install, 'x' + i), apply: jest.fn() }
    })
    many[0].apply = () => safety.safetyPauseAll(install)
    const results = sheet.safetyApplyChanges(run, many)
    expect(rowsOf(install, 'Journal')).toHaveLength(50)
    expect(results.filter((r) => r.status === 'skipped')).toHaveLength(159)
    expect(many[51].apply).not.toHaveBeenCalled()
  })

  test('changes nothing when the pause flag cannot be read', () => {
    const install = classifier()
    const { run } = openRun(install)
    const change = { ...archive(install), apply: jest.fn() }
    jest
      .spyOn(
        install.services.PropertiesService.getScriptProperties(),
        'getProperty'
      )
      .mockImplementation(() => {
        throw new Error('Properties are down')
      })
    const [result] = sheet.safetyApplyChanges(run, [change])
    expect(result).toMatchObject({
      status: 'skipped',
      note: 'Properties are down',
    })
    expect(change.apply).not.toHaveBeenCalled()
    expect(rowsOf(install, 'Journal')).toEqual([])
  })

  test('skips an item the owner changed after it was recorded', () => {
    const install = ingester()
    const { run } = openRun(install)
    install.services.Drive.__files.f2 = {
      name: 'b.pdf',
      parents: ['folderA'],
      trashed: false,
      description: '',
      properties: {},
    }
    const first = fileChange(install, { name: 'one.pdf' })
    const apply = first.apply
    first.apply = () => {
      apply()
      // The owner moves the second file while the first change is made.
      install.services.Drive.__files.f2.parents = ['folderB']
    }
    const second = {
      ...fileChange(install, { name: 'two.pdf' }, 'f2'),
      apply: jest.fn(),
    }
    const results = sheet.safetyApplyChanges(run, [first, second])
    expect(results.map((r) => r.status)).toEqual(['done', 'skipped'])
    expect(second.apply).not.toHaveBeenCalled()
    expect(rowsOf(install, 'Journal')[1]).toMatchObject({
      Status: 'undone',
      Note: 'Not started, because it was changed since it was recorded',
    })
  })

  test('a change that says it was not started is not recorded as made', () => {
    const install = ingester()
    const { run } = openRun(install)
    const stopped = {
      ...fileChange(install, { name: 'b.pdf' }),
      apply: () => {
        throw Object.assign(new Error('Not started: paused'), {
          isNotStarted: true,
        })
      },
    }
    const [result] = sheet.safetyApplyChanges(run, [stopped])
    expect(result.status).toBe('skipped')
    expect(rowsOf(install, 'Journal')).toMatchObject([
      { Status: 'undone', Note: 'Not started: paused' },
    ])
    expect(install.services.Drive.__files.f1.name).toBe('scan.pdf')
  })

  test.each([
    [
      'the run stops',
      () => {
        throw Object.assign(new Error('Not started: out of time'), {
          isNotStarted: true,
        })
      },
      'Not started: out of time',
    ],
    [
      'a pause that ends again',
      (install) => safety.safetyPauseAll(install),
      'Not started, because the tool was paused',
    ],
  ])('after %s the rest of the group is not even read', (_what, stop, note) => {
    const install = classifier()
    const { run } = openRun(install)
    const ids = ['x1', 'x2', 'x3', 'x4']
    const items = ids.map((id) => {
      install.services.Gmail.__threads[id] = [message('m' + id, ['INBOX'])]
      return { ...archive(install, id), apply: jest.fn() }
    })
    items[0].apply = () => stop(install)
    const { Threads } = install.services.Gmail.Users
    const get = jest.spyOn(Threads, 'get')
    const { getProperty } = install.script
    jest.spyOn(install.script, 'getProperty').mockImplementation((key) => {
      const value = getProperty(key)
      // The owner resumes the tool right after the run saw the pause.
      if (key === 'SAFETY_PAUSED' && value !== null) {
        install.script.deleteProperty(key)
      }
      return value
    })
    const results = sheet.safetyApplyChanges(run, items)
    const isStopped = results.slice(1).map((r) => [r.status, r.note])
    expect(isStopped).toEqual(Array(3).fill(['skipped', note]))
    items.slice(1).forEach((i) => expect(i.apply).not.toHaveBeenCalled())
    const readsOf = (id) => get.mock.calls.filter((c) => c.includes(id)).length
    expect(readsOf('x4')).toBeLessThan(readsOf('x1'))
    const statuses = rowsOf(install, 'Journal').map((row) => row.Status)
    expect(statuses).not.toContain('pending')
    expect(statuses.slice(1)).toEqual(['undone', 'undone', 'undone'])
  })

  test('a pause that comes while an item is read again stops its change', () => {
    const install = ingester()
    const { run } = openRun(install)
    const change = {
      ...fileChange(install, { name: 'b.pdf' }),
      apply: jest.fn(),
    }
    const { get } = install.services.Drive.Files
    const read = get.getMockImplementation()
    get.mockImplementation((...args) => {
      // Recorded already, so this is the read right before the change.
      if (rowsOf(install, 'Journal').length > 0) {
        install.services.PropertiesService.getScriptProperties().setProperty(
          'SAFETY_PAUSED',
          '[]'
        )
      }
      return read(...args)
    })
    const [result] = sheet.safetyApplyChanges(run, [change])
    expect(result.status).toBe('skipped')
    expect(change.apply).not.toHaveBeenCalled()
  })

  test('undo saves a newer entry before it reverses an older one', () => {
    const install = ingester()
    const { run } = openRun(install)
    sheet.safetyApplyChanges(run, [
      fileChange(install, { name: 'b.pdf' }),
      fileChange(install, { name: 'c.pdf' }),
    ])
    sheet.safetyCloseRun(run)
    install.services.PropertiesService.getScriptProperties().deleteProperty(
      'SAFETY_PAUSED'
    )
    const update = install.services.Drive.Files.update
    const original = update.getMockImplementation()
    update.mockImplementationOnce((...args) => {
      original(...args)
      install.userLock.available = false
    })
    expect(undo(install, run.id)).toMatchObject({
      ok: false,
      reason: 'sheet-error',
    })
    expect(install.services.Drive.__files.f1.name).toBe('b.pdf')
    expect(rowsOf(install, 'Journal').map((r) => r.Status)).toEqual([
      'done',
      'done',
    ])
    install.userLock.available = true
    expect(undo(install, run.id)).toMatchObject({ ok: true, undone: 2 })
    expect(install.services.Drive.__files.f1.name).toBe('scan.pdf')
  })

  test('undo reports a label the run created that was renamed since', () => {
    const install = classifier()
    const change = threadChange(install, 't1', { addLabels: ['New label'] }, [
      ['L9'],
    ])
    const apply = change.apply
    change.apply = () => {
      install.services.Gmail.__labels.L9 = 'New label'
      apply()
    }
    const { runId } = liveRun(install, change)
    install.services.Gmail.__labels.L9 = 'Mine/New label'
    expect(undo(install, runId)).toMatchObject({ notUndone: 1 })
    expect(rowsOf(install, 'Journal')[0]).toMatchObject({
      Status: 'not undone',
      Note: expect.stringContaining('New label'),
    })
    expect(labelIds(install, 't1')[0]).toContain('L9')
  })

  test('rows stay pending, and can be undone, if the last status is lost', () => {
    const install = classifier()
    const { run } = openRun(install)
    const change = archive(install)
    const apply = change.apply
    change.apply = () => {
      apply()
      install.userLock.available = false
    }
    expect(sheet.safetyApplyChanges(run, [change])[0].status).toBe('done')
    expect(sheet.safetyCloseRun(run).ok).toBe(false)
    install.userLock.available = true
    expect(rowsOf(install, 'Journal')[0].Status).toBe('pending')
    expect(undo(install, run.id)).toMatchObject({ ok: true, undone: 1 })
    expect(labelIds(install, 't1')[0]).toContain('INBOX')
  })

  test('records at most 50 items at a time, and an item twice separately', () => {
    const mail = mailbox()
    for (let i = 0; i < 60; i++) {
      mail.threads[`x${i}`] = [message(`xm${i}`, ['INBOX'])]
    }
    const install = classifier({ mail })
    const { run } = openRun(install)
    const pending = []
    const changes = Array.from({ length: 60 }, (_c, i) => {
      const change = archive(install, `x${i}`)
      const apply = change.apply
      change.apply = () => {
        apply()
        pending.push(
          rowsOf(install, 'Journal').filter((r) => r.Status === 'pending')
            .length
        )
      }
      return change
    })
    sheet.safetyApplyChanges(run, [...changes, addBills(install, 'x59')])
    expect(Math.max(...pending)).toBe(50)
    const rows = rowsOf(install, 'Journal')
    expect(rows).toHaveLength(61)
    expect(JSON.parse(rows[60].Before).inInbox).toBe(false)
  })
})

describe('the order of journal entries', () => {
  const entry = (runId, entryId, time) => ({ runId, entryId, time })

  test('uses the Run ID when two runs share a time, in either row order', () => {
    const a = entry('run-a', 'run-a-1', '2027-01-01T12:00:00.000Z')
    const b = entry('run-b', 'run-b-1', '2027-01-01T12:00:00.000Z')
    expect([a, b].sort(sheet.safetyCompareEntries)).toEqual([a, b])
    expect([b, a].sort(sheet.safetyCompareEntries)).toEqual([a, b])
    expect(sheet.safetyCompareEntries(a, b)).toBe(
      -sheet.safetyCompareEntries(b, a)
    )
  })
})

describe('undo of mail', () => {
  test('restores labels, inbox, unread and category on each message', () => {
    const install = classifier()
    const before = ['t1', 't2'].map((id) => labelIds(install, id))
    const { runId } = liveRun(
      install,
      threadChange(
        install,
        't1',
        {
          addLabels: ['Bills', 'Made by the run'],
          removeLabels: ['Newsletters', 'No such label'],
          archive: true,
          markRead: true,
        },
        [
          ['L1', 'L9'],
          ['L3', 'INBOX', 'UNREAD'],
        ]
      ),
      threadChange(install, 't2', { category: 'CATEGORY_PROMOTIONS' }, [
        ['CATEGORY_PROMOTIONS'],
        ['CATEGORY_UPDATES'],
      ])
    )
    // The tool created this label while it made the change.
    install.services.Gmail.__labels.L9 = 'Made by the run'

    expect(undo(install, runId)).toEqual({
      ok: true,
      reason: null,
      undone: 2,
      notUndone: 0,
      left: 0,
    })
    expect(['t1', 't2'].map((id) => labelIds(install, id))).toEqual(before)
    expect(rowsOf(install, 'Journal').map((r) => r.Status)).toEqual([
      'undone',
      'undone',
    ])
  })

  test('takes mail out of the trash and back to the inbox', () => {
    const install = classifier()
    const before = labelIds(install, 't1')
    const { runId } = liveRun(install, trash(install))
    expect(undo(install, runId).undone).toBe(1)
    expect(labelIds(install, 't1')).toEqual(before)
    expect(install.services.Gmail.Users.Messages.untrash).toHaveBeenCalledTimes(
      2
    )
  })

  test('a second undo changes nothing more', () => {
    const install = classifier()
    const { runId } = liveRun(install, trash(install), archive(install, 't2'))
    undo(install, runId)
    // The owner archives it again after the undo.
    install.services.Gmail.__modifyThread('t2', [], ['INBOX'])
    const after = JSON.stringify(install.services.Gmail.__threads)
    const { Messages } = install.services.Gmail.Users
    Messages.untrash.mockClear()
    Messages.batchModify.mockClear()
    expect(undo(install, runId)).toEqual({
      ok: true,
      reason: null,
      undone: 0,
      notUndone: 0,
      left: 0,
    })
    expect(Messages.untrash).not.toHaveBeenCalled()
    expect(Messages.batchModify).not.toHaveBeenCalled()
    expect(JSON.stringify(install.services.Gmail.__threads)).toBe(after)
  })

  test('lists a thread that was deleted from the trash', () => {
    const install = classifier()
    const { runId } = liveRun(install, trash(install), archive(install, 't2'))
    delete install.services.Gmail.__threads.t1
    expect(undo(install, runId)).toMatchObject({
      ok: true,
      undone: 1,
      notUndone: 1,
    })
    expect(rowsOf(install, 'Journal')).toMatchObject([
      { Status: 'not undone', Note: expect.stringMatching(/no longer exists/) },
      { Status: 'undone' },
    ])
  })

  test('restores the messages that are left when some were deleted', () => {
    const mail = mailbox()
    mail.threads.t1.push(message('draft', ['DRAFT']))
    const install = classifier({ mail })
    const { runId } = liveRun(install, trash(install), archive(install, 't2'))
    const { __threads: threads } = install.services.Gmail
    threads.t1 = threads.t1.filter((m) => m.id === 'm1')
    // Every recorded message of t2 is gone, but a reply keeps the thread.
    threads.t2 = [message('reply', ['INBOX'])]
    undo(install, runId)
    expect(labelIds(install, 't1')).toEqual([['INBOX', 'L3', 'UNREAD']])
    expect(rowsOf(install, 'Journal')).toMatchObject([
      { Status: 'not undone', Note: expect.stringMatching(/^1 message/) },
      { Status: 'not undone', Note: expect.stringMatching(/no longer exists/) },
    ])
  })

  test('a protected label protects the thread too', () => {
    const install = classifier()
    install.services.Gmail.__modifyThread('t1', [], ['INBOX'])
    const { runId } = liveRun(
      install,
      threadChange(install, 't1', { moveToInbox: true }, [['INBOX']])
    )
    install.script.setProperty('PROTECTED_LABELS', 'Newsletters')
    expect(undo(install, runId).notUndone).toBe(1)
    expect(labelIds(install, 't1')[1]).toContain('INBOX')
  })

  test('an edited draft does not count as a deleted message', () => {
    const mail = mailbox()
    mail.threads.t2.push(message('draft', ['DRAFT']))
    const install = classifier({ mail })
    const { runId } = liveRun(install, archive(install, 't2'))
    install.services.Gmail.__threads.t2[1].id = 'draft-2'
    expect(undo(install, runId).undone).toBe(1)
  })

  test('a new reply after the run is left alone and is not an owner edit', () => {
    const install = classifier()
    const { runId } = liveRun(
      install,
      threadChange(install, 't1', { addLabels: ['Bills'], archive: true }, [
        ['L1'],
        ['INBOX'],
      ])
    )
    install.services.Gmail.__threads.t1.push(
      message('reply', ['INBOX', 'UNREAD'])
    )
    expect(undo(install, runId)).toMatchObject({ undone: 1, notUndone: 0 })
    expect(labelIds(install, 't1')).toEqual([
      ['INBOX', 'L3', 'UNREAD'],
      ['L3'],
      ['INBOX', 'UNREAD'],
    ])
  })

  test('leaves what the owner changed since, and restores the rest', () => {
    const install = classifier()
    const gmail = install.services.Gmail
    gmail.__threads.t1[0].labelIds.push('L1')
    const { runId } = liveRun(
      install,
      threadChange(install, 't1', { addLabels: ['Bills'], archive: true }, [
        ['L1'],
        ['INBOX'],
      ])
    )
    // The owner takes Bills off the message that always had it.
    gmail.__threads.t1[0].labelIds = ['UNREAD', 'L3']
    expect(undo(install, runId)).toMatchObject({ undone: 0, notUndone: 1 })
    expect(labelIds(install, 't1')).toEqual([
      ['INBOX', 'L3', 'UNREAD'],
      ['L1', 'L3'],
    ])
    expect(rowsOf(install, 'Journal')[0]).toMatchObject({
      Status: 'not undone',
      Note: expect.stringMatching(/Bills.*changed/),
    })
  })

  test('a removed label that was deleted since is listed', () => {
    const install = classifier()
    const { runId } = liveRun(
      install,
      threadChange(install, 't1', { removeLabels: ['Newsletters'] }, [
        [],
        ['L3'],
      ])
    )
    delete install.services.Gmail.__labels.L3
    expect(undo(install, runId).notUndone).toBe(1)
    expect(rowsOf(install, 'Journal')[0].Note).toContain('no longer exists')
  })

  test('undoes the part of a failed item that was changed', () => {
    const install = classifier()
    const before = labelIds(install, 't1')
    const change = threadChange(install, 't1', {
      addLabels: ['Bills'],
      trash: true,
    })
    change.apply = () => {
      install.services.Gmail.__modifyThread('t1', ['L1'])
      throw new Error('Trash failed')
    }
    const { runId } = liveRun(install, change)
    expect(undo(install, runId).undone).toBe(1)
    expect(labelIds(install, 't1')).toEqual(before)
    expect(install.services.Gmail.Users.Messages.untrash).not.toHaveBeenCalled()
  })

  test('a later run must be undone first', () => {
    const install = classifier()
    const before = labelIds(install, 't1')
    const first = liveRun(install, archive(install))
    const second = liveRun(install, trash(install))

    expect(undo(install, first.runId)).toMatchObject({ undone: 0, left: 1 })
    expect(rowsOf(install, 'Journal')[0]).toMatchObject({
      Status: 'done',
      Note: expect.stringContaining(second.runId),
    })
    expect(labelIds(install, 't1')[0]).toContain('TRASH')

    expect(undo(install, second.runId).undone).toBe(1)
    expect(undo(install, first.runId).undone).toBe(1)
    expect(labelIds(install, 't1')).toEqual(before)
  })

  test('a later run that changed something else does not block', () => {
    const install = classifier()
    const first = liveRun(install, addBills(install))
    const failing = { ...archive(install), apply: () => null }
    liveRun(install, failing)
    expect(undo(install, first.runId).undone).toBe(1)
    expect(labelIds(install, 't1')[1]).toEqual(['L3'])
  })

  test('undoes two changes of one item in one run, even after a sort', () => {
    const install = classifier()
    const before = labelIds(install, 't1')
    const { runId } = liveRun(install, archive(install), trash(install))
    spreadsheetOf(install).getSheetByName('Journal').__getRows().reverse()
    expect(undo(install, runId).undone).toBe(2)
    expect(labelIds(install, 't1')).toEqual(before)
  })

  test('never archives a protected thread or removes a protected label', () => {
    const install = classifier()
    const gmail = install.services.Gmail
    gmail.__modifyThread('t2', [], ['INBOX'])
    const { runId } = liveRun(
      install,
      threadChange(install, 't2', { moveToInbox: true }, [['INBOX']]),
      addBills(install, 't1')
    )
    install.script.setProperty('PROTECTED_SENDERS', 'example.com')
    install.script.setProperty('PROTECTED_LABELS', 'Bills')
    expect(undo(install, runId)).toMatchObject({ undone: 0, notUndone: 2 })
    expect(labelIds(install, 't2')[0]).toContain('INBOX')
    expect(labelIds(install, 't1')[0]).toContain('L1')
  })

  test('undo archives a thread the run moved to the inbox', () => {
    const install = classifier()
    install.services.Gmail.__modifyThread('t2', [], ['INBOX'])
    const { runId } = liveRun(
      install,
      threadChange(install, 't2', { moveToInbox: true }, [['INBOX']])
    )
    expect(undo(install, runId).undone).toBe(1)
    expect(labelIds(install, 't2')[0]).not.toContain('INBOX')
  })

  test('a temporary error leaves the item to be tried again', () => {
    const install = classifier()
    const { runId } = liveRun(install, archive(install))
    const { get } = install.services.Gmail.Users.Threads
    get.mockImplementationOnce(() => {
      throw new Error('Rate limit exceeded')
    })
    expect(undo(install, runId)).toMatchObject({ undone: 0, left: 1 })
    expect(rowsOf(install, 'Journal')[0]).toMatchObject({
      Status: 'done',
      Note: expect.stringContaining('Rate limit exceeded'),
    })
    expect(undo(install, runId)).toMatchObject({ undone: 1, left: 0 })
  })
})

describe('undo of files', () => {
  const edit = {
    name: '2027 bill.pdf',
    parentId: 'folderB',
    trash: true,
    description: 'My note\n[AI_INDEXED]',
    properties: { ai_domain: 'Finance', ai_org: 'Shop' },
  }

  test('puts back the name, folder, trash state, description and properties', () => {
    const install = ingester()
    install.forgetPendingFile = jest.fn()
    const before = structuredClone(install.services.Drive.__files.f1)
    const { runId } = liveRun(install, fileChange(install, edit))
    expect(install.services.Drive.__files.f1).not.toEqual(before)
    expect(undo(install, runId)).toMatchObject({ ok: true, undone: 1 })
    expect(install.services.Drive.__files.f1).toEqual(before)
    expect(install.forgetPendingFile).toHaveBeenCalledWith('f1')

    install.services.Drive.Files.update.mockClear()
    undo(install, runId)
    expect(install.services.Drive.Files.update).not.toHaveBeenCalled()
  })

  test('leaves what the owner changed, and finds nothing to do for the rest', () => {
    const install = ingester()
    const { runId } = liveRun(
      install,
      fileChange(install, { name: 'new.pdf', description: 'x' })
    )
    Object.assign(install.services.Drive.__files.f1, {
      name: 'mine.pdf',
      description: 'My note',
    })
    expect(undo(install, runId).notUndone).toBe(1)
    expect(install.services.Drive.__files.f1.name).toBe('mine.pdf')
    expect(install.services.Drive.Files.update).not.toHaveBeenCalled()
    expect(rowsOf(install, 'Journal')[0].Note).toMatch(/name.*changed/)
  })

  test('lists a file that no longer exists', () => {
    const install = ingester()
    const { runId } = liveRun(install, fileChange(install, { trash: true }))
    delete install.services.Drive.__files.f1
    expect(undo(install, runId).notUndone).toBe(1)
  })

  test('lists a file whose folder is gone, and restores its name', () => {
    const install = ingester()
    const { runId } = liveRun(
      install,
      fileChange(install, { name: 'new.pdf', parentId: 'folderB' })
    )
    delete install.services.Drive.__files.folderA
    expect(undo(install, runId).notUndone).toBe(1)
    expect(install.services.Drive.__files.f1).toMatchObject({
      name: 'scan.pdf',
      parents: ['folderB'],
    })
    expect(rowsOf(install, 'Journal')[0].Note).toContain('folder')
  })

  test('waits for a folder that is in the trash', () => {
    const install = ingester()
    const { runId } = liveRun(
      install,
      fileChange(install, { parentId: 'folderB' })
    )
    const { folderA, f1 } = install.services.Drive.__files
    folderA.trashed = true
    expect(undo(install, runId)).toMatchObject({ undone: 0, left: 1 })
    expect(f1.parents).toEqual(['folderB'])
    folderA.trashed = false
    expect(undo(install, runId).undone).toBe(1)
    expect(f1.parents).toEqual(['folderA'])
  })

  test('restores a trashed folder before the file that was in it', () => {
    const install = ingester()
    const { runId } = liveRun(
      install,
      fileChange(install, { parentId: 'folderB' }),
      { ...fileChange(install, { trash: true }, 'folderA'), type: 'folder' }
    )
    expect(undo(install, runId).undone).toBe(2)
    const { folderA, f1 } = install.services.Drive.__files
    expect(folderA.trashed).toBe(false)
    expect(f1.parents).toEqual(['folderA'])
  })

  test('a later rename must be undone first', () => {
    const install = ingester()
    const first = liveRun(install, fileChange(install, { name: 'one.pdf' }))
    const second = liveRun(install, fileChange(install, { name: 'two.pdf' }))
    expect(undo(install, first.runId).left).toBe(1)
    undo(install, second.runId)
    expect(undo(install, first.runId).undone).toBe(1)
    expect(install.services.Drive.__files.f1.name).toBe('scan.pdf')
  })

  test('a file with no folder recorded stays where it is', () => {
    const install = ingester()
    delete install.services.Drive.__files.f1.parents
    install.services.Drive.__files.f1.description = undefined
    const change = fileChange(install, { parentId: 'folderB' })
    change.apply = () => {
      install.services.Drive.__files.f1.parents = ['folderB']
    }
    const { runId } = liveRun(install, change)
    expect(undo(install, runId).notUndone).toBe(1)
    expect(install.services.Drive.__files.f1.parents).toEqual(['folderB'])
  })
})

describe('starting an undo', () => {
  test('pauses the tool, works in dry run and after uninstall', () => {
    const install = classifier({
      triggers: ['processEmailsWithAiClassifier'],
    })
    const { runId } = liveRun(install, archive(install))
    install.script.setProperty('DRY_RUN', 'true')
    safety.safetyUninstall(install)
    expect(sheet.safetyUndoRun(install, runId).undone).toBe(1)
    expect(safety.safetyIsPaused(install)).toBe(true)
    expect(install.scriptApp.__handlers()).toEqual([])
  })

  test('holds the script lock for the whole undo', () => {
    const install = classifier()
    const { runId } = liveRun(install, archive(install))
    const held = []
    const { batchModify } = install.services.Gmail.Users.Messages
    const original = batchModify.getMockImplementation()
    batchModify.mockImplementation((...args) => {
      held.push(install.scriptLock.held)
      original(...args)
    })
    undo(install, runId)
    expect(held).toEqual([true])
    expect(install.scriptLock.held).toBe(false)
  })

  test('changes nothing while a run holds the script lock', () => {
    const install = classifier()
    const { runId } = liveRun(install, archive(install))
    install.scriptLock.available = false
    expect(undo(install, runId)).toMatchObject({ ok: false, reason: 'locked' })
    expect(labelIds(install, 't1')[0]).not.toContain('INBOX')
    expect(rowsOf(install, 'Journal')[0].Status).toBe('done')
  })

  test('changes nothing if resumeAll ran while it waited for the lock', () => {
    const install = classifier()
    const { runId } = liveRun(install, archive(install))
    install.scriptLock.onAcquire = () => {
      install.scriptLock.onAcquire = null
      install.services.PropertiesService.getScriptProperties().deleteProperty(
        'SAFETY_PAUSED'
      )
    }
    expect(sheet.safetyUndoRun(install, runId)).toMatchObject({
      ok: false,
      reason: 'resumed',
    })
    expect(labelIds(install, 't1')[0]).not.toContain('INBOX')
    expect(rowsOf(install, 'Journal')[0].Status).toBe('done')
  })

  test('with no argument, reads the run ID from SAFETY_UNDO_RUN_ID', () => {
    const install = classifier()
    const { runId } = liveRun(install, archive(install))
    install.script.setProperty('SAFETY_UNDO_RUN_ID', ` ${runId} `)
    expect(undo(install).undone).toBe(1)
  })

  test.each([
    [undefined, 'no-run-id'],
    ['run-unknown', 'unknown-run'],
  ])('given %s, lists recent live runs and changes nothing', (id, reason) => {
    const install = classifier()
    const older = liveRun(install, archive(install)).runId
    const { runId } = liveRun(install, trash(install))
    install.script.setProperty('DRY_RUN', 'true')
    const dryRun = openRun(install).run
    sheet.safetyPlanItems(dryRun, [archive(install, 't2')])
    expect(sheet.safetyUndoRun(install, id)).toMatchObject({
      ok: false,
      reason,
      undone: 0,
    })
    const log = install.logText()
    expect(log).toContain(older)
    expect(log.indexOf(runId)).toBeLessThan(log.indexOf(older))
    expect(install.logText()).not.toContain(dryRun.id)
    expect(safety.safetyIsPaused(install)).toBe(false)
  })

  test('says so when there is nothing recorded', () => {
    const install = classifier()
    expect(undo(install, 'run-1').reason).toBe('no-sheet')
    openRun(install)
    expect(undo(install).reason).toBe('no-run-id')
    expect(install.logText()).toContain('no runs')
  })

  test('stops when the mode is invalid, the pause fails or the Sheet is gone', () => {
    const install = classifier({
      triggers: ['processEmailsWithAiClassifier'],
    })
    const { runId } = liveRun(install, archive(install))
    const { deleteTrigger } = install.scriptApp
    install.scriptApp.deleteTrigger = () => {
      throw new Error('Service error')
    }
    expect(undo(install, runId).reason).toBe('triggers-left')
    install.scriptApp.deleteTrigger = deleteTrigger

    install.script.setProperty('SAFETY_DEFAULTS', 'legcay')
    expect(undo(install, runId).reason).toBe('invalid-mode')
    install.script.setProperty('SAFETY_DEFAULTS', 'safe')

    install.script.setProperty('SAFETY_SHEET_ID', 'gone')
    expect(undo(install, runId).reason).toBe('sheet-error')
    expect(labelIds(install, 't1')[0]).not.toContain('INBOX')
  })

  test('stops before the 6-minute limit and can be continued', () => {
    const install = classifier()
    const { runId } = liveRun(install, archive(install), archive(install, 't2'))
    const { get } = install.services.Gmail.Users.Threads
    const original = get.getMockImplementation()
    get.mockImplementationOnce((...args) => {
      now += 6 * 60 * 1000
      return original(...args)
    })
    expect(undo(install, runId)).toMatchObject({
      ok: false,
      reason: 'out-of-time',
      undone: 1,
      left: 1,
    })
    expect(undo(install, runId)).toMatchObject({ ok: true, undone: 1 })
    expect(labelIds(install, 't1')[0]).toContain('INBOX')
  })
})

describe('keeping the journal small', () => {
  const liveInstall = () => {
    const install = classifier()
    return { install, ...liveRun(install, archive(install)) }
  }

  test('removes entries older than 30 days and keeps the rest', () => {
    const { install } = liveInstall()
    now += 20 * DAY_MS
    const { runId } = liveRun(install, archive(install, 't2'))
    now += 10 * DAY_MS
    openRun(install)
    expect(rowsOf(install, 'Journal').map((r) => r['Run ID'])).toEqual([runId])
    expect(rowsOf(install, 'Runs').map((r) => r['Run ID'])).toEqual([runId])
    expect(undo(install, runId).undone).toBe(1)
  })

  test('removes rows one by one where new and old rows are mixed', () => {
    const { install } = liveInstall()
    const rows = spreadsheetOf(install).getSheetByName('Journal').__getRows()
    const copy = (id, time) => {
      const row = rows[0].slice()
      row[0] = id
      row[2] = time
      return row
    }
    const old = '2026-10-01T00:00:00.000Z'
    rows.push(
      copy('old-1', old),
      copy('unreadable', 'last week'),
      copy('old-2', old),
      copy('old-3', old)
    )
    openRun(install)
    expect(rowsOf(install, 'Journal').map((r) => r['Entry ID'])).toEqual([
      expect.stringMatching(/^run-/),
      'unreadable',
    ])
  })

  test('removes an empty journal tab, even when the grid is full', () => {
    const { install } = liveInstall()
    const runs = spreadsheetOf(install).getSheetByName('Runs')
    runs.deleteRows(3, 998)
    now += 31 * DAY_MS
    openRun(install)
    expect(spreadsheetOf(install).getSheetByName('Journal')).toBeNull()
    expect(rowsOf(install, 'Runs')).toEqual([])
    const { results } = liveRun(install, archive(install, 't2'))
    expect(results[0].status).toBe('done')
  })

  test('a dry run prunes nothing', () => {
    const { install } = liveInstall()
    now += 31 * DAY_MS
    install.script.setProperty('DRY_RUN', 'true')
    openRun(install)
    expect(rowsOf(install, 'Journal')).toHaveLength(1)
  })

  test('a failed prune does not stop the run', () => {
    const { install } = liveInstall()
    now += 31 * DAY_MS
    install.services.SpreadsheetApp.flush.mockImplementationOnce(() => {
      throw new Error('Service error')
    })
    expect(openRun(install).ok).toBe(true)
    expect(install.logText()).toContain('old rows')
  })

  test('adds rows to the grid when a tab has none left', () => {
    const { install, runId } = liveInstall()
    spreadsheetOf(install).getSheetByName('Journal').deleteRows(3, 998)
    const { results } = liveRun(install, archive(install, 't2'))
    expect(results[0].status).toBe('done')
    const rows = rowsOf(install, 'Journal')
    expect(rows.map((r) => r['Item ID'])).toEqual(['t1', 't2'])
    expect(rows[0]['Run ID']).toBe(runId)
  })

  test('a full tab starts a new one, and undo reads both', () => {
    const { install, runId } = liveInstall()
    const journal = spreadsheetOf(install).getSheetByName('Journal')
    const rows = journal.__getRows()
    while (rows.length < 50000) rows.push([])
    journal.insertRowsAfter(1000, 49001)
    const second = liveRun(install, archive(install, 't2'))
    expect(rowsOf(install, 'Journal 2')).toHaveLength(1)
    expect(undo(install, second.runId).undone).toBe(1)
    expect(undo(install, runId).undone).toBe(1)
  })
})

describe('overlapping runs', () => {
  test('two runs that take turns keep every row with its own run', () => {
    const install = classifier()
    const first = openRun(install, 'first').run
    const second = openRun(install, 'second').run
    expect(first.id).not.toBe(second.id)
    const change = archive(install)
    const apply = change.apply
    change.apply = () => {
      // The other run writes its rows while this one is at work.
      sheet.safetyApplyChanges(second, [archive(install, 't2')])
      apply()
    }
    sheet.safetyApplyChanges(first, [change])
    sheet.safetyCloseRun(second)
    sheet.safetyCloseRun(first)
    expect(rowsOf(install, 'Journal')).toMatchObject([
      { 'Run ID': first.id, 'Item ID': 't1', Status: 'done' },
      { 'Run ID': second.id, 'Item ID': 't2', Status: 'done' },
    ])
    expect(rowsOf(install, 'Runs')).toMatchObject([
      { Function: 'first', Counts: 'done: 1' },
      { Function: 'second', Counts: 'done: 1' },
    ])
  })

  test('a status finds its row after another run removed rows above it', () => {
    const install = classifier()
    liveRun(install, archive(install, 't2'))
    const { run } = openRun(install)
    const change = archive(install)
    const apply = change.apply
    change.apply = () => {
      spreadsheetOf(install).getSheetByName('Journal').deleteRows(2, 1)
      apply()
    }
    sheet.safetyApplyChanges(run, [change])
    expect(rowsOf(install, 'Journal')).toMatchObject([
      { 'Run ID': run.id, Status: 'done' },
    ])
  })

  test('a row the owner deleted is logged, not written elsewhere', () => {
    const install = classifier()
    const { run } = openRun(install)
    const change = archive(install)
    const apply = change.apply
    change.apply = () => {
      spreadsheetOf(install).getSheetByName('Journal').deleteRows(2, 1)
      apply()
    }
    sheet.safetyApplyChanges(run, [change])
    expect(rowsOf(install, 'Journal')).toEqual([])
    expect(install.logText()).toContain('could not be saved')
  })

  test('every write to the Sheet happens under the user lock', () => {
    const install = classifier()
    const held = []
    install.services.SpreadsheetApp.flush.mockImplementation(() =>
      held.push(install.userLock.held)
    )
    const { runId } = liveRun(install, archive(install))
    undo(install, runId)
    expect(held.length).toBeGreaterThan(3)
    expect(held.every(Boolean)).toBe(true)
    expect(install.userLock.held).toBe(false)
  })

  test('the script lock of a run is not waited for, taken or released', () => {
    const install = classifier()
    const lock = install.scriptLock
    lock.tryLock(1)
    const { run } = openRun(install)
    const waits = lock.waits.length
    const folder = { createFolder: jest.fn(() => folder) }
    folder.getFoldersByName = () => ({ hasNext: () => false })
    const change = archive(install)
    const apply = change.apply
    change.apply = () => {
      // Both helpers of the classifier lock again inside the run.
      const { LockService } = install.services
      classifierTool.withDriveAttachmentLock_({ LockService }, apply)
      // This one reaches getOrCreateChildFolder_ for both levels.
      const drive = { getRootFolder: () => folder }
      const options = { lockService: LockService }
      classifierTool.ensureDriveTaxonomyFolder('Mail', 'Bills', drive, options)
    }
    expect(sheet.safetyApplyChanges(run, [change])[0].status).toBe('done')
    sheet.safetyCloseRun(run)
    expect(folder.createFolder).toHaveBeenCalledTimes(2)
    expect(lock.waits).toHaveLength(waits)
    expect(lock.releases).toBe(0)
    expect(lock.held).toBe(true)
  })
})

describe('behaviour that is easy to break unnoticed', () => {
  const retitle = (install) => {
    spreadsheetOf(install)
      .getSheetByName('Journal')
      .getRange(1, 1, 1, COLUMNS.length)
      .setValues([COLUMNS.map((t) => (t === 'Title' ? 'Renamed' : t))])
  }

  test.each([undefined, null, 'false'])(
    'a dry run unless dryRun is exactly false (%s)',
    (dryRun) => {
      const install = classifier()
      const { settings } = safety.safetyStartRun(install)
      const { run } = sheet.safetyOpenRun(install, {
        functionName: 'runIt',
        settings: { ...settings, dryRun },
      })
      const change = { ...archive(install), apply: jest.fn() }
      expect(sheet.safetyApplyChanges(run, [change])[0].status).toBe('skipped')
      expect(change.apply).not.toHaveBeenCalled()
    }
  )

  test('does not start an item when the pause flag stops being readable', () => {
    const install = classifier()
    const { run } = openRun(install)
    const change = { ...archive(install), apply: jest.fn() }
    const script = install.services.PropertiesService.getScriptProperties()
    const original = script.getProperty.bind(script)
    let reads = 0
    jest.spyOn(script, 'getProperty').mockImplementation((key) => {
      if (key === 'SAFETY_PAUSED' && ++reads > 1) {
        throw new Error('Properties are down')
      }
      return original(key)
    })
    expect(sheet.safetyApplyChanges(run, [change])[0].status).toBe('skipped')
    expect(change.apply).not.toHaveBeenCalled()
    expect(rowsOf(install, 'Journal')[0].Status).toBe('undone')
  })

  test('undo stops after 5 minutes, before the 6-minute limit', () => {
    const install = classifier()
    const { runId } = liveRun(install, archive(install), archive(install, 't2'))
    const { get } = install.services.Gmail.Users.Threads
    const original = get.getMockImplementation()
    get.mockImplementationOnce((...args) => {
      now += 5.5 * 60 * 1000
      return original(...args)
    })
    expect(undo(install, runId).reason).toBe('out-of-time')
  })

  test('a later change that was already undone does not block', () => {
    const install = classifier()
    const first = liveRun(install, archive(install))
    const second = liveRun(install, addBills(install))
    expect(undo(install, second.runId).undone).toBe(1)
    // The owner then adds the same label by hand.
    install.services.Gmail.__modifyThread('t1', ['L1'], [])
    expect(undo(install, first.runId)).toMatchObject({ undone: 1, left: 0 })
  })

  test('asks Google for everything undo needs', () => {
    const mail = classifier()
    liveRun(mail, archive(mail))
    expect(mail.services.Gmail.Users.Threads.get).toHaveBeenCalledWith(
      'me',
      't1',
      expect.objectContaining({ format: 'metadata' })
    )
    const drive = ingester()
    const { runId } = liveRun(drive, fileChange(drive, { name: 'new.pdf' }))
    undo(drive, runId)
    const { get, update } = drive.services.Drive.Files
    for (const [, options] of get.mock.calls) {
      expect(options.supportsAllDrives).toBe(true)
      expect(options.fields.split(',')).toEqual(
        expect.arrayContaining([
          'name',
          'parents',
          'trashed',
          'description',
          'properties',
        ])
      )
    }
    expect(update.mock.calls[0][3]).toMatchObject({ supportsAllDrives: true })
  })

  test('recognises a missing item by its error code', () => {
    const install = classifier()
    const { runId } = liveRun(install, archive(install))
    install.services.Gmail.Users.Threads.get.mockImplementation(() => {
      throw Object.assign(new Error('Gone'), { details: { code: 404 } })
    })
    expect(undo(install, runId)).toMatchObject({ notUndone: 1, left: 0 })
  })

  test('undo changes nothing when the Journal titles were edited', () => {
    const install = classifier()
    const { runId } = liveRun(install, archive(install))
    retitle(install)
    expect(undo(install, runId).ok).toBe(false)
    expect(labelIds(install, 't1')[0]).not.toContain('INBOX')
  })

  test('saves no status when the Journal titles were edited', () => {
    const install = classifier()
    const { run } = openRun(install)
    const change = archive(install)
    const { apply } = change
    change.apply = () => {
      apply()
      retitle(install)
    }
    sheet.safetyApplyChanges(run, [change])
    expect(rowsOf(install, 'Journal')[0].Status).toBe('pending')
    expect(install.logText()).toContain('could not be saved')
  })

  test('prunes nothing when the Journal titles were edited', () => {
    const install = classifier()
    liveRun(install, archive(install))
    retitle(install)
    now += 40 * DAY_MS
    openRun(install)
    expect(rowsOf(install, 'Journal')).toHaveLength(1)
  })

  test('keeps an entry for the whole 30 days', () => {
    const install = classifier()
    const { runId } = liveRun(install, archive(install))
    now += 29.5 * DAY_MS
    openRun(install)
    expect(rowsOf(install, 'Journal')).toHaveLength(1)
    expect(undo(install, runId).undone).toBe(1)
  })

  test('escapes a title that starts with +', () => {
    const mail = mailbox()
    mail.threads.t1[0].subject = '+1+1'
    const install = classifier({ mail })
    liveRun(install, archive(install))
    expect(rowsOf(install, 'Journal')[0].Title).toBe("'+1+1")
  })

  test('removeLabels takes only labels of the owner', () => {
    const install = classifier()
    liveRun(
      install,
      threadChange(install, 't1', { removeLabels: ['INBOX', 'No such label'] })
    )
    const prior = JSON.parse(rowsOf(install, 'Journal')[0]['Prior state'])
    expect(prior.remove).toEqual([])
  })
})

describe('in Apps Script', () => {
  const SRC = path.resolve(__dirname, '../..')

  test('passes on the services the other files must not name', () => {
    const app = {
      create: jest.fn(() => 'created'),
      openById: jest.fn(() => 'opened'),
      flush: jest.fn(),
    }
    const original = global.SpreadsheetApp
    global.SpreadsheetApp = app
    try {
      const services = sheet.safetySheetServices()
      expect(services.SpreadsheetApp.create('name')).toBe('created')
      expect(services.SpreadsheetApp.openById('id')).toBe('opened')
      services.SpreadsheetApp.flush()
      expect(app.flush).toHaveBeenCalledTimes(1)
      expect(services.Gmail).toBeNull()
      expect(services.Utilities).toBe(global.Utilities)
      global.Gmail = { Users: {} }
      expect(sheet.safetySheetServices().Gmail).toBe(global.Gmail)
    } finally {
      global.SpreadsheetApp = original
      delete global.Gmail
    }
  })

  // Google works out scopes from the code. The retention tool must not ask for
  // Drive, so Drive has to be passed in by the tools that use it.
  test('names no service that would add a scope the tool does not need', () => {
    const code = fs
      .readFileSync(path.join(SRC, 'safety/sheet.js'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')
    expect(code).not.toMatch(/\b(DriveApp|GmailApp|DocumentApp|UrlFetchApp)\b/)
    expect(code).not.toMatch(/(?<!\.)\bDrive\.Files/)
  })

  // The classifier uses it since #802.
  test.each(['gmail-retention-policy', 'drive-ai-ingester'])(
    '%s does not call the new code yet',
    (dir) => {
      // Reading the version, to notice a mixed set of files, is not a call.
      const names = Object.keys(sheet).filter(
        (n) => /^safety/.test(n) && n !== 'safetySheetContractVersion'
      )
      expect(names).toContain('safetyUndoRun')
      const code = fs
        .readdirSync(path.join(SRC, dir))
        .filter((file) => file.endsWith('.gs'))
        .map((file) => fs.readFileSync(path.join(SRC, dir, file), 'utf8'))
        .join('\n')
      expect(names.filter((name) => code.includes(name))).toEqual([])
    }
  )
})
