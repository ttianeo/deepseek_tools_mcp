# 安全说明

[文档首页](README.md) · [English](../security.md) · [← 仓库 README](../../README_zh.md)

本文说明 `deepseek-tools-mcp` 的安全设计、密钥脱敏边界、Streamable HTTP 加固措施、SSRF 防护以及本地 `stdio` 文件系统护栏。

> [!NOTE]
> `deepseek-tools-mcp` 采用 **MIT + No Capture License（`MITNC-1.1`）**，属于**源码可用协议（非 OSI 开源）**。完整条款见 [LICENSE](../../LICENSE)。

## 错误处理且不盲目重试

- 解析 DeepSeek API 返回的 OpenAI 兼容 `{ error: { message, type, code } }` 错误体。
- 将 HTTP `408`、`429`、`500`、`503` 与 `504`（以及瞬态 OCR 启动后错误）标记为可重试，并对 `400`（`Content Exists Risk`）、`401`、`402`、`403`、`404`、`413` 给出明确处理建议。
- 不执行自动盲目重试，避免重复计费、非预期副作用或占满上游并发配额。

## 密钥脱敏

所有已注册密钥在替换时按长度降序处理（避免短子串泄露），统一替换为 `[REDACTED]`，永不主动输出到 `stdout` 或 `stderr`。

在启动入口（`src/index.ts`）与 HTTP 请求处理（`src/http.ts`）中，共注册了 **8 个密钥来源**参与脱敏：

1. `DEEPSEEK_API_KEY`（`stdio` 预置 API Key；HTTP 模式下被忽略）
2. 按请求转发的客户端 DeepSeek API Key（`Authorization: Bearer` 或 `X-DeepSeek-API-Key`）
3. `MCP_HTTP_AUTH_TOKEN`
4. `MCP_HTTP_METRICS_AUTH_TOKEN`
5. `MCP_HTTP_ARTIFACT_HMAC_SECRET`
6. `MCP_HTTP_ARTIFACT_HMAC_SECRET_PREVIOUS`
7. `MCP_HTTP_REDIS_URL`（可能包含 Redis 凭据）
8. `MCP_HTTP_PG_URL`（可能包含 PostgreSQL 凭据）

> [!NOTE]
> 在 `src/utils/results.ts` 中，`formatErrorResult()` 默认自动脱敏前 **3** 个环境变量密钥（`DEEPSEEK_API_KEY`、`MCP_HTTP_AUTH_TOKEN`、`MCP_HTTP_METRICS_AUTH_TOKEN`）以及调用方额外传入的 `secrets` 数组（如单次请求的客户端 API Key）。结构化 HTTP 日志还会额外屏蔽[可观测性](observability.md#敏感字段屏蔽与密钥脱敏)中列出的 7 个敏感键名（`authorization`、`x-deepseek-api-key`、`cookie`、`set-cookie`、`api_key`、`apikey`、`auth_token`）。

## Streamable HTTP 安全加固

- **不使用服务端预置 API Key**：Streamable HTTP 模式始终忽略服务端环境变量中的 `DEEPSEEK_API_KEY`，要求每个调用方按请求自行提供密钥。
- **禁用本地文件路径参数**：`file_path`、`image_path`、`output_path` 与 `overwrite` 均被禁用并由 `z.strictObject` Schema 直接拒绝。
- **按调用方隔离的临时产物**：`memory`、`redis`、`postgres`、`hybrid` 后端中的产物均通过调用方 API Key 的 HMAC-SHA256 `owner_hash` 进行归属隔离。单进程 `memory` 模式在未配置共享密钥时自动生成进程级 32 字节随机密钥；分布式后端要求所有副本共享 `MCP_HTTP_ARTIFACT_HMAC_SECRET`（`>= 32` UTF-8 字节）。总量/单调用方/单项配额（`MAX_TOTAL_BYTES`、`MAX_OWNER_BYTES`、`MAX_ITEM_BYTES`）与 TTL（`TTL_SECONDS`）共同限制资源占用并缓解跨租户驱逐 DoS。
- **默认回环监听与非回环鉴权门禁**：默认仅监听 `127.0.0.1`。监听非回环地址（如 `0.0.0.0`）时必须配置 `MCP_HTTP_AUTH_TOKEN`（在 `<mcp-path>`、`<mcp-path>/artifacts/*` 以及未设置 `MCP_HTTP_METRICS_AUTH_TOKEN` 时的非回环 `/metrics` 上执行恒定时间校验）。

> [!WARNING]
> 设置 `MCP_HTTP_ALLOW_INSECURE_NON_LOOPBACK=true` 会绕过“非回环地址必须配置 `MCP_HTTP_AUTH_TOKEN`”的启动拒绝检查。仅设置 `MCP_HTTP_ALLOWED_HOSTS` 只能缓解浏览器 DNS 重绑定攻击，**无法**对调用方进行身份鉴权。切勿在不可信网络中开启此开关。

- **DNS 重绑定防护与 CORS**：回环监听时自动校验 `Host` 与 `Origin` 白名单；非回环监听且未显式覆盖时，`MCP_HTTP_ALLOWED_ORIGINS` 会从 `MCP_HTTP_PUBLIC_URL` 与 `MCP_HTTP_ALLOWED_HOSTS` 的主机名自动推导。仅白名单来源会收到 CORS 预检（`OPTIONS` `204`）与 `Access-Control-*` 响应头。
- **安全响应头**：所有响应均设置 `X-Content-Type-Options: nosniff` 与 `Cache-Control: no-store`（若未预设），并在适用 CORS 时附带 `Vary: Origin`。
- **请求限制与超时**：
  - `MCP_HTTP_MAX_BODY_BYTES`（默认 `4 MiB`）：超限 JSON-RPC POST 请求体返回 `413`。
  - `MCP_HTTP_HEADERS_TIMEOUT_MS`（默认 `66000` ms）：限制请求头读取时间。
  - `MCP_HTTP_BODY_TIMEOUT_MS`（默认 `30000` ms）：收到数据块即重置空闲计时（并配有限定的墙钟总上限），缓解 Slow-Loris 慢速攻击且不中断持续传输的大文件上传。
  - `keepAliveTimeout`：`min(65000, max(1000, headersTimeoutMs - 1000))`。
  - `requestTimeout`：`maxUpstreamTimeoutMs + 30000`。
  - `maxHeadersCount`：`100`。
  - `MCP_HTTP_MAX_CONCURRENT_REQUESTS`（默认 `100`，设为 `0` 关闭）：饱和时返回 `503` 与 `Retry-After: 1`。

## SSRF 防护与 DNS 固定的 `file_url` 拉取器

当调用方使用 `file_url`（`deepseek_create_file`、`deepseek_ocr`、`deepseek_asr`；HTTP 模式受 `MCP_HTTP_ALLOW_REMOTE_FILE_URLS` 控制）时，`src/utils/remote-fetch.ts` 会执行以下服务端防护：

- **协议与端口限制**：仅允许 HTTP/HTTPS，禁止内嵌凭据，URL 最长 `8,192` 字符，目标端口仅允许 `[80, 443]`。
- **屏蔽的主机名**：拒绝 `localhost`、`*.localhost`、`*.local` 与 `*.internal`（并返回与 DNS 失败完全相同的通用报错，避免泄露内部 DNS 探测结果）。
- **屏蔽的 IPv4 网段**：`0.0.0.0/8`、`10.0.0.0/8`、`100.64.0.0/10`（CGNAT）、`127.0.0.0/8`（回环）、`169.254.0.0/16`（链路本地与云元数据）、`172.16.0.0/12`、`192.0.0.0/24`、`192.0.2.0/24`、`192.88.99.0/24`、`192.168.0.0/16`、`198.18.0.0/15`、`198.51.100.0/24`、`203.0.113.0/24` 以及 `>= 224.0.0.0`（组播、保留与广播地址）。
- **屏蔽的 IPv6 网段**：`::/96`（未指定 `::`、回环 `::1` 与 IPv4 兼容地址）、`::ffff:0:0/96`（按 IPv4 规则二次校验）、`::ffff:0:0:0/96`、`64:ff9b::/96` 与 `64:ff9b:1::/48`（NAT64）、`100::/64`、`2001::/32`（Teredo）、`2001:2::/48`、`2001:10::/28`、`2001:20::/28`、`2001:db8::/32`、`2002::/16`（6to4）、`3fff::/20`、`fc00::/7`（ULA）、`fe80::/10`（链路本地）、`fec0::/10` 与 `ff00::/8`（组播）。无法解析的地址一律按 fail-closed 拒绝。
- **DNS 固定与防代理绕过**：每跳仅解析一次 DNS，确认全部解析结果均为公网 IP 后，通过自定义 socket `lookup` 回调固定连接 IP（开启 `autoSelectFamily: true`），并使用配置了 `proxyEnv: {}` 的独立非复用 Agent，确保即便设置了 `NODE_USE_ENV_PROXY=1` 或 `HTTP_PROXY`/`HTTPS_PROXY` 也无法绕过 SSRF 校验。
- **重定向与内存上限**：手动跟随最多 `MAX_REDIRECTS = 5` 次重定向（每一跳均复检协议、端口、主机名与 DNS），强制墙钟超时与 `AbortSignal` 取消，所有并发下载共享 `256 MiB` 全局在途字节预算，同时校验 `Content-Length` 与实际流字节数并拒绝截断或 0 字节响应。

## 本地 `stdio` 文件系统护栏

- **允许目录白名单**：通过 `DEEPSEEK_ALLOWED_LOCAL_DIRS`（按系统路径分隔符分隔：Windows `;` / POSIX `:`）限制 `file_path`、`image_path` 与 `output_path`。所有路径均经 `realpath` 规范化，防止符号链接/Junction 逃逸。
- **防误覆盖保护**：`deepseek_tts` 默认 `overwrite: false`，先流式写入同级临时文件再原子重命名；失败、中断或 0 字节流会自动清理临时文件。
- **写入体积上限**：`DEEPSEEK_TTS_MAX_BYTES`（默认 `64 MiB`）限制 `deepseek_tts` 写入本地磁盘的最大字节数。
- **隔离的临时目录**：未传 `output_path` 时，POSIX 系统默认使用 `<os.tmpdir()>/deepseek-tools-mcp-tts-<uid>`（`0700` 目录 / `0600` 文件权限）。

## 纯净 `stdio` 通道

所有诊断日志与启动告警均仅写入 `stderr`；`stdout` 严格保留给 MCP JSON-RPC 协议帧。

## 输入卫生校验

- 解码前拒绝带 `data:<mime>;base64,` 前缀的 Base64 输入。
- 拒绝包含内嵌用户名/密码凭据或长度超过 `8,192` 字符的 URL。
- 拒绝上传 `filename`（最长 `512` UTF-8 字节）与 `file_id` 中的路径分隔符、`:`、控制字符、`.` 与 `..`。
- 发起上游请求前即校验解码后文件体积上限与 TTS 计费字符上限（`<= 10,000` 计费字符、JSON 请求体 `<= 64 KiB`）。

---

← 上一篇：[可观测性](observability.md) | 下一篇：[常见问题](troubleshooting.md) →
