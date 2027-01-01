<div align="center">

# DeepSeek Tools MCP

**面向 15 个 DeepSeek API 的 `stdio` 与 Streamable HTTP Model Context Protocol（MCP）服务 —— 覆盖推理、模型与余额查询、文件管理、网页与图片搜索、网页抓取、OCR、语音合成（TTS）与语音识别（ASR），内置严格前置校验与密钥脱敏。**

<p>
  <a href="https://www.npmjs.com/package/@tianeo/deepseek-tools-mcp"><img src="https://img.shields.io/npm/v/%40tianeo%2Fdeepseek-tools-mcp?logo=npm&color=CB3837" alt="npm version" /></a>
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22-339933?logo=nodedotjs&logoColor=white" alt="Node.js >= 22" />
  <img src="https://img.shields.io/badge/MCP-stdio%20%7C%20Streamable%20HTTP-4A90E2" alt="MCP stdio | Streamable HTTP" />
  <img src="https://img.shields.io/badge/Tools-15%20DeepSeek%20APIs-4D6BFE" alt="Tools 15 DeepSeek APIs" />
  <a href="https://github.com/ttianeo/deepseek_tools_mcp/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-MITNC--1.1-blue" alt="License MITNC-1.1" /></a>
</p>

<p>
  <a href="README.md">English</a> | <strong>简体中文</strong>
</p>

<p>
  <a href="#主要特性">主要特性</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#客户端配置">客户端配置</a> ·
  <a href="#以服务模式运行">服务模式</a> ·
  <a href="#使用示例">使用示例</a> ·
  <a href="#mcp-接口参考">工具列表</a> ·
  <a href="#内置技能">内置技能</a> ·
  <a href="#配置项">配置项</a> ·
  <a href="#常见问题">常见问题</a> ·
  <a href="#安全">安全</a>
</p>

</div>

---

## 简介

`deepseek-tools-mcp` 是同时支持 `stdio` 与无状态 **Streamable HTTP** 传输的标准 Model Context Protocol（MCP）服务，将 15 个 DeepSeek API 接口封装为强类型 MCP 工具。项目基于 Node.js 22+ 原生 `fetch` 与 `node:http`、[`@modelcontextprotocol/server`](https://github.com/modelcontextprotocol/typescript-sdk) v2 与 Zod v4 构建，提供 JSON Schema 自动发现、结构化输出（`outputSchema` + `structuredContent`）、协议感知路由，以及针对文件、URL 与流式响应的严格前置校验。

```mermaid
flowchart LR
    AI["MCP 客户端<br/>（Cursor / VS Code / CLI）"] -->|"MCP stdio / Streamable HTTP<br/>15 个强类型工具"| Server["deepseek-tools-mcp<br/>（Zod v4 · 前置校验 · 密钥脱敏）"]
    Server -->|"HTTPS（原生 fetch）<br/>Bearer 鉴权"| API["DeepSeek API<br/>推理 · 模型 · 余额<br/>文件 · 搜索 · 抓取 · OCR · TTS · ASR"]
    Server <-->|"本地文件 I/O<br/>二进制输入与原子写入 TTS"| Disk["本地文件<br/>（路径 / Base64 / output_path）"]
```

## 主要特性

- **完整覆盖 15 个 DeepSeek API**：Chat Completions、Responses、Messages、FIM 补全（Beta）、模型列表、账户余额、Files API（上传/列出/查询/删除）、网页与图片搜索、网页抓取、OCR、TTS 与 ASR。
- **内置 MCP Skills（SEP-2640）**：内置 4 份精选 DeepSeek 工具使用技能，通过官方 `io.modelcontextprotocol/skills` 扩展（`skills/list`、`skills/get`、`resources/directory/read`）及标准 MCP Resources（`skill://<name>/SKILL.md`）在 `stdio` 与 Streamable HTTP 模式下统一暴露。
- **感知协议差异的推理路由**：Chat Completions 设置 `prefix: true` 或函数工具设置 `strict: true` 时自动路由到 `/beta/chat/completions`；Messages API 引用 `file` 来源时自动附加 Files API Beta 请求头；FIM 补全调用 `/beta/completions`。
- **灵活的二进制输入**：文件上传、OCR、ASR 支持本地文件路径（`stdio`，可通过 `DEEPSEEK_ALLOWED_LOCAL_DIRS` 限制允许目录）、具备 SSRF 防护的公网 `file_url`、纯标准 Base64 或 HTTP 临时内存工件 `artifact_id`（通过 `POST <mcp-path>/artifacts` 预上传）；以图搜图支持 `image_url`、`image_base64`、`image_path`（`stdio`）或 `artifact_id`（HTTP 模式）。
- **安全的流式 TTS**：`stdio` 模式下将合成音频（默认上限 `DEEPSEEK_TTS_MAX_BYTES` = 64 MiB）先写入同级临时文件再原子重命名，默认拒绝覆盖已有文件（`overwrite: false`）；Streamable HTTP 模式下纯内存处理（不落盘），自动存入按调用方隔离的临时内存工件（返回 `artifact_id` 与 `GET <mcp-path>/artifacts/:id` 下载路径，可直接传入 `deepseek_asr` 形成闭环），并支持 `return_audio: "text_base64"` 或 `"artifact_only"`。
- **适配上传与 OCR 协议细节**：Files API 文档解析严格将 `purpose` 置于 `file` 字段之前；OCR 仅发送 `purpose` 和 `file` 表单字段，透明解析响应开头的保活换行符，并识别 HTTP 200 响应体中嵌入的 `{ "error": ... }` 错误。
- **严格的前置校验**：发起网络请求前即校验 URL 安全性、纯文件名与 `file_id`、Base64 `data:` 前缀、文件大小上限及 TTS 计费字符上限。
- **延迟校验 API Key 与密钥脱敏**：未配置 `DEEPSEEK_API_KEY` 时仍可启动并响应 `tools/list`，调用时返回可操作的 `isError` 提示，并将上游错误信息中回显的密钥替换为 `[REDACTED]`。
- **双传输协议支持**：默认使用 `stdio`，并支持以无状态 **Streamable HTTP** 服务模式运行（`--transport http` / `MCP_TRANSPORT=http`，**目前处于开发阶段**，详见[以服务模式运行](#以服务模式运行)）；HTTP 模式不使用服务端预置密钥，仅按请求转发客户端提供的 DeepSeek API Key，并内置回环地址 DNS 重绑定防护（`Host`/`Origin` 校验）、可选服务端访问令牌、支持脱敏的控制台日志（`stderr`，支持 `text`/`json` 格式）、Prometheus 指标端点（`GET /metrics`）与 `/health` 健康检查端点。
- **零第三方 HTTP 依赖**：直接使用 Node.js 22+ 内置的 `fetch`、`node:http`、`FormData`、`Blob` 与 `AbortSignal.timeout`。

## 环境要求

- **Node.js** `>= 22`（自带 `npx`）
- 在 [DeepSeek 开放平台](https://platform.deepseek.com/) 获取的 **API Key**

无需手动克隆或构建——`npx` 会直接从 npm 下载预构建的包并运行。

## 快速开始

在 MCP 客户端中加入通用 `mcpServers` 配置并填入 `DEEPSEEK_API_KEY`：

```json
{
  "mcpServers": {
    "deepseek-tools": {
      "command": "npx",
      "args": ["-y", "@tianeo/deepseek-tools-mcp"],
      "env": {
        "DEEPSEEK_API_KEY": "your-deepseek-api-key"
      }
    }
  }
}
```

## 客户端配置

本服务遵循标准 `stdio` 与 Streamable HTTP MCP 协议，支持各类兼容 MCP 的客户端。

> [!TIP]
> **Windows `npx` 与冷启动超时提示：** 在 Windows 上，不经 Shell 直接拉起子进程的 MCP 客户端（如 Claude Desktop、Cursor）直接配置 `"command": "npx"` 往往会报 `ENOENT`。请改用 `cmd /c` 包装：
> ```json
> "command": "cmd",
> "args": ["/c", "npx", "-y", "@tianeo/deepseek-tools-mcp"]
> ```
> 如需在任意系统上彻底避免 `ENOENT` 或 `npx` 首次下载冷启动超时，推荐全局安装（`npm install -g @tianeo/deepseek-tools-mcp`）后直接运行 `"command": "deepseek-tools-mcp"`，或直接使用 `node /path/to/deepseek_tools_mcp/dist/index.js`。

> [!NOTE]
> **Streamable HTTP 地址与 IPv4/IPv6 `localhost` 说明：** HTTP 模式默认监听 IPv4 `127.0.0.1:3000`。在 macOS 和 Windows 上，`localhost` 通常优先解析到 IPv6 `::1`，可能导致连接回退延迟或失败；建议直接使用 `http://127.0.0.1:3000/mcp`（或使用 `--host ::1` / `MCP_HTTP_HOST=::1` 启动 IPv6 监听）。

<details>
<summary><strong>Claude Desktop</strong></summary>

编辑 `claude_desktop_config.json`：
- **macOS：** `~/Library/Application Support/Claude/claude_desktop_config.json`
- **Windows：** `%APPDATA%\Claude\claude_desktop_config.json`

**macOS / Linux：**

```json
{
  "mcpServers": {
    "deepseek-tools": {
      "command": "npx",
      "args": ["-y", "@tianeo/deepseek-tools-mcp"],
      "env": {
        "DEEPSEEK_API_KEY": "your-deepseek-api-key"
      }
    }
  }
}
```

**Windows（`cmd /c npx`）：**

```json
{
  "mcpServers": {
    "deepseek-tools": {
      "command": "cmd",
      "args": ["/c", "npx", "-y", "@tianeo/deepseek-tools-mcp"],
      "env": {
        "DEEPSEEK_API_KEY": "your-deepseek-api-key"
      }
    }
  }
}
```

</details>

<details>
<summary><strong>Cursor</strong></summary>

添加到 `.cursor/mcp.json` 或 `~/.cursor/mcp.json`（`stdio` 模式；Windows 请改用 `"command": "cmd", "args": ["/c", "npx", "-y", "@tianeo/deepseek-tools-mcp"]`）：

```json
{
  "mcpServers": {
    "deepseek-tools": {
      "command": "npx",
      "args": ["-y", "@tianeo/deepseek-tools-mcp"],
      "env": {
        "DEEPSEEK_API_KEY": "your-deepseek-api-key"
      }
    }
  }
}
```

或接入 Streamable HTTP 模式：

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

</details>

<details>
<summary><strong>VS Code / GitHub Copilot</strong></summary>

添加到 `.vscode/mcp.json`（`stdio` 模式）：

```json
{
  "servers": {
    "deepseek-tools": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@tianeo/deepseek-tools-mcp"],
      "env": {
        "DEEPSEEK_API_KEY": "your-deepseek-api-key"
      }
    }
  }
}
```

或接入 Streamable HTTP 模式（`type: "http"`）：

```json
{
  "servers": {
    "deepseek-tools": {
      "type": "http",
      "url": "http://127.0.0.1:3000/mcp",
      "headers": {
        "Authorization": "Bearer your-deepseek-api-key"
      }
    }
  }
}
```

</details>

<details>
<summary><strong>Windsurf 与 Antigravity</strong></summary>

添加到 MCP 配置文件（`mcp_config.json`，`stdio` 模式）：

```json
{
  "mcpServers": {
    "deepseek-tools": {
      "command": "npx",
      "args": ["-y", "@tianeo/deepseek-tools-mcp"],
      "env": {
        "DEEPSEEK_API_KEY": "your-deepseek-api-key"
      }
    }
  }
}
```

或使用 `serverUrl` 接入 Streamable HTTP 模式：

```json
{
  "mcpServers": {
    "deepseek-tools": {
      "serverUrl": "http://127.0.0.1:3000/mcp",
      "headers": {
        "Authorization": "Bearer your-deepseek-api-key"
      }
    }
  }
}
```

</details>

<details>
<summary><strong>Codex CLI</strong></summary>

添加到 `~/.codex/config.toml`：

```toml
[mcp_servers.deepseek-tools]
command = "npx"
args = ["-y", "@tianeo/deepseek-tools-mcp"]

[mcp_servers.deepseek-tools.env]
DEEPSEEK_API_KEY = "your-deepseek-api-key"
```

</details>

<details>
<summary><strong>OpenCode</strong></summary>

添加到 `opencode.json`（`type: "local"`）：

```json
{
  "mcp": {
    "deepseek-tools": {
      "type": "local",
      "command": ["npx", "-y", "@tianeo/deepseek-tools-mcp"],
      "environment": {
        "DEEPSEEK_API_KEY": "{env:DEEPSEEK_API_KEY}"
      }
    }
  }
}
```

或接入 Streamable HTTP 模式（`type: "remote"`）：

```json
{
  "mcp": {
    "deepseek-tools": {
      "type": "remote",
      "url": "http://127.0.0.1:3000/mcp",
      "headers": {
        "Authorization": "Bearer {env:DEEPSEEK_API_KEY}"
      }
    }
  }
}
```

</details>

## 以服务模式运行

> [!WARNING]
> **开发阶段提示：** Server 模式（Streamable HTTP 服务模式）目前仍处于开发阶段，可能存在尚未发现的安全问题、功能漏洞或破坏性变更。请谨慎将其直接暴露至不可信网络或用于生产环境；日常本地使用建议优先选择 `stdio` 模式。

如需独立部署一个无状态的 **Streamable HTTP** MCP 服务实例（默认端点 `http://127.0.0.1:3000/mcp`，健康检查 `GET /health`，Prometheus 指标 `GET /metrics`）：

```bash
npx -y @tianeo/deepseek-tools-mcp --transport http --host 127.0.0.1 --port 3000 --path /mcp
```

也可以直接运行 GitHub Container Registry 提供的多架构容器镜像（`linux/amd64`、`linux/arm64`，默认以 Streamable HTTP 模式监听 `0.0.0.0:3000`；非回环监听建议配置 `MCP_HTTP_AUTH_TOKEN` 与 `MCP_HTTP_ALLOWED_HOSTS`）：

```bash
docker run --read-only -p 127.0.0.1:3000:3000 \
  -e MCP_HTTP_AUTH_TOKEN="replace-with-strong-token" \
  -e MCP_HTTP_ALLOWED_HOSTS="127.0.0.1,localhost" \
  ghcr.io/ttianeo/deepseek_tools_mcp:latest
```

HTTP 模式默认将控制台日志输出至 `stderr`（`--log-level info --log-format text`，内置 `request_id` 关联与密钥脱敏）。可通过 `--log-format json` 切换为结构化 NDJSON 日志，通过 `--log-level debug` 输出 `/health` 探测、`/metrics` 抓取与上游 DeepSeek API 成功调用日志，或通过 `--log-level silent` 关闭控制台日志：

```bash
npx -y @tianeo/deepseek-tools-mcp --transport http --log-level info --log-format json
```

HTTP 模式默认在 `GET /metrics` 暴露 Prometheus 指标（`text/plain; version=0.0.4; charset=utf-8`；可通过 `--metrics-path <path>` 自定义路径，或通过 `--no-metrics` / `MCP_HTTP_METRICS_ENABLED=false` 关闭），涵盖以下指标组：
- **HTTP 请求**：`deepseek_mcp_http_requests_total`、`deepseek_mcp_http_request_duration_seconds`、`deepseek_mcp_http_requests_in_flight` 与 `deepseek_mcp_http_rejections_total`（路由标签固定归一化为 `mcp`、`artifacts`、`health`、`metrics`、`unmatched`）。
- **MCP 工具调用**：`deepseek_mcp_tool_calls_total`、`deepseek_mcp_tool_call_duration_seconds` 与 `deepseek_mcp_tool_calls_in_flight`。
- **上游 DeepSeek API**：`deepseek_mcp_upstream_requests_total` 与 `deepseek_mcp_upstream_request_duration_seconds`（动态路径归一化，例如 `/files/:file_id`）。
- **构建与 Node.js 运行时**：`deepseek_mcp_build_info`、`deepseek_mcp_process_uptime_seconds`、`deepseek_mcp_process_resident_memory_bytes`、`deepseek_mcp_process_heap_used_bytes`、`deepseek_mcp_process_heap_total_bytes`、`deepseek_mcp_process_cpu_user_seconds_total`、`deepseek_mcp_process_cpu_system_seconds_total` 与 `deepseek_mcp_nodejs_eventloop_lag_seconds`。

> **鉴权范围说明（`MCP_HTTP_AUTH_TOKEN` 与 `/metrics`）：** 配置 `MCP_HTTP_AUTH_TOKEN` 会**同时保护** `<mcp-path>` 与 `<mcp-path>/artifacts/*`。在回环地址上，除非另行配置 `MCP_HTTP_METRICS_AUTH_TOKEN`，否则 `/metrics` 可直接被监控系统抓取；在**非回环地址**上，若未设置 `MCP_HTTP_METRICS_AUTH_TOKEN`，`/metrics` 会自动回退由 `MCP_HTTP_AUTH_TOKEN` 保护。

HTTP 模式下服务端不使用任何预置 `DEEPSEEK_API_KEY`，由客户端按请求传入自己的官方 DeepSeek API Key（支持 `Authorization: Bearer <DEEPSEEK_API_KEY>` 或 `X-DeepSeek-API-Key`）：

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

> **启用 `MCP_HTTP_AUTH_TOKEN` 时的双请求头限制：** 当服务端配置了 `MCP_HTTP_AUTH_TOKEN` 时，客户端必须在每次请求中**同时发送两个请求头**：`Authorization: Bearer <MCP_HTTP_AUTH_TOKEN>`（网关鉴权令牌，绝不会转发给 DeepSeek）与 `X-DeepSeek-API-Key: <DEEPSEEK_API_KEY>`。若某些 MCP 客户端 UI 仅支持填写单个 Bearer Token 而不支持自定义额外请求头，则无法同时传递两者；此类客户端需改用支持自定义 `headers` JSON 的配置方式，或部署在受信任的反向代理/本地回环环境后关闭 `MCP_HTTP_AUTH_TOKEN`。

> **反向代理与浏览器客户端（CORS）：** 部署在 Nginx、AWS ALB、Cloudflare 等 HTTPS 反向代理之后时，强烈建议配置 `MCP_HTTP_PUBLIC_URL`（如 `https://mcp.example.com/mcp`），确保工件 `download_url` 输出公网 HTTPS 地址而非内部 `http://` 主机名。对于浏览器端 MCP 客户端（如 MCP Inspector），将其来源主机名加入 `MCP_HTTP_ALLOWED_ORIGINS`（或使用回环地址默认白名单）后，服务端会自动启用 CORS 预检（`OPTIONS`）与 `Access-Control-*` 响应头。更多 `MCP_HTTP_*` 环境变量见[配置项](#配置项)。

### HTTP 模式大文件传输与 TTS 音频获取

在 Streamable HTTP 模式下，所有本地路径参数（`file_path`、`image_path`、`output_path`）均已出于安全禁用，而内联 `*_base64` 同时受 `MCP_HTTP_MAX_BODY_BYTES`（默认 `4 MiB`，约 `3 MiB` 原始二进制）和模型工具调用上下文长度限制。为支持中大型文件（最高 `100 MiB`）并确保各类 MCP 客户端都能可靠获取 TTS 音频：

- **带 SSRF 防护的 `file_url`**：`deepseek_create_file`、`deepseek_ocr`、`deepseek_asr` 均支持传入公网 HTTP/HTTPS `file_url`（拒绝私网/回环/链路本地/云元数据 IPv4 与 IPv6 地址，固定解析 IP 防止 DNS 重绑定，并逐跳复检重定向）。
- **纯内存临时工件端点（`<mcp-path>/artifacts`）**：
  - 使用与 `/mcp` 相同的鉴权请求头向 `POST <mcp-url>/artifacts` 上传二进制文件（支持 `multipart/form-data` 的 `file` 字段，或原始二进制请求体配 `X-Filename` / `?filename=...`），获取 `artifact_id`（`art_...`），随后直接传入 `deepseek_create_file`、`deepseek_ocr`、`deepseek_asr` 或 `deepseek_search`（`image_to_image`），彻底绕过 Base64 膨胀瓶颈。
  - `deepseek_tts` 在 HTTP 模式下会自动将合成音频存入按调用方 API Key 哈希隔离的内存工件，返回 `artifact_id`、`download_path`（配置 `MCP_HTTP_PUBLIC_URL` 时同时返回完整 `download_url`）与 `expires_at`。可通过 `GET <mcp-url>/artifacts/<artifact_id>`（附带 API Key 请求头）下载原始 `.wav`/`.pcm`，或将 `artifact_id` 直接传给 `deepseek_asr` 实现零 Base64 的 TTS → ASR 闭环；若宿主客户端会丢弃 MCP 二进制 `audio` 块，也可传入 `return_audio: "text_base64"` 直接在 JSON 文本中返回 `audio_base64`。
  - 可通过 `DELETE <mcp-url>/artifacts/<artifact_id>` 提前清理；全程不落盘，总内存与存活时间严格受 `MCP_HTTP_ARTIFACT_MAX_TOTAL_BYTES` 与 `MCP_HTTP_ARTIFACT_TTL_SECONDS` 约束。

## 使用示例

接入完成后，可以直接向 AI 客户端发出指令调用 DeepSeek API。

- **检索并阅读文档**：*"用 `deepseek_search` 在 `site:api-docs.deepseek.com` 搜索最新的 DeepSeek API 更新，再调用 `deepseek_fetch` 抓取最相关的页面。"*
- **识别扫描版 PDF 或图片**：*"使用 `deepseek_ocr` 的 `rich_layout_recognition` 模式识别 `./docs/paper.pdf`，并整理其中的表格内容。"*
- **上传并分析文档**：*"用 `deepseek_create_file` 上传 `./report.pdf`（设置 `expires_after_seconds: 3600`），通过 `deepseek_create_message` 提取关键指标，完成后用 `deepseek_delete_file` 清理。"*
- **语音合成与转写**：*"用 `deepseek_tts`（音色 `stella`）将这段摘要合成为 WAV 文件，或用 `deepseek_asr` 转写 `./meeting.wav`。"*
- **查询模型与余额**：*"调用 `deepseek_list_models` 查看可用模型列表，并用 `deepseek_get_user_balance` 查询账户余额。"*

## MCP 接口参考

### 工具列表

| 工具名称 | 接口端点 | 模式 | 主要限制 |
|----------|----------|------|----------|
| `deepseek_create_chat_completion` | `POST /chat/completions`（或 `/beta/chat/completions`） | 只读 | 非流式（`stream: false`）；`max_tokens`: 1–393,216；`stop`: 1–16（每项 512 B） |
| `deepseek_create_response` | `POST /responses` | 只读 | 非流式（`stream: false`）；无状态（`input` 与 `instructions` 至少传一个） |
| `deepseek_create_message` | [Messages API](https://api-docs.deepseek.com/zh-cn/api/create-message/) | 只读 | 非流式（`stream: false`）；引用 `file` 时自动附带 Beta 请求头；`stop_sequences`: 1–16 |
| `deepseek_create_completion` | `POST /beta/completions` | 只读 | 非流式（`stream: false`）；`echo: true` 与 `suffix`/`logprobs` 互斥 |
| `deepseek_list_models` | `GET /models` | 只读 | — |
| `deepseek_get_user_balance` | `GET /user/balance` | 只读 | — |
| `deepseek_create_file` | `POST /files` | 写入远端 | 图片 64 MiB；PDF/Word/PPT 100 MiB；文本/表格/电子书 32 MiB；文件名 512 B；25 GiB / 10,000 文件 |
| `deepseek_list_files` | `GET /files` | 只读 | `limit`: 1–1,000（默认 1,000） |
| `deepseek_retrieve_file` | `GET /files/:file_id` | 只读 | — |
| `deepseek_delete_file` | `DELETE /files/:file_id` | 破坏性 | 标注 `destructiveHint: true` |
| `deepseek_search` | `POST /v1/tools/search` | 只读 | `count`: 1–50；查询词 1–10,000 字符；图片 32 MiB；请求体 48 MiB；100 QPS |
| `deepseek_fetch` | `POST /v1/tools/fetch` | 只读 | HTTP/HTTPS URL，最长 8,192 字符，禁止凭据；25 QPS（另有单域名限制） |
| `deepseek_ocr` | `POST /v1/tools/ocr` | 只读 | 100 MiB、1,000 页、180s 总时长、最多 15 并发任务 |
| `deepseek_tts` | `POST /v1/tools/tts` | 写入文件（`stdio`）/ 只读、不落盘（HTTP） | 10,000 计费字符（中文=2，其他=1），请求体 64 KiB，最长 30 分钟音频，最多 50 并发请求；`stdio` 标注 `destructiveHint: true`，HTTP 为 `false` |
| `deepseek_asr` | `POST /v1/tools/asr` | 只读 | 8 MiB、120 秒、最多 50 并发请求 |

> **范围说明：** 全部推理工具（`deepseek_create_chat_completion`、`deepseek_create_response`、`deepseek_create_message`、`deepseek_create_completion`）均以 `stream: false` 调用（MCP 工具调用为单次请求/响应模式）。`deepseek_tts` 仅封装 HTTP 流式接口（`POST /v1/tools/tts`），不包含 WebSocket 流式接口（`wss://api.deepseek.com/v1/tools/tts`）。

<details>
<summary><strong>推理工具</strong>（Chat Completions、Responses、Messages、FIM）</summary>

#### `deepseek_create_chat_completion`

封装 `POST /chat/completions`；当任意 `assistant` 消息设置 `prefix: true` 或任意函数工具设置 `strict: true` 时自动路由到 `POST /beta/chat/completions`。

- **必填：** `model`（如 `"deepseek-flash"`、`"deepseek-v4-pro"`）、`messages`（支持 `system`、`user`、`assistant`、`tool`、`latest_reminder` 角色）。
- **主要参数：** `thinking`、`reasoning_effort`、`max_tokens`（`1–393,216`）、`response_format`（`text` / `json_object`）、`stop`、`temperature`、`top_p`、`tools`（`function`、`deepseek_web_search`、`deepseek_read_url`）、`tool_choice`、`safety_check`、`title`、`logprobs`、`top_logprobs`、`user_id`。
- **前置校验：** `latest_reminder` 必须紧邻在 `user` 消息之前；`file` 内容块必须在 `file_id` 与 `file_data` 中二选一；指定 `top_logprobs` 时 `logprobs` 必须为 `true`；思考模式下拒绝指定具体函数及无联网工具时的 `tool_choice: "required"`。

#### `deepseek_create_response`

封装 `POST /responses`（OpenAI Responses 格式）。

- **必填：** `model`，以及 `input`（字符串或 item 数组）与 `instructions` 至少传一个。
- **主要参数：** `reasoning`（`{ effort }`）、`max_output_tokens`、`temperature`、`top_p`、`text`（`format`: `text`、`json_object` 或含 `name` + `schema` 的 `json_schema`）、`tools`（`function`、`custom` `apply_patch`、`web_search`、客户端 `tool_search`、`deepseek_web_search`、`deepseek_read_url`）、`tool_choice`、`top_logprobs`、`user`、`safety_check`、`title`。
- **前置校验：** 禁止 `assistant` 消息携带 `input_image`；强制 `input_image` 中 `image_url` 与 `file_id` 互斥；禁止混用 `web_search`/`tool_search` 与 `deepseek_web_search`/`deepseek_read_url`；校验 `json_schema` 必填字段。

#### `deepseek_create_message`

封装 DeepSeek [Messages API](https://api-docs.deepseek.com/zh-cn/api/create-message/)。当任意 `image` 或 `document` 内容块（含 `tool_result.content` 内部）包含 `source.type: "file"` 时，自动附加所需的 Files API Beta 请求头。

- **必填：** `model`（如 `"deepseek-flash"`、`"deepseek-v4-pro"`）、`messages`（支持 `user`、`assistant`、`system`、`latest_reminder`）。
- **主要参数：** `system`、`max_tokens`、`thinking`（`enabled` / `disabled` / `adaptive`）、`output_config`（`{ effort }`）、`stop_sequences`、`temperature`、`top_p`、`tools`（客户端工具省略 `type`；服务端工具支持 `deepseek_web_search`、`deepseek_read_url`、`web_search_*` 及 `defer_loading`）、`tool_choice`、`metadata`（`{ user_id }`）、`safety_check`、`title`。
- **前置校验：** `user` 消息中所有 `tool_result` 必须位于文本/图片块之前；`system` 消息不能出现在 `assistant tool_use` 与其 `tool_result` 之间；`latest_reminder` 必须紧邻在 `user` 之前；校验延迟加载规则及思考模式下的 `tool_choice` 限制。

#### `deepseek_create_completion`

封装 `POST /beta/completions`，用于 FIM（Fill-In-the-Middle）补全。

- **必填：** `model`、`prompt`。
- **主要参数：** `suffix`、`echo`、`logprobs`（`0–20`）、`max_tokens`（`>= 0`）、`stop`、`temperature`、`top_p`。
- **前置校验：** 禁止 `echo: true` 与 `suffix` 或 `logprobs` 同时使用；校验 `stop` 序列数量与 UTF-8 字节上限。

</details>

<details>
<summary><strong>模型与余额工具</strong></summary>

#### `deepseek_list_models`

无需参数。返回 `{ object: "list", data: [...] }`，包含每个模型的 `id`、`owned_by` 以及可选的能力元数据（`name`、`context_window`、`max_output_tokens`、`input_modalities`、`output_modalities`、`effort`、`api_capabilities`）。

#### `deepseek_get_user_balance`

无需参数。返回 `{ is_available, balance_infos }`，按币种（`CNY` / `USD`）提供 `total_balance`、`granted_balance` 与 `topped_up_balance`。

</details>

<details>
<summary><strong>Files API 工具</strong>（`create`、`list`、`retrieve`、`delete`）</summary>

#### `deepseek_create_file`

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `purpose` | `"user_data" \| "text_recognition" \| "rich_layout_recognition"` | 是 | `user_data` 用于图片（JPEG/PNG/GIF/WebP，最大 64 MiB）、纯文本、表格（XLSX/XLS）及电子书（EPUB/MOBI，最大 32 MiB）；`text_recognition` / `rich_layout_recognition` 用于 PDF、Word、PowerPoint 和图片（最大 100 MiB）。 |
| `file_path` | `string` | 多选一（仅 `stdio`） | 本地文件路径（HTTP 模式禁用）。 |
| `file_base64` | `string` | 多选一 | 纯标准 Base64 文件内容（不含 `data:` 前缀）。 |
| `file_url` | `string` | 多选一 | 服务端带 SSRF 防护拉取的公网 HTTP/HTTPS URL（禁止凭据，最长 8,192 字符；HTTP 模式受 `MCP_HTTP_ALLOW_REMOTE_FILE_URLS` 控制）。 |
| `artifact_id` | `string` | 多选一（仅 HTTP） | 通过 `POST <mcp-path>/artifacts` 预上传（或由 `deepseek_tts` 生成）的临时内存工件 ID。 |
| `filename` | `string` | 使用 `file_base64` 时必填 | 纯文件名（禁止 `/`、`\`、`:` 与控制字符，UTF-8 最大 512 字节）；使用 `file_path`、`file_url` 或 `artifact_id` 时可作为覆盖名。 |
| `expires_after_seconds` | `integer` | 否 | 文件有效期（秒，范围 `3,600–2,592,000`，即 1 小时至 30 天），自动附加 `expires_after[anchor]=created_at`。不传则永久保留。 |

在 `stdio` 模式下须在 `file_path`、`file_base64`、`file_url` 中**且仅提供一项**；在 HTTP 模式下须在 `file_base64`、`file_url`、`artifact_id` 中**且仅提供一项**。上传文档时严格将 `purpose` 字段放在 `file` 之前。对于文档解析用途，服务端解析完成后才会返回响应；客户端断开连接**不会**取消服务端解析。返回 `{ id, object, bytes, created_at, filename, purpose, expires_at? }`。

#### `deepseek_list_files`

| 参数 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `after` | `string` | — | 分页游标（`file_id`），返回排在该文件之后的文件。 |
| `limit` | `integer` | `1000` | 返回文件数量（`1–1,000`）。 |
| `order` | `"asc" \| "desc"` | `"asc"` | 按创建时间排序。 |
| `purpose` | `"user_data" \| "text_recognition" \| "rich_layout_recognition"` | — | 按用途过滤。 |

返回 `{ object: "list", data: [...], first_id, last_id, has_more }`。以 OCR/文档解析用途上传的文件仅在解析成功后出现。

#### `deepseek_retrieve_file`

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `file_id` | `string` | 是 | 要查询的文件 ID（如 `file-api-...`）。 |

返回 `{ id, object, bytes, created_at, filename, purpose, expires_at? }`。

#### `deepseek_delete_file`

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `file_id` | `string` | 是 | 要删除的文件 ID（如 `file-api-...`）。 |

返回 `{ id, object: "file", deleted: true }`，标注 `destructiveHint: true`。

</details>

<details>
<summary><strong>网页工具</strong>（搜索与抓取）</summary>

#### `deepseek_search`

| 参数 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `type` | `"text" \| "text_to_image" \| "image_to_image"` | `"text"` | 搜索模式。 |
| `query` | `string` | — | 1–10,000 Unicode 字符，不能全为空白。`text` 和 `text_to_image` 必填；`image_to_image` 可选（作为辅助检索词）。 |
| `image_url` | `string` | — | 查询图片的 HTTP/HTTPS URL（禁止凭据，最长 8,192 字符）。仅 `image_to_image` 可用。 |
| `image_base64` | `string` | — | 纯标准 Base64 图片（不含 `data:` 前缀，解码后不超过 32 MiB）。仅 `image_to_image` 可用。 |
| `image_path` | `string` | — | 本地 JPEG、PNG、GIF 或 WebP 图片路径（不超过 32 MiB）。仅 `image_to_image` 且 `stdio` 模式可用。 |
| `artifact_id` | `string` | — | 通过 `POST <mcp-path>/artifacts` 上传的临时内存工件 ID（不超过 32 MiB）。仅 `image_to_image` 且 HTTP 模式可用。 |
| `image_region` | `{ x_min?, y_min?, x_max?, y_max? }` | 整图 | 相对裁剪区域 `[0, 1]`，需满足 `x_max > x_min` 且 `y_max > y_min`。仅 `image_to_image` 可用。 |
| `count` | `integer` | `10` | 返回结果数量（`1–50`）。 |
| `ori_question` | `string \| null` | — | 触发搜索的用户原始问题（1–10,000 字符），用于辅助理解意图。 |
| `localization` | `string` | — | 可选 IP 地址，用于优先返回本地化结果。 |
| `need_content` | `boolean` | `false` | 是否返回网页正文（文本搜索为 `string`，图片搜索为图文分段数组）。 |
| `max_summary_chars` | `integer` | — | 可选的单条结果 `summary` 字符上限（`0–10,000`，`0` 表示省略摘要文本）；不传则原样返回上游摘要。 |

- 使用 `image_to_image` 时，必须在 `image_url`、`image_base64`、`image_path`（`stdio` 模式）或 `artifact_id`（HTTP 模式）中**且仅提供一项**。
- 原样支持搜索运算符：`site:`、`-site:`、`-`、`-"..."`、`"..."`、`lang:`、`after:`、`before:`。
- 图片搜索返回的临时 `image.url` 和 `image.thumbnail_url` 会在 **7 天**后过期；`image.originurl` 可能缺省或无法访问。

```json
{
  "type": "text",
  "query": "DeepSeek site:github.com OR site:huggingface.co lang:en",
  "count": 5,
  "need_content": true
}
```

#### `deepseek_fetch`

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `url` | `string` | 是 | 含 host 的 HTTP/HTTPS URL，禁止用户名/密码，最长 8,192 字符。 |

返回 `{ title, content }`，其中 `content` 为提取出的 Markdown 正文。

</details>

<details>
<summary><strong>多模态工具</strong>（OCR、TTS、ASR）</summary>

#### `deepseek_ocr`

| 参数 | 类型 | 必填 / 默认值 | 说明 |
|------|------|---------------|------|
| `purpose` | `"text_recognition" \| "rich_layout_recognition"` | 是 | `text_recognition` 对不含图片的 Word/PPT 直接提取文字、其余逐页识别；`rich_layout_recognition` 对所有文件逐页版面识别。 |
| `file_path` | `string` | 多选一（仅 `stdio`） | 本地文件路径（支持 PDF、DOC/DOCX、PPT/PPTX、PNG、JPEG、WebP、GIF、BMP、TIFF；最大 100 MiB）。HTTP 模式禁用。 |
| `file_base64` | `string` | 多选一 | 纯标准 Base64 文件内容（不含 `data:` 前缀，解码后最大 100 MiB）。 |
| `file_url` | `string` | 多选一 | 服务端带 SSRF 防护拉取的公网 HTTP/HTTPS URL（禁止凭据，最长 8,192 字符，最大 100 MiB）。 |
| `artifact_id` | `string` | 多选一（仅 HTTP） | 通过 `POST <mcp-path>/artifacts` 预上传的临时内存工件 ID（最大 100 MiB）。 |
| `filename` | `string` | 使用 `file_base64` 时必填 | 纯文件名（禁止 `/`、`\`、`:` 与控制字符）；使用 `file_path`、`file_url` 或 `artifact_id` 时可作为覆盖名。 |
| `strip_layout_tokens` | `boolean` | `false` | 设为 `true` 时移除 `pages[].text` 中的 `<｜ref｜>` 与 `<｜box｜>` 布局标签，同时保留 Markdown/代码缩进；默认为 `false`（原样保留模型输出）。 |

- 在 `stdio` 模式下须在 `file_path`、`file_base64`、`file_url` 中**且仅提供一项**；在 HTTP 模式下须在 `file_base64`、`file_url`、`artifact_id` 中**且仅提供一项**。
- 表单仅发送 `purpose` 和 `file` 两个字段（DeepSeek 会对多余字段返回 HTTP 400）。
- 透明处理 JSON 响应前的保活换行符，并检测以 HTTP 200 返回的 `{ "error": ... }` 错误体，以 `isError: true` 返回并附带可重试提示。
- 默认（`strip_layout_tokens: false`）原样保留 `pages[].text` 输出（包括 `<｜ref｜>`、`<｜box｜>` 标签及 `0–1000` 归一化坐标）以及 `finish_reason`（`"stop"` 或 `"length"`）。
- 客户端断开连接**不会**取消服务端已开始的 OCR 任务。

#### `deepseek_tts`

| 参数 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `text` | `string` | *（必填）* | 非空白文本（自动检测语种；最多 10,000 计费字符，中文=2、其他=1；JSON 请求体最大 64 KiB）。 |
| `voice_id` | `"stella" \| "tide"` | `"stella"` | `"stella"`（女声）或 `"tide"`（男声）。 |
| `format` | `"wav" \| "pcm"` | `"wav"` | `"wav"`（`audio/wav`）或 `"pcm"`（24 kHz 16 位有符号单声道原始 PCM，`audio/pcm`）。 |
| `filter_markdown` | `boolean` | `true` | 朗读前是否过滤 Markdown 格式。 |
| `output_path` | `string` | 自动生成（仅 `stdio`） | 本地输出文件路径（仅 `stdio` 模式可用，HTTP 模式禁用）；未指定时写入 `DEEPSEEK_TTS_OUTPUT_DIR` 下的唯一文件。 |
| `overwrite` | `boolean` | `false`（仅 `stdio`） | `stdio` 模式下是否允许覆盖 `output_path` 处已存在的文件，默认为 `false` 以防误覆盖。 |
| `return_audio` | `stdio`: `"auto" \| "always" \| "never" \| "text_base64"`<br/>HTTP: `"auto" \| "always" \| "text_base64" \| "artifact_only"` | `"auto"` | 控制音频返回方式。`"auto"` 附带内联 MCP `audio` 块（`stdio` 在 `<= DEEPSEEK_TTS_MAX_INLINE_BYTES` 时附带；HTTP 同时返回工件）；`"text_base64"` 将 `audio_base64` 嵌入 JSON 文本块以兼容会丢弃二进制 `audio` 块的客户端；`"never"`（仅 `stdio`）仅返回路径与元数据；`"artifact_only"`（仅 HTTP）不返回内联音频，仅返回元数据与 `artifact_id` / 下载链接。 |

`stdio` 模式下，合成音频（上限由 `DEEPSEEK_TTS_MAX_BYTES` 控制，默认 64 MiB）先流式写入同级临时文件，完成后原子重命名为目标文件；中断或 0 字节流会按失败处理并自动清理临时文件。Streamable HTTP 模式下全程不落盘：音频在内存中缓冲（上限为 `MCP_HTTP_MAX_TTS_BYTES`）并存入按调用方隔离的临时内存工件。

```json
{
  "text": "Hello from DeepSeek!",
  "voice_id": "stella",
  "format": "wav",
  "return_audio": "auto"
}
```

#### `deepseek_asr`

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `file_path` | `string` | 多选一（仅 `stdio`） | 本地 16 位 PCM WAV（8/16/22.05/24/32/44.1/48 kHz）或 Ogg Opus 音频路径（最大 8 MiB、120 秒）。HTTP 模式禁用。 |
| `file_base64` | `string` | 多选一 | 纯标准 Base64 音频内容（不含 `data:` 前缀，解码后最大 8 MiB）。 |
| `file_url` | `string` | 多选一 | 服务端带 SSRF 防护拉取的公网 HTTP/HTTPS URL（禁止凭据，最长 8,192 字符，最大 8 MiB）。 |
| `artifact_id` | `string` | 多选一（仅 HTTP） | 由 `deepseek_tts` 返回（支持零 Base64 的 TTS → ASR 闭环）或通过 `POST <mcp-path>/artifacts` 上传的临时内存工件 ID。 |
| `filename` | `string` | 使用 `file_base64` 时必填 | 纯文件名（禁止 `/`、`\`、`:` 与控制字符）；使用 `file_path`、`file_url` 或 `artifact_id` 时可作为覆盖名。 |

在 `stdio` 模式下须在 `file_path`、`file_base64`、`file_url` 中**且仅提供一项**；在 HTTP 模式下须在 `file_base64`、`file_url`、`artifact_id` 中**且仅提供一项**。语种自动检测；双声道音频仅识别左声道。返回 `{ request_id, text, duration_ms }`。

</details>

### 内置技能

`deepseek-tools-mcp` 内置了 4 份面向 AI 客户端的 DeepSeek 工具使用技能，在 `stdio` 与 Streamable HTTP 模式下均通过官方 MCP Skills 扩展（SEP-2640，`io.modelcontextprotocol/skills`）及标准 MCP Resources（`resources/list` / `resources/read`）暴露：

| 技能名称 | 资源 URI | 涵盖工具与实践要点 |
|----------|----------|--------------------|
| `deepseek-web-research` | `skill://deepseek-web-research/SKILL.md` | `deepseek_search`、`deepseek_fetch` —— 搜索模式、查询运算符、`ori_question`、`need_content` 与“先搜后抓”策略、`image_region`、图片链接 7 天有效期及 URL/QPS 限制 |
| `deepseek-document-ocr` | `skill://deepseek-document-ocr/SKILL.md` | `deepseek_ocr`、`deepseek_create_file`、`deepseek_list_files`、`deepseek_retrieve_file`、`deepseek_delete_file` —— OCR 与 Files API 选型矩阵、`purpose` 与体积限制、`<｜ref｜>`/`<｜box｜>` 坐标标签、过期与清理规范以及服务端解析不可取消注意事项 |
| `deepseek-audio-workflow` | `skill://deepseek-audio-workflow/SKILL.md` | `deepseek_tts`、`deepseek_asr` —— TTS 计费字符预算（汉字=2，其他=1）与分段策略、音色/格式/内联音频配置，以及 ASR 音频格式、时长与双声道仅识别左声道限制 |
| `deepseek-inference-routing` | `skill://deepseek-inference-routing/SKILL.md` | `deepseek_list_models`、`deepseek_get_user_balance`、`deepseek_create_chat_completion`、`deepseek_create_response`、`deepseek_create_message`、`deepseek_create_completion` —— 推理接口选型、Beta 路由与请求头自动附加、思考模式 `tool_choice` 与消息顺序约束、FIM 互斥规则及 HTTP 错误重试规范 |

## 配置项

所有运行配置均通过环境变量提供。

| 环境变量 | 必填 | 默认值 | 说明 |
|----------|------|--------|------|
| `DEEPSEEK_API_KEY` | 是（仅 `stdio` 调用时） | — | `stdio` 模式下在 `Authorization` 头中发送的 Bearer API Key。**Streamable HTTP 模式下会被忽略**，客户端必须按请求自行提供 DeepSeek API Key（`Authorization: Bearer <key>` 或 `X-DeepSeek-API-Key`）。 |
| `DEEPSEEK_BASE_URL` | 否 | `https://api.deepseek.com` | API 基础地址（支持 `http://` 或 `https://`，自动去除末尾斜杠）。 |
| `DEEPSEEK_TIMEOUT_MS` | 否 | `60000` | `models`、`balance`、列出/查询/删除文件、`search`、`fetch` 请求超时时间（毫秒）。 |
| `DEEPSEEK_INFERENCE_TIMEOUT_MS` | 否 | `300000` | `create_chat_completion`、`create_response`、`create_message`、`create_completion` 请求超时时间（毫秒）。 |
| `DEEPSEEK_FILES_TIMEOUT_MS` | 否 | `210000` | `deepseek_create_file` 上传与文档同步解析超时时间（毫秒）。 |
| `DEEPSEEK_OCR_TIMEOUT_MS` | 否 | `210000` | `ocr` 请求超时时间（毫秒，略高于服务端 180s 限制）。 |
| `DEEPSEEK_TTS_TIMEOUT_MS` | 否 | `180000` | `tts` HTTP 流式请求超时时间（毫秒）。 |
| `DEEPSEEK_ASR_TIMEOUT_MS` | 否 | `180000` | `asr` 上传与识别超时时间（毫秒）。 |
| `DEEPSEEK_TTS_OUTPUT_DIR` | 否 | `<os.tmpdir()>/deepseek-tools-mcp-tts`（POSIX 按用户 UID 隔离） | `deepseek_tts` 未传 `output_path` 时的默认输出目录（POSIX 下使用 `0700` 目录 / `0600` 文件权限）。 |
| `DEEPSEEK_TTS_MAX_BYTES` | 否 | `67108864`（64 MiB） | `stdio` 模式下 `deepseek_tts` 写入本地磁盘的最大音频字节数。 |
| `DEEPSEEK_TTS_MAX_INLINE_BYTES` | 否 | `1048576`（1 MiB） | `stdio` 模式下 `return_audio` 为 `"auto"` 时附带内联 Base64 音频的最大字节数（HTTP 模式改用 `MCP_HTTP_MAX_TTS_BYTES`）。 |
| `DEEPSEEK_ALLOWED_LOCAL_DIRS` | 否 | — | 可选的本地允许目录列表（按系统路径分隔符分隔：Windows `;` / POSIX `:`），用于限制 `stdio` 模式下 `file_path`、`image_path`、`output_path` 的访问范围（通过 `realpath` 校验防止符号链接/Junction 逃逸）。 |
| `MCP_TRANSPORT` | 否 | `stdio` | 传输模式：`stdio` 或 `http`（别名 `streamable-http`），可被 `--transport` / `--http` / `--stdio` 覆盖。 |
| `MCP_HTTP_HOST` | 否 | `127.0.0.1` | Streamable HTTP 监听主机，可被 `--host` 覆盖。 |
| `MCP_HTTP_PORT` | 否 | `3000` | Streamable HTTP 监听端口（传 `0` 自动分配随机端口），可被 `--port` 覆盖。 |
| `MCP_HTTP_PATH` | 否 | `/mcp` | Streamable HTTP MCP 端点路径，可被 `--path` 覆盖。 |
| `MCP_HTTP_PUBLIC_URL` | 否 | — | 可选的公网 MCP 端点基础 URL（如 `https://mcp.example.com/deepseek-tools`）。在 Nginx/ALB/Cloudflare 等反向代理后强烈建议配置，以生成公网 HTTPS 工件 `download_url`，可被 `--public-url` 覆盖。 |
| `MCP_HTTP_ALLOWED_HOSTS` | 否 | 回环地址默认允许 localhost | 逗号分隔的允许 `Host` 请求头主机名列表（不含协议与端口，IPv6 字面量须加方括号如 `[::1]`），用于防止 DNS 重绑定攻击。 |
| `MCP_HTTP_ALLOWED_ORIGINS` | 否 | 回环地址默认允许 localhost | 逗号分隔的允许 `Origin` 请求头主机名列表（不含协议与端口，IPv6 字面量须加方括号如 `[::1]`）；命中白名单的跨站来源会自动启用 CORS 预检（`OPTIONS`）与 `Access-Control-*` 响应头。 |
| `MCP_HTTP_AUTH_TOKEN` | 否 | — | 可选的静态 Bearer Token，**同时保护** `<mcp-path>` 与 `<mcp-path>/artifacts/*`（非回环监听且未设置 `MCP_HTTP_METRICS_AUTH_TOKEN` 时亦保护 `/metrics`）；配置后客户端须通过 `X-DeepSeek-API-Key` 传入 DeepSeek API Key（网关令牌绝不会转发给 DeepSeek）。 |
| `MCP_HTTP_ALLOW_INSECURE_NON_LOOPBACK` | 否 | `false` | 显式放行开关（`true`/`1`）：在非回环地址（如 `0.0.0.0`）且未配置 `MCP_HTTP_AUTH_TOKEN` 时允许启动（仅设置 `MCP_HTTP_ALLOWED_HOSTS` 无法对调用方进行鉴权；不可信网络切勿开启）。 |
| `MCP_HTTP_MAX_BODY_BYTES` | 否 | `4194304`（4 MiB） | Streamable HTTP MCP 接口允许的最大 JSON-RPC POST 请求体字节数。 |
| `MCP_HTTP_HEADERS_TIMEOUT_MS` | 否 | `66000`（66 秒） | Streamable HTTP 读取请求头的超时时间（毫秒）。 |
| `MCP_HTTP_BODY_TIMEOUT_MS` | 否 | `30000`（30 秒） | Streamable HTTP 请求体空闲超时时间（毫秒，收到数据块即重置，并配有更宽的总时长上限），防御慢速上传（Slow-Loris）且不中断持续传输的大文件上传。 |
| `MCP_HTTP_MAX_TTS_BYTES` | 否 | `16777216`（16 MiB） | Streamable HTTP 模式下 `deepseek_tts` 在内存中缓冲上游音频的最大字节数（不落盘）。 |
| `MCP_HTTP_MAX_CONCURRENT_REQUESTS` | 否 | `100` | Streamable HTTP 模式下 MCP/工件端点允许的最大并发请求数（设为 `0` 可关闭；不影响 `/health` 和 `/metrics`）。 |
| `MCP_HTTP_ARTIFACTS_ENABLED` | 否 | `true` | 是否启用纯内存工件上传/下载端点（`POST/GET/DELETE <mcp-path>/artifacts`）及工具 `artifact_id` 支持，可被 `--artifacts` / `--no-artifacts` 覆盖。 |
| `MCP_HTTP_ARTIFACT_TTL_SECONDS` | 否 | `600`（10 分钟） | 内存临时工件存活秒数，过期自动清理。 |
| `MCP_HTTP_ARTIFACT_MAX_TOTAL_BYTES` | 否 | `134217728`（128 MiB） | 全部内存临时工件的合计内存上限（超限时优先淘汰当前请求方自身最旧的条目）。 |
| `MCP_HTTP_ARTIFACT_MAX_OWNER_BYTES` | 否 | `min(maxTotalBytes, max(maxItemBytes, floor(maxTotalBytes / 2)))` | 可选的单调用方（按 API Key 隔离）内存配额（字节），用于防止跨租户抢占驱逐 DoS。 |
| `MCP_HTTP_ARTIFACT_MAX_ITEM_BYTES` | 否 | `104857600`（100 MiB） | 单个上传或 TTS 内存工件的最大字节数。 |
| `MCP_HTTP_ALLOW_REMOTE_FILE_URLS` | 否 | `true` | 是否在 Streamable HTTP 模式允许带 SSRF 防护的 `file_url` 远程拉取（`true`/`false`/`1`/`0`）。 |
| `MCP_HTTP_LOG_LEVEL` | 否 | `info` | HTTP 模式控制台日志级别（`debug`、`info`、`warn`、`error` 或 `silent`），可被 `--log-level` 覆盖。 |
| `MCP_HTTP_LOG_FORMAT` | 否 | `text` | HTTP 模式控制台日志格式（`text` 或 `json` NDJSON，输出至 `stderr`），可被 `--log-format` 覆盖。 |
| `MCP_HTTP_METRICS_ENABLED` | 否 | `true` | 是否启用 Prometheus 指标端点（`true`/`false`/`1`/`0`），可被 `--metrics` 或 `--no-metrics` 覆盖。 |
| `MCP_HTTP_METRICS_PATH` | 否 | `/metrics` | Prometheus 指标端点路径（不可与 `MCP_HTTP_PATH`、启用工件时的 `<MCP_HTTP_PATH>/artifacts` 或 `/health` 冲突），可被 `--metrics-path` 覆盖。 |
| `MCP_HTTP_METRICS_AUTH_TOKEN` | 否 | — | 可选的静态 Bearer Token，专门用于保护 Prometheus 指标端点访问（非回环地址未配置时回退使用 `MCP_HTTP_AUTH_TOKEN`）。 |

> **企业代理说明（`HTTP_PROXY` / `HTTPS_PROXY`）：** Node.js 22+ 原生 `fetch` 默认忽略代理环境变量。在 Node `>= 22.21` / `24` 环境下，如需让出站 DeepSeek API 请求走企业代理，请设置 `NODE_USE_ENV_PROXY=1` 并配置 `HTTPS_PROXY` / `HTTP_PROXY`。服务端 `file_url` 远程拉取会有意隔离代理环境变量，以确保 DNS 固定与 SSRF 防护不会被代理绕过。

在 `mcpServers` 中覆盖可选默认值示例：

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

## 常见问题

<details>
<summary><strong>服务能连接并列出工具，但调用时提示缺少 API Key？</strong></summary>

`DEEPSEEK_API_KEY` 采用延迟校验策略，以便客户端在配置密钥前就能获取 `tools/list`。请在客户端配置的 `env`（或 `environment` / `[mcp_servers.deepseek-tools.env]`）中设置 `DEEPSEEK_API_KEY` 后重启服务。

</details>

<details>
<summary><strong>为什么 OCR 或 Files API 文档上传在 HTTP 200 时仍报错，或超时后任务仍在运行？</strong></summary>

DeepSeek 的 OCR 接口可能先输出保活换行符，随后在 HTTP 200 的 `{ "error": ... }` 响应体中返回识别启动后的错误；本服务会自动解析并以 `isError: true` 返回且标注是否可重试。无论是 OCR 还是文档解析上传，客户端断开连接或超时都**不会**取消服务端任务。

</details>

<details>
<summary><strong>TTS 生成的音频保存在哪里？为什么没有返回内联 <code>audio</code> 块？</strong></summary>

未传 `output_path` 时，音频会原子写入 `DEEPSEEK_TTS_OUTPUT_DIR`（POSIX 默认 `<os.tmpdir()>/deepseek-tools-mcp-tts-<uid>`，使用 `0700` 目录 / `0600` 文件权限；Windows 默认 `<os.tmpdir()>/deepseek-tools-mcp-tts`）下的唯一文件。默认的 `return_audio: "auto"` 仅在文件大小不超过 `DEEPSEEK_TTS_MAX_INLINE_BYTES`（默认 `1 MiB`）时附带内联 Base64 音频；如需强制返回，请传入 `return_audio: "always"` 或调高该阈值。

</details>

<details>
<summary><strong>传入 Base64 上传或以图搜图时前置校验失败？</strong></summary>

请传入**不含** `data:<mime>;base64,` 前缀的纯标准 Base64 字符串。使用 `file_base64` 上传文件（Files API、OCR 或 ASR）时，还必须同时提供不含路径分隔符的纯 `filename`（Files API 限制最大 512 UTF-8 字节）。

</details>

<details>
<summary><strong>为什么不支持 <code>stream: true</code> 和 TTS WebSocket 流式输出？</strong></summary>

MCP 工具调用属于单次请求/响应模式，因此推理类工具固定使用 `stream: false`。TTS 目前仅封装 HTTP 流式接口（`POST /v1/tools/tts`），不包含 WebSocket 流式接口（`wss://api.deepseek.com/v1/tools/tts`）。

</details>

## 安全

- **可操作的错误信息且不盲目重试**：解析 OpenAI 兼容的 `{ error: { message, type, code } }` 错误体，将 HTTP `408`、`429`、`500`、`503` 与 `504`（及瞬态 OCR 错误）标记为可重试，并对 `400`（`Content Exists Risk`）、`401`、`402`、`403`、`404`、`413` 给出明确处理建议，不自动重试以避免重复计费或占满并发槽位。
- **密钥脱敏**：`DEEPSEEK_API_KEY`、客户端透传的 API Key、`MCP_HTTP_AUTH_TOKEN` 与 `MCP_HTTP_METRICS_AUTH_TOKEN` 永不打印至 `stdout` 或 `stderr`，若上游错误响应意外回显密钥也会被替换为 `[REDACTED]`。
- **Streamable HTTP 安全加固**：绝不使用服务端预置的 `DEEPSEEK_API_KEY`（仅转发客户端单次请求提供的 DeepSeek API Key），禁用所有本地文件系统路径参数（`file_path`、`image_path`、`output_path`），临时内存工件全程不落盘且按调用方 API Key 的进程级随机密钥 HMAC 隔离并受总内存/单调用方配额与 TTL 上限约束，`file_url` 远程拉取内置 SSRF、DNS 重绑定与代理绕过防护（屏蔽私网/回环/链路本地/元数据 IPv4 与 IPv6 段、限制目标端口、强制墙钟超时并逐跳复检重定向），默认仅绑定 `127.0.0.1`，非回环监听必须配置 `MCP_HTTP_AUTH_TOKEN`（或显式开启 `MCP_HTTP_ALLOW_INSECURE_NON_LOOPBACK=true`），自动启用 `Host` 与 `Origin` 校验（并对白名单来源提供 CORS 预检支持），支持通过 `MCP_HTTP_AUTH_TOKEN` 对 `<mcp-path>`、`<mcp-path>/artifacts/*` 及非回环 `/metrics` 进行恒定时间鉴权，强制限制请求体大小（`413`）、请求体读取超时（`MCP_HTTP_BODY_TIMEOUT_MS`）与并发请求数（`503`），并为响应附带 `X-Content-Type-Options: nosniff` 与 `Cache-Control: no-store`。
- **本地 `stdio` 文件系统防护**：支持通过 `DEEPSEEK_ALLOWED_LOCAL_DIRS` 限定本地 `file_path`/`image_path`/`output_path` 的允许目录（`realpath` 校验防符号链接/Junction 逃逸），`deepseek_tts` 默认拒绝覆盖已有文件（`overwrite: false`）并受 `DEEPSEEK_TTS_MAX_BYTES` 上限约束，POSIX 平台默认临时输出目录按用户隔离（`0700`/`0600`）。
- **纯净 `stdio` 通道**：诊断日志仅输出至 `stderr`，`stdout` 严格保留给 MCP 协议帧。
- **输入校验**：在读入内存或发起请求前拒绝带 `data:` 前缀的 Base64、包含凭据的 URL、含路径分隔符的上传 `filename` / `file_id` 以及超限文件。

## API 参考文档

- **推理接口：** [Chat Completions](https://api-docs.deepseek.com/zh-cn/api/create-chat-completion/) · [Responses](https://api-docs.deepseek.com/zh-cn/api/create-response/) · [Messages](https://api-docs.deepseek.com/zh-cn/api/create-message/) · [FIM 补全（Beta）](https://api-docs.deepseek.com/zh-cn/api/create-completion/)
- **模型与账户：** [获取模型列表](https://api-docs.deepseek.com/zh-cn/api/list-models/) · [查询余额](https://api-docs.deepseek.com/zh-cn/api/get-user-balance/)
- **Files API：** [上传文件](https://api-docs.deepseek.com/zh-cn/api/create-file/) · [列出文件](https://api-docs.deepseek.com/zh-cn/api/list-files/) · [查询文件](https://api-docs.deepseek.com/zh-cn/api/retrieve-file/) · [删除文件](https://api-docs.deepseek.com/zh-cn/api/delete-file/)
- **网页与多模态：** [网页搜索](https://api-docs.deepseek.com/zh-cn/api/search/) · [网页抓取](https://api-docs.deepseek.com/zh-cn/api/fetch/) · [OCR](https://api-docs.deepseek.com/zh-cn/api/ocr/) · [语音合成](https://api-docs.deepseek.com/zh-cn/api/tts/) · [语音识别](https://api-docs.deepseek.com/zh-cn/api/asr/)

## 许可证

本项目采用 **MIT + No Capture License（`MITNC-1.1`）**（`SPDX-License-Identifier: LicenseRef-MITNC-1.1`），属于 **source-available** 协议（非 OSI Open Source）。完整条款见 [LICENSE](https://github.com/ttianeo/deepseek_tools_mcp/blob/main/LICENSE)，上游协议说明见 [the-shop/mitnc](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE)。
