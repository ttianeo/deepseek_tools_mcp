---
name: deepseek-inference-routing
description: "Model discovery, balance checks, API selection matrix, beta/header routing, thinking-mode tool_choice rules, message ordering, and HTTP error discipline for DeepSeek inference tools (deepseek_list_models, deepseek_get_user_balance, deepseek_create_chat_completion, deepseek_create_response, deepseek_create_message, deepseek_create_completion)."
metadata:
  server: deepseek-tools-mcp
  category: inference
---

# DeepSeek Inference Routing & Operations

Use `deepseek_list_models` and `deepseek_get_user_balance` to inspect account capabilities and balance, then pick the right inference tool among `deepseek_create_chat_completion`, `deepseek_create_response`, `deepseek_create_message`, and `deepseek_create_completion`.

All four inference tools run **non-streaming (`stream: false`)** because MCP tool calls are single request/response invocations (default timeout **300s**, `DEEPSEEK_INFERENCE_TIMEOUT_MS`).

## Discovery & Balance Checks

- **`deepseek_list_models`** (`GET /models`, no params): inspect live model IDs (e.g., `deepseek-flash`, `deepseek-v4-pro`) and capability metadata (`context_window`, `max_output_tokens`, `input_modalities`, `output_modalities`, `effort.supported_levels`, `api_capabilities`) instead of guessing supported features.
- **`deepseek_get_user_balance`** (`GET /user/balance`, no params): check `is_available` and per-currency (`CNY`/`USD`) `total_balance`, `granted_balance`, and `topped_up_balance` before large batches or after HTTP `402`.

## API Selection Matrix

| Tool | Endpoint | Best Used For |
| --- | --- | --- |
| `deepseek_create_chat_completion` | `POST /chat/completions` *(auto `/beta/chat/completions`)* | Standard OpenAI chat, JSON object mode, prefix continuation, strict function schemas, `logprobs` |
| `deepseek_create_response` | `POST /responses` | Stateless OpenAI Responses item lists, strict `json_schema` output, `apply_patch`, client `tool_search` |
| `deepseek_create_message` | `POST /anthropic/v1/messages` | Anthropic Messages workflows, Claude model aliases, Files API blocks, `defer_loading` |
| `deepseek_create_completion` | `POST /beta/completions` | Fill-In-the-Middle (FIM) code/text completion with `prompt` and optional `suffix` |

Per-tool specifics:
- **`deepseek_create_chat_completion`:** Routes to `/beta/chat/completions` when any assistant message sets `prefix: true` or any function tool sets `strict: true`. `max_tokens` 1–393,216; `top_logprobs` (0–20) requires `logprobs: true`; for `response_format: { type: "json_object" }`, also instruct JSON in messages; `file` parts require exactly one of `file_id` or `file_data` (`filename` only with `file_data`).
- **`deepseek_create_response`:** Requires `input` and/or `instructions`; `text.format.type: "json_schema"` requires both `name` and `schema`; `custom` tool only supports `name: "apply_patch"`; `tool_search` requires `execution: "client"`; cannot mix `web_search` or `tool_search` with `deepseek_web_search`/`deepseek_read_url`; `input_image` is forbidden in `assistant` messages and `image_url` vs. `file_id` are mutually exclusive.
- **`deepseek_create_message`:** Supports Claude model aliases (`claude-opus*` → `deepseek-v4-pro`, other `claude*` → `deepseek-flash`). Automatically attaches `anthropic-beta: files-api-2025-04-14` whenever any `image` or `document` block (including nested inside `tool_result.content`) uses `source.type: "file"`. `defer_loading: true` requires at least one non-deferred tool and cannot be combined with `deepseek_web_search`/`deepseek_read_url`.
- **`deepseek_create_completion`:** `echo: true` is **mutually exclusive** with both `suffix` and `logprobs` (0–20); `max_tokens >= 0`. Upstream caveat: requesting `logprobs` on `/beta/completions` for some models (e.g., `deepseek-flash`) may return placeholder `0`/`-9999` values or degraded completion text.

## Message Ordering & Replay Rules

- **`latest_reminder` (Chat Completions & Messages):** By convention formatted as `"<date>,<weekday>,<location>,<platform>,<language>"` (not format-validated by the server). Validation requires non-empty content and placement **immediately before a `user` message**.
- **Messages API `tool_result` ordering:** Inside a `user` message content array, **all `tool_result` blocks must appear before any `text` or `image` blocks**.
- **Messages API `system` placement:** A mid-conversation `system` message **cannot** appear between an assistant message containing `tool_use` and its subsequent `tool_result`.
- **Multi-turn replay:** Preserve full assistant `tool_calls` / `server_tool_calls` / `reasoning_content` (Chat Completions) or full `thinking` / `tool_use` / server tool blocks (Messages) when continuing tool or thinking conversations.

## Thinking Mode & `tool_choice` Constraints

- For thinking-capable models, thinking mode is **enabled by default** unless disabled via `thinking: { type: "disabled" }`, `reasoning_effort: "none"` (Chat), `reasoning: { effort: "none" }` (Responses), or `output_config: { effort: "none" }` (Messages). Non-thinking models (such as `deepseek-chat`) do not enter thinking mode unless explicitly requested. Explicit `thinking.type` overrides effort. `temperature` is ignored (fixed at `1.0`) in thinking mode.
- **DeepSeek web tools (`deepseek_web_search`, `deepseek_read_url`):** Forced `tool_choice` (`"required"`, `"any"`, or named function/tool) is **rejected across all three APIs** (`Chat Completions`, `Responses`, `Messages`) in **both** thinking and non-thinking modes—always use `"auto"` or `"none"`.
- **Chat Completions in thinking mode:**
  - Named function `tool_choice` (`{ type: "function", function: { name } }`) is **rejected**.
  - `tool_choice: "required"` is **rejected**.
- **Responses API:**
  - Forced `tool_choice` (`"required"` or `{ type: "function", name }`) is **rejected** when `deepseek_web_search` or `deepseek_read_url` is declared.
- **Messages API in thinking mode (`enabled` or `adaptive`):**
  - `tool_choice: { type: "tool", name }` is **rejected** (and `name` can never be `deepseek_web_search` or `deepseek_read_url`).
  - `tool_choice: { type: "any" }` is **rejected** when only client tools are declared (or when `deepseek_web_search`/`deepseek_read_url` is declared).
- **Token budget with thinking / web tools:** Reasoning tokens count against `max_tokens` / `max_output_tokens`. Budget enough tokens (e.g., >= `1,024`) when thinking mode or web tools are enabled so responses do not stop with `finish_reason: "length"` and empty visible `content`.
- If you must force a specific client tool call, disable thinking mode first and avoid pairing forced `tool_choice` with `deepseek_web_search`/`deepseek_read_url`.

## Shared Parameter Limits

- `stop` / `stop_sequences`: 1–16 non-empty strings, each <= **512 UTF-8 bytes**.
- `user_id` / `user` / `metadata.user_id`: <= **512 UTF-8 bytes**.
- Function tool names: 1–128 chars matching `^[a-zA-Z0-9_-]+$`, unique within `tools`.

## Error Retry Discipline

- **Retryable failures** (back off and retry): HTTP `408`, `429`, `500`, `503`, `504`, network errors, and request timeouts.
- **Non-retryable failures** (fix the request, key, or balance before retrying—never blindly retry):
  - `400` — invalid parameters or `Content Exists Risk` moderation block.
  - `401` — invalid API key.
  - `402` — insufficient balance (verify via `deepseek_get_user_balance`).
  - `403` — rejected by security policy.
  - `404` — resource not found.
  - `413` — request payload too large.
