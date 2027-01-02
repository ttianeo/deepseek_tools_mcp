---
name: deepseek-document-ocr
description: "Decision matrix, purpose selection, size/format rules, HTTP transfer modes, layout token handling, and lifecycle hygiene for DeepSeek OCR and Files API tools (deepseek_ocr, deepseek_create_file, deepseek_list_files, deepseek_retrieve_file, deepseek_delete_file)."
metadata:
  server: deepseek-tools-mcp
  category: document-ocr
---

# DeepSeek Document OCR & Files API

Use `deepseek_ocr` for direct page-by-page extraction and the Files API (`deepseek_create_file`, `deepseek_list_files`, `deepseek_retrieve_file`, `deepseek_delete_file`) to upload images or documents once and reference them by `file_id` across inference calls.

## Decision Matrix: `deepseek_ocr` vs. Files API + Inference

| Goal | Recommended Path | Why |
| --- | --- | --- |
| Extract raw page text, tables, or bounding-box coordinates directly | `deepseek_ocr` | No remote file storage or cleanup; returns per-page `text`, `finish_reason`, and token `usage` immediately. |
| Ask questions about or reuse an image/document across one or more DeepSeek model turns | `deepseek_create_file` → inference (`deepseek_create_chat_completion`, `deepseek_create_response`, or `deepseek_create_message`) → `deepseek_delete_file` | Uploads once, returns reusable `file_id` (`file-api-...`), and avoids re-uploading large payloads on every turn. |
| Pass plain text, spreadsheets (XLSX/XLS), or ebooks (EPUB/MOBI) to inference | `deepseek_create_file` (`purpose: "user_data"`) | `deepseek_ocr` does not handle spreadsheets/ebooks; `user_data` supports them up to 32 MiB. |

## Choosing `purpose` & Enforcing Size Limits

| `purpose` | Supported Tools | Supported Formats | Max File Size | Behavior |
| --- | --- | --- | --- | --- |
| `user_data` | `deepseek_create_file` only | Images (JPEG, PNG, GIF, WebP); plain text, XLSX/XLS, EPUB/MOBI | **64 MiB** for images; **32 MiB** for non-images (checked by magic bytes) | Stores raw image/text/tabular/ebook content for model input. |
| `text_recognition` | `deepseek_ocr`, `deepseek_create_file` | PDF, DOC/DOCX, PPT/PPTX, PNG, JPEG, WebP, GIF, BMP, TIFF | **100 MiB** (OCR max 1,000 pages) | Extracts text directly from Word/PPT without images; runs page-by-page OCR on all other files. |
| `rich_layout_recognition` | `deepseek_ocr`, `deepseek_create_file` | PDF, DOC/DOCX, PPT/PPTX, PNG, JPEG, WebP, GIF, BMP, TIFF | **100 MiB** (OCR max 1,000 pages) | Runs page-by-page layout OCR (text, tables, figures) on every file. |

## Binary Upload & Identifier Rules (`stdio` vs. Streamable HTTP)

- **`stdio` mode:** Provide **exactly one** of `file_path`, `file_base64`, or `file_url`.
- **Streamable HTTP mode:** `file_path` is disabled. Provide **exactly one** of:
  - `file_url` *(when `MCP_HTTP_ALLOW_REMOTE_FILE_URLS` is enabled)* — public HTTP/HTTPS URL fetched server-side with SSRF protection (reaches full 32/64/100 MiB limits without Base64 overhead).
  - `artifact_id` *(when HTTP artifacts are enabled)* — pluggable ephemeral caller-scoped artifact (`memory`, `redis`, `postgres`, or `hybrid`, depending on server config) staged via `POST <mcp-url>/artifacts` with your API key header (bypasses JSON/Base64 limits up to 100 MiB).
  - `file_base64` — **pure standard Base64** with **no** `data:<mime>;base64,` URI prefix, requiring `filename`. Practical inline size is bounded by `MCP_HTTP_MAX_BODY_BYTES` (~3 MiB raw under the 4 MiB default) and LLM tool-call token limits—prefer `file_url` or `artifact_id` for medium/large files.
- `filename` must be a **bare filename** (no `/`, `\`, `:`, ASCII control chars, or NUL; not `.` or `..`; max **512 UTF-8 bytes**). Required for `file_base64`; optional override for `file_path`, `file_url`, and `artifact_id`.
- `file_id` (used in `deepseek_retrieve_file`, `deepseek_delete_file`, and `deepseek_list_files.after`) must not be empty (after trimming), must not be `.` or `..`, and must not contain whitespace, path separators (`/` or `\`), NUL (`\0`), or URL delimiters (`?`, `#`). No server-side max length is enforced on `file_id`.
- Protocol details handled automatically by the server: `deepseek_create_file` always sends `purpose` before `file`; `deepseek_ocr` sends only `purpose` and `file`.

## Interpreting `deepseek_ocr` Output

- By default (`strip_layout_tokens: false`), `pages[].text` preserves raw DeepSeek OCR output unmodified, including special `<｜ref｜>` and `<｜box｜>` layout/region tokens with **normalized `0–1000` coordinates**. Keep these tokens when reconstructing layout or cropping regions, or pass `strip_layout_tokens: true` to receive clean plain text without layout markup.
- Always check `pages[].finish_reason` for every page: `"stop"` indicates normal completion; `"length"` means that page hit the output token limit and may be truncated.
- Leading keep-alive newlines are stripped transparently, and post-start HTTP 200 `{ "error": ... }` responses are converted into `isError: true` results with retryability hints (do not retry password-protected, unsupported, unparseable, >1,000-page, or oversized files).

## Operational Caveats, Expiry & Cleanup Hygiene

- **Non-cancellable OCR jobs:** Disconnecting or timing out during `deepseek_ocr` (180s recognition window, 15 concurrent jobs/account, default client timeout 210s) does **not** cancel parsing on DeepSeek's server.
- **`deepseek_create_file` parsing timeout:** Document-parsing uploads use a default **210s** client timeout; disconnecting or timing out does **not** cancel server-side parsing.
- **Billing on completed parses:** Stored files are still billed if server-side parsing finishes after a client timeout or disconnect.
- **Check `deepseek_list_files` after timeouts:** Parsed files appear in `deepseek_list_files` only after parsing succeeds. Always check before re-uploading a timed-out file.
- **Set explicit expiration for temporary uploads:** Pass `expires_after_seconds` between **3,600** (1 hour) and **2,592,000** (30 days); the server automatically sends `expires_after[anchor]=created_at`. Omitting `expires_after_seconds` stores the file permanently against the **25 GiB / 10,000 files** account quota.
- **Clean up proactively:** Call `deepseek_delete_file` (marked `destructiveHint: true`) once a temporary `file_id` is no longer needed. Audit lingering uploads with `deepseek_list_files` (`limit` 1–1,000, `order`: `"asc"`/`"desc"`, cursor `after`, optional `purpose` filter) and `deepseek_retrieve_file`.
