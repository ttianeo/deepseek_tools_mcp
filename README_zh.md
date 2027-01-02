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
  <a href="#工具列表">工具列表</a> ·
  <a href="#内置技能">内置技能</a> ·
  <a href="#使用示例">使用示例</a> ·
  <a href="#文档导航">文档</a> ·
  <a href="#安全">安全</a>
</p>

</div>

---

## 简介

`deepseek-tools-mcp` 通过 `stdio` 与无状态 **Streamable HTTP** 两种传输协议，将 15 个 DeepSeek API 封装为强类型 MCP 工具。项目基于 Node.js 22+ 原生 `fetch` 与 `node:http`、[`@modelcontextprotocol/server`](https://github.com/modelcontextprotocol/typescript-sdk) v2 和 Zod v4 构建，提供 JSON Schema 发现、结构化输出（`outputSchema` + `structuredContent`）、协议感知路由，以及针对文件、URL 与流式响应的严格前置校验。

```mermaid
flowchart LR
    Client["MCP 客户端 (Cursor / VS Code / CLI)"] -->|"stdio / Streamable HTTP"| Server["deepseek-tools-mcp (Zod v4 / 前置校验 / 密钥脱敏)"]
    Server -->|"HTTPS (原生 fetch)"| API["DeepSeek API (15 个接口)"]
    Server <-->|"本地 I/O 或产物后端"| Store["本地磁盘 / 产物存储 (memory / redis / postgres / hybrid)"]
```

## 主要特性

- **完整覆盖 15 个 DeepSeek API**：Chat Completions、Responses、Messages、FIM 补全（Beta）、模型列表、账户余额、Files API（上传/列出/查询/删除）、网页与图片搜索、网页抓取、OCR、TTS 与 ASR。
- **内置 4 份 SEP-2640 技能**：通过 `io.modelcontextprotocol/skills` 扩展与标准 MCP Resources（`skill://<name>/SKILL.md`）在 `stdio` 与 Streamable HTTP 下统一暴露。
- **感知协议差异的路由**：`prefix: true` / `strict: true` 自动路由至 `/beta/chat/completions`；Messages 引用 `file` 时自动附带 `anthropic-beta: files-api-2025-04-14`；上传严格保持 `purpose` 先于 `file`；OCR 自动去除保活换行符并识别 HTTP 200 `{ "error": ... }` 错误。
- **可插拔的二进制临时产物**：支持本地路径（`stdio`）、SSRF 防护 `file_url`、纯 Base64 及 HTTP `artifact_id`（支持 `memory`、`redis`、`postgres`、`hybrid` 四种存储后端，`MCP_HTTP_ARTIFACT_STORE`）。
- **安全的流式 TTS**：`stdio` 模式下经同级临时文件原子写入（默认 `overwrite: false`）；HTTP 模式下先在进程内存中缓冲响应流（不落盘），再通过所配置的产物后端（`memory`/`redis`/`postgres`/`hybrid`）存储，支持 `text_base64` / `artifact_only`。
- **前置校验与密钥脱敏**：发起网络请求前校验 URL、纯文件名、`data:` 前缀、文件大小与 TTS 计费字符；延迟校验 `DEEPSEEK_API_KEY`，并对 API Key、鉴权令牌、HMAC 密钥及后端连接串执行 `[REDACTED]` 脱敏。
- **双传输与零第三方 HTTP 依赖**：默认本地 `stdio`，亦支持无状态 Streamable HTTP 服务模式，内置 `Host`/`Origin`/CORS 校验、`/health`、`/ready`、`/metrics` 及输出至 `stderr` 的结构化日志。

## 环境要求

- **Node.js** `>= 22`（自带 `npx`）
- 在 [DeepSeek 开放平台](https://platform.deepseek.com/) 获取的 **API Key**

无需手动克隆或构建——`npx` 会直接从 npm 下载预构建的包并运行。

## 快速开始

在 MCP 客户端中加入通用 `mcpServers` 配置：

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

全局安装、源码构建及首次调用测试详见[快速开始指南](docs/zh/getting-started.md)。

## 客户端配置

| 客户端 | 配置文件 | 支持的传输 | 配置文档 |
| --- | --- | --- | --- |
| Claude Desktop | `claude_desktop_config.json` | `stdio`（macOS/Linux/Windows） | [Claude Desktop](docs/zh/client-setup.md#claude-desktop) |
| Cursor | `.cursor/mcp.json` / `~/.cursor/mcp.json` | `stdio`、HTTP | [Cursor](docs/zh/client-setup.md#cursor) |
| VS Code / GitHub Copilot | `.vscode/mcp.json` | `stdio`、HTTP | [VS Code / GitHub Copilot](docs/zh/client-setup.md#vs-code--github-copilot) |
| Windsurf 与 Antigravity | `mcp_config.json` | `stdio`、HTTP（`serverUrl`） | [Windsurf 与 Antigravity](docs/zh/client-setup.md#windsurf--antigravity) |
| Codex CLI | `~/.codex/config.toml` | `stdio`（TOML） | [Codex CLI](docs/zh/client-setup.md#codex-cli) |
| OpenCode | `opencode.json` | `local`、`remote` | [OpenCode](docs/zh/client-setup.md#opencode) |

> [!TIP]
> 在 Windows 上请用 `"command": "cmd", "args": ["/c", "npx", "-y", "@tianeo/deepseek-tools-mcp"]` 避免 `ENOENT`。HTTP 模式下优先使用 `http://127.0.0.1:3000/mcp` 而非 `localhost`，可避免 IPv6 `::1` 回退延迟。

## 以服务模式运行

> [!WARNING]
> **开发阶段提示：** Streamable HTTP 服务模式目前仍处于开发阶段，可能存在尚未发现的安全问题、功能漏洞或破坏性变更。日常本地使用建议优先选择 `stdio` 模式。

```bash
npx -y @tianeo/deepseek-tools-mcp --transport http --host 127.0.0.1 --port 3000 --path /mcp
```

或使用多架构容器镜像（`linux/amd64`、`linux/arm64`）以只读根文件系统启动：

```bash
docker run --read-only -p 127.0.0.1:3000:3000 \
  -e MCP_HTTP_AUTH_TOKEN="replace-with-strong-token" \
  -e MCP_HTTP_ALLOWED_HOSTS="127.0.0.1,localhost" \
  ghcr.io/ttianeo/deepseek_tools_mcp:latest
```

HTTP 模式忽略服务端预置的 `DEEPSEEK_API_KEY`，仅按请求转发调用方提供的密钥；启用 `MCP_HTTP_AUTH_TOKEN` 时客户端须同时发送 `Authorization: Bearer <MCP_HTTP_AUTH_TOKEN>` 与 `X-DeepSeek-API-Key`。探针与指标端点位于 `GET /health`（存活探针）、`GET /ready`（就绪探针）与 `GET /metrics`（Prometheus）。详见 [HTTP 服务模式](docs/zh/http-service.md)、[二进制传输与临时产物](docs/zh/binary-and-artifacts.md)、[可观测性](docs/zh/observability.md) 与 [多副本水平扩容](docs/zh/scaling.md)。

## 工具列表

完整参数表、前置校验与 JSON 示例见[工具参考](docs/zh/tools-reference.md)。

| 工具名称 | 上游接口端点 | 模式 | 简要说明 |
| --- | --- | --- | --- |
| `deepseek_create_chat_completion` | `POST /chat/completions`（或 `/beta/chat/completions`） | 只读 | 对话补全（`stream: false`），自动 Beta 路由 |
| `deepseek_create_response` | `POST /responses` | 只读 | 无状态 OpenAI Responses API（`stream: false`） |
| `deepseek_create_message` | `POST /anthropic/v1/messages` | 只读 | Messages API（`stream: false`），自动附带 Files Beta 头 |
| `deepseek_create_completion` | `POST /beta/completions` | 只读 | Fill-In-the-Middle 补全（`stream: false`） |
| `deepseek_list_models` | `GET /models` | 只读 | 列出可用模型及能力元数据 |
| `deepseek_get_user_balance` | `GET /user/balance` | 只读 | 查询 `CNY`/`USD` 账户余额 |
| `deepseek_create_file` | `POST /files` | 写入远端 | 上传文件（`user_data`/OCR/版面，最大 100 MiB） |
| `deepseek_list_files` | `GET /files` | 只读 | 分页列出已上传文件 |
| `deepseek_retrieve_file` | `GET /files/:file_id` | 只读 | 查询单个文件元数据 |
| `deepseek_delete_file` | `DELETE /files/:file_id` | 破坏性 | 删除远端文件（`destructiveHint: true`） |
| `deepseek_search` | `POST /v1/tools/search` | 只读 | 网页、`text_to_image` 与 `image_to_image` 搜索 |
| `deepseek_fetch` | `POST /v1/tools/fetch` | 只读 | 抓取网页并提取 Markdown 正文 |
| `deepseek_ocr` | `POST /v1/tools/ocr` | 只读 | PDF/Office/图片 OCR（100 MiB、1,000 页） |
| `deepseek_tts` | `POST /v1/tools/tts` | 写入文件（`stdio`）/ 只读（HTTP） | HTTP 流式语音合成（`stella`/`tide`、`wav`/`pcm`） |
| `deepseek_asr` | `POST /v1/tools/asr` | 只读 | WAV/Ogg Opus 语音识别（8 MiB、120 秒） |

> [!NOTE]
> 全部推理工具固定以 `stream: false` 调用（MCP 工具调用为单次请求/响应模式）。`deepseek_tts` 仅封装 HTTP 流式接口，不包含 WebSocket 流式接口（`wss://api.deepseek.com/v1/tools/tts`）。

## 内置技能

内置 4 份精选技能，通过 SEP-2640（`io.modelcontextprotocol/skills`）与标准 MCP Resources（`resources/list` / `resources/read`）暴露：

- `deepseek-web-research`（`skill://deepseek-web-research/SKILL.md`）—— 搜索模式、运算符、抓取策略与图片过期说明。
- `deepseek-document-ocr`（`skill://deepseek-document-ocr/SKILL.md`）—— OCR 与 Files API 选型、体积上限、布局标签与清理规范。
- `deepseek-audio-workflow`（`skill://deepseek-audio-workflow/SKILL.md`）—— TTS 计费字符预算、音频返回模式与 ASR 限制。
- `deepseek-inference-routing`（`skill://deepseek-inference-routing/SKILL.md`）—— 接口选型、Beta 请求头、思考模式约束与重试规范。

客户端接入细节见[内置技能](docs/zh/skills.md)。

## 使用示例

- **检索并阅读文档**：*"用 `deepseek_search` 在 `site:api-docs.deepseek.com` 搜索最新的 DeepSeek API 更新，再用 `deepseek_fetch` 抓取最相关的页面。"*
- **识别扫描版 PDF**：*"用 `deepseek_ocr`（`rich_layout_recognition`）识别 `./docs/paper.pdf` 并整理其中的表格。"*
- **上传并分析文件**：*"用 `deepseek_create_file` 上传 `./report.pdf`（`expires_after_seconds: 3600`），通过 `deepseek_create_message` 提取关键指标，完成后用 `deepseek_delete_file` 删除。"*
- **语音合成与转写**：*"用 `deepseek_tts`（`stella`）将摘要合成为 WAV，或用 `deepseek_asr` 转写 `./meeting.wav`。"*
- **查询模型与余额**：*"调用 `deepseek_list_models` 查看可用模型，并用 `deepseek_get_user_balance` 查询余额。"*

## 文档导航

浏览按 Diátaxis 结构组织的完整[文档首页](docs/zh/README.md)（[English Docs Hub](docs/README.md)）：

| 分类 | 文档 | 说明 |
| --- | --- | --- |
| 快速开始 | [快速开始](docs/zh/getting-started.md) | 环境要求、多种安装方式与首次调用 |
| 使用指南 | [客户端配置](docs/zh/client-setup.md) | 6 款 MCP 客户端跨系统与跨传输配置示例 |
| 使用指南 | [HTTP 服务模式](docs/zh/http-service.md) | 无状态 HTTP、鉴权、双请求头限制、CORS、反代与 Docker |
| 使用指南 | [二进制传输与临时产物](docs/zh/binary-and-artifacts.md) | `file_url`、Base64、产物 API 契约与 TTS → ASR 闭环 |
| 使用指南 | [内置技能](docs/zh/skills.md) | SEP-2640 技能与 MCP Resources 使用方法 |
| 接口参考 | [工具参考](docs/zh/tools-reference.md) | 完整 15 个工具参数表、限制与示例 |
| 接口参考 | [配置项参考](docs/zh/configuration.md) | CLI 参数、全部 51 个环境变量与企业代理说明 |
| 运维指南 | [多副本水平扩容](docs/zh/scaling.md) | `memory`/`redis`/`postgres`/`hybrid` 后端、HMAC 轮换与 SQL |
| 运维指南 | [可观测性](docs/zh/observability.md) | 结构化日志、`/health` 与 `/ready`、19 项 Prometheus 指标 |
| 运维指南 | [安全说明](docs/zh/security.md) | 威胁模型、密钥脱敏、SSRF 固定与 `stdio` 防护 |
| 运维指南 | [常见问题](docs/zh/troubleshooting.md) | `stdio`、OCR、TTS、Base64 与 HTTP 故障排查 |
| 架构设计 | [架构说明](docs/zh/architecture.md) | 请求生命周期、模块划分、路由与存储后端设计 |
| 参与贡献 | [CONTRIBUTING.md](CONTRIBUTING.md) | 开发流程、测试、工具/技能清单与双语文档规范（EN） |

## 安全

- **密钥脱敏**：API Key、`MCP_HTTP_AUTH_TOKEN`、`MCP_HTTP_METRICS_AUTH_TOKEN`、`MCP_HTTP_ARTIFACT_HMAC_SECRET`、`MCP_HTTP_ARTIFACT_HMAC_SECRET_PREVIOUS`、`MCP_HTTP_REDIS_URL` 与 `MCP_HTTP_PG_URL` 永不打印至 `stdout`/`stderr`，上游错误中回显的密钥会替换为 `[REDACTED]`。
- **SSRF 防护 `file_url`**：屏蔽私网/回环/链路本地/云元数据 IPv4 与 IPv6 段，逐跳固定解析 IP（最多 5 次重定向），限制端口为 `80`/`443` 并隔离代理环境变量。
- **HTTP 安全加固**：忽略服务端预置 `DEEPSEEK_API_KEY`，禁用本地路径参数，默认绑定 `127.0.0.1`，非回环强制要求鉴权（或显式开启不安全选项），启用 `Host`/`Origin`/CORS 校验、请求体与并发限制、`nosniff` 及 `no-store`。
- **`stdio` 与通道防护**：支持 `DEEPSEEK_ALLOWED_LOCAL_DIRS`（`realpath` 校验），TTS 默认 `overwrite: false`，POSIX 临时目录按 UID 隔离（`0700`/`0600`），诊断日志仅写入 `stderr`。
- **安全错误处理**：解析上游结构化错误并提示是否可重试，不自动重试以避免重复计费或占满并发。

完整安全模型详见[安全说明](docs/zh/security.md)。

## API 参考文档

- **推理接口：** [Chat Completions](https://api-docs.deepseek.com/zh-cn/api/create-chat-completion/) · [Responses](https://api-docs.deepseek.com/zh-cn/api/create-response/) · [Messages](https://api-docs.deepseek.com/zh-cn/api/create-message/) · [FIM 补全（Beta）](https://api-docs.deepseek.com/zh-cn/api/create-completion/)
- **模型与账户：** [获取模型列表](https://api-docs.deepseek.com/zh-cn/api/list-models/) · [查询余额](https://api-docs.deepseek.com/zh-cn/api/get-user-balance/)
- **Files API：** [上传文件](https://api-docs.deepseek.com/zh-cn/api/create-file/) · [列出文件](https://api-docs.deepseek.com/zh-cn/api/list-files/) · [查询文件](https://api-docs.deepseek.com/zh-cn/api/retrieve-file/) · [删除文件](https://api-docs.deepseek.com/zh-cn/api/delete-file/)
- **网页与多模态：** [网页搜索](https://api-docs.deepseek.com/zh-cn/api/search/) · [网页抓取](https://api-docs.deepseek.com/zh-cn/api/fetch/) · [OCR](https://api-docs.deepseek.com/zh-cn/api/ocr/) · [语音合成](https://api-docs.deepseek.com/zh-cn/api/tts/) · [语音识别](https://api-docs.deepseek.com/zh-cn/api/asr/)

## 许可证

本项目采用 **MIT + No Capture License（`MITNC-1.1`）**（`SPDX-License-Identifier: LicenseRef-MITNC-1.1`），属于**源码可用（source-available）协议**（非 OSI 开源）。完整条款见 [LICENSE](https://github.com/ttianeo/deepseek_tools_mcp/blob/main/LICENSE)，上游协议说明见 [the-shop/mitnc](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE)。
