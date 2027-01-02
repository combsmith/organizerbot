const { createInstall } = require('../../../safety/tests/helpers/install')
const {
  createSpreadsheetApp,
  createDriveService,
} = require('../../../../test-utils/mocks')

const iterate = (items) => {
  let i = 0
  return { hasNext: () => i < items.length, next: () => items[i++] }
}
const named = (name) => ({ getName: () => name })

/**
 * In-memory Drive. DriveApp and the Drive advanced service show the same files.
 * `created` lists every folder and file it was asked to make.
 */
function createDrive() {
  const created = []
  const store = { root: { name: 'root', parents: [] } }
  const service = createDriveService(store)
  const blobs = new Map()
  const childrenOf = (id, isFolder) =>
    Object.keys(store).filter(
      (key) =>
        store[key].parents.includes(id) &&
        Boolean(store[key].folder) === isFolder
    )
  const add = (name, parentId, folder) => {
    const id = (folder ? 'folder-' : 'file-') + Object.keys(store).length
    store[id] = {
      name,
      parents: [parentId],
      trashed: false,
      description: '',
      properties: {},
      folder,
    }
    created.push((folder ? 'folder ' : 'file ') + name)
    return id
  }
  const open = (id) => ({
    getId: () => id,
    getName: () => store[id].name,
    setName: (name) => {
      store[id].name = name
    },
    moveTo: (folder) => {
      store[id].parents = [folder.getId()]
    },
    getDescription: () => store[id].description,
    setDescription: (text) => {
      store[id].description = text
    },
  })
  const openFile = (id) => ({
    ...open(id),
    getUrl: () => 'https://drive.example.com/' + id,
    getSize: () => blobs.get(id).getBytes().length,
    getBlob: () => blobs.get(id),
    makeCopy: (name, folder) => {
      const copy = add(name, folder.getId(), false)
      store[copy].description = store[id].description
      blobs.set(copy, blobs.get(id))
      return openFile(copy)
    },
  })
  const openFolder = (id) => {
    const list = (isFolder, opener, wanted) =>
      iterate(
        childrenOf(id, isFolder)
          .filter((key) => !wanted || store[key].name === wanted)
          .map(opener)
      )
    return {
      ...open(id),
      getFolders: () => list(true, openFolder),
      getFiles: () => list(false, openFile),
      getFoldersByName: (wanted) => list(true, openFolder, wanted),
      getFilesByName: (wanted) => list(false, openFile, wanted),
      createFolder: (name) => openFolder(add(name, id, true)),
      createFile: (blob) => {
        const file = add(blob.getName(), id, false)
        blobs.set(file, blob)
        return openFile(file)
      },
    }
  }
  return {
    created,
    service,
    store,
    getRootFolder: () => openFolder('root'),
    getFileById: (id) => {
      if (!store[id]) throw new Error('File not found')
      return openFile(id)
    },
    /** The files as { 'folder/name': { description, properties } }. */
    tree: () => {
      const pathOf = (id) =>
        id === 'root' ? '' : pathOf(store[id].parents[0]) + '/' + store[id].name
      return Object.fromEntries(
        Object.keys(store)
          .filter((id) => id !== 'root')
          .map((id) => [
            pathOf(id),
            {
              description: store[id].description,
              properties: { ...store[id].properties },
            },
          ])
      )
    },
  }
}

function createAttachment(name, text = 'Made-up statement for a test') {
  const bytes = Buffer.from(text)
  return {
    getName: () => name,
    setName: (next) => {
      name = next
    },
    getContentType: () =>
      name.endsWith('.zip') ? 'application/zip' : 'application/pdf',
    getBytes: () => bytes,
    getSize: () => bytes.length,
    copyBlob: () => createAttachment(name, text),
  }
}

const LABEL_ID = 'L:'
// Every thread of the test that runs now, for the Gmail advanced service.
const allThreads = new Map()

/**
 * Gmail thread that keeps the labels of each message and lists what was done to
 * it. `from` may be a list, for one message each.
 */
function createThread({
  id = 'thread-1',
  from = 'sender@example.com',
  subject = 'Statement',
  date = new Date('2020-01-01T00:00:00Z'),
  labels = [],
  system = ['INBOX', 'UNREAD'],
  attachments = [],
} = {}) {
  const actions = []
  const messages = []
  const addMessage = (sender, labelIds) => {
    const number = messages.length + 1
    messages.push({
      id: id + '-m' + number,
      from: sender,
      subject,
      labelIds: [...labelIds],
    })
  }
  const modify = (add, remove) =>
    messages.forEach((message) => {
      message.labelIds = [
        ...message.labelIds.filter((l) => !remove.includes(l)),
        ...add.filter((l) => !message.labelIds.includes(l)),
      ]
    })
  const has = (label) => messages.some((m) => m.labelIds.includes(label))
  const act = (action, add, remove) => () => {
    actions.push(action)
    modify(add, remove)
  }
  const labelNames = () => [
    ...new Set(
      messages
        .flatMap((m) => m.labelIds)
        .filter((l) => l.startsWith(LABEL_ID))
        .map((l) => l.slice(LABEL_ID.length))
    ),
  ]
  for (const sender of [from].flat()) {
    addMessage(sender, [...system, ...labels.map((name) => LABEL_ID + name)])
  }
  const thread = {
    actions,
    messages,
    modify,
    labelNames,
    has,
    reply: (sender) => addMessage(sender, ['INBOX', 'UNREAD']),
    getId: () => id,
    getFirstMessageSubject: () => subject,
    getLastMessageDate: () => date,
    getMessages: () =>
      messages.map((message, i) => ({
        getId: () => message.id,
        getFrom: () => message.from,
        getSubject: () => subject,
        getPlainBody: () => 'Made-up text',
        getDate: () => date,
        getAttachments: () => (i === 0 ? attachments : []),
        isStarred: () => message.labelIds.includes('STARRED'),
        isUnread: () => message.labelIds.includes('UNREAD'),
      })),
    getLabels: () => labelNames().map(named),
    isInInbox: () => has('INBOX'),
    isInTrash: () => has('TRASH'),
    isUnread: () => has('UNREAD'),
    addLabel: (label) => modify([LABEL_ID + label.getName()], []),
    removeLabel: (label) => modify([], [LABEL_ID + label.getName()]),
    moveToTrash: act('trash', ['TRASH'], ['INBOX']),
    moveToArchive: act('archive', [], ['INBOX']),
    moveToInbox: act('inbox', ['INBOX'], ['TRASH']),
    markRead: act('read', [], ['UNREAD']),
  }
  allThreads.set(id, thread)
  return thread
}

/** The Gmail advanced service for these labels and every created thread. */
function createGmailService(labels) {
  const find = (id) => {
    const thread = allThreads.get(id)
    if (!thread) throw new Error('Requested entity was not found.')
    return thread
  }
  const modifyMessage = (id, add, remove) => {
    const message = [...allThreads.values()]
      .flatMap((thread) => thread.messages)
      .find((m) => m.id === id)
    message.labelIds = [
      ...message.labelIds.filter((l) => !remove.includes(l)),
      ...add.filter((l) => !message.labelIds.includes(l)),
    ]
  }
  const filters = []
  return {
    filters,
    Users: {
      Labels: {
        list: () => ({
          labels: [...labels].map((name) => ({
            id: LABEL_ID + name,
            name,
            type: 'user',
          })),
        }),
      },
      Threads: {
        get: jest.fn((_user, id) => ({
          messages: find(id).messages.map((message) => ({
            id: message.id,
            labelIds: [...message.labelIds],
            payload: {
              headers: [
                { name: 'From', value: message.from },
                { name: 'Subject', value: message.subject },
              ],
            },
          })),
        })),
        modify: jest.fn(({ addLabelIds, removeLabelIds }, _user, id) =>
          find(id).modify(addLabelIds, removeLabelIds)
        ),
      },
      Messages: {
        untrash: (_user, id) => modifyMessage(id, [], ['TRASH']),
        batchModify: ({ ids, addLabelIds, removeLabelIds }) =>
          ids.forEach((id) => modifyMessage(id, addLabelIds, removeLabelIds)),
      },
      Settings: {
        Filters: {
          list: () => ({ filter: filters }),
          create: (filter) => filters.push(filter),
        },
      },
    },
  }
}

/**
 * A Google account with the classifier installed. `search(query, offset, max)`
 * returns the threads for a search; `gmailLabels` are the labels that exist.
 * With `gemini`, a classification or a function of the prompt, the script sends
 * its requests to a fake Gemini instead of calling `classifyFn`.
 */
function createAccount({
  search = () => [],
  gmailLabels = [],
  classification = null,
  gemini,
  ...project
} = {}) {
  const install = createInstall('classifier', project)
  const labels = new Set(gmailLabels)
  for (const thread of allThreads.values()) {
    thread.labelNames().forEach((name) => labels.add(name))
  }
  const label = (name) => ({ ...named(name), getId: () => LABEL_ID + name })
  const gmail = {
    search: jest.fn(search),
    sendEmail: jest.fn(),
    getThreadById: jest.fn((id) => allThreads.get(id) || null),
    getUserLabels: () => [...labels].map(label),
    getUserLabelByName: (name) => (labels.has(name) ? label(name) : null),
    createLabel: jest.fn((name) => {
      labels.add(name)
      return label(name)
    }),
  }
  const drive = createDrive()
  const gmailService = createGmailService(labels)
  const spreadsheets = createSpreadsheetApp()
  let uuid = 0
  const services = {
    ...install.services,
    GmailApp: gmail,
    Gmail: gmailService,
    DriveApp: drive,
    Drive: drive.service,
    classifyFn: jest.fn(() => classification && { ...classification }),
    Utilities: {
      ...global.Utilities,
      sleep: () => {},
      getUuid: () => String(++uuid).padStart(8, '0'),
    },
  }
  // What safetySheetServices() returns in Apps Script.
  services.sheetServices = {
    SpreadsheetApp: spreadsheets,
    Gmail: gmailService,
    Utilities: services.Utilities,
  }
  const requests = { gemini: [], github: [] }
  if (gemini !== undefined) {
    delete services.classifyFn
    services.UrlFetchApp = {
      fetch: jest.fn((url, options) => {
        const isGemini = url.includes('generativelanguage')
        requests[isGemini ? 'gemini' : 'github'].push(url)
        const answer =
          isGemini && typeof gemini === 'function'
            ? gemini(options.payload)
            : gemini
        return {
          getResponseCode: () => (answer ? 200 : 500),
          getAllHeaders: () => ({}),
          getContentText: () =>
            JSON.stringify({
              candidates: [
                { content: { parts: [{ text: JSON.stringify(answer) }] } },
              ],
            }),
        }
      }),
    }
  }
  return {
    ...install,
    services,
    gmail,
    drive,
    requests,
    spreadsheets,
    queries: () => gmail.search.mock.calls.map(([query]) => query),
    /** The rows of a tab of the review Sheet, by column title. */
    rows: (tabName) => {
      const tab = spreadsheets.__files[0]?.getSheetByName(tabName)
      if (!tab) return []
      const [titles, ...rows] = tab.getDataRange().getValues()
      return rows.map((row) =>
        Object.fromEntries(titles.map((title, i) => [title, row[i] ?? '']))
      )
    },
    /** Everything in the account a run could change, as text. */
    snapshot: () =>
      JSON.stringify({
        threads: [...allThreads.values()].map(({ messages }) => messages),
        labels: [...labels],
        files: drive.store,
        filters: gmailService.filters,
        mails: gmail.sendEmail.mock.calls,
        notes: requests.github,
      }),
  }
}

module.exports = {
  createAccount,
  createThread,
  createAttachment,
  forgetThreads: () => allThreads.clear(),
}
