/**
 * Gmail to Drive processing utilities.
 *
 * Designed to be testable outside of Google Apps Script by accepting
 * objects that match the minimal interfaces used.
 */

const { getCleanBody, getFileHash } = require('../../gas-utils')

// A marker line is the whole paragraph: 30 dashes, then [THREAD:id].
const THREAD_MARKER_PREFIX = '------------------------------[THREAD:'
const THREAD_MARKER_LINE = /^-{30}\[THREAD:[^\]\r\n]+\]$/

/**
 * Remove existing thread content from the document by finding the separator
 * containing the given thread ID and deleting all paragraphs from the previous
 * thread separator (or start of the document) through that separator (inclusive).
 *
 * @param {Object} body - Document body object
 * @param {string} threadId - The thread ID to search for
 * @returns {boolean} True if thread was found and removed, false otherwise
 */
function removeExistingThread(body, threadId) {
  if (!threadId) return false

  const paragraphs = body.getParagraphs()
  const threadMarker = `${THREAD_MARKER_PREFIX}${threadId}]`

  // Find the separator containing this thread ID
  let threadSeparatorIndex = -1
  for (let i = 0; i < paragraphs.length; i++) {
    const text = paragraphs[i].getText()
    if (text === threadMarker) {
      threadSeparatorIndex = i
      break
    }
  }

  if (threadSeparatorIndex === -1) {
    console.log('[removeExistingThread] Thread not found:', threadId)
    return false // Thread not found in document
  }

  console.log(
    '[removeExistingThread] Found thread separator at paragraph',
    threadSeparatorIndex
  )

  // Find the start of this thread's content (search backwards from thread separator to previous thread separator or start)
  let threadStartIndex = 0
  for (let i = threadSeparatorIndex - 1; i >= 0; i--) {
    const text = paragraphs[i].getText()
    // Stop at another thread's marker line (mail text that merely quotes a
    // marker is not one, as it is not a whole line of its own)
    if (THREAD_MARKER_LINE.test(text)) {
      threadStartIndex = i + 1 // Start after the previous thread separator
      break
    }
  }

  console.log(
    '[removeExistingThread] Removing paragraphs from',
    threadStartIndex,
    'to',
    threadSeparatorIndex
  )

  // Remove all paragraphs from threadStartIndex to threadSeparatorIndex (inclusive)
  // Remove from the top so the marker line goes last: a failure part-way
  // leaves the marker in place and the next run finishes the removal.
  for (let i = threadStartIndex; i <= threadSeparatorIndex; i++) {
    paragraphs[i].removeFromParent()
  }

  console.log('[removeExistingThread] Successfully removed thread:', threadId)
  return true
}

/**
 * Determine whether an attachment already exists in the folder by comparing
 * file size (fast fail) then SHA-256 hash against every existing file of the same name.
 *
 * @param {Object} existingFiles - Drive file iterator (from getFilesByName)
 * @param {Object} newFileBlob - Blob of the incoming attachment
 * @returns {boolean} True if an exact-content duplicate exists
 */
function isDuplicateAttachment(existingFiles, newFileBlob) {
  // Try getBytes() for GAS blobs, bytes property for test mocks, empty buffer as fallback.
  const newFileBytes = newFileBlob.getBytes
    ? newFileBlob.getBytes()
    : newFileBlob.bytes || Buffer.from('')
  const newFileLength = newFileBytes.length
  const newFileHash = getFileHash(newFileBlob)

  let existingCount = 0
  while (existingFiles.hasNext()) {
    existingCount++
    const existingFile = existingFiles.next()
    console.log(
      '[processMessageToDoc] Comparing with existing file',
      existingCount
    )

    // Compare sizes first (fast fail)
    if (existingFile.getSize() !== newFileLength) {
      console.log('[processMessageToDoc] Size mismatch - different file')
      continue
    }

    console.log('[processMessageToDoc] Size match, checking hash')
    if (getFileHash(existingFile.getBlob()) === newFileHash) {
      console.log('[processMessageToDoc] Hash match - duplicate detected')
      return true
    }
    console.log('[processMessageToDoc] Hash mismatch - different content')
  }
  return false
}

/**
 * Resolve a name conflict for a new attachment. If a file with the same name
 * already exists, append a timestamp before the extension and rename the blob.
 *
 * @param {Object} folder - Drive folder object
 * @param {string} fileName - Original attachment name
 * @param {Object} newFileBlob - Blob to rename in place
 * @param {Object} options - Optional GAS services (Utilities, Session)
 * @returns {string} The final (possibly renamed) file name
 */
function resolveAttachmentName(folder, fileName, newFileBlob, options) {
  if (!folder.getFilesByName(fileName).hasNext()) {
    return fileName
  }

  console.log('[processMessageToDoc] Name conflict detected, adding timestamp')
  const { Utilities, Session } = options
  const timeTag =
    Utilities && Session
      ? Utilities.formatDate(
          new Date(),
          Session.getScriptTimeZone(),
          '_HHmmssSSS'
        )
      : '_' + Date.now()
  const renamed = fileName.replace(/(\.[\w-]+)$/i, timeTag + '$1')
  const finalName = renamed === fileName ? fileName + timeTag : renamed

  if (newFileBlob.setName) {
    newFileBlob.setName(finalName)
  }
  console.log('[processMessageToDoc] Renamed to:', finalName)
  return finalName
}

/**
 * Process a single attachment: check for duplicates, save to Drive if new, and
 * insert a reference paragraph in the document. Returns the updated index.
 *
 * @param {Object} att - Attachment blob from Gmail message
 * @param {Object} body - Document body object
 * @param {Object} folder - Drive folder object
 * @param {number} currentIndex - Current paragraph insertion index
 * @param {Object} options - GAS services passed through (Logger, Utilities, Session)
 * @param {number} attIndex - Zero-based index of this attachment (for logging)
 * @param {number} totalCount - Total number of attachments (for logging)
 * @returns {number} Updated paragraph insertion index
 */
function processSingleAttachment(
  att,
  body,
  folder,
  currentIndex,
  options,
  attIndex,
  totalCount
) {
  const { Logger } = options
  console.log(
    '[processMessageToDoc] Processing attachment',
    attIndex + 1,
    'of',
    totalCount,
    ':',
    att.getName()
  )
  const fileName = att.getName()
  // In GAS environment, copyBlob() creates a copy; in test environment, att itself is the blob
  const newFileBlob = att.copyBlob ? att.copyBlob() : att
  const existingFiles = folder.getFilesByName(fileName)
  console.log(
    '[processMessageToDoc] Checking for existing files named:',
    fileName
  )
  if (isDuplicateAttachment(existingFiles, newFileBlob)) {
    if (Logger) Logger.log('Skipping exact duplicate: ' + fileName)
    console.log('[processMessageToDoc] Skipping duplicate:', fileName)
    body.insertParagraph(
      currentIndex++,
      indentMarkerLines('- [DUPLICATE SKIPPED] ' + fileName)
    )
  } else {
    const finalName = resolveAttachmentName(
      folder,
      fileName,
      newFileBlob,
      options
    )
    console.log('[processMessageToDoc] Saving new file:', finalName)
    const file = folder.createFile(newFileBlob)
    body.insertParagraph(
      currentIndex++,
      indentMarkerLines('- ' + file.getName())
    )
    console.log('[processMessageToDoc] File saved successfully')
  }
  return currentIndex
}

/**
 * Indents any line of mail text that is exactly a thread marker, so it can
 * never be mistaken for a real marker in the Doc.
 *
 * @param {string} text - Text about to be inserted in the Doc
 * @returns {string} The text with marker lines indented by one space
 */
function indentMarkerLines(text) {
  return text.replace(/^(-{30}\[THREAD:[^\]\r\n]+\])$/gm, ' $1')
}

/**
 * Process a single message and prepend its content to the document body.
 * Returns the number of paragraphs inserted.
 *
 * @param {Object} message - Gmail message object
 * @param {Object} body - Document body object
 * @param {Object} folder - Drive folder object
 * @param {Object} options - Optional settings (DocumentApp, Utilities, Logger, Session for GAS)
 * @returns {number} Number of paragraphs inserted
 */
function processMessageToDoc(message, body, folder, options = {}) {
  const { DocumentApp, Utilities, Logger } = options

  const subject = message.getSubject()
  const rawContent = message.getPlainBody()
  const cleanContent = indentMarkerLines(getCleanBody(rawContent))
  const timestamp = message.getDate()

  if (Logger) {
    Logger.log('Processing: ' + subject)
  }
  console.log('[processMessageToDoc] Processing message:', subject)

  let currentIndex = 0

  // Insert subject
  const subjectText = 'Subject: ' + (subject || '(No Subject)')
  const headingPara = body.insertParagraph(
    currentIndex++,
    indentMarkerLines(subjectText)
  )

  // Try to set heading style (GAS only)
  if (DocumentApp) {
    try {
      headingPara.setHeading(DocumentApp.ParagraphHeading.HEADING_3)
    } catch (e) {
      const style = {}
      style[DocumentApp.Attribute.BOLD] = true
      headingPara.setAttributes(style)
    }
  }

  // Insert date and content
  body.insertParagraph(currentIndex++, 'Date: ' + timestamp)
  body.insertParagraph(currentIndex++, cleanContent)

  // Process attachments
  const attachments = message.getAttachments()
  console.log('[processMessageToDoc] Found', attachments.length, 'attachments')

  if (attachments.length > 0) {
    body.insertParagraph(currentIndex++, '[Attachments]:')
    attachments.forEach((att, attIndex) => {
      currentIndex = processSingleAttachment(
        att,
        body,
        folder,
        currentIndex,
        options,
        attIndex,
        attachments.length
      )
    })
  }

  // Insert separator - use thread separator for bottom message (oldest, first in sorted array) if threadId provided
  const { threadId, isBottomMessage } = options
  if (threadId && isBottomMessage) {
    const separator = `------------------------------[THREAD:${threadId}]`
    body.insertParagraph(currentIndex++, separator)
    console.log('[processMessageToDoc] Added thread separator:', threadId)
  } else {
    body.insertParagraph(currentIndex++, '------------------------------')
  }

  // Pause in GAS environment to prevent crashes
  if (Utilities) {
    Utilities.sleep(500)
  }

  return currentIndex
}

/**
 * Process multiple messages from a thread, prepending them to the document.
 * Messages are sorted by date (oldest first) so newest appear at top.
 * If a threadId is provided, any existing content for that thread will be removed first,
 * and the last message separator will be replaced with a thread separator containing the ID.
 *
 * @param {Array} messages - Array of Gmail message objects
 * @param {Object} body - Document body object
 * @param {Object} folder - Drive folder object
 * @param {Object} options - Optional settings (threadId, DocumentApp, Utilities, Logger, Session for GAS)
 * @returns {number} Total number of messages processed
 */
function processMessagesToDoc(messages, body, folder, options = {}) {
  const { threadId } = options

  // If threadId is provided, remove any existing content for this thread
  if (threadId) {
    removeExistingThread(body, threadId)
  }

  // Sort messages by date (oldest first) so when we prepend (insert at index 0),
  // the newest messages end up at the top of the document
  const sortedMessages = messages.slice().sort(function (a, b) {
    return a.getDate().getTime() - b.getDate().getTime()
  })

  sortedMessages.forEach((message, msgIndex) => {
    console.log(
      '[processMessagesToDoc] Processing message',
      msgIndex + 1,
      'of',
      sortedMessages.length
    )
    // The first message in sorted array (oldest) will be inserted last and end up at bottom
    // So it should get the thread separator
    const isBottomMessage = msgIndex === 0
    processMessageToDoc(message, body, folder, { ...options, isBottomMessage })
  })

  // Add a clear separator between threads (after all messages in a thread are processed)
  if (sortedMessages.length > 0) {
    body.insertParagraph(0, '==============================')
  }

  return sortedMessages.length
}

/**
 * Number of threads to handle per run.
 *
 * @param {Object} config - Configuration object
 * @returns {number} config.batchSize, or 250 if missing or not a positive number
 */
function getBatchSize(config) {
  const parsed = Number.parseInt(config.batchSize, 10)
  return parsed > 0 ? parsed : 250
}

/**
 * Get every thread carrying the label. Gmail returns at most 500 threads per
 * call, normally newest first, so finding the oldest requires reading all pages.
 *
 * @param {Object} label - Gmail label
 * @returns {Array} All threads with the label
 */
function getAllThreads(label) {
  const pageSize = 500
  const threads = []
  let page
  do {
    page = label.getThreads(threads.length, pageSize)
    threads.push(...page)
  } while (page.length === pageSize)
  return threads
}

/**
 * Get the time of a thread's last message without loading its messages where
 * possible (test mocks may not provide getLastMessageDate).
 *
 * @param {Object} thread - Gmail thread object
 * @returns {number} Timestamp in milliseconds
 */
function getLastMessageTime(thread) {
  const date = thread.getLastMessageDate
    ? thread.getLastMessageDate()
    : thread.getMessages().at(-1).getDate()
  return date.getTime()
}

/**
 * Sort threads by last message date (oldest first) for prepend-based processing.
 * Since messages are prepended at index 0, sorting oldest-first ensures the newest
 * thread is processed last and ends up at the top of the document.
 * Dates are read once per thread to avoid repeated Gmail calls during the sort.
 *
 * @param {Array} threads - Array of Gmail thread objects
 * @returns {Array} Sorted array of threads (oldest first)
 */
function sortThreadsByLastMessageDate(threads) {
  return threads
    .map((thread) => ({ thread, time: getLastMessageTime(thread) }))
    .sort((a, b) => a.time - b.time)
    .map(({ thread }) => thread)
}

/**
 * Main function to process all configurations.
 * Reads settings and processes each label group.
 *
 * @param {Array} configs - Array of configuration objects
 * @param {Function} processLabelGroupFn - Function to process each label group
 */
function storeEmailsAndAttachments(configs, processLabelGroupFn) {
  console.log('[storeEmailsAndAttachments] Starting email processing')
  console.log(
    '[storeEmailsAndAttachments] Processing',
    configs.length,
    'configurations'
  )

  const runStartTime = new Date().getTime()
  configs.forEach((config, index) => {
    console.log(
      '[storeEmailsAndAttachments] Processing config',
      index + 1,
      'of',
      configs.length,
      ':',
      config.triggerLabel
    )
    // One configuration failing (for example while reading its threads) must
    // not stop the configurations after it.
    try {
      processLabelGroupFn(config, runStartTime)
    } catch (e) {
      console.error(
        '[storeEmailsAndAttachments] Configuration failed, continuing with the next:',
        config.triggerLabel,
        e && e.message
      )
    }
  })
  console.log('[storeEmailsAndAttachments] Completed all processing')
}

/**
 * Finds a file saved earlier under a timestamped name (name_HHmmss.ext) for the
 * same attachment name whose content matches the blob.
 *
 * @param {Object} folder - Drive folder object
 * @param {string} fileName - Original attachment name
 * @param {Object} blob - Attachment blob
 * @param {Function} getFileHash - Returns the SHA-256 hash of a blob
 * @param {{files: Array|null}} [folderIndex] - Per-run folder listing, filled on first use
 * @returns {Object|null} The matching saved file, or null
 */
function findRenamedCopy(folder, fileName, blob, getFileHash, folderIndex) {
  let extMatch = /(\.[\w\d_-]+)$/i.exec(fileName)
  let ext = extMatch ? extMatch[1] : ''
  let base = fileName.slice(0, fileName.length - ext.length)
  let escape = function (text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  let pattern = new RegExp('^' + escape(base) + '_\\d{6}' + escape(ext) + '$')
  let size = blob.getBytes().length
  let newHash = null
  let list = folderIndex && folderIndex.files
  if (!list) {
    list = []
    const iter = folder.getFiles()
    while (iter.hasNext()) list.push(iter.next())
    if (folderIndex) folderIndex.files = list
  }
  for (let i = 0; i < list.length; i++) {
    let file = list[i]
    if (!pattern.test(file.getName()) || file.getSize() !== size) continue
    if (newHash === null) newHash = getFileHash(blob)
    if (getFileHash(file.getBlob()) === newHash) return file
  }
  return null
}

/**
 * Rewrites the marker line of a thread copy, e.g. from a READY id to the
 * finalised thread id.
 */
function renameThreadMarker(body, fromId, toId) {
  const from = `${THREAD_MARKER_PREFIX}${fromId}]`
  body.getParagraphs().forEach((para) => {
    if (para.getText() === from) {
      para.setText(`${THREAD_MARKER_PREFIX}${toId}]`)
    }
  })
}

/**
 * Processes a single configuration group (Label -> Doc + Folder).
 * Extracts threads from trigger label, processes them, and moves to processed label.
 * Handles at most config.batchSize threads per run, oldest first.
 *
 * @param {Object} config - Configuration object with triggerLabel, processedLabel, docId, folderId, batchSize
 * @param {Object} services - GAS services object with GmailApp, DocumentApp, DriveApp, Logger, Utilities, Session
 * @param {Object} helperFns - Helper functions object with getCleanBody, getFileHash, removeExistingThreadFromDoc
 * @param {number} [runStartTime] - Epoch ms the run started; no new thread is started near the time limit
 */
function processLabelGroup(config, services, helperFns, runStartTime) {
  const MAX_EXECUTION_TIME = 4 * 60 * 1000 // leave a buffer under the 6 min limit
  const startTime = runStartTime || new Date().getTime()
  const { GmailApp, DocumentApp, DriveApp, Logger, Utilities, Session } =
    services
  const { getCleanBody, getFileHash, removeExistingThreadFromDoc } = helperFns

  console.log(
    '[processLabelGroup] Starting processing for:',
    config.triggerLabel
  )
  const triggerLabelName = config.triggerLabel
  const processedLabelName = config.processedLabel

  // 1. Validate the trigger label
  console.log('[processLabelGroup] Looking up trigger label:', triggerLabelName)
  const triggerLabel = GmailApp.getUserLabelByName(triggerLabelName)

  if (!triggerLabel) {
    Logger.log('Trigger label not found: ' + triggerLabelName)
    console.error(
      '[processLabelGroup] Trigger label not found:',
      triggerLabelName
    )
    return
  }

  // 2. Get Threads
  console.log(
    '[processLabelGroup] Retrieving threads for label:',
    triggerLabelName
  )
  const labelledThreads = getAllThreads(triggerLabel)
  if (labelledThreads.length === 0) {
    Logger.log('No emails found for: ' + triggerLabelName)
    console.log(
      '[processLabelGroup] No threads found for label:',
      triggerLabelName
    )
    return
  }

  // Create a missing archive label only now that a thread is waiting: an empty
  // one would hide from rebuildDoc that the saved threads are not under it.
  let processedLabel = GmailApp.getUserLabelByName(processedLabelName)
  if (!processedLabel) {
    console.log(
      '[processLabelGroup] Processed label not found, creating:',
      processedLabelName
    )
    try {
      processedLabel = GmailApp.createLabel(processedLabelName)
      console.log('[processLabelGroup] Created label:', processedLabelName)
    } catch (e) {
      // Without the archive label a saved thread would end up in neither label,
      // so skip this configuration before anything is written.
      Logger.log(
        'Could not create label: ' +
          processedLabelName +
          '. Nothing was changed for ' +
          triggerLabelName +
          '; the next run will try again.'
      )
      console.error(
        '[processLabelGroup] Error creating label, will try again next run:',
        processedLabelName,
        e && e.message
      )
      return
    }
  }

  // Each thread is prepended to the Doc, so process oldest first to leave the
  // newest on top. batchSize counts successfully processed threads: a thread that
  // fails is skipped for this run (and retried next run) without using up a batch
  // slot, so persistent failures cannot starve newer threads. Threads beyond the
  // batch keep the trigger label for the next run.
  const threads = sortThreadsByLastMessageDate(labelledThreads)
  const batchLimit = getBatchSize(config)
  console.log(
    '[processLabelGroup] Processing up to',
    batchLimit,
    'of',
    labelledThreads.length,
    'labelled threads, oldest first'
  )

  // 3. Open Destination Doc and Folder
  console.log(
    '[processLabelGroup] Opening doc:',
    config.docId,
    'and folder:',
    config.folderId
  )
  let doc, body, folder
  // Folder listing for renamed-copy matching: read once, on the first conflict.
  const folderIndex = { files: null }
  try {
    doc = DocumentApp.openById(config.docId)
    body = doc.getBody()
    folder = DriveApp.getFolderById(config.folderId)
    console.log('[processLabelGroup] Successfully opened doc and folder')
  } catch (e) {
    Logger.log(
      'Error opening Doc or Folder. Check IDs in Config.gs. Error: ' + e.message
    )
    console.error('[processLabelGroup] Error opening Doc/Folder:', e.message)
    return
  }

  // 4. Process Emails
  let totalMessages = 0
  let succeededThreads = 0
  let timeLimitReached = false
  threads.forEach((thread, threadIndex) => {
    if (succeededThreads >= batchLimit || timeLimitReached) return
    if (new Date().getTime() - startTime > MAX_EXECUTION_TIME) {
      timeLimitReached = true
      console.log(
        '[processLabelGroup] Approaching time limit, remaining threads keep the trigger label for the next run'
      )
      Logger.log('Approaching time limit, stopping early')
      return
    }
    try {
      const messages = thread.getMessages()
      const threadId = thread.getId()
      console.log(
        '[processLabelGroup] Thread',
        threadIndex + 1,
        'has',
        messages.length,
        'messages, ID:',
        threadId
      )

      // Sort messages by date (oldest first) so when we prepend (insert at index 0),
      // the newest messages end up at the top of the document
      messages.sort(function (a, b) {
        return a.getDate().getTime() - b.getDate().getTime()
      })

      // Read and clean every message first, so an unreadable message fails the
      // thread before anything is saved or the Doc is touched.
      let messageTexts = messages.map(function (message) {
        let rawContent = message.getPlainBody()
        let cleanContent = indentMarkerLines(getCleanBody(rawContent))
        console.log(
          '[processLabelGroup] Cleaned content length:',
          cleanContent.length,
          'chars (from',
          rawContent.length,
          ')'
        )
        return {
          subject: message.getSubject(),
          timestamp: message.getDate(),
          cleanContent: cleanContent,
        }
      })

      // Save attachments to Drive before touching the Doc, so a failure here
      // cannot leave a partial copy of the thread in the Doc.
      const attachmentLines = messages.map(function (message) {
        const lines = []
        // --- B. Save Attachments (CONTENT-BASED DEDUPLICATION) ---
        const attachments = message.getAttachments()
        console.log(
          '[processLabelGroup] Found',
          attachments.length,
          'attachments'
        )
        if (attachments.length > 0) {
          lines.push('[Attachments]:')

          attachments.forEach((att, attIndex) => {
            console.log(
              '[processLabelGroup] Processing attachment',
              attIndex + 1,
              'of',
              attachments.length,
              ':',
              att.getName()
            )
            let fileName = att.getName()
            const newFileBlob = att.copyBlob()
            let isDuplicate = false

            // 1. Get all files in folder with this name
            const existingFiles = folder.getFilesByName(fileName)
            console.log(
              '[processLabelGroup] Checking for existing files named:',
              fileName
            )

            let existingCount = 0
            while (existingFiles.hasNext()) {
              existingCount++
              const existingFile = existingFiles.next()
              console.log(
                '[processLabelGroup] Comparing with existing file',
                existingCount
              )

              // 2. Fast Fail: Compare sizes first
              if (existingFile.getSize() === newFileBlob.getBytes().length) {
                console.log('[processLabelGroup] Size match, checking hash')

                // 3. Deep Check: Compare SHA-256 Hashes (The "Fingerprint")
                const existingHash = getFileHash(existingFile.getBlob())
                const newHash = getFileHash(newFileBlob)

                if (existingHash === newHash) {
                  console.log(
                    '[processLabelGroup] Hash match - duplicate detected'
                  )
                  isDuplicate = true
                  break // Stop checking, we found the twin
                } else {
                  console.log(
                    '[processLabelGroup] Hash mismatch - different content'
                  )
                }
              } else {
                console.log(
                  '[processLabelGroup] Size mismatch - different file'
                )
              }
            }

            // A retry must also recognise the copy an earlier attempt saved
            // under a timestamped name, or each retry saves another copy.
            if (!isDuplicate && existingCount > 0) {
              let renamedCopy = findRenamedCopy(
                folder,
                fileName,
                newFileBlob,
                getFileHash,
                folderIndex
              )
              if (renamedCopy) {
                console.log('[processLabelGroup] Matches earlier renamed copy')
                isDuplicate = true
                fileName = renamedCopy.getName()
              }
            }

            if (isDuplicate) {
              Logger.log('Skipping exact duplicate: ' + fileName)
              console.log('[processLabelGroup] Skipping duplicate:', fileName)
              lines.push('- [DUPLICATE SKIPPED] ' + fileName)
            } else {
              // It's a new file (or a file with same name but different content)

              // If name exists but content is different, rename to avoid overwrite
              if (folder.getFilesByName(fileName).hasNext()) {
                console.log(
                  '[processLabelGroup] Name conflict detected, adding timestamp'
                )
                const timeTag = Utilities.formatDate(
                  new Date(),
                  Session.getScriptTimeZone(),
                  '_HHmmss'
                )
                // Insert timestamp before the file extension
                let newName = fileName.replace(/(\.[\w-]+)$/i, timeTag + '$1')
                // Fallback if regex fails (files without extension)
                if (newName === fileName) newName += timeTag

                newFileBlob.setName(newName)
                fileName = newName // Update for log
                console.log('[processLabelGroup] Renamed to:', fileName)
              }

              console.log('[processLabelGroup] Saving new file:', fileName)
              const file = folder.createFile(newFileBlob)
              if (folderIndex.files) folderIndex.files.push(file)
              lines.push('- ' + file.getName())
              console.log('[processLabelGroup] File saved successfully')
            }
          })
        }
        return lines
      })

      // Write the new copy under a pending marker, mark it ready once complete,
      // and only then swap it for the old copy. A failure while writing removes
      // what this attempt inserted and keeps the old copy. Leftovers of an
      // earlier incomplete attempt (PENDING) are cleared first; a complete copy
      // left by a failed swap (READY) is kept until its replacement is complete.
      let pendingId = threadId + ':PENDING'
      let readyId = threadId + ':READY'
      while (removeExistingThreadFromDoc(body, pendingId)) {
        // keep clearing until no leftover pending copy remains
      }

      // A ready copy left by a failed swap is complete: treat it as an old copy.
      if (typeof body.findText === 'function' && body.findText(readyId)) {
        renameThreadMarker(body, readyId, threadId)
      }

      // Check for an old copy before inserting the pending one, so new threads
      // skip the full-document removal scan.
      let hadOldCopy =
        typeof body.findText !== 'function' || !!body.findText(threadId)

      let insert = function (index, text) {
        return body.insertParagraph(index, text)
      }
      let pendingSeparator = null
      try {
        // Insert the marker first, so any failure leaves it identifiable. Later
        // inserts go above it, keeping it the last line of this copy.
        pendingSeparator = insert(
          0,
          '------------------------------[THREAD:' + pendingId + ']'
        )
        messages.forEach((message, msgIndex) => {
          totalMessages++
          let text = messageTexts[msgIndex]
          let subject = text.subject

          Logger.log('Processing: ' + subject)
          console.log(
            '[processLabelGroup] Processing message',
            msgIndex + 1,
            ':',
            subject
          )

          // --- A. Prepend Text to Doc (insert at top, newest first) ---
          // Each message is inserted at index 0, pushing previous content down,
          // so the most recent emails appear first.
          let currentIndex = 0

          let subjectText = 'Subject: ' + (subject ? subject : '(No Subject)')
          let headingPara = insert(
            currentIndex++,
            indentMarkerLines(subjectText)
          )

          // Try to set heading, fallback to bold if Doc is busy
          try {
            headingPara.setHeading(DocumentApp.ParagraphHeading.HEADING_3)
          } catch (e) {
            let style = {}
            style[DocumentApp.Attribute.BOLD] = true
            headingPara.setAttributes(style)
          }

          insert(currentIndex++, 'Date: ' + text.timestamp)
          insert(currentIndex++, text.cleanContent)

          attachmentLines[msgIndex].forEach(function (line) {
            insert(currentIndex++, indentMarkerLines(line))
          })

          // The oldest message is followed by the pending marker, which acts as its
          // separator; the others get a plain one.
          if (msgIndex > 0) {
            insert(currentIndex++, '------------------------------')
          }

          // Pause briefly to allow Google Doc to save (prevents crash)
          Utilities.sleep(500)
        })

        // Add a clear separator between threads (after all messages in a thread are processed)
        if (messages.length > 0) {
          insert(0, '==============================')
        }
      } catch (writeError) {
        // Remove everything up to and including the pending marker, whether or
        // not an insert that threw took effect.
        try {
          removeExistingThreadFromDoc(body, pendingId)
        } catch (ignored) {
          // the next attempt clears the leftover pending copy
        }
        throw writeError
      }

      // The new copy is complete: mark it ready, swap it in for the old copy
      // (and any ready copy a failed swap left), then finalise its marker.
      if (pendingSeparator) {
        pendingSeparator.setText(
          '------------------------------[THREAD:' + readyId + ']'
        )
      }
      if (hadOldCopy) {
        while (removeExistingThreadFromDoc(body, threadId)) {
          // clear the old copy, including any ready copy a failed swap left
        }
      }
      if (pendingSeparator) {
        pendingSeparator.setText(
          '------------------------------[THREAD:' + threadId + ']'
        )
        console.log(
          '[processLabelGroup] Added thread separator for thread:',
          threadId
        )
      }

      // 5. Cleanup Labels
      console.log('[processLabelGroup] Updating labels for thread')
      // Add the archived label first: if that fails the thread keeps its trigger
      // label and is retried, rather than ending up in neither label.
      processedLabel.addToThread(thread)
      triggerLabel.removeFromThread(thread)
      succeededThreads++
    } catch (e) {
      // Leave the trigger label on this thread so a later run retries it, and
      // carry on with the remaining threads and configurations.
      console.error(
        '[processLabelGroup] Failed to process thread, will retry next run:',
        e && e.message
      )
      Logger.log('Error processing thread: ' + (e && e.message))
    }
  })
  // Save before the script lock is released, so a waiting run reads this copy.
  if (doc && typeof doc.saveAndClose === 'function') doc.saveAndClose()
  console.log('[processLabelGroup] Processed', totalMessages, 'total messages')
  console.log(
    '[processLabelGroup] Completed processing for:',
    config.triggerLabel
  )
}

// Returned by rebuildDoc when a label is missing, or when the Doc has content but
// no archived thread could restore it.
const REBUILD_SKIPPED = 'skipped'

/**
 * Rebuild all configured documents.
 *
 * @param {Array} configs - Array of configuration objects
 * @param {Function} rebuildDocFn - Function to rebuild a single doc
 * @returns {boolean} True if all completed, false if paused or any was skipped
 */
function rebuildAllDocs(configs, rebuildDocFn) {
  console.log('[rebuildAllDocs] Starting rebuild process')
  console.log('[rebuildAllDocs] Rebuilding', configs.length, 'configurations')

  let completed = true
  const skipped = []
  for (let i = 0; i < configs.length; i++) {
    const config = configs[i]
    console.log(
      '[rebuildAllDocs] Rebuilding config',
      i + 1,
      'of',
      configs.length,
      ':',
      config.triggerLabel
    )
    const configCompleted = rebuildDocFn(config)
    if (configCompleted === REBUILD_SKIPPED) {
      skipped.push(config.triggerLabel)
      continue
    }
    if (!configCompleted) {
      console.log(
        '[rebuildAllDocs] Paused due to time constraints. Run rebuildAllDocs() again to continue.'
      )
      completed = false
      break
    }
  }

  if (skipped.length > 0) {
    console.error(
      '[rebuildAllDocs] Skipped and not ready, fix the problem logged above for' +
        ' each before running storeEmailsAndAttachments(): ' +
        skipped.join(', ')
    )
    completed = false
  } else if (completed) {
    console.log('[rebuildAllDocs] Rebuild preparation complete.')
    console.log(
      '[rebuildAllDocs] Now run storeEmailsAndAttachments() to reprocess all emails.'
    )
  }

  return completed
}

/**
 * Message for a rebuild skipped because labels are missing: names each missing
 * label and how to fix it.
 */
function missingLabelsMessage(config, triggerLabel, processedLabel) {
  const missing = []
  const fixes = []
  if (!triggerLabel) {
    missing.push('trigger label: ' + config.triggerLabel)
    fixes.push(
      'If the trigger label was renamed, set triggerLabel to its current name.' +
        ' If it was deleted, create it again.'
    )
  }
  if (!processedLabel) {
    missing.push('archive label: ' + config.processedLabel)
    fixes.push(
      'If the archive label was renamed, set processedLabel to its current' +
        ' name. If it was deleted, create it again and add it to the saved emails.'
    )
  }
  return (
    'Not found: ' +
    missing.join(', ') +
    '. The rebuild of ' +
    config.triggerLabel +
    ' was skipped and nothing was changed for this configuration. ' +
    fixes.join(' ') +
    ' Then run rebuildAllDocs() again.'
  )
}

/**
 * Message for a rebuild skipped because no archived thread could restore the Doc.
 */
function nothingToRestoreMessage(config) {
  return (
    'Archive label ' +
    config.processedLabel +
    ' has no emails, but the Doc is not empty, so clearing it would lose its' +
    ' text. The rebuild of ' +
    config.triggerLabel +
    ' was skipped and nothing was changed for this configuration. If the saved' +
    ' emails are under another label, set processedLabel to that label, or add ' +
    config.processedLabel +
    ' to them. To clear the Doc on purpose, empty it by hand. Then run' +
    ' rebuildAllDocs() again.'
  )
}

/** Whether the Doc body holds any text (blank lines do not count) or image. */
function hasContent(body) {
  return body.getText().trim() !== '' || body.getImages().length > 0
}

/**
 * Clear the rebuild target document and advance the persisted state to the
 * email-moving phase. Returns false if the document could not be opened/cleared
 * so the caller can retry on the next execution. A Doc with content is left alone
 * if there are no archived threads to restore it from.
 *
 * @param {Object} config - Configuration object
 * @param {Object} DocumentApp - GAS DocumentApp service
 * @param {Function} hasArchivedThreads - Returns whether any thread carries the archive
 *   label; called inside the try so a Gmail read failure means "retry later"
 * @param {Object} progress - { properties, stateKey, state }: the user-properties
 *   store, the key rebuild state is persisted under, and the mutable state object
 * @returns {boolean|string} True if cleared successfully, false to retry later,
 *   REBUILD_SKIPPED if clearing would lose content
 */
function clearRebuildDocument(
  config,
  DocumentApp,
  hasArchivedThreads,
  progress
) {
  const { properties, stateKey, state } = progress
  console.log('[rebuildDoc] Clearing document:', config.docId)
  try {
    const doc = DocumentApp.openById(config.docId)
    const body = doc.getBody()

    if (!hasArchivedThreads() && hasContent(body)) {
      console.error('[rebuildDoc] ' + nothingToRestoreMessage(config))
      return REBUILD_SKIPPED
    }

    // Clear all content from the document body in a single operation
    body.setText('')
    if (typeof doc.saveAndClose === 'function') doc.saveAndClose()
    console.log('[rebuildDoc] Document cleared')

    // Move to next phase
    state.phase = 'move_emails'
    state.processedCount = 0
    properties.setProperty(stateKey, JSON.stringify(state))
    console.log('[rebuildDoc] Saved state, moving to email processing phase')
    return true
  } catch (e) {
    console.error('[rebuildDoc] Error clearing document:', e.message)
    // Try again next time
    return false
  }
}

/**
 * Move threads from the processed label back to the trigger label in a single
 * time-boxed batch, persisting progress. Returns false if the work is not yet
 * complete (time limit reached or threads remain) so the caller can rerun.
 *
 * @param {Object} labels - { triggerLabel, processedLabel } Gmail labels
 * @param {Object} properties - PropertiesService user-properties store
 * @param {string} stateKey - Key under which rebuild state is persisted
 * @param {Object} state - Mutable rebuild state object
 * @param {Object} limits - { startTime, maxExecutionTime, batchSize }
 * @returns {boolean} True if all threads moved, false to rerun
 */
function moveProcessedThreads(labels, properties, stateKey, state, limits) {
  const { triggerLabel, processedLabel } = labels
  const { startTime, maxExecutionTime, batchSize } = limits

  console.log('[rebuildDoc] Moving emails from processed to trigger label')
  console.log(
    '[rebuildDoc] Resuming from:',
    state.processedCount,
    'threads processed'
  )

  const threads = getAllThreads(processedLabel)
  console.log('[rebuildDoc] Found', threads.length, 'threads to move')

  // Process in batches, always from index 0 since we're removing items
  let batchCount = 0
  while (batchCount < batchSize && threads.length > 0) {
    // Check if we're running out of time
    if (Date.now() - startTime > maxExecutionTime) {
      console.log('[rebuildDoc] Approaching time limit, saving progress')
      state.processedCount += batchCount
      properties.setProperty(stateKey, JSON.stringify(state))
      return false // Not complete, run again
    }

    // Always process index 0 since removing items shrinks the array
    const thread = threads[0]
    // Add the trigger label first: if that fails the thread keeps its archive
    // label, rather than ending up in neither label.
    triggerLabel.addToThread(thread)
    processedLabel.removeFromThread(thread)
    batchCount++

    // Refresh threads array
    threads.splice(0, 1)
  }

  console.log('[rebuildDoc] Moved', batchCount, 'threads in this batch')
  state.processedCount += batchCount

  // Check if we're done. If the local queue is non-empty we hit the batch
  // size limit and can skip the API call — we already know threads remain.
  if (threads.length === 0) {
    const remainingCount = processedLabel.getThreads().length
    if (remainingCount === 0) {
      console.log('[rebuildDoc] All threads moved')
      state.phase = 'complete'
      properties.setProperty(stateKey, JSON.stringify(state))
      return true
    }
    console.log('[rebuildDoc] Still', remainingCount, 'threads remaining')
  } else {
    console.log(
      '[rebuildDoc] Still',
      threads.length,
      'threads remaining in current batch'
    )
  }
  properties.setProperty(stateKey, JSON.stringify(state))
  return false // Not complete, need to run again
}

/**
 * Rebuilds a single document by clearing it and moving processed emails back to trigger label.
 * Uses batching and state tracking to handle large label sets without timing out.
 *
 * @param {Object} config - Configuration object
 * @param {Object} services - GAS services object with GmailApp, DocumentApp, PropertiesService
 * @returns {boolean|string} True if completed, false if needs to continue in another
 *   execution, REBUILD_SKIPPED if a label is missing, or if the Doc has content but the
 *   archive label has no threads (nothing is changed)
 */
function rebuildDoc(config, services) {
  const { GmailApp, DocumentApp, PropertiesService } = services
  const maxExecutionTime = 4 * 60 * 1000 // 4 minutes (leaving 2 min buffer for 6 min limit)
  const batchSize = getBatchSize(config)
  const startTime = Date.now()

  console.log('[rebuildDoc] Starting rebuild for:', config.triggerLabel)

  const triggerLabelName = config.triggerLabel
  const processedLabelName = config.processedLabel
  const stateKey =
    'rebuild_state_' + triggerLabelName.replace(/[^a-zA-Z0-9]/g, '_')

  // 1. Validate and get labels
  console.log('[rebuildDoc] Looking up labels')
  const triggerLabel = GmailApp.getUserLabelByName(triggerLabelName)
  const processedLabel = GmailApp.getUserLabelByName(processedLabelName)

  if (!triggerLabel || !processedLabel) {
    // Clearing the Doc now would erase text that could not be restored. Any
    // saved state is kept, so an interrupted rebuild continues later.
    console.error(
      '[rebuildDoc] ' +
        missingLabelsMessage(config, triggerLabel, processedLabel)
    )
    return REBUILD_SKIPPED
  }

  // 2. Check if we need to clear the document (only on first run)
  const properties = PropertiesService.getUserProperties()
  const rebuildState = properties.getProperty(stateKey)
  const state = rebuildState ? JSON.parse(rebuildState) : { phase: 'clear_doc' }

  if (state.phase === 'clear_doc') {
    const cleared = clearRebuildDocument(
      config,
      DocumentApp,
      () => processedLabel.getThreads(0, 1).length > 0,
      { properties, stateKey, state }
    )
    if (cleared !== true) {
      return cleared // Skipped, or clearing failed: retry next execution
    }
  }

  // 3. Move emails from processed back to trigger label (batched)
  if (state.phase === 'move_emails') {
    const complete = moveProcessedThreads(
      { triggerLabel, processedLabel },
      properties,
      stateKey,
      state,
      { startTime, maxExecutionTime, batchSize }
    )
    if (!complete) {
      return false // Not complete, need to run again
    }
  }

  // If we got here, we're done
  properties.deleteProperty(stateKey)
  console.log('[rebuildDoc] Rebuild complete for:', config.triggerLabel)
  console.log(
    '[rebuildDoc] Run storeEmailsAndAttachments() to reprocess these emails'
  )
  return true
}

module.exports = {
  processMessageToDoc,
  processMessagesToDoc,
  sortThreadsByLastMessageDate,
  removeExistingThread,
  findRenamedCopy,
  resolveAttachmentName,
  storeEmailsAndAttachments,
  processLabelGroup,
  rebuildAllDocs,
  rebuildDoc,
}
