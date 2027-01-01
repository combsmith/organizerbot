# Gemini AI-Powered Semantic Email Classifier

A production-ready Google Apps Script (GAS V8) engine that automatically classifies Gmail messages (everything in the inbox, plus recent mail outside it) into 7 canonical household domain folders using the Gemini API (`gemini-2.5-flash` by default), saves attachments to Google Drive, and can log summaries to a private GitHub notes repository. The normal run does not create Gmail filters.

Read [What it changes](#what-it-changes) before you turn on the triggers: the script archives, trashes and relabels mail.

**New or existing install?** A new install gets cautious defaults: it looks only at new mail, installs no purge and keeps every `Retention/` label. An install from before these settings keeps working as it did, unless its owner [opts in](#updating-and-opting-in). The script works out which one it is on its first run and saves the answer in the Script Property `SAFETY_DEFAULTS` (`safe` or `legacy`). The rules are in [ADR 0002](../../docs/adr/0002-adoption-safety-contract.md).

> **Warning: `DRY_RUN`, `SAFETY_PAUSED` and `TRASH_ENABLED` do not stop the 5-minute run yet.** `DRY_RUN`, `PROTECTED_SENDERS` and `PROTECTED_LABELS` apply only to the weekly purge so far. `TRASH_ENABLED` also affects the 5-minute run in one way: while it is `false`, that run skips threads held under `OrganizerBot/Review (classifier)`, and once it is `true` the run looks at those threads again and can trash them. `SAFETY_PAUSED` is not followed yet either. With `DRY_RUN=true` the 5-minute run and the manual sweeps still label, archive and trash mail ([#802](https://github.com/combsmith/organizerbot/issues/802)).

> **Warning: on a new install, always use `setupFiveMinuteTrigger()` to create the triggers.** If you add a trigger by hand in the Apps Script editor before any function has run, the script takes the project for an existing install. It then works through your whole inbox, and `setupFiveMinuteTrigger()` also installs the weekly purge, switched on.

---

## What it changes

**Which mail it looks at on a new install.** Mail that arrived from 7 days before the first run onwards, or only threads with a label you choose. See [`SCOPE_PRESET`](#safety-settings). Both searches described below stay inside that limit.

**Which mail it looks at on an existing install.** Each run of `processEmailsWithAiClassifier` takes up to 10 threads that are not yet labeled `Processed` or `AI/Manual-Review`, from the inbox, **however old**, and from the last 14 days of mail elsewhere outside Spam and Trash (except messages you sent). After you turn on the trigger, it works through your whole existing inbox, 10 threads at a time. Threads labeled `AI/Needs-Retry` are picked up again, even if they also carry `Processed` or `AI/Manual-Review`: the retry branch overrides those exclusions, and the manual-review guard does not stop deterministic rules, so such a thread can still be archived. This applies to every run, not only the first. When nothing is waiting, the run instead re-checks up to 15 unread, unstarred inbox threads, including ones already marked `Processed`. "Unstarred" applies only to this re-check: starred threads are **not** exempt from archiving or Trash in the normal run.

**In Gmail**

- **Archives** threads it places in any category other than Primary, and any thread the model marks for archiving, when confidence is 0.85 or higher.
- **Moves threads to Trash** when the model chooses `trash` with confidence 0.85 or higher.
- Never archives or trashes a thread that contains a message sent from your account address. This compares against that one address only, so replies sent from an alias do not count.
- **Enforces one category label per thread**, at any confidence. It adds the chosen label, if one fits, and in either case removes:
  - other labels starting with `Household/`, `Finance/`, `Legal/`, `Vehicles/`, `Family/`, `Tech/`, `Work/`, `Career/`, `Community/`, `Projects/` or `NonProfit/`, **including ones you added yourself**;
  - domain labels such as `01_Household`;
  - the flat labels `Finance`, `Household`, `Family`, `Projects`, `Work`, `Community`, `Tech`, `Purchases`, `Banking`, `Bills`, `eBills`, `Insurance`, `Sent` and `Archives`;
  - `Retention/Permanent`, on an existing install only. All other `Retention/` labels are kept, and a new install keeps `Retention/Permanent` too.
- Moves a retried thread (labeled `AI/Needs-Retry`) back to the inbox when it is classified as Primary and to be kept.
- Sets the Gmail category tab, can mark threads as read, and adds the status labels `Processed`, `AI/Needs-Retry` and `AI/Manual-Review`.

**In Google Drive.** Saves eligible attachments from threads filed under one of the 7 domains, creating folders as needed. ZIP files are also unpacked. Set `SAVE_ATTACHMENTS` to `false` to save nothing.

**On a weekly schedule.** A purge can run on Sundays. On a new install it is off, and you install it yourself: see [The weekly purge](#the-weekly-purge). On an existing install `setupFiveMinuteTrigger()` installs it, as before. It moves Promotions, Social and Forums threads older than 2 years to Trash, up to 250 threads checked per run. See the 2-Year Category Retention Engine under [Features](#-features) for what is exempt.

**In GitHub (optional).** Adds a note for each filed email with the account, sender, subject, summary and links to saved attachments.

### What is sent to Gemini

For each thread that no built-in rule matches, the script sends these details from the thread's **first message**:

- the sender (name and address) and the subject;
- the first 500 characters of the plain-text body;
- attachment file names. Some are left out, such as likely logos, signatures, and calendar or contact files. Attachment contents are not sent.

Your `CUSTOM_PROMPT_RULES` text is sent too. If the first model fails, the same request goes to other Gemini models. Threads matched by a built-in rule are not sent.

### How to stop it

Run `stopAllTriggers()` in the Apps Script editor. It deletes every trigger **you** have in the Apps Script project, including any you added for other functions. It does not undo changes already made.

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
   - `FAMILY_EMAILS`: _(Optional)_ Comma-separated, exact email addresses. Threads whose first message is from one of them are labeled `Family/Correspondence`, kept in the inbox and not sent to Gemini. This does not restore family threads already outside the inbox unless they are labeled `AI/Needs-Retry`. If the thread contains a reply from your account and already has a canonical label, that label is kept instead of `Family/Correspondence`.
   - `UNPROCESSED_QUERY`: _(Optional)_ Gmail search that **replaces** the default search for mail to process. On a new install it is used only with `SCOPE_PRESET=custom`. Keep `-label:Processed` and `-label:AI/Manual-Review` in it, or the same threads will be processed again on every run. The default on an existing install is `label:AI/Needs-Retry OR (in:inbox -label:Processed -label:AI/Manual-Review) OR (newer_than:14d -label:Processed -label:AI/Manual-Review -from:me)`.
   - `CUSTOM_PROMPT_RULES`: _(Optional)_ User-specific domain and student attribution rules appended dynamically to the AI prompt without code modifications (e.g. per-child `Family/Kids/<ChildName>` labels).
   - `SCHOOL_DOMAINS`: _(Optional)_ Comma-separated school sender domains used by the teacher 1:1 shield and school-broadcast fast path.
   - `BILLING_SENDER_DOMAINS`: _(Optional)_ Comma-separated local utility / credit-union biller domains for the routine-billing fast path.
   - `NONPROFIT_SENDER_DOMAINS` / `NONPROFIT_SUBJECT_TERMS`: _(Optional)_ Comma-separated local non-profit sender domains / subject terms for the non-profit newsletter fast path.
   - `PROMO_SENDER_TERMS`: _(Optional)_ Comma-separated sender substrings for local businesses whose non-operational mail should be routed to Promotions (schedule/curriculum/forms mail is exempt).
   - `CUSTOM_SUBLABEL_FOLDER_MAP`: _(Optional)_ JSON object mapping sub-labels (exact or `prefix/*`) to specific subfolder names before built-in defaults (for example, routing custom student or telemetry labels into household folders without modifying core code).
   - `ALLOW_DYNAMIC_SUBFOLDERS`: _(Optional)_ Set `'true'` only if unknown sub-labels should auto-create new Drive subfolders instead of falling back to the domain's default subfolder (`false` by default to prevent taxonomy sprawl).

### Step 3: Enable Automated Triggers

Run `setupFiveMinuteTrigger()` in Apps Script under Account #2.

- **New install:** it installs two triggers, classification every 5 minutes and a daily audit. It does not install the weekly purge, and it leaves one you installed yourself alone.
- **Existing install:** it installs three triggers, those two and the weekly purge.

It replaces only this module's own triggers (`processEmailsWithAiClassifier`, `auditEmailClassifications` and, on an existing install, `purgeExpiredEmailsByRetentionPolicy`); other triggers in the project are preserved.

---

## Safety settings

These are Script Properties. `true` and `false` ignore case. A value that is not accepted is logged as `[invalid-setting]` and the cautious choice is used: the purge is off, no attachment is saved, or no mail is processed.

| Script Property           | Values                             | New install | Existing install, when unset             | What it does                                                                                                                              |
| :------------------------ | :--------------------------------- | :---------- | :--------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------- |
| `SCOPE_PRESET`            | `new-mail`, `test-label`, `custom` | `new-mail`  | None: `UNPROCESSED_QUERY` or the default | Limits the mail that is processed. See below.                                                                                             |
| `SCOPE_TEST_LABEL`        | One Gmail label name               | Empty       | Empty                                    | The label for `test-label`. It must exist, and the name must match exactly.                                                               |
| `SAVE_ATTACHMENTS`        | `true`, `false`                    | `true`      | `true`                                   | When `false`, nothing saves an attachment to Drive. `runLiveAttachmentBackfill()` then only reports what is missing.                      |
| `RETENTION_PURGE_ENABLED` | `true`, `false`                    | `false`     | `true`                                   | When `false`, the purge does nothing, even if you run it by hand or an old trigger starts it.                                             |
| `SAFETY_DEFAULTS`         | `safe`, `legacy`                   | `safe`      | `legacy`                                 | Which defaults apply. The script saves it. If it holds anything else, every run stops and logs why. `stopAllTriggers()` still works then. |

`DRY_RUN`, `TRASH_ENABLED`, `PROTECTED_SENDERS` and `PROTECTED_LABELS` apply **only to the weekly purge** so far. See the warning at the top of this README.

**Scope presets**

- `new-mail`: mail that arrived from 7 days before the first run onwards. The start is saved once, in `SAFETY_SCOPE_START`.
- `test-label`: only threads that carry `SCOPE_TEST_LABEL`. Use it to try the script on a few threads you pick.
- `custom`: your own `UNPROCESSED_QUERY`, exactly as you wrote it. Without one, nothing is processed.

A preset wins over `UNPROCESSED_QUERY`, and the log says when the query is ignored. The preset also limits `sweepAllUnreadInboxEmails()` and `runMissedEmailsSweep()`. It also limits `runRealignmentAudit()` and the attachment audit and backfill when you give them no search of your own. It does not limit a search you pass to a function yourself, or the purge.

### The weekly purge

To use the purge on a new install:

1. Set `RETENTION_PURGE_ENABLED` to `true`, `DRY_RUN` to `false` and `TRASH_ENABLED` to `true`. The purge trashes nothing until all three are set.
2. Optional: list senders and labels it must never trash in `PROTECTED_SENDERS` (such as `school.example.com, friend@example.com`) and `PROTECTED_LABELS`.
3. Run `setupWeeklyRetentionTrigger()` once.

To stop it, set `RETENTION_PURGE_ENABLED` to `false`.

### Updating and opting in

**Updating.** Do this in order, because the contract check exists only in the new code. While older code is installed, a trigger that fires ignores the new scope and purge settings. It can classify mail outside your configured scope or run an existing purge.

1. If this is an existing install that has not opted in with `optIn()`, add the Script Property `SAFETY_DEFAULTS` with the value `legacy`. Without it, the script may take your install for a new one.
2. Write down which triggers the project has, then run `stopAllTriggers()` to remove them.
3. Wait for any run that is still in progress to finish (check **Executions** in the Apps Script editor).
4. Replace `code.gs`, `config.gs`, `gitHubSync.gs` and `safety.gs` together, and check that all four are the new versions. A mixed set may stop runs with `[contract-mismatch]`, but do not rely on that.
5. Restore the triggers with `setupFiveMinuteTrigger()`. On a `legacy` install it also creates the weekly purge trigger, as before. If you do not want the purge, delete that `purgeExpiredEmailsByRetentionPolicy` trigger afterwards.

**Rolling back.** Older code ignores the scope and purge settings described here. Remove the triggers first, as in step 2, and leave them removed unless you accept the old behaviour: it works through your whole inbox and can run the purge.

**Opting in.** Run `optIn()` once to give an existing install the new defaults. Settings you have already set keep their values:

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
