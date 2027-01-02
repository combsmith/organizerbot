# Gemini AI-Powered Semantic Email Classifier

A production-ready Google Apps Script (GAS V8) engine that automatically classifies Gmail messages (everything in the inbox, plus recent mail outside it) into 7 canonical household domain folders using the Gemini API (`gemini-2.5-flash` by default), saves attachments to Google Drive, and can log summaries to a private GitHub notes repository. The normal run does not create Gmail filters.

Read [What it changes](#what-it-changes) before you turn on the triggers: the script archives, trashes and relabels mail. A new install first only lists what it would do. See [Try it first](#try-it-first).

**New or existing install?** A new install gets cautious defaults: it changes nothing until you set `DRY_RUN` to `false`, trashes nothing until you also set `TRASH_ENABLED` to `true`, looks only at new mail, installs no purge and keeps every `Retention/` label. It needs one more file, [`safety-sheet.gs`](#new-install-or-opting-in), and without it does nothing. An install from before these settings keeps working as it did, unless its owner [opts in](#updating-and-opting-in). The script works out which one it is on its first run and saves the answer in the Script Property `SAFETY_DEFAULTS` (`safe` or `legacy`). The rules are in [ADR 0002](../../docs/adr/0002-adoption-safety-contract.md).

> **Warning: on a new install, always use `setupFiveMinuteTrigger()` to create the triggers.** If you add a trigger by hand in the Apps Script editor before any function has run, the script takes the project for an existing install. It then starts without a preview, works through your whole inbox, and `setupFiveMinuteTrigger()` also installs the weekly purge, switched on.

---

## What it changes

**Which mail it looks at on a new install.** Mail that arrived from 7 days before the first run onwards, or only threads with a label you choose. See [`SCOPE_PRESET`](#safety-settings). Both searches described below stay inside that limit.

**Which mail it looks at on an existing install.** Each run of `processEmailsWithAiClassifier` takes up to 10 threads that are not yet labeled `Processed` or `AI/Manual-Review`, from the inbox, **however old**, and from the last 14 days of mail elsewhere outside Spam and Trash (except messages you sent). After you turn on the trigger, it works through your whole existing inbox, 10 threads at a time. Threads labeled `AI/Needs-Retry` are picked up again, even if they also carry `Processed` or `AI/Manual-Review`: the retry branch overrides those exclusions, and the manual-review guard does not stop deterministic rules, so such a thread can still be archived. This applies to every run, not only the first. When nothing is waiting, the run instead re-checks up to 15 unread, unstarred inbox threads, including ones already marked `Processed`. "Unstarred" applies only to this re-check: starred threads are **not** exempt from archiving or Trash in the normal run.

**In Gmail**

- **Archives** threads it places in any category other than Primary, and any thread the model marks for archiving, when confidence is 0.85 or higher.
- **Moves threads to Trash** when the model chooses `trash` with confidence 0.85 or higher. While `TRASH_ENABLED` is `false`, it adds the label `OrganizerBot/Review (classifier)` instead and leaves the thread where it is.
- Never archives or trashes a thread that `PROTECTED_SENDERS` or `PROTECTED_LABELS` covers, and never removes a protected label.
- Never archives or trashes a thread that contains a message sent from your account address. This compares against that one address only, so replies sent from an alias do not count.
- **Enforces one category label per thread**, at any confidence. It adds the chosen label, if one fits, and in either case removes:
  - other labels starting with `Household/`, `Finance/`, `Legal/`, `Vehicles/`, `Family/`, `Tech/`, `Work/`, `Career/`, `Community/`, `Projects/` or `NonProfit/`, **including ones you added yourself**;
  - domain labels such as `01_Household`;
  - the flat labels `Finance`, `Household`, `Family`, `Projects`, `Work`, `Community`, `Tech`, `Purchases`, `Banking`, `Bills`, `eBills`, `Insurance`, `Sent` and `Archives`;
  - `Retention/Permanent`, on an existing install only. All other `Retention/` labels are kept, and a new install keeps `Retention/Permanent` too.
- Moves a retried thread (labeled `AI/Needs-Retry`) back to the inbox when it is classified as Primary and to be kept.
- Sets the Gmail category tab, can mark threads as read, and adds the status labels `Processed`, `AI/Needs-Retry` and `AI/Manual-Review`.

**In Google Drive.** Saves eligible attachments from threads filed under one of the 7 domains, creating folders as needed. ZIP files are also unpacked. Set `SAVE_ATTACHMENTS` to `false` to save nothing.

On a new or opted-in install, when `reclassifyThreadsByQuery()` cannot move a saved file to the folder of a new label, the thread keeps its old label and gets `AI/Needs-Retry` and `AI/Manual-Review`. Run the function again for that thread. Remove those two labels only once the thread has its new label and the file is in the new folder. If the move fails again, keep both labels, or the 5-minute run can pick the thread up and save a second copy.

**On a weekly schedule.** A purge can run on Sundays. On a new install it is off, and you install it yourself: see [The weekly purge](#the-weekly-purge). On an existing install `setupFiveMinuteTrigger()` installs it, as before. It moves Promotions, Social and Forums threads older than 2 years to Trash, up to 250 threads checked per run. See the 2-Year Category Retention Engine under [Features](#-features) for what is exempt.

**In GitHub (optional).** Adds a note for each filed email with the account, sender, subject, summary and links to saved attachments.

### What is sent to Gemini

For each thread that no built-in rule matches, the script sends these details from the thread's **first message**:

- the sender (name and address) and the subject;
- the first 500 characters of the plain-text body;
- attachment file names. Some are left out, such as likely logos, signatures, and calendar or contact files. Attachment contents are not sent.

Your `CUSTOM_PROMPT_RULES` text is sent too. If the first model fails, the same request goes to other Gemini models. Threads matched by a built-in rule are not sent.

### How to stop it

Run one of these in the Apps Script editor. None of them undoes changes already made: for that, see [Undo](#undo).

- **`pauseAll()`** stops the tool until you run `resumeAll()`. It removes only this tool's own triggers. A run in progress stops before its next thread, also when threads are waiting to be changed, and running a function by hand does nothing while the tool is paused. `resumeAll()` puts the same triggers back. A trigger you installed before this function existed comes back on the normal schedule, so an audit that ran every 4 hours becomes daily.
- **`uninstall()`** stops the tool for good. It removes only this tool's own triggers and logs what is left. These stay in place:
  - the Apps Script project, its settings and its keys, including `GEMINI_API_KEY` and `GITHUB_PAT`;
  - the review Sheet, so that undo still works;
  - all labels, mail, folders, files and GitHub notes;
  - **Gmail filters, which keep labelling new mail.** The 5-minute run creates none, but `processThreadBatch()` does if you run it yourself. On a new or opted-in install it makes one only after the change to the thread is done, and none for a protected thread. Remove them in Gmail under **Settings → Filters and Blocked Addresses**.
- **`stopAllTriggers()`** deletes every trigger **you** have in the project, including any you added for other functions. It is kept for existing users.

---

## 🌟 Multi-Account Household Setup Guide

To run this classifier across multiple household Gmail accounts (`user1@example.com` and `user2@example.com`):

### Step 1: Share Canonical Drive Note Folders

Share the **parent** folder that holds the 7 domain folders (`01_Household` through `07_Community_NonProfit`) with full Editor access to `user2@example.com`, and set `DRIVE_ROOT_FOLDER_ID` to its ID in Account #2. Otherwise the script creates separate folders in that account's own Drive.

### Step 2: Deploy Script Instance to Account #2

1. Log into Google Apps Script under `user2@example.com`.
2. Create or link your own Apps Script project locally — `.clasp.json` is per-developer state and is **gitignored** (never committed):
   - Login first: `npx @google/clasp login`
   - New project: Create a separate directory, then:
     ```
     mkdir -p ~/my-gas-project && cd ~/my-gas-project
     npx @google/clasp login
     npx @google/clasp create --type standalone --title "Gmail AI Classifier"
     cp <path-to-repo>/src/gmail-ai-classifier/{code.gs,config.gs,gitHubSync.gs,safety.gs,appsscript.json} .
     npx @google/clasp push
     ```
   - Existing project: Create a separate directory and clone, then:

     ```
     mkdir -p ~/my-gas-project && cd ~/my-gas-project
     npx @google/clasp login
     npx @google/clasp clone <YOUR_SCRIPT_ID>
     cp <path-to-repo>/src/gmail-ai-classifier/{code.gs,config.gs,gitHubSync.gs,safety.gs,appsscript.json} .
     npx @google/clasp push
     ```

     For a new install, or to opt in, also copy the review Sheet code: `cp <path-to-repo>/src/safety/optional/gmail-ai-classifier/safety-sheet.gs .` See [New install or opting in](#new-install-or-opting-in).

     `safety.gs` is shared safety code, and the tool does not run without it. It is a copy of [`src/safety/index.js`](../safety/index.js), so edit it there.

3. Open **Project Settings (gear icon)** $\rightarrow$ **Script Properties**.
4. Add the following keys. Only `GEMINI_API_KEY` is required.
   - `GEMINI_API_KEY`: **(Required)** Your Google AI Studio API key.
   - `GEMINI_MODEL`: _(Optional)_ Gemini model to try first (defaults to `gemini-2.5-flash`; `gemini-1.5` and `gemini-2.0` models are replaced with the default).
   - `GITHUB_PAT`: _(Optional)_ Fine-grained GitHub Personal Access Token with write access to your notes repository. Set this and the next two keys to write notes; without all three, notes are skipped and mail is still processed. **The notes repository must be private**, because notes hold senders, subjects and summaries. The script does not check this for you.
   - `GITHUB_REPO_OWNER`: _(Optional)_ Target GitHub repository owner / organization name.
   - `GITHUB_REPO_NAME`: _(Optional)_ Target GitHub repository name.
   - `DRIVE_ROOT_FOLDER_ID`: _(Optional)_ ID of a shared Drive folder (e.g. shared with Editor access to a second account) that holds the canonical domain folders; takes precedence over `DRIVE_ROOT_FOLDER_NAME` so no private copy of the taxonomy tree is created.
   - `DRIVE_ROOT_FOLDER_NAME`: _(Optional)_ Parent folder name in Google Drive under which the 7 canonical domain folders live (defaults to Drive root when omitted).
   - `USER_ACCOUNT_EMAIL`: _(Optional)_ `user2@example.com`. Used only when Apps Script cannot report the account's own address. The sent-mail protection above relies on this address, so set it whenever Apps Script cannot report one: the fallback in `config.gs` is a placeholder.
   - `FAMILY_EMAILS`: _(Optional)_ Comma-separated, exact email addresses. Threads whose first message is from one of them are labeled `Family/Correspondence`, kept in the inbox and not sent to Gemini. This does not restore family threads already outside the inbox unless they are labeled `AI/Needs-Retry`. If the thread contains a reply from your account and already has a canonical label, that label is kept instead of `Family/Correspondence`. It looks only at the first message. To keep every thread a person wrote in out of the archive and Trash, use [`PROTECTED_SENDERS`](#safety-settings).
   - `UNPROCESSED_QUERY`: _(Optional)_ Gmail search that **replaces** the default search for mail to process. On a new install it is used only with `SCOPE_PRESET=custom`. Keep `-label:Processed` and `-label:AI/Manual-Review` in it, or the same threads will be processed again on every run. The default on an existing install is `label:AI/Needs-Retry OR (in:inbox -label:Processed -label:AI/Manual-Review) OR (newer_than:14d -label:Processed -label:AI/Manual-Review -from:me)`.
   - `CUSTOM_PROMPT_RULES`: _(Optional)_ User-specific domain and student attribution rules appended dynamically to the AI prompt without code modifications (e.g. per-child `Family/Kids/<ChildName>` labels).
   - `SCHOOL_DOMAINS`: _(Optional)_ Comma-separated school sender domains used by the teacher 1:1 shield and school-broadcast fast path.
   - `BILLING_SENDER_DOMAINS`: _(Optional)_ Comma-separated local utility / credit-union biller domains for the routine-billing fast path.
   - `NONPROFIT_SENDER_DOMAINS` / `NONPROFIT_SUBJECT_TERMS`: _(Optional)_ Comma-separated local non-profit sender domains / subject terms for the non-profit newsletter fast path.
   - `PROMO_SENDER_TERMS`: _(Optional)_ Comma-separated sender substrings for local businesses whose non-operational mail should be routed to Promotions (schedule/curriculum/forms mail is exempt).
   - `CUSTOM_SUBLABEL_FOLDER_MAP`: _(Optional)_ JSON object mapping sub-labels (exact or `prefix/*`) to specific subfolder names before built-in defaults (for example, routing custom student or telemetry labels into household folders without modifying core code).
   - `ALLOW_DYNAMIC_SUBFOLDERS`: _(Optional)_ Set `'true'` only if unknown sub-labels should auto-create new Drive subfolders instead of falling back to the domain's default subfolder (`false` by default to prevent taxonomy sprawl).

### New install or opting in

Add [`safety-sheet.gs`](../safety/optional/gmail-ai-classifier/safety-sheet.gs) to the project as a script file named `safety-sheet`. It writes the preview, the journal and the undo to a Google Sheet. Because of it, Google asks you to approve access to your spreadsheets: run a function by hand once and approve it, as a trigger cannot ask you. The `appsscript.json` of this tool already turns on the Gmail and Drive advanced services that it needs.

An existing install that you only want to [update](#updating-and-opting-in) does not need this file.

### Step 3: Enable Automated Triggers

Run `setupFiveMinuteTrigger()` in Apps Script under Account #2.

- **New install:** it installs two triggers, classification every 5 minutes and a daily audit. It does not install the weekly purge, and it leaves one you installed yourself alone.
- **Existing install:** it installs three triggers, those two and the weekly purge.

It replaces only this module's own triggers (`processEmailsWithAiClassifier`, `auditEmailClassifications` and, on an existing install, `purgeExpiredEmailsByRetentionPolicy`); other triggers in the project are preserved.

---

## Safety settings

These are Script Properties. `true` and `false` ignore case. A value that is not accepted is logged as `[invalid-setting]` and the cautious choice is used: the preview is on, trash and the purge are off, no attachment is saved, or no mail is processed. They apply to every function that changes mail, files or notes, also when you run it by hand or call it from your own code. Three low-level helpers do not check them when your own code calls them: `setDriveApiPropertiesSafe()`, `resolveAttachmentName()` when you give it a Drive file, and `extractZipArchiveToSubfolder()` for `SAVE_ATTACHMENTS` only.

| Script Property           | Values                                           | New install | Existing install, when unset             | What it does                                                                                                                                                             |
| :------------------------ | :----------------------------------------------- | :---------- | :--------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DRY_RUN`                 | `true`, `false`                                  | `true`      | `false`                                  | When `true`, nothing in Gmail, Drive or GitHub changes. What would happen is listed in the review Sheet. See [Try it first](#try-it-first).                              |
| `TRASH_ENABLED`           | `true`, `false`                                  | `false`     | `true`                                   | When `false`, nothing is trashed. See [Held threads](#held-threads).                                                                                                     |
| `PROTECTED_SENDERS`       | Email addresses and domains, separated by commas | Empty       | Empty                                    | A thread with a message from one of them is never archived or trashed. Example: `school.example.com, friend@example.com`.                                                |
| `PROTECTED_LABELS`        | Label names, separated by commas                 | Empty       | Empty                                    | These labels, and labels nested under them, are never removed. A thread with one is never archived or trashed. A name that matches no label is logged on each run.       |
| `SCOPE_PRESET`            | `new-mail`, `test-label`, `custom`               | `new-mail`  | None: `UNPROCESSED_QUERY` or the default | Limits the mail that is processed. See below.                                                                                                                            |
| `SCOPE_TEST_LABEL`        | One Gmail label name                             | Empty       | Empty                                    | The label for `test-label`. It must exist, and the name must match exactly.                                                                                              |
| `SAVE_ATTACHMENTS`        | `true`, `false`                                  | `true`      | `true`                                   | When `false`, nothing saves an attachment to Drive. `runLiveAttachmentBackfill()` then only reports what is missing.                                                     |
| `RETENTION_PURGE_ENABLED` | `true`, `false`                                  | `false`     | `true`                                   | When `false`, the purge does nothing, even if you run it by hand or an old trigger starts it.                                                                            |
| `SAFETY_DEFAULTS`         | `safe`, `legacy`                                 | `safe`      | `legacy`                                 | Which defaults apply. The script saves it. If it holds anything else, every run stops and logs why. `pauseAll()`, `uninstall()` and `stopAllTriggers()` still work then. |

If an entry in `PROTECTED_SENDERS` or `PROTECTED_LABELS` cannot be read, nothing is archived or trashed until you correct it.

**Scope presets**

- `new-mail`: mail that arrived from 7 days before the first run onwards. The start is saved once, in `SAFETY_SCOPE_START`.
- `test-label`: only threads that carry `SCOPE_TEST_LABEL`. Use it to try the script on a few threads you pick.
- `custom`: your own `UNPROCESSED_QUERY`, exactly as you wrote it. Without one, nothing is processed.

A preset wins over `UNPROCESSED_QUERY`, and the log says when the query is ignored. The preset also limits `sweepAllUnreadInboxEmails()` and `runMissedEmailsSweep()`. It also limits `runRealignmentAudit()` and the attachment audit and backfill when you give them no search of your own. It does not limit a search you pass to a function yourself, or the purge.

### Try it first

On a new install `DRY_RUN` is on:

1. Run `processEmailsWithAiClassifier()` by hand, or install the triggers with `setupFiveMinuteTrigger()` and wait.
2. Open the Google Sheet `OrganizerBot Review - gmail-ai-classifier` in your Drive. The `Plan` tab has one row for each thread: what a live run would do, why, and the state before and after.
3. Change settings such as `PROTECTED_SENDERS` and run again. The rows are worked out again, without a new request to Gemini for a thread that did not change.
4. When you agree with the plan, set `DRY_RUN` to `false`. Live runs then ask Gemini again, so an answer can differ from the plan.

A preview run sends mail details to Gemini, as [described above](#what-is-sent-to-gemini), but at most 20 requests, and it looks at up to 250 threads. The next run goes on where it stopped. In one day a new or opted-in install makes at most 200 requests, looks at 2,000 threads and spends 20 minutes on previews. A thread that Gemini could not classify in 3 runs is listed as `failed`. Changing your prompt rules or the model sends the threads again. When `Plan` holds 10,000 rows, delete some to preview more mail.

`runRealignmentAudit()` and `runDryRunAttachmentAudit()` still write their report to the log.

### Held threads

While `TRASH_ENABLED` is `false`, a thread that would be trashed gets the label `OrganizerBot/Review (classifier)` and stays where it is. Later runs skip it. To decide:

- Keep it: remove the label. For a thread held by the main run, the thread is marked `Processed`, so the normal search does not pick it up again. The weekly purge does not mark `Processed`, so removing the label from a purge-held thread does not stop the next purge from holding it again, or trashing it once `TRASH_ENABLED` is `true`. To keep such a thread, also star it, add its sender to `PROTECTED_SENDERS`, give it a label listed in `PROTECTED_LABELS`, or set `RETENTION_PURGE_ENABLED` to `false`.
- Let the tool decide: set `TRASH_ENABLED` to `true`. Held threads are looked at again, and trashed or released.

On a new or opted-in install, a newer message in the thread also ends the hold, as long as the journal row of the hold still exists. Rows are pruned after 30 days. After that the thread stays held and is not classified again on its own, so remove the label by hand or set `TRASH_ENABLED` to `true` to have it looked at again.

### Undo

On a new or opted-in install, each live run writes every change to threads and existing files to the `Journal` tab of the review Sheet **before** it makes the change. If that is not possible, it makes no change. Rows are kept for 30 days.

To undo a run:

1. Copy its ID from the `Runs` tab.
2. Set the Script Property `SAFETY_UNDO_RUN_ID` to that ID and run `undoRun()`. Without an ID, it lists the latest runs in the log.
3. The tool is paused now, so that it does not repeat the changes. Change your settings, then run `resumeAll()`.

Undo restores labels, inbox, Trash, unread state and tab of threads, and the name, folder, description and `ai_*` properties of files. It leaves alone what you changed since, and says so in the `Note` column. It also never removes a label that is in `PROTECTED_LABELS`. It does not reverse these, and the `Runs` tab notes when a run made them: Gmail filters, attachments saved to Drive, and GitHub notes. A filter stays after an undo and keeps adding its label to new mail from that sender. It does nothing else to that mail. Remove it in Gmail under **Settings → Filters and Blocked Addresses**. New labels and folders stay too. Google deletes mail in Trash after 30 days, and then it cannot be restored.

An existing install that has not opted in has no journal, so its runs cannot be undone.

### The weekly purge

To use the purge on a new install:

1. Set `RETENTION_PURGE_ENABLED` to `true`. While `DRY_RUN` is on, the purge lists its threads in the review Sheet. While `TRASH_ENABLED` is off, it [holds](#held-threads) them instead of trashing them.
2. Optional: list senders and labels it must never trash in `PROTECTED_SENDERS` (such as `school.example.com, friend@example.com`) and `PROTECTED_LABELS`.
3. Run `setupWeeklyRetentionTrigger()` once.

To stop it, set `RETENTION_PURGE_ENABLED` to `false`.

### Updating and opting in

**Updating.** Do this in order, because the contract check exists only in the new code. While older code is installed, a trigger that fires ignores all of these settings, including `DRY_RUN`. It can classify mail outside your configured scope or run an existing purge.

1. If this is an existing install that has not opted in with `optIn()`, add the Script Property `SAFETY_DEFAULTS` with the value `legacy`. Without it, the script may take your install for a new one.
2. Write down which triggers the project has, then run `stopAllTriggers()` to remove them.
3. Wait for any run that is still in progress to finish (check **Executions** in the Apps Script editor).
4. Replace `code.gs`, `config.gs`, `gitHubSync.gs` and `safety.gs` together, and check that all four are the new versions. If the project has `safety-sheet.gs`, replace it too: with an old one, runs stop. A mixed set may stop runs with `[contract-mismatch]`, but do not rely on that.
5. Restore the triggers with `setupFiveMinuteTrigger()`. On a `legacy` install it also creates the weekly purge trigger, as before. If you do not want the purge, delete that `purgeExpiredEmailsByRetentionPolicy` trigger afterwards.

An existing install then works as before. `TRASH_ENABLED`, `PROTECTED_SENDERS`, `PROTECTED_LABELS`, `pauseAll()` and `uninstall()` work on it without opting in. `DRY_RUN=true` also needs [`safety-sheet.gs`](#new-install-or-opting-in), and without that file nothing runs.

**Rolling back.** Older code ignores the settings described here, including `DRY_RUN` and the pause. Remove the triggers first, as in step 2, and leave them removed unless you accept the old behaviour: it works through your whole inbox and can run the purge.

**Opting in.** Add [`safety-sheet.gs`](#new-install-or-opting-in) first, then run `optIn()` once to give an existing install the new defaults. From the next run on, it only fills the review Sheet until you set `DRY_RUN` to `false`. If `DRY_RUN` is already `false`, it goes on changing mail, so set the Script Property `DRY_RUN` to `true` first if you want a preview. Deleting it is not enough when a `safety-settings.gs` in your project sets `DRY_RUN` to `'false'`. A run that is in progress finishes with the old settings. Settings you have already set keep their values:

- An `UNPROCESSED_QUERY` keeps working, because `optIn()` sets `SCOPE_PRESET` to `custom`. Without one, only new mail is processed from then on.
- An old purge trigger stays and does nothing, unless you had set `RETENTION_PURGE_ENABLED` to `true`. Then the purge still runs, but trashes nothing until `DRY_RUN` is `false` and `TRASH_ENABLED` is `true`.

To go back, set `SAFETY_DEFAULTS` to `legacy` and delete `SCOPE_PRESET` if `optIn()` added it. An old purge trigger then works again, so remove it first if you do not want the purge.

---

## 🔑 Features

- **Multi-Account Attribution**: Automatically tags entries with `- **Account**: user2@example.com` or `user1@example.com`.
- **Dynamic User Discovery**: `Session.getEffectiveUser().getEmail()` automatically populates the account email dynamically at runtime.
- **7 Canonical Domain Folders**:
  - `01_Household`: Remodeling, property maintenance, contractor bids, utility bills.
  - `02_Finance_Legal`: Credit card statements, tax documents, mortgage notes, purchase receipts.
  - `03_Vehicles`: Vehicle registrations, parts orders, maintenance records.
  - `04_Family_Health`: Personal medical notes, school portals, doctor visits, student planning.
  - `05_Tech_Infrastructure`: Google Cloud spend alerts, security warnings, backup status.
  - `06_Work_Career`: Professional notes, work expenses, architecture docs.
  - `07_Community_NonProfit`: Sensor telemetry, non-profit BOD notes, charity updates.
- **Automated Google Drive Taxonomy Attachment Persistence**: Automatically extracts and persists attached documents (`.pdf`, `.docx`, `.xlsx`, `.csv`, etc.) along the label's 2-level Google Drive taxonomy path (`[Domain]/[Subfolder]`, or `[DRIVE_ROOT_FOLDER_NAME]/[Domain]/[Subfolder]` when `DRIVE_ROOT_FOLDER_NAME` is configured), formatting dated email attachments as OneDrive/HBS3-safe `YYYY-MM-DD - <Org> - <Subject>.<ext>` with human-friendly ` (v2)` / ` (v3)` collision versioning, MD5 content fingerprint deduplication (across both canonical and legacy raw filenames), `AI_INDEXED:v2` description + Drive API `properties` metadata, and automatic signature/tracking pixel filtering (`< 35KB` for images). Strictly ignores attachments for non-canonical emails (promotions, newsletters, spam) to prevent storage bloat. Formatted Google Drive links are automatically appended to GitHub markdown notes under `- **Attachments**:`.
- **2-Year Category Retention Engine** (off on a new install, see [The weekly purge](#the-weekly-purge)): Automatically purges promotional, social, and forum emails older than 2 years every Sunday at 1:00 AM, while keeping core threads **indefinitely**. The retention guard exempts any thread carrying a canonical-domain label **or one of its canonical taxonomy sub-labels** (e.g. `Finance/Banking`), plus starred and user-sent/replied threads — so a core message tagged only with its sub-label is never trashed. Operational labels (`AI/*`, `Retention/*`) and arbitrary user nested labels do not grant an exemption.

---

## 🛠️ Tuning & Customization Architectural Guidance

To keep this codebase a **clean, generic, reusable open-source harness** suitable for any household or organization:

### 1. Decouple Core Engine from Personal Specializations

- **Generic Engine**: `code.gs` and `gitHubSync.gs` handle the orchestration: batch fetching, AI prompt assembly, JSON extraction, Gmail category tab assignment (`setGmailCategoryTab`), label lifecycle (`ensureUserLabel`), and GitHub API note ingestion.
- **No Hardcoded Personal Entities in Core**: Engine source files should remain agnostic of specific student names, local schools, private businesses, or personal contacts.
- **Extensible Prompt Injection**: When personalizing the Gemini classification rules, inject customized domain rules via `config.gs` or `ScriptProperties` rather than baking private household specifics into the open-source repository.

### 2. Policy on One-Time Cleanups & Realignment Routines

- **Never Embed in the Recurring Trigger**: Maintenance routines designed to fix historical label anomalies (e.g., swapping a student label across past threads) must **never** be committed into the continuous 5-minute automation loop (`processEmailsWithAiClassifier`).
- **Standalone Execution Pattern**:
  1. Implement one-off cleanups as standalone migration scripts (e.g. in a private workspace `scripts/` directory or an isolated manual function in GAS).
  2. Execute and verify completion once.
  3. Remove the migration code immediately.

### 3. Classification Tuning Lifecycle

- **Observation**: Periodically audit classification results using automated scanner scripts or by inspecting ingestion commit logs.
- **Generic Rule Refinement**: When common patterns emerge (e.g., delivered vs. in-transit shipments, auto-paid vs. manual bills), update the generic open-source rules so all users benefit.
- **Entity Attribution Tuning**: When student, school, or organization attribution shifts, update the user configuration mapping.
- **Verification**: Run unit tests (`npm test -- src/gmail-ai-classifier`) to verify that prompt and classification changes maintain zero regressions.

### 4. Continuous Audit & Anomaly Detection

To catch classification drift, orphan threads, and label collisions autonomously:

- **`setupDailyAuditTrigger()`**: Sets up a daily 6:00 AM time-driven trigger that runs `auditEmailClassifications()`. (Automatically enabled when invoking `setupFiveMinuteTrigger()`).
- **`auditEmailClassifications()`**: Inspects threads processed in the last 2 days for missing domain labels, conflicting multiple domains, or suspicious category mismatches (e.g. unfiled receipts or misrouted promotional emails).
- **Audit Email Digest**: Optionally configure the `AUDIT_DIGEST_EMAIL` ScriptProperty to receive an automated notification whenever anomalies are detected, prompting targeted tuning via `CUSTOM_PROMPT_RULES`.
