<div align="center">

# deepseek-tools-mcp

**面向 DeepSeek API 的 stdio Model Context Protocol (MCP) 服务** —— 支持对话补全、Responses、Messages、FIM 补全、模型列表查询、余额查询、文件管理、网页与图片搜索、网页抓取、OCR、语音合成（TTS）和语音识别（ASR）。

[![npm](https://img.shields.io/npm/v/%40tianeo%2Fdeepseek-tools-mcp)](https://www.npmjs.com/package/@tianeo/deepseek-tools-mcp)
![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22-339933?logo=nodedotjs&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)
![MCP SDK](https://img.shields.io/badge/MCP_SDK-v2-000000)
![Zod](https://img.shields.io/badge/Zod-v4-3E67B1?logo=zod&logoColor=white)
![Transport](https://img.shields.io/badge/transport-stdio-blue)
[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE)

[English](README.md) | **中文**

[功能特性](#功能特性) · [快速开始](#快速开始) · [客户端配置](#客户端配置) · [工具列表](#工具列表) · [环境变量配置](#环境变量配置) · [开发与测试](#开发与测试)

</div>

---

## 简介

`deepseek-tools-mcp` 通过 `stdio` 将 15 个 DeepSeek API 接口封装为强类型的 MCP 工具。项目基于 Node.js 22+ 原生 `fetch`、[`@modelcontextprotocol/server`](https://github.com/modelcontextprotocol/typescript-sdk) v2 与 Zod v4 构建，提供带字段描述的 JSON Schema 自动发现、结构化输出（`outputSchema` + `structuredContent`），以及针对文件、URL 和流式响应的严格前置校验。

## 功能特性

- **完整覆盖 15 个 DeepSeek API** —— Chat Completions、Responses、Messages、FIM 补全（Beta）、模型列表、账户余额、Files API（上传/列出/查询/删除）、网页与图片搜索、网页抓取、OCR、TTS 与 ASR。
- **感知协议差异的推理路由** —— Chat Completions 传入 `prefix: true` 时自动路由到 `/beta/chat/completions`；Messages API 引用 Files API 文件时自动附加所需的 Files API Beta 请求头；FIM 补全调用 `/beta/completions`。
- **灵活的二进制输入** —— 文件上传、OCR、ASR 与以图搜图均支持本地文件路径或纯标准 Base64 输入（以图搜图额外支持 HTTP/HTTPS URL）。
- **安全的流式 TTS** —— 先将音频流写入同级临时文件，完成后再原子重命名，避免产生截断文件；并支持按需返回内联 Base64 MCP `audio` 内容块。
- **适配上传与 OCR 协议细节** —— Files API 文档解析严格将 `purpose` 置于 `file` 字段之前；OCR 严格仅发送 `purpose` 和 `file` 两个表单字段，透明解析响应开头的保活换行符，并识别 HTTP 200 响应体中嵌入的 `{ "error": ... }` 错误。
- **严格的前置校验** —— 发起网络请求前即校验 URL 安全性（禁止凭据、限制长度）、纯文件名（含 Files API 512 字节上限）、安全的 `file_id` 路径参数、文件大小上限及 TTS 计费字符上限。
- **延迟校验 API Key 与密钥脱敏** —— 未配置 `DEEPSEEK_API_KEY` 时服务仍可正常启动并返回 `tools/list`，实际调用时返回可操作的 `isError` 提示；报错文本会自动脱敏回显的密钥。
- **零第三方 HTTP 依赖** —— 直接使用 Node.js 22+ 内置的 `fetch`、`FormData`、`Blob` 与 `AbortSignal.timeout`。

## 快速开始

### 环境要求

- **Node.js** `>= 22`（含 `npm`）
- 在 [DeepSeek 开放平台](https://platform.deepseek.com/) 获取的 **API Key**

无需手动克隆或构建——`npx` 会直接从 npm 下载预构建的包并运行。

## 客户端配置

将以下配置添加到你的 MCP 客户端中，并填入 `DEEPSEEK_API_KEY`：

<details open>
<summary><strong>通用 MCP 客户端</strong></summary>

将以下配置添加到 MCP 客户端配置文件：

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

</details>

<details>
<summary><strong>Cursor</strong></summary>

添加到项目级 `.cursor/mcp.json` 或全局 `~/.cursor/mcp.json`：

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

</details>

<details>
<summary><strong>VS Code（GitHub Copilot MCP）</strong></summary>

添加到 `.vscode/mcp.json`：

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

</details>

> **提示：** 如需锁定特定版本，可在末尾追加 `@<version>`（例如 `"@tianeo/deepseek-tools-mcp@0.1.0"`）。
>
> **提示：** 也可以通过 `npm install -g @tianeo/deepseek-tools-mcp` 全局安装，并将 `"command"` 设为 `"deepseek-tools-mcp"`（无需 `args`）。
>
> **提示：** 即使尚未设置 `DEEPSEEK_API_KEY`，服务也能启动并响应 `tools/list`，便于客户端提前读取工具 Schema；在未配置密钥时调用工具会返回 `isError: true` 并提示设置该环境变量。

## 工具列表

| 工具名称 | 接口端点 | 模式 | 主要限制 |
|----------|----------|------|----------|
| [`deepseek_create_chat_completion`](#deepseek_create_chat_completion) | `POST /chat/completions`（或 `/beta/chat/completions`） | 只读 | 非流式（`stream: false`）；`max_tokens`: 1–393,216；`stop`: 1–16（每项 512 B） |
| [`deepseek_create_response`](#deepseek_create_response) | `POST /responses` | 只读 | 非流式（`stream: false`）；无状态（`input` 与 `instructions` 至少传一个） |
| [`deepseek_create_message`](#deepseek_create_message) | [Messages API](https://api-docs.deepseek.com/zh-cn/api/create-message/) | 只读 | 非流式（`stream: false`）；引用 `file` 时自动附带 Beta 请求头；`stop_sequences`: 1–16 |
| [`deepseek_create_completion`](#deepseek_create_completion) | `POST /beta/completions` | 只读 | 非流式（`stream: false`）；`echo: true` 与 `suffix`/`logprobs` 互斥 |
| [`deepseek_list_models`](#deepseek_list_models) | `GET /models` | 只读 | — |
| [`deepseek_get_user_balance`](#deepseek_get_user_balance) | `GET /user/balance` | 只读 | — |
| [`deepseek_create_file`](#deepseek_create_file) | `POST /files` | 上传文件 | 图片 64 MiB；PDF/Word/PPT 100 MiB；文本/表格/电子书 32 MiB；文件名 512 B；25 GiB / 10,000 文件 |
| [`deepseek_list_files`](#deepseek_list_files) | `GET /files` | 只读 | `limit`: 1–1,000（默认 1,000） |
| [`deepseek_retrieve_file`](#deepseek_retrieve_file) | `GET /files/:file_id` | 只读 | — |
| [`deepseek_delete_file`](#deepseek_delete_file) | `DELETE /files/:file_id` | 破坏性 | — |
| [`deepseek_search`](#deepseek_search) | `POST /v1/tools/search` | 只读 | `count`: 1–50；查询词 1–10,000 字符；图片 32 MiB；请求体 48 MiB；100 QPS |
| [`deepseek_fetch`](#deepseek_fetch) | `POST /v1/tools/fetch` | 只读 | HTTP/HTTPS URL，最长 8,192 字符，禁止凭据；25 QPS（另有单域名限制） |
| [`deepseek_ocr`](#deepseek_ocr) | `POST /v1/tools/ocr` | 只读 | 100 MiB、1,000 页、180s 总时长、最多 15 并发任务 |
| [`deepseek_tts`](#deepseek_tts) | `POST /v1/tools/tts` | 写入文件 | 10,000 计费字符（中文=2，其他=1），请求体 64 KiB，最长 30 分钟音频，最多 50 并发请求 |
| [`deepseek_asr`](#deepseek_asr) | `POST /v1/tools/asr` | 只读 | 8 MiB、120 秒、最多 50 并发请求 |

> **范围说明：** `deepseek_create_chat_completion`、`deepseek_create_response`、`deepseek_create_message` 和 `deepseek_create_completion` 始终以 `stream: false` 调用（由于 MCP 工具调用属于单次请求/响应模式，暂不提供 SSE 流式输出）。`deepseek_tts` 目前仅封装 HTTP 流式接口（`POST /v1/tools/tts`），暂不包含 WebSocket 流式接口（`wss://api.deepseek.com/v1/tools/tts`）。

### 工具详细说明

<a id="deepseek_create_chat_completion"></a>
<details>
<summary><strong><code>deepseek_create_chat_completion</code></strong> —— 对话补全（Chat Completions API）</summary>

封装 `POST /chat/completions`（当任意 `assistant` 消息设置 `prefix: true` 时自动路由到 `POST /beta/chat/completions`）。

- **必填：** `model`（如 `"deepseek-flash"`、`"deepseek-v4-pro"`）、`messages`（支持 `system`、`user`、`assistant`、`tool`、`latest_reminder` 角色）。
- **主要参数：** `thinking`、`reasoning_effort`、`max_tokens`（`1–393,216`）、`response_format`（`text` / `json_object`）、`stop`、`temperature`、`top_p`、`tools`（`function`、`deepseek_web_search`、`deepseek_read_url`）、`tool_choice`、`safety_check`、`title`、`logprobs`、`top_logprobs`、`user_id`。
- **前置校验：** `latest_reminder` 必须紧邻在 `user` 消息之前；`file` 内容块必须在 `file_id` 与 `file_data` 中二选一；指定 `top_logprobs` 时 `logprobs` 必须为 `true`；思考模式下拒绝指定具体函数及无联网工具时的 `tool_choice: "required"`。

</details>

<a id="deepseek_create_response"></a>
<details>
<summary><strong><code>deepseek_create_response</code></strong> —— 创建无状态响应（Responses API）</summary>

封装 `POST /responses`（OpenAI Responses 格式）。

- **必填：** `model`，以及 `input`（字符串或 item 数组）与 `instructions` 至少传一个。
- **主要参数：** `reasoning`（`{ effort }`）、`max_output_tokens`、`temperature`、`top_p`、`text`（`format`: `text`、`json_object` 或含 `name` + `schema` 的 `json_schema`）、`tools`（`function`、`custom` `apply_patch`、`web_search`、客户端 `tool_search`、`deepseek_web_search`、`deepseek_read_url`）、`tool_choice`、`top_logprobs`、`user`、`safety_check`、`title`。
- **前置校验：** 禁止 `assistant` 消息携带 `input_image`；强制 `input_image` 中 `image_url` 与 `file_id` 互斥；禁止混用 `web_search`/`tool_search` 与 `deepseek_web_search`/`deepseek_read_url`；校验 `json_schema` 必填字段。

</details>

<a id="deepseek_create_message"></a>
<details>
<summary><strong><code>deepseek_create_message</code></strong> —— 创建消息（Messages API）</summary>

封装 DeepSeek [Messages API](https://api-docs.deepseek.com/zh-cn/api/create-message/)。当任意 `image` 或 `document` 内容块（含 `tool_result.content` 内部）包含 `source.type: "file"` 时，自动附加所需的 Files API Beta 请求头。

- **必填：** `model`（如 `"deepseek-flash"`、`"deepseek-v4-pro"`）、`messages`（支持 `user`、`assistant`、`system`、`latest_reminder`）。
- **主要参数：** `system`、`max_tokens`、`thinking`（`enabled` / `disabled` / `adaptive`）、`output_config`（`{ effort }`）、`stop_sequences`、`temperature`、`top_p`、`tools`（客户端工具省略 `type`；服务端工具支持 `deepseek_web_search`、`deepseek_read_url`、`web_search_*` 及 `defer_loading`）、`tool_choice`、`metadata`（`{ user_id }`）、`safety_check`、`title`。
- **前置校验：** `user` 消息中所有 `tool_result` 必须位于文本/图片块之前；`system` 消息不能出现在 `assistant tool_use` 与其 `tool_result` 之间；`latest_reminder` 必须紧邻在 `user` 之前；校验延迟加载规则及思考模式下的 `tool_choice` 限制。

</details>

<a id="deepseek_create_completion"></a>
<details>
<summary><strong><code>deepseek_create_completion</code></strong> —— FIM 补全（Beta）</summary>

封装 `POST /beta/completions`。

- **必填：** `model`、`prompt`。
- **主要参数：** `suffix`、`echo`、`logprobs`（`0–20`）、`max_tokens`（`>= 0`）、`stop`、`temperature`、`top_p`。
- **前置校验：** 禁止 `echo: true` 与 `suffix` 或 `logprobs` 同时使用；校验 `stop` 序列数量与 UTF-8 字节上限。

</details>

<a id="deepseek_list_models"></a>
<details>
<summary><strong><code>deepseek_list_models</code></strong> —— 获取可用模型列表</summary>

无需参数。返回 `{ object: "list", data: [...] }`，包含每个模型的 `id`、`owned_by` 以及可选的能力元数据（`name`、`context_window`、`max_output_tokens`、`input_modalities`、`output_modalities`、`effort`、`api_capabilities`）。

</details>

<a id="deepseek_get_user_balance"></a>
<details>
<summary><strong><code>deepseek_get_user_balance</code></strong> —— 查询账户余额</summary>

无需参数。返回 `{ is_available, balance_infos }`，按币种（`CNY` / `USD`）提供 `total_balance`、`granted_balance` 与 `topped_up_balance`。

</details>

<a id="deepseek_create_file"></a>
<details>
<summary><strong><code>deepseek_create_file</code></strong> —— 上传文件到 Files API</summary>

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `purpose` | `"user_data" \| "text_recognition" \| "rich_layout_recognition"` | 是 | `user_data` 用于图片（JPEG/PNG/GIF/WebP，最大 64 MiB）、纯文本、表格（XLSX/XLS）及电子书（EPUB/MOBI，最大 32 MiB）；`text_recognition` / `rich_layout_recognition` 用于 PDF、Word、PowerPoint 和图片（最大 100 MiB）。 |
| `file_path` | `string` | 二选一 | 本地文件路径。 |
| `file_base64` | `string` | 二选一 | 纯标准 Base64 文件内容（不含 `data:` 前缀）。 |
| `filename` | `string` | 使用 `file_base64` 时必填 | 纯文件名（禁止路径分隔符，UTF-8 最大 512 字节）；使用 `file_path` 时可作为覆盖名。 |
| `expires_after_seconds` | `integer` | 否 | 文件有效期（秒，范围 `3,600–2,592,000`，即 1 小时至 30 天），自动附加 `expires_after[anchor]=created_at`。不传则永久保留。 |

**说明：**
- 上传文档时严格将 `purpose` 字段放在 `file` 之前。
- 对于文档解析用途，服务端解析完成后才会返回响应；客户端断开连接**不会**取消服务端解析。
- 返回 `{ id, object, bytes, created_at, filename, purpose, expires_at? }`。

</details>

<a id="deepseek_list_files"></a>
<details>
<summary><strong><code>deepseek_list_files</code></strong> —— 列出已上传文件</summary>

| 参数 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `after` | `string` | — | 分页游标（`file_id`），返回排在该文件之后的文件。 |
| `limit` | `integer` | `1000` | 返回文件数量（`1–1,000`）。 |
| `order` | `"asc" \| "desc"` | `"asc"` | 按创建时间排序。 |
| `purpose` | `"user_data" \| "text_recognition" \| "rich_layout_recognition"` | — | 按用途过滤。 |

返回 `{ object: "list", data: [...], first_id, last_id, has_more }`。以 OCR/文档解析用途上传的文件仅在解析成功后出现。

</details>

<a id="deepseek_retrieve_file"></a>
<details>
<summary><strong><code>deepseek_retrieve_file</code></strong> —— 查询文件详情</summary>

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `file_id` | `string` | 是 | 要查询的文件 ID（如 `file-api-...`）。 |

返回 `{ id, object, bytes, created_at, filename, purpose, expires_at? }`。

</details>

<a id="deepseek_delete_file"></a>
<details>
<summary><strong><code>deepseek_delete_file</code></strong> —— 删除已上传文件</summary>

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `file_id` | `string` | 是 | 要删除的文件 ID（如 `file-api-...`）。 |

返回 `{ id, object: "file", deleted: true }`，工具标注为 `destructiveHint: true`。

</details>

<a id="deepseek_search"></a>
<details>
<summary><strong><code>deepseek_search</code></strong> —— 网页与图片搜索</summary>

| 参数 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `type` | `"text" \| "text_to_image" \| "image_to_image"` | `"text"` | 搜索模式。 |
| `query` | `string` | — | 1–10,000 Unicode 字符，不能全为空白。`text` 和 `text_to_image` 必填；`image_to_image` 可选（作为辅助检索词）。 |
| `image_url` | `string` | — | 查询图片的 HTTP/HTTPS URL（禁止凭据，最长 8,192 字符）。仅 `image_to_image` 可用。 |
| `image_base64` | `string` | — | 纯标准 Base64 图片（不含 `data:` 前缀，解码后不超过 32 MiB）。仅 `image_to_image` 可用。 |
| `image_path` | `string` | — | 本地 JPEG、PNG、GIF 或 WebP 图片路径（不超过 32 MiB）。仅 `image_to_image` 可用。 |
| `image_region` | `{ x_min?, y_min?, x_max?, y_max? }` | 整图 | 相对裁剪区域 `[0, 1]`，需满足 `x_max > x_min` 且 `y_max > y_min`。仅 `image_to_image` 可用。 |
| `count` | `integer` | `10` | 返回结果数量（`1–50`）。 |
| `ori_question` | `string \| null` | — | 触发搜索的用户原始问题（1–10,000 字符），用于辅助理解意图。 |
| `localization` | `string` | — | 可选 IP 地址，用于优先返回本地化结果。 |
| `need_content` | `boolean` | `false` | 是否返回网页正文（文本搜索为 `string`，图片搜索为图文分段数组）。 |

**规则与说明：**
- 使用 `image_to_image` 时，必须在 `image_url`、`image_base64`、`image_path` 中**且仅提供一项**。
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

</details>

<a id="deepseek_fetch"></a>
<details>
<summary><strong><code>deepseek_fetch</code></strong> —— 抓取网页并转换为 Markdown</summary>

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `url` | `string` | 是 | 含 host 的 HTTP/HTTPS URL，禁止用户名/密码，最长 8,192 字符。 |

返回 `{ title, content }`，其中 `content` 为提取出的 Markdown 正文。

</details>

<a id="deepseek_ocr"></a>
<details>
<summary><strong><code>deepseek_ocr</code></strong> —— 文档与图片 OCR</summary>

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `purpose` | `"text_recognition" \| "rich_layout_recognition"` | 是 | `text_recognition` 对不含图片的 Word/PPT 直接提取文字、其余逐页识别；`rich_layout_recognition` 对所有文件逐页版面识别。 |
| `file_path` | `string` | 二选一 | 本地文件路径（支持 PDF、DOC/DOCX、PPT/PPTX、PNG、JPEG、WebP、GIF、BMP、TIFF；最大 100 MiB）。 |
| `file_base64` | `string` | 二选一 | 纯标准 Base64 文件内容（不含 `data:` 前缀，解码后最大 100 MiB）。 |
| `filename` | `string` | 使用 `file_base64` 时必填 | 纯文件名（禁止路径分隔符）；使用 `file_path` 时可作为覆盖名。 |

**协议说明：**
- 表单仅发送 `purpose` 和 `file` 两个字段（DeepSeek 会对多余字段返回 HTTP 400）。
- 透明处理 JSON 响应前的保活换行符。
- 检测识别启动后以 HTTP 200 返回的 `{ "error": ... }` 错误体，并以 `isError: true` 返回且附带是否可重试提示。
- 原样保留 `pages[].text` 输出（包括 `<｜ref｜>`、`<｜box｜>` 标签及 `0–1000` 归一化坐标）以及 `finish_reason`（`"stop"` 或 `"length"`）。
- 客户端断开连接**不会**取消服务端已开始的 OCR 任务。

</details>

<a id="deepseek_tts"></a>
<details>
<summary><strong><code>deepseek_tts</code></strong> —— 语音合成</summary>

| 参数 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `text` | `string` | *（必填）* | 非空白文本（自动检测语种；最多 10,000 计费字符，中文=2、其他=1；JSON 请求体最大 64 KiB）。 |
| `voice_id` | `"stella" \| "tide"` | `"stella"` | `"stella"`（女声）或 `"tide"`（男声）。 |
| `format` | `"wav" \| "pcm"` | `"wav"` | `"wav"`（`audio/wav`）或 `"pcm"`（24 kHz 16 位有符号单声道原始 PCM，`audio/pcm`）。 |
| `filter_markdown` | `boolean` | `true` | 朗读前是否过滤 Markdown 格式。 |
| `output_path` | `string` | 自动生成 | 本地输出文件路径；未指定时写入 `DEEPSEEK_TTS_OUTPUT_DIR` 下的唯一文件。 |
| `return_audio` | `"auto" \| "always" \| "never"` | `"auto"` | 控制是否附带内联 Base64 MCP `audio` 内容块（`"auto"` 在 `byte_length <= DEEPSEEK_TTS_MAX_INLINE_BYTES` 时附带）。 |

合成音频先流式写入同级临时文件，完成后原子重命名为目标文件；中断或 0 字节流会按失败处理并自动清理临时文件。

```json
{
  "text": "Hello from DeepSeek!",
  "voice_id": "stella",
  "format": "wav",
  "return_audio": "auto"
}
```

</details>

<a id="deepseek_asr"></a>
<details>
<summary><strong><code>deepseek_asr</code></strong> —— 语音识别</summary>

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `file_path` | `string` | 二选一 | 本地 16 位 PCM WAV（8/16/22.05/24/32/44.1/48 kHz）或 Ogg Opus 音频路径（最大 8 MiB、120 秒）。 |
| `file_base64` | `string` | 二选一 | 纯标准 Base64 音频内容（不含 `data:` 前缀，解码后最大 8 MiB）。 |
| `filename` | `string` | 使用 `file_base64` 时必填 | 纯文件名（禁止路径分隔符）；使用 `file_path` 时可作为覆盖名。 |

语种自动检测；双声道音频仅识别左声道。返回 `{ request_id, text, duration_ms }`。

</details>

## 环境变量配置

| 变量 | 必填 | 默认值 | 说明 |
|------|------|--------|------|
| `DEEPSEEK_API_KEY` | 是（调用时） | — | 在 `Authorization` 头中发送的 Bearer API Key。 |
| `DEEPSEEK_BASE_URL` | 否 | `https://api.deepseek.com` | API 基础地址（自动去除末尾斜杠）。 |
| `DEEPSEEK_TIMEOUT_MS` | 否 | `60000` | `models`、`balance`、列出/查询/删除文件、`search`、`fetch` 请求超时时间（毫秒）。 |
| `DEEPSEEK_INFERENCE_TIMEOUT_MS` | 否 | `300000` | `create_chat_completion`、`create_response`、`create_message`、`create_completion` 请求超时时间（毫秒）。 |
| `DEEPSEEK_FILES_TIMEOUT_MS` | 否 | `210000` | `deepseek_create_file` 上传与文档同步解析超时时间（毫秒）。 |
| `DEEPSEEK_OCR_TIMEOUT_MS` | 否 | `210000` | `ocr` 请求超时时间（毫秒，略高于服务端 180s 限制）。 |
| `DEEPSEEK_TTS_TIMEOUT_MS` | 否 | `180000` | `tts` HTTP 流式请求超时时间（毫秒）。 |
| `DEEPSEEK_ASR_TIMEOUT_MS` | 否 | `180000` | `asr` 上传与识别超时时间（毫秒）。 |
| `DEEPSEEK_TTS_OUTPUT_DIR` | 否 | `<os.tmpdir()>/deepseek-tools-mcp-tts` | `deepseek_tts` 未传 `output_path` 时的默认输出目录。 |
| `DEEPSEEK_TTS_MAX_INLINE_BYTES` | 否 | `1048576`（1 MiB） | `return_audio` 为 `"auto"` 时附带内联 Base64 音频的最大字节数。 |

## 错误处理与安全性

- **可操作的错误信息：** 解析 OpenAI 兼容的 `{ error: { message, type, code } }` 错误体，将 HTTP `408`/`429`/`5xx`（及瞬态 OCR 错误）标记为可重试，并对 `400`（`Content Exists Risk`）、`401`、`402`、`403`、`404`、`413` 给出明确处理建议。
- **不盲目自动重试：** 避免在计费或受并发配额限制的接口上产生重复计费或占满并发槽位。
- **密钥保护：** `DEEPSEEK_API_KEY` 永不打印到 stdout/stderr，若上游错误响应意外回显密钥也会被替换为 `[REDACTED]`。
- **纯净 stdio 通道：** 诊断日志仅输出到 `stderr`，`stdout` 严格保留给 MCP 协议帧。
- **输入校验：** 在读入内存或发起请求前拒绝带 `data:` 前缀的 Base64、包含凭据的 URL、含路径分隔符的上传 `filename` / `file_id` 以及超限文件。

## 项目结构

```text
deepseek_tools_mcp/
├── .github/workflows/
│   ├── ci.yml                # GitHub Actions CI（类型检查、构建、测试）
│   └── publish.yml           # npm 自动化发包（OIDC Trusted Publishing）
├── src/
│   ├── index.ts              # CLI 入口（serveStdio）
│   ├── server.ts             # 注册全部 15 个工具的 McpServer 工厂
│   ├── config.ts             # 环境变量加载与接口限制常量
│   ├── client.ts             # DeepSeekClient 与 DeepSeekApiError
│   ├── types.ts              # 共享请求/响应 TypeScript 类型
│   ├── tools/                # 每个 MCP 工具对应一个模块
│   └── utils/                # 校验、文件/Base64/流处理、结果格式化
└── tests/
    ├── client.test.ts             # 客户端、鉴权、错误解析与超时测试
    ├── validation.test.ts         # URL、文件名、file_id、Base64、文件与 TTS 字符测试
    ├── tools.test.ts              # 基于 InMemoryTransport + mock fetch 的 15 工具测试
    └── server.integration.test.ts # 针对 dist/index.js 的真实 stdio 握手测试
```

## 开发与测试

```bash
git clone https://github.com/ttianeo/deepseek_tools_mcp.git
cd deepseek_tools_mcp
npm install         # 安装依赖并通过 prepare 自动构建

npm run typecheck   # 仅类型检查，不生成构建产物
npm run build       # 编译 TypeScript 到 dist/
npm test            # 运行 Vitest 单元与集成测试
npm run dev         # 监听模式编译
npm start           # 启动编译后的 stdio 服务
```

### 发布流程

推送 `v*` 标签后，[`.github/workflows/publish.yml`](.github/workflows/publish.yml) 会通过 npm Trusted Publishing（OIDC，免 Token 且自动附带 provenance）将 `@tianeo/deepseek-tools-mcp` 自动发布到 npm：

1. 更新 `package.json` 的版本号（执行 `npm install --package-lock-only` 同步 `package-lock.json`），并同步更新 `src/server.ts` 中的 `SERVER_VERSION`。
2. 提交修改并推送到 `main`。
3. 创建并推送对应标签（如 `git tag v0.2.0 && git push origin v0.2.0`）。带 `-` 的预发布标签（如 `v0.2.0-beta.1`）会自动发布到 `next` dist-tag。

> **首次配置：** 需先在本地手动执行 `npm publish --access public` 发布首版，再前往 npmjs.com（**Package Settings → Trusted Publisher → GitHub Actions**）绑定仓库 `ttianeo` / `deepseek_tools_mcp` 及工作流文件名 `publish.yml`。

## API 参考文档

- [Chat Completions API](https://api-docs.deepseek.com/zh-cn/api/create-chat-completion/)
- [Responses API](https://api-docs.deepseek.com/zh-cn/api/create-response/)
- [Messages API](https://api-docs.deepseek.com/zh-cn/api/create-message/)
- [FIM 补全 API（Beta）](https://api-docs.deepseek.com/zh-cn/api/create-completion/)
- [获取模型列表](https://api-docs.deepseek.com/zh-cn/api/list-models/)
- [查询余额](https://api-docs.deepseek.com/zh-cn/api/get-user-balance/)
- [上传文件](https://api-docs.deepseek.com/zh-cn/api/create-file/)
- [列出文件](https://api-docs.deepseek.com/zh-cn/api/list-files/)
- [查询文件](https://api-docs.deepseek.com/zh-cn/api/retrieve-file/)
- [删除文件](https://api-docs.deepseek.com/zh-cn/api/delete-file/)
- [网页搜索](https://api-docs.deepseek.com/zh-cn/api/search/)
- [网页抓取](https://api-docs.deepseek.com/zh-cn/api/fetch/)
- [OCR](https://api-docs.deepseek.com/zh-cn/api/ocr/)
- [语音合成](https://api-docs.deepseek.com/zh-cn/api/tts/)
- [语音识别](https://api-docs.deepseek.com/zh-cn/api/asr/)

## 许可证

本项目采用 **MIT + No Capture License (MITNC-1.1)**（`SPDX-License-Identifier: LicenseRef-MITNC-1.1`），属于 **source-available** 协议（非 OSI Open Source）。完整条款见 [LICENSE](LICENSE)。
