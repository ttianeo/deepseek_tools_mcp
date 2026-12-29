<div align="center">

# deepseek-tools-mcp

**A stdio Model Context Protocol (MCP) server for DeepSeek's APIs** — chat completions, responses, messages, FIM completions, models, balance, files, web & image search, page fetch, OCR, text-to-speech, and speech-to-text.

[![npm](https://img.shields.io/npm/v/%40tianeo%2Fdeepseek-tools-mcp)](https://www.npmjs.com/package/@tianeo/deepseek-tools-mcp)
![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22-339933?logo=nodedotjs&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)
![MCP SDK](https://img.shields.io/badge/MCP_SDK-v2-000000)
![Zod](https://img.shields.io/badge/Zod-v4-3E67B1?logo=zod&logoColor=white)
![Transport](https://img.shields.io/badge/transport-stdio-blue)
[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE)

**English** | [中文](README_zh.md)

[Features](#features) · [Quick Start](#quick-start) · [Client Setup](#client-setup) · [Tools](#tools) · [Configuration](#configuration) · [Development](#development)

</div>

---

## Overview

`deepseek-tools-mcp` exposes 15 DeepSeek API endpoints as strongly typed MCP tools over `stdio`. Built on Node.js 22+'s native `fetch`, [`@modelcontextprotocol/server`](https://github.com/modelcontextprotocol/typescript-sdk) v2, and Zod v4, it provides JSON Schema discovery with rich field descriptions, structured outputs (`outputSchema` + `structuredContent`), and defensive validation for files, URLs, and streaming responses.

## Features

- **Complete coverage of 15 DeepSeek APIs** — Chat Completions, Responses, Messages, FIM Completions (Beta), model discovery, account balance, Files API (`create`, `list`, `retrieve`, `delete`), web/image search, web page fetch, OCR, TTS, and ASR.
- **Protocol-aware inference routing** — automatically routes Chat Completions prefix continuation (`prefix: true`) to `/beta/chat/completions`, attaches the required Files API beta header when Messages API references Files API sources, and sends FIM requests to `/beta/completions`.
- **Flexible binary inputs** — Files upload, OCR, ASR, and image-to-image search accept either local file paths or pure standard Base64 (plus HTTP/HTTPS URLs for image search).
- **Safe streaming TTS** — streams audio to a temporary sibling file and atomically renames it into place, preventing truncated files; optionally returns inline Base64 MCP `audio` blocks.
- **Protocol-aware uploads & OCR** — sends `purpose` before `file` for Files API document parsing, sends only `purpose` and `file` for OCR, parses leading keep-alive newlines transparently, and detects embedded HTTP 200 `{ "error": ... }` failures.
- **Strict pre-flight validation** — enforces URL safety (no credentials, max length), bare upload filenames (including 512-byte limit for Files API), safe `file_id` path parameters, size limits, and TTS billed-character limits before making network calls.
- **Lazy API key handling & secret redaction** — starts and serves `tools/list` without `DEEPSEEK_API_KEY`, returns actionable `isError` messages when unset, and redacts any echoed key from error output.
- **Zero-dependency HTTP layer** — uses Node.js 22+ built-in `fetch`, `FormData`, `Blob`, and `AbortSignal.timeout`.

## Quick Start

### Prerequisites

- **Node.js** `>= 22` (with `npm`)
- A **DeepSeek API key** from the [DeepSeek Platform](https://platform.deepseek.com/)

No manual clone or build is required — `npx` downloads the prebuilt package directly from npm.

## Client Setup

Add the server to your MCP client configuration and set `DEEPSEEK_API_KEY`:

<details open>
<summary><strong>Generic MCP Client</strong></summary>

Add the server to your MCP client configuration file:

```json
{
  "mcpServers": {
    "deepseek-tools": {
      "command": "npx",
      "args": ["-y", "@tianeo/deepseek-tools-mcp"],
      "env": {
        "DEEPSEEK_API_KEY": "your-deepseek-api-key"
      }
    }
  }
}
```

</details>

<details>
<summary><strong>Cursor</strong></summary>

Add to `.cursor/mcp.json` (project-level) or `~/.cursor/mcp.json` (global):

```json
{
  "mcpServers": {
    "deepseek-tools": {
      "command": "npx",
      "args": ["-y", "@tianeo/deepseek-tools-mcp"],
      "env": {
        "DEEPSEEK_API_KEY": "your-deepseek-api-key"
      }
    }
  }
}
```

</details>

<details>
<summary><strong>VS Code (GitHub Copilot MCP)</strong></summary>

Add to `.vscode/mcp.json`:

```json
{
  "servers": {
    "deepseek-tools": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@tianeo/deepseek-tools-mcp"],
      "env": {
        "DEEPSEEK_API_KEY": "your-deepseek-api-key"
      }
    }
  }
}
```

</details>

> **Tip:** To pin a specific version, append `@<version>` (for example, `"@tianeo/deepseek-tools-mcp@0.1.0"`).
>
> **Tip:** You can also install globally with `npm install -g @tianeo/deepseek-tools-mcp` and set `"command": "deepseek-tools-mcp"` (no `args` needed).
>
> **Tip:** The server starts and responds to `tools/list` even when `DEEPSEEK_API_KEY` is unset, so MCP clients can inspect tool schemas before credentials are configured. Calling any tool without the key returns an `isError: true` message telling you to set it.

## Tools

| Tool | Endpoint | Mode | Key Limits |
|------|----------|------|------------|
| [`deepseek_create_chat_completion`](#deepseek_create_chat_completion) | `POST /chat/completions` (or `/beta/chat/completions`) | Read-only | Non-streaming (`stream: false`); `max_tokens`: 1–393,216; `stop`: 1–16 (512 B each) |
| [`deepseek_create_response`](#deepseek_create_response) | `POST /responses` | Read-only | Non-streaming (`stream: false`); stateless (`input` or `instructions` required) |
| [`deepseek_create_message`](#deepseek_create_message) | [Messages API](https://api-docs.deepseek.com/api/create-message/) | Read-only | Non-streaming (`stream: false`); auto beta header for `file` sources; `stop_sequences`: 1–16 |
| [`deepseek_create_completion`](#deepseek_create_completion) | `POST /beta/completions` | Read-only | Non-streaming (`stream: false`); `echo` mutually exclusive with `suffix`/`logprobs` |
| [`deepseek_list_models`](#deepseek_list_models) | `GET /models` | Read-only | — |
| [`deepseek_get_user_balance`](#deepseek_get_user_balance) | `GET /user/balance` | Read-only | — |
| [`deepseek_create_file`](#deepseek_create_file) | `POST /files` | Uploads file | Images: 64 MiB; PDF/Word/PPT: 100 MiB; text/spreadsheets/ebooks: 32 MiB; filename: 512 B; 25 GiB / 10,000 files |
| [`deepseek_list_files`](#deepseek_list_files) | `GET /files` | Read-only | `limit`: 1–1,000 (default 1,000) |
| [`deepseek_retrieve_file`](#deepseek_retrieve_file) | `GET /files/:file_id` | Read-only | — |
| [`deepseek_delete_file`](#deepseek_delete_file) | `DELETE /files/:file_id` | Destructive | — |
| [`deepseek_search`](#deepseek_search) | `POST /v1/tools/search` | Read-only | `count`: 1–50; query: 1–10,000 chars; image: 32 MiB; body: 48 MiB; 100 QPS |
| [`deepseek_fetch`](#deepseek_fetch) | `POST /v1/tools/fetch` | Read-only | HTTP/HTTPS URL, max 8,192 chars, no credentials; 25 QPS (+ per-domain) |
| [`deepseek_ocr`](#deepseek_ocr) | `POST /v1/tools/ocr` | Read-only | 100 MiB, 1,000 pages, 180s window, 15 concurrent jobs |
| [`deepseek_tts`](#deepseek_tts) | `POST /v1/tools/tts` | Writes file | 10,000 billed chars (Han=2, others=1), 64 KiB body, up to 30 min audio, 50 concurrent requests |
| [`deepseek_asr`](#deepseek_asr) | `POST /v1/tools/asr` | Read-only | 8 MiB, 120 seconds, 50 concurrent requests |

> **Scope note:** For `deepseek_create_chat_completion`, `deepseek_create_response`, `deepseek_create_message`, and `deepseek_create_completion`, requests always run with `stream: false` (SSE streaming is out of scope because MCP tool calls are single request/response invocations). For `deepseek_tts`, only the HTTP streaming endpoint (`POST /v1/tools/tts`) is wrapped; WebSocket streaming (`wss://api.deepseek.com/v1/tools/tts`) is out of scope.

### Tool Reference

<a id="deepseek_create_chat_completion"></a>
<details>
<summary><strong><code>deepseek_create_chat_completion</code></strong> — Create a chat completion</summary>

Wraps `POST /chat/completions` (and automatically routes to `POST /beta/chat/completions` when any `assistant` message sets `prefix: true`).

- **Required:** `model` (e.g. `"deepseek-flash"`, `"deepseek-v4-pro"`), `messages` (roles: `system`, `user`, `assistant`, `tool`, `latest_reminder`).
- **Key options:** `thinking`, `reasoning_effort`, `max_tokens` (`1–393,216`), `response_format` (`text` / `json_object`), `stop`, `temperature`, `top_p`, `tools` (`function`, `deepseek_web_search`, `deepseek_read_url`), `tool_choice`, `safety_check`, `title`, `logprobs`, `top_logprobs`, `user_id`.
- **Pre-flight checks:** `latest_reminder` must immediately precede a `user` message; `file` parts require exactly one of `file_id` or `file_data`; `top_logprobs` requires `logprobs: true`; thinking mode rejects named function `tool_choice` and `required` when no web tool is declared.

</details>

<a id="deepseek_create_response"></a>
<details>
<summary><strong><code>deepseek_create_response</code></strong> — Create a stateless Responses API response</summary>

Wraps `POST /responses` (OpenAI Responses format).

- **Required:** `model`, plus at least one of `input` (string or item array) or `instructions`.
- **Key options:** `reasoning` (`{ effort }`), `max_output_tokens`, `temperature`, `top_p`, `text` (`format`: `text`, `json_object`, or `json_schema` with `name` + `schema`), `tools` (`function`, `custom` `apply_patch`, `web_search`, client `tool_search`, `deepseek_web_search`, `deepseek_read_url`), `tool_choice`, `top_logprobs`, `user`, `safety_check`, `title`.
- **Pre-flight checks:** forbids `input_image` in `assistant` messages; enforces `image_url` vs `file_id` mutual exclusivity on `input_image`; rejects mixing `web_search`/`tool_search` with `deepseek_web_search`/`deepseek_read_url`; validates `json_schema` completeness.

</details>

<a id="deepseek_create_message"></a>
<details>
<summary><strong><code>deepseek_create_message</code></strong> — Create a Messages API response</summary>

Wraps DeepSeek's [Messages API](https://api-docs.deepseek.com/api/create-message/). Automatically attaches the required Files API beta header when any `image` or `document` block (including nested inside `tool_result.content`) uses `source.type: "file"`.

- **Required:** `model` (e.g. `"deepseek-flash"`, `"deepseek-v4-pro"`), `messages` (roles: `user`, `assistant`, `system`, `latest_reminder`).
- **Key options:** `system`, `max_tokens`, `thinking` (`enabled` / `disabled` / `adaptive`), `output_config` (`{ effort }`), `stop_sequences`, `temperature`, `top_p`, `tools` (client tools omit `type`; server tools include `deepseek_web_search`, `deepseek_read_url`, `web_search_*`; supports `defer_loading`), `tool_choice`, `metadata` (`{ user_id }`), `safety_check`, `title`.
- **Pre-flight checks:** `tool_result` blocks must precede text/image blocks in `user` messages; `system` cannot sit between assistant `tool_use` and its `tool_result`; `latest_reminder` must precede `user`; deferred loading rules and thinking-mode `tool_choice` restrictions are enforced.

</details>

<a id="deepseek_create_completion"></a>
<details>
<summary><strong><code>deepseek_create_completion</code></strong> — Fill-In-the-Middle (FIM) completion (Beta)</summary>

Wraps `POST /beta/completions`.

- **Required:** `model`, `prompt`.
- **Key options:** `suffix`, `echo`, `logprobs` (`0–20`), `max_tokens` (`>= 0`), `stop`, `temperature`, `top_p`.
- **Pre-flight checks:** rejects `echo: true` combined with `suffix` or `logprobs`; validates `stop` sequence limits.

</details>

<a id="deepseek_list_models"></a>
<details>
<summary><strong><code>deepseek_list_models</code></strong> — List available DeepSeek models</summary>

Takes no parameters. Returns `{ object: "list", data: [...] }` with each model's `id`, `owned_by`, and optional metadata (`name`, `context_window`, `max_output_tokens`, `input_modalities`, `output_modalities`, `effort`, and `api_capabilities`).

</details>

<a id="deepseek_get_user_balance"></a>
<details>
<summary><strong><code>deepseek_get_user_balance</code></strong> — Check account balance</summary>

Takes no parameters. Returns `{ is_available, balance_infos }` with `currency` (`CNY` / `USD`), `total_balance`, `granted_balance`, and `topped_up_balance`.

</details>

<a id="deepseek_create_file"></a>
<details>
<summary><strong><code>deepseek_create_file</code></strong> — Upload a file to the Files API</summary>

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `purpose` | `"user_data" \| "text_recognition" \| "rich_layout_recognition"` | Yes | `user_data` for images (JPEG/PNG/GIF/WebP, max 64 MiB), plain text, spreadsheets (XLSX/XLS), and ebooks (EPUB/MOBI, max 32 MiB); `text_recognition` / `rich_layout_recognition` for PDF, Word, PowerPoint, and images (max 100 MiB). |
| `file_path` | `string` | One of | Local file path to upload. |
| `file_base64` | `string` | One of | Pure standard Base64 file contents (no `data:` prefix). |
| `filename` | `string` | With `file_base64` | Bare filename (no path separators, max 512 UTF-8 bytes). Optional override when using `file_path`. |
| `expires_after_seconds` | `integer` | No | Optional lifetime in seconds (`3,600–2,592,000`, 1 hour to 30 days). Automatically sends `expires_after[anchor]=created_at`. Omit to keep permanently. |

**Notes:**
- Sends `purpose` before `file` as required when uploading documents.
- For document parsing purposes, the response returns only after server-side parsing succeeds, and disconnecting does **not** cancel parsing.
- Returns `{ id, object, bytes, created_at, filename, purpose, expires_at? }`.

</details>

<a id="deepseek_list_files"></a>
<details>
<summary><strong><code>deepseek_list_files</code></strong> — List uploaded files</summary>

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| `after` | `string` | — | Pagination cursor (`file_id`). Returns files listed after this ID. |
| `limit` | `integer` | `1000` | Maximum number of files to return (`1–1,000`). |
| `order` | `"asc" \| "desc"` | `"asc"` | Sort order by creation time. |
| `purpose` | `"user_data" \| "text_recognition" \| "rich_layout_recognition"` | — | Filter results to a specific purpose. |

Returns `{ object: "list", data: [...], first_id, last_id, has_more }`. Files uploaded for OCR/document parsing appear only after parsing succeeds.

</details>

<a id="deepseek_retrieve_file"></a>
<details>
<summary><strong><code>deepseek_retrieve_file</code></strong> — Retrieve file metadata</summary>

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `file_id` | `string` | Yes | The file identifier to retrieve (e.g., `file-api-...`). |

Returns `{ id, object, bytes, created_at, filename, purpose, expires_at? }`.

</details>

<a id="deepseek_delete_file"></a>
<details>
<summary><strong><code>deepseek_delete_file</code></strong> — Delete an uploaded file</summary>

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `file_id` | `string` | Yes | The file identifier to delete (e.g., `file-api-...`). |

Returns `{ id, object: "file", deleted: true }`. Marked as `destructiveHint: true`.

</details>

<a id="deepseek_search"></a>
<details>
<summary><strong><code>deepseek_search</code></strong> — Web & image search</summary>

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| `type` | `"text" \| "text_to_image" \| "image_to_image"` | `"text"` | Search mode. |
| `query` | `string` | — | 1–10,000 Unicode chars (non-whitespace). Required for `text` and `text_to_image`; optional auxiliary text for `image_to_image`. |
| `image_url` | `string` | — | HTTP/HTTPS query image URL (no credentials, max 8,192 chars). `image_to_image` only. |
| `image_base64` | `string` | — | Pure standard Base64 image (no `data:` prefix, max 32 MiB decoded). `image_to_image` only. |
| `image_path` | `string` | — | Local path to JPEG, PNG, GIF, or WebP image (max 32 MiB). `image_to_image` only. |
| `image_region` | `{ x_min?, y_min?, x_max?, y_max? }` | Whole image | Relative crop coordinates in `[0, 1]` with `x_max > x_min` and `y_max > y_min`. `image_to_image` only. |
| `count` | `integer` | `10` | Number of results (`1–50`). |
| `ori_question` | `string \| null` | — | Original user question (1–10,000 chars) to improve search intent understanding. |
| `localization` | `string` | — | Optional IP address for localized results. |
| `need_content` | `boolean` | `false` | Return page body content (`string` for text search; interleaved text/image segment array for image search). |

**Rules & notes:**
- For `image_to_image`, provide **exactly one** of `image_url`, `image_base64`, or `image_path`.
- Supported query operators are forwarded intact: `site:`, `-site:`, `-`, `-"..."`, `"..."`, `lang:`, `after:`, and `before:`.
- Temporary `image.url` and `image.thumbnail_url` links expire after **7 days**; `image.originurl` may be omitted or unreachable.

```json
{
  "type": "text",
  "query": "DeepSeek site:github.com OR site:huggingface.co lang:en",
  "count": 5,
  "need_content": true
}
```

</details>

<a id="deepseek_fetch"></a>
<details>
<summary><strong><code>deepseek_fetch</code></strong> — Fetch a web page as Markdown</summary>

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `url` | `string` | Yes | HTTP/HTTPS URL with host, no username/password, max 8,192 characters. |

Returns `{ title, content }` where `content` is the extracted Markdown body.

</details>

<a id="deepseek_ocr"></a>
<details>
<summary><strong><code>deepseek_ocr</code></strong> — Document & image OCR</summary>

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `purpose` | `"text_recognition" \| "rich_layout_recognition"` | Yes | `text_recognition` extracts text directly from Word/PPT without images and OCRs everything else; `rich_layout_recognition` OCRs every file page by page. |
| `file_path` | `string` | One of | Local file path (PDF, DOC/DOCX, PPT/PPTX, PNG, JPEG, WebP, GIF, BMP, TIFF; max 100 MiB). |
| `file_base64` | `string` | One of | Pure standard Base64 file contents (no `data:` prefix; max 100 MiB decoded). |
| `filename` | `string` | With `file_base64` | Bare filename (no path separators). Optional override when using `file_path`. |

**Protocol notes:**
- Sends only `purpose` and `file` multipart fields (DeepSeek rejects extra fields with HTTP 400).
- Transparently handles leading keep-alive newlines before the JSON response.
- Detects post-start errors returned with HTTP 200 and an `{ "error": ... }` body, surfacing them as `isError: true` with retryability hints.
- Preserves raw `pages[].text` output (including `<｜ref｜>` and `<｜box｜>` tokens with normalized `0–1000` coordinates) and `finish_reason` (`"stop"` or `"length"`).
- Disconnecting does **not** cancel an in-flight OCR job on DeepSeek's server.

</details>

<a id="deepseek_tts"></a>
<details>
<summary><strong><code>deepseek_tts</code></strong> — Text to speech</summary>

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| `text` | `string` | *(required)* | Non-whitespace text (auto language detection; max 10,000 billed chars where Han = 2 and others = 1; JSON body max 64 KiB). |
| `voice_id` | `"stella" \| "tide"` | `"stella"` | `"stella"` (female) or `"tide"` (male). |
| `format` | `"wav" \| "pcm"` | `"wav"` | `"wav"` (`audio/wav`) or `"pcm"` (raw 24 kHz 16-bit signed mono PCM, `audio/pcm`). |
| `filter_markdown` | `boolean` | `true` | Strip Markdown formatting before synthesis. |
| `output_path` | `string` | Auto-generated | Target path on disk. Defaults to a unique file in `DEEPSEEK_TTS_OUTPUT_DIR`. |
| `return_audio` | `"auto" \| "always" \| "never"` | `"auto"` | Controls inline Base64 MCP `audio` block (`"auto"` includes it when `byte_length <= DEEPSEEK_TTS_MAX_INLINE_BYTES`). |

Synthesized audio is streamed to a temporary sibling file and atomically renamed once complete; truncated or 0-byte streams fail cleanly and remove the temp file.

```json
{
  "text": "Hello from DeepSeek!",
  "voice_id": "stella",
  "format": "wav",
  "return_audio": "auto"
}
```

</details>

<a id="deepseek_asr"></a>
<details>
<summary><strong><code>deepseek_asr</code></strong> — Speech to text</summary>

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `file_path` | `string` | One of | Local path to 16-bit PCM WAV (8/16/22.05/24/32/44.1/48 kHz) or Ogg Opus (max 8 MiB, 120s). |
| `file_base64` | `string` | One of | Pure standard Base64 audio contents (no `data:` prefix; max 8 MiB decoded). |
| `filename` | `string` | With `file_base64` | Bare filename (no path separators). Optional override when using `file_path`. |

Language is detected automatically. For stereo audio, only the left channel is recognized. Returns `{ request_id, text, duration_ms }`.

</details>

## Configuration

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `DEEPSEEK_API_KEY` | Yes (at call time) | — | Bearer API key sent in the `Authorization` header. |
| `DEEPSEEK_BASE_URL` | No | `https://api.deepseek.com` | Base API URL (trailing slashes are stripped). |
| `DEEPSEEK_TIMEOUT_MS` | No | `60000` | Timeout in ms for `models`, `balance`, `list/retrieve/delete files`, `search`, and `fetch`. |
| `DEEPSEEK_INFERENCE_TIMEOUT_MS` | No | `300000` | Timeout in ms for `create_chat_completion`, `create_response`, `create_message`, and `create_completion`. |
| `DEEPSEEK_FILES_TIMEOUT_MS` | No | `210000` | Timeout in ms for `deepseek_create_file` upload and synchronous document parsing. |
| `DEEPSEEK_OCR_TIMEOUT_MS` | No | `210000` | Timeout in ms for `ocr` (above DeepSeek's 180s limit). |
| `DEEPSEEK_TTS_TIMEOUT_MS` | No | `180000` | Timeout in ms for `tts` HTTP streaming. |
| `DEEPSEEK_ASR_TIMEOUT_MS` | No | `180000` | Timeout in ms for `asr` upload and recognition. |
| `DEEPSEEK_TTS_OUTPUT_DIR` | No | `<os.tmpdir()>/deepseek-tools-mcp-tts` | Directory used when `output_path` is omitted in `deepseek_tts`. |
| `DEEPSEEK_TTS_MAX_INLINE_BYTES` | No | `1048576` (1 MiB) | Max byte threshold for inline Base64 audio when `return_audio` is `"auto"`. |

## Error Handling & Security

- **Actionable errors:** Parses OpenAI-compatible `{ error: { message, type, code } }` responses, classifies HTTP `408`/`429`/`5xx` (and transient OCR errors) as retryable, and surfaces clear hints for `400` (`Content Exists Risk`), `401`, `402`, `403`, `404`, and `413`.
- **No blind auto-retries:** Avoids duplicate billing or consuming extra concurrency slots on non-trivial endpoints.
- **Secret protection:** `DEEPSEEK_API_KEY` is never logged to stdout/stderr and is scrubbed (`[REDACTED]`) if echoed in an error response.
- **Clean stdio stream:** Diagnostics are written exclusively to `stderr`; `stdout` is reserved for MCP protocol frames.
- **Input hygiene:** Rejects `data:` URI prefixes on Base64 inputs, URLs containing embedded credentials, path separators in upload `filename` and `file_id` values, and oversized files before reading them into memory.

## Project Structure

```text
deepseek_tools_mcp/
├── .github/workflows/
│   ├── ci.yml                # GitHub Actions CI (typecheck, build, test)
│   └── publish.yml           # Automated npm publish (OIDC Trusted Publishing)
├── src/
│   ├── index.ts              # CLI entrypoint (serveStdio)
│   ├── server.ts             # McpServer factory registering all 15 tools
│   ├── config.ts             # Environment config loader & API limit constants
│   ├── client.ts             # DeepSeekClient & DeepSeekApiError
│   ├── types.ts              # Shared API request/response types
│   ├── tools/                # One module per MCP tool
│   └── utils/                # Validation, file/Base64/stream helpers, result formatters
└── tests/
    ├── client.test.ts             # Client, auth, error parsing, timeout tests
    ├── validation.test.ts         # URL, filename, file_id, Base64, file & TTS char tests
    ├── tools.test.ts              # All 15 tools over InMemoryTransport (mocked fetch)
    └── server.integration.test.ts # Stdio handshake test against dist/index.js
```

## Development

```bash
git clone https://github.com/ttianeo/deepseek_tools_mcp.git
cd deepseek_tools_mcp
npm install         # Installs dependencies and runs build via prepare

npm run typecheck   # Type-check without emitting
npm run build       # Compile TypeScript to dist/
npm test            # Run Vitest unit and integration tests
npm run dev         # Watch mode compilation
npm start           # Run compiled stdio server
```

### Publishing

Releases are published automatically to npm as `@tianeo/deepseek-tools-mcp` by [`.github/workflows/publish.yml`](.github/workflows/publish.yml) using npm Trusted Publishing (OIDC, with automatic provenance) whenever a `v*` tag is pushed:

1. Bump the version in `package.json` (and sync `package-lock.json` via `npm install --package-lock-only`), and update `SERVER_VERSION` in `src/server.ts`.
2. Commit the changes and push to `main`.
3. Create and push a matching tag (e.g. `git tag v0.2.0 && git push origin v0.2.0`). Tags containing `-` (e.g. `v0.2.0-beta.1`) publish under the `next` dist-tag.

> **First-time setup:** Publish the initial version manually with `npm publish --access public`, then configure a Trusted Publisher on npmjs.com (**Package Settings → Trusted Publisher → GitHub Actions**) with owner `ttianeo`, repository `deepseek_tools_mcp`, and workflow filename `publish.yml`.

## API References

- [Chat Completions API](https://api-docs.deepseek.com/api/create-chat-completion/)
- [Responses API](https://api-docs.deepseek.com/api/create-response/)
- [Messages API](https://api-docs.deepseek.com/api/create-message/)
- [FIM Completion API (Beta)](https://api-docs.deepseek.com/api/create-completion/)
- [List Models](https://api-docs.deepseek.com/api/list-models/)
- [Get User Balance](https://api-docs.deepseek.com/api/get-user-balance/)
- [Upload File](https://api-docs.deepseek.com/api/create-file/)
- [List Files](https://api-docs.deepseek.com/api/list-files/)
- [Retrieve File](https://api-docs.deepseek.com/api/retrieve-file/)
- [Delete File](https://api-docs.deepseek.com/api/delete-file/)
- [Web Search](https://api-docs.deepseek.com/api/search/)
- [Web Fetch](https://api-docs.deepseek.com/api/fetch/)
- [OCR](https://api-docs.deepseek.com/api/ocr/)
- [Text to Speech](https://api-docs.deepseek.com/api/tts/)
- [Speech to Text](https://api-docs.deepseek.com/api/asr/)

## License

Licensed under the **MIT + No Capture License (MITNC-1.1)** (`SPDX-License-Identifier: LicenseRef-MITNC-1.1`), a **source-available** license (not OSI Open Source). See [LICENSE](LICENSE) for full terms.
