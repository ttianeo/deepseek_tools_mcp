# HTTP Service Mode

[Docs](README.md) · [简体中文](zh/http-service.md) · [← Repo README](../README.md)

Run `deepseek-tools-mcp` as a standalone stateless **Streamable HTTP** MCP server using Node.js 22+'s native `node:http` layer with zero external HTTP dependencies.

> [!WARNING]
> **Under Active Development:** Server mode (Streamable HTTP service mode) is still under active development and may contain security vulnerabilities, functional bugs, or breaking changes. Use caution before exposing it to untrusted networks or production workloads, and prefer local `stdio` mode for everyday personal use.

## Starting the Server

### CLI Startup

By default, Streamable HTTP binds to `http://127.0.0.1:3000/mcp`, exposes liveness/readiness probes at `/health` and `/ready`, and serves Prometheus metrics at `/metrics`:

```bash
npx -y @tianeo/deepseek-tools-mcp --transport http --host 127.0.0.1 --port 3000 --path /mcp
```

For structured NDJSON logs on `stderr` (recommended in containers and log shippers):

```bash
npx -y @tianeo/deepseek-tools-mcp --transport http --log-level info --log-format json
```

### Docker (`ghcr.io`)

The prebuilt multi-arch container image (`linux/amd64`, `linux/arm64`) defaults to Streamable HTTP mode on `0.0.0.0:3000`. Use `--read-only` to run with an immutable root filesystem:

```bash
docker run --read-only -p 127.0.0.1:3000:3000 \
  -e MCP_HTTP_AUTH_TOKEN="replace-with-strong-token" \
  -e MCP_HTTP_ALLOWED_HOSTS="127.0.0.1,localhost" \
  ghcr.io/ttianeo/deepseek_tools_mcp:latest
```

Key container environment variables:
- `MCP_HTTP_AUTH_TOKEN`: Required on non-loopback bindings (such as `0.0.0.0`) unless `MCP_HTTP_ALLOW_INSECURE_NON_LOOPBACK=true` is explicitly set.
- `MCP_HTTP_ALLOWED_HOSTS`: Comma-separated allowed `Host` header hostnames (omit schemes and ports; bracket IPv6 literals such as `[::1]`).
- `MCP_HTTP_PUBLIC_URL`: Public HTTPS base URL of the MCP endpoint (e.g. `https://mcp.example.com/mcp`) when running behind a reverse proxy.
- `MCP_HTTP_ALLOWED_ORIGINS`: Comma-separated browser `Origin` hostnames allowed for CORS (see [Origin Validation & CORS](#origin-validation--cors)).
- `MCP_HTTP_ARTIFACT_STORE`: Defaults to `memory`; set to `redis`, `postgres`, or `hybrid` for multi-replica deployments (see [Horizontal Scaling](scaling.md)).

## HTTP Endpoint Summary

| Path | Methods | Auth | Purpose |
| --- | --- | --- | --- |
| `<mcp-path>` (default `/mcp`) | `POST`, `GET`, `DELETE`, `OPTIONS` | `MCP_HTTP_AUTH_TOKEN` (if set) + per-request DeepSeek API key | Stateless Streamable HTTP MCP endpoint |
| `/health` | `GET`, `HEAD`, `OPTIONS` | None (skips `Host` check) | Liveness probe (`200 { status: "ok", name, version, transport: "streamable-http" }`); ignores artifact store health; disabled if `MCP_HTTP_PATH=/health` |
| `/ready` | `GET`, `HEAD`, `OPTIONS` | None (skips `Host` check) | Readiness probe calling `artifactStore.ping()` (`200 { status: "ready", name, version, artifact_store }` or `503` with `Retry-After: 1`); disabled if `MCP_HTTP_PATH=/ready` |
| `<metrics-path>` (default `/metrics`) | `GET`, `HEAD`, `OPTIONS` | `MCP_HTTP_METRICS_AUTH_TOKEN` (or `MCP_HTTP_AUTH_TOKEN` on non-loopback when unset) | Prometheus text format metrics (`text/plain; version=0.0.4; charset=utf-8`); see [Observability](observability.md) |
| `<mcp-path>/artifacts` | `POST`, `OPTIONS` | `MCP_HTTP_AUTH_TOKEN` (if set) + per-request DeepSeek API key | Stage binary artifact (`multipart/form-data` or raw body); see [Binary Transfers & Artifacts](binary-and-artifacts.md) |
| `<mcp-path>/artifacts/:id` | `GET`, `HEAD`, `DELETE`, `OPTIONS` | `MCP_HTTP_AUTH_TOKEN` (if set) + per-request DeepSeek API key (owner-scoped) | Download or delete caller-scoped ephemeral artifact |
| Any valid route | `OPTIONS` | `Host` / `Origin` check | CORS preflight (`204 No Content`, `Max-Age: 600`) |

All responses include `X-Content-Type-Options: nosniff` and default to `Cache-Control: no-store`. Disallowed methods return `405 Method Not Allowed` with an `Allow` header.

## Authentication Modes

In Streamable HTTP mode, the server **never** uses any preset `DEEPSEEK_API_KEY` environment variable. Each client must supply its own official DeepSeek API key on every request.

### Mode 1: Direct Per-Request DeepSeek API Key (No Gateway Token)

When `MCP_HTTP_AUTH_TOKEN` is unset (default on loopback), pass your DeepSeek API key via either `Authorization: Bearer <DEEPSEEK_API_KEY>` or `X-DeepSeek-API-Key: <DEEPSEEK_API_KEY>` (`X-DeepSeek-API-Key` is checked first):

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

### Mode 2: Gateway Auth Token (`MCP_HTTP_AUTH_TOKEN`)

Setting `MCP_HTTP_AUTH_TOKEN` protects **both** `<mcp-path>` and `<mcp-path>/artifacts/*`. On loopback interfaces, `/metrics` remains directly scrapable unless `MCP_HTTP_METRICS_AUTH_TOKEN` is configured; on non-loopback interfaces, `/metrics` falls back to requiring `MCP_HTTP_AUTH_TOKEN` when `MCP_HTTP_METRICS_AUTH_TOKEN` is unset.

The server compares bearer tokens in constant time and **never** forwards `MCP_HTTP_AUTH_TOKEN` to DeepSeek.

> [!IMPORTANT]
> **Dual-header auth limitation when `MCP_HTTP_AUTH_TOKEN` is enabled:** Clients must send **two** headers on every request:
> - `Authorization: Bearer <MCP_HTTP_AUTH_TOKEN>` (gateway auth, never forwarded to DeepSeek)
> - `X-DeepSeek-API-Key: <DEEPSEEK_API_KEY>` (forwarded to DeepSeek)
>
> MCP clients whose UI only accepts a single Bearer token without custom extra headers cannot satisfy both headers simultaneously. Use a client that supports custom `headers` JSON, or terminate gateway authentication in a trusted reverse proxy / localhost deployment.

Example client headers when gateway auth is enabled:

```json
{
  "mcpServers": {
    "deepseek-tools": {
      "url": "https://mcp.example.com/mcp",
      "headers": {
        "Authorization": "Bearer replace-with-strong-token",
        "X-DeepSeek-API-Key": "your-deepseek-api-key"
      }
    }
  }
}
```

See [Security](security.md) for the non-loopback startup guard (`MCP_HTTP_ALLOW_INSECURE_NON_LOOPBACK`) and secret redaction details.

## Origin Validation & CORS

`Host` and `Origin` headers are validated against allowlists to protect against DNS rebinding and unauthorized browser cross-origin calls:

- **Loopback bindings (default):** `MCP_HTTP_ALLOWED_HOSTS` and `MCP_HTTP_ALLOWED_ORIGINS` default to localhost plus the bound loopback hostname (e.g. `127.0.0.1`, `localhost`, `[::1]`).
- **Non-loopback bindings:**
  - `MCP_HTTP_ALLOWED_HOSTS` defaults to disabled (all `Host` headers allowed) unless explicitly set.
  - When `MCP_HTTP_ALLOWED_ORIGINS` is unset, it is automatically **derived from `MCP_HTTP_PUBLIC_URL` (its hostname) plus every hostname in `MCP_HTTP_ALLOWED_HOSTS`** (deduplicated case-insensitively). Set `MCP_HTTP_ALLOWED_ORIGINS` explicitly if browser clients connect from a different origin hostname (such as MCP Inspector or a web app).

When an inbound request carries an allowlisted `Origin` header:
- `Vary: Origin` is appended to responses.
- `OPTIONS` preflight requests on valid routes pass `Host`/`Origin` validation and return `204 No Content` with:
  - `Access-Control-Allow-Methods: GET, POST, DELETE, HEAD, OPTIONS`
  - `Access-Control-Allow-Headers: Content-Type, Authorization, X-DeepSeek-API-Key, MCP-Protocol-Version, MCP-Method, MCP-Name, Mcp-Session-Id, Last-Event-ID, X-Filename, X-Request-Id`
  - `Access-Control-Expose-Headers: Mcp-Session-Id, Content-Disposition`
  - `Access-Control-Max-Age: 600`

## Concurrency Control & SSE Subscriptions

`MCP_HTTP_MAX_CONCURRENT_REQUESTS` (default `100`; set `0` to disable) limits concurrent load on `<mcp-path>` and `<mcp-path>/artifacts/*` without affecting `/health`, `/ready`, or `/metrics`. When saturated, excess requests receive `503 Service Unavailable` with `Retry-After: 1`.

Concurrency is tracked **separately** for standard RPC/artifact calls and long-lived SSE subscription streams:
- Standard MCP requests and artifact uploads increment `activeMcpRequests` (bounded by `MCP_HTTP_MAX_CONCURRENT_REQUESTS`).
- `activeSseListeners` tracks both `GET <mcp-path>` SSE streams and `POST` requests with header `mcp-method: subscriptions/listen` that return `text/event-stream` (transitioning the slot from `activeMcpRequests` into `activeSseListeners`), so idle listeners do not starve ordinary tool calls.
- Active SSE subscription listeners are capped at:
  ```text
  maxSubscriptions = max(1, min(64, floor(maxConcurrent / 2)))
  ```

## Reverse Proxy Tips

When running behind Nginx, AWS ALB, Caddy, or Cloudflare:

1. **Set `MCP_HTTP_PUBLIC_URL`** (for example `https://mcp.example.com/mcp`) so artifact `download_url` links emit the public HTTPS origin instead of internal `http://` hostnames or ports.
2. **Preserve the `Host` header** (`proxy_set_header Host $host;`) and configure `MCP_HTTP_ALLOWED_HOSTS` to match the public hostname.
3. **Disable proxy buffering for streaming/SSE** (e.g. `proxy_buffering off;` in Nginx) and set proxy read timeouts above your longest upstream timeout (`DEEPSEEK_INFERENCE_TIMEOUT_MS` defaults to `300s`).
4. **Match body size limits**: Raise `client_max_body_size` (e.g. `110m`) if you allow artifact uploads up to the `100 MiB` default item cap.
5. **Pass request correlation headers**: Valid `X-Request-Id` headers matching `/^[A-Za-z0-9._-]{1,64}$/` are preserved in logs for end-to-end tracing.

## Server Timeouts & Graceful Shutdown

The Node.js HTTP server derives its socket and lifecycle timeouts automatically from your configured limits:

| Setting | Value / Formula | Purpose |
| --- | --- | --- |
| `headersTimeout` | `MCP_HTTP_HEADERS_TIMEOUT_MS` (default `66000` ms) | Maximum time to receive complete HTTP request headers |
| `keepAliveTimeout` | `min(65000, max(1000, headersTimeoutMs - 1000))` | Idle keep-alive timeout kept slightly below `headersTimeout` to avoid race conditions with proxies |
| `requestTimeout` | `maxUpstreamTimeoutMs + 30000` | Overall HTTP request timeout with 30s headroom above the largest `DEEPSEEK_*_TIMEOUT_MS` |
| `bodyTimeoutMs` | `MCP_HTTP_BODY_TIMEOUT_MS` (default `30000` ms) | Idle inactivity timeout while reading request bodies (resets on each incoming chunk; returns `408` on stall) |
| `maxHeadersCount` | `100` | Caps inbound HTTP headers per request |
| `shutdownGraceMs` | `15000` ms | Grace period to drain active requests and close MCP handler, artifact store, and metrics on `SIGINT`/`SIGTERM` |

## Related Documentation

- Scale horizontally across replicas with Redis, PostgreSQL, or Hybrid storage in [Horizontal Scaling](scaling.md).
- Inspect all 19 Prometheus metrics, probe schemas, and log events in [Observability](observability.md).
- Review the HTTP threat model, redaction list, and non-loopback protections in [Security](security.md).
- Look up every `MCP_HTTP_*` variable and CLI flag in [Configuration](configuration.md).

---

← Previous: [Client Setup](client-setup.md) | Next: [Binary Transfers & Artifacts](binary-and-artifacts.md) →
