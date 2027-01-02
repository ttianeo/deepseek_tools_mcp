# Architecture

[Docs](README.md) · [简体中文](zh/architecture.md) · [← Repo README](../README.md)

`deepseek-tools-mcp` is built on Node.js 22+ native APIs (`fetch`, `node:http`, `FormData`, `Blob`, `AbortSignal.timeout`), `@modelcontextprotocol/server` v2, and Zod v4, with zero third-party HTTP framework dependencies.

## Module Map (`src/`)

| Path | Responsibility |
| --- | --- |
| `src/index.ts` | CLI entry point, `-h`/`--help` usage, transport selection (`stdio` vs `http`), startup warnings, secret registration, and graceful signal handling (`SIGINT`/`SIGTERM`/`SIGBREAK`). |
| `src/config.ts` | CLI flag parser (`parseCliArgs`), environment variable loaders (`loadConfig`, `loadHttpConfig`), defaults, bounds, URL/identifier validation, and loopback detection. |
| `src/server.ts` | `McpServer` factory registering the 15 typed tools and 4 bundled SEP-2640 skills, plus tool-call instrumentation hooks. |
| `src/client.ts` | Native `fetch` HTTP client (`DeepSeekClient`), OpenAI-compatible error parsing, retryability classification, upstream path normalization (`/files/:file_id`), and call telemetry hooks. |
| `src/http.ts` | Stateless Streamable HTTP server (`node:http`), `Host`/`Origin`/CORS validation, gateway and per-request API key auth, concurrency/SSE tracking, `/health`, `/ready`, `/metrics`, and `/artifacts` endpoints. |
| `src/logger.ts` | `ConsoleLogger` writing `text` or NDJSON `json` to `stderr`, `request_id` scoping, sensitive key masking, and secret redaction (`redactSecrets`). |
| `src/metrics.ts` | Zero-dependency Prometheus v0.0.4 `MetricsRegistry` (`Counter`, `Gauge`, `Histogram`), bounded route normalization, and Node.js event-loop/memory/CPU collectors. |
| `src/skills.ts` | Loads the 4 bundled SEP-2640 skills from `skills/*/SKILL.md` into a shared `SkillCatalog` exposed at `skill://<name>/SKILL.md`. |
| `src/types.ts` | Shared TypeScript interfaces for DeepSeek API requests, responses, and error envelopes. |
| `src/artifacts.ts` | Default `memory` backend (`ArtifactStore`), HMAC-SHA256 `owner_hash` helpers (`createOwnerHasher`), and re-exported backend types (external backends live in `src/artifact-backends/`). |
| `src/artifact-backends/index.ts` | Factory (`createArtifactBackend`) instantiating `memory`, `redis`, `postgres`, or `hybrid` backends. |
| `src/artifact-backends/types.ts` | `ArtifactBackend` contract, `art_...` ID validation, quota calculation, buffer chunking, and `ArtifactBackendError`. |
| `src/artifact-backends/redis.ts` | Redis backend (`ioredis`) with binary chunking, native TTL, `{prefix}` Cluster hash-tagging, and atomic Lua quota/eviction scripts. |
| `src/artifact-backends/postgres.ts` | PostgreSQL backend (`pg`) with `BYTEA` chunking, transactional quota locks, advisory-lock expiry sweep, and `buildPostgresMigrationSql()`. |
| `src/artifact-backends/hybrid.ts` | Composes PostgreSQL as authoritative primary with Redis as a fault-tolerant hot cache (`<= cacheMaxItemBytes`). |
| `src/tools/*.ts` | 15 individual tool modules (inference, models/balance, Files API, web search/fetch, and OCR/TTS/ASR — see [Tools Reference](tools-reference.md)). |
| `src/utils/files.ts` | Local file I/O (`stdio`), `realpath` directory containment, Base64/magic-header validation, atomic streaming TTS writes, and binary source resolution. |
| `src/utils/remote-fetch.ts` | SSRF-hardened `file_url` downloader with IPv4/IPv6 blocklists, DNS pinning, `proxyEnv: {}` isolation, manual redirect checks, and 256 MiB in-flight cap. |
| `src/utils/results.ts` | MCP tool output helpers (`formatJsonResult`, `formatErrorResult` with error formatting and secret redaction). |
| `src/utils/validation.ts` | `ValidationError`, URL validation, bare `filename`/`file_id` hygiene, and shared pre-flight validators. |

## Transport Separation

- **`stdio` mode**: Single local process bound to `stdin`/`stdout` via `serveStdio`. Uses `DEEPSEEK_API_KEY` from the environment (validated lazily at tool-call time), allows local paths (optionally constrained by `DEEPSEEK_ALLOWED_LOCAL_DIRS`), writes TTS audio atomically to disk, and reserves `stdout` exclusively for MCP protocol frames.
- **Streamable HTTP mode**: Stateless `node:http` server serving multiple concurrent callers. Ignores any preset `DEEPSEEK_API_KEY`, forwards only per-request client keys, wraps binary/TTS tool schemas with `z.strictObject` to disable local path parameters, stores TTS/staged binaries via `ArtifactBackend`, and separates RPC (`activeMcpRequests`) from SSE listener (`activeSseListeners`, tracking both `GET <mcp-path>` SSE streams and `POST` `mcp-method: subscriptions/listen` SSE responses) concurrency accounting.

## HTTP Request and Middleware Pipeline

```mermaid
flowchart TD
    Req["Incoming HTTP Request (node:http, maxHeadersCount=100)"] --> ReqId["Assign request_id (X-Request-Id or 8 hex)"]
    ReqId --> HostCheck{"Host header allowed? (skip GET/HEAD /health, /ready)"}
    HostCheck -->|"No"| R403H["403 Forbidden (reason=host)"]
    HostCheck -->|"Yes"| OriginCheck{"Origin header allowed?"}
    OriginCheck -->|"No"| R403O["403 Forbidden (reason=origin)"]
    OriginCheck -->|"Yes"| Options{"Method == OPTIONS?"}
    Options -->|"Yes"| R204["204 CORS Preflight (or 404 on unknown route)"]
    Options -->|"No"| Route{"Route dispatch"}
    Route --> Health["/health -> 200 ok (ignores store)"]
    Route --> Ready["/ready -> ping() 200 or 503"]
    Route --> Metrics["/metrics -> metrics auth, text/plain v0.0.4"]
    Route --> Artifacts["/mcp/artifacts* -> auth + owner_hash + ArtifactBackend"]
    Route --> Mcp["/mcp -> auth + concurrency + McpServer"]
    Route --> Unmatched["404 Not Found"]
    Mcp --> Tools["15 Tools + 4 SEP-2640 Skills"]
    Tools --> Upstream["DeepSeekClient / SSRF-pinned fetch + redaction"]
    Health --> Headers["Add nosniff, no-store, Vary: Origin + logs & metrics"]
    Ready --> Headers
    Metrics --> Headers
    Artifacts --> Headers
    Upstream --> Headers
    Unmatched --> Headers
```

## Protocol-Aware Inference Routing

All 4 inference tools hardcode `stream: false` and select the exact upstream DeepSeek endpoint and headers based on request content:

| Tool | Upstream Route | Automatic Protocol Behavior |
| --- | --- | --- |
| `deepseek_create_chat_completion` | `POST /chat/completions` | Automatically routes to `POST /beta/chat/completions` when any `assistant` message sets `prefix: true` or any function tool sets `strict: true`. |
| `deepseek_create_response` | `POST /responses` | Stateless OpenAI Responses format (`input` or `instructions` required). |
| `deepseek_create_message` | `POST /anthropic/v1/messages` | Automatically attaches `anthropic-beta: files-api-2025-04-14` when any `image` or `document` block (including nested inside `tool_result.content`) uses `source.type: "file"`. |
| `deepseek_create_completion` | `POST /beta/completions` | Fill-in-the-Middle (FIM) beta endpoint; enforces `echo` exclusivity with `suffix` and `logprobs`. |

## Artifact Backend Architecture

`createArtifactBackend()` exposes a uniform `ArtifactBackend` interface across single-process and multi-replica deployments:

```mermaid
flowchart LR
    API["HTTP /artifacts & TTS / OCR / ASR / Search"] --> Iface["ArtifactBackend (put / get / delete / stats / ping / close)"]
    Iface --> Mem["memory (ArtifactStore, process RAM)"]
    Iface --> Red["redis (chunks, native TTL, Lua quotas)"]
    Iface --> Pg["postgres (BYTEA chunks, xact & advisory locks)"]
    Iface --> Hyb["hybrid (primary + fault-tolerant cache)"]
    Hyb -->|"authoritative read/write (all sizes)"| Pg
    Hyb -->|"hot cache (<= cacheMaxItemBytes)"| Red
```

- In `hybrid` mode, PostgreSQL owns authoritative storage, quota accounting, and deletes; Redis accelerates reads for items up to `MCP_HTTP_ARTIFACT_CACHE_MAX_ITEM_BYTES` (default `4 MiB`; `0` disables caching) and degrades cleanly to PostgreSQL on cache errors.

## SSRF-Safe Remote Fetch and Secret Redaction Pipelines

- **Remote fetch pipeline (`src/utils/remote-fetch.ts`)**: `validateHttpUrl()` (HTTP/HTTPS, no credentials, `<= 8,192` chars) → port check (`80`/`443`) → hostname & DNS resolution rejecting private/reserved IPv4/IPv6 → custom socket `lookup` pinning verified public IPs on a non-pooled `proxyEnv: {}` agent → up to `5` re-validated redirects → `256 MiB` global in-flight cap + streaming size/header checks → truncation detection.
- **Secret redaction pipeline (`src/logger.ts`, `src/utils/results.ts`, `src/index.ts`, `src/http.ts`)**: All configured server secrets (and per-request client keys in HTTP mode) are normalized longest-first and replaced with `[REDACTED]` before leaving the process in logs, startup errors, or MCP `isError` responses; structured logs additionally mask the 7 sensitive field keys. See [Security](security.md) for the exact scope of each layer.

---

← Previous: [Troubleshooting](troubleshooting.md) | Next: [Docs Index](README.md) →
