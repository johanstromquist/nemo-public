# Attach files to chat

Use the dashboard composer to attach PNG or JPEG images, PDF, DOCX, UTF-8 TXT, and Markdown files. Choose **Attach files**, drop files onto the composer, or paste clipboard files with Cmd+V on macOS and Ctrl+V on Windows when the browser exposes them. Plain-text paste remains available. Remove a staged item with its **Remove attachment** button before sending.

Attachments stay with the selected agent's draft while you switch agents. Send them with text or on their own. A rejected send leaves the draft staged so it can be corrected or sent again. Sent files appear beside the user message after reload and restart. The user bubble keeps the typed prompt; document text added for the provider is represented by the attachment chips. Select a chip to preview the file or use its download control.

## Supported files

| Type | Per-file limit | Handling |
| --- | ---: | --- |
| PNG, JPEG | 20 MB | Stored locally; resized and JPEG-encoded for the selected provider before send. |
| PDF | 32 MB, at most 100 pages | Claude receives a native PDF block. Codex and Antigravity receive extracted text and refuse a PDF with no extractable text. |
| DOCX, TXT, Markdown | 10 MB | Text is extracted or decoded locally and sent as a named document block. |

At most 10 files may be sent together. Text extracted from documents in one message is limited to 32 KiB. Nemo checks file signatures and structure, rejects malformed or empty files, and does not run document macros or external conversion tools. A scanned PDF can be sent to Claude. For Codex or Antigravity, attach the relevant pages as PNG or JPEG; Antigravity image input is not currently supported.

These are import limits. A provider can impose a smaller request limit after encoding. Claude's combined message limit includes base64 overhead, so one PDF near the 32 MB import limit can be rejected before submission. Reduce the file or send fewer attachments when this happens.

Originals are stored under the active `NEMO_DATA_DIR` with generated file names. The database associates their display names and IDs with the accepted native message ID. Dashboard history returns only attachment IDs and display metadata, never file bytes or storage paths. Previews and downloads require the same per-run dashboard token as other local mutations. Unsent staged files are removed when Nemo closes or starts and through the draft's remove control.

Provider transcripts may also persist the submitted image or PDF content. Nemo strips those native payload bytes before decoding history and joins visible attachment chips from its scoped SQLite records.
