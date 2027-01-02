# 二进制传输与临时产物

[文档首页](README.md) · [English](../binary-and-artifacts.md) · [← 仓库 README](../../README.md)

为确保远程部署与服务端本地文件系统隔离并避免 JSON/Base64 膨胀，`stdio` 与 Streamable HTTP 对二进制输入（文档、图片、音频）与 TTS 输出采用不同的传输策略。

## `stdio` 与 Streamable HTTP 二进制模式对比

| 维度 | `stdio` 模式（本地） | Streamable HTTP 模式（远程 / 共享） |
| --- | --- | --- |
| 本地输入路径（`file_path`、`image_path`） | 可用（可通过 `DEEPSEEK_ALLOWED_LOCAL_DIRS` 限制目录） | **已禁用**（严格 Schema 校验拒绝） |
| 本地 TTS 输出（`output_path`、`overwrite`） | 可用（临时文件原子重命名；默认 `overwrite: false`） | **已禁用**（严格 Schema 校验拒绝） |
| 远程 `file_url` | 可用，内置 SSRF 防护 | 可用，内置 SSRF 防护（通过 `MCP_HTTP_ALLOW_REMOTE_FILE_URLS` 开关） |
| 内联 `*_base64` | 纯标准 Base64（禁止 `data:` 前缀） | 纯标准 Base64，实际受 `MCP_HTTP_MAX_BODY_BYTES`（默认 `4 MiB`，约 `3 MiB` 原始数据）与模型上下文限制 |
| `artifact_id` | 不适用 | `MCP_HTTP_ARTIFACTS_ENABLED=true`（默认）时可用 |
| TTS 容量上限 | `DEEPSEEK_TTS_MAX_BYTES`（默认磁盘 `64 MiB`） | `MCP_HTTP_MAX_TTS_BYTES`（默认内存 `16 MiB`，不落盘） |
| TTS `destructiveHint` 标注 | `true` | `false`（`readOnlyHint: true`） |

在 Streamable HTTP 模式下，`deepseek_create_file`、`deepseek_ocr`、`deepseek_asr`、`deepseek_search` 与 `deepseek_tts` 使用严格的 `z.strictObject` Schema，直接拒绝已禁用的参数（如 `file_path`、`image_path`、`output_path`、`overwrite`，以及被关闭时的 `file_url` 或 `artifact_id`）。

## 带 SSRF 防护的 `file_url` 拉取模式

向 `deepseek_create_file`、`deepseek_ocr` 或 `deepseek_asr` 传入 `file_url` 时，服务端会先安全拉取远程资源再上传至 DeepSeek：

- **默认开启**：HTTP 模式可通过 `MCP_HTTP_ALLOW_REMOTE_FILE_URLS=false` 关闭。
- **协议与端口限制**：仅允许 `http://` 与 `https://` 的 `80`/`443` 端口，最长 `8,192` 字符，禁止内嵌用户名/密码凭据。
- **DNS 固定与重定向复检**：连接前预解析 DNS，使用固定到已校验 IP 且 `proxyEnv: {}` 的非池化 Agent（刻意绕过 `HTTP_PROXY`/`HTTPS_PROXY` 防止代理绕过 SSRF 防护），并逐跳复检最多 **`MAX_REDIRECTS = 5`** 次重定向。
- **拦截目标**：拒绝 `.localhost`、`.local`、`.internal` 主机名，以及私网、回环、链路本地、云元数据、CGNAT、NAT64、Teredo、6to4、ULA 与保留/文档用 IPv4/IPv6 网段。
- **全局并发内存上限**：所有并发 `file_url` 拉取在途总字节上限为 **`256 MiB`**。

## 可插拔产物存储后端概览

HTTP 临时产物 API（`<mcp-path>/artifacts`）通过 `MCP_HTTP_ARTIFACT_STORE` 支持四种存储后端：

| 后端 | 持久性 | 适用场景 |
| --- | --- | --- |
| `memory` *（默认）* | 进程内存（超限时优先淘汰当前调用方最旧条目） | 单实例本地或开发部署 |
| `redis` | 共享 Redis（TTL 管理，支持集群 `{prefix}` Hash Tag） | 多副本共享短期临时产物 |
| `postgres` | 共享 PostgreSQL（分块存储，支持可选 `UNLOGGED` 表） | 大体量共享产物，避免占用过高 Redis 内存 |
| `hybrid` | Redis 热缓存 + PostgreSQL 权威存储 | 需要高频低延迟读取与较大容量的多副本部署 |

所有临时产物均**按调用方隔离**（基于客户端 DeepSeek API Key 生成 `owner_hash`；非 `memory` 后端使用 `MCP_HTTP_ARTIFACT_HMAC_SECRET` 计算 HMAC-SHA256）。不同调用方无法互相下载或删除对方的 `artifact_id`。后端配置、HMAC 密钥轮换与 PostgreSQL 建表 SQL 见[多副本水平扩容](scaling.md)，全部 `MCP_HTTP_ARTIFACT_*` 参数见[配置项参考](configuration.md)。

## HTTP 临时产物 API 契约

所有临时产物端点与 `<mcp-path>` 使用相同的鉴权请求头：
- 若服务端配置了 `MCP_HTTP_AUTH_TOKEN`，需传 `Authorization: Bearer <token>`
- 客户端 DeepSeek API Key 通过 `X-DeepSeek-API-Key` 传入（未配置网关鉴权令牌时也可用 `Authorization: Bearer`）

### 上传临时产物：`POST <mcp-path>/artifacts`

支持两种上传格式（单文件上限 `MCP_HTTP_ARTIFACT_MAX_ITEM_BYTES`，默认 `100 MiB`；全局在途上传内存上限为 `min(256 MiB, max(maxTotalBytes, maxItemBytes) + 64 KiB)`，默认配置下为 `128 MiB + 64 KiB`）：

1. **`multipart/form-data`**：包含 `file` 字段（可选 `filename` 字段覆盖文件名）。
2. **原始二进制请求体**：直接发送字节流，并通过 `X-Filename` 请求头或 `?filename=<name>` 查询参数提供纯文件名。

```bash
# Multipart 上传
curl -X POST http://127.0.0.1:3000/mcp/artifacts \
  -H "Authorization: Bearer your-deepseek-api-key" \
  -F "file=@./paper.pdf"

# 原始二进制上传
curl -X POST "http://127.0.0.1:3000/mcp/artifacts?filename=paper.pdf" \
  -H "Authorization: Bearer your-deepseek-api-key" \
  -H "Content-Type: application/pdf" \
  --data-binary @./paper.pdf
```

**成功响应（`201 Created`）：**

```json
{
  "artifact_id": "art_example123",
  "filename": "paper.pdf",
  "mime_type": "application/pdf",
  "byte_length": 245760,
  "created_at": 1735689600,
  "expires_at": 1735690200,
  "download_path": "/mcp/artifacts/art_example123",
  "download_url": "https://mcp.example.com/mcp/artifacts/art_example123"
}
```

| 字段 | 说明 |
| --- | --- |
| `artifact_id` | 按调用方隔离的临时产物 ID（`art_...`），可传入 `deepseek_create_file`、`deepseek_ocr`、`deepseek_asr` 与 `deepseek_search`（`image_to_image`） |
| `filename` | 清洗后的纯文件名（最大 512 UTF-8 字节） |
| `mime_type` | 检测或提供的 MIME 类型 |
| `byte_length` | 产物字节长度 |
| `created_at` | 创建时间 Unix 时间戳（秒） |
| `expires_at` | 过期时间 Unix 时间戳（秒），由 `MCP_HTTP_ARTIFACT_TTL_SECONDS`（默认 `600`）计算 |
| `download_path` | 相对下载路径（`<mcp-path>/artifacts/<artifact_id>`） |
| `download_url` | 配置了 `MCP_HTTP_PUBLIC_URL`（或回环监听）时返回的完整下载 URL |

### 下载 / 检查临时产物：`GET` / `HEAD <mcp-path>/artifacts/:id`

返回 `200 OK` 及原始字节流（`GET`）或仅响应头（`HEAD`），并携带：
- `Content-Type`：存储的 MIME 类型（如 `audio/wav`、`application/pdf`）。
- `Content-Length`：精确字节长度。
- `Content-Disposition`：`attachment; filename="<ascii>"; filename*=UTF-8''<encoded>`。
- `X-Content-Type-Options: nosniff` 与 `Cache-Control: no-store`。

### 删除临时产物：`DELETE <mcp-path>/artifacts/:id`

提前删除当前调用方名下的临时产物，返回 `200 OK`：

```json
{
  "artifact_id": "art_example123",
  "deleted": true
}
```

### 状态码

| 状态码 | 含义 |
| --- | --- |
| `200` | 下载成功（`GET`/`HEAD`）或删除成功（`DELETE`） |
| `201` | 临时产物上传并存储成功（`POST`） |
| `400` | 请求无效、缺少文件名、文件名含非法字符或请求体为空（0 字节） |
| `401` | 缺少或无效的网关鉴权令牌（`MCP_HTTP_AUTH_TOKEN`），或缺少客户端 DeepSeek API Key |
| `404` | 产物不存在、已过期、属于其他调用方，或路径 ID 段非法 |
| `405` | 不支持的 HTTP 方法（集合路由 `Allow: POST`；单项路由 `Allow: GET, HEAD, DELETE`） |
| `408` | 读取请求体超时（`MCP_HTTP_BODY_TIMEOUT_MS`，并附带 `Connection: close`） |
| `413` | 请求体超过 `MCP_HTTP_ARTIFACT_MAX_ITEM_BYTES`（默认 `100 MiB`） |
| `503` | 达到并发上限、触发全局在途上传内存上限（`min(256 MiB, max(maxTotalBytes, maxItemBytes) + 64 KiB)`，默认 `128 MiB + 64 KiB`），或产物存储后端不可用（`Retry-After: 1`） |

## TTS `return_audio` 对比

`deepseek_tts` 的 `return_audio` 可选值与行为随传输模式不同而有差异：

| `return_audio` 取值 | `stdio` 模式 | Streamable HTTP 模式 |
| --- | --- | --- |
| `"auto"` *（默认）* | 写入本地文件；仅当 `byte_length <= DEEPSEEK_TTS_MAX_INLINE_BYTES`（默认 `1 MiB`）时附带内联 MCP `audio` 块 | 不落盘；附带 MCP `audio` 块，并在后端正常时存入临时产物（返回 `artifact_id`、`download_path`、可选 `download_url`、`expires_at`） |
| `"always"` | 写入本地文件；无论大小始终附带内联 MCP `audio` 块 | 不落盘；始终附带 MCP `audio` 块，并在后端正常时存入临时产物 |
| `"never"` | 写入本地文件；仅返回路径与元数据（无内联音频） | **已禁用**（严格 Schema 拒绝） |
| `"text_base64"` | 写入本地文件；将 `audio_base64` 嵌入 JSON 文本块以兼容丢弃二进制 `audio` 块的客户端 | 不落盘；将 `audio_base64` 嵌入 JSON 文本块（不重复附加二进制 `audio` 块），并在后端正常时存入临时产物 |
| `"artifact_only"` | **已禁用**（仅 HTTP 模式可用） | 不返回内联音频；仅返回元数据与 `artifact_id` / 下载链接（要求 `MCP_HTTP_ARTIFACTS_ENABLED=true`） |

> [!NOTE]
> **`deepseek_tts` 后端错误降级行为：** 当产物存储后端（`redis`、`postgres` 或 `hybrid`）在 TTS 调用期间发生错误时，`return_audio` 为 `"auto"`、`"always"` 或 `"text_base64"` 会**静默跳过产物存储**并正常返回内联音频，确保工具调用成功；仅 `"artifact_only"` 在无法写入产物时会返回 `isError: true`（提示改用 `"auto"` 或 `"text_base64"` 重试）。

## 零 Base64 的 TTS → ASR 闭环

在启用临时产物的 Streamable HTTP 模式下，无需让 Base64 经过模型上下文即可完成语音合成与回转写：

1. 调用 `deepseek_tts` 并传入 `return_audio: "artifact_only"`（返回 `artifact_id`，如 `art_tts01`）。
2. 将该 `artifact_id` 直接传给 `deepseek_asr`（`{ "artifact_id": "art_tts01" }`）。
3. 按需通过 `GET <mcp-path>/artifacts/art_tts01` 下载原始音频，或通过 `DELETE <mcp-path>/artifacts/art_tts01` 提前清理。

## 临时产物生命周期时序图

```mermaid
sequenceDiagram
    participant Client as "MCP 客户端 / 应用"
    participant Server as "deepseek-tools-mcp (HTTP)"
    participant Store as "ArtifactBackend"
    participant API as "DeepSeek API"

    Client->>Server: POST /mcp/artifacts (multipart 或 raw + API Key)
    Server->>Store: put(data, owner_hash)
    Store-->>Server: artifact_id, expires_at
    Server-->>Client: 201 Created (artifact_id, download_path)

    Client->>Server: POST /mcp (deepseek_ocr / deepseek_create_file / deepseek_asr)
    Server->>Store: get(artifact_id, owner_hash_candidates)
    Store-->>Server: raw bytes + metadata
    Server->>API: HTTPS multipart 上传
    API-->>Server: 工具结果 JSON
    Server-->>Client: MCP 工具响应

    Client->>Server: GET /mcp/artifacts/:id (可选下载)
    Server->>Store: get(artifact_id, owner_hash_candidates)
    Store-->>Server: raw bytes
    Server-->>Client: 200 OK (Content-Disposition: attachment)

    Client->>Server: DELETE /mcp/artifacts/:id (提前清理)
    Server->>Store: delete(artifact_id, owner_hash_candidates)
    Store-->>Server: deleted: true
    Server-->>Client: 200 OK (deleted: true)
```

---

← 上一篇：[HTTP 服务模式](http-service.md) | 下一篇：[内置技能](skills.md) →
