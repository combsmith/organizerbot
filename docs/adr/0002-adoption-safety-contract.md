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

- **Status:** Proposed. Not in force until the maintainer approves it (see [Approval](#approval)).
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

They share no way to preview, protect or undo. Two maintainer decisions constrain the fix:

- New installs get safe defaults.
- Existing installs keep today's behaviour after updating, unless their owner opts in.

Platform limits that shape the design:

- Script Properties hold 9 KB per value and 500 KB per project. The ingester's pending queue already uses up to 400 KB.
- A run may last 6 minutes. Triggers on a consumer account may run for 90 minutes a day in total.
- Gmail and Drive delete trashed items for good after about 30 days.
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
- A value that is present but not accepted never falls back to a legacy default. The tool logs `[invalid-setting]` with the setting name and uses the cautious value: `DRY_RUN` on, `TRASH_ENABLED` off, `RETENTION_PURGE_ENABLED` off, `SAVE_ATTACHMENTS` off, `SAFETY_DEFAULTS` `safe`. An unknown `SCOPE_PRESET` processes nothing.
- Lists are separated by commas. A value that starts with `[` is read as a JSON array, which allows a label name that contains a comma.
- If a list has an entry that cannot be read, the run archives and trashes nothing, and logs the entry. A protection rule that silently does nothing is worse than a stopped run.

**What each setting does**

- **`DRY_RUN`**: [decision 6](#6-dry-run).
- **`TRASH_ENABLED=false`**: a thread that would be trashed gets the label `Review` and otherwise stays where it is. A file that would be trashed moves to a folder named `Review` directly under the ingester's root. Later runs skip anything in either place.
- **`PROTECTED_SENDERS`**: compared with the `From` address of every message in the thread, ignoring case. A match blocks archive and trash for the whole thread, on every code path. The thread also does not get the `Review` label. Adding other labels is still allowed.
- **`PROTECTED_LABELS`**: matches the named label and labels nested under it, ignoring case. The label is never removed, and a thread carrying it is never archived or trashed. A name that matches no label is logged on each run.
- If a thread's senders or labels cannot be read, the thread counts as protected.
- **`RETENTION_PURGE_ENABLED`**: when off, `purgeExpiredEmailsByRetentionPolicy()` does nothing, even when run by hand or by an older trigger. When on, it still obeys `DRY_RUN`, `TRASH_ENABLED` and protection.
- **`SAVE_ATTACHMENTS=false`**: no code path saves an attachment to Drive.

**Do domains cover subdomains?** Yes. `example.com` or `@example.com` covers `user@example.com` and `user@mail.example.com`, but not `user@notexample.com`. An entry with text before the `@` matches that exact address only.

| Option                              | Assessment                                                                                                                                                                                             |
| :---------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Exact domain only                   | Precise, but banks and schools often send from subdomains. The owner would find out only after mail had been trashed.                                                                                  |
| **Domain and subdomains (chosen)**  | Can protect more than intended. That mistake leaves mail in place. The classifier's `matchesSenderDomain_` already works this way. The shared code reuses that logic and adds the `@example.com` form. |
| Require a wildcard, `*.example.com` | Clear to developers, but easy for others to leave out.                                                                                                                                                 |

**Scope preset and `UNPROCESSED_QUERY`**

- `new-mail` covers inbox mail that arrived up to 7 days before the install first became safe, or later. The start time is saved once in `SAFETY_SCOPE_START` and used as `after:<epoch seconds>`. The 7 days give the first preview something to show.
- `test-label` covers threads carrying `SCOPE_TEST_LABEL`. If that name is empty or no such label exists, nothing is processed.
- `custom` uses `UNPROCESSED_QUERY`. If that is empty, nothing is processed.
- **When both are set, `SCOPE_PRESET` wins**, and the tool logs that `UNPROCESSED_QUERY` is being ignored. `custom` is the only preset that reads it. On a safe install the default preset also wins, so an owner who wants their own query sets `SCOPE_PRESET=custom`.
- The preset limits both searches in `processEmailsWithAiClassifier`, including the second one for unread inbox mail. A function run by hand with a query typed by the owner uses that query. The purge has its own query and its own switch.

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
- `FAMILY_EMAILS` still only steers the classifier's labelling. It protects nothing.

**Behaviour with no setting of its own** follows `SAFETY_DEFAULTS`. Only safe installs get the journal and undo, the whole-thread age check in the retention tool, the classifier leaving every `Retention/*` label alone, and the separate purge trigger.

**Options for names and storage**

| Option                                               | Assessment                                                                                                                         |
| :--------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------- |
| **Same Script Property names in each tool (chosen)** | One set of names to learn, and updating the code never overwrites them. Each tool is its own project, so equal names do not clash. |
| Names with a tool prefix                             | No clash even in a merged project, but three names for the same idea.                                                              |
| Values in `config.gs`                                | Pasting a new `config.gs` during an update would reset them.                                                                       |

### 2. New or existing install

**The rule.** Every function that changes something, or that creates or removes a trigger, first works out `SAFETY_DEFAULTS`:

1. If `SAFETY_DEFAULTS` is set as a Script Property, use it. Look no further.
2. Otherwise, if the starting settings file sets it, use that value.
3. Otherwise, if there is **any trace of earlier use**, the value is `legacy`.
4. Otherwise the value is `safe`.

The result of steps 2 to 4 is saved to the Script Property **before anything else happens**, including creating or deleting a trigger. If a check throws or the save fails, the function stops, changes nothing and logs why. The next run tries again.

**What counts as a trace**

| Trace                                         | Classifier                                                                                                                                                       | Retention tool                                                                                   | Ingester                                                                            |
| :-------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------- |
| A trigger for one of the tool's own functions | `processEmailsWithAiClassifier`, `purgeExpiredEmailsByRetentionPolicy`, `auditEmailClassifications`                                                              | `runGmailRetentionAutomation`                                                                    | `processDriveFilesWithAiIngester`                                                   |
| A property only the tool itself writes        | `GEMINI_BACKOFF_UNTIL`, `GEMINI_BACKOFF_FAILURES`, `SECONDARY_SWEEP_OFFSET`, `AUDIT_CLASSIFICATIONS_OFFSET`, `RETENTION_PURGE_OFFSET`, `GITHUB_SYNC_LAST_STATUS` | None                                                                                             | Any name starting `DRIVE_INGESTER_PENDING_`, or `DRIVE_INGESTER_CONTINUATION_TOKEN` |
| A `config.gs` from before this contract       | Not used                                                                                                                                                         | `getRetentionConfig()` returns no `safetyContract` field. New copies return `safetyContract: 1`. | Not used                                                                            |

Properties a person types in are **not** traces. `GEMINI_API_KEY`, `DRIVE_ROOT_FOLDER_ID`, `NOTE_LOG_SHARDING` and `CUSTOM_NOTE_PATHS` can all be set on a new install before its first run. This differs from the analyst's proposal on #788, which listed the last two.

The `config.gs` trace works for the retention tool because its rules live in that file. An owner who updates keeps their own `config.gs` and replaces the other files. The other two tools keep settings in Script Properties, so their `config.gs` is replaced on update and says nothing.

**Worked cases**

| #   | Case                                                                                                                                                     | What happens                                                                                                                                                                                                                                                                                             | Result   |
| :-- | :------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------- |
| A   | Existing install with triggers, any tool                                                                                                                 | The next triggered run finds its own trigger and saves `legacy`. Behaviour does not change.                                                                                                                                                                                                              | `legacy` |
| B   | Existing retention tool run by hand: no trigger, no Script Properties                                                                                    | The owner updates the code and keeps their `config.gs`. It has no `safetyContract` field, so the next run saves `legacy`.                                                                                                                                                                                | `legacy` |
| C   | New install that has just created its own trigger                                                                                                        | The install function runs the rule first, finds no trace, saves `safe`, and then creates the trigger. Later runs stop at step 1 and never look at the trigger.                                                                                                                                           | `safe`   |
| D   | Existing install whose owner opts in                                                                                                                     | The owner sets `SAFETY_DEFAULTS=safe`. From the next run every unset setting uses its safe default: dry run on, trash off, purge off. Settings the owner had set keep their values. An old purge trigger still fires and does nothing. Setting the property back to `legacy` restores the old behaviour. | `safe`   |
| E   | Existing install whose owner wants only protection                                                                                                       | The owner sets `PROTECTED_SENDERS` and nothing else. Protection applies and all else stays as it is today.                                                                                                                                                                                               | `legacy` |
| F   | New install from the setup page                                                                                                                          | The starting settings file says `safe`. No trace is consulted.                                                                                                                                                                                                                                           | `safe`   |
| G   | Existing install whose first act after updating is `pauseAll()`, `uninstall()` or a stop function                                                        | The rule runs before the triggers are deleted, so the evidence is still there.                                                                                                                                                                                                                           | `legacy` |
| H   | Existing install with no trace: a classifier or ingester run only by hand, or a retention tool whose `config.gs` was replaced or merged with the new one | Nothing separates it from a new install, so it gets the safe defaults. The log says so and names the property that restores the old behaviour.                                                                                                                                                           | `safe`   |

**Known gaps**

- **Case H breaks "existing installs do not change".** It affects only installs with no trigger and no saved state. The change is a dry run instead of a live one, so nothing is lost. The update steps in each README will tell owners who run a tool by hand to set `SAFETY_DEFAULTS=legacy` before updating.
- **A trigger added by hand in the Apps Script editor before any function has run** makes a new pasted install look like case A, so it would start live. Each README must say to use the tool's install function. Setup-page installs are not affected.
- **A new project that is given an old retention `config.gs`** counts as existing.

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
- `pauseAll()`, `resumeAll()`, `uninstall()` and `undoRun(runId)` are thin functions in each tool's `code.gs`. They pass in the services and the tool's own details, such as its trigger functions.
- #798 adds the source and the three copies, and lists the new file in the retention tool's README, because an existing test requires every shipped file to be listed there.

| Route to the project | How `safety.gs` arrives                                                                                                                                                                                                                                                             |
| :------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Paste                | One more file in the README's list of files to paste, for new installs and updates.                                                                                                                                                                                                 |
| `clasp`              | Pushed with the rest of the tool's folder. The current `.claspignore` files do not exclude it.                                                                                                                                                                                      |
| Setup page           | Uploaded with the tool's other files from `tools.json` (#804, #805). **Update** must replace `safety.gs` together with `code.gs`. Today it replaces only `code.gs`.                                                                                                                 |
| `gas-installer/`     | It uploads every `.gs` file in a tool's folder, so the copy arrives without a change there. It does not offer the three tools today. It also uploads its own manifest without the advanced services the classifier and ingester need, so they must not be added to it as it stands. |

If `safety.gs` is missing from a project, the updated tool must fail before it changes anything. It must not carry on without protection.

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

| Tab       | Contents                                                                                                       | Limit                            |
| :-------- | :------------------------------------------------------------------------------------------------------------- | :------------------------------- |
| `Plan`    | One row per item a dry run has looked at. A changed item updates its row.                                      | 10,000 rows                      |
| `Journal` | One row per item per live run, written before the change                                                       | 30 days, and at most 50,000 rows |
| `Runs`    | One row per run that planned or changed something: run ID, time, function, mode, counts, Gemini requests, note | 30 days                          |

`Plan` and `Journal` have the same columns:

| #   | Column      | Contents                                                                                                                        |
| :-- | :---------- | :------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Entry ID    | Unique ID of the row                                                                                                            |
| 2   | Run ID      | The ID passed to `undoRun(runId)`                                                                                               |
| 3   | Time        | When the row was written (ISO 8601)                                                                                             |
| 4   | Function    | The entry point that was running                                                                                                |
| 5   | Item type   | `thread` or `file`                                                                                                              |
| 6   | Item ID     | Gmail thread ID or Drive file ID                                                                                                |
| 7   | Link        | Opens the item                                                                                                                  |
| 8   | Title       | Subject or file name                                                                                                            |
| 9   | From        | Sender of the first message; empty for files                                                                                    |
| 10  | Action      | What will change, in plain words, such as `Add label Review`                                                                    |
| 11  | Reason      | The rule, protection entry or AI result behind it                                                                               |
| 12  | Before      | Original state as JSON. Thread: label names, in inbox, in trash, unread, category tab. File: name, parent folder IDs, in trash. |
| 13  | After       | Intended state, in the same form                                                                                                |
| 14  | Status      | `Plan`: `planned`, `no change`, `failed`. `Journal`: `pending`, `done`, `failed`, `undone`, `not undone`.                       |
| 15  | Note        | Error text, or why an item could not be undone                                                                                  |
| 16  | Fingerprint | `Plan` only: used to skip unchanged items ([decision 6](#6-dry-run))                                                            |

Subjects, senders and file names come from other people. They are written as plain text so that one starting with `=` cannot run as a formula. Undo reads only the Before and After columns.

**Record first, then change**

1. Write the rows for a group of at most 50 items as `pending`, and call `SpreadsheetApp.flush()`.
2. Make the changes.
3. Set each row to `done` or `failed`.

If step 1 fails for any reason, the changes are not made. If a run dies between steps 2 and 3, the rows stay `pending`, and undo compares the item's real state with Before to see whether it changed. An item whose Before state does not fit in a cell (50,000 characters) is left alone.

**Size**

- At the start of a live run, `Journal` rows older than 30 days are removed. That is also how long Gmail and Drive keep trash, so 30 days is the undo window for every kind of change.
- Newer rows are never removed. If `Journal` reaches 50,000 rows, live runs stop making changes and log the reason until older rows age out.
- `Plan` rows are not removed by age, because that would send old items to Gemini again. When `Plan` is full, dry runs stop adding items and say so in the log. The owner can delete rows to preview those items again.

**Undo.** `undoRun(runId)` is started by the owner, works while `DRY_RUN` is on, and works after `uninstall()`.

- It pauses the tool first. Otherwise the next trigger could repeat the same changes. The owner changes the settings and then runs `resumeAll()`.
- It reverses only what the tool changed: labels, inbox, trash, unread and category state, file name and parent folder. If the owner has changed that part of the item since, it is left alone and marked `not undone` with a reason.
- It never archives a protected thread.
- A second undo of the same run does nothing, because its rows are already `undone` or `not undone`.
- It does not reverse GitHub notes, copies of attachments saved to Drive, Gmail filters, or description tags on files. `Runs` notes when a run did any of these.

**Overlapping runs.** Sheet writes, status updates and pruning take the **user lock**, only for as long as the write lasts. The classifier and the ingester already hold the **script lock** for a whole run, and the purge takes none. A separate lock means a journal write inside a locked run cannot block itself or release the outer lock. Code may take the user lock while holding the script lock, never the other way round. Rows are found by Entry ID, never by a remembered row number. If the lock is not available within 10 seconds, the write counts as failed and the change is not made.

The user lock separates runs by the same Google account. An install is expected to have one owner who creates its triggers.

**If the Sheet cannot be opened**, live runs make no changes and dry runs plan nothing. The tool does not create a replacement by itself, because the cause may be temporary. The owner deletes `SAFETY_SHEET_ID` to get a new Sheet.

**The ingester must skip review Sheets.** A new Sheet appears at the top of My Drive, which can be the ingester's own root. It skips its own Sheet by ID and any file whose name starts with `OrganizerBot Review - `.

**OAuth scopes**

| Tool           | Scopes today                                                                         | Gains                                                              |
| :------------- | :----------------------------------------------------------------------------------- | :----------------------------------------------------------------- |
| Classifier     | Worked out by Google from the code                                                   | `https://www.googleapis.com/auth/spreadsheets`                     |
| Retention tool | Worked out by Google from the code                                                   | `https://www.googleapis.com/auth/spreadsheets`                     |
| Ingester       | Listed in `appsscript.json`: Drive, Docs, email address, external requests, triggers | `https://www.googleapis.com/auth/spreadsheets`, added to that list |
| Setup page     | Unchanged                                                                            | None                                                               |

**This affects existing installs.** Google works out scopes from the code, whether or not the install uses the Sheet. After updating the classifier or the retention tool, the owner has to run a function once in the editor and approve the new scope. Until then its triggered runs can fail. An ingester updated without its new manifest keeps its old scopes, which is enough for a legacy install. Each README's update steps must say this.

| Option                                         | Assessment                                                                                                       |
| :--------------------------------------------- | :--------------------------------------------------------------------------------------------------------------- |
| Execution log                                  | No new scope, but hard to find, and entries disappear after some days.                                           |
| Script Properties                              | No new scope, but 9 KB per value and 500 KB per project are too small, and the ingester already uses most of it. |
| Gmail labels and Drive file properties         | Stored on the item, but writing them is itself a change, so they cannot be used for a preview.                   |
| **One Sheet per install (chosen)**             | The owner can read, sort and filter it, and it holds both the preview and the journal. It costs one new scope.   |
| Lock: the script lock for each write           | Already held by the runs that would need it, so nested use must be tracked in each tool.                         |
| Lock: the script lock for every whole run      | A weekly purge that meets a long classifier run would be skipped for a week.                                     |
| **Lock: the user lock, held briefly (chosen)** | Independent of the existing locks. No tool uses it today.                                                        |

### 6. Dry run

While `DRY_RUN` is on, a run may write only:

- the review Sheet: creating it, and its `Plan` and `Runs` tabs;
- these Script Properties: `SAFETY_DEFAULTS`, `SAFETY_SHEET_ID`, `SAFETY_SCOPE_START`, `SAFETY_DRY_RUN_CURSOR`, and the existing `GEMINI_BACKOFF_UNTIL` and `GEMINI_BACKOFF_FAILURES`.

It creates **no labels, no folders and no GitHub notes**. It also makes no Gmail filters, sends no email (including the classifier's audit digest), saves no attachments, sets no file descriptions or properties, marks nothing read, and moves nothing between tabs. The ingester's pending queue and saved position are left alone. This holds for every entry point and wins over options passed in code, such as `dryRun: false` in `sweepAllUnreadInboxEmails`. Install and lifecycle functions still create and remove triggers, and `undoRun` still works, because the owner runs those on purpose.

If a rule depends on an earlier step, the plan works it out. The retention tool lists a thread it would label and then trash, even though the label was never added.

**Not sending the same item twice.** Each `Plan` row stores a fingerprint of everything that could change the answer:

- for a thread, its ID and the ID of its newest message;
- for a file, its ID, name, parent folder, and content checksum, or last-modified time where Drive gives no checksum;
- for both, a hash of the settings that shape the result: model, prompt rules, taxonomy or domain profile, and tool version.

Before calling Gemini, a dry run looks the item up in `Plan`. If the fingerprint matches, the item is not sent. The run then moves on to later items instead of stopping at the first page, because a dry run adds no `Processed` label and the search keeps returning the same threads. Its position is kept in `SAFETY_DRY_RUN_CURSOR`. An item that fails is tried in at most 3 runs, counted in its Note column, then left as `failed`.

**Limit.** One dry run makes at most **20 requests to Gemini**, counting retries and fallback models. The run ends when it reaches the limit. It looks at no more than 250 items. Items are counted when they are looked at, not when they are filed, which fixes the ingester bug where its 10-file limit never applies in a dry run. The retention tool makes no Gemini requests.

The limit is per run, so a large backlog is worked through over many runs. The total is bounded by the 10,000-row `Plan` limit and by skipping unchanged items.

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

All three work on safe and legacy installs. They run the detection rule first (case G). They touch only triggers whose function is listed for that tool in [decision 2](#2-new-or-existing-install). Other triggers in the project are left alone.

| Function      | Removes                                                                                           | Leaves in place                                                                                                                                                                                       |
| :------------ | :------------------------------------------------------------------------------------------------ | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pauseAll()`  | The tool's own triggers, after saving their names in `SAFETY_PAUSED`                              | Everything else                                                                                                                                                                                       |
| `resumeAll()` | `SAFETY_PAUSED`, after creating the triggers it names. Creates nothing if the tool is not paused. | Everything else                                                                                                                                                                                       |
| `uninstall()` | The tool's own triggers, `SAFETY_PAUSED`, `SAFETY_TRIGGER_SCHEDULES` and `SAFETY_DRY_RUN_CURSOR`  | The project and its code, settings and keys (including `GEMINI_API_KEY` and `GITHUB_PAT`), `SAFETY_DEFAULTS`, the review Sheet, the ingester's pending queue, and all labels, folders, mail and files |

- `SAFETY_PAUSED` is saved before any trigger is removed. While it exists, a run already in progress stops before its next item, and running a tool by hand changes nothing. `undoRun` still works.
- A second `pauseAll()` keeps the saved names. Running a tool's install function clears the pause.
- Apps Script does not let code read a trigger's schedule. Install functions therefore save it in `SAFETY_TRIGGER_SCHEDULES`. A trigger made before this contract comes back on the tool's normal schedule, so a 4-hourly classifier audit becomes daily. `resumeAll()` logs the schedules it used.
- `uninstall()` keeps `SAFETY_DEFAULTS`, so an existing install that is set up again stays legacy. It keeps the Sheet so that `undoRun` still works. It logs what is left and how to remove it: delete the keys, the Sheet and the project by hand.
- The classifier's `stopAllTriggers()` removes every trigger in the project. It stays for existing users, and the new functions do not use it.

| Option                                                   | Assessment                                                                                                        |
| :------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------- |
| Pause with a flag only, keeping triggers                 | Schedules are kept exactly, but the triggers keep firing and use up daily runtime.                                |
| **Pause by removing triggers, plus a flag (chosen)**     | Nothing fires, and the flag also stops a run in progress. The cost is that some older schedules return to normal. |
| Uninstall also deletes settings, labels and the Sheet    | Cleaner, but it removes the only way to undo, and labels may since have been used by the owner.                   |
| **Uninstall stops the tool and keeps the rest (chosen)** | Nothing the owner may want is lost. Leftovers are listed.                                                         |

## Properties added by this contract

Besides the settings in decision 1, the shared code writes these. All are small, so they fit beside the ingester's queue.

| Script Property            | Purpose                                                             |
| :------------------------- | :------------------------------------------------------------------ |
| `SAFETY_SCOPE_START`       | Start time for the `new-mail` preset                                |
| `SAFETY_SHEET_ID`          | ID of the review Sheet                                              |
| `SAFETY_DRY_RUN_CURSOR`    | Where the next dry run continues                                    |
| `SAFETY_PAUSED`            | Trigger functions to restore; its presence means the tool is paused |
| `SAFETY_TRIGGER_SCHEDULES` | Schedule used for each of the tool's triggers                       |

## Consequences

- The three tools can be changed in parallel, because names, defaults, columns and rules are fixed here.
- A new install changes nothing in the account until its owner turns `DRY_RUN` off, and trashes nothing until they also turn `TRASH_ENABLED` on.
- Existing installs stay as exposed as they are today until their owners opt in. Each README should explain how.
- Undo exists only for safe installs, and only for 30 days.
- Each live change on a safe install costs extra time for Sheet writes, which counts towards the 90 minutes a day of trigger runtime. The pilot (#810) should measure it.
- The Google behaviour described here comes from its documentation and has not been tried in a live project. #799 should confirm in one that a write is readable after `flush()`, and #800 what a triggered run does before the new scope is approved.

## Out of scope

- The bot path (`healthCheck()`, `INSTALL-FOR-AGENTS.md`), the weekly digest, the filter overlap check, the source hash and the consent check, which epic #796 leaves out.
- The format of `tools.json` (#804).

## Approval

The maintainer is asked to approve these decisions on the pull request. It stays a draft and does not merge without that approval. On approval, the status above changes to **Accepted**.

- [ ] **1. Settings:** names, defaults and the scope preset. Domains cover subdomains, and `SCOPE_PRESET` wins over `UNPROCESSED_QUERY`.
- [ ] **2. Detection:** look for traces once, save the result, and treat an install with no trace as new.
- [ ] **3. Code location:** `src/safety/index.js`, with an exact copy named `safety.gs` in each tool folder.
- [ ] **4. Setup page:** a generated `safety-settings.gs`, with Script Properties taking priority.
- [ ] **5. Review Sheet and journal:** one Sheet per install, 30 days, at most 50,000 journal rows.
- [ ] **6. Dry run:** the list of allowed writes, and at most 20 Gemini requests per run.
- [ ] **7. Lifecycle:** what `pauseAll()`, `resumeAll()` and `uninstall()` remove and leave.

Two points are exceptions to "existing installs do not change" and need a clear yes or no:

- [ ] **Case H:** an existing install with no trigger and no saved state starts in dry run after updating, unless its owner first sets `SAFETY_DEFAULTS=legacy`.
- [ ] **New scope:** owners of an existing classifier or retention tool must approve access to Google Sheets once after updating, even if they do not opt in.
