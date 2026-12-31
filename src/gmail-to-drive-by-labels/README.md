# Gmail to Drive By Labels

A robust Google Apps Script designed to automate the archiving of Gmail threads. It prepends email body text to the top of a Google Doc (newest content first) and intelligently saves attachments to a specific Google Drive folder based on Gmail labels.

## Example Use-Cases

### 1. Collect and store all documents related to an ongoing topic into Google Drive which can act as a source of grounding for a Notebook system. Use Gmail Filters to automatically label incoming emails and have them feed into your Notebook RAG.

## Features

**Automated Archiving:**

- Scans for emails with a specific "Trigger Label" and processes them automatically.
- Processing is performed on a per-item basis allowing resumption after timeouts

**Thread Deduplication:**

- Prevents duplicate content when new messages arrive on existing threads
- Each thread is identified by a unique ID embedded in its separator
- The updated copy is written first and the old copy is removed only once it is complete, so a failure never loses a thread's text
- Ensures each thread appears exactly once in the document with the latest messages

**Clean Output:**

- Strips quoted replies (e.g., "On [Date]... wrote:").
- Removes "Confidentiality Notice" legal footers.
- Removes lines starting with `>` or `<`.
- Normalizes excessive line breaks to prevent blank lines in documents.

**Content-Based De-duplication:**

- Uses SHA-256 hashing (digital fingerprinting) to detect if a file is an exact duplicate of one already in the folder that has the same filename. A file with the same content under a different name is saved again.

**Safe Renaming:**

- If a file has the same name but _different_ content, it automatically appends a timestamp to the filename to prevent overwriting data.

**Robust Processing:**

- Includes error handling and delays to prevent Google Docs "Unexpected Error" crashes during high-volume loops.

**Label Management:**

- Applies the "Archived" label and then removes the trigger label after processing, so a failed label step never leaves a thread in neither label. A missing archive label is created only once an email is waiting under the trigger label. If it cannot be created, that configuration is skipped for the run before anything is written: the Doc, the folder and the labels stay as they are, the log names the label, and the next run tries again. Other configurations are still processed.

> **Use a dedicated "save this" label.** After a thread is saved, the script removes the trigger label from it and adds the "archived" label (`processedLabel`). Do not use a label you want to keep on your mail as the `triggerLabel`.

## How It Works

### End-to-End Processing Flow

```mermaid
sequenceDiagram
    participant User
    participant Script
    participant Gmail
    participant Doc
    participant Drive

    User->>Script: Trigger storeEmailsAndAttachments()
    Script->>Gmail: Get threads with trigger label
    Gmail-->>Script: Return threads (unordered; if none: stop here)
    Script->>Gmail: Look up archive label, create it if missing<br/>(if that fails: skip this configuration until the next run)

    Script->>Script: Sort threads by last message date (oldest first)
    Script->>Script: Process threads oldest first until batchSize succeed<br/>(failed threads use no slot; stop near the time limit)

    loop For each thread in the batch (oldest to newest)
        Script->>Gmail: Get thread ID
        Script->>Gmail: Get all messages in thread
        Script->>Script: Sort messages by date (oldest first)
        Script->>Script: Read and clean every message body

        loop For each message (oldest to newest)

            alt Message has attachments
                loop For each attachment
                    Script->>Drive: Check if file exists (by name)

                    alt File exists
                        Script->>Drive: Compare SHA-256 hashes

                        alt Hashes match (duplicate)
                            Script->>Script: Keep a "[DUPLICATE SKIPPED]" line for the Doc
                        else Different content
                            Script->>Drive: Save with timestamp in filename
                            Script->>Script: Keep an attachment line for the Doc
                        end
                    else New file
                        Script->>Drive: Save attachment
                        Script->>Script: Keep an attachment line for the Doc
                    end
                end
            end

        end

        Script->>Doc: Insert separator with a pending thread ID marker (first)
        loop For each message (oldest to newest)
            Script->>Doc: Insert at top (prepend):<br/>- Subject<br/>- Date<br/>- Content<br/>- Attachment lines
            opt Not the oldest message
                Script->>Doc: Insert regular separator:<br/>------------------------------
            end
        end

        Script->>Doc: Remove the old copy of the thread (if any)
        Script->>Doc: Rename the marker to ------------------------------[THREAD:id]
        Script->>Gmail: Add processed label to thread
        Script->>Gmail: Remove trigger label from thread
    end

    Script-->>User: Processing complete
```

### Thread Deduplication Logic

The script prevents duplicate thread content when new messages arrive on existing threads:

1. **Thread Identification**: Each thread is assigned a unique ID (via Gmail API's `thread.getId()`)

2. **Separator Marking**: The thread ID is embedded in a separator at the bottom of each thread:

   ```
   ------------------------------[THREAD:1234567890abcdef]
   ```

3. **Updated Insertion**: Every message is read first, attachments are saved to Drive, and the complete thread is inserted at the top under a pending marker. If anything fails, what was inserted is removed and the old copy stays.

4. **Content Removal**: Only then are all paragraphs from the old thread separator backwards to the previous separator (or document start) removed, and the new copy's marker is finalised. A failed attempt is cleaned up and retried on the next run, and a retry does not save attachments again.

**Result**: Each thread appears exactly once in the document, always showing the latest content.

### Message and Thread Ordering

**Thread Order** (in document):

- Threads are sorted by last message date and processed oldest-first
- Since each thread is prepended, the newest thread within each run ends up at the top (an older thread labelled later goes on top of earlier runs)
- Each run processes up to `batchSize` successfully saved and relabelled threads per configuration, starting with the oldest. A thread that fails keeps its trigger label, uses no slot and is retried next run; a run stops starting new threads near the 4 minute time limit. Unprocessed threads keep the trigger label for the next run. Threads that keep failing are retried first every run, so a run spends time on them and can start newer threads later than it otherwise would
- Sorting happens before processing to ensure consistent order regardless of Gmail API's return order

**Message Order** (within each thread):

- Messages are sorted oldest-first before insertion
- Since messages are prepended (inserted at index 0), newest messages end up at the top
- Final result: Newest message at top, oldest at bottom of each thread

### Example Document Structure

```
Subject: Re: Important Update
Date: 2024-01-15 10:00
Newest reply content
------------------------------

Subject: Re: Important Update
Date: 2024-01-10 15:00
Second reply content
------------------------------

Subject: Important Update
Date: 2024-01-05 09:00
Original message content
------------------------------[THREAD:abc123def456]

Subject: Another Thread
Date: 2024-01-03 14:00
Different thread content
------------------------------[THREAD:xyz789uvw012]
```

## Setup Instructions

### Option A — Web-based configuration (recommended)

If you deployed the script via the browser-based deployment page (`deploy/index.html`), a **Step 4: Configure** panel appears automatically after deployment. Use the dropdowns to select your Gmail labels and the Drive Picker buttons to select the destination Doc and folder, then click **Save Configuration**. This writes `config.gs` directly to your Apps Script project — no manual editing required.

### Option B — Manual configuration

Follow the steps below to configure the script manually in the Apps Script editor.

#### 1. Create the Script Files

1. Open [Google Apps Script](https://script.google.com/).
2. Create a new project.
3. Create two files in the editor:

- `Code.gs`: Paste the main logic code.
- `Config.gs`: Paste the configuration code.

#### 2. Prepare Destination Files

- **Google Doc:** Create a new Google Doc (or use an existing one) to act as the log for email text.
- **Google Drive Folder:** Create a folder where attachments will be saved.

#### 3. Get Your IDs

You will need to extract IDs from your browser URL bar:

- **Doc ID:** The string between `/d/` and `/edit` in the Doc URL.
- _Example:_ `https://docs.google.com/document/d/`**`1vN7xdaLW0ZDWUjgP2yJ5ETb9t3ZlDT10s9IxNOt7yXA`**`/edit`

- **Folder ID:** The string at the end of the Folder URL.
- _Example:_ `https://drive.google.com/drive/folders/`**`10s9IxNOt7yXA_Example_Folder_ID`**

## Configuration (`Config.gs`)

<!-- settings-table:start (generated from tools.json by scripts/update-settings-tables.js) -->

| Setting          | Needed   | Default | Set in      | What it does                                                                                                                                                         |
| ---------------- | -------- | ------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `triggerLabel`   | Required | None    | `config.gs` | Gmail label that marks threads to save. It is removed once a thread is saved, so use a dedicated label. For nested labels use the full path, such as `Parent/Child`. |
| `processedLabel` | Required | None    | `config.gs` | Gmail label added once a thread is saved. It is created if it does not exist.                                                                                        |
| `docId`          | Required | None    | `config.gs` | ID of the Google Doc that receives the email text.                                                                                                                   |
| `folderId`       | Required | None    | `config.gs` | ID of the Drive folder that receives the attachments.                                                                                                                |
| `batchSize`      | Optional | `250`   | `config.gs` | Most threads to save per run. Lower it if runs time out.                                                                                                             |

<!-- settings-table:end -->

Open `Config.gs` and update the `PROCESS_CONFIG` array.

```javascript
function getProcessConfig() {
  return [
    {
      // The label that triggers the script. It is REMOVED once a thread is saved,
      // so use a dedicated "save this" label.
      // NOTE: For nested labels, use the full path: "Parent/Child"
      triggerLabel: 'Projects/school-mcaa',

      // The label added after saving, when the trigger label is removed
      processedLabel: 'Projects/school-mcaa-archived',

      // The Google Doc ID found in step 3
      docId: 'YOUR_GOOGLE_DOC_ID_HERE',

      // The Drive Folder ID found in step 3
      folderId: 'YOUR_DRIVE_FOLDER_ID_HERE',

      // Optional: maximum number of threads to process per run (default is 250)
      // Lower this if you hit script timeouts during processing or rebuilds.
      batchSize: 250,
    },
  ]
}
```

## Usage

### Regular Processing

1. Select `storeEmailsAndAttachments` from the function dropdown in the Apps Script toolbar.
2. Click **Run**.
3. Grant permissions when prompted (access to Gmail, Drive, and Docs).
4. Check the **Execution Log** for progress.
5. If the label holds more than `batchSize` threads, run it again (or let the [automatic trigger](#automation-optional) do so) until no threads have the trigger label.

### Rebuilding Documents

> **Warning:** Do not keep notes in this Doc. `rebuildAllDocs` clears the entire Doc when there are archived emails to rebuild it from, and a normal run also removes the old copy of any thread that is labelled again, back to the previous thread marker or the start of the Doc. That includes a note typed above it, and the newest thread (the one most likely to get a reply) is on top. Keep notes elsewhere.

If you've updated the cleaning logic (e.g., `getCleanBody` function) or want to regenerate documents with new processing rules:

1. Select `rebuildAllDocs` from the function dropdown in the Apps Script toolbar.
2. Click **Run** - this will:
   - Clear all configured Google Docs, except those of skipped configurations (see below)
   - Move all processed/archived emails back to their trigger labels
3. If the log says the rebuild paused, run `rebuildAllDocs` again until it reports that preparation is complete.
4. If the log lists skipped configurations, fix the problem logged for each (see below) and run `rebuildAllDocs` again.
5. Then run `storeEmailsAndAttachments` to reprocess the emails with the updated logic, repeating until no threads have the trigger label.

**Skipped configurations:** A configuration is skipped when clearing its Doc could lose text. Nothing is changed for that configuration: its labels and saved rebuild progress stay as they are, and its Doc is not cleared for it. The log gives the reason, the other configurations are still rebuilt, and the final message lists the skipped ones as not ready. If two configurations share one Doc, rebuilding the other one still clears that Doc.

A configuration is skipped in two cases:

1. **A label is missing**, for example because it was renamed, deleted or misspelled in the settings. The log names each missing label.
   - If a label was renamed, set `triggerLabel` or `processedLabel` to its current name.
   - If the trigger label was deleted, create it again.
   - If the archive label was deleted, create it again and add it to the saved emails.
2. **The archive label has no emails, but the Doc is not empty**, so there is nothing to rebuild the Doc from.
   - If the saved emails are under another label, set `processedLabel` to that label, or add the archive label to them.
   - To clear the Doc on purpose, empty it by hand.

If a label disappeared after the Doc was cleared, the next `rebuildAllDocs` continues where it stopped once the label is back. A rebuild that has already cleared the Doc is not stopped by an empty archive label.

Fix the archive label before `storeEmailsAndAttachments` runs again, and pause its automatic trigger until then. If emails are waiting under the trigger label, a normal run creates a missing archive label and files only those emails under it. The label is then no longer empty, so the next rebuild would clear the Doc and restore only the emails under that label.

**Note:** The rebuild process moves (not copies) emails back to trigger labels, ensuring all emails are reprocessed exactly once with the latest logic while maintaining incremental processing to avoid script timeouts.

## Automation (Optional)

To run this script automatically (e.g., every hour):

1. Click on the **Triggers** icon (alarm clock) in the left sidebar.
2. Click **+ Add Trigger**.
3. **Function to run:** `storeEmailsAndAttachments`.
4. **Event source:** `Time-driven`.
5. **Type of time based trigger:** `Hour timer` (or as preferred).
6. Click **Save**.

## Cleaning Logic Details

The script uses regex patterns to clean the email body. It specifically looks for and removes:

- **Headers:** `On [Date], [Name] wrote:` (Gmail), `From: ... Sent:` (Outlook).
- **Footers:** Any line containing "Confidentiality Notice" (case-insensitive) and everything following it.
- **Quote characters:** Any line starting with `>` or `<`.

### Line Break Normalization

To prevent excessive blank lines in the generated documents, the script normalizes line breaks:

- **Behavior:** Runs of three or more consecutive newlines are replaced with two, so single blank lines between paragraphs are kept.
- **Rationale:** When `insertParagraph()` inserts text into Google Docs, each `\n` character creates a paragraph break. Multiple consecutive newlines would create excessive blank lines, making documents unnecessarily long and harder to read.
- **Impact:** Email signatures and formatted content appear compact, with at most one blank line between paragraphs, while preserving all content.

**Example:**

Before normalization:

```
Thank you!


John Doe

Software Engineer


Acme Corp
```

After normalization (as it appears in the document):

```
Thank you!

John Doe

Software Engineer

Acme Corp
```

This ensures documents remain readable and compact, especially when processing emails with formatted signatures or multiple paragraph breaks.

## License

MIT
