// Random runs of every function that changes mail or files: a pause, or the end
// of the time, at any service call, and the preview against the live run that
// follows it. The seeds are fixed. SAFETY_RANDOM_EVERY=1 tries every service call.
const { getAiClassifierConfig } = require('../config.gs')
const sheetCode = require('../../safety/sheet')
const {
  createAccount,
  createThread,
  createAttachment,
  forgetThreads,
} = require('./helpers/account')
const { watchServices } = require('./helpers/watch')

const COPIES = [
  ['code.gs', require('../code.gs')],
  ['src/index.js', require('../src/index.js')],
]
const EVERY = Number(process.env.SAFETY_RANDOM_EVERY) || 0
const HOLD_LABEL = 'OrganizerBot/Review (classifier)'
const PURGE = 'purgeExpiredEmailsByRetentionPolicy'
const NOW = new Date('2026-06-15T12:00:00Z')

const answer = (domain, subLabel, category, action, confidence = 0.99) => ({
  canonicalDomain: domain,
  canonical_label: domain,
  subLabel,
  category,
  action,
  confidence,
  title: 'Statement',
  summary: 'A statement',
  reasoning: 'Made up',
})
const HOUSE = answer('01_Household', 'Household/Property', 'Primary', 'keep')
const BANK = ['02_Finance_Legal', 'Finance/Banking']
const ANSWERS = [
  answer(...BANK, 'Updates', 'archive'),
  answer(...BANK, 'Promotions', 'trash'),
  answer(...BANK, 'Primary', 'keep'),
  answer(...BANK, 'Promotions', 'trash', 0.5),
]

/** mulberry32: the same numbers for the same seed, on every machine. */
function createRandom(seed) {
  let state = seed
  const next = () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return { next, pick: (list) => list[Math.floor(next() * list.length)] }
}

/** Gmail search for the conditions of this tool. They match per message. */
const mailbox =
  (threads) =>
  (query, offset = 0, max = 500) => {
    const anyLacks = (thread, label) =>
      thread.messages.some((m) => !m.labelIds.includes('L:' + label))
    const matches = (thread) => {
      if (thread.has('TRASH')) return false
      const lacks = (term, label) =>
        !query.includes('-label:' + term) || anyLacks(thread, label)
      if (!lacks('OrganizerBot', HOLD_LABEL)) return false
      if (!lacks('AI/Manual-Review', 'AI/Manual-Review')) return false
      if (/(^|[( ])label:OrganizerBot/.test(query)) {
        return thread.labelNames().includes(HOLD_LABEL)
      }
      if (query.includes('is:unread')) {
        return thread.messages.some((m) =>
          ['INBOX', 'UNREAD'].every((l) => m.labelIds.includes(l))
        )
      }
      if (!query.includes('-label:Processed')) return true
      return (
        thread.labelNames().includes('AI/Needs-Retry') ||
        thread.messages.some(
          (m) =>
            m.labelIds.includes('INBOX') && !m.labelIds.includes('L:Processed')
        )
      )
    }
    return threads.filter(matches).slice(offset, offset + max)
  }

const mailOf = (threads) =>
  threads.map(({ messages }) => messages.map((m) => [...m.labelIds].sort()))

const originals = {
  PropertiesService: global.PropertiesService,
  getAiClassifierConfig: global.getAiClassifierConfig,
}

beforeEach(() => {
  jest.useFakeTimers({ now: NOW })
  global.getAiClassifierConfig = getAiClassifierConfig
  Object.assign(global, sheetCode)
  for (const method of ['log', 'warn', 'error']) {
    jest.spyOn(console, method).mockImplementation(() => {})
  }
})

afterEach(() => {
  jest.useRealTimers()
  jest.restoreAllMocks()
  Object.assign(global, originals)
  Object.keys(sheetCode).forEach((name) => delete global[name])
})

/** A GitHub repository that keeps its one file, and counts what is written. */
function createGitHub() {
  const notes = { writes: 0, content: null }
  const reply = (code, body) => ({
    getResponseCode: () => code,
    getContentText: () => JSON.stringify(body),
    getAllHeaders: () => ({}),
  })
  return {
    notes,
    fetch: (options) => {
      if (options.method === 'put') {
        notes.content = JSON.parse(options.payload).content
        notes.writes++
        return reply(200, {})
      }
      if (notes.content === null) return reply(404, {})
      return reply(200, { sha: 'a', content: notes.content, size: 10 })
    },
  }
}

const utilities = {
  sleep: () => {},
  formatDate: (date) => date.toISOString().slice(0, 10),
  base64Encode: (bytes) => Buffer.from(bytes).toString('base64'),
  base64Decode: (text) => Buffer.from(text, 'base64'),
  newBlob: (data) => ({
    getBytes: () => Buffer.from(data),
    getDataAsString: () => Buffer.from(data).toString('utf8'),
  }),
  unzip: () =>
    [1, 2].map((n) => createAttachment('page ' + n + '.pdf', 'p' + n)),
}

function openAccount(threads, properties, { isLegacy, answers }) {
  const account = createAccount({
    search: mailbox(threads),
    properties: {
      GEMINI_API_KEY: 'test-key',
      GITHUB_PAT: 'token',
      GITHUB_REPO_OWNER: 'example',
      GITHUB_REPO_NAME: 'notes',
      RETENTION_PURGE_ENABLED: 'true',
      AUDIT_DIGEST_EMAIL: 'owner@example.com',
      ...properties,
    },
    triggers: isLegacy
      ? ['processEmailsWithAiClassifier', PURGE, 'auditEmailClassifications']
      : [],
  })
  const github = createGitHub()
  const { services } = account
  services.classifyFn = (_sender, subject) => {
    const given = answers[subject]
    return given ? { ...given } : null
  }
  Object.assign(services.Utilities, utilities)
  services.UrlFetchApp = { fetch: (_url, options) => github.fetch(options) }
  global.PropertiesService = services.PropertiesService
  return { ...account, github: github.notes }
}

const config = () => getAiClassifierConfig()
// Every exported function that changes the account.
const ENTRY_POINTS = {
  processEmailsWithAiClassifier: (mod, s) =>
    mod.processEmailsWithAiClassifier(undefined, s),
  [PURGE]: (mod, s) => mod[PURGE](undefined, s),
  processThreadBatch: (mod, s, threads) =>
    mod.processThreadBatch(threads, config(), s),
  reclassifyThreadsByQuery: (mod, s) =>
    mod.reclassifyThreadsByQuery('in:anywhere', { dryRun: false }, null, s),
  runRealignmentAudit: (mod, s) =>
    mod.runRealignmentAudit('in:anywhere', { dryRun: false }, null, s),
  sweepAllUnreadInboxEmails: (mod, s) =>
    mod.sweepAllUnreadInboxEmails({}, null, s),
  runMissedEmailsSweep: (mod, s) => mod.runMissedEmailsSweep(null, s),
  revertAndQueueMissedCareerEmails: (mod, s) =>
    mod.revertAndQueueMissedCareerEmails(s.GmailApp, null, s),
  runLiveAttachmentBackfill: (mod, s) =>
    mod.runLiveAttachmentBackfill({}, null, s),
  persistCanonicalAttachmentsToDrive: (mod, s, threads) =>
    mod.persistCanonicalAttachmentsToDrive(threads[1], ANSWERS[0], config(), s),
  cleanConflictingLabels: (mod, s, threads) =>
    mod.cleanConflictingLabels(threads[0], ...BANK, config(), null, s),
  unzipExistingDriveArchive: (mod, s) =>
    mod.unzipExistingDriveArchive('papers.zip', s.DriveApp.getRootFolder(), s),
  auditEmailClassifications: (mod, s) =>
    mod.auditEmailClassifications(undefined, s),
}

/** Mail of each kind, with files that an earlier run saved under other labels. */
function openScene(mod, name, { isLegacy }) {
  forgetThreads()
  const isPurge = name === PURGE
  const labels = isPurge ? [] : ['Household/Property']
  const answers = {}
  const threads = ANSWERS.slice(0, 3).map((given, n) => {
    const subject = 'Statement ' + n
    answers[subject] = given
    return createThread({
      id: 't' + n,
      subject,
      from: n === 1 ? ['a@example.com', 'b@example.com'] : 'a@example.com',
      labels: n === 2 ? [] : labels,
      attachments: [
        createAttachment(n === 1 ? 'scans.zip' : 'statement.pdf', 'text ' + n),
      ],
    })
  })
  const account = openAccount(
    threads,
    isLegacy ? {} : { DRY_RUN: 'false', TRASH_ENABLED: 'true' },
    { isLegacy, answers }
  )
  if (!isPurge) {
    mod.persistCanonicalAttachmentsToDrive(
      threads[0],
      HOUSE,
      config(),
      account.services
    )
  }
  account.drive.getRootFolder().createFile(createAttachment('papers.zip'))
  return { account, threads }
}

const filesOf = ({ drive }, ids) =>
  Object.fromEntries(
    ids.map((id) => {
      const { name, parents, description, properties } = drive.store[id]
      return [id, { name, parents, description, properties: { ...properties } }]
    })
  )

/** Every row says what happened to its item, and every change has a row. */
function checkJournal(account, threads, before) {
  const rows = account.rows('Journal')
  expect(rows.map((row) => row.Status)).not.toContain('pending')
  threads.forEach((thread, i) => {
    const own = rows.filter((row) => row['Item ID'] === thread.getId())
    const last = own.filter((row) => row.Status === 'done').pop()
    if (!last) expect(mailOf([thread])[0]).toEqual(before.mail[i])
    else {
      const after = JSON.parse(last.After)
      expect([...after.labels].sort()).toEqual(thread.labelNames().sort())
      expect([after.inInbox, after.inTrash, after.unread]).toEqual(
        ['INBOX', 'TRASH', 'UNREAD'].map(thread.has)
      )
    }
    own
      .filter((row) => row.Status === 'undone')
      .forEach((row) => expect(row.Note).toMatch(/^Not started/))
  })
  const now = filesOf(account, Object.keys(before.files))
  for (const id of Object.keys(now)) {
    const isRecorded = rows.some(
      (row) => row['Item ID'] === id && row.Status === 'done'
    )
    if (!isRecorded) expect(now[id]).toEqual(before.files[id])
  }
}

/** Runs the entry point and lets `interrupt` happen at service call `at`. */
function runInterrupted(mod, name, scene, at, interrupt, isSafe = false) {
  const { account, threads } = scene
  const watch = watchServices(
    { ...account.services, threads },
    at,
    () => interrupt(account),
    isSafe
  )
  ENTRY_POINTS[name](mod, watch.services, watch.services.threads)
  return watch
}

const pause = (mod) => (account) =>
  expect(mod.pauseAll(account.services).ok).toBe(true)
const uninstall = (mod) => (account) =>
  expect(mod.uninstall(account.services).ok).toBe(true)
const runOutOfTime = () => () => jest.setSystemTime(Date.now() + 330 * 1000)

describe.each(COPIES)('%s', (_copy, mod) => {
  describe.each(Object.keys(ENTRY_POINTS))('%s', (name) => {
    test.each([
      ['a pause', 'a new', false, pause],
      ['a pause', 'an existing', true, pause],
      ['an uninstall', 'a new', false, uninstall],
      ['an uninstall', 'an existing', true, uninstall],
      ['the end of its time', 'a new', false, runOutOfTime],
    ])('after %s nothing is started on %s install', (...args) => {
      const [, , isLegacy, createInterrupt] = args
      const isPause = createInterrupt !== runOutOfTime
      const control = openScene(mod, name, { isLegacy })
      const whole = runInterrupted(mod, name, control, 0)
      const total = whole.count()
      // The time of a run counts from just before it opens the Sheet.
      const start = isPause ? 1 : whole.firstSheetCall()
      ENTRY_POINTS[name](mod, control.account.services, control.threads)
      const expected = mailOf(control.threads)
      const notes = control.account.github.writes

      const step = EVERY || Math.max(1, Math.floor(total / 12))
      const first = start + (EVERY ? 0 : name.length % step)
      for (let at = first; at <= total; at += step) {
        jest.setSystemTime(NOW)
        const scene = openScene(mod, name, { isLegacy })
        const { account, threads } = scene
        const before = {
          mail: mailOf(threads),
          files: filesOf(account, Object.keys(account.drive.store)),
        }
        const watch = runInterrupted(
          mod,
          name,
          scene,
          at,
          createInterrupt(mod),
          !isLegacy
        )
        expect({ at, started: watch.startedAfter() }).toEqual({
          at,
          started: [],
        })
        expect(account.scriptLock.held).toBe(false)
        if (!isLegacy) checkJournal(account, threads, before)

        if (!isLegacy && at % 2 === 0) {
          const ids = account.rows('Journal').map((row) => row['Run ID'])
          new Set(ids.reverse()).forEach((id) =>
            expect(mod.undoRun(id, account.services).ok).toBe(true)
          )
          expect(mailOf(threads)).toEqual(before.mail)
          const undone = filesOf(account, Object.keys(before.files))
          // The run of the scene saved these files. It has no rows to undo.
          expect(undone).toEqual(before.files)
        } else {
          if (isPause) expect(mod.resumeAll(account.services).ok).toBe(true)
          // The counters of an interrupted run are those of this day.
          for (let i = 0; i < 2; i++) {
            ENTRY_POINTS[name](mod, account.services, threads)
          }
          expect({ at, mail: mailOf(threads) }).toEqual({ at, mail: expected })
          expect(account.github.writes).toBe(notes)
        }
      }
    })
  })
})

const PREVIEWED = Object.keys(ENTRY_POINTS).slice(0, 8)

/** Random mail: filed, held, queued, protected, unread or not, on several pages. */
function createMail(random, name) {
  forgetThreads()
  const isPurge = name === PURGE
  const count = isPurge ? 45 + Math.floor(random.next() * 20) : 14
  const answers = {}
  const threads = Array.from({ length: count }, (_, n) => {
    const subject = 'Offer Letter ' + n
    answers[subject] = random.pick([...ANSWERS, ANSWERS[1], HOUSE, null])
    return createThread({
      id: 't' + n,
      subject,
      from: random.pick([
        'a@example.com',
        'b@example.net',
        ['a@example.com', 'c@school.example.org'],
      ]),
      labels: random.pick([
        [],
        [],
        ['Household/Property'],
        ['Mine'],
        ['AI/Needs-Retry'],
        [HOLD_LABEL],
        [HOLD_LABEL, 'Processed'],
      ]),
      system: random.pick([['INBOX', 'UNREAD'], ['INBOX'], ['INBOX']]),
      date: isPurge ? undefined : new Date(NOW.getTime() - n * 60 * 1000),
      attachments: n === 0 ? [createAttachment('statement.pdf')] : [],
    })
  })
  return { answers, threads }
}

const randomSettings = (random) => ({
  TRASH_ENABLED: random.pick(['true', 'true', 'false']),
  PROTECTED_SENDERS: random.pick(['', 'example.net', 'school.example.org']),
  PROTECTED_LABELS: random.pick(['', '', 'Mine', 'Household']),
})

const stateOf = (cell) => {
  const state = JSON.parse(cell)
  return { ...state, labels: [...state.labels].sort() }
}

describe.each(COPIES)('%s', (_copy, mod) => {
  test.each(PREVIEWED)('the plan of %s is what the live run does', (name) => {
    const rounds = Number(process.env.SAFETY_RANDOM_PREVIEWS) || 12
    for (let seed = 1; seed <= rounds; seed++) {
      jest.setSystemTime(NOW)
      const random = createRandom(seed * 1000 + name.length)
      const { answers, threads } = createMail(random, name)
      const account = openAccount(threads, randomSettings(random), { answers })
      const run = () => ENTRY_POINTS[name](mod, account.services, threads)
      const changeSettings = () =>
        Object.entries(randomSettings(random)).forEach((entry) =>
          account.script.setProperty(...entry)
        )
      // Another function may have failed on the same thread before.
      if (random.next() < 0.5) {
        for (let i = 0; i < 3; i++) {
          mod.processEmailsWithAiClassifier(undefined, account.services)
          account.script.deleteProperty('GEMINI_BACKOFF_UNTIL')
        }
      }
      // The second time, a live run has filed, held and trashed some of it.
      for (const isSecond of [false, true]) {
        const before = mailOf(threads)
        const previewedAt = new Date(Date.now()).toISOString()
        account.script.setProperty('DRY_RUN', 'true')
        for (let i = 0; i < 2; i++) {
          changeSettings()
          for (let j = 0; j < 4; j++) {
            run()
            account.script.deleteProperty('GEMINI_BACKOFF_UNTIL')
          }
        }
        expect(mailOf(threads)).toEqual(before)
        // A row from before the live run stays when no search finds its thread.
        const plan = new Map(
          account
            .rows('Plan')
            .filter((row) => row.Function === name && row.Time >= previewedAt)
            .map((row) => [row['Item ID'], row])
        )

        const journaled = account.rows('Journal').length
        account.script.setProperty('DRY_RUN', 'false')
        for (let i = 0; i < 6; i++) {
          run()
          account.script.deleteProperty('GEMINI_BACKOFF_UNTIL')
          // Another day, or the daily limits would count.
          jest.setSystemTime(Date.now() + 24 * 60 * 60 * 1000)
        }
        // What the first run that changed the thread made of it, in all its steps.
        const first = new Map()
        for (const row of account.rows('Journal').slice(journaled)) {
          const known = first.get(row['Item ID'])
          if (!known || known['Run ID'] === row['Run ID']) {
            first.set(row['Item ID'], row)
          }
        }
        for (const thread of threads) {
          const id = thread.getId()
          const planned = plan.get(id)
          const made = first.get(id)
          const isUnclassified =
            answers[thread.getFirstMessageSubject()] === null &&
            name !== PURGE &&
            planned?.Status !== 'planned'
          if (isUnclassified) continue
          expect({
            seed,
            isSecond,
            id,
            after:
              planned?.Status === 'planned' ? stateOf(planned.After) : null,
          }).toEqual({
            seed,
            isSecond,
            id,
            after: made ? stateOf(made.After) : null,
          })
        }
      }
    }
  })
})
