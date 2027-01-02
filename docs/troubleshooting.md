# Troubleshooting

[Docs](README.md) · [简体中文](zh/troubleshooting.md) · [← Repo README](../README.md)

Common failure symptoms and fixes across `stdio` and Streamable HTTP modes.

## The server connects and lists tools, but every call fails with a missing API key error.

`DEEPSEEK_API_KEY` is validated lazily so MCP clients can inspect `tools/list` before credentials are configured. Set `DEEPSEEK_API_KEY` in the client's `env` (or `environment` / `[mcp_servers.deepseek-tools.env]`) block and restart the server.

## Why does an OCR or Files API document upload fail even when HTTP returns 200, or keep running after timeout?

DeepSeek's OCR endpoint can emit keep-alive newlines and then report post-start failures inside an HTTP 200 `{ "error": ... }` body; this server parses and surfaces them as `isError: true` with retryability hints. For both OCR and document parsing uploads, disconnecting or timing out on the client side does **not** cancel the server-side job.

## Where are generated TTS audio files saved, and why is there no inline `audio` block?

When `output_path` is omitted, audio is written atomically to a unique file under `DEEPSEEK_TTS_OUTPUT_DIR` (on POSIX, default `<os.tmpdir()>/deepseek-tools-mcp-tts-<uid>` with `0700` directory / `0600` file permissions; on Windows, `<os.tmpdir()>/deepseek-tools-mcp-tts`). With the default `return_audio: "auto"`, inline Base64 audio is included only when the file size is at most `DEEPSEEK_TTS_MAX_INLINE_BYTES` (default `1 MiB`). Pass `return_audio: "always"` or raise the threshold to force inline audio.

## My Base64 upload or image search fails pre-flight validation.

Pass pure standard Base64 **without** a `data:<mime>;base64,` URI prefix. When uploading via `file_base64` (Files API, OCR, or ASR), you must also supply a bare `filename` with no path separators (max 512 UTF-8 bytes across Files API, OCR, and ASR).

## Why are `stream: true` and TTS WebSocket streaming not available?

MCP tool calls are single request/response invocations, so inference tools always run with `stream: false`. For TTS, only the HTTP streaming endpoint (`POST /v1/tools/tts`) is wrapped; WebSocket streaming (`wss://api.deepseek.com/v1/tools/tts`) is out of scope.

## HTTP requests return `401 Unauthorized` or `403 Forbidden`.

Check which check rejected the request (logged under `http.request.rejected` with `reason`):

- **`reason=auth` (`401`)**:
  - When `MCP_HTTP_AUTH_TOKEN` is **unset**, send your DeepSeek API key via `Authorization: Bearer <DEEPSEEK_API_KEY>` or `X-DeepSeek-API-Key: <DEEPSEEK_API_KEY>`.
  - When `MCP_HTTP_AUTH_TOKEN` is **set**, clients must send **two** headers on every request: `Authorization: Bearer <MCP_HTTP_AUTH_TOKEN>` **and** `X-DeepSeek-API-Key: <DEEPSEEK_API_KEY>`.
- **`reason=metrics_auth` (`401`)**: On non-loopback hosts, `/metrics` requires `MCP_HTTP_METRICS_AUTH_TOKEN` (or falls back to `MCP_HTTP_AUTH_TOKEN` if unset).
- **`reason=host` (`403`)**: The `Host` header hostname is not allowed. On loopback, prefer `http://127.0.0.1:3000/mcp` (or add the hostname to `MCP_HTTP_ALLOWED_HOSTS` without scheme or port; bracket IPv6 literals like `[::1]`).
- **`reason=origin` (`403`)**: Browser-based clients must have their origin hostname in `MCP_HTTP_ALLOWED_ORIGINS` (on non-loopback hosts, defaults derive from `MCP_HTTP_PUBLIC_URL` and `MCP_HTTP_ALLOWED_HOSTS`).

## Artifact download or delete returns `404` vs `503`.

- **`404 Not Found`**: The `artifact_id` does not exist, has expired (`MCP_HTTP_ARTIFACT_TTL_SECONDS`, default `600` s), was evicted by quota (`MAX_OWNER_BYTES` / `MAX_TOTAL_BYTES`), or belongs to a different API key (`owner_hash` mismatch — including after an HMAC secret change without `MCP_HTTP_ARTIFACT_HMAC_SECRET_PREVIOUS`).
- **`503 Service Unavailable`** (with `Retry-After: 1`): The configured artifact backend (`redis`, `postgres`, or `hybrid` primary PG) is unreachable or returned an error, or the server hit its concurrency limit or aggregate in-flight upload cap (`min(256 MiB, max(maxTotalBytes, maxItemBytes) + 64 KiB)`, default `128 MiB + 64 KiB`). Check `GET /ready` and `artifact.backend.error` logs.

## Startup fails when enabling multi-replica artifact scaling.

Common validation errors emitted at startup:

- **Missing or short HMAC secret**: Non-`memory` backends require `MCP_HTTP_ARTIFACT_HMAC_SECRET` with at least `32` UTF-8 bytes (and `MCP_HTTP_ARTIFACT_HMAC_SECRET_PREVIOUS`, if set, must also be `>= 32` bytes).
- **Missing optional dependency**: `ioredis` (`redis`/`hybrid`) or `pg` (`postgres`/`hybrid`) is not installed. Run `npm install ioredis` or `npm install pg`.
- **Invalid connection URL scheme**: `MCP_HTTP_REDIS_URL` must use `redis:` or `rediss:`. `MCP_HTTP_PG_URL` must use `postgres:` or `postgresql:`.
- **Invalid PostgreSQL identifier**: `MCP_HTTP_PG_SCHEMA` must match `/^[a-z_][a-z0-9_]*$/` (max `63` chars); `MCP_HTTP_PG_TABLE_PREFIX` must match `/^[a-z_][a-z0-9_]*$/i` (max `32` chars).
- **Manual migration missing**: When `MCP_HTTP_PG_AUTO_MIGRATE=false`, run the DDL from [Horizontal Scaling](scaling.md#manual-postgresql-migration-sql) before starting replicas.

## `/health` is `200`, but `/ready` flaps between `200` and `503`.

By design, `/health` is a liveness probe and never checks Redis or PostgreSQL, while `/ready` runs `artifactStore.ping()` (2-second timeout). Flapping indicates backend latency spikes, connection pool exhaustion (`MCP_HTTP_PG_POOL_MAX`), network blips, or Redis/PG restarts. Inspect `server.readiness.failed` warnings and `deepseek_mcp_artifact_op_duration_seconds` in [Observability](observability.md).

## Why do forced `tool_choice` calls fail with web tools, or return empty `content`?

DeepSeek rejects forced `tool_choice` (`"required"`, `"any"`, or named function/tool) whenever `deepseek_web_search` or `deepseek_read_url` is declared—in **both** thinking and non-thinking modes. Always use `tool_choice: "auto"` or `"none"` with DeepSeek web tools. When thinking mode or web tools are enabled, budget enough `max_tokens` / `max_output_tokens` (e.g., `>= 1,024`) because reasoning tokens share that cap and tight limits can stop with `finish_reason: "length"` and empty visible `content`.

## Why does `image_to_image` fail with `unable to fetch image from 'image.url'`, or `file_url` fail with `ECONNRESET` / `404`?

Third-party image hosts frequently block automated fetches via anti-hotlink or bot protection, and external file URLs can occasionally drop connections (`ECONNRESET`) or return `404`. Retry once for transient network errors; otherwise fall back to `image_base64` / `file_base64`, `artifact_id` (HTTP), or `image_path` / `file_path` (`stdio`).

## HTTP tool calls reject `file_path`, `image_path`, `output_path`, or `overwrite`.

In Streamable HTTP mode, `deepseek_create_file`, `deepseek_ocr`, `deepseek_asr`, `deepseek_search`, and `deepseek_tts` wrap their input schemas with `z.strictObject` and intentionally omit local filesystem parameters (as well as `file_url` when `MCP_HTTP_ALLOW_REMOTE_FILE_URLS=false`, and `artifact_id` / `return_audio: "artifact_only"` when `MCP_HTTP_ARTIFACTS_ENABLED=false`). Upload files via `POST <mcp-path>/artifacts` (and pass `artifact_id`), pass a public `file_url`, or use pure Base64 (`*_base64`). See [Binary Transfers and Artifacts](binary-and-artifacts.md).

---

← Previous: [Security](security.md) | Next: [Architecture](architecture.md) →
