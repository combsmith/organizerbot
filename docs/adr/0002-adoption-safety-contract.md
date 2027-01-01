---
stepsCompleted: []
inputDocuments:
  - 'Discussion #788 (including the maintainer decisions of 2026-12-28)'
  - 'docs/architecture.md'
  - 'docs/adr/0001-domain-profile-registry.md'
  - 'src/gmail-ai-classifier/code.gs'
  - 'src/gmail-ai-classifier/config.gs'
  - 'src/drive-ai-ingester/code.gs'
  - 'src/drive-ai-ingester/config.gs'
  - 'src/gmail-retention-policy/retention-logic.gs'
  - 'src/gmail-retention-policy/config.gs'
  - 'deploy/index.html'
  - 'gas-installer/Code.gs'
workflowType: 'architecture'
project_name: 'OrganizerBot (combsmith/organizerbot)'
user_name: 'combsmith maintainers'
date: '2026-12-28'
---

# Architecture Decision Document: ADR 0002, safety contract for the three tools that change existing mail and files

- **Status:** Accepted (maintainer decisions of 2026-12-28 and 2026-12-29, see [Approval](#approval)). The review that merges the pull request approves the final text (issue #797, criterion 9).
- **Date:** 2026-12-28
- **Epic:** #796 · **Story:** #797
- **Source:** [Discussion #788](https://github.com/combsmith/organizerbot/discussions/788), including the maintainer decisions of 2026-12-28
- **Template:** `_bmad/bmm/workflows/3-solutioning/bmad-create-architecture/architecture-decision-template.md`

This ADR must be approved and merged before the shared safety code (#798, #799) and the tool changes (#800 to #803) start. It is documentation only and changes no code.

## Context

Three tools can archive, relabel, rename, move or trash things that already exist in an account:

| Tool                                            | Changes                         | Runs                                                   |
| :---------------------------------------------- | :------------------------------ | :----------------------------------------------------- |
| `gmail-ai-classifier` ("the classifier")        | Mail, plus attachments to Drive | Every 5 minutes, with a weekly purge and a daily audit |
| `drive-ai-ingester` ("the ingester")            | Drive files and folders         | Every 15 minutes                                       |
| `gmail-retention-policy` ("the retention tool") | Mail                            | Every hour                                             |

Some safety nets exist today:

- **Trash.** The tools never delete mail or files for good. They move them to Trash, where the owner can restore them for about 30 days, unless the Trash is emptied sooner. Trash does not reverse other changes: archiving, labels, renames and moves.
- **Dry run.** The ingester has one (`DRIVE_INGESTER_CLEANUP_DRY_RUN`), which writes its plan to the log and covers about 100 files. The classifier has dry runs for its manual audits (`runRealignmentAudit()`, `runDryRunAttachmentAudit()`), but not for its 5-minute run or its weekly purge. The retention tool has none.

What is missing is one preview that works the same way in all three tools, shared protection rules, and an undo for changes that Trash does not cover.

Two maintainer decisions constrain the fix:

- New installs get safe defaults.
- Existing installs keep today's behaviour after updating, unless their owner opts in.

Platform limits that shape the design:

- Script Properties hold 9 KB per value and 500 KB per project. The ingester's pending queue already uses up to 400 KB.
- A run may last 6 minutes. Triggers on a consumer account may run for 90 minutes a day in total.
- Gmail and Drive keep trashed items for about 30 days. The owner can restore them until then; after that they are deleted for good.
- The Apps Script API can write a project's files but not its Script Properties.
- All `.gs` files in a project share one global scope.

Two terms are used throughout. A **safe** install uses the new defaults. A **legacy** install behaves as the tool does today.

## Decisions

### 1. Settings

Settings are Script Properties with the same names in every tool. A setting's value is the first of these that is present:

1. the Script Property;
2. the starting settings file, if the setup page wrote one ([decision 4](#4-starting-settings-from-the-setup-page));
3. the default for the install, safe or legacy.

| Script Property           | Accepted values                                  | New install (safe) default                               | Existing install (legacy) when unset             | Classifier | Retention tool | Ingester |
| :------------------------ | :----------------------------------------------- | :------------------------------------------------------- | :----------------------------------------------- | :--------: | :------------: | :------: |
| `DRY_RUN`                 | `true`, `false`                                  | `true`                                                   | `false`                                          |    Yes     |      Yes       |   Yes    |
| `TRASH_ENABLED`           | `true`, `false`                                  | `false`                                                  | `true`                                           |    Yes     |      Yes       |   Yes    |
| `PROTECTED_SENDERS`       | List of addresses and domains                    | Empty                                                    | Empty                                            |    Yes     |      Yes       |    No    |
| `PROTECTED_LABELS`        | List of Gmail label names                        | Empty                                                    | Empty                                            |    Yes     |      Yes       |    No    |
| `RETENTION_PURGE_ENABLED` | `true`, `false`                                  | `false`                                                  | `true`                                           |    Yes     |       No       |    No    |
| `SAVE_ATTACHMENTS`        | `true`, `false`                                  | `true`                                                   | `true`                                           |    Yes     |       No       |    No    |
| `SCOPE_PRESET`            | `new-mail`, `test-label`, `custom`               | `new-mail`                                               | No preset: `UNPROCESSED_QUERY` or today's search |    Yes     |       No       |    No    |
| `SCOPE_TEST_LABEL`        | One Gmail label name; needed for `test-label`    | Empty                                                    | Empty                                            |    Yes     |       No       |    No    |
| `DRIVE_ROOT_FOLDER_ID`    | Folder ID (existing setting; the ingester scope) | None: the run does nothing until set                     | Top of My Drive, as today                        |     No     |       No       |   Yes    |
| `SAFETY_DEFAULTS`         | `safe`, `legacy`                                 | `safe`, saved by [detection](#2-new-or-existing-install) | `legacy`, saved by detection                     |    Yes     |      Yes       |   Yes    |

**Reading values**

- `true` and `false` ignore case and surrounding spaces. A blank value counts as unset.
- A value that is present but not accepted never falls back to a legacy default. The tool logs `[invalid-setting]` with the setting name and uses the cautious value: `DRY_RUN` on, `TRASH_ENABLED` off, `RETENTION_PURGE_ENABLED` off, `SAVE_ATTACHMENTS` off. An unknown `SCOPE_PRESET` processes nothing. An invalid `SAFETY_DEFAULTS` stops the run before it processes any item (decision 2).
- Lists are separated by commas. A value that starts with `[` is read as a JSON array, which allows a label name that contains a comma.
- If a list has an entry that cannot be read, the run archives and trashes nothing, and logs the entry. A protection rule that silently does nothing is worse than a stopped run.

**What each setting does**

- **`DRY_RUN`**: [decision 6](#6-dry-run).
- **`TRASH_ENABLED=false`**: a thread that would be trashed gets this tool's own hold label and otherwise stays where it is. The labels are `OrganizerBot/Review (classifier)` and `OrganizerBot/Review (retention)`, one per tool, so one tool never skips or releases what the other held back. A file that would be trashed moves to a folder named `OrganizerBot Review` directly under the ingester's root. The names are ones only these tools use, so an owner's own `Review` label or folder is never mistaken for them. Runs skip anything held back this way while `TRASH_ENABLED` is off. When the owner turns `TRASH_ENABLED` on, held-back items are evaluated again like any other item, and the hold is removed from those that are trashed or found to need no action. When the ingester holds a file, on any install, it first saves the ID of the file's current parent folder on the file as the property `ai_hold_parent`, and then moves the file. If the property cannot be saved, the file is not moved and the tool logs it. Releasing the hold on a file that needs no action moves it back to that folder and removes the property, but only if the file is still in `OrganizerBot Review`. If the property is missing, or the folder no longer exists or cannot be used, the file stays in `OrganizerBot Review` and the tool logs it. On a safe install, the journal row for a hold records the ID of the thread's newest message. While that row exists, a newer message ends the hold and the thread is evaluated as new. On a legacy install, or once the row has been pruned, the hold stays until the owner removes the label or turns `TRASH_ENABLED` on. This leaves mail in place.
- **`PROTECTED_SENDERS`**: compared with the `From` address of every message in the thread, ignoring case. A match blocks archive and trash for the whole thread, on every code path. The thread also does not get a hold label. Adding other labels is still allowed.
- **`PROTECTED_LABELS`**: matches the named label and labels nested under it, ignoring case. The label is never removed, and a thread carrying it is never archived or trashed. A name that matches no label is logged on each run.
- If a thread's senders or labels cannot be read, the thread counts as protected. On a `legacy` install this applies only when `PROTECTED_SENDERS` or `PROTECTED_LABELS` is set, so a legacy install with no protection lists behaves as it does today.
- **`RETENTION_PURGE_ENABLED`**: when off, `purgeExpiredEmailsByRetentionPolicy()` does nothing, even when run by hand or by an older trigger. When on, it still obeys `DRY_RUN`, `TRASH_ENABLED` and protection.
- **`SAVE_ATTACHMENTS=false`**: no code path saves an attachment to Drive.

**Do domains cover subdomains?** Yes. `example.com` or `@example.com` covers `user@example.com` and `user@mail.example.com`, but not `user@notexample.com`. An entry with text before the `@` matches that exact address only.

| Option                              | Assessment                                                                                                                                                                                             |
| :---------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Exact domain only                   | Precise, but banks and schools often send from subdomains. The owner would find out only after mail had been trashed.                                                                                  |
| **Domain and subdomains (chosen)**  | Can protect more than intended. That mistake leaves mail in place. The classifier's `matchesSenderDomain_` already works this way. The shared code reuses that logic and adds the `@example.com` form. |
| Require a wildcard, `*.example.com` | Clear to developers, but easy for others to leave out.                                                                                                                                                 |

**Scope preset and `UNPROCESSED_QUERY`**

- `new-mail` covers mail that arrived up to 7 days before the install first became safe, or later. `SAFETY_SCOPE_START` is saved once as that moment minus 7 days (the 7 days give the first preview something to show) and used as `after:<epoch seconds>`. If `SAFETY_SCOPE_START` is missing, a `safe` run saves it first (as above); a `legacy` run does not save it. The query is `after:<epoch> (label:<retry> OR (in:inbox -label:<processed>)) -label:<manual-review>`.
- `test-label` covers threads carrying `SCOPE_TEST_LABEL`. The query is `label:<test label> (label:<retry> OR -label:<processed>) -label:<manual-review>`. If that name is empty or no such label exists, nothing is processed.
- `custom` uses `UNPROCESSED_QUERY` exactly as written, with no conditions added. The `Processed`, retry and manual-review conditions are then the owner's to write. If it is empty, nothing is processed.
- In these queries `<processed>`, `<retry>` and `<manual-review>` are the configured names (by default `Processed`, `AI/Needs-Retry` and `AI/Manual-Review`), and `<test label>` is the value of `SCOPE_TEST_LABEL`. All four are quoted as `gmailLabelSearchTerm_` does today. A `Processed` thread is skipped by both presets unless it carries the retry label.
- **When both are set, `SCOPE_PRESET` wins**, and the tool logs that `UNPROCESSED_QUERY` is being ignored. `custom` is the only preset that reads it. On a safe install the default preset also wins, so an owner who wants their own query sets `SCOPE_PRESET=custom`.
- **Opting in uses `optIn()`.** The function saves `SCOPE_PRESET=custom` when a non-empty `UNPROCESSED_QUERY` exists and no `SCOPE_PRESET` is set, and then sets `SAFETY_DEFAULTS=safe` and the User Property `SAFETY_DEFAULTS_MIRROR` to `safe`, so clearing the Script Properties later cannot return the install to `legacy`. Both writes must succeed before `optIn()` reports success, and it takes the user lock for them (decision 2, mode writes). The owner's query keeps working. Only an install with neither gets `new-mail`. If the owner sets `SAFETY_DEFAULTS=safe` by hand instead, the previous rule applies: the default preset wins, and the log says that `UNPROCESSED_QUERY` is ignored and that `optIn()` would have kept it.
- The preset limits both searches in `processEmailsWithAiClassifier`, including the second one for unread inbox mail. It also limits the functions with built-in queries, `sweepAllUnreadInboxEmails` and `runMissedEmailsSweep`. A function run by hand with a query typed by the owner uses that query. The purge has its own query and its own switch.

| Option                                      | Assessment                                                                                                          |
| :------------------------------------------ | :------------------------------------------------------------------------------------------------------------------ |
| `UNPROCESSED_QUERY` wins                    | A query left over from an earlier setup could silently widen the scope to years of mail.                            |
| **Preset wins, `custom` opts out (chosen)** | One rule, and using a wide query takes a deliberate step.                                                           |
| Combine both                                | Narrowest result, but Gmail queries containing `OR` are easy to combine wrongly, and the result is hard to explain. |

The retention tool has no preset because each of its rules is already a search the owner writes. The ingester's equivalent is its root folder. On a safe install either `DRIVE_ROOT_FOLDER_ID` or `DRIVE_ROOT_FOLDER_NAME` counts as an explicit root, and the ID wins when both are set, as it does today. With neither, the run changes nothing and sends nothing to Gemini.

**Existing ingester settings**

- `DRIVE_INGESTER_CLEANUP_DRY_RUN` keeps its name and meaning. It can only add caution. `DRY_RUN=false` does not cancel it.
- On a legacy install it works exactly as it does today, writing to the log. On a safe install, setting it to `true` has the same effect as `DRY_RUN=true`.
- The dry run that #734 forces after a profile switch follows the same rule.
- `PROTECTED_DRIVE_FOLDERS` keeps its meaning: folders the ingester skips. It is the ingester's protection list, so `PROTECTED_SENDERS` and `PROTECTED_LABELS` do not apply there.
- `FAMILY_EMAILS` keeps its existing job: the classifier's family shield returns `Family/Correspondence`, `Primary`, `keep` for matching threads, so they stay in the inbox. It is not part of the safety contract and does not protect against trash or archive in other paths, so the safety implementation must keep that shield as it is.

**Behaviour with no setting of its own** follows `SAFETY_DEFAULTS`. Only safe installs get the journal and undo, the whole-thread age check in the retention tool, the classifier leaving every `Retention/*` label alone, and the separate purge trigger: on a safe install the purge has its own install function and `setupFiveMinuteTrigger()` creates no purge trigger. On a legacy install `setupFiveMinuteTrigger()` still creates the weekly purge trigger, as it does today.

**Options for names and storage**

| Option                                               | Assessment                                                                                                                         |
| :--------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------- |
| **Same Script Property names in each tool (chosen)** | One set of names to learn, and updating the code never overwrites them. Each tool is its own project, so equal names do not clash. |
| Names with a tool prefix                             | No clash even in a merged project, but three names for the same idea.                                                              |
| Values in `config.gs`                                | Pasting a new `config.gs` during an update would reset them.                                                                       |

### 2. New or existing install

**The rule.** Every public entry point, whether or not it changes anything (including reporting functions such as `auditEmailClassifications()`), first works out `SAFETY_DEFAULTS`, before it writes any property or creates or removes a trigger:

1. If `SAFETY_DEFAULTS` is set as a Script Property, use it. Look no further.
2. Otherwise, if the User Property mirror `SAFETY_DEFAULTS_MIRROR` holds a valid value, use it, whichever value it holds. Losing or blanking the Script Property must not change an install's mode, even when the starting settings file says otherwise (an owner who set the property to `legacy` on a setup-page project keeps `legacy`).
3. Otherwise, if the starting settings file sets it, use that value.
4. Otherwise (no mirror), if `SAFETY_SHEET_ID`, `SAFETY_SCOPE_START` or `SAFETY_DAILY_COUNTERS` exists, the install was safe before and the value is `safe`. `SAFETY_PAUSED` and `SAFETY_TRIGGER_SCHEDULES` prove nothing, because legacy installs write them too. `SAFETY_UNDO_RUN_ID` proves nothing either, because the owner types it in and can do that on a legacy install too.
5. Otherwise, for the retention tool only: if exactly one of "has its own trigger" and "has no `safetyContract` field" is true, stop, change nothing, log why and ask the owner to set `SAFETY_DEFAULTS` to `safe` or `legacy`. `pauseAll()` and `uninstall()` still work then (decision 7). A trigger with a missing field is both true and counts as `legacy`. No trigger and a field present is neither, and counts as `safe`.
6. Otherwise, if there is **any trace of earlier use**, the value is `legacy`.
7. Otherwise the value is `safe`.

Every run that resolves a valid value, including at step 1, updates the Script Property and the mirror when either differs. **An invalid `SAFETY_DEFAULTS` is never saved.** If the Script Property is present but not `safe` or `legacy` (for example `legcay`), that run logs `[invalid-setting]` and stops before it processes any item. It changes nothing in the account, counts nothing against the daily caps, and changes neither the Script Property nor the mirror. It also writes none of the properties that step 4 reads as proof of a safe install (`SAFETY_SCOPE_START`, `SAFETY_DAILY_COUNTERS`, `SAFETY_SHEET_ID`) and creates no Sheet, so a typo before the first resolved run cannot turn a legacy install `safe`. Correcting the value then restores the previous mode, and so does clearing it if a mode was saved before (case M). **The emergency stop still works.** `pauseAll()`, `uninstall()` and the stop functions do not process items, so they skip the mode check when the value is invalid: `pauseAll()` and `uninstall()` work as decision 7 describes, the stop functions remove triggers as they do today, and all of them save no mode and log `[invalid-setting]`. If there is no mirror, the log says to correct the value, not clear it, because the trigger trace is now gone. If a check throws or a save fails, the function stops, changes nothing and logs why. The next run tries again. The save happens **before anything else**, including creating or deleting a trigger. Settings are read once at the start of a run, so an edit in the middle of a run cannot mix modes. **Mode writes cannot interleave.** The detection save and `optIn()` each write the Script Property and the mirror under the user lock. The detection save re-reads `SAFETY_DEFAULTS` under that lock and writes only if the property is still what the run read (absent, or the same value). If `optIn()` or the owner wrote a different value in between, the save is dropped, the current run continues with the mode it read, and the next run resolves from the newer value, so a stale `legacy` never overwrites an opt-in.

**What counts as a trace**

| Trace                                         | Classifier                                                                                                                                                       | Retention tool                                                                                                                                                         | Ingester                                                                            |
| :-------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------- |
| A trigger for one of the tool's own functions | `processEmailsWithAiClassifier`, `purgeExpiredEmailsByRetentionPolicy`, `auditEmailClassifications`                                                              | `runGmailRetentionAutomation`                                                                                                                                          | `processDriveFilesWithAiIngester`                                                   |
| A property only the tool itself writes        | `GEMINI_BACKOFF_UNTIL`, `GEMINI_BACKOFF_FAILURES`, `SECONDARY_SWEEP_OFFSET`, `AUDIT_CLASSIFICATIONS_OFFSET`, `RETENTION_PURGE_OFFSET`, `GITHUB_SYNC_LAST_STATUS` | None                                                                                                                                                                   | Any name starting `DRIVE_INGESTER_PENDING_`, or `DRIVE_INGESTER_CONTINUATION_TOKEN` |
| A `config.gs` from before this contract       | Not used                                                                                                                                                         | `getRetentionConfig()` returns no `safetyContract` field. New copies return `safetyContract: 1`. It is read together with the trigger, as step 5 says (cases B and L). | Not used                                                                            |

Properties a person types in are **not** traces. `GEMINI_API_KEY`, `DRIVE_ROOT_FOLDER_ID`, `NOTE_LOG_SHARDING` and `CUSTOM_NOTE_PATHS` can all be set on a new install before its first run. This differs from the analyst's proposal on #788, which listed the last two.

The `config.gs` trace works for the retention tool because its rules live in that file. Editing `getRetentionConfig()` is a README setup step, so a missing `safetyContract` field can also come from a new owner pasting over it. When that field is the **only** evidence and there is no trigger, the run stops (step 5). The same happens for a `safetyContract: 1` file together with a trigger, which points to a new install whose owner added the trigger by hand. An owner who updates keeps their own `config.gs` and replaces the other files. The other two tools keep settings in Script Properties, so their `config.gs` is replaced on update and says nothing.

**Worked cases**

| #   | Case                                                                                                                    | What happens                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Result                                                     |
| :-- | :---------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------- |
| A   | Existing install with triggers, any tool                                                                                | The next triggered run finds its own trigger and saves `legacy`. Behaviour does not change.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `legacy`                                                   |
| B   | Existing retention tool run by hand: no trigger, no Script Properties                                                   | The owner updates the code and keeps their `config.gs`. It has no `safetyContract` field and there is no trigger, so step 5 stops the run and asks the owner to set `SAFETY_DEFAULTS`. With a trigger it saves `legacy`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | stops, or `legacy` with a trigger                          |
| C   | New install that has just created its own trigger                                                                       | The install function runs the rule first, finds no trace, saves `safe`, and then creates the trigger. Later runs stop at step 1 and never look at the trigger.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `safe`                                                     |
| D   | Existing install whose owner opts in                                                                                    | The owner adds `safety-sheet.gs` (and, for the retention tool and ingester, the safe manifest) and runs `optIn()`. From the next run every unset setting uses its safe default: dry run on, trash off, purge off, journal and undo on, the daily caps, whole-thread age check, and no purge trigger created by `setupFiveMinuteTrigger()`. Settings the owner had set keep their values. `optIn()` saves an existing `UNPROCESSED_QUERY` as `SCOPE_PRESET=custom`. An ingester with no root folder stops doing anything until one is set. The owner approves the new Sheets scope once. An old purge trigger still fires and does nothing. Setting the property back to `legacy` restores the old behaviour. | `safe`                                                     |
| E   | Existing install whose owner wants only protection                                                                      | The owner sets `PROTECTED_SENDERS` and nothing else. Protection applies and all else stays as it is today.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `legacy`                                                   |
| F   | New install from the setup page                                                                                         | The starting settings file says `safe`. No trace is consulted.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `safe`                                                     |
| G   | Existing install whose first act after updating is `pauseAll()`, `uninstall()` or a stop function                       | The rule runs before the triggers are deleted, so the evidence is still there (if `SAFETY_DEFAULTS` is invalid, these functions still work but save no mode; see decision 2).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `legacy`; or no mode saved if `SAFETY_DEFAULTS` is invalid |
| I   | Safe install whose owner clears Script Properties or blanks `SAFETY_DEFAULTS`, with its trigger still in place          | Step 2 finds the User Property mirror (or step 4 finds another safe-only property) and saves `safe` again. The trigger is not read as a trace.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `safe`                                                     |
| J   | First manual run of a reporting function such as `auditEmailClassifications()` on a new install                         | Detection runs first, before the function writes `AUDIT_CLASSIFICATIONS_OFFSET`, so that write is not read as a trace.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `safe`                                                     |
| K   | Owner opted in with `optIn()` (step 1), then clears all Script Properties; or a legacy install blanks `SAFETY_DEFAULTS` | The mirror was written by `optIn()`, or whenever a valid value was resolved, so step 2 returns the same value as before, `safe` or `legacy`. A legacy install's `SAFETY_TRIGGER_SCHEDULES` or `SAFETY_PAUSED` is not read as proof of `safe`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                | as before                                                  |
| L   | Retention install with `safetyContract: 1` and a trigger added by hand                                                  | Step 5 stops the run and asks for `SAFETY_DEFAULTS`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | stops                                                      |
| H   | Existing install with no trace: a classifier or ingester run only by hand                                               | Nothing separates it from a new install, so it is `safe`. Without `safety-sheet.gs` a safe run changes nothing, and a dry run plans nothing, so the install stops completely. The log says so, and names the file to add and the property that restores the old behaviour.                                                                                                                                                                                                                                                                                                                                                                                                                                   | `safe`                                                     |
| M   | Legacy install whose owner mistypes `SAFETY_DEFAULTS` as `legcay`                                                       | The run logs `[invalid-setting]` and stops before it processes any item. The Script Property is left as typed and the mirror still holds `legacy`. When the owner corrects the value, or clears it so that step 2 reads the mirror, the install is `legacy` again.                                                                                                                                                                                                                                                                                                                                                                                                                                           | none: the run stops                                        |

**Known gaps**

- **Case H breaks "existing installs do not change".** It affects only installs with no trigger and no saved state. The install stops completely, because the optional `safety-sheet.gs` is not there, so nothing is lost but the tool does nothing until the owner sets `SAFETY_DEFAULTS=legacy` or adds the file. The update steps in each README will tell owners who run a tool by hand to set `SAFETY_DEFAULTS=legacy` before updating.
- **A trigger added by hand in the Apps Script editor before any function has run** makes a new pasted install look like case A, so it would start live. For the retention tool, step 5 stops this case only when `config.gs` has `safetyContract: 1`; a new retention install with an old `config.gs` (no `safetyContract` field) and a hand-added trigger also starts live. For the other two tools it is documented, not prevented: the maintainer decided that an existing install with a trigger keeps today's behaviour, and no code can tell a hand-added trigger from an older one. Each README must carry a prominent warning to use the tool's install function. Setup-page installs are not affected. The maintainer accepted this on 2026-12-28 (see [Approval](#approval)).
- **A new project that is given an old retention `config.gs`** and has a trigger counts as existing. Without a trigger the run stops and asks (case B).
- **An old pasted `code.gs`.** A classifier, ingester or retention tool whose `code.gs` (or, for retention, `retention-logic.gs`) was not replaced does not call the new code, so it ignores `SAFETY_DEFAULTS=safe` and runs none of the new checks (detection, `DRY_RUN`, protection, caps); the retention tool can still trash mail. The maintainer accepted this on 2026-12-29 (see [Approval](#approval)). Only the manual pause-and-replace steps in the README protect it, so the README must tell owners to pause the tool and replace every file before relying on this contract.
- **Stopping a hand-run retention install** (case B, and case L) is itself an exception to "existing installs do not change". See the Approval list.

| Option                                                             | Assessment                                                                                                       |
| :----------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------- |
| "Has our trigger" means existing, checked on every run             | A new install turns legacy as soon as it installs its trigger. It also misses case B.                            |
| New installs must declare themselves; the rest are legacy          | Never changes an existing install, but a new user who misses the step gets live trashing with no preview.        |
| Look for the tool's labels in Gmail                                | Unreliable. The classifier and the retention tool both use `Retention/*`, and owners create such labels by hand. |
| **Look for traces once, save the result, otherwise safe (chosen)** | Correct for cases A to G. Where there is no evidence it errs towards changing nothing in the account.            |

### 3. Where the shared code lives

- The tested source is `src/safety/index.js`, with tests in `src/safety/tests/`.
- Each tool folder holds an exact copy named `safety.gs`: `src/gmail-ai-classifier/safety.gs`, `src/gmail-retention-policy/safety.gs` and `src/drive-ai-ingester/safety.gs`.
- One Jest test compares each copy with the source, byte for byte. The source ends with the usual `typeof module` guard, so nothing needs stripping. This is how `retention-logic.gs` works today.
- To update the copies, edit the source and copy it over all three. The test's failure message gives the command.
- The shared file takes Apps Script services as parameters and reads no globals. Its top-level names all start with `safety`, so they cannot clash with a tool's own.
- All `SpreadsheetApp` code and the Gmail advanced-service calls live in a second file, `safety-sheet.gs`, which is **not** kept in the tool folders. The source is `src/safety/sheet.js`, and exact copies sit in `src/safety/optional/<tool>/safety-sheet.gs`, covered by the same byte-for-byte test. Each folder `src/safety/optional/<tool>/` also holds the safe `appsscript.json` for tools that list scopes or services there (the ingester adds the Sheets scope; the retention tool enables Gmail v1). Nothing under `optional/` is picked up by `clasp push`, `gas-installer/`, or the retention tool's README file-list test, so an updating owner never gains the Sheets scope. The setup page adds these files to new projects. READMEs list them under "New install or opting in", never under "Updating". If a safe run finds `safety-sheet.gs` missing, it changes nothing and logs why.
- `pauseAll()`, `resumeAll()`, `uninstall()`, `optIn()` and `undoRun(runId)` are thin functions in each tool's `code.gs`. They pass in the services and the tool's own details, such as its trigger functions. `undoRun()` also has a no-argument form (decision 5).
- #798 adds the source, the three `safety.gs` copies and the `optional/` files, and lists `safety.gs` in each README (the retention tool's file-list test requires every shipped file to be listed there).

| Route to the project | How `safety.gs` arrives                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| :------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Paste                | One more file in the README's list of files to paste, for new installs and updates.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `clasp`              | Pushed with the rest of the tool's folder. The classifier's and ingester's `.claspignore` files do not exclude it. The retention tool has no `.claspignore`, so `clasp push` there also pushes `src/` and tests; #798 adds one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Setup page           | Uploaded with the tool's other files from `tools.json` (#804, #805), plus the `optional/` files for a new project. **Update** replaces every shipped code file already in the project (`code.gs`, `safety.gs`, and for the retention tool `retention-logic.gs`, which the version check below also requires; also an existing `safety-sheet.gs`, and any `config.gs` that ships logic rather than owner settings). It never overwrites the owner's settings (`safety-settings.gs`, and any `config.gs` that holds owner settings). Every shared safety file carries the contract version, so a mixed set stops at the check below. Update **adds `safety.gs` when the existing project lacks it**, because existing projects predate the file and today's `updateScript` only maps over files already in the project. It never adds `optional/` files. Today it replaces only `code.gs`. |
| `gas-installer/`     | It uploads every `.gs` file in a tool's folder, so the copy arrives without a change there. It does not offer the three tools today. It also uploads its own manifest without the advanced services the classifier and ingester need, so they must not be added to it as it stands.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

If `safety.gs` is missing from a project, the updated tool must fail before it changes anything. It must not carry on without protection.

Each tool's `code.gs` and `safety.gs`, the retention tool's `retention-logic.gs`, `safety-sheet.gs` (when present) and any `config.gs` that ships logic rather than owner settings carry a contract version constant. At the start of every entry point the tool compares them and, on a mismatch, stops before it changes anything and logs `[contract-mismatch]`. An old `code.gs` or `retention-logic.gs` ignores `SAFETY_DEFAULTS=safe` and would still trash mail, so a mixed set of files must never run.

The check only protects entry points that implement it. A safe install that receives a pre-contract `code.gs` or `retention-logic.gs` (a partial paste or a rollback) could run that code from an installed trigger without checking versions. Update and rollback steps in each README must therefore, on a safe install, run `pauseAll()` first, wait for any active run to finish (the execution log shows none in progress), replace all of the tool's files together, check that they are a matching set, and only then run `resumeAll()`. A legacy install that keeps its existing behaviour is not affected.

| Option                                         | Assessment                                                                                                                           |
| :--------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------- |
| Apps Script library                            | One copy, but it runs slower, adds a version to manage, and lets a change by the library's owner reach every install.                |
| Paste the code into each tool's `code.gs`      | No extra file, but up to six copies (`code.gs` and `src/index.js` in each tool), checked by no simple comparison.                    |
| One shared file fetched only by the setup page | No copies in the repo, but the paste, `clasp` and `gas-installer` routes would miss it.                                              |
| **Exact copy in each folder (chosen)**         | Works on every route with no build step, and a test catches drift. The cost is three copied files in each change to the safety code. |

### 4. Starting settings from the setup page

The page writes one extra file, `safety-settings.gs`, into a project it creates:

```js
var SAFETY_STARTING_SETTINGS = {
  SAFETY_DEFAULTS: 'safe',
  DRY_RUN: 'true',
  PROTECTED_SENDERS: 'school.example.com, friend@example.com',
}
```

- The page writes each value into the `.gs` file with `JSON.stringify`, never by string concatenation, so a quote or newline in an owner's input cannot break the file or run as code. It rejects a non-string value.
- Names and values are the same as the Script Properties in decision 1. Any other name is ignored, so a secret placed here has no effect. The page never asks for or writes the Gemini key.
- The tool reads this file on each run and does not copy it into Script Properties, except for the saved `SAFETY_DEFAULTS`. A later edit on the page therefore takes effect on the next run.
- A Script Property wins over the file. The page cannot see Script Properties, so its form must say that a property with the same name takes priority.
- The page writes `SAFETY_DEFAULTS: 'safe'` only when it creates the project. Updating or redeploying to an existing project keeps the file as it is. If an existing project has no such file, the page does not add `SAFETY_DEFAULTS`, and the detection rule decides.
- When the page writes the retention tool's `config.gs`, it includes `safetyContract: 1`.
- **`safety-settings.gs` must never be committed to a tool's folder.** Owners would paste it during an update, and `gas-installer/` would upload it. Either would turn an existing install into a safe one.

| Option                                            | Assessment                                                                                                              |
| :------------------------------------------------ | :---------------------------------------------------------------------------------------------------------------------- |
| Ask the user to type each Script Property         | Error-prone, and a skipped step is not noticed. Still needed for the Gemini key.                                        |
| Have the page run a function that sets them       | Needs an API-executable deployment in a standard Google Cloud project, and a page token with every scope the tool uses. |
| Put the settings in `config.gs`                   | Two of the three tools ship logic in that file, which an update must replace.                                           |
| Copy the file into Script Properties on first run | Later edits on the page would then be ignored.                                                                          |
| **Generated file, read on each run (chosen)**     | The page can already write and read project files. Settings survive updates and can be edited from the page.            |

### 5. Review Sheet and journal

**Storage.** Each install has one Google Sheet, named `OrganizerBot Review - <tool name>`. The tool creates it the first time it is needed and saves its ID in `SAFETY_SHEET_ID`. It belongs to the account owner and holds subjects, senders and file names. The tool never shares it.

| Tab       | Contents                                                                                                       | Limit                                |
| :-------- | :------------------------------------------------------------------------------------------------------------- | :----------------------------------- |
| `Plan`    | One row per item a dry run has looked at. A changed item updates its row.                                      | 10,000 rows                          |
| `Journal` | One row per item per live run, written before the change                                                       | 30 days; a full tab starts a new one |
| `Runs`    | One row per run that planned or changed something: run ID, time, function, mode, counts, Gemini requests, note | 30 days                              |

`Plan` and `Journal` have the same columns:

| #   | Column      | Contents                                                                                                                                                                          |
| :-- | :---------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Entry ID    | Unique ID of the row                                                                                                                                                              |
| 2   | Run ID      | The ID passed to `undoRun(runId)`                                                                                                                                                 |
| 3   | Time        | When the row was written (ISO 8601)                                                                                                                                               |
| 4   | Function    | The entry point that was running                                                                                                                                                  |
| 5   | Item type   | `thread`, `file` or `folder`                                                                                                                                                      |
| 6   | Item ID     | Gmail thread ID or Drive file ID                                                                                                                                                  |
| 7   | Link        | Opens the item                                                                                                                                                                    |
| 8   | Title       | Subject or file name                                                                                                                                                              |
| 9   | From        | Sender of the first message; empty for files                                                                                                                                      |
| 10  | Action      | What will change, in plain words, such as `Add label OrganizerBot/Review (classifier)`                                                                                            |
| 11  | Reason      | The rule, protection entry or AI result behind it                                                                                                                                 |
| 12  | Before      | Original state as JSON. Thread: label names, in inbox, in trash, unread, category tab. File: name, parent folder IDs, in trash, description, `ai_*` properties.                   |
| 13  | After       | Intended state, in the same form. For files this includes the description and `ai_*` values the tool writes, so undo can tell them from an owner edit.                            |
| 14  | Status      | `Plan`: `planned`, `no change`, `failed`, `out of date`. `Journal`: `pending`, `done`, `failed`, `undone`, `not undone`.                                                          |
| 15  | Note        | Error text, or why an item could not be undone                                                                                                                                    |
| 16  | Fingerprint | `Plan` only: used to skip unchanged items ([decision 6](#6-dry-run))                                                                                                              |
| 17  | AI result   | `Plan` only: the stored Gemini answer, so later runs recompute the action without a new request                                                                                   |
| 18  | Prior state | The original description and `ai_*` properties (files; the same values as in Before), and label state on every message (threads, read through Gmail v1), so undo can restore them |
| 19  | Rules hash  | `Plan` only: hash of the protection, trash, age and scope settings the row was computed with                                                                                      |

Subjects, senders and file names come from other people. They are written as plain text so that one starting with `=` cannot run as a formula. Undo reads the Entry ID, Run ID, Item type, Item ID, Before, After, Prior state and Status columns, and writes only Status and Note.

**Record first, then change**

1. Write the rows for a group of at most 50 items as `pending`, and call `SpreadsheetApp.flush()`.
2. Make the changes.
3. Set each row to `done` or `failed`.

If step 1 fails for any reason, the changes are not made. If a run dies between steps 2 and 3, the rows stay `pending`, and undo compares the item's real state with Before to see whether it changed. An item whose Before or Prior state does not fit in a cell (50,000 characters) is left alone.

**Existing Drive items.** On a safe install, every rename or move of an existing Drive file or folder (the classifier does both, as well as the ingester) gets its own row before the change. If it cannot be recorded, it is skipped.

**Size**

- At the start of a live run, the tool deletes every `Journal` row older than 30 days, row by row, found by Time, so subjects, senders and file names do not outlive the window even in a tab that also holds newer rows. Pruning runs only at the start of a live run, so a paused, uninstalled or dry-run install keeps its old rows until a live run happens. The owner can delete the Sheet at any time to remove them. A tab left with no rows is removed. That is also how long Gmail and Drive keep trash, so 30 days is the undo window for every kind of change.
- Rows newer than 30 days are never removed. When the current `Journal` tab reaches 50,000 rows, the tool starts a new tab (`Journal 2`, and so on) instead of stopping. Live runs stop only near Google's 10 million cell limit for a Sheet, and log the reason. A busy retention backlog (up to 50 threads per rule every hour) therefore never halts a tool for weeks.
- `Plan` rows are not removed by age, because that would send old items to Gemini again. When `Plan` is full, dry runs stop adding items and say so in the log. The owner can delete rows to preview those items again.

**Undo.** `undoRun(runId)` is started by the owner, works while `DRY_RUN` is on, and works after `uninstall()`.

- **No-argument form.** The editor's Run button passes no arguments, so `undoRun()` with none reads the run ID from the Script Property `SAFETY_UNDO_RUN_ID`. If that is unset, it logs the recent run IDs from `Runs` and changes nothing.
- It pauses the tool first. Otherwise the next trigger could repeat the same changes. The owner changes the settings and then runs `resumeAll()`. If the tool is meant to stay uninstalled, the owner skips `resumeAll()` after an undo, because it would recreate the triggers.
- It takes the script lock, waiting up to 30 seconds, and holds it for the whole undo, so no change can be in progress. If the lock is not available, undo changes nothing and says so.
- Runs are undone newest first. An item whose state differs from After is compared with later journal rows: if a later run changed it, that run must be undone first, which tells a later run's change from an owner edit. An item blocked by a later run stays `done`, with the blocking run ID in Note, and can be retried. `not undone` is only for owner edits and missing items.
- **Partial changes.** `failed` rows get the same field-by-field comparison, because an item can fail after some of its fields changed (for example the label was added and the trash call then failed). Undo compares each changed field separately (each label, inbox, trash, unread, category, name, parent folder, description, property), using Before and After for the expected values and Prior state for the original value to restore. A field is restored only when its current value equals After. A field whose value equals Before is already restored and is left alone. A field that equals neither is left alone and marked `not undone` with a reason in Note, and other fields of the same item are still handled. So if a retention run stopped after adding its label but before trashing, the label equals After and is removed, while an owner edit made after the crash is kept.
- It reverses only what the tool changed: labels (state recorded on every message of a thread), inbox, trash, unread and category state, file name and parent folder, and for files the description and `ai_*` properties. Restoring the description removes the `[AI_INDEXED]` tag, so the ingester processes the file again after `resumeAll()`. If the owner has changed that part of the item since, it is left alone and marked `not undone` with a reason. Undoing an ingester run also removes the file's `DRIVE_INGESTER_PENDING_*` entry, or it would be tagged again from the queue.
- Taking mail out of the trash uses the Gmail advanced service, because `GmailThread` has no documented untrash method. It is called from `safety-sheet.gs`, so existing installs never need it. #799 must confirm this in a live project.
- It never archives a protected thread.
- A second undo of the same run skips rows that are already `undone` or `not undone`, and retries rows that stayed `done`.
- It does not reverse GitHub notes, copies of attachments saved to Drive, or Gmail filters. `Runs` notes when a run did any of these.

**Overlapping runs.** Every entry point that changes items in the account takes the **script lock** first and holds it until its last status is written. `pauseAll()` is the exception: it changes only triggers and `SAFETY_PAUSED`, never journal rows or items, and must take effect while a run is active, so it does not wait for the script lock (decision 7). `resumeAll()` does not need to act on a run in progress, so it **does** take the script lock (waiting up to 30 seconds) and re-reads `SAFETY_PAUSED` once it holds it. If the lock is not available, it changes nothing and logs that it should be run again. `uninstall()` sets `SAFETY_PAUSED` without the lock, so that an active run stops, and then takes the script lock for a final sweep of the triggers (decision 7). A `resumeAll()` notes the time it was requested before it waits for the lock; once it holds the lock it also checks `SAFETY_UNINSTALLED_AT` and, if that is later than its request time, changes nothing and logs why. When `uninstall()` gets the script lock, it cannot overlap `resumeAll()`, and it cannot end with a trigger that `resumeAll()` created. If `uninstall()` cannot get the lock, this guarantee does not hold and the uninstall is not complete until a rerun succeeds under the lock (decision 7). `undoRun` keeps its own lock rule. The **user lock** is taken only for each single write to the Sheet and for each mode write (decision 2), and is released straight after it. Code never takes the script lock while holding the user lock. The classifier and the ingester already hold the script lock for a whole run. `purgeExpiredEmailsByRetentionPolicy()` and `reclassifyThreadsByQuery()` do not today, and must take it; `persistCanonicalAttachmentsToDrive` already does, and #799 must check that taking it again inside one run is safe. A purge that cannot get the script lock logs this and tries again on its next trigger. Sheet writes, status updates and pruning each take the user lock for that one write. Rows are found by Entry ID, never by a remembered row number. If the user lock is not available within 10 seconds, the write counts as failed and the change is not made.

The user lock separates runs by the same Google account. An install is expected to have one owner who creates its triggers.

**If the Sheet cannot be opened**, live runs make no changes and dry runs plan nothing. The tool does not create a replacement by itself, because the cause may be temporary. The owner deletes `SAFETY_SHEET_ID` to get a new Sheet.

**The ingester must skip review Sheets.** A new Sheet appears at the top of My Drive, which can be the ingester's own root. It skips its own Sheet by ID and any file whose name starts with `OrganizerBot Review - `.

**OAuth scopes**

| Tool           | Scopes today                                                                         | Gains                                                                                       |
| :------------- | :----------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------ |
| Classifier     | Worked out by Google from the code                                                   | `https://www.googleapis.com/auth/spreadsheets`, only in projects that add `safety-sheet.gs` |
| Retention tool | Worked out by Google from the code                                                   | `https://www.googleapis.com/auth/spreadsheets`, only in projects that add `safety-sheet.gs` |
| Ingester       | Listed in `appsscript.json`: Drive, Docs, email address, external requests, triggers | `https://www.googleapis.com/auth/spreadsheets`, added to that list only for safe installs   |
| Setup page     | Unchanged                                                                            | None                                                                                        |

**Existing installs gain no scope.** Google works out scopes from the code in the project. Because every `SpreadsheetApp` reference is in `safety-sheet.gs`, which lives outside the tool folders and only new or opting-in projects add, an existing project is unchanged and its triggers keep running. An owner who opts in adds the file (and the safe manifest) and approves the new scope once; each README's opt-in steps must say this. An ingester updated without its new manifest keeps its old scopes, which is enough for a legacy install. The ingester has one committed `appsscript.json`, which stays as it is; the safe one is a separate file. The retention tool's `appsscript.json` has empty `dependencies`, so its safe manifest enables Gmail v1. Label state per message is read through Gmail v1 on every live safe run, so a safe retention run without it changes nothing. A safe run with `safety-sheet.gs` missing changes nothing.

**Still needs a live test (#799, #800):** that a Sheet write is readable after `flush()`; what a triggered run does before the new scope is approved; and the Gmail untrash call.

| Option                                                                | Assessment                                                                                                                              |
| :-------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------- |
| Execution log                                                         | No new scope, but hard to find, and entries disappear after some days.                                                                  |
| Script Properties                                                     | No new scope, but 9 KB per value and 500 KB per project are too small, and the ingester already uses most of it.                        |
| Gmail labels and Drive file properties                                | Stored on the item, but writing them is itself a change, so they cannot be used for a preview.                                          |
| **One Sheet per install (chosen)**                                    | The owner can read, sort and filter it, and it holds both the preview and the journal. It costs one new scope, for safe installs only.  |
| Sheets API with the `drive` scope                                     | No new scope for the tool, but the code is more complex and the `drive` scope is broader than needed.                                   |
| `SpreadsheetApp` in the main files                                    | Simple, but every existing project gains the Sheets scope on update and its triggers can fail until re-approved.                        |
| **`SpreadsheetApp` only in a safe-only file (chosen)**                | Keeps "existing installs do not change" true for scopes.                                                                                |
| Lock: the script lock for each write                                  | Already held by the runs that would need it, so nested use must be tracked in each tool.                                                |
| Lock: the script lock for every whole run, no user lock               | Holds the Sheet for a whole run, so a purge that meets a long classifier run would wait or be skipped. Rejected for the journal itself. |
| **Lock: script lock for the run, user lock per Sheet write (chosen)** | Fixed order, so no deadlock. The script lock covers a run from `pending` to its last status, and the user lock is held briefly.         |

### 6. Dry run

While `DRY_RUN` is on, a run may write only:

- the review Sheet: creating it, and its `Plan` and `Runs` tabs;
- these Script Properties: `SAFETY_DEFAULTS`, the User Property `SAFETY_DEFAULTS_MIRROR`, `SAFETY_SHEET_ID`, `SAFETY_SCOPE_START`, `SAFETY_DRY_RUN_CURSOR`, `SAFETY_DAILY_COUNTERS`, and the existing `GEMINI_BACKOFF_UNTIL` and `GEMINI_BACKOFF_FAILURES`. The classifier's own `CacheService` entries (AI results and retry counts) are also allowed, because they expire and change nothing in the account.

It creates **no labels, no folders and no GitHub notes**. It also makes no Gmail filters, sends no email (including the classifier's audit digest), saves no attachments, sets no file descriptions or properties, marks nothing read, and moves nothing between tabs. The ingester's pending queue and saved position are left alone. This holds for every entry point and wins over options passed in code, such as `dryRun: false` in `sweepAllUnreadInboxEmails`. Install and lifecycle functions still create and remove triggers, and `undoRun` still works, because the owner runs those on purpose.

**A legacy install that sets a new setting without running `optIn()`.** `DRY_RUN=true` needs `safety-sheet.gs` for the `Plan` tab and the daily caps, and `SCOPE_PRESET=new-mail` needs `SAFETY_SCOPE_START`, which only `optIn()` and safe detection write. If the install is `legacy` and the safe-only parts are missing, the run changes nothing, sends nothing to Gemini and logs that `optIn()` is needed. No setting that works on a legacy install today is affected: `DRY_RUN` and `SCOPE_PRESET` are new names (the ingester's existing `DRIVE_INGESTER_CLEANUP_DRY_RUN` is a different property and keeps its meaning), and `TRASH_ENABLED`, `PROTECTED_SENDERS`, `PROTECTED_LABELS`, `RETENTION_PURGE_ENABLED` and `SAVE_ATTACHMENTS` need no safe-only part and apply on a legacy install as decision 1 describes.

If a rule depends on an earlier step, the plan works it out. The retention tool lists a thread it would label and then trash, even though the label was never added.

**Not sending the same item twice.** Each `Plan` row stores a fingerprint of everything that could change the answer:

- for a thread, its ID and the ID of its newest message;
- for a file, its ID, name, parent folder, and content checksum, or last-modified time where Drive gives no checksum;
- for both, a hash of the settings that shape what is **sent to Gemini**: model, prompt rules, taxonomy or domain profile, and tool version.

The fingerprint does not cover protection, trash, age or scope settings. The AI result is stored in column 17. On every dry run the action, protection, trash and age rules are recomputed from that stored result with no request, so a preview follows the owner's edits (for example adding a sender to `PROTECTED_SENDERS`) without sending everything to Gemini again. Each row stores a hash of those settings (column 19). When the hash of the current settings differs, the row shows as `out of date`, and each dry run refreshes `out of date` rows first, before any new item. These refreshes call no Gemini, but count as items looked at, so a full `Plan` can still take days to catch up; the Sheet says so while any row is out of date.

Before calling Gemini, a dry run looks the item up in `Plan`. If the fingerprint matches, the item is not sent. The run then moves on to later items instead of stopping at the first page, because a dry run adds no `Processed` label and the search keeps returning the same threads. Its position is kept in `SAFETY_DRY_RUN_CURSOR`, a JSON map keyed by entry point and search (for the retention tool, by rule). The same map is used for paging in live retention runs (#800 criterion 4). In a live run trashing a thread shifts the later results, so the position advances only past items that stay in the results, as the classifier's purge already does. An item that fails is tried in at most 3 runs, counted in its Note column, then left as `failed`.

**Limit.** One dry run makes at most **20 requests to Gemini**, counting retries and fallback models. The run ends when it reaches the limit. It looks at no more than 250 items. Items are counted when they are looked at, not when they are filed, which fixes the ingester bug where its 10-file limit never applies in a dry run. The retention tool makes no Gemini requests.

The limit is per run, so a large backlog is worked through over many runs. On a safe install each tool also has **daily caps**, counted in `SAFETY_DAILY_COUNTERS`: 200 Gemini requests, 2,000 items looked at, and 20 minutes of run time. The request and item caps apply to live runs as well as dry runs. The run-time cap applies to **dry runs only**: live runs have no time cap until the pilot (#810) has measured them, and Google's own limits still apply. The day resets at midnight in the script's time zone. A run records a claim of the full 6 minutes at its start and replaces it with the real time when it ends, so a run killed at 6 minutes counts as 6 minutes. A dry run does not start when less than 6 minutes of its daily allowance is left, because its claim would pass the cap. A run that meets a cap ends and logs it. Three tools at 20 minutes of dry runs use 60 of the 90 minutes a day, which leaves 30 for the owner's other scripts, as the Gmail read quota is shared too. The pilot (#810) should measure live run time, and decide whether a live cap is needed. Beyond these caps the ADR sets no total limit: changed items are sent again, so total requests follow the rate of change in the account, and unchanged items are skipped.

When the owner turns `DRY_RUN` off, live runs classify each item again and pay for one more request. The answer can differ from the plan. The journal records what was done.

| Option                                     | Assessment                                                                               |
| :----------------------------------------- | :--------------------------------------------------------------------------------------- |
| Label or tag the items already previewed   | Simple, but it is a change to the account.                                               |
| Keep seen IDs in Script Properties         | Competes with the ingester's queue for 500 KB.                                           |
| Apps Script cache                          | Entries last at most 6 hours, so items would be sent again several times a day.          |
| **Fingerprint in the `Plan` tab (chosen)** | No extra storage, and it notices a new reply, an edited file or a changed setting.       |
| Limit: 10 items per run                    | Matches today's live runs, but one item can cost several requests when models fail over. |
| **Limit: 20 requests per run (chosen)**    | Limits what is actually billed, and leaves room for about 10 items with one retry each.  |

### 7. Pause, resume and uninstall

All three work on safe and legacy installs. They run the detection rule first (case G). If `SAFETY_DEFAULTS` is invalid, or step 5 of the detection rule stops the retention tool (cases B and L), `pauseAll()` and `uninstall()` still work and `resumeAll()` stops (decision 2). In both cases they save no mode. After a step 5 stop they also log that the owner must set `SAFETY_DEFAULTS` before using the tool again, because the trigger they remove was part of the evidence. If the owner of a case L install sets nothing, a later run finds no trigger and resolves to `safe`, the cautious mode. They touch only triggers whose function is listed for that tool in [decision 2](#2-new-or-existing-install). Other triggers in the project are left alone.

| Function      | Removes                                                                                                                                                                     | Leaves in place                                                                                                                                                                                                                                            |
| :------------ | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pauseAll()`  | The tool's own triggers, after saving their names in `SAFETY_PAUSED`                                                                                                        | Everything else                                                                                                                                                                                                                                            |
| `resumeAll()` | `SAFETY_PAUSED`, after creating the triggers it names, all under the script lock. Creates nothing if the tool is not paused, or if an uninstall finished after the request. | Everything else                                                                                                                                                                                                                                            |
| `uninstall()` | The tool's own triggers, `SAFETY_TRIGGER_SCHEDULES` and `SAFETY_DRY_RUN_CURSOR`                                                                                             | `SAFETY_PAUSED` (left set), `SAFETY_UNINSTALLED_AT`, the project and its code, settings and keys (including `GEMINI_API_KEY` and `GITHUB_PAT`), `SAFETY_DEFAULTS`, the review Sheet, the ingester's pending queue, and all labels, folders, mail and files |

- `pauseAll()` does not wait for the script lock, because a run holds it for its whole length and the flag must reach that run. One Script Properties write publishes the flag, and it happens before any trigger is removed.
- `SAFETY_PAUSED` is saved before any trigger is removed. While it exists, a run already in progress stops before its next item, and running a tool by hand changes nothing. `undoRun` still works.
- **Queued runs.** Holding the script lock shows that no run is active, not that none is waiting for it. Every entry point that changes items therefore checks `SAFETY_PAUSED` again **after it acquires the script lock and before its first change**, and stops if it is set.
- `uninstall()` must also stop a run that is already active. It sets `SAFETY_PAUSED` first (keeping any names already saved there, and saving the trigger names if none are), then removes the triggers. It then takes the script lock (waiting up to 30 seconds) and, under it, removes any trigger a concurrent `resumeAll()` created, deletes `SAFETY_TRIGGER_SCHEDULES` and `SAFETY_DRY_RUN_CURSOR`, writes the time to `SAFETY_UNINSTALLED_AT`, and makes sure `SAFETY_PAUSED` is set. A `resumeAll()` that was already waiting for the lock before the uninstall finished then finds `SAFETY_UNINSTALLED_AT` later than its request time and does nothing; a `resumeAll()` the owner starts after the uninstall is a new request and works as described below. **It leaves `SAFETY_PAUSED` set**, so a run that was queued for the lock stops at the check above instead of changing items. Install functions clear the flag and `SAFETY_UNINSTALLED_AT`, so setting the tool up again still works. `resumeAll()` after `uninstall()` restores the saved triggers, which is a deliberate owner action. If `uninstall()` cannot get the lock, it sets the flag and removes the triggers once more without the lock, and logs that it must be run again. A `resumeAll()` that held the lock may have recreated triggers and cleared the flag before that, so the flag and trigger removal stand only after that final sweep. A pause always wins over a resume that was requested before it. `pauseAll()` saves its request time in `SAFETY_PAUSE_REQUESTED_AT`. A `resumeAll()` that finds a later pause removes the triggers it created, leaves the tool paused with its trigger names saved, and logs why.
- A second `pauseAll()` keeps the saved names. Running a tool's install function clears the pause.
- Apps Script does not let code read a trigger's schedule. Install functions therefore save it in `SAFETY_TRIGGER_SCHEDULES`. A trigger made before this contract comes back on the tool's normal schedule, so a 4-hourly classifier audit becomes daily. `resumeAll()` logs the schedules it used.
- `uninstall()` keeps `SAFETY_DEFAULTS`, so an existing install that is set up again stays legacy. It keeps the Sheet so that `undoRun` still works, and keeps `SAFETY_PAUSED`. It logs what is left and how to remove it: delete the keys, the Sheet and the project by hand.
- The classifier's `stopAllTriggers()` removes every trigger in the project. It stays for existing users, and the new functions do not use it.

| Option                                                   | Assessment                                                                                                        |
| :------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------- |
| Pause with a flag only, keeping triggers                 | Schedules are kept exactly, but the triggers keep firing and use up daily runtime.                                |
| **Pause by removing triggers, plus a flag (chosen)**     | Nothing fires, and the flag also stops a run in progress. The cost is that some older schedules return to normal. |
| Uninstall also deletes settings, labels and the Sheet    | Cleaner, but it removes the only way to undo, and labels may since have been used by the owner.                   |
| **Uninstall stops the tool and keeps the rest (chosen)** | Nothing the owner may want is lost. Leftovers are listed.                                                         |

## Properties added by this contract

Besides the settings in decision 1, the shared code uses these. It writes all of them except `SAFETY_UNDO_RUN_ID`, which the owner types in. All are small, so they fit beside the ingester's queue.

| Script Property                          | Purpose                                                                                 |
| :--------------------------------------- | :-------------------------------------------------------------------------------------- |
| `SAFETY_SCOPE_START`                     | Start time for the `new-mail` preset                                                    |
| `SAFETY_SHEET_ID`                        | ID of the review Sheet                                                                  |
| `SAFETY_DRY_RUN_CURSOR`                  | Where the next dry run continues                                                        |
| `SAFETY_PAUSED`                          | Trigger functions to restore; its presence means the tool is paused                     |
| `SAFETY_PAUSE_REQUESTED_AT`              | When `pauseAll()` was last requested; a `resumeAll()` requested earlier gives way to it |
| `SAFETY_TRIGGER_SCHEDULES`               | Schedule used for each of the tool's triggers                                           |
| `SAFETY_DAILY_COUNTERS`                  | Gemini requests, items and run time used today                                          |
| `SAFETY_UNINSTALLED_AT`                  | When `uninstall()` finished its final sweep; a queued `resumeAll()` checks it           |
| `SAFETY_UNDO_RUN_ID`                     | Run ID read by the no-argument `undoRun()`                                              |
| `SAFETY_DEFAULTS_MIRROR` (User Property) | Copy of `SAFETY_DEFAULTS` that survives a Script Property reset; a dry run may write it |

## Consequences

- The three tools can be changed in parallel, because names, defaults, columns and rules are fixed here.
- A new install changes nothing in the account until its owner turns `DRY_RUN` off (except a new pasted install with a hand-added trigger, which starts live; see Known gaps), and trashes nothing until they also turn `TRASH_ENABLED` on.
- Existing installs stay as exposed as they are today until their owners opt in. Each README should explain how.
- Undo (`undoRun()`) works only on safe installs, and only for 30 days. On every install, the owner can still restore trashed mail and files from Trash by hand for about 30 days.
- Each live change on a safe install costs extra time for Sheet writes, which counts towards the 90 minutes a day of trigger runtime. The pilot (#810) should measure it.
- The Google behaviour described here comes from its documentation and has not been tried in a live project. #799 should confirm in one that a write is readable after `flush()`, and #800 what a triggered run does before the new scope is approved.

## Out of scope

- The bot path (`healthCheck()`, `INSTALL-FOR-AGENTS.md`), the weekly digest, the filter overlap check, the source hash and the consent check, which epic #796 leaves out.
- The format of `tools.json` (#804).

## Approval

The maintainer approved these decisions on 2026-12-28.

- [x] **1. Settings:** names, defaults and the scope preset. Domains cover subdomains, and `SCOPE_PRESET` wins over `UNPROCESSED_QUERY`.
- [x] **2. Detection:** look for traces once, save the result, and treat an install with no trace as new. On 2026-12-29 the maintainer also approved that a run with an invalid `SAFETY_DEFAULTS` stops before it processes any item, that the emergency stop still works then, that `optIn()` writes the mirror, and that mode writes take the user lock.
- [x] **3. Code location:** `src/safety/index.js`, with an exact copy named `safety.gs` in each tool folder.
- [x] **4. Setup page:** a generated `safety-settings.gs`, with Script Properties taking priority.
- [x] **5. Review Sheet and journal:** one Sheet per install, 30 days, 50,000 journal rows per tab.
- [x] **6. Dry run:** the list of allowed writes, at most 20 Gemini requests per run, the daily caps (200 requests, 2,000 items; the 20-minute run-time cap applies to dry runs only until #810 has measured live use). On 2026-12-31 the maintainer also approved that a dry run does not start when less than 6 minutes of its daily allowance is left.
- [x] **7. Lifecycle:** what `pauseAll()`, `resumeAll()` and `uninstall()` remove and leave. On 2026-12-29 the maintainer also approved that `uninstall()` leaves `SAFETY_PAUSED` set. On 2026-12-29 the maintainer also approved that `SAFETY_UNINSTALLED_AT` stops a `resumeAll()` that was requested before an uninstall. On 2026-12-31 the maintainer also approved that `pauseAll()` and `uninstall()` still work when step 5 stops the retention tool. On 2027-01-01 the maintainer also approved that a pause always wins over a resume that was requested before it.

Five points are exceptions to "existing installs do not change" and need a clear yes or no:

- [x] **Case H:** an existing classifier or ingester install with no trigger and no saved state becomes `safe` after updating, and so stops completely until its owner adds `safety-sheet.gs` or sets `SAFETY_DEFAULTS=legacy`.
- [x] **Hand-run retention install (cases B and L):** the run stops and asks for `SAFETY_DEFAULTS` when the trigger and the `safetyContract` field disagree.
- [x] **Hand-added trigger:** a new pasted classifier or ingester install whose owner adds a trigger by hand before any function has run is read as existing and starts live. The READMEs must carry a prominent warning to use the install function. This includes a new retention install with an old `config.gs` and a hand-added trigger, which also starts live.
- [x] **Old pasted `code.gs`:** a classifier, ingester or retention install that keeps a pre-contract `code.gs` or `retention-logic.gs` ignores `SAFETY_DEFAULTS=safe` and runs none of the new checks. Accepted by the maintainer on 2026-12-29. The READMEs must tell owners to pause the tool and replace all its files together. See Known gaps.
- [x] **Safe-only sheet file:** all `SpreadsheetApp` code lives in `safety-sheet.gs` under `src/safety/optional/`, which only new and opting-in projects add, so existing installs gain no scope.
