# Drive AI Ingester

Google Apps Script (V8) engine that classifies documents in Google Drive with
Gemini, files them into canonical domain folders, applies Drive description
tags and can log a summary to a GitHub notes repository.

Read [What it changes](#what-it-changes) before you install the trigger: the
script renames, moves and trashes files. To preview it first (in part), use a
[dry run](#dry-run), which only covers part of a large Drive.

## What it changes

**Which files it acts on.** Only files you own, of these types: Google Docs,
PDF, plain text, Markdown, CSV, JPEG, PNG, Word (`.docx`), Excel (`.xlsx`) and
PowerPoint (`.pptx`), plus
shortcuts (cleanup only). It looks in:

- the **top level of My Drive**, unless `DRIVE_ROOT_FOLDER_ID` or
  `DRIVE_ROOT_FOLDER_NAME` is set, in which case that folder's top level is
  used instead. Google Docs loose at the top level are left alone;
- the `00_Inbox` folder there;
- the domain folders (`01_Household` … `07_Community_NonProfit`) and everything
  inside them, down to 10 folder levels below the domain folder. Files nested
  deeper are skipped. If neither root property is set, any folder you have with one of
  these names counts, wherever it is in Drive, including old copies such as
  `Backup/01_Household`.

Each run files up to 10 documents. Files already tagged `[AI_INDEXED]` in their
description are skipped.

**What it does to them**

- **Renames** files whose names are not already in its standard format, usually
  `YYYY-MM-DD - <Org> - <Title>.<ext>`. This includes files already sitting in a
  domain subfolder. Google Docs are renamed only if the name is generic (such as
  `Untitled document`), made up only of digits and the letters a-f (such as `2024-01-15` or `Cafe`), contains characters such as `/` or `:`, or contains `(conflicted copy` or `(case conflict` (sync-conflict names such as `Budget (conflicted copy)`).
- **Moves** files from the top level, `00_Inbox` or directly inside a domain
  folder into `<domain>/<subfolder>`, creating folders as needed. Files already
  in a domain subfolder are not moved.
- **Tags** files by adding to the Drive description and setting Drive file
  properties. Document contents are not edited.
- **Trashes**, up to `MAX_CLEANUP_TRASH_PER_RUN` files per run (default 10,
  limited to 1–50):
  - exact duplicates: same checksum and size as another file in the same folder
    or in the folder it would be filed into;
  - empty (0-byte) PDF, JPEG, PNG, Word, Excel and PowerPoint files;
  - shortcuts whose target is in the trash.

  Files changed in the last `CLEANUP_MIN_AGE_MINUTES` (default 2) are not
  trashed.

- **Writes a note to GitHub** for each filed document when `GITHUB_PAT` is set.
  Set `GITHUB_PAT`, `GITHUB_REPO_OWNER` and `GITHUB_REPO_NAME` together. If the
  note cannot be written, including when the owner or repo name is missing, the
  file is not filed and is sent to Gemini again on later runs.
  **Use a private repository.** Notes include file names, people, summaries,
  Drive links and your account email. The script does not check this.

**Original names are kept, with limits.** When a file is renamed, its old name
is saved in the `ai_orig_name` file property (Drive API `properties`; not shown
in the Drive web interface). Names too long for one property continue in
`ai_orig_name_1`, `ai_orig_name_2` and so on, up to 19 continuation properties.
A name longer than about 2,122 UTF-8 bytes cannot be stored and keeps failing on
every retry. The rename happens before the properties are written. If that write
fails, the file stays renamed, the original name is not yet saved, and the
write is retried on later runs.

**What is sent to Gemini.** The file name, its folder path and up to the first
3,000 characters of text. PDFs and images are sent whole, up to 15 MB; larger
ones are not sent and are skipped. For CSV and Excel files only the name and
path are sent, unless `INGEST_TABULAR_CONTENT` is `true`, in which case at most
1,500 characters are sent, after some patterns are redacted (emails, phone, card and Social Security
numbers, long numbers, some API keys). Names, addresses, dates and amounts are
still sent.

### Dry run

Set the Script Property `DRIVE_INGESTER_CLEANUP_DRY_RUN` to `true`, then run
`processDriveFilesWithAiIngester`. Despite "cleanup" in the name, it covers all
writes: nothing is renamed, moved, tagged, trashed or written to GitHub. Planned
changes appear in the Apps Script execution log on lines starting with
`[DRY_RUN]`.

File content **is still sent to Gemini** during a dry run. Nothing is marked as
done, so repeated dry runs send the same files again.

A dry run checks up to about 100 files, not 10, and starts from the same place
each time, so in a large Drive it previews only part of what later runs will
change. Remove the property, or
set it to `false`, to start making changes.

### How to stop it

Run `stopAllDriveTriggers()` in the Apps Script editor. It removes only this
tool's triggers and leaves others in the project alone. It does not undo changes
already made.

## Files

| File                 | Purpose                                                                             |
| :------------------- | :---------------------------------------------------------------------------------- |
| `code.gs`            | Runnable Apps Script entry points and logic.                                        |
| `config.gs`          | Reads Script Properties into the ingester config.                                   |
| `gitHubSync.gs`      | GitHub note sync helpers.                                                           |
| `domain-profiles.gs` | Domain-profile registry: the domain folders, sub-labels and note paths per profile. |
| `appsscript.json`    | Manifest (Drive advanced service, OAuth scopes, V8 runtime).                        |

`src/index.js` and `tests/` are the Node/Jest copy and tests. They are not
part of the Apps Script project (see `.claspignore`).

## Manual install / upgrade

Copy **all four `.gs` files** plus the manifest into your Apps Script project.
Apps Script loads every `.gs` file into one shared global scope, so
`code.gs` and `config.gs` read the registry from `domain-profiles.gs` directly.

```sh
cp <path-to-repo>/src/drive-ai-ingester/{code.gs,config.gs,gitHubSync.gs,domain-profiles.gs,appsscript.json} .
npx @google/clasp push
```

With `clasp push` from this folder, `domain-profiles.gs` is pushed
automatically (`.claspignore` excludes only tests, `src/index.js` and
`node_modules`).

**Upgrading an existing household install:** add `domain-profiles.gs` next to
your existing `code.gs` and `config.gs`. Without it the script fails with a
`DomainProfileRegistry is not defined` error. This is a file to copy, not a
setting: household users need no new configuration, no new Script Property and
no folder changes. The seven domain folders (`01_Household` …
`07_Community_NonProfit`), sub-folders and note paths stay exactly the same.

## Configuration

See `config.gs` for the full list of Script Properties
(`GEMINI_API_KEY`, `GITHUB_PAT`, `GITHUB_REPO_OWNER`, `GITHUB_REPO_NAME`,
`DRIVE_ROOT_FOLDER_ID` / `DRIVE_ROOT_FOLDER_NAME`, and optional tuning keys).

Two properties keep folders out of reach. Both take comma-separated folder
names, ignore upper/lower case, and cover everything inside a matching folder:

- `EXCLUDED_DRIVE_FOLDERS` **replaces** the default list (`Device_Backups`,
  `Device-Backups`, `System_Archives`, `Hardware_Licenses`,
  `Historical_Archives`). If you set it, repeat any defaults you still want.
- `PROTECTED_DRIVE_FOLDERS` **adds to** the list, whether that is the default or
  your own. Use this one to protect more folders without losing the defaults.

**Exception for an ID-configured root.** If `DRIVE_ROOT_FOLDER_ID` selects a
folder whose own name is in `EXCLUDED_DRIVE_FOLDERS`, that root is **not**
excluded, so its eligible top-level files can still be processed and sent to
Gemini. Subfolders with excluded names stay excluded. To protect such a root,
also add its name to `PROTECTED_DRIVE_FOLDERS`. Roots chosen with
`DRIVE_ROOT_FOLDER_NAME` have no such exception.

`DOMAIN_PROFILE` (optional) selects the domain profile for this install's
Drive root. Leave it unset for `household`. Household note paths stay bare
(`<domain>/index.md`, `<domain>/activity/<shard>.md`). Any other profile
namespaces them as `<profile>/<domain>/...` in the notes repo. An unknown
profile name is logged as `[invalid-profile]` and nothing is filed.
Built-in profiles are `household` and `small-business`. For the
small-business buckets, fixed sub-labels, `[subfolder-fallback]` log line and
retention guidance, see
[docs/drive-ai-ingester-small-business-profile.md](../../docs/drive-ai-ingester-small-business-profile.md).
Run `setupFifteenMinuteDriveTrigger` once to install the 15-minute trigger.

Optional `SCHEMA_ENFORCED_MODELS` (comma-separated exact model IDs, empty by
default): only the listed models get a Gemini `responseSchema` whose
`canonicalDomain` enum is the active profile's domain folders. Support is
never inferred from the model name, and every model's response is still
validated after the fact (off-list domains are not filed and log
`[invalid-domain]`).
