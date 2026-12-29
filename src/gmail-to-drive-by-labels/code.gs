// @version 1.0.4
/**
 * Main function to trigger the processing of emails.
 * Reads settings from Config.gs
 */
function storeEmailsAndAttachments() {
  withScriptLock('storeEmailsAndAttachments', runStoreEmailsAndAttachments)
}

// Held while a run is in progress, so a nested call (rebuildAllDocs calling
// rebuildDoc) neither blocks itself nor releases the lock early.
var scriptLockHeld = false
var SCRIPT_LOCK_WAIT_MS = 5000

/**
 * Runs fn while holding the script lock. If another run holds it, logs and
 * returns without changing anything. The lock is always released.
 */
function withScriptLock(name, fn) {
  // LockService always exists in Apps Script; the guard only covers hosts
  // that do not provide it.
  if (scriptLockHeld || typeof LockService === 'undefined') return fn()
  var lock = LockService.getScriptLock()
  if (!lock.tryLock(SCRIPT_LOCK_WAIT_MS)) {
    console.log('[' + name + '] Another run holds the script lock; stopping')
    Logger.log(name + ': another run is in progress, nothing changed')
    return undefined
  }
  scriptLockHeld = true
  try {
    return fn()
  } finally {
    scriptLockHeld = false
    lock.releaseLock()
  }
}

function runStoreEmailsAndAttachments() {
  console.log('[storeEmailsAndAttachments] Starting email processing')
  var PROCESS_CONFIG = getProcessConfig()
  console.log(
    '[storeEmailsAndAttachments] Processing',
    PROCESS_CONFIG.length,
    'configurations'
  )

  var runStartTime = new Date().getTime()
  PROCESS_CONFIG.forEach((config, index) => {
    console.log(
      '[storeEmailsAndAttachments] Processing config',
      index + 1,
      'of',
      PROCESS_CONFIG.length,
      ':',
      config.triggerLabel
    )
    // One configuration failing (for example while reading its threads) must
    // not stop the configurations after it.
    try {
      processLabelGroup(config, runStartTime)
    } catch (e) {
      console.error(
        '[storeEmailsAndAttachments] Configuration failed, continuing with the next:',
        config.triggerLabel,
        e && e.message
      )
      Logger.log(
        'Error processing configuration ' +
          config.triggerLabel +
          ': ' +
          (e && e.message)
      )
    }
  })
  console.log('[storeEmailsAndAttachments] Completed all processing')
}

// A marker line is the whole paragraph: 30 dashes, then [THREAD:id].
var THREAD_MARKER_PREFIX = '------------------------------[THREAD:'
var THREAD_MARKER_LINE = /^-{30}\[THREAD:[^\]\r\n]+\]$/

/**
 * Indents any line of mail text that is exactly a thread marker, so it can
 * never be mistaken for a real marker in the Doc.
 */
function indentMarkerLines(text) {
  return text.replace(/^(-{30}\[THREAD:[^\]\r\n]+\])$/gm, ' $1')
}

/**
 * Remove existing thread content from the document by finding and deleting
 * all paragraphs between the thread's separator and the next separator (or start).
 *
 * @param {Object} body - Document body object
 * @param {string} threadId - The thread ID to search for
 * @returns {boolean} True if thread was found and removed, false otherwise
 */
function removeExistingThreadFromDoc(body, threadId) {
  if (!threadId) return false

  var threadMarker = THREAD_MARKER_PREFIX + threadId + ']'
  var numChildren = body.getNumChildren()

  // Find the separator containing this thread ID
  var threadSeparatorIndex = -1
  for (var i = 0; i < numChildren; i++) {
    var child = body.getChild(i)
    if (child.getType() === DocumentApp.ElementType.PARAGRAPH) {
      var text = child.asParagraph().getText()
      if (text === threadMarker) {
        threadSeparatorIndex = i
        break
      }
    }
  }

  if (threadSeparatorIndex === -1) {
    console.log('[removeExistingThreadFromDoc] Thread not found:', threadId)
    return false // Thread not found in document
  }

  console.log(
    '[removeExistingThreadFromDoc] Found thread separator at index',
    threadSeparatorIndex
  )

  // Find the start of this thread's content (search backwards from thread separator to previous thread separator or start)
  var threadStartIndex = 0
  for (var i = threadSeparatorIndex - 1; i >= 0; i--) {
    var child = body.getChild(i)
    if (child.getType() === DocumentApp.ElementType.PARAGRAPH) {
      var text = child.asParagraph().getText()
      // Stop at another thread's marker line (mail text that merely quotes a
      // marker is not one, as it is not a whole line of its own)
      if (THREAD_MARKER_LINE.test(text)) {
        threadStartIndex = i + 1 // Start after the previous thread separator
        break
      }
    }
  }

  console.log(
    '[removeExistingThreadFromDoc] Removing elements from',
    threadStartIndex,
    'to',
    threadSeparatorIndex
  )

  // Remove all elements from threadStartIndex to threadSeparatorIndex (inclusive),
  // starting at the top so the marker line goes last: a failure part-way leaves
  // the marker in place and the next run finishes the removal.
  var removeCount = threadSeparatorIndex - threadStartIndex + 1
  for (var n = 0; n < removeCount; n++) {
    body.removeChild(body.getChild(threadStartIndex))
  }

  console.log(
    '[removeExistingThreadFromDoc] Successfully removed thread:',
    threadId
  )
  return true
}

// Returned by rebuildDoc when a label is missing, or when the Doc has content but
// no archived thread could restore it.
var REBUILD_SKIPPED = 'skipped'

/**
 * High-level entry point to rebuild all destination documents for every process configuration.
 *
 * For each config returned by getProcessConfig(), this calls rebuildDoc(config) to:
 *   - Clear the associated document
 *   - Move previously processed emails back to their trigger label
 *
 * rebuildDoc() is designed to respect Apps Script execution time limits and may return false
 * when it needs to pause. In that case, rebuildAllDocs() stops processing the remaining
 * configurations and logs that it should be run again to continue the rebuild.
 *
 * A configuration with a missing label, or with no archived threads to restore its Doc from,
 * is skipped without changes; the others are still rebuilt, and the final message lists the
 * skipped ones instead of reporting completion.
 *
 * When all configurations have been successfully rebuilt in one or more runs, this function
 * logs that rebuild preparation is complete and instructs the caller to run
 * storeEmailsAndAttachments() to reprocess all emails into the freshly rebuilt documents.
 */
function rebuildAllDocs() {
  return withScriptLock('rebuildAllDocs', runRebuildAllDocs)
}

function runRebuildAllDocs() {
  console.log('[rebuildAllDocs] Starting rebuild process')
  var PROCESS_CONFIG = getProcessConfig()
  console.log(
    '[rebuildAllDocs] Rebuilding',
    PROCESS_CONFIG.length,
    'configurations'
  )

  var completed = true
  var skipped = []
  for (var i = 0; i < PROCESS_CONFIG.length; i++) {
    var config = PROCESS_CONFIG[i]
    console.log(
      '[rebuildAllDocs] Rebuilding config',
      i + 1,
      'of',
      PROCESS_CONFIG.length,
      ':',
      config.triggerLabel
    )
    var configCompleted = rebuildDoc(config)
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
  } else if (completed) {
    console.log('[rebuildAllDocs] Rebuild preparation complete.')
    console.log(
      '[rebuildAllDocs] Now run storeEmailsAndAttachments() to reprocess all emails.'
    )
  }
}

/**
 * Message for a rebuild skipped because labels are missing: names each missing
 * label and how to fix it.
 */
function missingLabelsMessage(config, triggerLabel, processedLabel) {
  var missing = []
  var fixes = []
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
 * Rebuilds a single document by clearing it and moving processed emails back to trigger label.
 * Uses batching and state tracking to handle large label sets without timing out.
 * Returns true if completed, false if needs to continue in another execution, or
 * REBUILD_SKIPPED if a label is missing, or if the Doc has content but the archive label
 * has no threads (nothing is changed).
 */
function rebuildDoc(config) {
  return withScriptLock('rebuildDoc', function () {
    return runRebuildDoc(config)
  })
}

function runRebuildDoc(config) {
  var MAX_EXECUTION_TIME = 4 * 60 * 1000 // 4 minutes (leaving 2 min buffer for 6 min limit)
  var BATCH_SIZE = getBatchSize(config) // Process threads in batches
  var startTime = new Date().getTime()

  console.log('[rebuildDoc] Starting rebuild for:', config.triggerLabel)

  var triggerLabelName = config.triggerLabel
  var processedLabelName = config.processedLabel
  var stateKey =
    'rebuild_state_' + triggerLabelName.replace(/[^a-zA-Z0-9]/g, '_')

  // 1. Validate and get labels
  console.log('[rebuildDoc] Looking up labels')
  var triggerLabel = GmailApp.getUserLabelByName(triggerLabelName)
  var processedLabel = GmailApp.getUserLabelByName(processedLabelName)

  if (!triggerLabel || !processedLabel) {
    // Clearing the Doc now would erase text that could not be restored. Any
    // saved state is kept, so an interrupted rebuild continues later.
    var missingMessage = missingLabelsMessage(
      config,
      triggerLabel,
      processedLabel
    )
    console.error('[rebuildDoc] ' + missingMessage)
    Logger.log(missingMessage)
    return REBUILD_SKIPPED
  }

  // 2. Check if we need to clear the document (only on first run)
  var properties = PropertiesService.getUserProperties()
  var rebuildState = properties.getProperty(stateKey)
  var state = rebuildState ? JSON.parse(rebuildState) : { phase: 'clear_doc' }

  if (state.phase === 'clear_doc') {
    console.log('[rebuildDoc] Clearing document:', config.docId)
    try {
      var hasArchivedThreads = processedLabel.getThreads(0, 1).length > 0
      var doc = DocumentApp.openById(config.docId)
      var body = doc.getBody()

      if (!hasArchivedThreads && hasContent(body)) {
        var nothingMessage = nothingToRestoreMessage(config)
        console.error('[rebuildDoc] ' + nothingMessage)
        Logger.log(nothingMessage)
        return REBUILD_SKIPPED
      }

      // Clear all content from the document body in a single operation
      body.setText('')
      if (typeof doc.saveAndClose === 'function') doc.saveAndClose()
      console.log('[rebuildDoc] Document cleared')

      // Move to next phase
      state.phase = 'move_emails'
      properties.setProperty(stateKey, JSON.stringify(state))
    } catch (e) {
      console.error('[rebuildDoc] Error clearing document:', e.message)
      Logger.log('Error clearing document: ' + e.message)
      // Keep the state key so the next run retries the clear_doc phase.
      throw new Error(
        'rebuildDoc failed to clear document ' + config.docId + ': ' + e.message
      )
    }
  }

  // 3. Move emails from processed label back to trigger label (batched)
  if (state.phase === 'move_emails') {
    console.log('[rebuildDoc] Moving processed emails back to trigger label')

    var allThreads = getAllThreads(processedLabel)
    var totalThreads = allThreads.length
    console.log(
      '[rebuildDoc] Found',
      totalThreads,
      'processed threads remaining'
    )

    if (totalThreads === 0) {
      // No threads to process, we're done
      properties.deleteProperty(stateKey)
      console.log('[rebuildDoc] No threads to move')
      console.log('[rebuildDoc] Rebuild complete for:', config.triggerLabel)
      console.log(
        '[rebuildDoc] Run storeEmailsAndAttachments() to reprocess these emails'
      )
      return true
    }

    // Process threads in batches, always starting from index 0
    // (since we're removing threads as we go, the array shrinks)
    var threadsToProcess = Math.min(BATCH_SIZE, totalThreads)
    var threadsProcessed = 0

    for (var i = 0; i < threadsToProcess; i++) {
      // Check if we're approaching time limit
      var elapsed = new Date().getTime() - startTime
      if (elapsed > MAX_EXECUTION_TIME) {
        console.log(
          '[rebuildDoc] Approaching time limit, saving progress. Processed',
          threadsProcessed,
          'threads this run'
        )
        properties.setProperty(stateKey, JSON.stringify(state))
        return false // Not completed, need another run
      }

      var thread = allThreads[i]
      triggerLabel.addToThread(thread)
      processedLabel.removeFromThread(thread)
      threadsProcessed++

      if ((i + 1) % 10 === 0 || i === threadsToProcess - 1) {
        console.log(
          '[rebuildDoc] Moved',
          i + 1,
          'of',
          threadsToProcess,
          'threads in this batch'
        )
      }
    }

    console.log(
      '[rebuildDoc] Processed',
      threadsProcessed,
      'threads in this batch,',
      totalThreads - threadsToProcess,
      'remaining'
    )

    if (threadsToProcess >= totalThreads) {
      // All threads processed
      properties.deleteProperty(stateKey)
      console.log('[rebuildDoc] Moved all threads back to trigger label')
      console.log('[rebuildDoc] Rebuild complete for:', config.triggerLabel)
      console.log(
        '[rebuildDoc] Run storeEmailsAndAttachments() to reprocess these emails'
      )
      return true
    } else {
      // More threads to process
      properties.setProperty(stateKey, JSON.stringify(state))
      console.log(
        '[rebuildDoc] Batch complete. Run rebuildAllDocs() again to continue.'
      )
      return false
    }
  }

  // Any other saved phase has nothing left to do
  properties.deleteProperty(stateKey)
  console.log('[rebuildDoc] Rebuild complete for:', config.triggerLabel)
  console.log(
    '[rebuildDoc] Run storeEmailsAndAttachments() to reprocess these emails'
  )
  return true
}

/**
 * Number of threads to handle per run: config.batchSize, or 250 if it is
 * missing or not a positive number.
 */
function getBatchSize(config) {
  var parsed = Number.parseInt(config.batchSize, 10)
  return parsed > 0 ? parsed : 250
}

/**
 * Returns every thread carrying the label. Gmail returns at most 500 threads per
 * call, normally newest first, so finding the oldest requires reading all pages.
 */
function getAllThreads(label) {
  var PAGE_SIZE = 500
  var threads = []
  var page
  do {
    page = label.getThreads(threads.length, PAGE_SIZE)
    threads = threads.concat(page)
  } while (page.length === PAGE_SIZE)
  return threads
}

/**
 * Returns a copy of threads sorted by last message date, oldest first.
 * Dates are read once per thread to avoid repeated Gmail calls during the sort.
 */
function sortThreadsByLastMessageDate(threads) {
  return threads
    .map(function (thread) {
      return { thread: thread, time: thread.getLastMessageDate().getTime() }
    })
    .sort(function (a, b) {
      return a.time - b.time
    })
    .map(function (entry) {
      return entry.thread
    })
}

/**
 * Processes a single configuration group (Label -> Doc + Folder).
 * Handles at most batchSize threads per run, oldest first. Stops starting new
 * threads once the run (started at runStartTime) nears the execution time limit.
 */
function processLabelGroup(config, runStartTime) {
  var MAX_EXECUTION_TIME = 4 * 60 * 1000 // leave a buffer under the 6 min limit
  var startTime = runStartTime || new Date().getTime()
  console.log(
    '[processLabelGroup] Starting processing for:',
    config.triggerLabel
  )
  var triggerLabelName = config.triggerLabel
  var processedLabelName = config.processedLabel

  // 1. Validate the trigger label
  console.log('[processLabelGroup] Looking up trigger label:', triggerLabelName)
  var triggerLabel = GmailApp.getUserLabelByName(triggerLabelName)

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
  var labelledThreads = getAllThreads(triggerLabel)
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
  var processedLabel = GmailApp.getUserLabelByName(processedLabelName)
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
  var threads = sortThreadsByLastMessageDate(labelledThreads)
  var batchLimit = getBatchSize(config)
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
  try {
    var doc = DocumentApp.openById(config.docId)
    var body = doc.getBody()
    var folder = DriveApp.getFolderById(config.folderId)
    // Folder listing for renamed-copy matching: read once, on the first conflict.
    var folderIndex = { files: null }
    console.log('[processLabelGroup] Successfully opened doc and folder')
  } catch (e) {
    Logger.log(
      'Error opening Doc or Folder. Check IDs in Config.gs. Error: ' + e.message
    )
    console.error('[processLabelGroup] Error opening Doc/Folder:', e.message)
    return
  }

  // 4. Process Emails
  var totalMessages = 0
  var succeededThreads = 0
  var timeLimitReached = false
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
      var messages = thread.getMessages()
      var threadId = thread.getId()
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
      var messageTexts = messages.map(function (message) {
        var rawContent = message.getPlainBody()
        var cleanContent = indentMarkerLines(getCleanBody(rawContent))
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
      var attachmentLines = messages.map(function (message) {
        var lines = []
        // --- B. Save Attachments (CONTENT-BASED DEDUPLICATION) ---
        var attachments = message.getAttachments()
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
            var fileName = att.getName()
            var newFileBlob = att.copyBlob()
            var isDuplicate = false

            // 1. Get all files in folder with this name
            var existingFiles = folder.getFilesByName(fileName)
            console.log(
              '[processLabelGroup] Checking for existing files named:',
              fileName
            )

            var existingCount = 0
            while (existingFiles.hasNext()) {
              existingCount++
              var existingFile = existingFiles.next()
              console.log(
                '[processLabelGroup] Comparing with existing file',
                existingCount
              )

              // 2. Fast Fail: Compare sizes first
              if (existingFile.getSize() === newFileBlob.getBytes().length) {
                console.log('[processLabelGroup] Size match, checking hash')

                // 3. Deep Check: Compare SHA-256 Hashes (The "Fingerprint")
                var existingHash = getFileHash(existingFile.getBlob())
                var newHash = getFileHash(newFileBlob)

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
              var renamedCopy = findRenamedCopy(
                folder,
                fileName,
                newFileBlob,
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
                var timeTag = Utilities.formatDate(
                  new Date(),
                  Session.getScriptTimeZone(),
                  '_HHmmss'
                )
                // Insert timestamp before the file extension
                var newName = fileName.replace(
                  /(\.[\w\d_-]+)$/i,
                  timeTag + '$1'
                )
                // Fallback if regex fails (files without extension)
                if (newName === fileName) newName += timeTag

                newFileBlob.setName(newName)
                fileName = newName // Update for log
                console.log('[processLabelGroup] Renamed to:', fileName)
              }

              console.log('[processLabelGroup] Saving new file:', fileName)
              var file = folder.createFile(newFileBlob)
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
      var pendingId = threadId + ':PENDING'
      var readyId = threadId + ':READY'
      while (
        body.findText(pendingId) &&
        removeExistingThreadFromDoc(body, pendingId)
      ) {
        // keep clearing until no leftover pending copy remains
      }

      // A ready copy left by a failed swap is complete: treat it as an old copy.
      if (typeof body.findText === 'function' && body.findText(readyId)) {
        renameThreadMarker(body, readyId, threadId)
      }

      // Check for an old copy before inserting the pending one, so new threads
      // skip the full-document removal scan.
      var hadOldCopy = !!body.findText(threadId)

      var insert = function (index, text) {
        return body.insertParagraph(index, text)
      }
      var pendingSeparator = null
      try {
        // Insert the marker first, so any failure leaves it identifiable. Later
        // inserts go above it, keeping it the last line of this copy.
        pendingSeparator = insert(
          0,
          '------------------------------[THREAD:' + pendingId + ']'
        )
        messages.forEach((message, msgIndex) => {
          totalMessages++
          var text = messageTexts[msgIndex]
          var subject = text.subject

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
          var currentIndex = 0

          var subjectText = 'Subject: ' + (subject ? subject : '(No Subject)')
          var headingPara = insert(
            currentIndex++,
            indentMarkerLines(subjectText)
          )

          // Try to set heading, fallback to bold if Doc is busy
          try {
            headingPara.setHeading(DocumentApp.ParagraphHeading.HEADING_3)
          } catch (e) {
            var style = {}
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
        // not an insert that threw took effect. A failed removal leaves the
        // marker in place and the next attempt clears it.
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
  if (typeof doc.saveAndClose === 'function') doc.saveAndClose()
  console.log('[processLabelGroup] Processed', totalMessages, 'total messages')
  console.log(
    '[processLabelGroup] Completed processing for:',
    config.triggerLabel
  )
}

/**
 * Rewrites the marker line of a thread copy, e.g. from a READY id to the
 * finalised thread id.
 */
function renameThreadMarker(body, fromId, toId) {
  var from = THREAD_MARKER_PREFIX + fromId + ']'
  var n = body.getNumChildren()
  for (var i = 0; i < n; i++) {
    var child = body.getChild(i)
    if (child.getType() === DocumentApp.ElementType.PARAGRAPH) {
      var para = child.asParagraph()
      if (para.getText() === from) {
        para.setText(THREAD_MARKER_PREFIX + toId + ']')
      }
    }
  }
}

/**
 * Finds a file saved earlier under a timestamped name (name_HHmmss.ext) for the
 * same attachment name whose content matches the blob.
 */
function findRenamedCopy(folder, fileName, blob, folderIndex) {
  var extMatch = /(\.[\w\d_-]+)$/i.exec(fileName)
  var ext = extMatch ? extMatch[1] : ''
  var base = fileName.slice(0, fileName.length - ext.length)
  var escape = function (text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  var pattern = new RegExp('^' + escape(base) + '_\\d{6}' + escape(ext) + '$')
  var size = blob.getBytes().length
  var newHash = null
  var list = folderIndex && folderIndex.files
  if (!list) {
    list = []
    var iter = folder.getFiles()
    while (iter.hasNext()) list.push(iter.next())
    if (folderIndex) folderIndex.files = list
  }
  for (var i = 0; i < list.length; i++) {
    var file = list[i]
    if (!pattern.test(file.getName()) || file.getSize() !== size) continue
    if (newHash === null) newHash = getFileHash(blob)
    if (getFileHash(file.getBlob()) === newHash) return file
  }
  return null
}

/**
 * Helper function to remove quoted replies, specific line patterns, and footers.
 * NOTE: This implementation is duplicated from src/gas-utils.js. Both versions must be
 * kept in sync to prevent behavior divergence. The GAS-specific version exists because
 * Google Apps Script cannot import from src/gas-utils.js during deployment.
 * Tests for this function are in src/gmail-to-drive-by-labels/tests/gas-utils.test.js
 * and validate both implementations' behavior.
 */
function getCleanBody(text) {
  if (!text) return ''

  // 1. FIRST PASS: Cut off at headers or footers
  var headerPatterns = [
    /^[ \t ]*On[ \t ].+(?<=[ \t ])wrote:/m, // Gmail Reply Header
    /^[ \t ]*From:[ \t ].+(?<=[ \t ])Sent:[ \t ]+/m, // Outlook Reply Header
    /^[ \t ]*_{10,}[ \t ]*$/m, // Underscore Separators
    /confidentiality notice/im, // Legal Footer (Case Insensitive)
  ]

  var splitIndex = -1

  headerPatterns.forEach((pattern) => {
    var match = text.match(pattern)
    if (match) {
      var nlIndex = text.lastIndexOf('\n', match.index)
      var lineStart = nlIndex === -1 ? 0 : nlIndex + 1
      if (splitIndex === -1 || lineStart < splitIndex) {
        splitIndex = lineStart
      }
    }
  })

  var workingText = splitIndex !== -1 ? text.substring(0, splitIndex) : text

  // 2. SECOND PASS: Line Sweeper (Removes lines starting with > or <)
  var lines = workingText.split('\n')
  var cleanLines = lines.filter(function (line) {
    var trimmed = line.trim()
    // Returns FALSE (removes line) if it starts with > or <
    return !(trimmed.startsWith('>') || trimmed.startsWith('<'))
  })

  // 3. THIRD PASS: Normalize line breaks (collapse 3+ consecutive newlines to 2)
  // This preserves intentional paragraph spacing while preventing excessive blank lines
  var result = cleanLines.join('\n').trim()
  result = result.replace(/\n{3,}/g, '\n\n')

  return result
}

/**
 * Generates a SHA-256 hash (fingerprint) for a file blob.
 * Returns a string representing the binary content.
 */
function getFileHash(blob) {
  var digest = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    blob.getBytes()
  )
  return digest
    .map(function (byte) {
      return ('0' + (byte & 0xff).toString(16)).slice(-2)
    })
    .join('')
}

// Export functions for testing (Node.js only)
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    rebuildDoc,
    rebuildAllDocs,
    processLabelGroup,
    storeEmailsAndAttachments,
  }
}

// Export functions for testing (Node.js only)
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    rebuildDoc,
    rebuildAllDocs,
    processLabelGroup,
    storeEmailsAndAttachments,
  }
}
