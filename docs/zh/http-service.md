# HTTP 服务模式

[文档首页](README.md) · [English](../http-service.md) · [← 仓库 README](../../README.md)

基于 Node.js 22+ 原生 `node:http` 实现的零外部 HTTP 依赖、无状态 **Streamable HTTP** MCP 服务运行指南。

> [!WARNING]
> **开发阶段提示：** Server 模式（Streamable HTTP 服务模式）目前仍处于开发阶段，可能存在尚未发现的安全问题、功能漏洞或破坏性变更。请谨慎将其直接暴露至不可信网络或用于生产环境；日常本地使用建议优先选择 `stdio` 模式。

## 启动服务

### CLI 启动

默认情况下，Streamable HTTP 监听 `http://127.0.0.1:3000/mcp`，在 `/health` 与 `/ready` 提供存活探针与就绪探针，并在 `/metrics` 暴露 Prometheus 指标：

```bash
npx -y @tianeo/deepseek-tools-mcp --transport http --host 127.0.0.1 --port 3000 --path /mcp
```

如需在 `stderr` 输出结构化 NDJSON 日志（推荐用于容器与日志采集系统）：

```bash
npx -y @tianeo/deepseek-tools-mcp --transport http --log-level info --log-format json
```

### Docker（`ghcr.io`）

GitHub Container Registry 提供预构建多架构镜像（`linux/amd64`、`linux/arm64`），默认以 Streamable HTTP 模式监听 `0.0.0.0:3000`。建议使用 `--read-only` 以只读根文件系统运行：

```bash
docker run --read-only -p 127.0.0.1:3000:3000 \
  -e MCP_HTTP_AUTH_TOKEN="replace-with-strong-token" \
  -e MCP_HTTP_ALLOWED_HOSTS="127.0.0.1,localhost" \
  ghcr.io/ttianeo/deepseek_tools_mcp:latest
```

常用容器环境变量说明：
- `MCP_HTTP_AUTH_TOKEN`：非回环监听（如 `0.0.0.0`）时必须配置，除非显式设置 `MCP_HTTP_ALLOW_INSECURE_NON_LOOPBACK=true`。
- `MCP_HTTP_ALLOWED_HOSTS`：逗号分隔的允许 `Host` 请求头主机名（不含协议与端口；IPv6 字面量须加方括号如 `[::1]`）。
- `MCP_HTTP_PUBLIC_URL`：位于反向代理后时的公网 HTTPS MCP 端点基础 URL（如 `https://mcp.example.com/mcp`）。
- `MCP_HTTP_ALLOWED_ORIGINS`：允许进行 CORS 跨站请求的浏览器 `Origin` 主机名列表（详见[Origin 校验与 CORS](#origin-校验与-cors)）。
- `MCP_HTTP_ARTIFACT_STORE`：默认为 `memory`；多副本部署时可设为 `redis`、`postgres` 或 `hybrid`（见[多副本水平扩容](scaling.md)）。

## HTTP 端点总览

| 路径 | 方法 | 鉴权要求 | 用途 |
| --- | --- | --- | --- |
| `<mcp-path>`（默认 `/mcp`） | `POST`、`GET`、`DELETE`、`OPTIONS` | `MCP_HTTP_AUTH_TOKEN`（如已设置）+ 按请求 DeepSeek API Key | 无状态 Streamable HTTP MCP 端点 |
| `/health` | `GET`、`HEAD`、`OPTIONS` | 无（跳过 `Host` 校验） | 存活探针（`200 { status: "ok", name, version, transport: "streamable-http" }`），不检查存储后端；若 `MCP_HTTP_PATH=/health` 则禁用 |
| `/ready` | `GET`、`HEAD`、`OPTIONS` | 无（跳过 `Host` 校验） | 就绪探针，调用 `artifactStore.ping()`（`200 { status: "ready", name, version, artifact_store }` 或带 `Retry-After: 1` 的 `503`）；若 `MCP_HTTP_PATH=/ready` 则禁用 |
| `<metrics-path>`（默认 `/metrics`） | `GET`、`HEAD`、`OPTIONS` | `MCP_HTTP_METRICS_AUTH_TOKEN`（非回环且未设置时回退至 `MCP_HTTP_AUTH_TOKEN`） | Prometheus 文本指标（`text/plain; version=0.0.4; charset=utf-8`）；详见[可观测性](observability.md) |
| `<mcp-path>/artifacts` | `POST`、`OPTIONS` | `MCP_HTTP_AUTH_TOKEN`（如已设置）+ 按请求 DeepSeek API Key | 上传临时产物（支持 `multipart/form-data` 或原始请求体）；详见[二进制传输与临时产物](binary-and-artifacts.md) |
| `<mcp-path>/artifacts/:id` | `GET`、`HEAD`、`DELETE`、`OPTIONS` | `MCP_HTTP_AUTH_TOKEN`（如已设置）+ 按请求 DeepSeek API Key（按调用方隔离） | 下载或删除当前调用方的临时产物 |
| 任意有效路由 | `OPTIONS` | `Host` / `Origin` 校验 | CORS 预检（`204 No Content`，`Max-Age: 600`） |

所有响应都会附加 `X-Content-Type-Options: nosniff` 且默认设置 `Cache-Control: no-store`；不支持的方法返回 `405 Method Not Allowed` 及 `Allow` 响应头。

## 鉴权模式

在 Streamable HTTP 模式下，服务端**绝不使用**预置的 `DEEPSEEK_API_KEY` 环境变量；客户端必须在每次请求中自行提供官方 DeepSeek API Key。

### 模式一：按请求直传 DeepSeek API Key（未启用网关鉴权令牌）

未配置 `MCP_HTTP_AUTH_TOKEN` 时（回环地址默认），可通过 `Authorization: Bearer <DEEPSEEK_API_KEY>` 或 `X-DeepSeek-API-Key: <DEEPSEEK_API_KEY>` 传入密钥（优先读取 `X-DeepSeek-API-Key`）：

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

### 模式二：启用网关鉴权令牌（`MCP_HTTP_AUTH_TOKEN`）

配置 `MCP_HTTP_AUTH_TOKEN` 会**同时保护** `<mcp-path>` 与 `<mcp-path>/artifacts/*`。在回环地址上，除非另行配置 `MCP_HTTP_METRICS_AUTH_TOKEN`，否则 `/metrics` 可直接被监控系统抓取；在非回环地址上，若未设置 `MCP_HTTP_METRICS_AUTH_TOKEN`，`/metrics` 会自动回退由 `MCP_HTTP_AUTH_TOKEN` 保护。

服务端使用常量时间比较校验令牌，且**绝不会**将 `MCP_HTTP_AUTH_TOKEN` 转发给 DeepSeek。

> [!IMPORTANT]
> **启用 `MCP_HTTP_AUTH_TOKEN` 时的双请求头限制：** 客户端必须在每次请求中**同时发送两个请求头**：
> - `Authorization: Bearer <MCP_HTTP_AUTH_TOKEN>`（网关鉴权令牌，绝不转发给 DeepSeek）
> - `X-DeepSeek-API-Key: <DEEPSEEK_API_KEY>`（转发给 DeepSeek）
>
> 若某些 MCP 客户端 UI 仅支持填写单个 Bearer Token 而不支持自定义额外请求头，则无法同时传递两者。请改用支持自定义 `headers` JSON 的客户端，或在受信任的反向代理 / 本地回环环境终结网关鉴权。

启用网关鉴权令牌时的客户端配置示例：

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

非回环启动保护（`MCP_HTTP_ALLOW_INSECURE_NON_LOOPBACK`）与密钥脱敏清单详见[安全说明](security.md)。

## Origin 校验与 CORS

服务端会对 `Host` 与 `Origin` 请求头执行白名单校验，实现 DNS 重绑定防护并限制浏览器跨站调用：

- **回环地址绑定（默认）：** `MCP_HTTP_ALLOWED_HOSTS` 与 `MCP_HTTP_ALLOWED_ORIGINS` 默认包含 localhost 及当前绑定的回环主机名（如 `127.0.0.1`、`localhost`、`[::1]`）。
- **非回环地址绑定：**
  - 未显式配置时，`MCP_HTTP_ALLOWED_HOSTS` 默认关闭（允许任意 `Host`）。
  - 未显式配置 `MCP_HTTP_ALLOWED_ORIGINS` 时，服务端会自动**由 `MCP_HTTP_PUBLIC_URL` 的主机名加上 `MCP_HTTP_ALLOWED_HOSTS` 中的全部主机名推导得出**（忽略大小写去重）。若浏览器客户端（如 MCP Inspector 或 Web 应用）来自其他源域名，请显式配置 `MCP_HTTP_ALLOWED_ORIGINS`。

当请求携带白名单内的 `Origin` 时：
- 响应会附加 `Vary: Origin`。
- 有效路由的 `OPTIONS` 预检通过 `Host`/`Origin` 校验后返回 `204 No Content`，包含：
  - `Access-Control-Allow-Methods: GET, POST, DELETE, HEAD, OPTIONS`
  - `Access-Control-Allow-Headers: Content-Type, Authorization, X-DeepSeek-API-Key, MCP-Protocol-Version, MCP-Method, MCP-Name, Mcp-Session-Id, Last-Event-ID, X-Filename, X-Request-Id`
  - `Access-Control-Expose-Headers: Mcp-Session-Id, Content-Disposition`
  - `Access-Control-Max-Age: 600`

## 并发控制与 SSE 订阅

`MCP_HTTP_MAX_CONCURRENT_REQUESTS`（默认 `100`；设为 `0` 关闭）用于限制 `<mcp-path>` 与 `<mcp-path>/artifacts/*` 的并发请求数，不影响 `/health`、`/ready` 和 `/metrics`。超过上限时返回 `503 Service Unavailable` 与 `Retry-After: 1`。

并发计数将普通 RPC/产物请求与长连接 SSE 订阅流**分开追踪**：
- 普通 MCP 请求与产物上传占用 `activeMcpRequests`（上限为 `MCP_HTTP_MAX_CONCURRENT_REQUESTS`）。
- `activeSseListeners` 同时追踪 `GET <mcp-path>` SSE 流与携带请求头 `mcp-method: subscriptions/listen` 且响应类型为 `text/event-stream` 的 `POST` 请求（将名额从 `activeMcpRequests` 转移至 `activeSseListeners`），避免空闲订阅挤占普通工具调用。
- 活跃 SSE 订阅监听数上限按如下公式计算：
  ```text
  maxSubscriptions = max(1, min(64, floor(maxConcurrent / 2)))
  ```

## 反向代理配置建议

部署在 Nginx、AWS ALB、Caddy 或 Cloudflare 后方时，建议：

1. **配置 `MCP_HTTP_PUBLIC_URL`**（例如 `https://mcp.example.com/mcp`），确保临时产物 `download_url` 使用公网 HTTPS 地址而非内部 `http://` 主机名或端口。
2. **透传原始 `Host` 头**（`proxy_set_header Host $host;`），并将 `MCP_HTTP_ALLOWED_HOSTS` 设为公网域名。
3. **关闭流式/SSE 代理缓冲**（如 Nginx 中 `proxy_buffering off;`），并将代理读取超时设为大于最长上游超时（`DEEPSEEK_INFERENCE_TIMEOUT_MS` 默认 `300s`）。
4. **对齐请求体大小限制**：若允许上传高达默认 `100 MiB` 上限的临时产物，请相应调大 `client_max_body_size`（如 `110m`）。
5. **透传请求关联头**：符合 `/^[A-Za-z0-9._-]{1,64}$/` 的 `X-Request-Id` 会被保留至日志中，便于全链路排查。

## 服务端超时与优雅停机

Node.js HTTP 服务会根据配置自动推导以下超时与生命周期参数：

| 配置项 | 取值 / 公式 | 作用 |
| --- | --- | --- |
| `headersTimeout` | `MCP_HTTP_HEADERS_TIMEOUT_MS`（默认 `66000` ms） | 接收完整 HTTP 请求头的最长等待时间 |
| `keepAliveTimeout` | `min(65000, max(1000, headersTimeoutMs - 1000))` | 空闲长连接超时，略低于 `headersTimeout` 以避免代理竞态断开 |
| `requestTimeout` | `maxUpstreamTimeoutMs + 30000` | 整体 HTTP 请求超时，在最长 `DEEPSEEK_*_TIMEOUT_MS` 基础上额外预留 30s |
| `bodyTimeoutMs` | `MCP_HTTP_BODY_TIMEOUT_MS`（默认 `30000` ms） | 读取请求体期间的空闲超时（收到数据块即重置，超时返回 `408`） |
| `maxHeadersCount` | `100` | 单个请求允许的最大请求头数量 |
| `shutdownGraceMs` | `15000` ms | 收到 `SIGINT`/`SIGTERM` 后排空在途请求并关闭 MCP 处理器、存储后端与指标注册表的宽限时间 |

## 相关文档

- 使用 Redis、PostgreSQL 或混合存储进行多副本横向扩展见[多副本水平扩容](scaling.md)。
- 全部 19 项 Prometheus 指标、探针结构与日志事件见[可观测性](observability.md)。
- HTTP 威胁模型、密钥脱敏列表与非回环防护见[安全说明](security.md)。
- 全部 `MCP_HTTP_*` 环境变量与 CLI 参数见[配置项参考](configuration.md)。

---

← 上一篇：[客户端配置](client-setup.md) | 下一篇：[二进制传输与临时产物](binary-and-artifacts.md) →
