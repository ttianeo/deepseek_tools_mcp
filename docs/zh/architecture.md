# 架构说明

[文档首页](README.md) · [English](../architecture.md) · [← 仓库 README](../../README_zh.md)

`deepseek-tools-mcp` 基于 Node.js 22+ 原生 API（`fetch`、`node:http`、`FormData`、`Blob`、`AbortSignal.timeout`）、`@modelcontextprotocol/server` v2 与 Zod v4 构建，HTTP 层零第三方框架依赖。

## 模块地图（`src/`）

| 路径 | 职责 |
| --- | --- |
| `src/index.ts` | CLI 入口、`-h`/`--help` 帮助信息、传输模式选择（`stdio` 与 `http`）、启动告警、密钥注册及优雅关停信号处理（`SIGINT`/`SIGTERM`/`SIGBREAK`）。 |
| `src/config.ts` | CLI 参数解析（`parseCliArgs`）、环境变量加载（`loadConfig`、`loadHttpConfig`）、默认值、取值边界、URL/SQL 标识符校验与回环地址判断。 |
| `src/server.ts` | `McpServer` 工厂函数，注册 15 个强类型工具、4 份内置 SEP-2640 Skills 及工具调用指标钩子。 |
| `src/client.ts` | 原生 `fetch` 客户端（`DeepSeekClient`）、OpenAI 兼容错误解析、可重试判定、上游路径归一化（`/files/:file_id`）及遥测钩子。 |
| `src/http.ts` | 无状态 Streamable HTTP 服务（`node:http`），负责 `Host`/`Origin`/CORS 校验、网关与单次请求 API Key 鉴权、并发/SSE 计数以及 `/health`、`/ready`、`/metrics`、`/artifacts` 端点。 |
| `src/logger.ts` | `ConsoleLogger`，向 `stderr` 输出 `text` 或 NDJSON `json` 日志，支持 `request_id` 关联、敏感键屏蔽与密钥脱敏（`redactSecrets`）。 |
| `src/metrics.ts` | 零依赖 Prometheus v0.0.4 `MetricsRegistry`（`Counter`、`Gauge`、`Histogram`）、有界路由归一化及 Node.js 事件循环/内存/CPU 采集器。 |
| `src/skills.ts` | 从 `skills/*/SKILL.md` 加载 4 份内置 SEP-2640 Skills 到共享 `SkillCatalog`，暴露 URI 为 `skill://<name>/SKILL.md`。 |
| `src/types.ts` | DeepSeek API 请求、响应与错误封包的共享 TypeScript 类型定义。 |
| `src/artifacts.ts` | 默认 `memory` 后端（`ArtifactStore`）、HMAC-SHA256 `owner_hash` 辅助函数（`createOwnerHasher`）及后端类型重导出（外部后端位于 `src/artifact-backends/`）。 |
| `src/artifact-backends/index.ts` | 工厂函数（`createArtifactBackend`），按配置创建 `memory`、`redis`、`postgres` 或 `hybrid` 后端。 |
| `src/artifact-backends/types.ts` | `ArtifactBackend` 接口契约、`art_...` ID 校验、配额计算、缓冲区切片与 `ArtifactBackendError`。 |
| `src/artifact-backends/redis.ts` | Redis 后端（`ioredis`），支持二进制分块、原生 TTL、`{prefix}` Cluster hash tag 以及原子 Lua 配额与淘汰脚本。 |
| `src/artifact-backends/postgres.ts` | PostgreSQL 后端（`pg`），支持 `BYTEA` 分块、事务配额锁、Advisory Lock 过期清理与 `buildPostgresMigrationSql()`。 |
| `src/artifact-backends/hybrid.ts` | 组合 PostgreSQL 作为权威存储、Redis 作为容错热缓存（`<= cacheMaxItemBytes`）。 |
| `src/tools/*.ts` | 15 个独立工具模块（覆盖推理、模型/余额、Files API、网页搜索/抓取与 OCR/TTS/ASR，详见[工具参考](tools-reference.md)）。 |
| `src/utils/files.ts` | 本地文件 I/O（`stdio`）、`realpath` 目录约束校验、Base64/魔数头校验、TTS 原子流式落盘与二进制源解析。 |
| `src/utils/remote-fetch.ts` | 带 SSRF 防护的 `file_url` 下载器，内置 IPv4/IPv6 黑名单、DNS 固定、`proxyEnv: {}` 隔离、逐跳重定向校验与 256 MiB 全局在途上限。 |
| `src/utils/results.ts` | MCP 工具输出封装（`formatJsonResult` 与含错误格式化/密钥脱敏的 `formatErrorResult`）。 |
| `src/utils/validation.ts` | `ValidationError`、URL 校验、纯 `filename`/`file_id` 卫生校验与共享前置校验函数。 |

## 传输层分离

- **`stdio` 模式**：通过 `serveStdio` 绑定到 `stdin`/`stdout` 的单机本地进程。读取环境变量中的 `DEEPSEEK_API_KEY`（工具调用时延迟校验），允许访问本地路径（可选受 `DEEPSEEK_ALLOWED_LOCAL_DIRS` 限制），TTS 音频原子写入本地磁盘，`stdout` 严格保留给 MCP 协议帧。
- **Streamable HTTP 模式**：基于 `node:http` 的无状态多租户服务。忽略服务端预置 `DEEPSEEK_API_KEY`，仅透传单次请求自带密钥；用 `z.strictObject` 包裹二进制/TTS 工具 Schema 禁用本地路径参数；通过 `ArtifactBackend` 管理暂存文件与 TTS 产物；并将普通 RPC 请求（`activeMcpRequests`）与 SSE 监听连接（`activeSseListeners`，同时统计 `GET <mcp-path>` SSE 流与 `POST` `mcp-method: subscriptions/listen` SSE 响应）分开统计并发。

## HTTP 请求与中间件流水线

```mermaid
flowchart TD
    Req["入站 HTTP 请求（node:http, maxHeadersCount=100）"] --> ReqId["分配 request_id（X-Request-Id 或 8 位十六进制）"]
    ReqId --> HostCheck{"Host 请求头允许？（GET/HEAD /health、/ready 跳过）"}
    HostCheck -->|"否"| R403H["403 Forbidden（reason=host）"]
    HostCheck -->|"是"| OriginCheck{"Origin 请求头允许？"}
    OriginCheck -->|"否"| R403O["403 Forbidden（reason=origin）"]
    OriginCheck -->|"是"| Options{"方法为 OPTIONS？"}
    Options -->|"是"| R204["204 CORS 预检（未知路由返回 404）"]
    Options -->|"否"| Route{"路由分发"}
    Route --> Health["/health -> 200 ok（忽略存储后端）"]
    Route --> Ready["/ready -> ping() 200 或 503"]
    Route --> Metrics["/metrics -> 指标鉴权，text/plain v0.0.4"]
    Route --> Artifacts["/mcp/artifacts* -> 鉴权 + owner_hash + ArtifactBackend"]
    Route --> Mcp["/mcp -> 鉴权 + 并发控制 + McpServer"]
    Route --> Unmatched["404 Not Found"]
    Mcp --> Tools["15 个工具 + 4 份 SEP-2640 Skills"]
    Tools --> Upstream["DeepSeekClient / DNS 固定拉取 + 密钥脱敏"]
    Health --> Headers["附加 nosniff、no-store、Vary: Origin + 日志与指标"]
    Ready --> Headers
    Metrics --> Headers
    Artifacts --> Headers
    Upstream --> Headers
    Unmatched --> Headers
```

## 协议感知的推理路由

4 个推理工具全部固定使用 `stream: false`，并根据请求内容自动选择上游端点与请求头：

| 工具名 | 上游端点 | 自动协议行为 |
| --- | --- | --- |
| `deepseek_create_chat_completion` | `POST /chat/completions` | 当任意 `assistant` 消息设置 `prefix: true` 或任意函数工具设置 `strict: true` 时，自动路由到 `POST /beta/chat/completions`。 |
| `deepseek_create_response` | `POST /responses` | 无状态 OpenAI Responses 格式（`input` 与 `instructions` 至少传一个）。 |
| `deepseek_create_message` | `POST /anthropic/v1/messages` | 当任意 `image` 或 `document` 块（含嵌套在 `tool_result.content` 中）使用 `source.type: "file"` 时，自动附加 `anthropic-beta: files-api-2025-04-14`。 |
| `deepseek_create_completion` | `POST /beta/completions` | Fill-in-the-Middle（FIM）Beta 端点；强制 `echo` 与 `suffix`、`logprobs` 互斥。 |

## 产物后端架构

`createArtifactBackend()` 在单进程与多副本部署下暴露统一的 `ArtifactBackend` 接口：

```mermaid
flowchart LR
    API["HTTP /artifacts 与 TTS / OCR / ASR / Search"] --> Iface["ArtifactBackend（put / get / delete / stats / ping / close）"]
    Iface --> Mem["memory（ArtifactStore，进程内存）"]
    Iface --> Red["redis（分块，原生 TTL，Lua 配额）"]
    Iface --> Pg["postgres（BYTEA 分块，事务锁与 Advisory Lock）"]
    Iface --> Hyb["hybrid（权威存储 + 容错热缓存）"]
    Hyb -->|"权威读写（全尺寸）"| Pg
    Hyb -->|"热缓存（<= cacheMaxItemBytes）"| Red
```

- 在 `hybrid` 模式下，PostgreSQL 负责权威存储、配额核算与删除；Redis 加速 `MCP_HTTP_ARTIFACT_CACHE_MAX_ITEM_BYTES`（默认 `4 MiB`；设为 `0` 关闭缓存）以内条目的读取，并在缓存故障时自动降级回源 PostgreSQL。

## SSRF 安全拉取与密钥脱敏流水线

- **远程拉取流水线（`src/utils/remote-fetch.ts`）**：`validateHttpUrl()`（HTTP/HTTPS、无凭据、`<= 8,192` 字符）→ 端口校验（`80`/`443`）→ 主机名与 DNS 解析（拦截私网/保留 IPv4 与 IPv6）→ 自定义 socket `lookup` 在独立非复用 `proxyEnv: {}` Agent 上固定公网 IP → 最多 `5` 次逐跳复检的重定向 → `256 MiB` 全局在途上限与流式体积/魔数校验 → 截断检测。
- **密钥脱敏流水线（`src/logger.ts`、`src/utils/results.ts`、`src/index.ts`、`src/http.ts`）**：所有已配置的服务端密钥（及 HTTP 模式下单次请求的客户端密钥）按长度降序归一化，并在写入日志、启动错误或 MCP `isError` 响应前替换为 `[REDACTED]`；结构化日志额外屏蔽 7 个敏感键名。各层精确覆盖范围见[安全说明](security.md)。

---

← 上一篇：[常见问题](troubleshooting.md) | 下一篇：[文档首页](README.md) →
