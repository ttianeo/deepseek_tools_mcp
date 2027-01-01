<div align="center">

# DeepSeek Tools MCP

**A `stdio` & Streamable HTTP Model Context Protocol (MCP) server for 15 DeepSeek APIs — inference, models, balance, files, web and image search, page fetch, OCR, TTS, and ASR — with strict pre-flight validation and secret redaction.**

<p>
  <a href="https://www.npmjs.com/package/@tianeo/deepseek-tools-mcp"><img src="https://img.shields.io/npm/v/%40tianeo%2Fdeepseek-tools-mcp?logo=npm&color=CB3837" alt="npm version" /></a>
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22-339933?logo=nodedotjs&logoColor=white" alt="Node.js >= 22" />
  <img src="https://img.shields.io/badge/MCP-stdio%20%7C%20Streamable%20HTTP-4A90E2" alt="MCP stdio | Streamable HTTP" />
  <img src="https://img.shields.io/badge/Tools-15%20DeepSeek%20APIs-4D6BFE" alt="Tools 15 DeepSeek APIs" />
  <a href="https://github.com/ttianeo/deepseek_tools_mcp/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-MITNC--1.1-blue" alt="License MITNC-1.1" /></a>
</p>

<p>
  <strong>English</strong> | <a href="README_zh.md">简体中文</a>
</p>

<p>
  <a href="#features">Features</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#client-setup">Client Setup</a> ·
  <a href="#running-as-a-service">Service Mode</a> ·
  <a href="#usage">Usage</a> ·
  <a href="#mcp-reference">Tools</a> ·
  <a href="#built-in-skills">Skills</a> ·
  <a href="#configuration">Configuration</a> ·
  <a href="#troubleshooting">Troubleshooting</a> ·
  <a href="#security">Security</a>
</p>

</div>

---

## Overview

`deepseek-tools-mcp` is a standard Model Context Protocol (MCP) server supporting both `stdio` and stateless **Streamable HTTP** transports, exposing 15 DeepSeek API endpoints as strongly typed MCP tools. Built on Node.js 22+'s native `fetch` and `node:http`, [`@modelcontextprotocol/server`](https://github.com/modelcontextprotocol/typescript-sdk) v2, and Zod v4, it provides JSON Schema discovery, structured outputs (`outputSchema` + `structuredContent`), protocol-aware routing, and defensive pre-flight checks for files, URLs, and streaming responses.

```mermaid
flowchart LR
    AI["MCP Client<br/>(Cursor / VS Code / CLI)"] -->|"MCP stdio / Streamable HTTP<br/>15 typed tools"| Server["deepseek-tools-mcp<br/>(Zod v4 · Pre-flight Checks · Redaction)"]
    Server -->|"HTTPS (native fetch)<br/>Bearer Auth"| API["DeepSeek API<br/>Inference · Models · Balance<br/>Files · Search · Fetch · OCR · TTS · ASR"]
    Server <-->|"Local I/O<br/>binary inputs & atomic TTS write"| Disk["Local Files<br/>(paths / Base64 / output_path)"]
```

## Features

- **Coverage of 15 DeepSeek APIs**: Chat Completions, Responses, Messages, FIM Completions (Beta), model discovery, account balance, Files API (`create`, `list`, `retrieve`, `delete`), web and image search, page fetch, OCR, TTS, and ASR.
- **Bundled MCP Skills (SEP-2640)**: Ships 4 curated DeepSeek tool skills exposed via the official `io.modelcontextprotocol/skills` extension (`skills/list`, `skills/get`, `resources/directory/read`) and standard MCP Resources (`skill://<name>/SKILL.md`) over both `stdio` and Streamable HTTP.
- **Protocol-aware inference routing**: Routes Chat Completions prefix continuation (`prefix: true`) and strict function schemas (`strict: true`) to `/beta/chat/completions`, attaches the required Files API beta header when Messages API references `file` sources, and sends FIM requests to `/beta/completions`.
- **Flexible binary inputs**: Files upload, OCR, and ASR accept local file paths (`stdio`, optionally constrained by `DEEPSEEK_ALLOWED_LOCAL_DIRS`), SSRF-protected public `file_url`s, pure standard Base64, or ephemeral HTTP `artifact_id`s staged via `POST <mcp-path>/artifacts` (image-to-image search accepts `image_url`, `image_base64`, `image_path` in `stdio`, or `artifact_id` in HTTP mode).
- **Safe streaming TTS**: In `stdio` mode, streams synthesized audio (bounded by `DEEPSEEK_TTS_MAX_BYTES`, default 64 MiB) to a temporary sibling file and atomically renames it into place with accidental-overwrite protection (`overwrite: false` by default). In Streamable HTTP mode, buffers audio in memory (zero disk writes), stores a caller-scoped ephemeral artifact (`artifact_id` + `GET <mcp-path>/artifacts/:id` download and direct `deepseek_asr` round-trip), and supports `return_audio: "text_base64"` or `"artifact_only"`.
- **Protocol-aware uploads and OCR**: Sends `purpose` before `file` for Files API document parsing, sends only `purpose` and `file` for OCR, strips leading keep-alive newlines transparently, and detects embedded HTTP 200 `{ "error": ... }` failures.
- **Strict pre-flight validation**: Rejects unsafe URLs, path separators in upload `filename` and `file_id`, `data:` URI prefixes on Base64 inputs, oversized files, and TTS billed-character overflows before making network calls.
- **Lazy API key handling and secret redaction**: Starts and responds to `tools/list` without `DEEPSEEK_API_KEY`, returns actionable `isError` hints when unset, and redacts echoed keys from error messages.
- **Dual MCP transports**: Runs over `stdio` by default or as a stateless **Streamable HTTP** server (`--transport http` / `MCP_TRANSPORT=http`, **currently under active development** — see [Running as a Service](#running-as-a-service)) with per-request client DeepSeek API key forwarding (no preset server key), built-in localhost DNS rebinding protection (`Host`/`Origin` validation), optional gateway Bearer token auth, structured console logging (`text` or `json` on `stderr` with secret redaction), Prometheus metrics (`GET /metrics`), and a `/health` probe endpoint.
- **Zero-dependency HTTP layer**: Uses Node.js 22+ built-in `fetch`, `node:http`, `FormData`, `Blob`, and `AbortSignal.timeout`.

## Prerequisites

- **Node.js** `>= 22` (`npx` ships with Node.js)
- A **DeepSeek API key** from the [DeepSeek Platform](https://platform.deepseek.com/)

No manual clone or build is required — `npx` downloads the prebuilt package directly from npm.

## Quick Start

Add the standard `mcpServers` entry to your MCP client:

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

## Client Setup

The server speaks standard MCP over `stdio` and Streamable HTTP and works across MCP-compatible clients.

> [!TIP]
> **Windows `npx` & startup latency:** On Windows, MCP hosts that spawn commands without a shell often fail with `ENOENT` when given `"command": "npx"` directly. Wrap it with `cmd /c`:
> ```json
> "command": "cmd",
> "args": ["/c", "npx", "-y", "@tianeo/deepseek-tools-mcp"]
> ```
> To avoid `npx` cold-start timeouts altogether on any OS, install globally (`npm install -g @tianeo/deepseek-tools-mcp`) and use `"command": "deepseek-tools-mcp"`, or invoke `node /path/to/deepseek_tools_mcp/dist/index.js` directly.

> [!NOTE]
> **Streamable HTTP URL & IPv4/IPv6 `localhost`:** HTTP mode binds to IPv4 `127.0.0.1:3000` by default. Prefer `http://127.0.0.1:3000/mcp` over `http://localhost:3000/mcp` on macOS and Windows, where `localhost` often resolves to IPv6 `::1` first (causing fallback latency or connection failures unless you start the server with `--host ::1` / `MCP_HTTP_HOST=::1`).

<details>
<summary><strong>Claude Desktop</strong></summary>

Add to your `claude_desktop_config.json`:
- **macOS:** `~/Library/Application Support/Claude/claude_desktop_config.json`
- **Windows:** `%APPDATA%\Claude\claude_desktop_config.json`

**macOS / Linux:**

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

**Windows (`cmd /c npx`):**

```json
{
  "mcpServers": {
    "deepseek-tools": {
      "command": "cmd",
      "args": ["/c", "npx", "-y", "@tianeo/deepseek-tools-mcp"],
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

Add to `.cursor/mcp.json` or `~/.cursor/mcp.json` (`stdio` mode — on Windows use `"command": "cmd", "args": ["/c", "npx", "-y", "@tianeo/deepseek-tools-mcp"]`):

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

Or connect over Streamable HTTP:

```json
{
  "mcpServers": {
    "deepseek-tools": {
      "url": "http://127.0.0.1:3000/mcp",
      "headers": {
        "Authorization": "Bearer your-deepseek-api-key"
      }
    }
  }
}
```

</details>

<details>
<summary><strong>VS Code / GitHub Copilot</strong></summary>

Add to `.vscode/mcp.json` (`stdio` mode):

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

Or connect over Streamable HTTP (`type: "http"`):

```json
{
  "servers": {
    "deepseek-tools": {
      "type": "http",
      "url": "http://127.0.0.1:3000/mcp",
      "headers": {
        "Authorization": "Bearer your-deepseek-api-key"
      }
    }
  }
}
```

</details>

<details>
<summary><strong>Windsurf &amp; Antigravity</strong></summary>

Add to your MCP config (`mcp_config.json`) in `stdio` mode:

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

Or connect over Streamable HTTP using `serverUrl`:

```json
{
  "mcpServers": {
    "deepseek-tools": {
      "serverUrl": "http://127.0.0.1:3000/mcp",
      "headers": {
        "Authorization": "Bearer your-deepseek-api-key"
      }
    }
  }
}
```

</details>

<details>
<summary><strong>Codex CLI</strong></summary>

Add to `~/.codex/config.toml`:

```toml
[mcp_servers.deepseek-tools]
command = "npx"
args = ["-y", "@tianeo/deepseek-tools-mcp"]

[mcp_servers.deepseek-tools.env]
DEEPSEEK_API_KEY = "your-deepseek-api-key"
```

</details>

<details>
<summary><strong>OpenCode</strong></summary>

Add to `opencode.json` (`type: "local"`):

```json
{
  "mcp": {
    "deepseek-tools": {
      "type": "local",
      "command": ["npx", "-y", "@tianeo/deepseek-tools-mcp"],
      "environment": {
        "DEEPSEEK_API_KEY": "{env:DEEPSEEK_API_KEY}"
      }
    }
  }
}
```

Or connect over Streamable HTTP (`type: "remote"`):

```json
{
  "mcp": {
    "deepseek-tools": {
      "type": "remote",
      "url": "http://127.0.0.1:3000/mcp",
      "headers": {
        "Authorization": "Bearer {env:DEEPSEEK_API_KEY}"
      }
    }
  }
}
```

</details>

## Running as a Service

> [!WARNING]
> **Under Active Development:** Server mode (Streamable HTTP service mode) is still under active development and may contain security vulnerabilities, functional bugs, or breaking changes. Use caution before exposing it to untrusted networks or production workloads, and prefer local `stdio` mode for everyday personal use.

To run a standalone stateless **Streamable HTTP** MCP server instance (default endpoint `http://127.0.0.1:3000/mcp`, health check at `GET /health`, Prometheus metrics at `GET /metrics`):

```bash
npx -y @tianeo/deepseek-tools-mcp --transport http --host 127.0.0.1 --port 3000 --path /mcp
```

Or run the prebuilt multi-arch container image (`linux/amd64`, `linux/arm64`) from GitHub Container Registry (defaults to Streamable HTTP mode on `0.0.0.0:3000`; configure `MCP_HTTP_AUTH_TOKEN` and `MCP_HTTP_ALLOWED_HOSTS` on non-loopback bindings):

```bash
docker run --read-only -p 127.0.0.1:3000:3000 \
  -e MCP_HTTP_AUTH_TOKEN="replace-with-strong-token" \
  -e MCP_HTTP_ALLOWED_HOSTS="127.0.0.1,localhost" \
  ghcr.io/ttianeo/deepseek_tools_mcp:latest
```

Console logs are written to `stderr` by default (`--log-level info --log-format text`, with `request_id` correlation and secret redaction). Pass `--log-format json` for structured NDJSON logs, `--log-level debug` to include `/health` probes, `/metrics` scrapes, and successful upstream DeepSeek API calls, or `--log-level silent` to disable HTTP console logs:

```bash
npx -y @tianeo/deepseek-tools-mcp --transport http --log-level info --log-format json
```

Prometheus metrics (`text/plain; version=0.0.4; charset=utf-8`) are enabled by default on `GET /metrics` (customize with `--metrics-path <path>` or disable with `--no-metrics` / `MCP_HTTP_METRICS_ENABLED=false`). Exposed metrics cover:
- **HTTP**: `deepseek_mcp_http_requests_total`, `deepseek_mcp_http_request_duration_seconds`, `deepseek_mcp_http_requests_in_flight`, and `deepseek_mcp_http_rejections_total` (with bounded route labels `mcp`, `artifacts`, `health`, `metrics`, `unmatched`).
- **MCP tools**: `deepseek_mcp_tool_calls_total`, `deepseek_mcp_tool_call_duration_seconds`, and `deepseek_mcp_tool_calls_in_flight`.
- **DeepSeek upstream API**: `deepseek_mcp_upstream_requests_total` and `deepseek_mcp_upstream_request_duration_seconds` (normalized paths such as `/files/:file_id`).
- **Build & Node.js runtime**: `deepseek_mcp_build_info`, `deepseek_mcp_process_uptime_seconds`, `deepseek_mcp_process_resident_memory_bytes`, `deepseek_mcp_process_heap_used_bytes`, `deepseek_mcp_process_heap_total_bytes`, `deepseek_mcp_process_cpu_user_seconds_total`, `deepseek_mcp_process_cpu_system_seconds_total`, and `deepseek_mcp_nodejs_eventloop_lag_seconds`.

> **Authentication scope (`MCP_HTTP_AUTH_TOKEN` & `/metrics`):** Setting `MCP_HTTP_AUTH_TOKEN` protects **both** `<mcp-path>` and `<mcp-path>/artifacts/*`. On loopback interfaces, `/metrics` remains directly scrapable unless `MCP_HTTP_METRICS_AUTH_TOKEN` is configured; on non-loopback interfaces, `/metrics` falls back to requiring `MCP_HTTP_AUTH_TOKEN` when `MCP_HTTP_METRICS_AUTH_TOKEN` is unset.

In HTTP mode, the server never uses any preset `DEEPSEEK_API_KEY`. Each client supplies its own official DeepSeek API key via `Authorization: Bearer <DEEPSEEK_API_KEY>` (or `X-DeepSeek-API-Key`):

```json
{
  "mcpServers": {
    "deepseek-tools": {
      "url": "http://127.0.0.1:3000/mcp",
      "headers": {
        "Authorization": "Bearer your-deepseek-api-key"
      }
    }
  }
}
```

> **Dual-header auth limitation when `MCP_HTTP_AUTH_TOKEN` is enabled:** When `MCP_HTTP_AUTH_TOKEN` is configured on the server, clients must send **two** headers on every request: `Authorization: Bearer <MCP_HTTP_AUTH_TOKEN>` (gateway auth, never forwarded to DeepSeek) **and** `X-DeepSeek-API-Key: <DEEPSEEK_API_KEY>`. MCP clients whose UI only accepts a single Bearer token without custom extra headers cannot satisfy both headers simultaneously—use a client that supports custom `headers` JSON or terminate gateway auth in a trusted reverse proxy / localhost deployment.

> **Reverse proxies & browser clients (CORS):** Behind Nginx, AWS ALB, Cloudflare, or another HTTPS reverse proxy, set `MCP_HTTP_PUBLIC_URL` (for example `https://mcp.example.com/mcp`) so artifact `download_url` links use the public HTTPS origin rather than internal `http://` hostnames. For browser-based MCP clients (such as MCP Inspector), allowlist their origin hostname in `MCP_HTTP_ALLOWED_ORIGINS` (or use localhost on loopback); CORS preflight (`OPTIONS`) and `Access-Control-*` response headers are automatically enabled for allowlisted origins. See [Configuration](#configuration) for all `MCP_HTTP_*` options.

### Large Binary Transfers & TTS Downloads in HTTP Mode

In Streamable HTTP mode, local filesystem path parameters (`file_path`, `image_path`, `output_path`) are disabled for security, and inline `*_base64` payloads are bounded by `MCP_HTTP_MAX_BODY_BYTES` (default `4 MiB`, ~`3 MiB` raw binary) as well as LLM tool-call token limits. To handle medium/large files (up to `100 MiB`) and deliver TTS audio reliably across all MCP clients:

- **SSRF-protected `file_url`**: Pass a public HTTP/HTTPS `file_url` directly to `deepseek_create_file`, `deepseek_ocr`, or `deepseek_asr` (blocks private/loopback/link-local/metadata IPs, pins resolved IPs against DNS rebinding, and re-validates redirects).
- **Ephemeral in-memory artifacts (`<mcp-path>/artifacts`)**:
  - Upload binary files via `POST <mcp-url>/artifacts` (`multipart/form-data` with a `file` field, or raw body with `X-Filename` / `?filename=...`, authenticated with the same headers as `/mcp`) to receive an `artifact_id` (`art_...`), then pass `artifact_id` to `deepseek_create_file`, `deepseek_ocr`, `deepseek_asr`, or `deepseek_search` (`image_to_image`).
  - `deepseek_tts` automatically stores synthesized audio as an ephemeral caller-scoped artifact (`artifact_id`, `download_path`, optional `download_url` when `MCP_HTTP_PUBLIC_URL` is configured, and `expires_at`). Download the raw `.wav`/`.pcm` via `GET <mcp-url>/artifacts/<artifact_id>` (with your API key header), pass `artifact_id` straight to `deepseek_asr` for a zero-Base64 TTS → ASR closed loop, or request `return_audio: "text_base64"` to embed `audio_base64` in the JSON text block when an MCP client drops binary `audio` blocks.
  - Delete artifacts early with `DELETE <mcp-url>/artifacts/<artifact_id>`. Nothing is ever written to disk; memory is strictly capped by `MCP_HTTP_ARTIFACT_MAX_TOTAL_BYTES` and `MCP_HTTP_ARTIFACT_TTL_SECONDS`.

## Usage

Once connected, you can prompt your AI client to call DeepSeek APIs directly.

- **Search and read documentation**: *"Use `deepseek_search` to find recent DeepSeek API updates on `site:api-docs.deepseek.com`, then fetch the most relevant page with `deepseek_fetch`."*
- **OCR a scanned PDF or image**: *"Run `deepseek_ocr` with `rich_layout_recognition` on `./docs/paper.pdf` and summarize the extracted tables."*
- **Upload and query documents**: *"Upload `./report.pdf` via `deepseek_create_file` with `expires_after_seconds: 3600`, ask `deepseek_create_message` to extract the key metrics, and remove the file afterward with `deepseek_delete_file`."*
- **Synthesize or transcribe audio**: *"Convert this summary to a WAV file using `deepseek_tts` with voice `stella`, or transcribe `./meeting.wav` with `deepseek_asr`."*
- **Check models and balance**: *"List available models with `deepseek_list_models` and check my remaining balance with `deepseek_get_user_balance`."*

## MCP Reference

### Tools

| Tool | Endpoint | Mode | Key Limits |
|------|----------|------|------------|
| `deepseek_create_chat_completion` | `POST /chat/completions` (or `/beta/chat/completions`) | Read-only | Non-streaming (`stream: false`); `max_tokens`: 1–393,216; `stop`: 1–16 (512 B each) |
| `deepseek_create_response` | `POST /responses` | Read-only | Non-streaming (`stream: false`); stateless (`input` or `instructions` required) |
| `deepseek_create_message` | [Messages API](https://api-docs.deepseek.com/api/create-message/) | Read-only | Non-streaming (`stream: false`); auto beta header for `file` sources; `stop_sequences`: 1–16 |
| `deepseek_create_completion` | `POST /beta/completions` | Read-only | Non-streaming (`stream: false`); `echo` mutually exclusive with `suffix`/`logprobs` |
| `deepseek_list_models` | `GET /models` | Read-only | — |
| `deepseek_get_user_balance` | `GET /user/balance` | Read-only | — |
| `deepseek_create_file` | `POST /files` | Writes remote | Images: 64 MiB; PDF/Word/PPT: 100 MiB; text/spreadsheets/ebooks: 32 MiB; filename: 512 B; 25 GiB / 10,000 files |
| `deepseek_list_files` | `GET /files` | Read-only | `limit`: 1–1,000 (default 1,000) |
| `deepseek_retrieve_file` | `GET /files/:file_id` | Read-only | — |
| `deepseek_delete_file` | `DELETE /files/:file_id` | Destructive | Marked with `destructiveHint: true` |
| `deepseek_search` | `POST /v1/tools/search` | Read-only | `count`: 1–50; query: 1–10,000 chars; image: 32 MiB; body: 48 MiB; 100 QPS |
| `deepseek_fetch` | `POST /v1/tools/fetch` | Read-only | HTTP/HTTPS URL, max 8,192 chars, no credentials; 25 QPS (+ per-domain) |
| `deepseek_ocr` | `POST /v1/tools/ocr` | Read-only | 100 MiB, 1,000 pages, 180s window, 15 concurrent jobs |
| `deepseek_tts` | `POST /v1/tools/tts` | Writes file (`stdio`) / Read-only, zero-disk (HTTP) | 10,000 billed chars (Han=2, others=1), 64 KiB body, up to 30 min audio, 50 concurrent requests; `destructiveHint: true` in `stdio`, `false` in HTTP |
| `deepseek_asr` | `POST /v1/tools/asr` | Read-only | 8 MiB, 120 seconds, 50 concurrent requests |

> **Scope note:** All inference tools (`deepseek_create_chat_completion`, `deepseek_create_response`, `deepseek_create_message`, `deepseek_create_completion`) run with `stream: false` because MCP tool calls are single request/response invocations. `deepseek_tts` wraps only the HTTP streaming endpoint (`POST /v1/tools/tts`); WebSocket streaming (`wss://api.deepseek.com/v1/tools/tts`) is out of scope.

<details>
<summary><strong>Inference Tools</strong> (Chat Completions, Responses, Messages, FIM)</summary>

#### `deepseek_create_chat_completion`

Wraps `POST /chat/completions` and automatically routes to `POST /beta/chat/completions` when any `assistant` message sets `prefix: true` or any function tool sets `strict: true`.

- **Required:** `model` (e.g. `"deepseek-flash"`, `"deepseek-v4-pro"`), `messages` (roles: `system`, `user`, `assistant`, `tool`, `latest_reminder`).
- **Key options:** `thinking`, `reasoning_effort`, `max_tokens` (`1–393,216`), `response_format` (`text` / `json_object`), `stop`, `temperature`, `top_p`, `tools` (`function`, `deepseek_web_search`, `deepseek_read_url`), `tool_choice`, `safety_check`, `title`, `logprobs`, `top_logprobs`, `user_id`.
- **Pre-flight checks:** `latest_reminder` must immediately precede a `user` message; `file` parts require exactly one of `file_id` or `file_data`; `top_logprobs` requires `logprobs: true`; thinking mode rejects named function `tool_choice` and `required` when no web tool is declared.

#### `deepseek_create_response`

Wraps `POST /responses` (OpenAI Responses format).

- **Required:** `model`, plus at least one of `input` (string or item array) or `instructions`.
- **Key options:** `reasoning` (`{ effort }`), `max_output_tokens`, `temperature`, `top_p`, `text` (`format`: `text`, `json_object`, or `json_schema` with `name` + `schema`), `tools` (`function`, `custom` `apply_patch`, `web_search`, client `tool_search`, `deepseek_web_search`, `deepseek_read_url`), `tool_choice`, `top_logprobs`, `user`, `safety_check`, `title`.
- **Pre-flight checks:** Forbids `input_image` in `assistant` messages; enforces `image_url` vs `file_id` mutual exclusivity on `input_image`; rejects mixing `web_search`/`tool_search` with `deepseek_web_search`/`deepseek_read_url`; validates `json_schema` completeness.

#### `deepseek_create_message`

Wraps DeepSeek's [Messages API](https://api-docs.deepseek.com/api/create-message/). Automatically attaches the required Files API beta header when any `image` or `document` block (including nested inside `tool_result.content`) uses `source.type: "file"`.

- **Required:** `model` (e.g. `"deepseek-flash"`, `"deepseek-v4-pro"`), `messages` (roles: `user`, `assistant`, `system`, `latest_reminder`).
- **Key options:** `system`, `max_tokens`, `thinking` (`enabled` / `disabled` / `adaptive`), `output_config` (`{ effort }`), `stop_sequences`, `temperature`, `top_p`, `tools` (client tools omit `type`; server tools include `deepseek_web_search`, `deepseek_read_url`, `web_search_*`; supports `defer_loading`), `tool_choice`, `metadata` (`{ user_id }`), `safety_check`, `title`.
- **Pre-flight checks:** `tool_result` blocks must precede text/image blocks in `user` messages; `system` cannot sit between assistant `tool_use` and its `tool_result`; `latest_reminder` must precede `user`; deferred loading rules and thinking-mode `tool_choice` restrictions are enforced.

#### `deepseek_create_completion`

Wraps `POST /beta/completions` for Fill-In-the-Middle (FIM) completion.

- **Required:** `model`, `prompt`.
- **Key options:** `suffix`, `echo`, `logprobs` (`0–20`), `max_tokens` (`>= 0`), `stop`, `temperature`, `top_p`.
- **Pre-flight checks:** Rejects `echo: true` combined with `suffix` or `logprobs`; validates `stop` sequence limits.

</details>

<details>
<summary><strong>Models &amp; Balance Tools</strong></summary>

#### `deepseek_list_models`

Takes no parameters. Returns `{ object: "list", data: [...] }` with each model's `id`, `owned_by`, and optional metadata (`name`, `context_window`, `max_output_tokens`, `input_modalities`, `output_modalities`, `effort`, and `api_capabilities`).

#### `deepseek_get_user_balance`

Takes no parameters. Returns `{ is_available, balance_infos }` with `currency` (`CNY` / `USD`), `total_balance`, `granted_balance`, and `topped_up_balance`.

</details>

<details>
<summary><strong>Files API Tools</strong> (`create`, `list`, `retrieve`, `delete`)</summary>

#### `deepseek_create_file`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `purpose` | `"user_data" \| "text_recognition" \| "rich_layout_recognition"` | Yes | `user_data` for images (JPEG/PNG/GIF/WebP, max 64 MiB), plain text, spreadsheets (XLSX/XLS), and ebooks (EPUB/MOBI, max 32 MiB); `text_recognition` / `rich_layout_recognition` for PDF, Word, PowerPoint, and images (max 100 MiB). |
| `file_path` | `string` | One of (`stdio` only) | Local file path to upload (disabled in HTTP mode). |
| `file_base64` | `string` | One of | Pure standard Base64 file contents (no `data:` prefix). |
| `file_url` | `string` | One of | Public HTTP/HTTPS URL fetched server-side with SSRF protection (no credentials, max 8,192 chars; controlled by `MCP_HTTP_ALLOW_REMOTE_FILE_URLS` in HTTP mode). |
| `artifact_id` | `string` | One of (HTTP only) | Ephemeral in-memory artifact ID staged via `POST <mcp-path>/artifacts` (or returned by `deepseek_tts`). |
| `filename` | `string` | With `file_base64` | Bare filename (no `/`, `\`, `:`, or control chars; max 512 UTF-8 bytes). Optional override for `file_path`, `file_url`, or `artifact_id`. |
| `expires_after_seconds` | `integer` | No | Optional lifetime in seconds (`3,600–2,592,000`, 1 hour to 30 days). Sends `expires_after[anchor]=created_at`. Omit to keep permanently. |

Provide **exactly one** of `file_path`, `file_base64`, or `file_url` (`stdio` mode), or `file_base64`, `file_url`, or `artifact_id` (HTTP mode). Sends `purpose` before `file` as required for document uploads. For document parsing purposes, the response returns only after server-side parsing succeeds, and disconnecting does **not** cancel parsing. Returns `{ id, object, bytes, created_at, filename, purpose, expires_at? }`.

#### `deepseek_list_files`

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| `after` | `string` | — | Pagination cursor (`file_id`). Returns files listed after this ID. |
| `limit` | `integer` | `1000` | Maximum number of files to return (`1–1,000`). |
| `order` | `"asc" \| "desc"` | `"asc"` | Sort order by creation time. |
| `purpose` | `"user_data" \| "text_recognition" \| "rich_layout_recognition"` | — | Filter results to a specific purpose. |

Returns `{ object: "list", data: [...], first_id, last_id, has_more }`. Files uploaded for OCR/document parsing appear only after parsing succeeds.

#### `deepseek_retrieve_file`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `file_id` | `string` | Yes | The file identifier to retrieve (e.g., `file-api-...`). |

Returns `{ id, object, bytes, created_at, filename, purpose, expires_at? }`.

#### `deepseek_delete_file`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `file_id` | `string` | Yes | The file identifier to delete (e.g., `file-api-...`). |

Returns `{ id, object: "file", deleted: true }`. Marked with `destructiveHint: true`.

</details>

<details>
<summary><strong>Web Tools</strong> (Search &amp; Fetch)</summary>

#### `deepseek_search`

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| `type` | `"text" \| "text_to_image" \| "image_to_image"` | `"text"` | Search mode. |
| `query` | `string` | — | 1–10,000 Unicode chars (non-whitespace). Required for `text` and `text_to_image`; optional auxiliary text for `image_to_image`. |
| `image_url` | `string` | — | HTTP/HTTPS query image URL (no credentials, max 8,192 chars). `image_to_image` only. |
| `image_base64` | `string` | — | Pure standard Base64 image (no `data:` prefix, max 32 MiB decoded). `image_to_image` only. |
| `image_path` | `string` | — | Local path to JPEG, PNG, GIF, or WebP image (max 32 MiB). `image_to_image` and `stdio` mode only. |
| `artifact_id` | `string` | — | Ephemeral in-memory artifact ID staged via `POST <mcp-path>/artifacts` (max 32 MiB). `image_to_image` and HTTP mode only. |
| `image_region` | `{ x_min?, y_min?, x_max?, y_max? }` | Whole image | Relative crop coordinates in `[0, 1]` with `x_max > x_min` and `y_max > y_min`. `image_to_image` only. |
| `count` | `integer` | `10` | Number of results (`1–50`). |
| `ori_question` | `string \| null` | — | Original user question (1–10,000 chars) to improve search intent understanding. |
| `localization` | `string` | — | Optional IP address for localized results. |
| `need_content` | `boolean` | `false` | Return page body content (`string` for text search; interleaved text/image segment array for image search). |
| `max_summary_chars` | `integer` | — | Optional character cap (`0–10,000`) applied to each result `summary` (`0` omits summary text). Omit to return upstream summaries unmodified. |

- For `image_to_image`, provide **exactly one** of `image_url`, `image_base64`, or `image_path` (`stdio` mode) / `artifact_id` (HTTP mode).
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

#### `deepseek_fetch`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `url` | `string` | Yes | HTTP/HTTPS URL with host, no username/password, max 8,192 characters. |

Returns `{ title, content }` where `content` is the extracted Markdown body.

</details>

<details>
<summary><strong>Multimodal Tools</strong> (OCR, TTS, ASR)</summary>

#### `deepseek_ocr`

| Parameter | Type | Required / Default | Description |
|-----------|------|--------------------|-------------|
| `purpose` | `"text_recognition" \| "rich_layout_recognition"` | Yes | `text_recognition` extracts text directly from Word/PPT without images and OCRs everything else; `rich_layout_recognition` OCRs every file page by page. |
| `file_path` | `string` | One of (`stdio` only) | Local file path (PDF, DOC/DOCX, PPT/PPTX, PNG, JPEG, WebP, GIF, BMP, TIFF; max 100 MiB). Disabled in HTTP mode. |
| `file_base64` | `string` | One of | Pure standard Base64 file contents (no `data:` prefix; max 100 MiB decoded). |
| `file_url` | `string` | One of | Public HTTP/HTTPS URL fetched server-side with SSRF protection (no credentials, max 8,192 chars, max 100 MiB). |
| `artifact_id` | `string` | One of (HTTP only) | Ephemeral in-memory artifact ID staged via `POST <mcp-path>/artifacts` (max 100 MiB). |
| `filename` | `string` | With `file_base64` | Bare filename (no `/`, `\`, `:`, or control chars). Optional override for `file_path`, `file_url`, or `artifact_id`. |
| `strip_layout_tokens` | `boolean` | `false` | When `true`, strips `<｜ref｜>` and `<｜box｜>` layout tokens from `pages[].text` while preserving Markdown/code indentation. Defaults to `false` (raw output preserved). |

- Provide **exactly one** of `file_path`, `file_base64`, or `file_url` (`stdio` mode), or `file_base64`, `file_url`, or `artifact_id` (HTTP mode).
- Sends only `purpose` and `file` multipart fields (DeepSeek rejects extra fields with HTTP 400).
- Strips leading keep-alive newlines transparently and detects post-start HTTP 200 `{ "error": ... }` failures, returning `isError: true` with retryability hints.
- By default (`strip_layout_tokens: false`), preserves raw `pages[].text` output (including `<｜ref｜>` and `<｜box｜>` tokens with normalized `0–1000` coordinates) and `finish_reason` (`"stop"` or `"length"`).
- Disconnecting does **not** cancel an in-flight OCR job on DeepSeek's server.

#### `deepseek_tts`

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| `text` | `string` | *(required)* | Non-whitespace text (auto language detection; max 10,000 billed chars where Han = 2 and others = 1; JSON body max 64 KiB). |
| `voice_id` | `"stella" \| "tide"` | `"stella"` | `"stella"` (female) or `"tide"` (male). |
| `format` | `"wav" \| "pcm"` | `"wav"` | `"wav"` (`audio/wav`) or `"pcm"` (raw 24 kHz 16-bit signed mono PCM, `audio/pcm`). |
| `filter_markdown` | `boolean` | `true` | Strip Markdown formatting before synthesis. |
| `output_path` | `string` | Auto-generated (`stdio` only) | Target path on disk (`stdio` mode only; disabled in HTTP mode). Defaults to a unique file in `DEEPSEEK_TTS_OUTPUT_DIR`. |
| `overwrite` | `boolean` | `false` (`stdio` only) | Whether to overwrite an existing file at `output_path` in `stdio` mode. Defaults to `false` to prevent accidental overwrites. |
| `return_audio` | `stdio`: `"auto" \| "always" \| "never" \| "text_base64"`<br/>HTTP: `"auto" \| "always" \| "text_base64" \| "artifact_only"` | `"auto"` | Controls audio delivery. `"auto"` includes an inline MCP `audio` block (`<= DEEPSEEK_TTS_MAX_INLINE_BYTES` in `stdio`, always in HTTP + artifact); `"text_base64"` embeds `audio_base64` in the JSON text block for clients that drop binary `audio` blocks; `"never"` (`stdio` only) returns file metadata only; `"artifact_only"` (HTTP only) returns metadata + `artifact_id` / download links without inline audio. |

In `stdio` mode, synthesized audio (capped by `DEEPSEEK_TTS_MAX_BYTES`, default 64 MiB) is streamed to a temporary sibling file and atomically renamed once complete; truncated or 0-byte streams fail cleanly and remove the temp file. In Streamable HTTP mode, nothing is written to disk: audio is buffered in memory (capped by `MCP_HTTP_MAX_TTS_BYTES`) and stored as a caller-scoped ephemeral artifact.

```json
{
  "text": "Hello from DeepSeek!",
  "voice_id": "stella",
  "format": "wav",
  "return_audio": "auto"
}
```

#### `deepseek_asr`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `file_path` | `string` | One of (`stdio` only) | Local path to 16-bit PCM WAV (8/16/22.05/24/32/44.1/48 kHz) or Ogg Opus (max 8 MiB, 120s). Disabled in HTTP mode. |
| `file_base64` | `string` | One of | Pure standard Base64 audio contents (no `data:` prefix; max 8 MiB decoded). |
| `file_url` | `string` | One of | Public HTTP/HTTPS URL fetched server-side with SSRF protection (no credentials, max 8,192 chars, max 8 MiB). |
| `artifact_id` | `string` | One of (HTTP only) | Ephemeral in-memory artifact ID returned by `deepseek_tts` (zero-Base64 TTS → ASR round-trip) or staged via `POST <mcp-path>/artifacts`. |
| `filename` | `string` | With `file_base64` | Bare filename (no `/`, `\`, `:`, or control chars). Optional override for `file_path`, `file_url`, or `artifact_id`. |

Provide **exactly one** of `file_path`, `file_base64`, or `file_url` (`stdio` mode), or `file_base64`, `file_url`, or `artifact_id` (HTTP mode). Language is detected automatically. For stereo audio, only the left channel is recognized. Returns `{ request_id, text, duration_ms }`.

</details>

### Built-in Skills

`deepseek-tools-mcp` bundles 4 curated agent skills exposed via the official MCP Skills extension (SEP-2640, `io.modelcontextprotocol/skills`) and standard MCP Resources (`resources/list` / `resources/read`) in both `stdio` and Streamable HTTP modes:

| Skill | Resource URI | Covered Tools & Guidance |
|-------|--------------|--------------------------|
| `deepseek-web-research` | `skill://deepseek-web-research/SKILL.md` | `deepseek_search`, `deepseek_fetch` — search modes, query operators, `ori_question`, `need_content` vs. search-then-fetch, `image_region`, 7-day image link expiry, and QPS/URL rules |
| `deepseek-document-ocr` | `skill://deepseek-document-ocr/SKILL.md` | `deepseek_ocr`, `deepseek_create_file`, `deepseek_list_files`, `deepseek_retrieve_file`, `deepseek_delete_file` — OCR vs. Files API decision matrix, `purpose` & size limits, `<｜ref｜>`/`<｜box｜>` tokens, expiry, cleanup, and non-cancellable parsing caveats |
| `deepseek-audio-workflow` | `skill://deepseek-audio-workflow/SKILL.md` | `deepseek_tts`, `deepseek_asr` — billed-character budgeting (Han = 2, others = 1) & chunking, voice/format/inline-audio options, and ASR format/duration/left-channel stereo limits |
| `deepseek-inference-routing` | `skill://deepseek-inference-routing/SKILL.md` | `deepseek_list_models`, `deepseek_get_user_balance`, `deepseek_create_chat_completion`, `deepseek_create_response`, `deepseek_create_message`, `deepseek_create_completion` — API selection, beta/header routing, thinking-mode `tool_choice` & message ordering rules, FIM exclusions, and HTTP retry discipline |

## Configuration

All runtime settings are configured through environment variables.

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `DEEPSEEK_API_KEY` | Yes (`stdio` only, at call time) | — | Bearer API key sent in the `Authorization` header in `stdio` mode. **Ignored in Streamable HTTP mode**, where clients must supply their own DeepSeek API key per request (`Authorization: Bearer <key>` or `X-DeepSeek-API-Key`). |
| `DEEPSEEK_BASE_URL` | No | `https://api.deepseek.com` | Base API URL (`http://` or `https://`; trailing slashes are stripped). |
| `DEEPSEEK_TIMEOUT_MS` | No | `60000` | Timeout in ms for `models`, `balance`, `list/retrieve/delete files`, `search`, and `fetch`. |
| `DEEPSEEK_INFERENCE_TIMEOUT_MS` | No | `300000` | Timeout in ms for `create_chat_completion`, `create_response`, `create_message`, and `create_completion`. |
| `DEEPSEEK_FILES_TIMEOUT_MS` | No | `210000` | Timeout in ms for `deepseek_create_file` upload and synchronous document parsing. |
| `DEEPSEEK_OCR_TIMEOUT_MS` | No | `210000` | Timeout in ms for `ocr` (above DeepSeek's 180s limit). |
| `DEEPSEEK_TTS_TIMEOUT_MS` | No | `180000` | Timeout in ms for `tts` HTTP streaming. |
| `DEEPSEEK_ASR_TIMEOUT_MS` | No | `180000` | Timeout in ms for `asr` upload and recognition. |
| `DEEPSEEK_TTS_OUTPUT_DIR` | No | `<os.tmpdir()>/deepseek-tools-mcp-tts` (UID-scoped on POSIX) | Directory used when `output_path` is omitted in `deepseek_tts` (`0700` dir / `0600` file permissions on POSIX). |
| `DEEPSEEK_TTS_MAX_BYTES` | No | `67108864` (64 MiB) | Maximum audio bytes written to disk by `deepseek_tts` in `stdio` mode. |
| `DEEPSEEK_TTS_MAX_INLINE_BYTES` | No | `1048576` (1 MiB) | Max byte threshold for inline Base64 audio when `return_audio` is `"auto"` in `stdio` mode (HTTP mode uses `MCP_HTTP_MAX_TTS_BYTES`). |
| `DEEPSEEK_ALLOWED_LOCAL_DIRS` | No | — | Optional path-delimiter (`;` on Windows, `:` on POSIX) list of allowed directories restricting `file_path`, `image_path`, and `output_path` in `stdio` mode (canonicalized with `realpath` to block symlink/junction escapes). |
| `MCP_TRANSPORT` | No | `stdio` | Transport mode: `stdio` or `http` (alias `streamable-http`). Overridden by `--transport`, `--http`, or `--stdio`. |
| `MCP_HTTP_HOST` | No | `127.0.0.1` | Bind host for Streamable HTTP mode. Overridden by `--host`. |
| `MCP_HTTP_PORT` | No | `3000` | Bind port for Streamable HTTP mode (`0` for an ephemeral port). Overridden by `--port`. |
| `MCP_HTTP_PATH` | No | `/mcp` | Endpoint pathname for Streamable HTTP mode. Overridden by `--path`. |
| `MCP_HTTP_PUBLIC_URL` | No | — | Optional public base URL of the MCP endpoint (e.g. `https://mcp.example.com/deepseek-tools`). Strongly recommended behind reverse proxies (Nginx/ALB/Cloudflare) so artifact `download_url` links use the public HTTPS origin. Overridden by `--public-url`. |
| `MCP_HTTP_ALLOWED_HOSTS` | No | localhost allowlist on loopback | Comma-separated allowed `Host` header hostnames (omit schemes and ports; bracket IPv6 literals such as `[::1]`) for DNS rebinding protection. |
| `MCP_HTTP_ALLOWED_ORIGINS` | No | localhost allowlist on loopback | Comma-separated allowed `Origin` header hostnames (omit schemes and ports; bracket IPv6 literals such as `[::1]`). CORS preflight (`OPTIONS`) and `Access-Control-*` headers are automatically enabled for allowlisted origins. |
| `MCP_HTTP_AUTH_TOKEN` | No | — | Optional static Bearer token protecting **both** `<mcp-path>` and `<mcp-path>/artifacts/*` (and `/metrics` on non-loopback hosts when `MCP_HTTP_METRICS_AUTH_TOKEN` is unset). When set, clients must also send `X-DeepSeek-API-Key` (the gateway token is never forwarded to DeepSeek). |
| `MCP_HTTP_ALLOW_INSECURE_NON_LOOPBACK` | No | `false` | Explicit opt-in (`true`/`1`) required to start Streamable HTTP on a non-loopback host (e.g. `0.0.0.0`) without `MCP_HTTP_AUTH_TOKEN` (`MCP_HTTP_ALLOWED_HOSTS` alone does not authenticate callers). |
| `MCP_HTTP_MAX_BODY_BYTES` | No | `4194304` (4 MiB) | Maximum JSON-RPC POST body size in bytes accepted by the Streamable HTTP MCP endpoint. |
| `MCP_HTTP_HEADERS_TIMEOUT_MS` | No | `66000` (66s) | HTTP headers timeout in milliseconds for Streamable HTTP requests. |
| `MCP_HTTP_BODY_TIMEOUT_MS` | No | `30000` (30s) | Request body inactivity timeout in milliseconds for Streamable HTTP requests (resets on incoming chunks; paired with a generous overall deadline) to mitigate slow-loris uploads without aborting steady large uploads. |
| `MCP_HTTP_MAX_TTS_BYTES` | No | `16777216` (16 MiB) | Maximum upstream TTS audio bytes buffered in memory in Streamable HTTP mode (no disk writes). |
| `MCP_HTTP_MAX_CONCURRENT_REQUESTS` | No | `100` | Maximum concurrent MCP/artifact requests allowed in Streamable HTTP mode (`0` to disable; does not affect `/health` or `/metrics`). |
| `MCP_HTTP_ARTIFACTS_ENABLED` | No | `true` | Enable in-memory artifact upload/download routes (`POST/GET/DELETE <mcp-path>/artifacts`) and `artifact_id` tool support. Overridden by `--artifacts` / `--no-artifacts`. |
| `MCP_HTTP_ARTIFACT_TTL_SECONDS` | No | `600` (10 min) | Lifetime in seconds for ephemeral in-memory artifacts before automatic eviction. |
| `MCP_HTTP_ARTIFACT_MAX_TOTAL_BYTES` | No | `134217728` (128 MiB) | Maximum total RAM across all in-memory artifacts (evicts requesting owner's oldest entries first when full). |
| `MCP_HTTP_ARTIFACT_MAX_OWNER_BYTES` | No | `min(maxTotalBytes, max(maxItemBytes, floor(maxTotalBytes / 2)))` | Optional per-owner (per-API-key) memory quota in bytes for `ArtifactStore` to prevent cross-tenant eviction DoS. |
| `MCP_HTTP_ARTIFACT_MAX_ITEM_BYTES` | No | `104857600` (100 MiB) | Maximum size in bytes for a single uploaded or TTS artifact. |
| `MCP_HTTP_ALLOW_REMOTE_FILE_URLS` | No | `true` | Allow SSRF-protected `file_url` downloads in Streamable HTTP mode (`true`/`false`/`1`/`0`). |
| `MCP_HTTP_LOG_LEVEL` | No | `info` | HTTP mode console log level (`debug`, `info`, `warn`, `error`, or `silent`). Overridden by `--log-level`. |
| `MCP_HTTP_LOG_FORMAT` | No | `text` | HTTP mode console log format (`text` or `json` NDJSON on `stderr`). Overridden by `--log-format`. |
| `MCP_HTTP_METRICS_ENABLED` | No | `true` | Enable the Prometheus metrics endpoint (`true`/`false`/`1`/`0`). Overridden by `--metrics` or `--no-metrics`. |
| `MCP_HTTP_METRICS_PATH` | No | `/metrics` | Pathname for the Prometheus metrics endpoint (must not collide with `MCP_HTTP_PATH`, `<MCP_HTTP_PATH>/artifacts` when artifacts are enabled, or `/health`). Overridden by `--metrics-path`. |
| `MCP_HTTP_METRICS_AUTH_TOKEN` | No | — | Optional static Bearer token dedicated to protecting the Prometheus metrics endpoint (falls back to `MCP_HTTP_AUTH_TOKEN` on non-loopback hosts when unset). |

> **Corporate proxies (`HTTP_PROXY` / `HTTPS_PROXY`):** Node.js 22+ `fetch` ignores proxy environment variables by default. To route outbound DeepSeek API calls through a corporate proxy on Node `>= 22.21` / `24`, set `NODE_USE_ENV_PROXY=1` alongside `HTTPS_PROXY` / `HTTP_PROXY`. Server-side `file_url` downloads remain intentionally isolated from proxy environment variables so DNS-pinned SSRF checks cannot be bypassed via a proxy.

Example overriding optional defaults in `mcpServers`:

```json
{
  "mcpServers": {
    "deepseek-tools": {
      "command": "npx",
      "args": ["-y", "@tianeo/deepseek-tools-mcp"],
      "env": {
        "DEEPSEEK_API_KEY": "your-deepseek-api-key",
        "DEEPSEEK_TTS_OUTPUT_DIR": "/path/to/audio-output",
        "DEEPSEEK_OCR_TIMEOUT_MS": "240000"
      }
    }
  }
}
```

## Troubleshooting

<details>
<summary><strong>The server connects and lists tools, but every call fails with a missing API key error.</strong></summary>

`DEEPSEEK_API_KEY` is validated lazily so MCP clients can inspect `tools/list` before credentials are configured. Set `DEEPSEEK_API_KEY` in the client's `env` (or `environment` / `[mcp_servers.deepseek-tools.env]`) block and restart the server.

</details>

<details>
<summary><strong>Why does an OCR or Files API document upload fail even when HTTP returns 200, or keep running after timeout?</strong></summary>

DeepSeek's OCR endpoint can emit keep-alive newlines and then report post-start failures inside an HTTP 200 `{ "error": ... }` body; this server parses and surfaces them as `isError: true` with retryability hints. For both OCR and document parsing uploads, disconnecting or timing out on the client side does **not** cancel the server-side job.

</details>

<details>
<summary><strong>Where are generated TTS audio files saved, and why is there no inline <code>audio</code> block?</strong></summary>

When `output_path` is omitted, audio is written atomically to a unique file under `DEEPSEEK_TTS_OUTPUT_DIR` (on POSIX, default `<os.tmpdir()>/deepseek-tools-mcp-tts-<uid>` with `0700` directory / `0600` file permissions; on Windows, `<os.tmpdir()>/deepseek-tools-mcp-tts`). With the default `return_audio: "auto"`, inline Base64 audio is included only when the file size is at most `DEEPSEEK_TTS_MAX_INLINE_BYTES` (default `1 MiB`). Pass `return_audio: "always"` or raise the threshold to force inline audio.

</details>

<details>
<summary><strong>My Base64 upload or image search fails pre-flight validation.</strong></summary>

Pass pure standard Base64 **without** a `data:<mime>;base64,` URI prefix. When uploading via `file_base64` (Files API, OCR, or ASR), you must also supply a bare `filename` with no path separators (max 512 UTF-8 bytes for Files API).

</details>

<details>
<summary><strong>Why are <code>stream: true</code> and TTS WebSocket streaming not available?</strong></summary>

MCP tool calls are single request/response invocations, so inference tools always run with `stream: false`. For TTS, only the HTTP streaming endpoint (`POST /v1/tools/tts`) is wrapped; WebSocket streaming (`wss://api.deepseek.com/v1/tools/tts`) is out of scope.

</details>

## Security

- **Actionable errors without blind retries**: Parses OpenAI-compatible `{ error: { message, type, code } }` responses, flags HTTP `408`, `429`, `500`, `503`, and `504` (plus transient OCR errors) as retryable, and gives clear hints for `400` (`Content Exists Risk`), `401`, `402`, `403`, `404`, and `413` without auto-retrying (avoiding duplicate billing or extra concurrency usage).
- **Secret redaction**: `DEEPSEEK_API_KEY`, client-forwarded API keys, `MCP_HTTP_AUTH_TOKEN`, and `MCP_HTTP_METRICS_AUTH_TOKEN` are never logged to `stdout` or `stderr`, and any echoed key inside upstream error messages is replaced with `[REDACTED]`.
- **Streamable HTTP hardening**: Never uses preset server-side `DEEPSEEK_API_KEY` (forwards only the per-request client DeepSeek API key), disables all local filesystem path parameters (`file_path`, `image_path`, `output_path`), keeps ephemeral artifacts strictly in memory with per-caller keyed HMAC isolation and bounded RAM/per-owner/TTL limits, protects `file_url` downloads against SSRF, DNS rebinding, and proxy bypass (blocking private/loopback/link-local/metadata IPv4 and IPv6 ranges, restricting ports, enforcing wall-clock timeouts, and pinning verified IPs across redirects), binds to `127.0.0.1` by default, requires `MCP_HTTP_AUTH_TOKEN` (or explicit `MCP_HTTP_ALLOW_INSECURE_NON_LOOPBACK=true`) on non-loopback hosts, automatically enforces `Host` and `Origin` checks (plus CORS preflight for allowlisted origins), supports constant-time auth via `MCP_HTTP_AUTH_TOKEN` across `<mcp-path>`, `<mcp-path>/artifacts/*`, and non-loopback `/metrics`, enforces request body size (`413`), body read timeout (`MCP_HTTP_BODY_TIMEOUT_MS`), and concurrency limits (`503`), and sets `X-Content-Type-Options: nosniff` and `Cache-Control: no-store`.
- **Local `stdio` filesystem guardrails**: Optionally restricts local `file_path`/`image_path`/`output_path` access via `DEEPSEEK_ALLOWED_LOCAL_DIRS` (with `realpath` symlink/junction containment checks), protects existing files from accidental TTS overwrites (`overwrite: false` by default), caps `stdio` TTS writes with `DEEPSEEK_TTS_MAX_BYTES`, and isolates default POSIX temp output directories per user (`0700`/`0600`).
- **Clean `stdio` transport**: Diagnostics are written exclusively to `stderr`; `stdout` is reserved strictly for MCP protocol frames.
- **Input hygiene**: Rejects `data:` URI prefixes on Base64 inputs, URLs with embedded credentials, path separators in upload `filename` and `file_id` values, and oversized files before reading them into memory.

## API References

- **Inference:** [Chat Completions](https://api-docs.deepseek.com/api/create-chat-completion/) · [Responses](https://api-docs.deepseek.com/api/create-response/) · [Messages](https://api-docs.deepseek.com/api/create-message/) · [FIM Completion (Beta)](https://api-docs.deepseek.com/api/create-completion/)
- **Models & Account:** [List Models](https://api-docs.deepseek.com/api/list-models/) · [Get User Balance](https://api-docs.deepseek.com/api/get-user-balance/)
- **Files API:** [Upload File](https://api-docs.deepseek.com/api/create-file/) · [List Files](https://api-docs.deepseek.com/api/list-files/) · [Retrieve File](https://api-docs.deepseek.com/api/retrieve-file/) · [Delete File](https://api-docs.deepseek.com/api/delete-file/)
- **Web & Multimodal:** [Web Search](https://api-docs.deepseek.com/api/search/) · [Web Fetch](https://api-docs.deepseek.com/api/fetch/) · [OCR](https://api-docs.deepseek.com/api/ocr/) · [Text to Speech](https://api-docs.deepseek.com/api/tts/) · [Speech to Text](https://api-docs.deepseek.com/api/asr/)

## License

Licensed under the **MIT + No Capture License (`MITNC-1.1`)** (`SPDX-License-Identifier: LicenseRef-MITNC-1.1`), a **source-available** license (not OSI Open Source). See [LICENSE](https://github.com/ttianeo/deepseek_tools_mcp/blob/main/LICENSE) for the full text and [the-shop/mitnc](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE) for upstream details.
