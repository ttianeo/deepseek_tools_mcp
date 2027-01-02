# 可观测性

[文档首页](README.md) · [English](../observability.md) · [← 仓库 README](../../README_zh.md)

Streamable HTTP 模式提供输出到 `stderr` 的结构化控制台日志、相互独立的存活与就绪探针，以及基数受控的内置 Prometheus 指标端点。

## 结构化日志

HTTP 模式下所有日志均写入 `stderr`，避免与 `stdout` 混淆。可通过 CLI 参数或环境变量配置级别与格式（见[配置项参考](configuration.md)）：

- **日志级别**（`--log-level` / `MCP_HTTP_LOG_LEVEL`，默认 `info`）：`debug`、`info`、`warn`、`error`、`silent`。
  - `debug` 会输出 `/health` 探测、`/ready` 检查、`/metrics` 抓取以及上游 DeepSeek API 成功调用日志。
  - `silent` 完全关闭控制台日志。
- **日志格式**（`--log-format` / `MCP_HTTP_LOG_FORMAT`，默认 `text`）：
  - `text`：单行 `<ISO-8601> [<LEVEL>] <event> [message] key=value`，会转义控制字符以防日志注入。
  - `json`：NDJSON 记录 `{ "timestamp", "level", "event", "message?", ...fields }`。

### 请求关联（`request_id`）

每个 HTTP 请求都会分配一个 `request_id` 并绑定到子 logger：

- 若入站请求头 `X-Request-Id` 匹配 `/^[A-Za-z0-9._-]{1,64}$/`，则直接沿用该值。
- 否则生成 8 位小写十六进制随机标识符（4 字节随机数）。

### 敏感字段屏蔽与密钥脱敏

logger 会将以下 7 个键名（不区分大小写）对应的字段值屏蔽为 `[REDACTED]`：

- `authorization`
- `x-deepseek-api-key`
- `cookie`
- `set-cookie`
- `api_key`
- `apikey`
- `auth_token`

此外，全部 **8 个密钥来源**（`DEEPSEEK_API_KEY`、按请求传入的客户端 DeepSeek API Key、`MCP_HTTP_AUTH_TOKEN`、`MCP_HTTP_METRICS_AUTH_TOKEN`、`MCP_HTTP_ARTIFACT_HMAC_SECRET`、`MCP_HTTP_ARTIFACT_HMAC_SECRET_PREVIOUS`、`MCP_HTTP_REDIS_URL` 与 `MCP_HTTP_PG_URL`）均会注册到脱敏器中，字符串或错误信息中出现的明文均会被替换为 `[REDACTED]`。完整的密钥脱敏范围详见[安全说明](security.md#密钥脱敏)。

### 日志事件列表

| 事件名 | 常见级别 | 说明 |
| --- | --- | --- |
| `server.start` | `info` | 服务启动并监听成功（URL、产物后端类型、技能数、传输模式、日志配置）。 |
| `server.config.warning` | `warn` | 不安全或被忽略的配置告警（HTTP 模式忽略预置 `DEEPSEEK_API_KEY`、非回环明文 `DEEPSEEK_BASE_URL`、非回环使用 `memory` 后端、缺少防护项）。 |
| `server.shutdown` | `info` | 收到 `SIGINT`、`SIGTERM` 或 `SIGBREAK` 后启动优雅关停。 |
| `server.shutdown.error` | `error` | 关停过程中关闭 HTTP 服务或后端时发生异常。 |
| `http.request` | `debug` / `info` / `error` | 请求完成摘要（`method`、`path`、`status`、`duration_ms`、`request_id`；`route` 仅为 Prometheus 指标标签）。探针与指标抓取为 `debug`，5xx 响应为 `error`。 |
| `http.request.rejected` | `info` / `warn` | 进入 MCP 处理前被拒绝的请求（`host`、`origin`、`auth`、`metrics_auth`、`concurrency`、`bad_request`、`body_timeout`、`not_found`、`method_not_allowed`）。 |
| `http.error` | `error` | HTTP 请求处理期间的未捕获异常（错误信息已脱敏）。 |
| `mcp.tool.call` | `info` / `warn` | MCP 工具调用结果与耗时（工具报错时为 `warn`）。 |
| `deepseek.api.call` | `debug` / `warn` | 上游 DeepSeek API 调用摘要（路径已归一化；成功为 `debug`，失败为 `warn`）。 |
| `mcp.sdk` | `debug` / `warn` | 来自 `@modelcontextprotocol/server` 的诊断信息。 |
| `artifact.backend.error` | `warn` | `redis`、`postgres` 或 `hybrid-cache` 产生的异步错误或缓存降级告警。 |
| `server.readiness.failed` | `warn` | `GET`/`HEAD /ready` 因 `artifactStore.ping()` 抛出异常而失败（错误信息已脱敏）。 |

## 存活与就绪探针

两个探针均支持 `GET` 和 `HEAD`（其他方法返回 `405 Method Not Allowed` 及 `Allow: GET, HEAD`），跳过 `Host` 请求头校验以便 Kubernetes kubelet 与负载均衡器按 Pod IP 探测；若 `MCP_HTTP_PATH` 与 `/health` 或 `/ready` 冲突，对应探针会自动禁用。

| 探针 | 行为 | `200 OK` 响应体（`GET`） | 失败响应 |
| --- | --- | --- | --- |
| `GET`/`HEAD /health` | 存活探针。不访问产物后端，避免 Redis/PG 抖动触发 Pod 重启。 | `{"status":"ok","name":"deepseek-tools-mcp","version":"0.2.2","transport":"streamable-http"}` | — |
| `GET`/`HEAD /ready` | 就绪探针。启用产物时调用 `artifactStore.ping()`。 | `{"status":"ready","name":"deepseek-tools-mcp","version":"0.2.2","artifact_store":"memory"}`（或 `"redis"`、`"postgres"`、`"hybrid"`、`"disabled"`） | `503 Service Unavailable` + `Retry-After: 1`，响应体为 `{"status":"not_ready","name":"deepseek-tools-mcp","version":"0.2.2","artifact_store":"<kind>","error":"Artifact store unavailable"}` |

> [!NOTE]
> 当 `deepseek_tts` 遇到产物后端故障时，`return_audio` 为 `"auto"`、`"always"` 或 `"text_base64"` 会静默跳过产物写入并继续返回音频；仅 `return_audio: "artifact_only"` 会返回 `isError: true`。产物 HTTP 接口（`POST/GET/DELETE <mcp-path>/artifacts`）返回 `503` 及 `Retry-After: 1`。

## Prometheus 指标

指标端点在 `GET` 与 `HEAD /metrics` 上以 Prometheus 文本格式（`text/plain; version=0.0.4; charset=utf-8`）及 `Cache-Control: no-store` 返回。可通过 `--metrics-path` / `MCP_HTTP_METRICS_PATH` 自定义路径，或通过 `--no-metrics` / `MCP_HTTP_METRICS_ENABLED=false` 关闭。

`MCP_HTTP_METRICS_PATH` 不得与 `MCP_HTTP_PATH`、`/health`、`/ready` 或启用产物时的 `<MCP_HTTP_PATH>/artifacts` 冲突。

### 指标端点鉴权规则

- 配置了 `MCP_HTTP_METRICS_AUTH_TOKEN` 时，`/metrics` 始终要求 `Authorization: Bearer <MCP_HTTP_METRICS_AUTH_TOKEN>`。
- 在**回环地址**（`127.0.0.1`、`localhost`、`::1`）上，未配置 `MCP_HTTP_METRICS_AUTH_TOKEN` 时 `/metrics` 可直接抓取。
- 在**非回环地址**（如 `0.0.0.0`）上，若未配置 `MCP_HTTP_METRICS_AUTH_TOKEN`，`/metrics` 会自动回退要求 `MCP_HTTP_AUTH_TOKEN`。

### 默认直方图分桶

所有耗时直方图均使用以下默认桶上界（秒）：

```text
[0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60]
```

### 完整指标目录（共 19 项）

#### HTTP 指标（4 项）

| 指标名 | 类型 | 标签 | 取值 / 说明 |
| --- | --- | --- | --- |
| `deepseek_mcp_http_requests_total` | `counter` | `method`, `route`, `status` | `route`：`mcp`、`artifacts`、`health`、`ready`、`metrics`、`unmatched`。 |
| `deepseek_mcp_http_request_duration_seconds` | `histogram` | `method`, `route` | HTTP 请求耗时（秒）。 |
| `deepseek_mcp_http_requests_in_flight` | `gauge` | `route` | 当前正在处理的 HTTP 请求数。 |
| `deepseek_mcp_http_rejections_total` | `counter` | `reason` | `reason`：`host`、`origin`、`auth`、`metrics_auth`、`concurrency`、`bad_request`、`body_timeout`、`not_found`、`method_not_allowed`。 |

#### MCP 工具指标（3 项）

| 指标名 | 类型 | 标签 | 取值 / 说明 |
| --- | --- | --- | --- |
| `deepseek_mcp_tool_calls_total` | `counter` | `tool`, `outcome` | `outcome`：`ok`、`error`。 |
| `deepseek_mcp_tool_call_duration_seconds` | `histogram` | `tool` | 工具处理函数端到端耗时（秒）。 |
| `deepseek_mcp_tool_calls_in_flight` | `gauge` | `tool` | 按工具名统计的当前并发调用数。 |

#### 上游 DeepSeek API 指标（2 项）

| 指标名 | 类型 | 标签 | 取值 / 说明 |
| --- | --- | --- | --- |
| `deepseek_mcp_upstream_requests_total` | `counter` | `method`, `endpoint`, `status`, `outcome` | `endpoint` 已归一化（如 `/files/:file_id`）。`status` 为 HTTP 状态码或 `none`。`outcome`：`ok`、`http_error`、`timeout`、`aborted`、`network_error`、`invalid_json`、`ocr_error`、`missing_api_key`。 |
| `deepseek_mcp_upstream_request_duration_seconds` | `histogram` | `method`, `endpoint` | 上游 HTTP 调用耗时（秒）。 |

#### 产物后端指标（2 项）

| 指标名 | 类型 | 标签 | 取值 / 说明 |
| --- | --- | --- | --- |
| `deepseek_mcp_artifact_ops_total` | `counter` | `backend`, `op`, `outcome` | `backend`：`memory`、`redis`、`postgres`、`hybrid` 或 `none`。`op`：`put`、`get`、`delete`、`ping`。`outcome`：`ok`、`miss`、`error`。 |
| `deepseek_mcp_artifact_op_duration_seconds` | `histogram` | `backend`, `op` | 产物存储操作耗时（秒）。 |

#### 构建与 Node.js 进程指标（8 项）

| 指标名 | 类型 | 标签 | 说明 |
| --- | --- | --- | --- |
| `deepseek_mcp_build_info` | `gauge` | `name`, `version`, `node_version` | 常量值 `1`。 |
| `deepseek_mcp_process_uptime_seconds` | `gauge` | — | 进程运行时长（秒）。 |
| `deepseek_mcp_process_resident_memory_bytes` | `gauge` | — | 常驻内存 RSS（字节）。 |
| `deepseek_mcp_process_heap_used_bytes` | `gauge` | — | V8 已用堆内存（字节）。 |
| `deepseek_mcp_process_heap_total_bytes` | `gauge` | — | V8 已分配总堆内存（字节）。 |
| `deepseek_mcp_process_cpu_user_seconds_total` | `counter` | — | 累计用户态 CPU 时间（秒）。 |
| `deepseek_mcp_process_cpu_system_seconds_total` | `counter` | — | 累计内核态 CPU 时间（秒）。 |
| `deepseek_mcp_nodejs_eventloop_lag_seconds` | `gauge` | — | Node.js 事件循环平均延迟（秒，采样精度 20 ms）。 |

### PromQL 查询示例

```promql
# 按路由与状态码统计 HTTP 请求速率
sum by (route, status) (rate(deepseek_mcp_http_requests_total[5m]))

# 按工具名统计 p95 调用延迟
histogram_quantile(0.95, sum by (le, tool) (rate(deepseek_mcp_tool_call_duration_seconds_bucket[5m])))

# 上游 DeepSeek API 错误率（排除 ok）
sum(rate(deepseek_mcp_upstream_requests_total{outcome!="ok"}[5m]))
  / sum(rate(deepseek_mcp_upstream_requests_total[5m]))

# 跨副本聚合产物后端失败速率
sum by (backend, op) (rate(deepseek_mcp_artifact_ops_total{outcome="error"}[5m]))

# 按原因统计 HTTP 拒绝速率
sum by (reason) (rate(deepseek_mcp_http_rejections_total[5m]))
```

---

← 上一篇：[多副本水平扩容](scaling.md) | 下一篇：[安全说明](security.md) →
