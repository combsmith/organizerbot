# Deployment Guide

**Generated:** 2026-03-28 | **Scan Level:** Exhaustive

## Deployment Model

Scripts deploy into the **user's own Google Apps Script environment**. There is no centralized server — each user gets their own copy of the script running under their Google account permissions.

## Deployment Methods

### Method 1: Browser-Based Deployment (Recommended)

**Tool:** `deploy/index.html` — static SPA served from GitHub Pages or a local web server. Serve the repository root: the page reads `tools.json` from the folder above `deploy/`, so opening the file directly does not work.

**Flow:**

1. Open the page (`/deploy/`) in browser
2. Turn on the Google Apps Script API at [script.google.com/home/usersettings](https://script.google.com/home/usersettings) (off by default)
3. Sign in with Google (OAuth via Google Identity Services)
4. Read each script's risk level and what it reads, changes, sends and deletes, then select script(s) to deploy
5. Click Deploy — creates a GAS project in the browser's time zone with source files from GitHub
6. Configure — interactive UI to select Gmail labels, calendars, Drive resources
7. Configuration is written directly to `config.gs` in the user's GAS project
8. For a tool that needs a Gemini key, the page lists the steps for adding it in the GAS editor. The page never handles the key
9. User runs the tool's install function (`install.function` in `tools.json`) once in the GAS editor. For tools without their own, the page writes `setup()`, which creates an hourly trigger

**Deploying again:** Re-deploy and Update replace the tool's code files, and add any that are missing. The manifest (including its time zone) and any files the user added are kept. `config.gs` is kept when `tools.json` lists a setting with `"store": "config"`; otherwise it is code and is replaced. If the existing project cannot be read, Re-deploy stops without uploading anything.

**Tools with safety settings:** When a tool has a `safety` entry in `tools.json`, a new project also gets those files from `src/safety/optional/<tool>/` and a generated `safety-settings.gs`, so it starts in dry run ([ADR 0002](adr/0002-adoption-safety-contract.md), decision 4). An existing project never gains them. Its `safety-sheet.gs` is refreshed if it has one, and its settings are not changed.

**Uninstall:** The steps come from `stop` in `tools.json`. The page cannot see or remove triggers, so it never says that a tool has stopped.

**Time zone:** Scripts run in the project's time zone. If the browser does not report a usable zone, new projects use `Etc/UTC`. To change the zone of an existing project, use Project Settings in the GAS editor.

**OAuth Scopes Required:**

| Scope               | Purpose                                               |
| ------------------- | ----------------------------------------------------- |
| `script.projects`   | Create and update Apps Script projects                |
| `drive.file`        | Drive Picker selections and projects this app created |
| `gmail.labels`      | Read existing Gmail labels and create new ones        |
| `calendar.readonly` | Read calendar list for dropdowns                      |

**Features:**

- Inline Gmail label creation directly from the configuration UI
- Config persistence: Configure loads the saved values from the project's `config.gs`, and saving without edits changes nothing
- Multiple configurations per script: the form edits the first entry in `config.gs` and keeps the others, which are edited in the GAS editor
- A `config.gs` with custom code the form cannot read is left unchanged and must be edited in the GAS editor
- Version detection and in-place updates
- localStorage for idempotency tracking

### Method 2: Manual Copy-Paste

1. Navigate to script folder (e.g., `src/gmail-to-drive-by-labels/`)
2. Copy `code.gs` and `config.gs` into a new [Google Apps Script project](https://script.google.com/)
3. Edit `config.gs` with your resource IDs
4. Follow script-specific README for setup

### Method 3: Legacy GAS Installer (gas-installer/)

A Google Apps Script web app that fetches source from GitHub and creates projects via the Apps Script API. Simpler UI, fewer features than the browser deployment page.

## Post-Deployment Setup

### Setting Up Triggers

After deployment, users must configure time-based triggers in the GAS editor:

| Script                   | Trigger Function              | Recommended Schedule |
| ------------------------ | ----------------------------- | -------------------- |
| gmail-to-drive-by-labels | `storeEmailsAndAttachments`   | Every 5-15 minutes   |
| calendar-to-sheets       | `syncAllCalendarsToSheetsGAS` | Every 15-60 minutes  |

### GCP Setup (Fork Maintainers Only)

If you fork this repository and want the browser deployment to work:

1. **Enable APIs** in Google Cloud Console:
   - Google Apps Script API
   - Gmail API
   - Google Calendar API
   - Google Drive API

2. **Configure OAuth Consent Screen:**
   - Set to External
   - Add required scopes (`script.projects`, `drive.file` — remove `drive.readonly` if present, `gmail.labels`, `calendar.readonly`)
   - Add test users while in Testing mode

3. **Create OAuth Client ID:**
   - Type: Web application
   - Add authorized JavaScript origins (GitHub Pages URL or localhost)
   - Copy Client ID into `deploy/index.html` (`OAUTH_CLIENT_ID` constant)
   - Ensure scopes match: `script.projects`, `drive.file`, `gmail.labels`, `calendar.readonly`

## CI/CD Pipeline

CI runs automatically on push to `main` and on pull requests:

```text
PR opened/updated
    │
    ├── ci.yml ──────── Lint, format, typecheck
    │                   Auto-fix + push on same-repo PRs
    │
    ├── nodejs-tests.yml ── Jest unit tests (all packages)
    │
    ├── playwright-tests.yml ── Playwright E2E tests
    │
    ├── coverage.yml ──── Coverage enforcement (100% lines)
    │
    └── codeql-analysis.yml ── Security scanning
```

**Dependabot:** Weekly checks for npm and GitHub Actions updates. Minor/patch updates auto-merge via `dependabot-automerge.yml` using a GitHub App token.

## No Server Infrastructure

This project has **no server-side deployment**. All code runs either:

- In the user's Google Apps Script environment (production)
- In the user's browser (deployment UI)
- In GitHub Actions (CI/CD)
- On the developer's machine (local testing)
