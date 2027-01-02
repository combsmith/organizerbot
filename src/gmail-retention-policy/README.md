# Tag-Based Gmail Retention & Taxonomy Automation

A lightweight, 2-Stage Google Apps Script engine that classifies incoming emails into a structured taxonomy and applies explicit `Retention/...` tags (`Retention/30-Days`, `Retention/90-Days`, `Retention/1-Year`, `Retention/Permanent`, etc.) for 100% observability and manual control in Gmail.

## Features

- **Decoupled 2-Stage Architecture**: Separates label taxonomy classification from retention purge execution.
- **100% Observability**: See threads carrying `Retention/30-Days` or `Retention/90-Days` in the Gmail UI. Threads can be labeled and trashed in the same run, so labels are not a preview. For a preview, see [Preview](#preview).
- **Manual Control & Overrides**: Change an email's label in Gmail to `Retention/Permanent` to save it forever, or add `Retention/30-Days` to expedite cleanup.
- **Inbox Auto-Archiving**: Archives older labeled emails out of the main Inbox view (`Retention/Archive-60-Days`) without deleting them.
- **Preview, Protection and Undo**: A new install starts with a preview and trashes nothing until you turn that on. See [Safety settings](#safety-settings).
- **Self-Installing Trigger**: Runs automatically every hour via background time-driven trigger.

## Setup

**New or existing install?** A new install previews first: it changes nothing until you set `DRY_RUN` to `false`, and trashes nothing until you also set `TRASH_ENABLED` to `true`. An install from before these settings keeps working as it did, unless its owner [opts in](#opting-in). The tool works out which one it is on its first run and saves the answer in the Script Property `SAFETY_DEFAULTS` (`safe` or `legacy`).

> [!WARNING]
> **On an existing install that has not opted in, this tool moves email to Trash without asking.** It applies labels and trashes matching threads in the same hourly run, so a thread can be labeled and trashed before you ever see the label. Such an install has no preview mode until you [opt in](#opting-in).
>
> With the sample rules in `config.gs`, it trashes:
>
> - **Promotions** threads containing a message older than 90 days
> - **Social** threads containing a message older than 30 days
>
> Newer messages in a matched thread go to Trash too. (On a new or opted-in install, every message must be that old.)
>
> Other sample rules also trash mail, after 30 days to 3 years. Review every entry in `classificationRules` and `executionRules` before running `createHourlyTrigger()`. Running `runGmailRetentionAutomation()` by hand trashes mail too.

### Files to paste

Create a project at [script.google.com](https://script.google.com/), then paste the full contents of each file, unmodified, in this order:

1. [`config.gs`](./config.gs): add a script file named `config`.
2. [`safety.gs`](./safety.gs): add a script file named `safety`. This is shared safety code (settings, protection, pause and uninstall). The tool does not run without it.
3. [`retention-logic.gs`](./retention-logic.gs): add a script file named `retention-logic`.
4. [`code.gs`](./code.gs): replace the contents of the default `Code.gs`.
5. [`appsscript.json`](./appsscript.json): turn on **Project Settings → Show "appsscript.json" manifest file in editor**, then replace its contents.

The `src/` and `tests/` folders are for local development only. Do not paste them.

### New install or opting in

A new install, and an existing one that opts in, needs two files from another folder. Without them it changes nothing and logs why. If you are only [updating](#updating) an existing install, do not add them.

- [`safety-sheet.gs`](../safety/optional/gmail-retention-policy/safety-sheet.gs): add a script file named `safety-sheet`. It writes the preview, the journal and the undo.
- [`appsscript.json`](../safety/optional/gmail-retention-policy/appsscript.json): use this one **instead of** the `appsscript.json` listed above. It also turns on the Gmail advanced service.

`safety-sheet.gs` uses Google Sheets, so Google asks you to authorize the project again, now with access to your spreadsheets. Run a function by hand once and approve it: an hourly run cannot ask you.

### Configure and start

1. Edit `getRetentionConfig()` in `config.gs` to define your own search queries and retention rules. Keep the `safetyContract: 1` line.
2. Run `runGmailRetentionAutomation()` once, approve the Google authorization prompt, and read the [preview](#preview).
3. Run `createHourlyTrigger()` once to install the hourly background automation.
4. When the preview looks right, set the Script Property `DRY_RUN` to `false`. Set `TRASH_ENABLED` to `true` when you also want mail to go to Trash.

> [!IMPORTANT]
> Always use `createHourlyTrigger()`. If you add the trigger by hand before any function has run, the tool stops and asks you to set `SAFETY_DEFAULTS`. With a `config.gs` that has no `safetyContract` line it cannot notice this: it takes the project for an existing install and starts trashing.

## Safety settings

Add these under **Project Settings → Script Properties**. `true` and `false` ignore case. If a value is not accepted, the tool logs `[invalid-setting]` and makes the cautious choice.

| Script Property     | Values                | New install | Existing install, when unset | What it does                                                                                                 |
| :------------------ | :-------------------- | :---------- | :--------------------------- | :----------------------------------------------------------------------------------------------------------- |
| `DRY_RUN`           | `true`, `false`       | `true`      | `false`                      | Preview only. Nothing in Gmail changes.                                                                      |
| `TRASH_ENABLED`     | `true`, `false`       | `false`     | `true`                       | When `false`, a thread that would be trashed gets the label `OrganizerBot/Review (retention)` instead.       |
| `PROTECTED_SENDERS` | Addresses and domains | Empty       | Empty                        | Threads with a message from one of these are never archived or trashed. `example.com` covers its subdomains. |
| `PROTECTED_LABELS`  | Gmail label names     | Empty       | Empty                        | Threads with one of these labels, or a label nested under it, are never archived or trashed.                 |
| `SAFETY_DEFAULTS`   | `safe`, `legacy`      | `safe`      | `legacy`                     | Which defaults apply. The tool saves it.                                                                     |

Separate list entries with commas, such as `school.example.com, friend@example.com`. If an entry cannot be read, nothing is archived or trashed until you correct it. A label name that matches no label is logged on each run. Protected threads can still get labels.

The rest of this section describes a new or opted-in install.

**Age.** A thread is archived or trashed only when its **newest** message is older than the age in the rule. The tool reads the age from the rule's `query` (`older_than:90d`, `before:2020/1/31` and similar). A month counts as 31 days and a year as 366. A date counts from up to 14 hours earlier, because the time zone is not certain. If an age cannot be read, the rule does nothing and the log says so. Add the age to that rule in `config.gs`, for example `olderThan: '90d'`. A rule with no age has no age limit and can act on new mail. Add `older_than:30d` to its query, or `olderThan: '30d'` to the rule, if you want one.

**Searches.** Gmail looks at one message at a time, so a reply without the label `Retention/Permanent` can be found by `-label:Retention/Permanent` although the rest of its thread has the label. The tool therefore checks the labels again for the whole thread:

- An `executionRules` search that leaves out a label, anywhere in it, never acts on a thread that has the label on any message. This also works in groups and with `OR`, such as `-{label:Keep label:Retention/Permanent}`.
- The same goes for `in:inbox`, `-in:inbox` and `-has:userlabels`. Other conditions with a `-`, such as `-from:` or `-is:starred`, still count for single messages only. Use `PROTECTED_SENDERS` and `PROTECTED_LABELS` to keep whole threads.
- If a search cannot be read, for example because a bracket or quote is missing, the rule does nothing and the log and the preview say so. Write `OR` in capitals. A `classificationRules` search that cannot be read still adds its labels, and the log says so.

**Order of the rules.** A thread gets the labels of every classification rule that finds it. A rule that asks for or leaves out a label of another rule, such as `-label:Retention/*` or `has:nouserlabels`, comes after the others. If two rules share a `taxonomyLabel` but not the `retentionTag`, a thread can get both tags. If one of them finds a thread only after the other has sorted it, the thread is not archived or trashed, and the log and the preview say why. The same happens if you remove one of the two tags from such a thread by hand. All `trash` rules come before the `archive` rules.

**Threads held for review.** While `TRASH_ENABLED` is `false`, later runs skip a thread with the label `OrganizerBot/Review (retention)`. A new message in the thread ends the hold, as long as the journal still has its row (30 days). When you set `TRASH_ENABLED` to `true`, held threads are checked again: those that are due go to Trash, and the others lose the label. On an existing install, set it to `true` rather than deleting it, or the label stays on.

**Limits.** One run looks at up to 250 threads, and one day at up to 2,000. Previews use at most 20 minutes a day. The next run continues where the last one stopped. Nothing is archived or trashed until each label search has reached its end, so a large mailbox can take days to get that far. After that, labeling and the other rules take turns. A thread with mail from the last 10 minutes is not archived or trashed yet. A thread that could not get all its labels is left alone until it has them.

### Preview

While `DRY_RUN` is on, each run fills in the `Plan` tab of a Google Sheet named `OrganizerBot Review - gmail-retention-policy` in your Google Drive. It has one row per thread, with what would change and why. That includes threads that would get a label and then be archived or trashed in the same run.

- A large mailbox takes several runs. Until they have followed every rule to its end, the row of a thread that matches several rules can show the result of only some of them.
- After you change a rule or a setting, older rows show `out of date` until a run reaches them again. A row also gets this status when a rule no longer finds the thread, and keeps it if no other rule does.
- If the tool cannot be sure, the `Note` column says that the result may differ or that a rule may not apply.
- The Sheet holds subjects and senders. The tool never shares it.

### Undo

Each live run is written to the `Journal` tab before it changes anything, and can be undone for 30 days:

1. Run `undoRun()`. It lists the latest run IDs in the log.
2. Save the ID you want as the Script Property `SAFETY_UNDO_RUN_ID`, and run `undoRun()` again.
3. The tool is now paused. Change your rules or settings, then run `resumeAll()`.

Undo restores labels, the inbox and mail from Trash. It leaves alone what you changed yourself since then, and the `Journal` tab says so. An existing install that has not opted in has no journal. You can restore its trashed mail from Trash by hand for about 30 days.

### Pause and uninstall

These work on every install.

- `pauseAll()` removes the hourly trigger and stops a run in progress.
- `resumeAll()` brings the trigger back.
- `uninstall()` stops the tool for good. It keeps your mail, labels, settings and the Sheet, and logs how to remove what is left. `undoRun()` still works. To start again, run `createHourlyTrigger()`.

## Updating

Replace all files together while the tool is stopped. Older code ignores every setting above and can trash mail.

1. Look at the Script Property `SAFETY_DEFAULTS`. If it is `safe` or `legacy`, do not change it. If it has no value and you used this tool before it had a preview, add it with the value `legacy`. On an install that previews first, `legacy` would make the next run trash mail without asking.
2. Run `pauseAll()`. If your version does not have it, delete the trigger on the **Triggers** page instead.
3. Wait until **Executions** shows no active run.
4. Replace `code.gs`, `retention-logic.gs` and `safety.gs` (add it if it is missing), and `safety-sheet.gs` if you have it. Keep your own `config.gs` and `appsscript.json`. If the files do not match, the tool stops and logs `[contract-mismatch]`.
5. Run `resumeAll()`, or `createHourlyTrigger()` if you deleted the trigger by hand.

Follow the same steps to go back to an older version, which then trashes mail as described in the warning at the top.

### Opting in

To give an existing install the preview, undo and the other new defaults:

1. Update it as described above, but leave out step 5.
2. Add the two files listed under [New install or opting in](#new-install-or-opting-in).
3. Run `optIn()`, and approve the authorization prompt. Settings you have already set keep their values.
4. Set the Script Property `DRY_RUN` to `true`. `optIn()` keeps a `DRY_RUN` or `TRASH_ENABLED` you set before, so without this the next run can still trash mail.
5. Run `resumeAll()`, or `createHourlyTrigger()` if you deleted the trigger by hand. The next run is a preview.

To go back, set `SAFETY_DEFAULTS` to `legacy`.

## Development

`retention-logic.gs` is an exact copy of `src/index.js`, which the unit tests cover. After editing `src/index.js`, run this from the repository root (a test fails if the two files differ):

```sh
cp src/gmail-retention-policy/src/index.js src/gmail-retention-policy/retention-logic.gs
```

`safety.gs` is an exact copy of [`src/safety/index.js`](../safety/index.js), shared with the other tools. Edit it there; its header has the copy command. [`safety-sheet.gs`](../safety/optional/gmail-retention-policy/safety-sheet.gs) is a copy of [`src/safety/sheet.js`](../safety/sheet.js) in the same way. The rules both follow are in [ADR 0002](../../docs/adr/0002-adoption-safety-contract.md).
