/* istanbul ignore file */
/* sonar.javascript.skipCoverage */
// NOSONAR — GAS runtime entry point, not testable in Node.js environment
/**
 * Google Apps Script entry points for tag-based Gmail retention automation.
 * They delegate to tested functions in retention-logic.gs and safety.gs.
 * docs/adr/0002-adoption-safety-contract.md describes the safety settings.
 */

const retentionCodeContractVersion = 1

/**
 * Passes this project's services and settings to `action`. If files are missing
 * or from different versions it changes nothing (ADR 0002, decision 3).
 */
function withRetentionProject(action) {
  const versions = [
    typeof safetyContractVersion === 'undefined' ? null : safetyContractVersion,
    typeof retentionLogicContractVersion === 'undefined'
      ? null
      : retentionLogicContractVersion,
    // Only new and opted-in installs have safety-sheet.gs.
    typeof safetySheetContractVersion === 'undefined'
      ? retentionCodeContractVersion
      : safetySheetContractVersion,
  ]
  return versions.every((version) => version === retentionCodeContractVersion)
    ? action.call(null, {
        config: getRetentionConfig(),
        gmailApp: GmailApp,
        logger: Logger,
        classify: (rules) => classifyAndTagThreads(rules, GmailApp, Logger),
        execute: (rules) => executeRetentionRules(rules, GmailApp, Logger),
        services: { PropertiesService, ScriptApp, LockService, Logger },
        sheetServices:
          typeof safetySheetServices === 'undefined'
            ? null
            : safetySheetServices,
        startingSettings:
          typeof SAFETY_STARTING_SETTINGS === 'undefined'
            ? undefined
            : SAFETY_STARTING_SETTINGS,
      })
    : Logger.log(
        '[contract-mismatch] Stopped, nothing was changed: the files of this ' +
          'project are not from the same version. Replace code.gs, ' +
          'retention-logic.gs and safety.gs together, and safety-sheet.gs if ' +
          'you have it.'
      )
}

function runGmailRetentionAutomation() {
  Logger.log('Starting Gmail Tag-Based Retention Automation...')
  withRetentionProject((project) => runRetentionTool(project))
  Logger.log('Gmail Tag-Based Retention Automation cycle completed!')
}

/* istanbul ignore next */
function createHourlyTrigger() {
  withRetentionProject((project) => createRetentionTrigger(project))
}

/** Switches an existing install to the safe defaults: preview first. */
function optIn() {
  withRetentionProject((project) => safetyOptIn(retentionInstall(project)))
}

/** Stops the tool, also during a run, until resumeAll. */
function pauseAll() {
  withRetentionProject((project) => safetyPauseAll(retentionInstall(project)))
}

/** Starts the tool again after pauseAll, undoRun or uninstall. */
function resumeAll() {
  withRetentionProject((project) => safetyResumeAll(retentionInstall(project)))
}

/** Stops the tool for good. Labels, mail, settings and the Sheet stay. */
function uninstall() {
  withRetentionProject((project) => safetyUninstall(retentionInstall(project)))
}

/** Undoes one live run. Without an ID it reads SAFETY_UNDO_RUN_ID. */
function undoRun(runId) {
  withRetentionProject((project) => undoRetentionRun(project, runId))
}
