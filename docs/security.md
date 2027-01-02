# Security

[Docs](README.md) · [简体中文](zh/security.md) · [← Repo README](../README.md)

This document covers the security posture, redaction boundaries, HTTP hardening controls, SSRF defenses, and local `stdio` guardrails implemented in `deepseek-tools-mcp`.

> [!NOTE]
> `deepseek-tools-mcp` is distributed under the **MIT + No Capture License (`MITNC-1.1`)**, a **source-available license** (not OSI Open Source). See [LICENSE](../LICENSE) for the full text.

## Error Handling Without Blind Retries

- Parses OpenAI-compatible `{ error: { message, type, code } }` error envelopes from DeepSeek APIs.
- Flags HTTP `408`, `429`, `500`, `503`, and `504` (plus transient OCR post-start errors) as retryable, while returning actionable hints for `400` (`Content Exists Risk`), `401`, `402`, `403`, `404`, and `413`.
- Never performs automatic blind retries, preventing duplicate billing, unintended side effects, or exhaustion of upstream concurrency quotas.

## Secret Redaction

Secrets are replaced with `[REDACTED]` (longest-first replacement order to prevent partial-substring leaks) and are never intentionally written to `stdout` or `stderr`.

Across server startup (`src/index.ts`) and HTTP request handling (`src/http.ts`), **8 secret sources** are registered for redaction:

1. `DEEPSEEK_API_KEY` (preset `stdio` API key; ignored in HTTP mode)
2. Per-request client-forwarded DeepSeek API key (`Authorization: Bearer` or `X-DeepSeek-API-Key`)
3. `MCP_HTTP_AUTH_TOKEN`
4. `MCP_HTTP_METRICS_AUTH_TOKEN`
5. `MCP_HTTP_ARTIFACT_HMAC_SECRET`
6. `MCP_HTTP_ARTIFACT_HMAC_SECRET_PREVIOUS`
7. `MCP_HTTP_REDIS_URL` (may contain embedded Redis credentials)
8. `MCP_HTTP_PG_URL` (may contain embedded PostgreSQL credentials)

> [!NOTE]
> In `src/utils/results.ts`, `formatErrorResult()` automatically redacts the first **3** environment secrets (`DEEPSEEK_API_KEY`, `MCP_HTTP_AUTH_TOKEN`, `MCP_HTTP_METRICS_AUTH_TOKEN`) plus any extra `secrets` array passed by the caller (such as the per-request API key). Structured HTTP logs additionally mask the 7 sensitive field keys (`authorization`, `x-deepseek-api-key`, `cookie`, `set-cookie`, `api_key`, `apikey`, `auth_token`) listed in [Observability](observability.md#sensitive-key-masking-and-secret-redaction).

## Streamable HTTP Hardening

- **No preset server API key**: Streamable HTTP mode never uses `DEEPSEEK_API_KEY` from the server environment. Each caller must supply their own DeepSeek API key per request.
- **No local filesystem parameters**: `file_path`, `image_path`, `output_path`, and `overwrite` are disabled and rejected by `z.strictObject` schemas.
- **Caller-scoped artifact isolation**: Artifacts stored in `memory`, `redis`, `postgres`, or `hybrid` backends are keyed by an HMAC-SHA256 `owner_hash` derived from the caller's API key. Single-process `memory` mode uses a per-process random 32-byte key when no shared secret is configured; distributed backends require `MCP_HTTP_ARTIFACT_HMAC_SECRET` (`>= 32` UTF-8 bytes) across all replicas. Memory/storage quotas (`MAX_TOTAL_BYTES`, `MAX_OWNER_BYTES`, `MAX_ITEM_BYTES`) and TTLs (`TTL_SECONDS`) bound resource consumption and mitigate cross-tenant eviction DoS.
- **Loopback default and non-loopback auth gate**: Binds to `127.0.0.1` by default. Starting on a non-loopback host (such as `0.0.0.0`) requires `MCP_HTTP_AUTH_TOKEN` (verified in constant time across `<mcp-path>`, `<mcp-path>/artifacts/*`, and non-loopback `/metrics` when `MCP_HTTP_METRICS_AUTH_TOKEN` is unset).

> [!WARNING]
> Setting `MCP_HTTP_ALLOW_INSECURE_NON_LOOPBACK=true` bypasses the startup refusal on non-loopback hosts without `MCP_HTTP_AUTH_TOKEN`. `MCP_HTTP_ALLOWED_HOSTS` alone only mitigates browser DNS rebinding and does **not** authenticate callers. Never enable this flag on untrusted networks.

- **DNS rebinding protection and CORS**: Automatically enforces `Host` and `Origin` header allowlists on loopback bindings (and `MCP_HTTP_ALLOWED_ORIGINS` derived from `MCP_HTTP_PUBLIC_URL` + `MCP_HTTP_ALLOWED_HOSTS` on non-loopback bindings unless explicitly overridden). Only allowlisted origins receive CORS preflight (`OPTIONS` `204`) and `Access-Control-*` response headers.
- **Security response headers**: All responses set `X-Content-Type-Options: nosniff` and `Cache-Control: no-store` (if unset), plus `Vary: Origin` when CORS applies.
- **Request limits and timeouts**:
  - `MCP_HTTP_MAX_BODY_BYTES` (default `4 MiB`): rejects oversized JSON-RPC POST bodies with `413`.
  - `MCP_HTTP_HEADERS_TIMEOUT_MS` (default `66000` ms): caps header read time.
  - `MCP_HTTP_BODY_TIMEOUT_MS` (default `30000` ms): resets on incoming chunks (paired with a bounded wall-clock deadline) to mitigate slow-loris uploads without interrupting steady large transfers.
  - `keepAliveTimeout`: `min(65000, max(1000, headersTimeoutMs - 1000))`.
  - `requestTimeout`: `maxUpstreamTimeoutMs + 30000`.
  - `maxHeadersCount`: `100`.
  - `MCP_HTTP_MAX_CONCURRENT_REQUESTS` (default `100`, `0` to disable): returns `503` with `Retry-After: 1` when saturated.

## SSRF-Pinned `file_url` Fetcher

When `file_url` is used (`deepseek_create_file`, `deepseek_ocr`, `deepseek_asr`; controllable in HTTP mode via `MCP_HTTP_ALLOW_REMOTE_FILE_URLS`), `src/utils/remote-fetch.ts` enforces strict server-side protections:

- **Schemes and ports**: HTTP/HTTPS only, no embedded URL credentials, max `8,192` chars, and destination ports restricted to `[80, 443]`.
- **Blocked hostnames**: Rejects `localhost`, `*.localhost`, `*.local`, and `*.internal` (returning a generic error identical to DNS failure to avoid an internal DNS oracle).
- **Blocked IPv4 ranges**: `0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10` (CGNAT), `127.0.0.0/8` (loopback), `169.254.0.0/16` (link-local and cloud metadata), `172.16.0.0/12`, `192.0.0.0/24`, `192.0.2.0/24`, `192.88.99.0/24`, `192.168.0.0/16`, `198.18.0.0/15`, `198.51.100.0/24`, `203.0.113.0/24`, and `>= 224.0.0.0` (multicast, reserved, broadcast).
- **Blocked IPv6 ranges**: `::/96` (unspecified `::`, loopback `::1`, IPv4-compatible), `::ffff:0:0/96` (checked against the IPv4 blocklist), `::ffff:0:0:0/96` (IPv4-translated), `64:ff9b::/96` and `64:ff9b:1::/48` (NAT64), `100::/64`, `2001::/32` (Teredo), `2001:2::/48`, `2001:10::/28`, `2001:20::/28`, `2001:db8::/32`, `2002::/16` (6to4), `3fff::/20`, `fc00::/7` (ULA), `fe80::/10` (link-local), `fec0::/10`, and `ff00::/8` (multicast). Unparseable values fail closed.
- **DNS pinning and proxy bypass prevention**: Resolves DNS once per hop, verifies every returned address is public, pins verified IPs via a custom socket `lookup` callback with `autoSelectFamily: true`, and uses a dedicated non-pooled agent with `proxyEnv: {}` so `HTTP_PROXY`/`HTTPS_PROXY` (even with `NODE_USE_ENV_PROXY=1`) can never bypass SSRF checks.
- **Redirect and memory bounds**: Manually follows at most `MAX_REDIRECTS = 5` redirects (re-validating scheme, port, hostname, and DNS on every hop), enforces a wall-clock timeout and `AbortSignal` cancellation, enforces a `256 MiB` global in-flight byte budget across concurrent downloads, validates `Content-Length` and streamed bytes against tool caps, and rejects truncated or 0-byte responses.

## Local `stdio` Filesystem Guardrails

- **Directory allowlist**: Set `DEEPSEEK_ALLOWED_LOCAL_DIRS` (path-delimiter separated: `;` on Windows, `:` on POSIX) to restrict `file_path`, `image_path`, and `output_path`. Paths are canonicalized with `realpath` to block symlink and junction escapes.
- **Overwrite protection**: `deepseek_tts` defaults to `overwrite: false` and streams to a temporary sibling file before atomically renaming it into place; failed, truncated, or 0-byte streams clean up the temp file.
- **Write size cap**: `DEEPSEEK_TTS_MAX_BYTES` (default `64 MiB`) bounds disk writes from `deepseek_tts`.
- **Isolated temp directory**: When `output_path` is omitted, POSIX systems use `<os.tmpdir()>/deepseek-tools-mcp-tts-<uid>` with `0700` directory and `0600` file permissions.

## Clean `stdio` Transport

Diagnostics and startup warnings are written exclusively to `stderr`. `stdout` is strictly reserved for MCP protocol JSON-RPC frames.

## Input Hygiene

- Rejects `data:<mime>;base64,` URI prefixes on Base64 inputs before decoding.
- Rejects URLs containing embedded username/password credentials or exceeding `8,192` characters.
- Rejects path separators, `:`, control characters, `.`, and `..` in upload `filename` (max `512` UTF-8 bytes) and `file_id` values.
- Validates decoded file size caps and TTS billed-character limits (`<= 10,000` billed chars, `<= 64 KiB` JSON body) before issuing upstream requests.

---

← Previous: [Observability](observability.md) | Next: [Troubleshooting](troubleshooting.md) →
