# Tools Reference

[Docs](README.md) · [简体中文](zh/tools-reference.md) · [← Repo README](../README.md)

Complete reference for all 15 MCP tools exposed by `deepseek-tools-mcp`, including upstream endpoints, `stdio` vs Streamable HTTP differences, parameter tables, pre-flight validation rules, and official DeepSeek API links.

## Tool Summary

| Tool | Upstream Endpoint | Mode (`stdio` / HTTP) | Key Limits | Reference |
| --- | --- | --- | --- | --- |
| `deepseek_create_chat_completion` | `POST /chat/completions` (auto `/beta/chat/completions`) | Read-only / Read-only | `stream: false`; `max_tokens`: `1–393,216`; `stop`: `1–16` (`<= 512 B` each) | [Details](#deepseek_create_chat_completion) |
| `deepseek_create_response` | `POST /responses` | Read-only / Read-only | `stream: false`; stateless (`input` or `instructions` required) | [Details](#deepseek_create_response) |
| `deepseek_create_message` | `POST /anthropic/v1/messages` | Read-only / Read-only | `stream: false`; auto `anthropic-beta` header for `file` sources; `stop_sequences`: `1–16` (`<= 512 B` each) | [Details](#deepseek_create_message) |
| `deepseek_create_completion` | `POST /beta/completions` | Read-only / Read-only | `stream: false`; `echo: true` mutually exclusive with `suffix`/`logprobs` | [Details](#deepseek_create_completion) |
| `deepseek_list_models` | `GET /models` | Read-only / Read-only | — | [Details](#deepseek_list_models) |
| `deepseek_get_user_balance` | `GET /user/balance` | Read-only / Read-only | — | [Details](#deepseek_get_user_balance) |
| `deepseek_create_file` | `POST /files` | Writes remote / Writes remote | Images: 64 MiB; PDF/Word/PPT: 100 MiB; text/spreadsheets/ebooks: 32 MiB; filename: 512 B; 25 GiB / 10,000 files | [Details](#deepseek_create_file) |
| `deepseek_list_files` | `GET /files` | Read-only / Read-only | `limit`: `1–1,000` (default `1,000`) | [Details](#deepseek_list_files) |
| `deepseek_retrieve_file` | `GET /files/:file_id` | Read-only / Read-only | — | [Details](#deepseek_retrieve_file) |
| `deepseek_delete_file` | `DELETE /files/:file_id` | Destructive / Destructive | Marked with `destructiveHint: true` | [Details](#deepseek_delete_file) |
| `deepseek_search` | `POST /v1/tools/search` | Read-only / Read-only | `count`: `1–50`; query: `1–10,000` chars; image: 32 MiB; body: 48 MiB; 100 QPS | [Details](#deepseek_search) |
| `deepseek_fetch` | `POST /v1/tools/fetch` | Read-only / Read-only | HTTP/HTTPS URL, max 8,192 chars, no credentials; 25 QPS (+ per-domain) | [Details](#deepseek_fetch) |
| `deepseek_ocr` | `POST /v1/tools/ocr` | Read-only / Read-only | 100 MiB, 1,000 pages, 180s window, 15 concurrent jobs; filename: 512 B | [Details](#deepseek_ocr) |
| `deepseek_tts` | `POST /v1/tools/tts` | Writes file / Read-only (zero-disk) | 10,000 billed chars (Han=2, others=1), 64 KiB body, up to 30 min audio, 50 concurrent requests; `destructiveHint: true` in `stdio`, `false` in HTTP | [Details](#deepseek_tts) |
| `deepseek_asr` | `POST /v1/tools/asr` | Read-only / Read-only | 8 MiB, 120 seconds, 50 concurrent requests; filename: 512 B | [Details](#deepseek_asr) |

> [!NOTE]
> **Scope & transport behavior:**
> - All four inference tools (`deepseek_create_chat_completion`, `deepseek_create_response`, `deepseek_create_message`, `deepseek_create_completion`) always send `stream: false` because MCP tool calls are single request/response invocations.
> - `deepseek_tts` wraps only the HTTP streaming endpoint (`POST /v1/tools/tts`); WebSocket streaming (`wss://api.deepseek.com/v1/tools/tts`) is out of scope.
> - `destructiveHint: true` is set only on `deepseek_delete_file` and on `deepseek_tts` in `stdio` mode (in Streamable HTTP mode, `deepseek_tts` sets `readOnlyHint: true` and `destructiveHint: false`).
> - In Streamable HTTP mode, `deepseek_create_file`, `deepseek_ocr`, `deepseek_asr`, `deepseek_search`, and `deepseek_tts` use strict schemas (`z.strictObject`) that explicitly reject disabled parameters (such as `file_path`, `image_path`, `output_path`, `overwrite`, `return_audio: "never"`, `file_url` when `MCP_HTTP_ALLOW_REMOTE_FILE_URLS=false`, or `artifact_id`/`return_audio: "artifact_only"` when `MCP_HTTP_ARTIFACTS_ENABLED=false`).

## Inference Tools

All four inference tools use the `DEEPSEEK_INFERENCE_TIMEOUT_MS` timeout (default `300000` ms) and accept identical input schemas in both `stdio` and Streamable HTTP modes.

### `deepseek_create_chat_completion`

- **Endpoint:** `POST /chat/completions` — automatically routes to `POST /beta/chat/completions` when any `assistant` message sets `prefix: true` or any function tool sets `strict: true`.
- **Official API doc:** [Chat Completions](https://api-docs.deepseek.com/api/create-chat-completion/)
- **Mode:** Read-only (`readOnlyHint: true`, `idempotentHint: false`, `openWorldHint: true`).
- **Required:** `model` (e.g. `"deepseek-flash"`, `"deepseek-v4-pro"`), `messages` (at least 1 message; roles: `system`, `user`, `assistant`, `tool`, `latest_reminder`).
- **Key options:**
  - `thinking`: `{ type: "enabled" | "disabled" }` — overrides `reasoning_effort` when provided. Models matching `deepseek-reasoner*`, `deepseek-v4*`, or `deepseek-flash*` default to thinking enabled; `deepseek-chat` does not.
  - `reasoning_effort`: `"none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"` (`"none"` disables; `"low"`/`"high"`/`"max"` enable, default `"high"`; `"minimal"` → `"low"`, `"medium"`/`"xhigh"` → `"high"`).
  - `max_tokens`: integer `1–393,216`.
  - `response_format`: `{ type: "text" | "json_object" }`.
  - `stop`: string or array of `1–16` non-empty strings, each `<= 512` UTF-8 bytes.
  - `temperature`: `[0, 2]` (default `1`; ignored in thinking mode).
  - `top_p`: `(0, 1]`.
  - `tools`: array of `function` tools (name `1–128` chars matching `^[a-zA-Z0-9_-]+$`, optional `strict: true`), `deepseek_web_search`, or `deepseek_read_url`.
  - `tool_choice`: `"none" | "auto" | "required" | { type: "function", function: { name } }`.
  - `safety_check`: `{ level: "low" | "high" }`.
  - `title`: `{ enabled: boolean }`.
  - `logprobs`: boolean.
  - `top_logprobs`: integer `0–20` (requires `logprobs: true`).
  - `user_id`: string `<= 512` UTF-8 bytes.
- **Pre-flight checks:**
  - `latest_reminder` must immediately precede a `user` message (its `"<date>,<weekday>,<location>,<platform>,<language>"` format is a convention only, not parsed client-side).
  - `file` content parts require **exactly one** of `file_id` or `file_data` (base64 data URL), and `filename` is allowed only with `file_data`.
  - `image_url.url` must be a valid HTTP/HTTPS URL (`<= 8,192` chars, no credentials) or base64 data URL.
  - `top_logprobs` requires `logprobs: true`.
  - Duplicate function tool names are rejected.
  - Thinking mode rejects named function `tool_choice` and `tool_choice: "required"`. Forced `tool_choice` (`"required"` or named function) is also rejected whenever `deepseek_web_search` or `deepseek_read_url` is declared, even with thinking disabled (use `"auto"` or `"none"`).
  - Budget sufficient `max_tokens` (e.g., `>= 1,024`) when thinking mode or web tools are enabled so reasoning tokens do not exhaust the budget and leave visible `content` empty (`finish_reason: "length"`).

### `deepseek_create_response`

- **Endpoint:** `POST /responses` (OpenAI Responses format).
- **Official API doc:** [Responses](https://api-docs.deepseek.com/api/create-response/)
- **Mode:** Read-only (`readOnlyHint: true`, `idempotentHint: false`, `openWorldHint: true`).
- **Required:** `model`, plus at least one of `input` (string or item array) or `instructions`.
- **Key options:**
  - `reasoning`: `{ effort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" }` (`"none"` disables; `"low"`/`"high"`/`"max"` enable; `"minimal"` → `"low"`, `"medium"`/`"xhigh"` → `"high"`).
  - `max_output_tokens`: integer `>= 1`.
  - `temperature`: `[0, 2]` (default `1`; ignored in thinking mode).
  - `top_p`: `(0, 1]`.
  - `text`: `{ format?: { type: "text" | "json_object" | "json_schema", name?, schema? } }` (`name` and `schema` required when `type` is `"json_schema"`).
  - `tools`: `function` (top-level `name`/`description`/`parameters`), `custom` (`name` must be `"apply_patch"`), `web_search`, client `tool_search` (`execution: "client"` required), `deepseek_web_search`, `deepseek_read_url`.
  - `tool_choice`: `"none" | "auto" | "required" | { type: "function", name }`.
  - `top_logprobs`: integer `0–20`.
  - `user`: string `<= 512` UTF-8 bytes.
  - `safety_check`: `{ level: "low" | "high" }`.
  - `title`: `{ enabled: boolean }`.
- **Pre-flight checks:**
  - At least one of `input` or `instructions` must be non-null.
  - Forbids `input_image` in `assistant` messages.
  - Enforces `image_url` vs `file_id` mutual exclusivity on `input_image`, and requires string `file_id` on `input_file`.
  - Rejects mixing `web_search` or `tool_search` with `deepseek_web_search` or `deepseek_read_url`.
  - Rejects forced `tool_choice` (`"required"` or `{ type: "function", name }`) when `deepseek_web_search` or `deepseek_read_url` is declared (use `"auto"` or `"none"`).
  - Validates `function` name pattern (`^[a-zA-Z0-9_-]+$`, `1–128` chars), uniqueness, `custom` tool name `"apply_patch"`, `tool_search` `execution: "client"`, and `json_schema` completeness (`name` + `schema`).

### `deepseek_create_message`

- **Endpoint:** `POST /anthropic/v1/messages` (Anthropic Messages API compatible). Automatically attaches `anthropic-beta: files-api-2025-04-14` when any `image` or `document` block (including nested inside `tool_result.content`) uses `source.type: "file"`.
- **Official API doc:** [Messages](https://api-docs.deepseek.com/api/create-message/)
- **Mode:** Read-only (`readOnlyHint: true`, `idempotentHint: false`, `openWorldHint: true`).
- **Required:** `model` (e.g. `"deepseek-flash"`, `"deepseek-v4-pro"`), `messages` (at least 1 message; roles: `user`, `assistant`, `system`, `latest_reminder`).
  - *Claude model alias note:* The schema description notes DeepSeek's upstream aliases (`claude-opus*` → `deepseek-v4-pro`, other `claude*` → `deepseek-flash`). This server forwards `model` verbatim to DeepSeek without client-side rewriting.
- **Key options:**
  - `system`: top-level system prompt (string or array of content blocks).
  - `max_tokens`: integer `>= 1` (optional in DeepSeek's HTTP API; includes thinking tokens).
  - `thinking`: `{ type: "enabled" | "disabled" | "adaptive", budget_tokens?: integer >= 0 }` (`"enabled"`/`"adaptive"` enable thinking; `"disabled"` disables; overrides `output_config.effort`; `budget_tokens` is a compatibility field ignored by DeepSeek).
  - `output_config`: `{ effort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "ultra" | "max" }` (`"none"` disables; `"low"`/`"high"`/`"max"` enable, default `"high"`; aliases `"minimal"` → `"low"`, `"medium"`/`"xhigh"` → `"high"`, `"ultra"` → `"max"`).
  - `stop_sequences`: array of `1–16` non-empty strings, each `<= 512` UTF-8 bytes.
  - `temperature`: `[0, 2]` (takes effect in non-thinking mode; fixed at `1.0` in thinking mode).
  - `top_p`: `(0, 1]`.
  - `tools`: client tools (omit `type` or set `"custom"`) and server tools (`deepseek_web_search`, `deepseek_read_url`, `web_search_*`, e.g. `web_search_20250305`); supports `defer_loading: true`.
  - `tool_choice`: `{ type: "none" | "auto" | "any" | "tool", name?, disable_parallel_tool_use? }` (`disable_parallel_tool_use` is accepted for compatibility and ignored by DeepSeek).
  - `metadata`: `{ user_id?: string }` (`<= 512` UTF-8 bytes; other metadata fields ignored).
  - `safety_check`: `{ level: "low" | "high" }`.
  - `title`: `{ enabled: boolean }`.
- **Pre-flight checks:**
  - `tool_result` blocks must precede text/image blocks in `user` messages.
  - `system` cannot appear between an `assistant` `tool_use` block and its `tool_result`.
  - `latest_reminder` must immediately precede a `user` message (its `"<date>,<weekday>,<location>,<platform>,<language>"` format is a convention only).
  - `source.type: "file"` validates `file_id` and automatically triggers `anthropic-beta: files-api-2025-04-14` (including nested inside `tool_result.content`); `source.type: "url"` validates `source.url` (`<= 8,192` chars, HTTP/HTTPS, no credentials).
  - Duplicate tool names are rejected; `deepseek_web_search`/`deepseek_read_url` cannot be combined with other server tools or with `defer_loading: true`; if any tool sets `defer_loading: true`, at least one tool must not.
  - In thinking mode (default for `deepseek-reasoner*`, `deepseek-v4*`, `deepseek-flash*`; not `deepseek-chat`), `tool_choice.type: "tool"` is rejected, and `"any"` is rejected when only client tools are declared. Forced `tool_choice` (`"any"` or `"tool"`) is also rejected whenever `deepseek_web_search` or `deepseek_read_url` is declared, even with thinking disabled. `tool_choice.name` cannot name `deepseek_web_search` or `deepseek_read_url`.

### `deepseek_create_completion`

- **Endpoint:** `POST /beta/completions` (Fill-In-the-Middle completion).
- **Official API doc:** [FIM Completion (Beta)](https://api-docs.deepseek.com/api/create-completion/)
- **Mode:** Read-only (`readOnlyHint: true`, `idempotentHint: false`, `openWorldHint: true`).
- **Required:** `model`, `prompt`.
- **Key options:** `suffix`, `echo`, `logprobs` (`0–20`), `max_tokens` (`>= 0`), `stop` (string or array of `1–16` non-empty strings, each `<= 512` UTF-8 bytes), `temperature` (`[0, 2]`, default `1`), `top_p` (`(0, 1]`, default `1`).
- **Pre-flight checks:** Rejects `echo: true` combined with `suffix` or `logprobs`; validates `stop` sequence count and UTF-8 byte limits.
- **Upstream caveat:** Requesting `logprobs` on `/beta/completions` for some models (e.g. `deepseek-flash`) may return placeholder `0`/`-9999` values or degraded completion text.

## Models & Balance Tools

Both tools take no parameters, use `DEEPSEEK_TIMEOUT_MS` (default `60000` ms), and behave identically in `stdio` and Streamable HTTP modes.

### `deepseek_list_models`

- **Endpoint:** `GET /models`
- **Official API doc:** [List Models](https://api-docs.deepseek.com/api/list-models/)
- **Mode:** Read-only (`readOnlyHint: true`, `idempotentHint: true`, `openWorldHint: true`).
- **Parameters:** None.
- **Returns:** `{ object: "list", data: [...] }` with each model's `id`, `owned_by`, and optional metadata (`name`, `context_window`, `max_output_tokens`, `input_modalities`, `output_modalities`, `effort`, and `api_capabilities`).

### `deepseek_get_user_balance`

- **Endpoint:** `GET /user/balance`
- **Official API doc:** [Get User Balance](https://api-docs.deepseek.com/api/get-user-balance/)
- **Mode:** Read-only (`readOnlyHint: true`, `idempotentHint: true`, `openWorldHint: true`).
- **Parameters:** None.
- **Returns:** `{ is_available, balance_infos }` with `currency` (`CNY` / `USD`), `total_balance`, `granted_balance`, and `topped_up_balance`.

## Files API Tools

### `deepseek_create_file`

- **Endpoint:** `POST /files` (uses `DEEPSEEK_FILES_TIMEOUT_MS`, default `210000` ms).
- **Official API doc:** [Upload File](https://api-docs.deepseek.com/api/create-file/)
- **Mode:** Writes remote (`readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`, `openWorldHint: true`).

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `purpose` | `"user_data" \| "text_recognition" \| "rich_layout_recognition"` | Yes | `user_data` (images max 64 MiB; text/spreadsheets/ebooks max 32 MiB) or document parsing (PDF/Word/PPT/images max 100 MiB). |
| `file_path` | `string` | One of (`stdio` only) | Local file path to upload (disabled and rejected in HTTP mode). |
| `file_base64` | `string` | One of | Pure standard Base64 file contents (no `data:` prefix). |
| `file_url` | `string` | One of | Public HTTP/HTTPS URL fetched server-side with SSRF protection (no credentials, max 8,192 chars; omitted and rejected in HTTP mode when `MCP_HTTP_ALLOW_REMOTE_FILE_URLS=false`). |
| `artifact_id` | `string` | One of (HTTP only) | Ephemeral artifact ID staged via `POST <mcp-path>/artifacts` (or returned by `deepseek_tts`). Available only in HTTP mode when `MCP_HTTP_ARTIFACTS_ENABLED=true`. |
| `filename` | `string` | With `file_base64` | Bare filename (no `/`, `\`, `:`, or control chars; max 512 UTF-8 bytes). Optional override for `file_path`, `file_url`, or `artifact_id`. |
| `expires_after_seconds` | `integer` | No | Optional lifetime in seconds (`3,600–2,592,000`, 1 hour to 30 days). Sends `expires_after[anchor]=created_at`. Omit to keep permanently. |

- Provide **exactly one** enabled source (`file_path`, `file_base64`, or `file_url` in `stdio` mode; `file_base64`, plus `file_url` and/or `artifact_id` when enabled, in HTTP mode).
- Sends `purpose` before `file` as required for document uploads.
- For `user_data` files exceeding `32 MiB`, the server checks image magic bytes and rejects non-image files (`JPEG`, `PNG`, `GIF`, `WebP` may be up to `64 MiB`).
- Account quotas: `25 GiB` total and `10,000` files.
- For document parsing purposes, the response returns only after server-side parsing succeeds, and disconnecting does **not** cancel parsing (stored files are still billed if parsing completes).
- Returns `{ id, object, bytes, created_at, filename, purpose, expires_at? }`.

### `deepseek_list_files`

- **Endpoint:** `GET /files`
- **Official API doc:** [List Files](https://api-docs.deepseek.com/api/list-files/)
- **Mode:** Read-only (`readOnlyHint: true`, `idempotentHint: true`, `openWorldHint: true`).

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `after` | `string` | — | Pagination cursor (`file_id`). Returns files listed after this ID. |
| `limit` | `integer` | `1000` | Maximum number of files to return (`1–1,000`). |
| `order` | `"asc" \| "desc"` | `"asc"` | Sort order by creation time. |
| `purpose` | `"user_data" \| "text_recognition" \| "rich_layout_recognition"` | — | Filter results to a specific purpose. |

Returns `{ object: "list", data: [...], first_id, last_id, has_more }`. Files uploaded for OCR/document parsing appear only after parsing succeeds.

### `deepseek_retrieve_file`

- **Endpoint:** `GET /files/:file_id`
- **Official API doc:** [Retrieve File](https://api-docs.deepseek.com/api/retrieve-file/)
- **Mode:** Read-only (`readOnlyHint: true`, `idempotentHint: true`, `openWorldHint: true`).

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `file_id` | `string` | Yes | The file identifier to retrieve (e.g., `file-api-...`). Rejects empty values, `.`, `..`, and `[/\\\0?#\s]`. No client-side max length is enforced. |

Returns `{ id, object, bytes, created_at, filename, purpose, expires_at? }`.

### `deepseek_delete_file`

- **Endpoint:** `DELETE /files/:file_id`
- **Official API doc:** [Delete File](https://api-docs.deepseek.com/api/delete-file/)
- **Mode:** Destructive (`readOnlyHint: false`, `destructiveHint: true`, `idempotentHint: false`, `openWorldHint: true`).

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `file_id` | `string` | Yes | The file identifier to delete (e.g., `file-api-...`). Rejects empty values, `.`, `..`, and `[/\\\0?#\s]`. No client-side max length is enforced. |

Returns `{ id, object: "file", deleted: true }`. Marked with `destructiveHint: true`.

## Web Tools

Both tools use `DEEPSEEK_TIMEOUT_MS` (default `60000` ms).

### `deepseek_search`

- **Endpoint:** `POST /v1/tools/search`
- **Official API doc:** [Web Search](https://api-docs.deepseek.com/api/search/)
- **Mode:** Read-only (`readOnlyHint: true`, `idempotentHint: false`, `openWorldHint: true`).

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `type` | `"text" \| "text_to_image" \| "image_to_image"` | `"text"` | Search mode. |
| `query` | `string` | — | `1–10,000` Unicode chars (non-whitespace). Required for `text` and `text_to_image`; optional auxiliary text for `image_to_image`. |
| `image_url` | `string` | — | HTTP/HTTPS query image URL (no credentials, max 8,192 chars). `image_to_image` only. |
| `image_base64` | `string` | — | Pure standard Base64 image (no `data:` prefix, max 32 MiB decoded). `image_to_image` only. |
| `image_path` | `string` | — | Local path to JPEG, PNG, GIF, or WebP image (max 32 MiB). `image_to_image` and `stdio` mode only (disabled and rejected in HTTP mode). |
| `artifact_id` | `string` | — | Ephemeral artifact ID staged via `POST <mcp-path>/artifacts` (max 32 MiB). `image_to_image` and HTTP mode only when `MCP_HTTP_ARTIFACTS_ENABLED=true`. |
| `image_region` | `{ x_min?, y_min?, x_max?, y_max? }` | Whole image | Relative crop coordinates in `[0, 1]` with `x_max > x_min` and `y_max > y_min`. `image_to_image` only. |
| `count` | `integer` | `10` | Number of results (`1–50`). |
| `ori_question` | `string \| null` | — | Original user question (`1–10,000` chars) to improve search intent understanding. |
| `localization` | `string` | — | Optional IP address for localized results. |
| `need_content` | `boolean` | `false` | Return page body content (`string` for text search; interleaved text/image segment array for image search). |
| `max_summary_chars` | `integer` | — | Optional character cap (`0–10,000`) applied to each result `summary` (`0` omits summary text; `1` becomes `"…"`; longer values truncate with `"…"`). Omit to return upstream summaries unmodified. |

- For `image_to_image`, provide **exactly one** enabled source (`image_url`, `image_base64`, or `image_path` in `stdio` mode; `image_url`, `image_base64`, or `artifact_id` when enabled in HTTP mode).
- Maximum image size: `32 MiB`; maximum serialized request body: `48 MiB`.
- Supported query operators documented in the tool schema are forwarded intact: `site:`, `-site:`, `-`, `-"..."`, `"..."`, `lang:`, `after:`, and `before:`. Note that `query` is forwarded verbatim to DeepSeek without client-side operator parsing (so operators such as `OR` shown in the example below pass through unchanged).
- Temporary `image.url` and `image.thumbnail_url` links expire after **7 days**; `image.originurl` may be omitted, signed with short expiry, blocked by anti-hotlink/bot protection (`HTTP 400: unable to fetch image from 'image.url'`), or unreachable—fall back to `image_base64`, `artifact_id` (HTTP), or `image_path` (`stdio`).
- Upstream rate limit: `100 QPS`.

```json
{
  "type": "text",
  "query": "DeepSeek site:github.com OR site:huggingface.co lang:en",
  "count": 5,
  "need_content": true
}
```

### `deepseek_fetch`

- **Endpoint:** `POST /v1/tools/fetch`
- **Official API doc:** [Web Fetch](https://api-docs.deepseek.com/api/fetch/)
- **Mode:** Read-only (`readOnlyHint: true`, `idempotentHint: false`, `openWorldHint: true`).

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `url` | `string` | Yes | HTTP/HTTPS URL with host, no username/password, max 8,192 characters. |

Returns `{ title, content }` where `content` is the extracted Markdown body. Upstream rate limit: `25 QPS` (plus per-domain limits).

## Multimodal Tools

### `deepseek_ocr`

- **Endpoint:** `POST /v1/tools/ocr` (uses `DEEPSEEK_OCR_TIMEOUT_MS`, default `210000` ms).
- **Official API doc:** [OCR](https://api-docs.deepseek.com/api/ocr/)
- **Mode:** Read-only (`readOnlyHint: true`, `idempotentHint: true`, `openWorldHint: true`).

| Parameter | Type | Required / Default | Description |
| --- | --- | --- | --- |
| `purpose` | `"text_recognition" \| "rich_layout_recognition"` | Yes | `text_recognition` extracts text directly from Word/PPT without images and OCRs everything else; `rich_layout_recognition` OCRs every file page by page. |
| `file_path` | `string` | One of (`stdio` only) | Local file path (PDF, DOC/DOCX, PPT/PPTX, PNG, JPEG, WebP, GIF, BMP, TIFF; max 100 MiB, max 1,000 pages). Disabled and rejected in HTTP mode. |
| `file_base64` | `string` | One of | Pure standard Base64 file contents (no `data:` prefix; max 100 MiB decoded). |
| `file_url` | `string` | One of | Public HTTP/HTTPS URL fetched server-side with SSRF protection (no credentials, max 8,192 chars, max 100 MiB; omitted and rejected in HTTP mode when `MCP_HTTP_ALLOW_REMOTE_FILE_URLS=false`). |
| `artifact_id` | `string` | One of (HTTP only) | Ephemeral artifact ID staged via `POST <mcp-path>/artifacts` (max 100 MiB). Available only in HTTP mode when `MCP_HTTP_ARTIFACTS_ENABLED=true`. |
| `filename` | `string` | With `file_base64` | Bare filename (no `/`, `\`, `:`, or control chars; max 512 UTF-8 bytes). Optional override for `file_path`, `file_url`, or `artifact_id`. |
| `strip_layout_tokens` | `boolean` | `false` | When `true`, strips `<｜ref｜>` and `<｜box｜>` layout tokens from `pages[].text` while preserving Markdown/code indentation. Defaults to `false` (raw output preserved). |

- Provide **exactly one** enabled source (`file_path`, `file_base64`, or `file_url` in `stdio` mode; `file_base64`, plus `file_url` and/or `artifact_id` when enabled, in HTTP mode).
- Sends only `purpose` and `file` multipart fields (DeepSeek rejects extra fields with HTTP 400).
- Strips leading keep-alive newlines transparently and detects post-start HTTP 200 `{ "error": ... }` failures, returning `isError: true` with retryability hints.
- By default (`strip_layout_tokens: false`), preserves raw `pages[].text` output (including `<｜ref｜>` and `<｜box｜>` tokens with normalized `0–1000` coordinates) and `finish_reason` (`"stop"` or `"length"`).
- Upstream limits: `100 MiB`, `1,000` pages, `180s` recognition window, `15` concurrent jobs per account.
- Disconnecting does **not** cancel an in-flight OCR job on DeepSeek's server.

### `deepseek_tts`

- **Endpoint:** `POST /v1/tools/tts` (HTTP streaming only; WebSocket streaming is not included; uses `DEEPSEEK_TTS_TIMEOUT_MS`, default `180000` ms).
- **Official API doc:** [Text to Speech](https://api-docs.deepseek.com/api/tts/)
- **Mode:** Writes file in `stdio` (`readOnlyHint: false`, `destructiveHint: true`); read-only, zero-disk in Streamable HTTP (`readOnlyHint: true`, `destructiveHint: false`).

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `text` | `string` | *(required)* | Non-whitespace text (auto language detection; max `10,000` billed chars where Han = `2` and others = `1`; JSON body max `64 KiB`). |
| `voice_id` | `"stella" \| "tide"` | `"stella"` | `"stella"` (female) or `"tide"` (male). |
| `format` | `"wav" \| "pcm"` | `"wav"` | `"wav"` (`audio/wav`) or `"pcm"` (raw 24 kHz 16-bit signed mono PCM, `audio/pcm`). |
| `filter_markdown` | `boolean` | `true` | Strip Markdown formatting before synthesis. |
| `output_path` | `string` | Auto-generated (`stdio` only) | Target path on disk (`stdio` mode only; disabled and rejected in HTTP mode). Defaults to a unique file in `DEEPSEEK_TTS_OUTPUT_DIR`. |
| `overwrite` | `boolean` | `false` (`stdio` only) | Whether to overwrite an existing file at `output_path` in `stdio` mode (disabled and rejected in HTTP mode). Defaults to `false` to prevent accidental overwrites. |
| `return_audio` | `stdio`: `"auto" \| "always" \| "never" \| "text_base64"`; HTTP: `"auto" \| "always" \| "text_base64"` (+ `"artifact_only"` if artifacts enabled) | `"auto"` | Controls audio delivery. See side-by-side comparison below. |

`return_audio` behavior by transport:

| Value | `stdio` Mode | Streamable HTTP Mode |
| --- | --- | --- |
| `"auto"` (default) | Writes file; attaches MCP `audio` block only if `byte_length <= DEEPSEEK_TTS_MAX_INLINE_BYTES` (default `1 MiB`). | No disk write; attaches MCP `audio` block and stores ephemeral artifact (if enabled). |
| `"always"` | Writes file; always attaches MCP `audio` block. | No disk write; attaches MCP `audio` block and stores ephemeral artifact (if enabled). |
| `"text_base64"` | Writes file; embeds `audio_base64` in the JSON text block. | No disk write; embeds `audio_base64` in the JSON text block and stores ephemeral artifact (if enabled). |
| `"never"` | Writes file; returns file path and metadata only (`audio_included: false`). | Rejected by strict HTTP schema. |
| `"artifact_only"` | Not available. | Artifacts enabled only. Returns metadata + `artifact_id`/`download_path` (plus `download_url` if set). Capped by `min(MCP_HTTP_MAX_TTS_BYTES, min(maxItemBytes, maxTotalBytes, maxOwnerBytes))`. |

- **`stdio` disk cap & safety:** Synthesized audio (capped by `DEEPSEEK_TTS_MAX_BYTES`, default `64 MiB`) is streamed to a temporary sibling file and atomically renamed once complete; truncated or 0-byte streams fail cleanly and remove the temp file.
- **HTTP RAM cap & backend error nuance:** Nothing is written to local disk; the upstream audio response stream is buffered in process RAM (capped by `MCP_HTTP_MAX_TTS_BYTES`, default `16 MiB`) before storing via the configured artifact backend (`memory`, `redis`, `postgres`, or `hybrid`). If storage fails, `"auto"`, `"always"`, and `"text_base64"` silently skip artifact storage (appending a skip message to `note` on `"auto"`/`"always"`), while `"artifact_only"` fails with `isError: true`.
- Returns `billed_char_estimate` along with `byte_length`, `audio_included`, `format`, `mime_type`, `voice_id`, `filter_markdown`, and transport-specific fields (`output_path` in `stdio`; `artifact_id`/`download_path`/`download_url`/`expires_at` in HTTP).
- Upstream limits: up to `30` minutes of audio, `50` concurrent requests per account.

```json
{
  "text": "Hello from DeepSeek!",
  "voice_id": "stella",
  "format": "wav",
  "return_audio": "auto"
}
```

### `deepseek_asr`

- **Endpoint:** `POST /v1/tools/asr` (uses `DEEPSEEK_ASR_TIMEOUT_MS`, default `180000` ms).
- **Official API doc:** [Speech to Text](https://api-docs.deepseek.com/api/asr/)
- **Mode:** Read-only (`readOnlyHint: true`, `idempotentHint: true`, `openWorldHint: true`).

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `file_path` | `string` | One of (`stdio` only) | Local path to 16-bit PCM WAV (8/16/22.05/24/32/44.1/48 kHz) or Ogg Opus (max 8 MiB, 120s). Disabled and rejected in HTTP mode. |
| `file_base64` | `string` | One of | Pure standard Base64 audio contents (no `data:` prefix; max 8 MiB decoded). |
| `file_url` | `string` | One of | Public HTTP/HTTPS URL fetched server-side with SSRF protection (no credentials, max 8,192 chars, max 8 MiB; omitted and rejected in HTTP mode when `MCP_HTTP_ALLOW_REMOTE_FILE_URLS=false`). |
| `artifact_id` | `string` | One of (HTTP only) | Ephemeral artifact ID returned by `deepseek_tts` (zero-Base64 TTS → ASR round-trip) or staged via `POST <mcp-path>/artifacts`. Available only in HTTP mode when `MCP_HTTP_ARTIFACTS_ENABLED=true`. |
| `filename` | `string` | With `file_base64` | Bare filename (no `/`, `\`, `:`, or control chars; max 512 UTF-8 bytes). Optional override for `file_path`, `file_url`, or `artifact_id`. |

- Provide **exactly one** enabled source (`file_path`, `file_base64`, or `file_url` in `stdio` mode; `file_base64`, plus `file_url` and/or `artifact_id` when enabled, in HTTP mode).
- Language is detected automatically. For stereo audio, only the left channel is recognized.
- Upstream limits: `8 MiB`, `120` seconds, `50` concurrent requests per account.
- Returns `{ request_id, text, duration_ms }`.

## Official DeepSeek API References

- **Inference:** [Chat Completions](https://api-docs.deepseek.com/api/create-chat-completion/) · [Responses](https://api-docs.deepseek.com/api/create-response/) · [Messages](https://api-docs.deepseek.com/api/create-message/) · [FIM Completion (Beta)](https://api-docs.deepseek.com/api/create-completion/)
- **Models & Account:** [List Models](https://api-docs.deepseek.com/api/list-models/) · [Get User Balance](https://api-docs.deepseek.com/api/get-user-balance/)
- **Files API:** [Upload File](https://api-docs.deepseek.com/api/create-file/) · [List Files](https://api-docs.deepseek.com/api/list-files/) · [Retrieve File](https://api-docs.deepseek.com/api/retrieve-file/) · [Delete File](https://api-docs.deepseek.com/api/delete-file/)
- **Web & Multimodal:** [Web Search](https://api-docs.deepseek.com/api/search/) · [Web Fetch](https://api-docs.deepseek.com/api/fetch/) · [OCR](https://api-docs.deepseek.com/api/ocr/) · [Text to Speech](https://api-docs.deepseek.com/api/tts/) · [Speech to Text](https://api-docs.deepseek.com/api/asr/)

---

← Previous: [Built-in Skills](skills.md) | Next: [Configuration](configuration.md) →
