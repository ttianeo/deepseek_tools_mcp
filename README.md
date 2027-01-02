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
  <a href="#tools">Tools</a> ·
  <a href="#built-in-skills">Skills</a> ·
  <a href="#usage">Usage</a> ·
  <a href="#documentation">Docs</a> ·
  <a href="#security">Security</a>
</p>

</div>

---

## Overview

`deepseek-tools-mcp` exposes 15 DeepSeek API endpoints as strongly typed MCP tools over both `stdio` and stateless **Streamable HTTP**. Built on Node.js 22+'s native `fetch` and `node:http`, [`@modelcontextprotocol/server`](https://github.com/modelcontextprotocol/typescript-sdk) v2, and Zod v4, it provides JSON Schema discovery, structured outputs (`outputSchema` + `structuredContent`), protocol-aware routing, and defensive pre-flight checks for files, URLs, and streaming responses.

```mermaid
flowchart LR
    Client["MCP Client (Cursor / VS Code / CLI)"] -->|"stdio / Streamable HTTP"| Server["deepseek-tools-mcp (Zod v4 / Pre-flight / Redaction)"]
    Server -->|"HTTPS (native fetch)"| API["DeepSeek API (15 Endpoints)"]
    Server <-->|"local I/O or artifact backend"| Store["Local Disk / Artifact Store (memory / redis / postgres / hybrid)"]
```

## Features

- **15 DeepSeek APIs**: Chat Completions, Responses, Messages, FIM Completions (Beta), models, balance, Files API (`create`/`list`/`retrieve`/`delete`), web & image search, page fetch, OCR, TTS, and ASR.
- **4 Bundled SEP-2640 Skills**: Curated guidance exposed via `io.modelcontextprotocol/skills` and standard MCP Resources (`skill://<name>/SKILL.md`) over both `stdio` and Streamable HTTP.
- **Protocol-aware routing**: Routes `prefix: true` / `strict: true` chats to `/beta/chat/completions`, attaches `anthropic-beta: files-api-2025-04-14` for Messages `file` sources, sends `purpose` before `file`, strips OCR keep-alive newlines, and parses HTTP 200 `{ "error": ... }` failures.
- **Pluggable binary artifacts**: Accepts local paths (`stdio`), SSRF-safe `file_url`, pure Base64, or HTTP `artifact_id`s backed by `memory`, `redis`, `postgres`, or `hybrid` storage (`MCP_HTTP_ARTIFACT_STORE`).
- **Safe streaming TTS**: In `stdio`, streams atomically via a sibling temp file (`overwrite: false` by default). In HTTP, buffers the response stream in process RAM without writing local files before storing via the configured artifact backend (`memory`/`redis`/`postgres`/`hybrid`), and supports `text_base64` / `artifact_only`.
- **Pre-flight validation & secret redaction**: Validates URLs, bare filenames, `data:` prefixes, file sizes, and TTS billed chars before network calls; lazy `DEEPSEEK_API_KEY` check with `[REDACTED]` error scrubbing across API keys, auth tokens, HMAC secrets, and backend URLs.
- **Dual transports & zero-dep HTTP**: Runs locally over `stdio` or as a stateless Streamable HTTP service with `Host`/`Origin`/CORS checks, `/health`, `/ready`, `/metrics`, and structured `stderr` logs.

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

For global install, local source builds, and first test calls, see [Getting Started](docs/getting-started.md).

## Client Setup

| Client | Config File | Transports | Guide |
| --- | --- | --- | --- |
| Claude Desktop | `claude_desktop_config.json` | `stdio` (macOS/Linux/Windows) | [Claude Desktop](docs/client-setup.md#claude-desktop) |
| Cursor | `.cursor/mcp.json` / `~/.cursor/mcp.json` | `stdio`, HTTP | [Cursor](docs/client-setup.md#cursor) |
| VS Code / GitHub Copilot | `.vscode/mcp.json` | `stdio`, HTTP | [VS Code / GitHub Copilot](docs/client-setup.md#vs-code--github-copilot) |
| Windsurf & Antigravity | `mcp_config.json` | `stdio`, HTTP (`serverUrl`) | [Windsurf & Antigravity](docs/client-setup.md#windsurf--antigravity) |
| Codex CLI | `~/.codex/config.toml` | `stdio` (TOML) | [Codex CLI](docs/client-setup.md#codex-cli) |
| OpenCode | `opencode.json` | `local`, `remote` | [OpenCode](docs/client-setup.md#opencode) |

> [!TIP]
> On Windows, wrap `npx` with `"command": "cmd", "args": ["/c", "npx", "-y", "@tianeo/deepseek-tools-mcp"]` to avoid `ENOENT`. In HTTP mode, prefer `http://127.0.0.1:3000/mcp` over `localhost` to skip IPv6 `::1` fallback delays.

## Running as a Service

> [!WARNING]
> **Under Active Development:** Streamable HTTP service mode is still under active development and may contain security vulnerabilities, bugs, or breaking changes. Prefer local `stdio` mode for everyday personal use.

```bash
npx -y @tianeo/deepseek-tools-mcp --transport http --host 127.0.0.1 --port 3000 --path /mcp
```

Or run the multi-arch container image (`linux/amd64`, `linux/arm64`) with a read-only root filesystem:

```bash
docker run --read-only -p 127.0.0.1:3000:3000 \
  -e MCP_HTTP_AUTH_TOKEN="replace-with-strong-token" \
  -e MCP_HTTP_ALLOWED_HOSTS="127.0.0.1,localhost" \
  ghcr.io/ttianeo/deepseek_tools_mcp:latest
```

HTTP mode ignores preset `DEEPSEEK_API_KEY` values and forwards each caller's own key per request; when `MCP_HTTP_AUTH_TOKEN` is set, clients must send both `Authorization: Bearer <MCP_HTTP_AUTH_TOKEN>` and `X-DeepSeek-API-Key`. Probes and metrics are exposed at `GET /health` (liveness), `GET /ready` (readiness), and `GET /metrics` (Prometheus). See [HTTP Service Mode](docs/http-service.md), [Binary & Artifacts](docs/binary-and-artifacts.md), [Observability](docs/observability.md), and [Horizontal Scaling](docs/scaling.md).

## Tools

Full parameter tables, pre-flight checks, and JSON examples live in [Tools Reference](docs/tools-reference.md).

| Tool | Upstream Endpoint | Mode | Summary |
| --- | --- | --- | --- |
| `deepseek_create_chat_completion` | `POST /chat/completions` (or `/beta/chat/completions`) | Read-only | Chat completions (`stream: false`), auto Beta routing |
| `deepseek_create_response` | `POST /responses` | Read-only | Stateless OpenAI Responses API (`stream: false`) |
| `deepseek_create_message` | `POST /anthropic/v1/messages` | Read-only | Messages API (`stream: false`), auto Files beta header |
| `deepseek_create_completion` | `POST /beta/completions` | Read-only | Fill-In-the-Middle completion (`stream: false`) |
| `deepseek_list_models` | `GET /models` | Read-only | List available models and capabilities |
| `deepseek_get_user_balance` | `GET /user/balance` | Read-only | Query `CNY`/`USD` account balance |
| `deepseek_create_file` | `POST /files` | Writes remote | Upload file (`user_data`, OCR, layout; up to 100 MiB) |
| `deepseek_list_files` | `GET /files` | Read-only | Paginated listing of uploaded files |
| `deepseek_retrieve_file` | `GET /files/:file_id` | Read-only | Retrieve metadata for one file |
| `deepseek_delete_file` | `DELETE /files/:file_id` | Destructive | Delete remote file (`destructiveHint: true`) |
| `deepseek_search` | `POST /v1/tools/search` | Read-only | Web, `text_to_image`, and `image_to_image` search |
| `deepseek_fetch` | `POST /v1/tools/fetch` | Read-only | Fetch page content as Markdown |
| `deepseek_ocr` | `POST /v1/tools/ocr` | Read-only | OCR PDF/Office/images (100 MiB, 1,000 pages) |
| `deepseek_tts` | `POST /v1/tools/tts` | Writes file (`stdio`) / Read-only (HTTP) | HTTP streaming TTS (`stella`/`tide`, `wav`/`pcm`) |
| `deepseek_asr` | `POST /v1/tools/asr` | Read-only | Speech-to-text for WAV/Ogg Opus (8 MiB, 120s) |

> [!NOTE]
> All inference tools run with `stream: false` (MCP tool calls are single request/response). `deepseek_tts` wraps only the HTTP streaming endpoint; WebSocket TTS (`wss://api.deepseek.com/v1/tools/tts`) is out of scope.

## Built-in Skills

Four curated skills are exposed via SEP-2640 (`io.modelcontextprotocol/skills`) and MCP Resources (`resources/list` / `resources/read`):

- `deepseek-web-research` (`skill://deepseek-web-research/SKILL.md`) — Search modes, operators, fetch strategy, and image expiry.
- `deepseek-document-ocr` (`skill://deepseek-document-ocr/SKILL.md`) — OCR vs. Files API, size limits, layout tokens, and cleanup.
- `deepseek-audio-workflow` (`skill://deepseek-audio-workflow/SKILL.md`) — TTS billed-char budgeting, delivery modes, and ASR limits.
- `deepseek-inference-routing` (`skill://deepseek-inference-routing/SKILL.md`) — API selection, beta headers, thinking rules, and retries.

See [Built-in Skills](docs/skills.md) for client integration details.

## Usage

- **Search and read docs**: *"Use `deepseek_search` to find recent DeepSeek API updates on `site:api-docs.deepseek.com`, then fetch the most relevant page with `deepseek_fetch`."*
- **OCR a scanned PDF**: *"Run `deepseek_ocr` with `rich_layout_recognition` on `./docs/paper.pdf` and summarize the extracted tables."*
- **Upload and query files**: *"Upload `./report.pdf` via `deepseek_create_file` with `expires_after_seconds: 3600`, extract key metrics with `deepseek_create_message`, and delete it with `deepseek_delete_file`."*
- **Synthesize or transcribe audio**: *"Convert this summary to WAV with `deepseek_tts` (`stella`), or transcribe `./meeting.wav` with `deepseek_asr`."*
- **Models and balance**: *"List models with `deepseek_list_models` and check my balance with `deepseek_get_user_balance`."*

## Documentation

Browse the full Diátaxis-organized [Documentation Hub](docs/README.md) ([简体中文文档首页](docs/zh/README.md)):

| Category | Document | Description |
| --- | --- | --- |
| Getting Started | [Getting Started](docs/getting-started.md) | Prerequisites, installation options, and first calls |
| Guide | [Client Setup](docs/client-setup.md) | Recipes for 6 MCP clients across OSes and transports |
| Guide | [HTTP Service Mode](docs/http-service.md) | Stateless HTTP mode, auth, dual headers, CORS, reverse proxy, Docker |
| Guide | [Binary & Artifacts](docs/binary-and-artifacts.md) | `file_url`, Base64, artifact API contract, TTS → ASR loop |
| Guide | [Built-in Skills](docs/skills.md) | Using bundled SEP-2640 skills and MCP Resources |
| Reference | [Tools Reference](docs/tools-reference.md) | Complete 15-tool parameters, limits, and examples |
| Reference | [Configuration](docs/configuration.md) | CLI flags, all 51 environment variables, corporate proxy notes |
| Operations | [Horizontal Scaling](docs/scaling.md) | Multi-replica `memory`/`redis`/`postgres`/`hybrid`, HMAC rotation, SQL |
| Operations | [Observability](docs/observability.md) | Structured logs, `/health` vs. `/ready`, 19 Prometheus metrics |
| Operations | [Security](docs/security.md) | Threat model, redaction, SSRF pinning, `stdio` guardrails |
| Operations | [Troubleshooting](docs/troubleshooting.md) | Symptom-based FAQ for `stdio`, OCR, TTS, Base64, HTTP |
| Architecture | [Architecture](docs/architecture.md) | Request lifecycle, module map, routing, and backend design |
| Contributing | [CONTRIBUTING.md](CONTRIBUTING.md) | Dev workflow, tests, skill/tool checklists, bilingual docs rules |

## Security

- **Secret redaction**: API keys, `MCP_HTTP_AUTH_TOKEN`, `MCP_HTTP_METRICS_AUTH_TOKEN`, `MCP_HTTP_ARTIFACT_HMAC_SECRET`, `MCP_HTTP_ARTIFACT_HMAC_SECRET_PREVIOUS`, `MCP_HTTP_REDIS_URL`, and `MCP_HTTP_PG_URL` are never logged to `stdout`/`stderr`, and echoed secrets in error messages are scrubbed to `[REDACTED]`.
- **SSRF-pinned `file_url`**: Blocks private/loopback/link-local/metadata IPv4 and IPv6 ranges, pins resolved IPs across redirects (max 5), restricts ports to `80`/`443`, and bypasses proxy env vars.
- **HTTP hardening**: Ignores preset `DEEPSEEK_API_KEY`, disables local path args, binds to `127.0.0.1` by default, requires auth (or explicit insecure opt-in) on non-loopback hosts, enforces `Host`/`Origin`/CORS checks, body/concurrency limits, `nosniff`, and `no-store`.
- **`stdio` & transport hygiene**: Optional `DEEPSEEK_ALLOWED_LOCAL_DIRS` (`realpath` containment), `overwrite: false` TTS default, UID-scoped POSIX temp dir (`0700`/`0600`), and diagnostics on `stderr` only.
- **Safe error handling**: Parses structured upstream errors with retryability hints without auto-retrying (avoids duplicate billing and concurrency exhaustion).

See [Security](docs/security.md) for the complete security model.

## API References

- **Inference:** [Chat Completions](https://api-docs.deepseek.com/api/create-chat-completion/) · [Responses](https://api-docs.deepseek.com/api/create-response/) · [Messages](https://api-docs.deepseek.com/api/create-message/) · [FIM Completion (Beta)](https://api-docs.deepseek.com/api/create-completion/)
- **Models & Account:** [List Models](https://api-docs.deepseek.com/api/list-models/) · [Get User Balance](https://api-docs.deepseek.com/api/get-user-balance/)
- **Files API:** [Upload File](https://api-docs.deepseek.com/api/create-file/) · [List Files](https://api-docs.deepseek.com/api/list-files/) · [Retrieve File](https://api-docs.deepseek.com/api/retrieve-file/) · [Delete File](https://api-docs.deepseek.com/api/delete-file/)
- **Web & Multimodal:** [Web Search](https://api-docs.deepseek.com/api/search/) · [Web Fetch](https://api-docs.deepseek.com/api/fetch/) · [OCR](https://api-docs.deepseek.com/api/ocr/) · [Text to Speech](https://api-docs.deepseek.com/api/tts/) · [Speech to Text](https://api-docs.deepseek.com/api/asr/)

## License

Licensed under the **MIT + No Capture License (`MITNC-1.1`)** (`SPDX-License-Identifier: LicenseRef-MITNC-1.1`), a **source-available** license (not OSI Open Source). See [LICENSE](https://github.com/ttianeo/deepseek_tools_mcp/blob/main/LICENSE) for the full text and [the-shop/mitnc](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE) for upstream details.
