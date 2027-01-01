const { createInstall } = require('../../../safety/tests/helpers/install')

const iterate = (items) => {
  let i = 0
  return { hasNext: () => i < items.length, next: () => items[i++] }
}

/** In-memory Drive. `created` lists every folder and file it was asked to make. */
function createDrive() {
  const created = []
  const makeFile = (blob) => ({
    getName: () => blob.getName(),
    getId: () => 'file-' + blob.getName(),
    getUrl: () => 'https://drive.example.com/' + blob.getName(),
    getSize: () => blob.getBytes().length,
    getBlob: () => blob,
    getDescription: () => '',
    setDescription: () => {},
  })
  const makeFolder = (name) => {
    const folders = []
    const files = []
    const named = (items, wanted) =>
      iterate(items.filter((item) => item.getName() === wanted))
    return {
      getName: () => name,
      getId: () => 'folder-' + name,
      getFolders: () => iterate(folders),
      getFiles: () => iterate(files),
      getFoldersByName: (wanted) => named(folders, wanted),
      getFilesByName: (wanted) => named(files, wanted),
      createFolder: (child) => {
        created.push('folder ' + child)
        folders.push(makeFolder(child))
        return folders[folders.length - 1]
      },
      createFile: (blob) => {
        created.push('file ' + blob.getName())
        files.push(makeFile(blob))
        return files[files.length - 1]
      },
    }
  }
  const root = makeFolder('root')
  return { created, getRootFolder: () => root }
}

function createAttachment(name) {
  const bytes = Buffer.from('Made-up statement for a test')
  return {
    getName: () => name,
    setName: (next) => {
      name = next
    },
    getContentType: () => 'application/pdf',
    getBytes: () => bytes,
    getSize: () => bytes.length,
    copyBlob: () => createAttachment(name),
  }
}

/** Gmail thread that keeps its labels and lists what was done to it. */
function createThread({
  id = 'thread-1',
  from = 'sender@example.com',
  subject = 'Statement',
  date = new Date('2020-01-01T00:00:00Z'),
  labels = [],
  attachments = [],
} = {}) {
  const names = new Set(labels)
  const actions = []
  const message = {
    getId: () => id + '-message',
    getFrom: () => from,
    getSubject: () => subject,
    getPlainBody: () => 'Made-up text',
    getDate: () => date,
    getAttachments: () => attachments,
    isStarred: () => false,
  }
  return {
    actions,
    labelNames: () => [...names],
    getId: () => id,
    getFirstMessageSubject: () => subject,
    getLastMessageDate: () => date,
    getMessages: () => [message],
    getLabels: () => [...names].map((name) => ({ getName: () => name })),
    addLabel: (label) => names.add(label.getName()),
    removeLabel: (label) => names.delete(label.getName()),
    moveToTrash: () => actions.push('trash'),
    moveToArchive: () => actions.push('archive'),
    markRead: () => actions.push('read'),
  }
}

/**
 * A Google account with the classifier installed. `search(query, offset, max)`
 * returns the threads for a search; `gmailLabels` are the labels that exist.
 */
function createAccount({
  search = () => [],
  gmailLabels = [],
  classification = null,
  ...project
} = {}) {
  const install = createInstall('classifier', project)
  const labels = new Set(gmailLabels)
  const label = (name) => ({ getName: () => name })
  const gmail = {
    search: jest.fn(search),
    sendEmail: jest.fn(),
    getUserLabels: () => [...labels].map(label),
    getUserLabelByName: (name) => (labels.has(name) ? label(name) : null),
    createLabel: jest.fn((name) => {
      labels.add(name)
      return label(name)
    }),
  }
  const drive = createDrive()
  const services = {
    ...install.services,
    GmailApp: gmail,
    DriveApp: drive,
    classifyFn: jest.fn(() => classification && { ...classification }),
    Utilities: { ...global.Utilities, sleep: () => {} },
  }
  return {
    ...install,
    services,
    gmail,
    drive,
    queries: () => gmail.search.mock.calls.map(([query]) => query),
  }
}

module.exports = { createAccount, createThread, createAttachment }
