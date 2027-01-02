# Observability

[Docs](README.md) · [简体中文](zh/observability.md) · [← Repo README](../README.md)

Streamable HTTP mode provides structured console logging on `stderr`, separate liveness and readiness probes, and a built-in Prometheus metrics endpoint with bounded label cardinality.

## Structured Logging

All HTTP mode logs are written to `stderr` so `stdout` never mixes with diagnostics. Configure level and format with CLI flags or environment variables (see [Configuration](configuration.md)):

- **Log levels** (`--log-level` / `MCP_HTTP_LOG_LEVEL`, default `info`): `debug`, `info`, `warn`, `error`, `silent`.
  - `debug` includes `/health` probes, `/ready` checks, `/metrics` scrapes, and successful upstream DeepSeek API calls.
  - `silent` disables console logging entirely.
- **Log formats** (`--log-format` / `MCP_HTTP_LOG_FORMAT`, default `text`):
  - `text`: single-line `<ISO-8601> [<LEVEL>] <event> [message] key=value` with control characters escaped to prevent log injection.
  - `json`: NDJSON records `{ "timestamp", "level", "event", "message?", ...fields }`.

### Request Correlation (`request_id`)

Each HTTP request receives a `request_id` attached to its child logger:

- If the inbound `X-Request-Id` header matches `/^[A-Za-z0-9._-]{1,64}$/`, that value is reused.
- Otherwise, an 8-character lowercase hex identifier (4 random bytes) is generated.

### Sensitive Key Masking and Secret Redaction

The logger masks object/field values for these 7 case-insensitive keys with `[REDACTED]`:

- `authorization`
- `x-deepseek-api-key`
- `cookie`
- `set-cookie`
- `api_key`
- `apikey`
- `auth_token`

In addition, all **8 secret sources** (`DEEPSEEK_API_KEY`, per-request client DeepSeek API key, `MCP_HTTP_AUTH_TOKEN`, `MCP_HTTP_METRICS_AUTH_TOKEN`, `MCP_HTTP_ARTIFACT_HMAC_SECRET`, `MCP_HTTP_ARTIFACT_HMAC_SECRET_PREVIOUS`, `MCP_HTTP_REDIS_URL`, and `MCP_HTTP_PG_URL`) are registered with the redactor so literal occurrences inside strings or error messages are replaced with `[REDACTED]`. See [Security](security.md) for the complete secret-redaction scope.

### Log Event Catalog

| Event | Typical Level | Description |
| --- | --- | --- |
| `server.start` | `info` | Server started and bound (URL, artifact store kind, skills count, transport, log settings). |
| `server.config.warning` | `warn` | Unsafe or ignored configuration (preset `DEEPSEEK_API_KEY` in HTTP mode, plaintext non-loopback `DEEPSEEK_BASE_URL`, `memory` store on non-loopback host, missing guards). |
| `server.shutdown` | `info` | Graceful shutdown initiated by `SIGINT`, `SIGTERM`, or `SIGBREAK`. |
| `server.shutdown.error` | `error` | Error raised while closing the HTTP server or backends during shutdown. |
| `http.request` | `debug` / `info` / `error` | Request completion summary (`method`, `path`, `status`, `duration_ms`, `request_id`; `route` is a Prometheus metric label only). Probes and scrapes log at `debug`; 5xx responses log at `error`. |
| `http.request.rejected` | `info` / `warn` | Request rejected before MCP handling (`host`, `origin`, `auth`, `metrics_auth`, `concurrency`, `bad_request`, `body_timeout`, `not_found`, `method_not_allowed`). |
| `http.error` | `error` | Unhandled exception during HTTP request handling (message redacted). |
| `mcp.tool.call` | `info` / `warn` | MCP tool invocation outcome and duration (`warn` on tool error). |
| `deepseek.api.call` | `debug` / `warn` | Upstream DeepSeek API call summary with normalized path (`debug` on success, `warn` on failure). |
| `mcp.sdk` | `debug` / `warn` | Diagnostic messages forwarded from `@modelcontextprotocol/server`. |
| `artifact.backend.error` | `warn` | Asynchronous error or hybrid-cache degradation warning emitted by `redis`, `postgres`, or `hybrid-cache`. |
| `server.readiness.failed` | `warn` | `GET`/`HEAD /ready` failed because `artifactStore.ping()` threw an error (message redacted). |

## Health and Readiness Probes

Both probes accept `GET` and `HEAD` (other methods return `405 Method Not Allowed` with `Allow: GET, HEAD`), skip `Host` header validation so Kubernetes kubelet and load balancer probes work regardless of pod IP, and are automatically disabled if `MCP_HTTP_PATH` collides with `/health` or `/ready`.

| Probe | Behavior | `200 OK` Payload (`GET`) | Failure Response |
| --- | --- | --- | --- |
| `GET`/`HEAD /health` | Liveness probe. Ignores artifact backends so Redis/PG blips do not restart pods. | `{"status":"ok","name":"deepseek-tools-mcp","version":"0.2.2","transport":"streamable-http"}` | — |
| `GET`/`HEAD /ready` | Readiness probe. Calls `artifactStore.ping()` when artifacts are enabled. | `{"status":"ready","name":"deepseek-tools-mcp","version":"0.2.2","artifact_store":"memory"}` (or `"redis"`, `"postgres"`, `"hybrid"`, `"disabled"`) | `503 Service Unavailable` + `Retry-After: 1` with `{"status":"not_ready","name":"deepseek-tools-mcp","version":"0.2.2","artifact_store":"<kind>","error":"Artifact store unavailable"}` |

> [!NOTE]
> When `deepseek_tts` encounters an artifact backend outage, `return_audio: "auto"`, `"always"`, and `"text_base64"` silently skip artifact storage and continue returning audio. Only `return_audio: "artifact_only"` returns `isError: true`. Artifact HTTP endpoints (`POST/GET/DELETE <mcp-path>/artifacts`) return `503` with `Retry-After: 1`.

## Prometheus Metrics

The metrics endpoint serves Prometheus exposition format (`text/plain; version=0.0.4; charset=utf-8`) with `Cache-Control: no-store` on `GET` and `HEAD /metrics`. Customize with `--metrics-path` / `MCP_HTTP_METRICS_PATH` or disable with `--no-metrics` / `MCP_HTTP_METRICS_ENABLED=false`.

`MCP_HTTP_METRICS_PATH` must not collide with `MCP_HTTP_PATH`, `/health`, `/ready`, or `<MCP_HTTP_PATH>/artifacts` (when artifacts are enabled).

### Metrics Endpoint Authentication

- When `MCP_HTTP_METRICS_AUTH_TOKEN` is set, `/metrics` always requires `Authorization: Bearer <MCP_HTTP_METRICS_AUTH_TOKEN>`.
- On **loopback** hosts (`127.0.0.1`, `localhost`, `::1`), `/metrics` is directly scrapable when `MCP_HTTP_METRICS_AUTH_TOKEN` is unset.
- On **non-loopback** hosts (such as `0.0.0.0`), if `MCP_HTTP_METRICS_AUTH_TOKEN` is unset, `/metrics` automatically falls back to requiring `MCP_HTTP_AUTH_TOKEN`.

### Default Histogram Buckets

All duration histograms use these default bucket upper bounds (seconds):

```text
[0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60]
```

### Complete Metrics Catalog (19 Metrics)

#### HTTP Metrics (4)

| Metric | Type | Labels | Values / Notes |
| --- | --- | --- | --- |
| `deepseek_mcp_http_requests_total` | `counter` | `method`, `route`, `status` | `route`: `mcp`, `artifacts`, `health`, `ready`, `metrics`, `unmatched`. |
| `deepseek_mcp_http_request_duration_seconds` | `histogram` | `method`, `route` | Request duration in seconds. |
| `deepseek_mcp_http_requests_in_flight` | `gauge` | `route` | Active HTTP requests currently executing. |
| `deepseek_mcp_http_rejections_total` | `counter` | `reason` | `reason`: `host`, `origin`, `auth`, `metrics_auth`, `concurrency`, `bad_request`, `body_timeout`, `not_found`, `method_not_allowed`. |

#### MCP Tool Metrics (3)

| Metric | Type | Labels | Values / Notes |
| --- | --- | --- | --- |
| `deepseek_mcp_tool_calls_total` | `counter` | `tool`, `outcome` | `outcome`: `ok`, `error`. |
| `deepseek_mcp_tool_call_duration_seconds` | `histogram` | `tool` | End-to-end tool handler duration in seconds. |
| `deepseek_mcp_tool_calls_in_flight` | `gauge` | `tool` | Concurrent executions per tool name. |

#### Upstream DeepSeek API Metrics (2)

| Metric | Type | Labels | Values / Notes |
| --- | --- | --- | --- |
| `deepseek_mcp_upstream_requests_total` | `counter` | `method`, `endpoint`, `status`, `outcome` | `endpoint` is normalized (for example `/files/:file_id`). `status` is HTTP code or `none`. `outcome`: `ok`, `http_error`, `timeout`, `aborted`, `network_error`, `invalid_json`, `ocr_error`, `missing_api_key`. |
| `deepseek_mcp_upstream_request_duration_seconds` | `histogram` | `method`, `endpoint` | Upstream HTTP duration in seconds. |

#### Artifact Backend Metrics (2)

| Metric | Type | Labels | Values / Notes |
| --- | --- | --- | --- |
| `deepseek_mcp_artifact_ops_total` | `counter` | `backend`, `op`, `outcome` | `backend`: `memory`, `redis`, `postgres`, `hybrid`, or `none`. `op`: `put`, `get`, `delete`, `ping`. `outcome`: `ok`, `miss`, `error`. |
| `deepseek_mcp_artifact_op_duration_seconds` | `histogram` | `backend`, `op` | Artifact store operation latency in seconds. |

#### Build and Node.js Process Metrics (8)

| Metric | Type | Labels | Notes |
| --- | --- | --- | --- |
| `deepseek_mcp_build_info` | `gauge` | `name`, `version`, `node_version` | Constant value `1`. |
| `deepseek_mcp_process_uptime_seconds` | `gauge` | — | Process uptime in seconds. |
| `deepseek_mcp_process_resident_memory_bytes` | `gauge` | — | Resident set size (RSS) in bytes. |
| `deepseek_mcp_process_heap_used_bytes` | `gauge` | — | V8 heap used in bytes. |
| `deepseek_mcp_process_heap_total_bytes` | `gauge` | — | V8 total allocated heap in bytes. |
| `deepseek_mcp_process_cpu_user_seconds_total` | `counter` | — | Cumulative user CPU time in seconds. |
| `deepseek_mcp_process_cpu_system_seconds_total` | `counter` | — | Cumulative system CPU time in seconds. |
| `deepseek_mcp_nodejs_eventloop_lag_seconds` | `gauge` | — | Mean Node.js event loop delay in seconds (20 ms monitor resolution). |

### Sample PromQL Queries

```promql
# HTTP request rate by route and status class
sum by (route, status) (rate(deepseek_mcp_http_requests_total[5m]))

# p95 tool latency by tool name
histogram_quantile(0.95, sum by (le, tool) (rate(deepseek_mcp_tool_call_duration_seconds_bucket[5m])))

# Upstream DeepSeek error ratio (excluding ok)
sum(rate(deepseek_mcp_upstream_requests_total{outcome!="ok"}[5m]))
  / sum(rate(deepseek_mcp_upstream_requests_total[5m]))

# Artifact backend failure rate across replicas
sum by (backend, op) (rate(deepseek_mcp_artifact_ops_total{outcome="error"}[5m]))

# HTTP rejections by reason
sum by (reason) (rate(deepseek_mcp_http_rejections_total[5m]))
```

---

← Previous: [Horizontal Scaling](scaling.md) | Next: [Security](security.md) →
