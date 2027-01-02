// Counts the service calls of a run, lets something happen at one of them, and
// tells which changes to the account were started after it.

// What changes mail, files or notes. The review Sheet, properties, the cache and
// locks are not part of it.
const CHANGES = new Set([
  ...['addLabel', 'removeLabel', 'markRead', 'createLabel', 'sendEmail'],
  ...['moveToTrash', 'moveToArchive', 'moveToInbox'],
  ...['createFolder', 'createFile', 'makeCopy', 'moveTo', 'setDescription'],
  ...['GmailApp.setName', 'DriveApp.setName'],
  ...['Gmail.Users.Threads.modify', 'Gmail.Users.Settings.Filters.create'],
  'Drive.Files.update',
])
// Google answers these without a request.
const LOCAL = new Set(['getId', 'getName', 'getFirstMessageSubject'])

function isChange(path, name, args) {
  const service = path.split('.')[0]
  if (['sheetServices', 'PropertiesService'].includes(service)) return false
  if (service === 'UrlFetchApp') return args[1]?.method === 'put'
  // The name of a copy in memory is no change.
  if (name === 'setName') return !/Blob|Attachments|Utilities/.test(path)
  return CHANGES.has(name) || CHANGES.has(path)
}

/**
 * The services, with `interrupt` called at service call number `at`: before it
 * when it reads the pause flag, so that it is seen, and otherwise after it. 0
 * means never. With `isEachFileGuarded` (a safe install), every file created
 * after it needs a guard of its own.
 */
function watchServices(services, at, interrupt, isEachFileGuarded = false) {
  let count = 0
  let firstSheetCall = 0
  let isInterrupted = false
  // Whether a change was made since the run last asked if it may go on. Then
  // what follows completes that change.
  let isInChange = false
  const startedAfter = []
  const wrapped = new WeakMap()

  const call = (path, target, self, args) => {
    const name = path.split('.').pop()
    if (LOCAL.has(name)) return target.apply(self, args)
    count++
    if (!firstSheetCall && path.startsWith('sheetServices')) {
      firstSheetCall = count
    }
    const isNow = count === at
    const isPauseRead = name === 'getProperty' && args[0] === 'SAFETY_PAUSED'
    if (isPauseRead) {
      isInChange = false
      if (isNow) interrupt()
      if (isNow) isInterrupted = true
      return target.apply(self, args)
    }
    if (isChange(path, name, args)) {
      const isNewFile =
        isEachFileGuarded && (name === 'createFile' || name === 'makeCopy')
      if (isInterrupted && (!isInChange || isNewFile)) startedAfter.push(path)
      isInChange = true
    }
    try {
      return target.apply(self, args)
    } finally {
      if (isNow) {
        interrupt()
        isInterrupted = true
      }
    }
  }

  const wrap = (value, path) => {
    if (Array.isArray(value)) return value.map((item) => wrap(item, path))
    const isFunction = typeof value === 'function'
    const isPlain =
      value !== null &&
      typeof value === 'object' &&
      Object.getPrototypeOf(value) === Object.prototype
    if (!isFunction && !isPlain) return value
    if (wrapped.has(value)) return wrapped.get(value)
    const proxy = new Proxy(isFunction ? function () {} : {}, {
      get: (_target, key) => {
        const inner = value[key]
        return typeof key === 'symbol' ? inner : wrap(inner, path + '.' + key)
      },
      set: (_target, key, next) => {
        value[key] = next
        return true
      },
      has: (_target, key) => key in value,
      ownKeys: () => Reflect.ownKeys(value),
      getOwnPropertyDescriptor: (_target, key) => {
        const own = Object.getOwnPropertyDescriptor(value, key)
        return (
          own && {
            ...own,
            configurable: true,
            value: wrap(value[key], path + '.' + String(key)),
          }
        )
      },
      apply: (_target, self, args) => wrap(call(path, value, self, args), path),
    })
    wrapped.set(value, proxy)
    return proxy
  }

  const watched = {}
  for (const key of Object.keys(services)) {
    watched[key] = wrap(services[key], key)
  }
  return {
    services: watched,
    count: () => count,
    firstSheetCall: () => firstSheetCall || count + 1,
    startedAfter: () => startedAfter,
  }
}

module.exports = { watchServices }
