# 常见问题

[文档首页](README.md) · [English](../troubleshooting.md) · [← 仓库 README](../../README_zh.md)

`stdio` 与 Streamable HTTP 模式的常见故障现象与排查方法。

## 服务能连接并列出工具，但调用时提示缺少 API Key？

`DEEPSEEK_API_KEY` 采用延迟校验策略，以便客户端在配置密钥前就能获取 `tools/list`。请在客户端配置的 `env`（或 `environment` / `[mcp_servers.deepseek-tools.env]`）中设置 `DEEPSEEK_API_KEY` 后重启服务。

## 为什么 OCR 或 Files API 文档上传在 HTTP 200 时仍报错，或超时后任务仍在运行？

DeepSeek 的 OCR 接口可能先输出保活换行符，随后在 HTTP 200 的 `{ "error": ... }` 响应体中返回识别启动后的错误；本服务会自动解析并以 `isError: true` 返回且标注是否可重试。无论是 OCR 还是文档解析上传，客户端断开连接或超时都**不会**取消服务端任务。

## TTS 生成的音频保存在哪里？为什么没有返回内联 `audio` 块？

未传 `output_path` 时，音频会原子写入 `DEEPSEEK_TTS_OUTPUT_DIR`（POSIX 默认 `<os.tmpdir()>/deepseek-tools-mcp-tts-<uid>`，使用 `0700` 目录 / `0600` 文件权限；Windows 默认 `<os.tmpdir()>/deepseek-tools-mcp-tts`）下的唯一文件。默认的 `return_audio: "auto"` 仅在文件大小不超过 `DEEPSEEK_TTS_MAX_INLINE_BYTES`（默认 `1 MiB`）时附带内联 Base64 音频；如需强制返回，请传入 `return_audio: "always"` 或调高该阈值。

## 传入 Base64 上传或以图搜图时前置校验失败？

请传入**不含** `data:<mime>;base64,` 前缀的纯标准 Base64 字符串。使用 `file_base64` 上传文件（Files API、OCR 或 ASR）时，还必须同时提供不含路径分隔符的纯 `filename`（Files API、OCR 与 ASR 均限制最大 512 UTF-8 字节）。

## 为什么不支持 `stream: true` 和 TTS WebSocket 流式输出？

MCP 工具调用属于单次请求/响应模式，因此推理类工具固定使用 `stream: false`。TTS 目前仅封装 HTTP 流式接口（`POST /v1/tools/tts`），不包含 WebSocket 流式接口（`wss://api.deepseek.com/v1/tools/tts`）。

## HTTP 请求返回 `401 Unauthorized` 或 `403 Forbidden`？

请先查看 `http.request.rejected` 日志中的 `reason` 字段：

- **`reason=auth`（`401`）**：
  - 未配置 `MCP_HTTP_AUTH_TOKEN` 时，通过 `Authorization: Bearer <DEEPSEEK_API_KEY>` 或 `X-DeepSeek-API-Key: <DEEPSEEK_API_KEY>` 传入 DeepSeek API Key。
  - 配置了 `MCP_HTTP_AUTH_TOKEN` 时，客户端必须在每次请求中**同时发送两个请求头**：`Authorization: Bearer <MCP_HTTP_AUTH_TOKEN>` **和** `X-DeepSeek-API-Key: <DEEPSEEK_API_KEY>`。
- **`reason=metrics_auth`（`401`）**：非回环监听时，`/metrics` 要求 `MCP_HTTP_METRICS_AUTH_TOKEN`（未配置时自动回退要求 `MCP_HTTP_AUTH_TOKEN`）。
- **`reason=host`（`403`）**：`Host` 请求头主机名不在允许列表中。回环环境建议直接使用 `http://127.0.0.1:3000/mcp`（或在 `MCP_HTTP_ALLOWED_HOSTS` 中加入主机名，不含协议与端口，IPv6 字面量加方括号如 `[::1]`）。
- **`reason=origin`（`403`）**：浏览器端客户端来源主机名需加入 `MCP_HTTP_ALLOWED_ORIGINS`（非回环监听时默认从 `MCP_HTTP_PUBLIC_URL` 与 `MCP_HTTP_ALLOWED_HOSTS` 推导）。

## 下载或删除产物时返回 `404` 还是 `503`？

- **`404 Not Found`**：`artifact_id` 不存在、已过期（`MCP_HTTP_ARTIFACT_TTL_SECONDS`，默认 `600` 秒）、因配额被淘汰（`MAX_OWNER_BYTES` / `MAX_TOTAL_BYTES`），或归属其他 API Key（`owner_hash` 不匹配；更换 HMAC 密钥但未配置 `MCP_HTTP_ARTIFACT_HMAC_SECRET_PREVIOUS` 也会导致此问题）。
- **`503 Service Unavailable`**（附带 `Retry-After: 1`）：配置的产物后端（`redis`、`postgres` 或 `hybrid` 的主 PG）不可达或报错，或触发并发/聚合在途上传上限（`min(256 MiB, max(maxTotalBytes, maxItemBytes) + 64 KiB)`，默认 `128 MiB + 64 KiB`）。请检查 `GET /ready` 与 `artifact.backend.error` 日志。

## 启用多副本产物扩容时启动失败？

常见启动校验错误如下：

- **HMAC 密钥缺失或过短**：非 `memory` 后端必须配置至少 `32` UTF-8 字节的 `MCP_HTTP_ARTIFACT_HMAC_SECRET`（若设置了 `MCP_HTTP_ARTIFACT_HMAC_SECRET_PREVIOUS`，也须 `>= 32` 字节）。
- **缺少可选依赖**：未安装 `ioredis`（`redis`/`hybrid`）或 `pg`（`postgres`/`hybrid`）。请执行 `npm install ioredis` 或 `npm install pg`。
- **连接 URL 协议非法**：`MCP_HTTP_REDIS_URL` 必须使用 `redis:` 或 `rediss:`；`MCP_HTTP_PG_URL` 必须使用 `postgres:` 或 `postgresql:`。
- **PostgreSQL 标识符非法**：`MCP_HTTP_PG_SCHEMA` 须匹配 `/^[a-z_][a-z0-9_]*$/`（最长 `63` 字符）；`MCP_HTTP_PG_TABLE_PREFIX` 须匹配 `/^[a-z_][a-z0-9_]*$/i`（最长 `32` 字符）。
- **未执行手动建表**：`MCP_HTTP_PG_AUTO_MIGRATE=false` 时，请在启动前先执行[多副本水平扩容](scaling.md#手动-postgresql-迁移-sql)中的 DDL。

## `/health` 返回 `200`，但 `/ready` 在 `200` 与 `503` 之间抖动？

`/health` 为存活探针，按设计不检查 Redis 或 PostgreSQL；而 `/ready` 会执行 `artifactStore.ping()`（2 秒超时）。状态抖动通常意味着后端延迟尖峰、连接池耗尽（`MCP_HTTP_PG_POOL_MAX`）、网络波动或 Redis/PG 重启。请查看 `server.readiness.failed` 告警日志及[可观测性](observability.md)中的 `deepseek_mcp_artifact_op_duration_seconds` 指标。

## 为什么搭配联网工具时强制 `tool_choice` 会报错，或返回的 `content` 为空？

只要声明了 `deepseek_web_search` 或 `deepseek_read_url`，DeepSeek 在**思考与非思考模式下**都会拒绝强制 `tool_choice`（`"required"`、`"any"` 或指定具体函数/工具）；请始终使用 `tool_choice: "auto"` 或 `"none"`。开启思考模式或联网工具时，由于思考 token 计入输出上限，请预留充足的 `max_tokens` / `max_output_tokens`（如 `>= 1,024`），避免因 `finish_reason: "length"` 导致可见 `content` 为空。

## 为什么以图搜图报错 `unable to fetch image from 'image.url'`，或 `file_url` 报错 `ECONNRESET` / `404`？

第三方图床常有防盗链或反爬拦截，外部文件链接也可能出现连接重置（`ECONNRESET`）或 `404`。瞬态网络错误可重试一次；若仍失败，请回退到 `image_base64` / `file_base64`、`artifact_id`（HTTP）或 `image_path` / `file_path`（`stdio`）。

## HTTP 模式下工具调用拒绝了 `file_path`、`image_path`、`output_path` 或 `overwrite`？

Streamable HTTP 模式下，`deepseek_create_file`、`deepseek_ocr`、`deepseek_asr`、`deepseek_search` 与 `deepseek_tts` 使用 `z.strictObject` 包裹输入 Schema，有意禁用了本地路径参数（当 `MCP_HTTP_ALLOW_REMOTE_FILE_URLS=false` 时也会禁用 `file_url`；当 `MCP_HTTP_ARTIFACTS_ENABLED=false` 时会禁用 `artifact_id` 与 `return_audio: "artifact_only"`）。请改用 `POST <mcp-path>/artifacts` 预上传（传 `artifact_id`）、公网 `file_url` 或纯 Base64（`*_base64`）。详见[大文件传输与临时产物](binary-and-artifacts.md)。

---

← 上一篇：[安全说明](security.md) | 下一篇：[架构说明](architecture.md) →
