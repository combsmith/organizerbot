# Tag-Based Gmail Retention & Taxonomy Automation

A lightweight, 2-Stage Google Apps Script engine that classifies incoming emails into a structured taxonomy and applies explicit `Retention/...` tags (`Retention/30-Days`, `Retention/90-Days`, `Retention/1-Year`, `Retention/Permanent`, etc.) for 100% observability and manual control in Gmail.

## Features

- **Decoupled 2-Stage Architecture**: Separates label taxonomy classification from retention purge execution.
- **100% Observability**: See threads carrying `Retention/30-Days` or `Retention/90-Days` in the Gmail UI. Threads can be labeled and trashed in the same run, so this is not a preview of what will be deleted.
- **Manual Control & Overrides**: Change an email's label in Gmail to `Retention/Permanent` to save it forever, or add `Retention/30-Days` to expedite cleanup.
- **Inbox Auto-Archiving**: Archives older labeled emails out of the main Inbox view (`Retention/Archive-60-Days`) without deleting them.
- **Self-Installing Trigger**: Runs automatically every hour via background time-driven trigger.

## Setup

> [!WARNING]
> **This tool moves email to Trash.** It applies labels and trashes matching threads in the same hourly run, so a thread can be labeled and trashed before you ever see the label. There is no preview mode yet.
>
> With the sample rules in `config.gs`, it trashes:
>
> - **Promotions** threads containing a message older than 90 days
> - **Social** threads containing a message older than 30 days
>
> Newer messages in a matched thread go to Trash too.
>
> Other sample rules also trash mail, after 30 days to 3 years. Review every entry in `classificationRules` and `executionRules` before running `createHourlyTrigger()`. Running `runGmailRetentionAutomation()` by hand trashes mail too.

### Files to paste

Create a project at [script.google.com](https://script.google.com/), then paste the full contents of each file, unmodified, in this order:

1. [`config.gs`](./config.gs): add a script file named `config`.
2. [`safety.gs`](./safety.gs): add a script file named `safety`. This is shared safety code (settings, protection, pause and uninstall). The tool does not use it yet.
3. [`retention-logic.gs`](./retention-logic.gs): add a script file named `retention-logic`.
4. [`code.gs`](./code.gs): replace the contents of the default `Code.gs`.
5. [`appsscript.json`](./appsscript.json): turn on **Project Settings → Show "appsscript.json" manifest file in editor**, then replace its contents.

The `src/` and `tests/` folders are for local development only. Do not paste them.

### Configure and start

1. Edit `getRetentionConfig()` in `config.gs` to define your own search queries and retention rules.
2. Review the rules against the warning above.
3. Run `createHourlyTrigger()` once to install the hourly background automation, and approve the Google authorization prompt.

## Development

`retention-logic.gs` is an exact copy of `src/index.js`, which the unit tests cover. After editing `src/index.js`, run this from the repository root (a test fails if the two files differ):

```sh
cp src/gmail-retention-policy/src/index.js src/gmail-retention-policy/retention-logic.gs
```

`safety.gs` is an exact copy of [`src/safety/index.js`](../safety/index.js), shared with the other tools. Edit it there; its header has the copy command.
