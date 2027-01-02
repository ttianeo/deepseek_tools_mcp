# 配置项参考

[文档首页](README.md) · [English](../configuration.md) · [← 仓库 README](../../README.md)

`deepseek-tools-mcp` 支持的全部 15 个 CLI 参数与 51 个环境变量完整参考。

> [!NOTE]
> **优先级与解析规则：**
> - CLI 参数优先级高于环境变量；未配置时回退至默认值。
> - 带值 CLI 参数同时支持 `--flag value` 与 `--flag=value` 语法。
> - 整数型环境变量仅接受非负十进制数字（`^\d+$`）；浮点数、负数或多余字符会在启动阶段直接报错。
> - 布尔型环境变量接受 `"true"`、`"false"`、`"1"` 或 `"0"`（不区分大小写）。

## CLI 参数

`parseCliArgs`（`src/config.ts`）支持的全部 15 个 CLI 参数：

| 参数 | 取值 / 语法 | 覆盖的环境变量 | 说明 |
| --- | --- | --- | --- |
| `-h`, `--help` | — | — | 打印使用说明并退出。 |
| `--transport` | `stdio \| http \| streamable-http` | `MCP_TRANSPORT` | 选择传输模式（`streamable-http` 为 `http` 的别名）。 |
| `--stdio` | — | `MCP_TRANSPORT` | `--transport stdio` 的简写。 |
| `--http` | — | `MCP_TRANSPORT` | `--transport http` 的简写。 |
| `--host` | `<hostname>` | `MCP_HTTP_HOST` | Streamable HTTP 监听主机（不可为空）。 |
| `--port` | `0–65535` | `MCP_HTTP_PORT` | Streamable HTTP 监听端口（传 `0` 自动分配随机端口）。 |
| `--path` | `<pathname>` | `MCP_HTTP_PATH` | Streamable HTTP 端点路径（禁止空白字符、查询参数与锚点；缺失前导 `/` 时自动补齐，自动去除末尾斜杠）。 |
| `--public-url` | `<http/https URL>` | `MCP_HTTP_PUBLIC_URL` | MCP 端点的公网基础 URL（禁止凭据、查询参数与锚点，自动去除末尾斜杠）。 |
| `--artifacts` | — | `MCP_HTTP_ARTIFACTS_ENABLED` | 启用 HTTP 临时产物端点与工具 `artifact_id` 支持。 |
| `--no-artifacts` | — | `MCP_HTTP_ARTIFACTS_ENABLED` | 禁用 HTTP 临时产物端点与工具 `artifact_id` 支持。 |
| `--log-level` | `debug \| info \| warn \| error \| silent` | `MCP_HTTP_LOG_LEVEL` | Streamable HTTP 模式控制台日志级别。 |
| `--log-format` | `text \| json` | `MCP_HTTP_LOG_FORMAT` | Streamable HTTP 模式控制台日志格式（输出至 `stderr`）。 |
| `--metrics` | — | `MCP_HTTP_METRICS_ENABLED` | 启用 Prometheus 指标端点。 |
| `--no-metrics` | — | `MCP_HTTP_METRICS_ENABLED` | 禁用 Prometheus 指标端点。 |
| `--metrics-path` | `<pathname>` | `MCP_HTTP_METRICS_PATH` | Prometheus 指标端点路径。 |

## 环境变量

### 核心与超时（12）

| 环境变量 | 必填 | 默认值 | 约束 / 说明 |
| --- | --- | --- | --- |
| `DEEPSEEK_API_KEY` | 是（`stdio` 调用时） | — | `stdio` 模式 Bearer API Key（延迟校验，确保 `tools/list` 可用）。**HTTP 模式忽略**，由客户端按请求传入。 |
| `DEEPSEEK_BASE_URL` | 否 | `https://api.deepseek.com` | API 基础地址（`http://` 或 `https://`；禁止凭据、查询参数与锚点；自动去除末尾斜杠）。 |
| `DEEPSEEK_TIMEOUT_MS` | 否 | `60000` | `models`、`balance`、文件 CRUD、`search`、`fetch` 及 `file_url` 拉取超时（毫秒，`1–2147483647`）。 |
| `DEEPSEEK_INFERENCE_TIMEOUT_MS` | 否 | `300000` | `create_chat_completion`、`create_response`、`create_message`、`create_completion` 超时（毫秒，`1–2147483647`）。 |
| `DEEPSEEK_FILES_TIMEOUT_MS` | 否 | `210000` | `deepseek_create_file` 上传与文档同步解析超时（毫秒，`1–2147483647`）。 |
| `DEEPSEEK_OCR_TIMEOUT_MS` | 否 | `210000` | `ocr` 请求超时（毫秒，`1–2147483647`，略高于服务端 180s 限制）。 |
| `DEEPSEEK_TTS_TIMEOUT_MS` | 否 | `180000` | `tts` HTTP 流式请求超时（毫秒，`1–2147483647`）。 |
| `DEEPSEEK_ASR_TIMEOUT_MS` | 否 | `180000` | `asr` 上传与识别超时（毫秒，`1–2147483647`）。 |
| `DEEPSEEK_TTS_OUTPUT_DIR` | 否 | POSIX：`<tmp>/deepseek-tools-mcp-tts-<uid>`；Windows：`<tmp>/deepseek-tools-mcp-tts` | `stdio` 模式下 `deepseek_tts` 默认输出目录（POSIX 权限 `0700`/`0600`）。 |
| `DEEPSEEK_TTS_MAX_BYTES` | 否 | `67108864`（64 MiB） | `stdio` 模式下 `deepseek_tts` 写入磁盘的最大音频字节数（`>= 1`）。 |
| `DEEPSEEK_TTS_MAX_INLINE_BYTES` | 否 | `1048576`（1 MiB） | `stdio` 模式下 `return_audio: "auto"` 内联 Base64 阈值（`>= 0`；HTTP 用 `MCP_HTTP_MAX_TTS_BYTES`）。 |
| `DEEPSEEK_ALLOWED_LOCAL_DIRS` | 否 | — | 路径分隔符（Windows `;` / POSIX `:`）白名单，限制 `stdio` 的 `file_path`、`image_path`、`output_path`（`realpath` 校验）。 |

### 传输选择（1）

| 环境变量 | 必填 | 默认值 | 约束 / 说明 |
| --- | --- | --- | --- |
| `MCP_TRANSPORT` | 否 | `stdio` | 传输模式：`stdio` 或 `http`（别名 `streamable-http`），可被 `--transport` / `--http` / `--stdio` 覆盖。 |

### HTTP 核心、安全与限流（14）

| 环境变量 | 必填 | 默认值 | 约束 / 说明 |
| --- | --- | --- | --- |
| `MCP_HTTP_HOST` | 否 | `127.0.0.1` | Streamable HTTP 监听主机，可被 `--host` 覆盖。 |
| `MCP_HTTP_PORT` | 否 | `3000` | Streamable HTTP 监听端口（`0–65535`；传 `0` 自动分配随机端口），可被 `--port` 覆盖。 |
| `MCP_HTTP_PATH` | 否 | `/mcp` | Streamable HTTP 端点路径（禁止空白字符、`?`、`#`），可被 `--path` 覆盖。 |
| `MCP_HTTP_PUBLIC_URL` | 否 | — | 公网 MCP 端点基础 URL（`http://` 或 `https://`，无凭据/查询/锚点），用于生成产物 `download_url`。可被 `--public-url` 覆盖。 |
| `MCP_HTTP_ALLOWED_HOSTS` | 否 | 回环：localhost + 绑定主机；非回环：禁用（`undefined`） | 逗号分隔的允许 `Host` 主机名（不含协议/端口；IPv6 须加方括号如 `[::1]`），用于 DNS 重绑定防护。 |
| `MCP_HTTP_ALLOWED_ORIGINS` | 否 | 回环：localhost + 绑定主机；非回环：自动推导（见下说明） | 逗号分隔的允许 `Origin` 主机名（不含协议/端口；IPv6 须加方括号），启用 CORS 预检。 |
| `MCP_HTTP_AUTH_TOKEN` | 非回环必填* | — | 可选的网关鉴权令牌，保护 `<mcp-path>`、`<mcp-path>/artifacts/*` 及非回环 `/metrics`（见下说明）。 |
| `MCP_HTTP_ALLOW_INSECURE_NON_LOOPBACK` | 否 | `false` | 显式放行（`true`/`1`）：允许非回环地址无 `MCP_HTTP_AUTH_TOKEN` 启动（仅靠 `ALLOWED_HOSTS` 无法鉴权）。 |
| `MCP_HTTP_MAX_BODY_BYTES` | 否 | `4194304`（4 MiB） | MCP 端点允许的最大 JSON-RPC POST 请求体字节数（`>= 1`）。 |
| `MCP_HTTP_HEADERS_TIMEOUT_MS` | 否 | `66000`（66 秒） | 请求头超时（毫秒，`1–2147483647`），同时限定 `keepAliveTimeout`（`min(65000, max(1000, headersTimeoutMs - 1000))`）。 |
| `MCP_HTTP_BODY_TIMEOUT_MS` | 否 | `30000`（30 秒） | 请求体空闲超时（毫秒，`1–2147483647`，收到数据块重置），防御慢速上传。 |
| `MCP_HTTP_MAX_TTS_BYTES` | 否 | `16777216`（16 MiB） | HTTP 模式下 TTS 在进程内存缓冲的最大字节数（`>= 1`，不写本地磁盘），之后写入产物后端。 |
| `MCP_HTTP_MAX_CONCURRENT_REQUESTS` | 否 | `100` | 最大并发请求数（`>= 0`；`0` 关闭）。RPC 与 SSE 监听器分开计数（见下说明）。 |
| `MCP_HTTP_ALLOW_REMOTE_FILE_URLS` | 否 | `true` | 是否允许 HTTP 模式下带 SSRF 防护的 `file_url` 拉取（`true`/`false`/`1`/`0`）；`false` 时由 `z.strictObject` 拒绝。 |

关于 HTTP 安全与并发行为的补充说明：
- **`MCP_HTTP_ALLOWED_ORIGINS` 自动推导：** 非回环监听且未显式配置时，允许的来源主机名自动由 `MCP_HTTP_PUBLIC_URL` 与 `MCP_HTTP_ALLOWED_HOSTS` 推导。
- **`MCP_HTTP_AUTH_TOKEN` 双请求头鉴权：** 非回环监听且未开启 `MCP_HTTP_ALLOW_INSECURE_NON_LOOPBACK=true` 时必填，同时保护 `<mcp-path>`、`<mcp-path>/artifacts/*` 及非回环 `/metrics`（未设置 `MCP_HTTP_METRICS_AUTH_TOKEN` 时）。客户端须同时发送 `Authorization: Bearer <MCP_HTTP_AUTH_TOKEN>`（绝不转发给 DeepSeek）与 `X-DeepSeek-API-Key: <DEEPSEEK_API_KEY>`。
- **独立并发池（`MCP_HTTP_MAX_CONCURRENT_REQUESTS`）：** 短连接 RPC/产物请求（`activeMcpRequests`）与长连接 SSE 流（`activeSseListeners`，同时统计 `GET <mcp-path>` SSE 流与 `POST` `mcp-method: subscriptions/listen` SSE 响应）分开计数，避免长连接订阅饿死工具调用。`/health`、`/ready` 与 `/metrics` 不受限。

### HTTP 临时产物与扩容后端（19）

| 环境变量 | 必填 | 默认值 | 约束 / 说明 |
| --- | --- | --- | --- |
| `MCP_HTTP_ARTIFACTS_ENABLED` | 否 | `true` | 是否启用临时产物端点（`POST/GET/HEAD/DELETE <mcp-path>/artifacts`）及工具 `artifact_id` / `return_audio: "artifact_only"` 支持，可被 `--artifacts` / `--no-artifacts` 覆盖。 |
| `MCP_HTTP_ARTIFACT_STORE` | 否 | `memory` | 存储后端：`memory`、`redis`、`postgres` 或 `hybrid`（PostgreSQL 权威存储 + Redis 热缓存），不区分大小写。 |
| `MCP_HTTP_ARTIFACT_HMAC_SECRET` | 非 `memory`* | — | 当 `MCP_HTTP_ARTIFACTS_ENABLED=true` 且 `MCP_HTTP_ARTIFACT_STORE` 不为 `memory` 时必填。长度至少 `32` UTF-8 字节，所有副本须保持一致。 |
| `MCP_HTTP_ARTIFACT_HMAC_SECRET_PREVIOUS` | 否 | — | 可选的旧版 HMAC 密钥（配置时至少 `32` UTF-8 字节），用于零停机密钥轮换过渡期。 |
| `MCP_HTTP_ARTIFACT_TTL_SECONDS` | 否 | `600`（10 分钟） | 临时产物存活秒数（`1–2147483`，受 Node.js 32 位定时器上限约束），过期自动清理。 |
| `MCP_HTTP_ARTIFACT_MAX_TOTAL_BYTES` | 否 | `134217728`（128 MiB） | 全部临时产物的合计容量上限（字节，`>= 1`；超限时优先淘汰当前请求方自身最旧的条目）。 |
| `MCP_HTTP_ARTIFACT_MAX_OWNER_BYTES` | 否 | `min(maxTotalBytes, max(maxItemBytes, floor(maxTotalBytes / 2)))` | 可选的单调用方（按调用方隔离）容量配额（字节，`>= 1`），用于防止跨租户抢占驱逐 DoS。 |
| `MCP_HTTP_ARTIFACT_MAX_ITEM_BYTES` | 否 | `104857600`（100 MiB） | 单个上传或 TTS 临时产物的最大字节数（`>= 1`）。 |
| `MCP_HTTP_ARTIFACT_CHUNK_BYTES` | 否 | `4194304`（4 MiB） | 写入 Redis 分块键或 PostgreSQL 分块表时的分块字节数（`1024–67108864`，即 1 KiB–64 MiB）。 |
| `MCP_HTTP_ARTIFACT_CACHE_MAX_ITEM_BYTES` | 否 | `4194304`（4 MiB） | `hybrid` 模式下允许进入 Redis 热缓存的最大单个产物字节数（`>= 0`）。设为 `0` 可关闭热缓存。 |
| `MCP_HTTP_ARTIFACT_SWEEP_INTERVAL_MS` | 否 | `30000`（30 秒） | 后台过期临时产物定期清理间隔（毫秒，`0–2147483647`；设为 `0` 关闭定期清理）。 |
| `MCP_HTTP_REDIS_URL` | `redis` / `hybrid`* | — | 当 `MCP_HTTP_ARTIFACTS_ENABLED=true` 且 `MCP_HTTP_ARTIFACT_STORE` 为 `redis` 或 `hybrid` 时必填。仅允许 `redis:` 或 `rediss:` 协议。 |
| `MCP_HTTP_REDIS_KEY_PREFIX` | 否 | `deepseek-mcp:art:` | Redis 存储键前缀。若未同时包含 `{` 与 `}`，会自动包裹 `{...}` Hash Tag（如 `{deepseek-mcp:art:}`）以兼容 Redis Cluster。 |
| `MCP_HTTP_PG_URL` | `postgres` / `hybrid`* | — | 当 `MCP_HTTP_ARTIFACTS_ENABLED=true` 且 `MCP_HTTP_ARTIFACT_STORE` 为 `postgres` 或 `hybrid` 时必填。仅允许 `postgres:` 或 `postgresql:` 协议。 |
| `MCP_HTTP_PG_SCHEMA` | 否 | `public` | PostgreSQL Schema 名称，须匹配 `/^[a-z_][a-z0-9_]*$/`（最长 `63` 字符）。 |
| `MCP_HTTP_PG_TABLE_PREFIX` | 否 | `deepseek_mcp_` | PostgreSQL 表名前缀，须匹配 `/^[a-z_][a-z0-9_]*$/i`（最长 `32` 字符，自动转小写）。 |
| `MCP_HTTP_PG_UNLOGGED` | 否 | `true` | 是否以 `UNLOGGED` 方式建表以提升写入吞吐。设为 `false` 可启用崩溃恢复保留（`LOGGED` 表）。 |
| `MCP_HTTP_PG_AUTO_MIGRATE` | 否 | `true` | 启动时是否自动执行建表迁移。设为 `false` 时请提前手动执行[多副本水平扩容](scaling.md)中的迁移 SQL。 |
| `MCP_HTTP_PG_POOL_MAX` | 否 | `10` | PostgreSQL 连接池最大连接数（`1–200`）。 |

*\*条件必填项仅在 HTTP 模式且 `MCP_HTTP_ARTIFACTS_ENABLED=true` 时生效（`MCP_HTTP_AUTH_TOKEN` 仅在非回环监听且未开启 `MCP_HTTP_ALLOW_INSECURE_NON_LOOPBACK=true` 时必填）。*

### 可观测性（5）

| 环境变量 | 必填 | 默认值 | 约束 / 说明 |
| --- | --- | --- | --- |
| `MCP_HTTP_LOG_LEVEL` | 否 | `info` | HTTP 模式控制台日志级别：`debug`、`info`、`warn`、`error` 或 `silent`，可被 `--log-level` 覆盖。 |
| `MCP_HTTP_LOG_FORMAT` | 否 | `text` | HTTP 模式控制台日志格式：`text` 或 `json`（NDJSON，输出至 `stderr`），可被 `--log-format` 覆盖。 |
| `MCP_HTTP_METRICS_ENABLED` | 否 | `true` | 是否启用 Prometheus 指标端点（`true`/`false`/`1`/`0`），可被 `--metrics` 或 `--no-metrics` 覆盖。 |
| `MCP_HTTP_METRICS_PATH` | 否 | `/metrics` | Prometheus 指标路径（不可与 `MCP_HTTP_PATH`、`/health`、`/ready` 或产物前缀冲突）。可被 `--metrics-path` 覆盖。 |
| `MCP_HTTP_METRICS_AUTH_TOKEN` | 否 | — | 可选的静态 Bearer Token，专门用于保护 Prometheus 指标端点（非回环监听且未配置时回退使用 `MCP_HTTP_AUTH_TOKEN`）。 |

## 企业代理

> [!NOTE]
> **企业代理说明（`HTTP_PROXY` / `HTTPS_PROXY`）：** Node.js 22+ 原生 `fetch` 默认忽略代理环境变量。在 Node `>= 22.21` / `24` 环境下，如需让出站 DeepSeek API 请求走企业代理，请设置 `NODE_USE_ENV_PROXY=1` 并配置 `HTTPS_PROXY` / `HTTP_PROXY`。服务端 `file_url` 远程拉取会主动绕过代理环境变量（`proxyEnv: {}`），以确保 DNS 固定与 SSRF 防护不会被代理绕过。

## `mcpServers` 覆盖示例

在 `mcpServers`（`stdio` 模式）中覆盖可选默认值示例：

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

← 上一篇：[工具参考](tools-reference.md) | 下一篇：[多副本水平扩容](scaling.md) →
