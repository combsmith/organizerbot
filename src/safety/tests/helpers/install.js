const {
  createPropertyStore,
  createScriptApp,
  createLockService,
} = require('../../../../test-utils/mocks')

/** Tool details as ADR 0002 decisions 1 and 2 list them. */
const TOOLS = {
  classifier: {
    name: 'classifier',
    triggers: {
      processEmailsWithAiClassifier: { everyMinutes: 5 },
      purgeExpiredEmailsByRetentionPolicy: { onWeekDay: 'SUNDAY', atHour: 1 },
      auditEmailClassifications: { everyDays: 1, atHour: 6 },
    },
    traceProperties: [
      'GEMINI_BACKOFF_UNTIL',
      'GEMINI_BACKOFF_FAILURES',
      'SECONDARY_SWEEP_OFFSET',
      'AUDIT_CLASSIFICATIONS_OFFSET',
      'RETENTION_PURGE_OFFSET',
      'GITHUB_SYNC_LAST_STATUS',
    ],
    tracePropertyPrefixes: [],
    settings: [
      'DRY_RUN',
      'TRASH_ENABLED',
      'PROTECTED_SENDERS',
      'PROTECTED_LABELS',
      'RETENTION_PURGE_ENABLED',
      'SAVE_ATTACHMENTS',
      'SCOPE_PRESET',
      'SCOPE_TEST_LABEL',
    ],
  },
  retention: {
    name: 'retention',
    triggers: { runGmailRetentionAutomation: { everyHours: 1 } },
    traceProperties: [],
    tracePropertyPrefixes: [],
    checksConfigContract: true,
    settings: [
      'DRY_RUN',
      'TRASH_ENABLED',
      'PROTECTED_SENDERS',
      'PROTECTED_LABELS',
    ],
  },
  ingester: {
    name: 'ingester',
    triggers: { processDriveFilesWithAiIngester: { everyMinutes: 15 } },
    traceProperties: ['DRIVE_INGESTER_CONTINUATION_TOKEN'],
    tracePropertyPrefixes: ['DRIVE_INGESTER_PENDING_'],
    settings: ['DRY_RUN', 'TRASH_ENABLED', 'DRIVE_ROOT_FOLDER_ID'],
  },
}

/** One Apps Script project: its properties, triggers, locks and log. */
function createInstall(
  toolName,
  {
    properties = {},
    userProperties = {},
    triggers = [],
    startingSettings,
    config,
  } = {}
) {
  const script = createPropertyStore(properties)
  const user = createPropertyStore(userProperties)
  const scriptApp = createScriptApp(triggers)
  const lockService = createLockService()
  const logs = []
  return {
    tool: TOOLS[toolName],
    startingSettings,
    // An up-to-date config.gs unless the test says otherwise.
    config: config || (toolName === 'retention' ? { safetyContract: 1 } : null),
    services: {
      PropertiesService: {
        getScriptProperties: () => script,
        getUserProperties: () => user,
      },
      ScriptApp: scriptApp,
      LockService: lockService,
      Logger: { log: (message) => logs.push(message) },
    },
    // Shortcuts for assertions; the shared code never reads these.
    script,
    user,
    scriptApp,
    scriptLock: lockService.__script,
    userLock: lockService.__user,
    logs,
    logText: () => logs.join('\n'),
  }
}

module.exports = { TOOLS, createInstall }
