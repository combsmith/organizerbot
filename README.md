# OrganizerBot: Inbox, Calendar & Files Automations

_Free automations for Gmail™, Google Calendar™ and Google Drive™ that run entirely in your own Google account._

[![Contributing](https://img.shields.io/badge/contributions-welcome-brightgreen.svg)](https://github.com/combsmith/.github/blob/main/CONTRIBUTING.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

![OrganizerBot](docs/assets/header.jpg)

A collection of personal and household productivity automations built on Google Apps Script (V8). These scripts automate repetitive tasks across Gmail™, Google Calendar™, Google Drive™, Google Docs™, and Google Sheets™, helping you reclaim your time and keep your workspace organized.

Open sourced under the MIT License to help others build and customize their own automation workflows.

> **Runs entirely in your own Google account.** Deploy starter scripts from your browser or install any script directly via Apps Script / `clasp` — no add-on, no subscription, and no CombSmith server in between. [Install in 5 minutes ↓](#-getting-started)

## 📂 Script Catalog

| Script Name                  | Description                                                                                                                                                                                                                                                                                                                                                                                                       | Install Methods           | Entry Point / Trigger                                                                              | Documentation                                           |
| :--------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------ | :------------------------------------------------------------------------------------------------- | :------------------------------------------------------ |
| **Gmail to Drive By Labels** | Automatically archives emails from specific Gmail labels into a Google Doc (text) and Google Drive folder (attachments), with quoted-reply/footer cleaning, thread deduplication, and SHA-256 attachment deduplication.                                                                                                                                                                                           | Browser deployer · Manual | `storeEmailsAndAttachments()` (hourly trigger via deployer-generated `setup()`, or manual trigger) | [View Readme](./src/gmail-to-drive-by-labels/README.md) |
| **Calendar to Sheets**       | Syncs Google Calendar events into a Google Sheet using incremental checkpoints, keeping rows up to date on changes and deletions.                                                                                                                                                                                                                                                                                 | Browser deployer · Manual | `syncAllCalendarsToSheetsGAS()` (use `scheduledCalendarSync()` wrapper for triggers)               | [View Readme](./src/calendar-to-sheets/README.md)       |
| **Calendar to Briefing Doc** | Generates a human-readable weekly (or every-N-days) calendar briefing across all accessible calendars with conflict warnings, calendar source labels, and email delivery.                                                                                                                                                                                                                                         | Browser deployer · Manual | `generateWeeklyBriefing()` (hourly trigger via deployer-generated `setup()`, or manual trigger)    | [View Readme](./src/calendar-to-briefing-doc/README.md) |
| **Gmail AI Classifier**      | Uses Gemini to classify Gmail messages into 7 canonical domain folders, creates native Gmail filters for high-confidence senders, extracts attachments into Drive taxonomy folders, logs summaries to GitHub notes, and runs a 2-year category retention engine and daily audit.                                                                                                                                  | `clasp` · Manual          | `setupFiveMinuteTrigger()` (`processEmailsWithAiClassifier()`, retention, and daily audit)         | [View Readme](./src/gmail-ai-classifier/README.md)      |
| **Drive AI Ingester**        | Classifies documents in Google Drive with Gemini, files them into canonical domain folders using pluggable domain profiles (`domain-profiles.gs`), applies Drive metadata tags, and logs summaries to a GitHub notes repository.                                                                                                                                                                                  | `clasp` · Manual          | `setupFifteenMinuteDriveTrigger()`                                                                 | [View Readme](./src/drive-ai-ingester/README.md)        |
| **Gmail Retention Policy**   | Lightweight 2-stage taxonomy and retention engine that applies explicit `Retention/...` labels (`Retention/30-Days`, `Retention/90-Days`, `Retention/1-Year`, `Retention/Permanent`). Note: `runGmailRetentionAutomation()` classifies and executes retention rules in the same run, so newly labeled expired threads can move to Trash immediately — review and tune both rule sets before starting the trigger. | Manual · `clasp`          | `createHourlyTrigger()` (`runGmailRetentionAutomation()`)                                          | [View Readme](./src/gmail-retention-policy/README.md)   |

## 🚀 Getting Started

### Option A — Manual or `clasp` install (all 6 scripts)

Works for every script in the catalog and runs entirely under your own Google account, so the only permission prompt you see is Google's own authorization dialog for your project.

#### Runtime files to copy per script

Only the top-level runtime files in each script folder are needed — nested `src/` and `tests/` directories are for local Node.js/Jest development only (except `gmail-retention-policy`, noted below).

| Script Folder                                                    | Runtime Files to Copy                                                                                                                                                                                          | Configuration                                                                                                                                                    |
| :--------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`src/gmail-to-drive-by-labels`](./src/gmail-to-drive-by-labels) | `code.gs`, `config.gs`                                                                                                                                                                                         | Edit `getProcessConfig()` in `config.gs`                                                                                                                         |
| [`src/calendar-to-sheets`](./src/calendar-to-sheets)             | `code.gs`, `config.gs`                                                                                                                                                                                         | Edit `SYNC_CONFIGS` in `config.gs`                                                                                                                               |
| [`src/calendar-to-briefing-doc`](./src/calendar-to-briefing-doc) | `code.gs`, `config.gs`                                                                                                                                                                                         | Edit `BRIEFING_CONFIGS` in `config.gs`                                                                                                                           |
| [`src/gmail-ai-classifier`](./src/gmail-ai-classifier)           | `code.gs`, `config.gs`, `gitHubSync.gs`, `appsscript.json`                                                                                                                                                     | Set Script Properties (`GEMINI_API_KEY`, `GITHUB_PAT`, `GITHUB_REPO_OWNER`, `GITHUB_REPO_NAME`, optional tuning keys — see script README)                        |
| [`src/drive-ai-ingester`](./src/drive-ai-ingester)               | `code.gs`, `config.gs`, `gitHubSync.gs`, `domain-profiles.gs`, `appsscript.json`                                                                                                                               | Set Script Properties (`GEMINI_API_KEY`, `GITHUB_PAT`, `GITHUB_REPO_OWNER`, `GITHUB_REPO_NAME`, optional `DOMAIN_PROFILE` / Drive root keys — see script README) |
| [`src/gmail-retention-policy`](./src/gmail-retention-policy)     | `code.gs`, `config.js` (paste as `config.gs`), `appsscript.json`, plus `src/index.js` lines 1–100 pasted as `retention-logic.gs` (omit `module.exports` on lines 102–108; `retention-logic.gs` is a Jest stub) | Edit `getRetentionConfig()` in `config.gs`                                                                                                                       |

#### Browser editor steps

1. **Pick a script** from the catalog above and open its folder and `README.md`.
2. **Create a project:** go to [script.google.com](https://script.google.com/) → **New project**.
3. **Add the runtime files:** replace the default `Code.gs` with `code.gs`, then use **+ → Script** to add each remaining `.gs` file listed above. For `gmail-retention-policy`, paste `config.js` into a script file named `config`, and paste `src/index.js` lines 1–100 (omitting the unguarded `module.exports` block at lines 102–108) into `retention-logic`. For scripts with `appsscript.json`, enable **Project Settings → Show "appsscript.json" manifest file in editor** and replace its contents.
4. **Configure:** update `config.gs` or add the required keys under **Project Settings → Script Properties**, following that script's `README.md`.
5. **Run once and authorize:** select the script's entry-point or trigger-installer function from the dropdown and click **Run**. Google asks you to approve access for your own project.
6. **Schedule it:**
   - **Gmail AI Classifier**, **Drive AI Ingester**, and **Gmail Retention Policy** include self-installing trigger functions (`setupFiveMinuteTrigger()`, `setupFifteenMinuteDriveTrigger()`, and `createHourlyTrigger()`).
   - **Gmail to Drive By Labels** and **Calendar to Briefing Doc**: open **Triggers** (clock icon) → **Add Trigger** → choose the main function (`storeEmailsAndAttachments` or `generateWeeklyBriefing`) and a time-driven interval.

   > **Calendar to Sheets:** do not schedule `syncAllCalendarsToSheetsGAS` directly. Time-driven triggers pass an event object as the first argument, which that function would read as a start date, so the sync would silently do nothing. Add this wrapper to your project and schedule `scheduledCalendarSync` instead:
   >
   > ```js
   > function scheduledCalendarSync() {
   >   syncAllCalendarsToSheetsGAS()
   > }
   > ```

#### `clasp` install (optional, recommended for multi-file scripts)

For scripts that include `appsscript.json`, you can push from a separate directory using [`@google/clasp`](https://github.com/google/clasp). `gmail-ai-classifier` and `drive-ai-ingester` each include a `.claspignore` that excludes tests and `src/index.js` (`gmail-retention-policy` does not have a `.claspignore`; copy its runtime files listed above into a clean directory before pushing, stripping lines 102–108 from `src/index.js`):

```sh
mkdir -p ~/my-organizerbot-project && cd ~/my-organizerbot-project
npx @google/clasp login
npx @google/clasp create --type standalone --title "My Automation"
cp <path-to-repo>/src/drive-ai-ingester/{code.gs,config.gs,gitHubSync.gs,domain-profiles.gs,appsscript.json} .
npx @google/clasp push
```

See each script's `README.md` for its exact copy command and required Script Properties.

### Option B — Browser-based deployment (beta)

The [deployment page](https://organizerbot.combsmith.com/deploy/) creates Apps Script projects, uploads code, and writes `config.gs` for you — with label/calendar dropdowns and Google Drive pickers. It currently supports the three starter scripts:

- **Gmail to Drive By Labels**
- **Calendar to Sheets**
- **Calendar to Briefing Doc**

Use Option A for **Gmail AI Classifier**, **Drive AI Ingester**, and **Gmail Retention Policy**.

It signs in through a shared OAuth client. If Google shows an "unverified app" screen or refuses the sign-in, use Option A instead.

The page is published as **OrganizerBot**. It runs only in your browser and never sends your Google data or sign-in token to CombSmith. Deployed project IDs are stored locally in your browser. [Homepage](https://combsmith.com/organizerbot/) · [Privacy policy](https://combsmith.com/organizerbot/privacy)

#### One-time prerequisite

Enable the **Google Apps Script API** in your Google account at [script.google.com/home/usersettings](https://script.google.com/home/usersettings) (otherwise deployment fails until it is turned on).

#### Deployment steps

1. **Open the deployment page** — visit [organizerbot.combsmith.com/deploy/](https://organizerbot.combsmith.com/deploy/), or serve `deploy/index.html` from an authorized origin.
2. **Step 1 — Sign in with Google** — grant permission to create/update Apps Script projects, read your Gmail labels and calendars, pick Drive files, and read your email address for default briefing recipients. Fork maintainers who want their own client ID: see the GCP setup section below.
3. **Step 2 — Choose scripts to deploy** — select one or more starter scripts and click **Deploy to my account**.
   - Projects are created as `OrganizerBot – <Script Name>`.
   - Existing deployments created with this app are auto-detected and shown with a **Deployed** or **Update available** badge (based on the `// @version` header in `code.gs`). To update in place while preserving `config.gs` and any separate custom files (such as `wrapper.gs`), click **Update** on the card in Step 3 (which replaces `code.gs` and `setup.gs`). Clicking **Deploy** / **Update & Deploy** / **Re-deploy** in Step 2 replaces the entire project file list (`code.gs`, `config.gs`, `setup.gs`), overwriting `config.gs` and removing any custom files.
   - Under `drive.file`, Drive only lists projects created with this app. If you deployed earlier in another browser or cleared storage, expand **Deployed earlier from another browser? Link an existing project** and paste the Project ID or `https://script.google.com/d/<ID>/edit` URL before deploying to avoid duplicates.
4. **Step 3 — Configure your scripts** — click **Configure** on each deployed card:
   - Use **+ New Label** to create a Gmail trigger label and its `-archived` counterpart inline.
   - Use the **Google Drive Picker** (supports My Drive and Shared Drives) to select Docs, folders, and spreadsheets.
   - Choose calendars, recipient, frequency (`Weekly` or `Every N days`), day, and hour for **Calendar to Briefing Doc**.
   - Click **Save Configuration** to write `config.gs` directly to your project. Each card also provides **Update** (when a newer version is available) and a direct **Open in Apps Script ↗** link.
5. **Activate the schedule** — the deployer uploads a `setup.gs` file containing `setup()` but does not run it automatically. Open the new project, select `setup` in the function dropdown, click **Run**, and approve Google's authorization prompt. This creates the hourly time-driven trigger; until you run it, nothing runs automatically.

   > **Calendar to Sheets:** do not run `setup` as generated. It schedules `syncAllCalendarsToSheetsGAS` directly, which silently does nothing. Put the `scheduledCalendarSync` wrapper from Option A in its own separate script file (e.g. `wrapper.gs`, **not** inside `code.gs`) so Step 3 **Update** preserves it, change `HOURLY_TRIGGER_FN` in `setup.gs` to `'scheduledCalendarSync'`, then run `setup`. If you redeploy from Step 2, re-add `wrapper.gs`; after either a Step 2 redeploy or a Step 3 **Update**, restore `HOURLY_TRIGGER_FN = 'scheduledCalendarSync'` in `setup.gs` before running `setup` again.

> **Optional self-hosted installer (`gas-installer/`):** This repository also includes a standalone Apps Script Web App (`gas-installer/Code.gs`, `gas-installer/Index.html`, `gas-installer/appsscript.json`) that can deploy **Gmail to Drive By Labels** and **Calendar to Sheets** from GitHub. See [`docs/deployment-guide.md`](./docs/deployment-guide.md) for details.

## ⚙️ GCP & OAuth Setup (For Fork Maintainers)

If you fork this repository and want to host your own copy of the browser deployer (`deploy/index.html`) or the `gas-installer/` Web App, configure your own Google Cloud Platform project first.

### Automated setup (recommended — IaC)

This repository includes a keyless Workload Identity Federation bootstrap script, Terraform configuration, and CI workflows:

- See [`docs/gcp-setup.md`](./docs/gcp-setup.md) for the full guide using `./scripts/bootstrap-gcp-organizerbot.sh`, `infra/terraform/`, and `.github/workflows/terraform.yml`.
- Validate your deployed `OAUTH_CLIENT_ID` and authorized JavaScript origins (note: branding URL checks target CombSmith's hardcoded `BRANDING_URLS` unless `--skip-network` is passed) with:

  ```bash
  OAUTH_CLIENT_ID="<your-client-id>" \
    node scripts/check-oauth-config.js --require-origin https://<your-host>
  ```

### Manual checklist

#### Step 1: Enable Required APIs

In the [Google Cloud Console](https://console.cloud.google.com/), go to **APIs & Services → Library** and enable:

| API                        | Used for                                                                       |
| :------------------------- | :----------------------------------------------------------------------------- |
| **Google Apps Script API** | Creating and updating Apps Script projects (Steps 2–3)                         |
| **Gmail API**              | Listing and creating Gmail labels for config dropdowns (Step 3)                |
| **Google Calendar API**    | Listing calendars for config dropdowns (Step 3)                                |
| **Google Drive API**       | Drive Picker selections and discovering app-created projects (Steps 2–3)       |
| **Google Picker API**      | Rendering the Drive Picker dialog for Docs, folders, and spreadsheets (Step 3) |

#### Step 2: Configure the OAuth Consent Screen

1. Navigate to **APIs & Services → OAuth consent screen** (or **Google Auth Platform**). Set Audience to **External** if anyone outside your organization should use it.
2. Add the following OAuth scopes required by `deploy/index.html`:

   | Scope                                               | Purpose                                                                                   |
   | :-------------------------------------------------- | :---------------------------------------------------------------------------------------- |
   | `https://www.googleapis.com/auth/script.projects`   | Create, read, and update Apps Script projects                                             |
   | `https://www.googleapis.com/auth/drive.file`        | Drive Picker selections and projects created by this app (non-sensitive)                  |
   | `https://www.googleapis.com/auth/gmail.labels`      | Read and create Gmail labels in config dropdowns                                          |
   | `https://www.googleapis.com/auth/calendar.readonly` | Read calendar list for config dropdowns                                                   |
   | `email`                                             | Read the signed-in user's email address for status display and default briefing recipient |

3. Add test users while in **Testing** mode, then publish when ready.

#### Step 3: Create an OAuth Client ID

1. Navigate to **APIs & Services → Credentials**.
2. Click **Create Credentials → OAuth client ID** → **Web application**.
3. Under **Authorized JavaScript origins**, add the origin(s) serving `deploy/index.html` (e.g. `https://<your-username>.github.io`, your custom domain, or `http://localhost:<port>`).
4. Copy the generated **Client ID** and update `OAUTH_CLIENT_ID` in `deploy/index.html` (`PICKER_APP_ID` is derived automatically from its numeric prefix).
5. Set the `OAUTH_CLIENT_ID` GitHub Actions repository variable so `.github/workflows/oauth-config-check.yml` validates your configuration in CI.

#### Step 4: (Optional) Link Your GCP Project to `gas-installer`

If you self-host the `gas-installer/` Web App, enter your GCP **Project Number** under **Project Settings → Google Cloud Platform (GCP) Project** in that Apps Script project.

## 🛠️ Development & Testing

Requirements: **Node.js 20+** and `npm`.

```bash
npm install
npm test                                    # Jest unit tests (--runInBand)
npx jest "src/<script-name>/tests"          # Run tests for a single script
npm test -- --coverage && node scripts/check-coverage.js
npx playwright install --with-deps chromium # One-time Chromium install for E2E
npm run test:e2e                            # Playwright UI tests
npm run typecheck                           # TypeScript check (noEmit)
npm run check                               # Prettier check + ESLint + No-PII scanner
npm run format                              # Auto-format with Prettier
```

For architecture notes, component inventories, and contributor conventions, see [`docs/index.md`](./docs/index.md) and [`AGENTS.md`](./AGENTS.md).

## 💼 Commercial Support & Custom Automation

Need enterprise Google Workspace automation, custom Apps Script connectors, or tailored workflow integrations?

Commercial services are offered through **[CombSmith LLC](https://combsmith.com)**:

- **Standard SLA & Priority Support:** $199/month per organization for managed automations, bug triage, and maintenance.
- **Custom Apps Script & Workspace Engineering:** $250/hour for bespoke connectors, Drive/Docs/Gmail automation, and security compliance.
- **Consulting & Implementation:** Architectural guidance, migration to GCP cloud functions, and enterprise deployment.

For commercial inquiries, email [support@combsmith.com](mailto:support@combsmith.com) or visit [combsmith.com](https://combsmith.com).

---

## 🤝 Contributing

Contributions are welcome! Please review the org-wide [Contributing Guide](https://github.com/combsmith/.github/blob/main/CONTRIBUTING.md) and [Security Policy](https://github.com/combsmith/.github/blob/main/SECURITY.md).

1. Fork the repository.
2. Create a feature branch (`git checkout -b feature/AmazingScript`).
3. Commit your changes.
4. Open a Pull Request.

## 📄 License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.

---

_Note: These scripts are provided "as is". Always test on a small batch of data before running on important files._

## Trademarks

Gmail, Google Calendar, Google Drive, Google Docs, Google Sheets, Google Workspace and Google Apps Script are trademarks of Google LLC. OrganizerBot is an independent open-source project and is not affiliated with or endorsed by Google.
