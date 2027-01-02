# Configuration

[Docs](README.md) · [简体中文](zh/configuration.md) · [← Repo README](../README.md)

Complete reference for all 15 CLI flags and 51 environment variables supported by `deepseek-tools-mcp`.

> [!NOTE]
> **Precedence & parsing rules:**
> - CLI flags take precedence over environment variables; unset values fall back to documented defaults.
> - Value-taking CLI flags accept both `--flag value` and `--flag=value`.
> - Integer environment variables require non-negative base-10 digits only (`^\d+$`); floats, negative numbers, and trailing garbage fail startup.
> - Boolean environment variables accept `"true"`, `"false"`, `"1"`, or `"0"` (case-insensitive).

## CLI Flags

All 15 CLI flags accepted by `parseCliArgs` (`src/config.ts`):

| Flag | Value / Syntax | Overrides Env Var | Description |
| --- | --- | --- | --- |
| `-h`, `--help` | — | — | Print usage summary and exit. |
| `--transport` | `stdio \| http \| streamable-http` | `MCP_TRANSPORT` | Select transport mode (`streamable-http` is an alias for `http`). |
| `--stdio` | — | `MCP_TRANSPORT` | Shorthand for `--transport stdio`. |
| `--http` | — | `MCP_TRANSPORT` | Shorthand for `--transport http`. |
| `--host` | `<hostname>` | `MCP_HTTP_HOST` | Bind host for Streamable HTTP mode (must be non-empty). |
| `--port` | `0–65535` | `MCP_HTTP_PORT` | Bind port for Streamable HTTP mode (`0` selects an ephemeral port). |
| `--path` | `<pathname>` | `MCP_HTTP_PATH` | Endpoint pathname for Streamable HTTP mode (no whitespace, query, or fragment; leading `/` added if omitted; trailing slashes stripped). |
| `--public-url` | `<http/https URL>` | `MCP_HTTP_PUBLIC_URL` | Public base URL of the MCP endpoint (no credentials, query, or fragment; trailing slashes stripped). |
| `--artifacts` | — | `MCP_HTTP_ARTIFACTS_ENABLED` | Enable HTTP artifact routes and `artifact_id` tool support. |
| `--no-artifacts` | — | `MCP_HTTP_ARTIFACTS_ENABLED` | Disable HTTP artifact routes and `artifact_id` tool support. |
| `--log-level` | `debug \| info \| warn \| error \| silent` | `MCP_HTTP_LOG_LEVEL` | Console log level for Streamable HTTP mode. |
| `--log-format` | `text \| json` | `MCP_HTTP_LOG_FORMAT` | Console log format for Streamable HTTP mode (`stderr`). |
| `--metrics` | — | `MCP_HTTP_METRICS_ENABLED` | Enable the Prometheus metrics endpoint. |
| `--no-metrics` | — | `MCP_HTTP_METRICS_ENABLED` | Disable the Prometheus metrics endpoint. |
| `--metrics-path` | `<pathname>` | `MCP_HTTP_METRICS_PATH` | Pathname for the Prometheus metrics endpoint. |

## Environment Variables

### Core & Timeouts (12)

| Variable | Required | Default | Constraints / Description |
| --- | --- | --- | --- |
| `DEEPSEEK_API_KEY` | Yes (`stdio`, at call time) | — | Bearer API key for `stdio` mode (lazy check so `tools/list` works). **Ignored in HTTP mode**; clients supply keys per request. |
| `DEEPSEEK_BASE_URL` | No | `https://api.deepseek.com` | Base API URL (`http://` or `https://`; no credentials, query, or fragment; trailing slashes stripped). |
| `DEEPSEEK_TIMEOUT_MS` | No | `60000` | Timeout in ms (`1–2147483647`) for `models`, `balance`, files CRUD, `search`, `fetch`, and `file_url` downloads. |
| `DEEPSEEK_INFERENCE_TIMEOUT_MS` | No | `300000` | Timeout in ms (`1–2147483647`) for `create_chat_completion`, `create_response`, `create_message`, and `create_completion`. |
| `DEEPSEEK_FILES_TIMEOUT_MS` | No | `210000` | Timeout in ms (`1–2147483647`) for `deepseek_create_file` upload and synchronous document parsing. |
| `DEEPSEEK_OCR_TIMEOUT_MS` | No | `210000` | Timeout in ms (`1–2147483647`) for `ocr` (above DeepSeek's 180s limit). |
| `DEEPSEEK_TTS_TIMEOUT_MS` | No | `180000` | Timeout in ms (`1–2147483647`) for `tts` HTTP streaming. |
| `DEEPSEEK_ASR_TIMEOUT_MS` | No | `180000` | Timeout in ms (`1–2147483647`) for `asr` upload and recognition. |
| `DEEPSEEK_TTS_OUTPUT_DIR` | No | POSIX: `<tmp>/deepseek-tools-mcp-tts-<uid>`; Windows: `<tmp>/deepseek-tools-mcp-tts` | Default `stdio` output dir for `deepseek_tts` (`0700` dir / `0600` file on POSIX). |
| `DEEPSEEK_TTS_MAX_BYTES` | No | `67108864` (64 MiB) | Max audio bytes (`>= 1`) written to disk by `deepseek_tts` in `stdio` mode. |
| `DEEPSEEK_TTS_MAX_INLINE_BYTES` | No | `1048576` (1 MiB) | Max inline Base64 bytes (`>= 0`) for `return_audio: "auto"` in `stdio` mode (HTTP uses `MCP_HTTP_MAX_TTS_BYTES`). |
| `DEEPSEEK_ALLOWED_LOCAL_DIRS` | No | — | Path-delimiter (`;` Win, `:` POSIX) allowlist restricting `file_path`, `image_path`, `output_path` in `stdio` (`realpath`-checked). |

### Transport Selection (1)

| Variable | Required | Default | Constraints / Description |
| --- | --- | --- | --- |
| `MCP_TRANSPORT` | No | `stdio` | Transport mode: `stdio` or `http` (alias `streamable-http`). Overridden by `--transport`, `--http`, or `--stdio`. |

### HTTP Core, Security & Limits (14)

| Variable | Required | Default | Constraints / Description |
| --- | --- | --- | --- |
| `MCP_HTTP_HOST` | No | `127.0.0.1` | Bind host for Streamable HTTP mode. Overridden by `--host`. |
| `MCP_HTTP_PORT` | No | `3000` | Bind port for Streamable HTTP mode (`0–65535`; `0` for an ephemeral port). Overridden by `--port`. |
| `MCP_HTTP_PATH` | No | `/mcp` | Endpoint pathname for Streamable HTTP mode (no whitespace, `?`, or `#`). Overridden by `--path`. |
| `MCP_HTTP_PUBLIC_URL` | No | — | Public MCP base URL (`http://` or `https://`; no creds/query/hash) for artifact `download_url` links. Overridden by `--public-url`. |
| `MCP_HTTP_ALLOWED_HOSTS` | No | Loopback: localhost + bound host; Non-loopback: disabled (`undefined`) | Comma-separated allowed `Host` hostnames (no scheme/port; bracket IPv6 like `[::1]`) for DNS rebinding protection. |
| `MCP_HTTP_ALLOWED_ORIGINS` | No | Loopback: localhost + bound host; Non-loopback: derived (see note below) | Comma-separated allowed `Origin` hostnames (no scheme/port; bracket IPv6). Enables CORS preflight for allowlisted origins. |
| `MCP_HTTP_AUTH_TOKEN` | Non-loopback* | — | Optional gateway Bearer token protecting `<mcp-path>`, `<mcp-path>/artifacts/*`, and non-loopback `/metrics` (see note below). |
| `MCP_HTTP_ALLOW_INSECURE_NON_LOOPBACK` | No | `false` | Opt-in (`true`/`1`) to start on a non-loopback host without `MCP_HTTP_AUTH_TOKEN` (`ALLOWED_HOSTS` alone does not authenticate callers). |
| `MCP_HTTP_MAX_BODY_BYTES` | No | `4194304` (4 MiB) | Max JSON-RPC POST body size in bytes (`>= 1`) for the MCP endpoint. |
| `MCP_HTTP_HEADERS_TIMEOUT_MS` | No | `66000` (66s) | HTTP headers timeout in ms (`1–2147483647`). Also bounds `keepAliveTimeout` (`min(65000, max(1000, headersTimeoutMs - 1000))`). |
| `MCP_HTTP_BODY_TIMEOUT_MS` | No | `30000` (30s) | Request body inactivity timeout in ms (`1–2147483647`; resets on incoming chunks) to mitigate slow-loris uploads. |
| `MCP_HTTP_MAX_TTS_BYTES` | No | `16777216` (16 MiB) | Max TTS audio bytes (`>= 1`) buffered in process RAM (no local disk write) before storing via the artifact backend. |
| `MCP_HTTP_MAX_CONCURRENT_REQUESTS` | No | `100` | Max concurrent requests (`>= 0`; `0` disables). Tracked separately for RPC vs SSE listeners (see note below). |
| `MCP_HTTP_ALLOW_REMOTE_FILE_URLS` | No | `true` | Allow SSRF-protected `file_url` downloads in HTTP mode (`true`/`false`/`1`/`0`). When `false`, rejected by `z.strictObject`. |

Notes on HTTP security and concurrency behavior:
- **`MCP_HTTP_ALLOWED_ORIGINS` derivation:** When unset on non-loopback bindings, allowed origin hostnames are automatically derived from `MCP_HTTP_PUBLIC_URL` and `MCP_HTTP_ALLOWED_HOSTS`.
- **Dual-header auth with `MCP_HTTP_AUTH_TOKEN`:** Required on non-loopback hosts unless `MCP_HTTP_ALLOW_INSECURE_NON_LOOPBACK=true`. It protects `<mcp-path>`, `<mcp-path>/artifacts/*`, and non-loopback `/metrics` (when `MCP_HTTP_METRICS_AUTH_TOKEN` is unset). Clients must send both `Authorization: Bearer <MCP_HTTP_AUTH_TOKEN>` (never forwarded to DeepSeek) and `X-DeepSeek-API-Key: <DEEPSEEK_API_KEY>`.
- **Separate concurrency pools (`MCP_HTTP_MAX_CONCURRENT_REQUESTS`):** Short-lived RPC/artifact requests (`activeMcpRequests`) and long-lived SSE streams (`activeSseListeners`, tracking both `GET <mcp-path>` SSE streams and `POST` `mcp-method: subscriptions/listen` SSE responses) are tracked separately so SSE streams cannot starve tool calls. `/health`, `/ready`, and `/metrics` are exempt.

### HTTP Artifacts & Scaling Backends (19)

| Variable | Required | Default | Constraints / Description |
| --- | --- | --- | --- |
| `MCP_HTTP_ARTIFACTS_ENABLED` | No | `true` | Enable artifact upload/download routes (`POST/GET/HEAD/DELETE <mcp-path>/artifacts`) and `artifact_id` / `return_audio: "artifact_only"` tool support. Overridden by `--artifacts` / `--no-artifacts`. |
| `MCP_HTTP_ARTIFACT_STORE` | No | `memory` | Storage backend: `memory`, `redis`, `postgres`, or `hybrid` (PostgreSQL authoritative store + Redis hot cache). Case-insensitive. |
| `MCP_HTTP_ARTIFACT_HMAC_SECRET` | Non-`memory`* | — | Required when `MCP_HTTP_ARTIFACTS_ENABLED=true` and `MCP_HTTP_ARTIFACT_STORE` is not `memory`. Must be at least `32` UTF-8 bytes; must match across all replicas. |
| `MCP_HTTP_ARTIFACT_HMAC_SECRET_PREVIOUS` | No | — | Optional previous HMAC secret (`>= 32` UTF-8 bytes when set) accepted during zero-downtime secret rotation. |
| `MCP_HTTP_ARTIFACT_TTL_SECONDS` | No | `600` (10 min) | Lifetime in seconds (`1–2147483`, bounded by Node.js 32-bit timer max) for ephemeral artifacts before automatic eviction. |
| `MCP_HTTP_ARTIFACT_MAX_TOTAL_BYTES` | No | `134217728` (128 MiB) | Maximum total bytes (`>= 1`) across all artifacts (evicts the requesting owner's oldest entries first when full). |
| `MCP_HTTP_ARTIFACT_MAX_OWNER_BYTES` | No | `min(maxTotalBytes, max(maxItemBytes, floor(maxTotalBytes / 2)))` | Optional per-owner (per-API-key) quota in bytes (`>= 1`) to prevent cross-tenant eviction DoS. |
| `MCP_HTTP_ARTIFACT_MAX_ITEM_BYTES` | No | `104857600` (100 MiB) | Maximum size in bytes (`>= 1`) for a single uploaded or TTS artifact. |
| `MCP_HTTP_ARTIFACT_CHUNK_BYTES` | No | `4194304` (4 MiB) | Chunk size in bytes (`1024–67108864`, i.e. 1 KiB–64 MiB) used when splitting artifacts across Redis keys or PostgreSQL rows. |
| `MCP_HTTP_ARTIFACT_CACHE_MAX_ITEM_BYTES` | No | `4194304` (4 MiB) | Maximum artifact size in bytes (`>= 0`) eligible for the Redis hot cache in `hybrid` mode. Set to `0` to disable caching. |
| `MCP_HTTP_ARTIFACT_SWEEP_INTERVAL_MS` | No | `30000` (30s) | Background expired-artifact sweep interval in ms (`0–2147483647`; `0` disables periodic sweeping). |
| `MCP_HTTP_REDIS_URL` | `redis` / `hybrid`* | — | Required when `MCP_HTTP_ARTIFACTS_ENABLED=true` and `MCP_HTTP_ARTIFACT_STORE` is `redis` or `hybrid`. Allowed schemes: `redis:` or `rediss:`. |
| `MCP_HTTP_REDIS_KEY_PREFIX` | No | `deepseek-mcp:art:` | Key prefix for Redis storage. Automatically wrapped in `{...}` hash tags (e.g. `{deepseek-mcp:art:}`) for Redis Cluster compatibility if it does not already contain both `{` and `}`. |
| `MCP_HTTP_PG_URL` | `postgres` / `hybrid`* | — | Required when `MCP_HTTP_ARTIFACTS_ENABLED=true` and `MCP_HTTP_ARTIFACT_STORE` is `postgres` or `hybrid`. Allowed schemes: `postgres:` or `postgresql:`. |
| `MCP_HTTP_PG_SCHEMA` | No | `public` | PostgreSQL schema name. Must match `/^[a-z_][a-z0-9_]*$/` (max `63` chars). |
| `MCP_HTTP_PG_TABLE_PREFIX` | No | `deepseek_mcp_` | PostgreSQL table prefix. Must match `/^[a-z_][a-z0-9_]*$/i` (max `32` chars; lowercased automatically). |
| `MCP_HTTP_PG_UNLOGGED` | No | `true` | Create PostgreSQL artifact tables as `UNLOGGED` for higher write throughput. Set to `false` for crash-recovery durability (`LOGGED` tables). |
| `MCP_HTTP_PG_AUTO_MIGRATE` | No | `true` | Automatically run schema migrations on startup. When `false`, execute the manual SQL in [Horizontal Scaling](scaling.md) beforehand. |
| `MCP_HTTP_PG_POOL_MAX` | No | `10` | Maximum PostgreSQL connection pool size (`1–200`). |

*\*Conditional requirement applies only when HTTP mode and `MCP_HTTP_ARTIFACTS_ENABLED=true` are active (for `MCP_HTTP_AUTH_TOKEN`, only on non-loopback hosts without `MCP_HTTP_ALLOW_INSECURE_NON_LOOPBACK=true`).*

### Observability (5)

| Variable | Required | Default | Constraints / Description |
| --- | --- | --- | --- |
| `MCP_HTTP_LOG_LEVEL` | No | `info` | HTTP mode console log level: `debug`, `info`, `warn`, `error`, or `silent`. Overridden by `--log-level`. |
| `MCP_HTTP_LOG_FORMAT` | No | `text` | HTTP mode console log format: `text` or `json` (NDJSON on `stderr`). Overridden by `--log-format`. |
| `MCP_HTTP_METRICS_ENABLED` | No | `true` | Enable the Prometheus metrics endpoint (`true`/`false`/`1`/`0`). Overridden by `--metrics` or `--no-metrics`. |
| `MCP_HTTP_METRICS_PATH` | No | `/metrics` | Prometheus metrics pathname (must not collide with `MCP_HTTP_PATH`, `/health`, `/ready`, or artifacts base). Overridden by `--metrics-path`. |
| `MCP_HTTP_METRICS_AUTH_TOKEN` | No | — | Optional static Bearer token dedicated to protecting the Prometheus metrics endpoint. On non-loopback hosts, falls back to `MCP_HTTP_AUTH_TOKEN` when unset. |

## Corporate Proxies

> [!NOTE]
> **Corporate proxies (`HTTP_PROXY` / `HTTPS_PROXY`):** Node.js 22+ `fetch` ignores proxy environment variables by default. To route outbound DeepSeek API calls through a corporate proxy on Node `>= 22.21` / `24`, set `NODE_USE_ENV_PROXY=1` alongside `HTTPS_PROXY` / `HTTP_PROXY`. Server-side `file_url` downloads intentionally bypass proxy environment variables (`proxyEnv: {}`) so DNS-pinned SSRF checks cannot be circumvented via a proxy.

## Example `mcpServers` Override

Example overriding optional defaults in `mcpServers` (`stdio` mode):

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

---

← Previous: [Tools Reference](tools-reference.md) | Next: [Horizontal Scaling](scaling.md) →
