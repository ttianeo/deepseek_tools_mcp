# 工具参考

[文档首页](README.md) · [English](../tools-reference.md) · [← 仓库 README](../../README.md)

`deepseek-tools-mcp` 暴露的全部 15 个 MCP 工具完整参考，包含上游端点、`stdio` 与 Streamable HTTP 模式差异、参数表、前置校验规则及 DeepSeek 官方 API 文档链接。

## 工具总览

| 工具名称 | 上游端点 | 模式（`stdio` / HTTP） | 主要限制 | 详情链接 |
| --- | --- | --- | --- | --- |
| `deepseek_create_chat_completion` | `POST /chat/completions`（自动路由 `/beta/chat/completions`） | 只读 / 只读 | `stream: false`；`max_tokens`: `1–393,216`；`stop`: `1–16`（每项 `<= 512 B`） | [详情](#deepseek_create_chat_completion) |
| `deepseek_create_response` | `POST /responses` | 只读 / 只读 | `stream: false`；无状态（`input` 与 `instructions` 至少传一个） | [详情](#deepseek_create_response) |
| `deepseek_create_message` | `POST /anthropic/v1/messages` | 只读 / 只读 | `stream: false`；引用 `file` 时自动附带 `anthropic-beta` 请求头；`stop_sequences`: `1–16`（每项 `<= 512 B`） | [详情](#deepseek_create_message) |
| `deepseek_create_completion` | `POST /beta/completions` | 只读 / 只读 | `stream: false`；`echo: true` 与 `suffix`/`logprobs` 互斥 | [详情](#deepseek_create_completion) |
| `deepseek_list_models` | `GET /models` | 只读 / 只读 | — | [详情](#deepseek_list_models) |
| `deepseek_get_user_balance` | `GET /user/balance` | 只读 / 只读 | — | [详情](#deepseek_get_user_balance) |
| `deepseek_create_file` | `POST /files` | 写入远端 / 写入远端 | 图片 64 MiB；PDF/Word/PPT 100 MiB；文本/表格/电子书 32 MiB；文件名 512 B；25 GiB / 10,000 文件 | [详情](#deepseek_create_file) |
| `deepseek_list_files` | `GET /files` | 只读 / 只读 | `limit`: `1–1,000`（默认 `1,000`） | [详情](#deepseek_list_files) |
| `deepseek_retrieve_file` | `GET /files/:file_id` | 只读 / 只读 | — | [详情](#deepseek_retrieve_file) |
| `deepseek_delete_file` | `DELETE /files/:file_id` | 破坏性 / 破坏性 | 标注 `destructiveHint: true` | [详情](#deepseek_delete_file) |
| `deepseek_search` | `POST /v1/tools/search` | 只读 / 只读 | `count`: `1–50`；查询词 `1–10,000` 字符；图片 32 MiB；请求体 48 MiB；100 QPS | [详情](#deepseek_search) |
| `deepseek_fetch` | `POST /v1/tools/fetch` | 只读 / 只读 | HTTP/HTTPS URL，最长 8,192 字符，禁止凭据；25 QPS（另有单域名限制） | [详情](#deepseek_fetch) |
| `deepseek_ocr` | `POST /v1/tools/ocr` | 只读 / 只读 | 100 MiB、1,000 页、180s 总时长、最多 15 并发任务；文件名 512 B | [详情](#deepseek_ocr) |
| `deepseek_tts` | `POST /v1/tools/tts` | 写入文件 / 只读（不落盘） | 10,000 计费字符（汉字=2，其他=1），请求体 64 KiB，最长 30 分钟音频，最多 50 并发请求；`stdio` 标注 `destructiveHint: true`，HTTP 为 `false` | [详情](#deepseek_tts) |
| `deepseek_asr` | `POST /v1/tools/asr` | 只读 / 只读 | 8 MiB、120 秒、最多 50 并发请求；文件名 512 B | [详情](#deepseek_asr) |

> [!NOTE]
> **范围与传输模式行为说明：**
> - 全部四个推理工具（`deepseek_create_chat_completion`、`deepseek_create_response`、`deepseek_create_message`、`deepseek_create_completion`）均固定以 `stream: false` 调用（MCP 工具调用为单次请求/响应模式）。
> - `deepseek_tts` 仅封装 HTTP 流式接口（`POST /v1/tools/tts`），不包含 WebSocket 流式接口（`wss://api.deepseek.com/v1/tools/tts`）。
> - 仅 `deepseek_delete_file` 与 `stdio` 模式下的 `deepseek_tts` 标注 `destructiveHint: true`（Streamable HTTP 模式下 `deepseek_tts` 标注 `readOnlyHint: true` 且 `destructiveHint: false`）。
> - Streamable HTTP 模式下，`deepseek_create_file`、`deepseek_ocr`、`deepseek_asr`、`deepseek_search` 与 `deepseek_tts` 使用严格 Schema（`z.strictObject`），直接拒绝已禁用的参数（如 `file_path`、`image_path`、`output_path`、`overwrite`、`return_audio: "never"`、`MCP_HTTP_ALLOW_REMOTE_FILE_URLS=false` 时的 `file_url`，以及 `MCP_HTTP_ARTIFACTS_ENABLED=false` 时的 `artifact_id` / `return_audio: "artifact_only"`）。

## 推理工具

全部四个推理工具均使用 `DEEPSEEK_INFERENCE_TIMEOUT_MS` 超时（默认 `300000` ms），在 `stdio` 与 Streamable HTTP 模式下输入 Schema 完全一致。

### `deepseek_create_chat_completion`

- **端点：** `POST /chat/completions` —— 当任意 `assistant` 消息设置 `prefix: true` 或任意函数工具设置 `strict: true` 时，自动路由到 `POST /beta/chat/completions`。
- **官方文档：** [Chat Completions](https://api-docs.deepseek.com/zh-cn/api/create-chat-completion/)
- **模式：** 只读（`readOnlyHint: true`、`idempotentHint: false`、`openWorldHint: true`）。
- **必填：** `model`（如 `"deepseek-flash"`、`"deepseek-v4-pro"`）、`messages`（至少 1 条消息；支持 `system`、`user`、`assistant`、`tool`、`latest_reminder` 角色）。
- **主要参数：**
  - `thinking`：`{ type: "enabled" | "disabled" }` —— 指定时覆盖 `reasoning_effort`。匹配 `deepseek-reasoner*`、`deepseek-v4*`、`deepseek-flash*` 的模型默认开启思考模式，`deepseek-chat` 默认不开启。
  - `reasoning_effort`：`"none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"`（`"none"` 关闭；`"low"`/`"high"`/`"max"` 开启，默认 `"high"`；`"minimal"` → `"low"`，`"medium"`/`"xhigh"` → `"high"`）。
  - `max_tokens`：整数 `1–393,216`。
  - `response_format`：`{ type: "text" | "json_object" }`。
  - `stop`：字符串或 `1–16` 个非空字符串组成的数组，每项 `<= 512` UTF-8 字节。
  - `temperature`：`[0, 2]`（默认 `1`；思考模式下忽略）。
  - `top_p`：`(0, 1]`。
  - `tools`：`function` 工具（名称 `1–128` 字符，匹配 `^[a-zA-Z0-9_-]+$`，可选 `strict: true`）、`deepseek_web_search` 或 `deepseek_read_url`。
  - `tool_choice`：`"none" | "auto" | "required" | { type: "function", function: { name } }`。
  - `safety_check`：`{ level: "low" | "high" }`。
  - `title`：`{ enabled: boolean }`。
  - `logprobs`：布尔值。
  - `top_logprobs`：整数 `0–20`（须配合 `logprobs: true`）。
  - `user_id`：字符串 `<= 512` UTF-8 字节。
- **前置校验：**
  - `latest_reminder` 必须紧邻在 `user` 消息之前（其 `"<date>,<weekday>,<location>,<platform>,<language>"` 格式仅作约定，不在客户端解析）。
  - `file` 内容块必须在 `file_id` 与 `file_data`（base64 data URL）中**二选一**，且 `filename` 仅允许与 `file_data` 搭配使用。
  - `image_url.url` 必须为合法 HTTP/HTTPS URL（`<= 8,192` 字符，禁止凭据）或 base64 data URL。
  - 指定 `top_logprobs` 时 `logprobs` 必须为 `true`。
  - 拒绝重复的函数工具名称。
  - 思考模式下拒绝指定具体函数 `tool_choice` 与 `tool_choice: "required"`；且只要声明了 `deepseek_web_search` 或 `deepseek_read_url`，即使关闭思考模式也拒绝强制 `tool_choice`（请改用 `"auto"` 或 `"none"`）。
  - 开启思考模式或联网工具时请预留充足的 `max_tokens`（如 `>= 1,024`），避免思考 token 耗尽配额导致 `finish_reason: "length"` 且可见 `content` 为空。

### `deepseek_create_response`

- **端点：** `POST /responses`（OpenAI Responses 格式）。
- **官方文档：** [Responses](https://api-docs.deepseek.com/zh-cn/api/create-response/)
- **模式：** 只读（`readOnlyHint: true`、`idempotentHint: false`、`openWorldHint: true`）。
- **必填：** `model`，以及 `input`（字符串或 item 数组）与 `instructions` 至少传一个。
- **主要参数：**
  - `reasoning`：`{ effort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" }`（`"none"` 关闭；`"low"`/`"high"`/`"max"` 开启；`"minimal"` → `"low"`，`"medium"`/`"xhigh"` → `"high"`）。
  - `max_output_tokens`：整数 `>= 1`。
  - `temperature`：`[0, 2]`（默认 `1`；思考模式下忽略）。
  - `top_p`：`(0, 1]`。
  - `text`：`{ format?: { type: "text" | "json_object" | "json_schema", name?, schema? } }`（`type` 为 `"json_schema"` 时必填 `name` 与 `schema`）。
  - `tools`：`function`（`name`/`description`/`parameters` 位于顶层）、`custom`（`name` 仅支持 `"apply_patch"`）、`web_search`、客户端 `tool_search`（须设 `execution: "client"`）、`deepseek_web_search`、`deepseek_read_url`。
  - `tool_choice`：`"none" | "auto" | "required" | { type: "function", name }`。
  - `top_logprobs`：整数 `0–20`。
  - `user`：字符串 `<= 512` UTF-8 字节。
  - `safety_check`：`{ level: "low" | "high" }`。
  - `title`：`{ enabled: boolean }`。
- **前置校验：**
  - `input` 与 `instructions` 至少一项非空。
  - 禁止 `assistant` 消息携带 `input_image`。
  - 强制 `input_image` 中 `image_url` 与 `file_id` 互斥，并要求 `input_file` 提供字符串 `file_id`。
  - 禁止将 `web_search` 或 `tool_search` 与 `deepseek_web_search` 或 `deepseek_read_url` 混用。
  - 声明了 `deepseek_web_search` 或 `deepseek_read_url` 时拒绝强制 `tool_choice`（`"required"` 或 `{ type: "function", name }`，请改用 `"auto"` 或 `"none"`）。
  - 校验函数名格式（`^[a-zA-Z0-9_-]+$`，`1–128` 字符）与唯一性、`custom` 工具名称 `"apply_patch"`、`tool_search` 的 `execution: "client"` 以及 `json_schema` 必填字段（`name` + `schema`）。

### `deepseek_create_message`

- **端点：** `POST /anthropic/v1/messages`（兼容 Anthropic Messages API）。当任意 `image` 或 `document` 内容块（含 `tool_result.content` 嵌套内部）使用 `source.type: "file"` 时，自动附加 `anthropic-beta: files-api-2025-04-14` 请求头。
- **官方文档：** [Messages](https://api-docs.deepseek.com/zh-cn/api/create-message/)
- **模式：** 只读（`readOnlyHint: true`、`idempotentHint: false`、`openWorldHint: true`）。
- **必填：** `model`（如 `"deepseek-flash"`、`"deepseek-v4-pro"`）、`messages`（至少 1 条消息；支持 `user`、`assistant`、`system`、`latest_reminder` 角色）。
  - *Claude 模型别名说明：* Schema 描述中标注了 DeepSeek 上游别名映射（`claude-opus*` → `deepseek-v4-pro`，其他 `claude*` → `deepseek-flash`）。本服务原样透传 `model` 给 DeepSeek，不在客户端改写。
- **主要参数：**
  - `system`：顶层系统提示词（字符串或内容块数组）。
  - `max_tokens`：整数 `>= 1`（DeepSeek HTTP API 中可选；计入思考 token）。
  - `thinking`：`{ type: "enabled" | "disabled" | "adaptive", budget_tokens?: integer >= 0 }`（`"enabled"`/`"adaptive"` 开启思考；`"disabled"` 关闭；覆盖 `output_config.effort`；`budget_tokens` 为兼容字段，DeepSeek 服务端忽略）。
  - `output_config`：`{ effort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "ultra" | "max" }`（`"none"` 关闭；`"low"`/`"high"`/`"max"` 开启，默认 `"high"`；别名 `"minimal"` → `"low"`，`"medium"`/`"xhigh"` → `"high"`，`"ultra"` → `"max"`）。
  - `stop_sequences`：`1–16` 个非空字符串组成的数组，每项 `<= 512` UTF-8 字节。
  - `temperature`：`[0, 2]`（非思考模式生效；思考模式固定为 `1.0`）。
  - `top_p`：`(0, 1]`。
  - `tools`：客户端工具（省略 `type` 或设 `"custom"`）与服务端工具（`deepseek_web_search`、`deepseek_read_url`、`web_search_*`，如 `web_search_20250305`）；支持 `defer_loading: true`。
  - `tool_choice`：`{ type: "none" | "auto" | "any" | "tool", name?, disable_parallel_tool_use? }`（`disable_parallel_tool_use` 仅为兼容接受，DeepSeek 服务端忽略）。
  - `metadata`：`{ user_id?: string }`（`<= 512` UTF-8 字节；其他 metadata 字段忽略）。
  - `safety_check`：`{ level: "low" | "high" }`。
  - `title`：`{ enabled: boolean }`。
- **前置校验：**
  - `user` 消息中所有 `tool_result` 必须位于文本/图片块之前。
  - `system` 消息不能出现在 `assistant tool_use` 块与其 `tool_result` 之间。
  - `latest_reminder` 必须紧邻在 `user` 消息之前（其 `"<date>,<weekday>,<location>,<platform>,<language>"` 格式仅作约定）。
  - `source.type: "file"` 校验 `file_id` 并自动附加 `anthropic-beta: files-api-2025-04-14`（包括 `tool_result.content` 内嵌套的块）；`source.type: "url"` 校验 `source.url`（`<= 8,192` 字符、HTTP/HTTPS、禁止凭据）。
  - 拒绝重复工具名；禁止将 `deepseek_web_search`/`deepseek_read_url` 与其他服务端工具或 `defer_loading: true` 混用；若存在 `defer_loading: true` 的工具，至少须有一个工具未设置该标记。
  - 思考模式下（`deepseek-reasoner*`、`deepseek-v4*`、`deepseek-flash*` 默认开启，`deepseek-chat` 默认关闭），拒绝 `tool_choice.type: "tool"`，且仅声明客户端工具时拒绝 `"any"`。只要声明了 `deepseek_web_search` 或 `deepseek_read_url`，即使关闭思考模式也拒绝强制 `tool_choice`（`"any"` 或 `"tool"`）。`tool_choice.name` 不可指定为 `deepseek_web_search` 或 `deepseek_read_url`。

### `deepseek_create_completion`

- **端点：** `POST /beta/completions`（FIM，Fill-In-the-Middle 补全）。
- **官方文档：** [FIM 补全（Beta）](https://api-docs.deepseek.com/zh-cn/api/create-completion/)
- **模式：** 只读（`readOnlyHint: true`、`idempotentHint: false`、`openWorldHint: true`）。
- **必填：** `model`、`prompt`。
- **主要参数：** `suffix`、`echo`、`logprobs`（`0–20`）、`max_tokens`（`>= 0`）、`stop`（字符串或 `1–16` 个非空字符串组成的数组，每项 `<= 512` UTF-8 字节）、`temperature`（`[0, 2]`，默认 `1`）、`top_p`（`(0, 1]`，默认 `1`）。
- **前置校验：** 禁止 `echo: true` 与 `suffix` 或 `logprobs` 同时使用；校验 `stop` 序列数量与 UTF-8 字节上限。
- **上游注意事项：** 部分模型（如 `deepseek-flash`）在 `/beta/completions` 请求 `logprobs` 时可能返回 `0`/`-9999` 占位值或异常补全文本。

## 模型与余额工具

两个工具均无需参数，使用 `DEEPSEEK_TIMEOUT_MS` 超时（默认 `60000` ms），在 `stdio` 与 Streamable HTTP 模式下行为完全一致。

### `deepseek_list_models`

- **端点：** `GET /models`
- **官方文档：** [获取模型列表](https://api-docs.deepseek.com/zh-cn/api/list-models/)
- **模式：** 只读（`readOnlyHint: true`、`idempotentHint: true`、`openWorldHint: true`）。
- **参数：** 无。
- **返回：** `{ object: "list", data: [...] }`，包含每个模型的 `id`、`owned_by` 以及可选的能力元数据（`name`、`context_window`、`max_output_tokens`、`input_modalities`、`output_modalities`、`effort`、`api_capabilities`）。

### `deepseek_get_user_balance`

- **端点：** `GET /user/balance`
- **官方文档：** [查询余额](https://api-docs.deepseek.com/zh-cn/api/get-user-balance/)
- **模式：** 只读（`readOnlyHint: true`、`idempotentHint: true`、`openWorldHint: true`）。
- **参数：** 无。
- **返回：** `{ is_available, balance_infos }`，按币种（`CNY` / `USD`）提供 `total_balance`、`granted_balance` 与 `topped_up_balance`。

## Files API 工具

### `deepseek_create_file`

- **端点：** `POST /files`（使用 `DEEPSEEK_FILES_TIMEOUT_MS` 超时，默认 `210000` ms）。
- **官方文档：** [上传文件](https://api-docs.deepseek.com/zh-cn/api/create-file/)
- **模式：** 写入远端（`readOnlyHint: false`、`destructiveHint: false`、`idempotentHint: false`、`openWorldHint: true`）。

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `purpose` | `"user_data" \| "text_recognition" \| "rich_layout_recognition"` | 是 | `user_data`（图片最大 64 MiB；文本/表格/电子书最大 32 MiB）或文档解析（PDF/Word/PPT/图片最大 100 MiB）。 |
| `file_path` | `string` | 多选一（仅 `stdio`） | 本地文件路径（HTTP 模式禁用并拒绝）。 |
| `file_base64` | `string` | 多选一 | 纯标准 Base64 文件内容（不含 `data:` 前缀）。 |
| `file_url` | `string` | 多选一 | 服务端带 SSRF 防护拉取的公网 HTTP/HTTPS URL（禁止凭据，最长 8,192 字符；HTTP 模式在 `MCP_HTTP_ALLOW_REMOTE_FILE_URLS=false` 时移除并拒绝）。 |
| `artifact_id` | `string` | 多选一（仅 HTTP） | 通过 `POST <mcp-path>/artifacts` 预上传（或由 `deepseek_tts` 生成）的临时产物 ID。仅在 HTTP 模式且 `MCP_HTTP_ARTIFACTS_ENABLED=true` 时可用。 |
| `filename` | `string` | 使用 `file_base64` 时必填 | 纯文件名（禁止 `/`、`\`、`:` 与控制字符，UTF-8 最大 512 字节）；使用 `file_path`、`file_url` 或 `artifact_id` 时可作为覆盖名。 |
| `expires_after_seconds` | `integer` | 否 | 文件有效期（秒，范围 `3,600–2,592,000`，即 1 小时至 30 天），自动附加 `expires_after[anchor]=created_at`。不传则永久保留。 |

- 在已启用的输入源中**且仅提供一项**（`stdio` 模式：`file_path`、`file_base64` 或 `file_url`；HTTP 模式：`file_base64`，以及启用时的 `file_url` 与/或 `artifact_id`）。
- 上传文档时严格将 `purpose` 字段放在 `file` 之前。
- 对于超过 `32 MiB` 的 `user_data` 文件，服务端会检查图片魔数并拒绝非图片文件（仅 `JPEG`、`PNG`、`GIF`、`WebP` 支持最高 `64 MiB`）。
- 账户配额：总容量 `25 GiB`、最多 `10,000` 个文件。
- 对于文档解析用途，服务端解析完成后才会返回响应；客户端断开连接**不会**取消服务端解析（若解析完成仍会计费）。
- 返回 `{ id, object, bytes, created_at, filename, purpose, expires_at? }`。

### `deepseek_list_files`

- **端点：** `GET /files`
- **官方文档：** [列出文件](https://api-docs.deepseek.com/zh-cn/api/list-files/)
- **模式：** 只读（`readOnlyHint: true`、`idempotentHint: true`、`openWorldHint: true`）。

| 参数 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `after` | `string` | — | 分页游标（`file_id`），返回排在该文件之后的文件。 |
| `limit` | `integer` | `1000` | 返回文件数量（`1–1,000`）。 |
| `order` | `"asc" \| "desc"` | `"asc"` | 按创建时间排序。 |
| `purpose` | `"user_data" \| "text_recognition" \| "rich_layout_recognition"` | — | 按用途过滤。 |

返回 `{ object: "list", data: [...], first_id, last_id, has_more }`。以 OCR/文档解析用途上传的文件仅在解析成功后出现。

### `deepseek_retrieve_file`

- **端点：** `GET /files/:file_id`
- **官方文档：** [查询文件](https://api-docs.deepseek.com/zh-cn/api/retrieve-file/)
- **模式：** 只读（`readOnlyHint: true`、`idempotentHint: true`、`openWorldHint: true`）。

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `file_id` | `string` | 是 | 要查询的文件 ID（如 `file-api-...`）。拒绝空值、`.`、`..` 及 `[/\\\0?#\s]`。客户端不限制最大长度。 |

返回 `{ id, object, bytes, created_at, filename, purpose, expires_at? }`。

### `deepseek_delete_file`

- **端点：** `DELETE /files/:file_id`
- **官方文档：** [删除文件](https://api-docs.deepseek.com/zh-cn/api/delete-file/)
- **模式：** 破坏性（`readOnlyHint: false`、`destructiveHint: true`、`idempotentHint: false`、`openWorldHint: true`）。

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `file_id` | `string` | 是 | 要删除的文件 ID（如 `file-api-...`）。拒绝空值、`.`、`..` 及 `[/\\\0?#\s]`。客户端不限制最大长度。 |

返回 `{ id, object: "file", deleted: true }`，标注 `destructiveHint: true`。

## 网页工具

两个工具均使用 `DEEPSEEK_TIMEOUT_MS` 超时（默认 `60000` ms）。

### `deepseek_search`

- **端点：** `POST /v1/tools/search`
- **官方文档：** [网页搜索](https://api-docs.deepseek.com/zh-cn/api/search/)
- **模式：** 只读（`readOnlyHint: true`、`idempotentHint: false`、`openWorldHint: true`）。

| 参数 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `type` | `"text" \| "text_to_image" \| "image_to_image"` | `"text"` | 搜索模式。 |
| `query` | `string` | — | `1–10,000` Unicode 字符，不能全为空白。`text` 和 `text_to_image` 必填；`image_to_image` 可选（作为辅助检索词）。 |
| `image_url` | `string` | — | 查询图片的 HTTP/HTTPS URL（禁止凭据，最长 8,192 字符）。仅 `image_to_image` 可用。 |
| `image_base64` | `string` | — | 纯标准 Base64 图片（不含 `data:` 前缀，解码后不超过 32 MiB）。仅 `image_to_image` 可用。 |
| `image_path` | `string` | — | 本地 JPEG、PNG、GIF 或 WebP 图片路径（不超过 32 MiB）。仅 `image_to_image` 且 `stdio` 模式可用（HTTP 模式禁用并拒绝）。 |
| `artifact_id` | `string` | — | 通过 `POST <mcp-path>/artifacts` 上传的临时产物 ID（不超过 32 MiB）。仅 `image_to_image` 且 HTTP 模式 `MCP_HTTP_ARTIFACTS_ENABLED=true` 时可用。 |
| `image_region` | `{ x_min?, y_min?, x_max?, y_max? }` | 整图 | 相对裁剪区域 `[0, 1]`，需满足 `x_max > x_min` 且 `y_max > y_min`。仅 `image_to_image` 可用。 |
| `count` | `integer` | `10` | 返回结果数量（`1–50`）。 |
| `ori_question` | `string \| null` | — | 触发搜索的用户原始问题（`1–10,000` 字符），用于辅助理解意图。 |
| `localization` | `string` | — | 可选 IP 地址，用于优先返回本地化结果。 |
| `need_content` | `boolean` | `false` | 是否返回网页正文（文本搜索为 `string`，图片搜索为图文分段数组）。 |
| `max_summary_chars` | `integer` | — | 可选的单条结果 `summary` 字符上限（`0–10,000`；`0` 省略摘要文本，`1` 截断为 `"…"`，其余末尾加 `"…"`）；不传则原样返回上游摘要。 |

- 使用 `image_to_image` 时，必须在已启用的输入源中**且仅提供一项**（`stdio` 模式：`image_url`、`image_base64` 或 `image_path`；HTTP 模式：`image_url`、`image_base64` 或启用时的 `artifact_id`）。
- 单张图片上限 `32 MiB`；序列化后请求体上限 `48 MiB`。
- Schema 声明的搜索运算符原样支持：`site:`、`-site:`、`-`、`-"..."`、`"..."`、`lang:`、`after:`、`before:`。`query` 会原样透传给 DeepSeek 而不做客户端运算符解析（因此下方示例中的 `OR` 也会原样透传）。
- 图片搜索返回的临时 `image.url` 和 `image.thumbnail_url` 会在 **7 天**后过期；`image.originurl` 可能缺省、带短时签名、被防盗链/反爬拦截（`HTTP 400: unable to fetch image from 'image.url'`）或无法访问，失败时可回退到 `image_base64`、`artifact_id`（HTTP）或 `image_path`（`stdio`）。
- 上游速率限制：`100 QPS`。

```json
{
  "type": "text",
  "query": "DeepSeek site:github.com OR site:huggingface.co lang:en",
  "count": 5,
  "need_content": true
}
```

### `deepseek_fetch`

- **端点：** `POST /v1/tools/fetch`
- **官方文档：** [网页抓取](https://api-docs.deepseek.com/zh-cn/api/fetch/)
- **模式：** 只读（`readOnlyHint: true`、`idempotentHint: false`、`openWorldHint: true`）。

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `url` | `string` | 是 | 含 host 的 HTTP/HTTPS URL，禁止用户名/密码，最长 8,192 字符。 |

返回 `{ title, content }`，其中 `content` 为提取出的 Markdown 正文。上游速率限制：`25 QPS`（另有单域名限制）。

## 多模态工具

### `deepseek_ocr`

- **端点：** `POST /v1/tools/ocr`（使用 `DEEPSEEK_OCR_TIMEOUT_MS` 超时，默认 `210000` ms）。
- **官方文档：** [OCR](https://api-docs.deepseek.com/zh-cn/api/ocr/)
- **模式：** 只读（`readOnlyHint: true`、`idempotentHint: true`、`openWorldHint: true`）。

| 参数 | 类型 | 必填 / 默认值 | 说明 |
| --- | --- | --- | --- |
| `purpose` | `"text_recognition" \| "rich_layout_recognition"` | 是 | `text_recognition` 对不含图片的 Word/PPT 直接提取文字、其余逐页识别；`rich_layout_recognition` 对所有文件逐页版面识别。 |
| `file_path` | `string` | 多选一（仅 `stdio`） | 本地文件路径（支持 PDF、DOC/DOCX、PPT/PPTX、PNG、JPEG、WebP、GIF、BMP、TIFF；最大 100 MiB、1,000 页）。HTTP 模式禁用并拒绝。 |
| `file_base64` | `string` | 多选一 | 纯标准 Base64 文件内容（不含 `data:` 前缀，解码后最大 100 MiB）。 |
| `file_url` | `string` | 多选一 | 服务端带 SSRF 防护拉取的公网 HTTP/HTTPS URL（禁止凭据，最长 8,192 字符，最大 100 MiB；HTTP 模式在 `MCP_HTTP_ALLOW_REMOTE_FILE_URLS=false` 时移除并拒绝）。 |
| `artifact_id` | `string` | 多选一（仅 HTTP） | 通过 `POST <mcp-path>/artifacts` 预上传的临时产物 ID（最大 100 MiB）。仅在 HTTP 模式且 `MCP_HTTP_ARTIFACTS_ENABLED=true` 时可用。 |
| `filename` | `string` | 使用 `file_base64` 时必填 | 纯文件名（禁止 `/`、`\`、`:` 与控制字符，UTF-8 最大 512 字节）；使用 `file_path`、`file_url` 或 `artifact_id` 时可作为覆盖名。 |
| `strip_layout_tokens` | `boolean` | `false` | 设为 `true` 时移除 `pages[].text` 中的 `<｜ref｜>` 与 `<｜box｜>` 布局标签，同时保留 Markdown/代码缩进；默认为 `false`（原样保留模型输出）。 |

- 在已启用的输入源中**且仅提供一项**（`stdio` 模式：`file_path`、`file_base64` 或 `file_url`；HTTP 模式：`file_base64`，以及启用时的 `file_url` 与/或 `artifact_id`）。
- 表单仅发送 `purpose` 和 `file` 两个字段（DeepSeek 会对多余字段返回 HTTP 400）。
- 透明处理 JSON 响应前的保活换行符，并检测以 HTTP 200 返回的 `{ "error": ... }` 错误体，以 `isError: true` 返回并附带可重试提示。
- 默认（`strip_layout_tokens: false`）原样保留 `pages[].text` 输出（包括 `<｜ref｜>`、`<｜box｜>` 标签及 `0–1000` 归一化坐标）以及 `finish_reason`（`"stop"` 或 `"length"`）。
- 上游限制：`100 MiB`、`1,000` 页、`180s` 识别窗口、每账户最多 `15` 个并发任务。
- 客户端断开连接**不会**取消服务端已开始的 OCR 任务。

### `deepseek_tts`

- **端点：** `POST /v1/tools/tts`（仅 HTTP 流式模式，不含 WebSocket 流式接口；使用 `DEEPSEEK_TTS_TIMEOUT_MS` 超时，默认 `180000` ms）。
- **官方文档：** [语音合成](https://api-docs.deepseek.com/zh-cn/api/tts/)
- **模式：** `stdio` 写入文件（`readOnlyHint: false`、`destructiveHint: true`）；Streamable HTTP 只读、不落盘（`readOnlyHint: true`、`destructiveHint: false`）。

| 参数 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `text` | `string` | *（必填）* | 非空白文本（自动检测语种；最多 `10,000` 计费字符，汉字 = `2`、其他 = `1`；JSON 请求体最大 `64 KiB`）。 |
| `voice_id` | `"stella" \| "tide"` | `"stella"` | `"stella"`（女声）或 `"tide"`（男声）。 |
| `format` | `"wav" \| "pcm"` | `"wav"` | `"wav"`（`audio/wav`）或 `"pcm"`（24 kHz 16 位有符号单声道原始 PCM，`audio/pcm`）。 |
| `filter_markdown` | `boolean` | `true` | 朗读前是否过滤 Markdown 格式。 |
| `output_path` | `string` | 自动生成（仅 `stdio`） | 本地输出文件路径（仅 `stdio` 模式可用，HTTP 模式禁用并拒绝）；未指定时写入 `DEEPSEEK_TTS_OUTPUT_DIR` 下的唯一文件。 |
| `overwrite` | `boolean` | `false`（仅 `stdio`） | `stdio` 模式下是否允许覆盖 `output_path` 处已存在的文件（HTTP 模式禁用并拒绝），默认为 `false` 以防误覆盖。 |
| `return_audio` | `stdio`：`"auto" \| "always" \| "never" \| "text_base64"`；HTTP：`"auto" \| "always" \| "text_base64"`（启用产物时增加 `"artifact_only"`） | `"auto"` | 控制音频返回方式，详见下方对比表。 |

`return_audio` 在两种传输模式下的行为对比：

| 取值 | `stdio` 模式 | Streamable HTTP 模式 |
| --- | --- | --- |
| `"auto"`（默认） | 写入磁盘；仅在 `byte_length <= DEEPSEEK_TTS_MAX_INLINE_BYTES`（默认 `1 MiB`）时附带内联 MCP `audio` 块。 | 不落盘；附带 MCP `audio` 块并写入临时产物（如已启用）。 |
| `"always"` | 写入磁盘；始终附带 MCP `audio` 块。 | 不落盘；附带 MCP `audio` 块并写入临时产物（如已启用）。 |
| `"text_base64"` | 写入磁盘；将 `audio_base64` 嵌入 JSON 文本块。 | 不落盘；将 `audio_base64` 嵌入 JSON 文本块并写入临时产物（如已启用）。 |
| `"never"` | 写入磁盘；仅返回路径与元数据（`audio_included: false`）。 | 严格 HTTP Schema 直接拒绝。 |
| `"artifact_only"` | 不可用。 | 仅启用产物时可用。返回元数据与 `artifact_id`/`download_path`（配置时含 `download_url`）。上限为 `min(MCP_HTTP_MAX_TTS_BYTES, min(maxItemBytes, maxTotalBytes, maxOwnerBytes))`。 |

- **`stdio` 落盘上限与安全性：** 合成音频（上限由 `DEEPSEEK_TTS_MAX_BYTES` 控制，默认 `64 MiB`）先流式写入同级临时文件，完成后原子重命名为目标文件；中断或 0 字节流会按失败处理并自动清理临时文件。
- **HTTP 内存上限与后端异常细节：** 不写入本地磁盘；上游音频响应流在进程内存中缓冲（上限为 `MCP_HTTP_MAX_TTS_BYTES`，默认 `16 MiB`），再写入所配置的产物后端（`memory`、`redis`、`postgres` 或 `hybrid`）。若产物存储失败，`"auto"`、`"always"` 与 `"text_base64"` 会静默跳过产物存储（`"auto"`/`"always"` 在 `note` 中追加跳过说明），仅 `"artifact_only"` 会以 `isError: true` 返回失败。
- 返回 `billed_char_estimate` 及 `byte_length`、`audio_included`、`format`、`mime_type`、`voice_id`、`filter_markdown` 和传输模式相关字段（`stdio` 返回 `output_path`；HTTP 返回 `artifact_id`/`download_path`/`download_url`/`expires_at`）。
- 上游限制：单次最长 `30` 分钟音频，每账户最多 `50` 个并发请求。

```json
{
  "text": "Hello from DeepSeek!",
  "voice_id": "stella",
  "format": "wav",
  "return_audio": "auto"
}
```

### `deepseek_asr`

- **端点：** `POST /v1/tools/asr`（使用 `DEEPSEEK_ASR_TIMEOUT_MS` 超时，默认 `180000` ms）。
- **官方文档：** [语音识别](https://api-docs.deepseek.com/zh-cn/api/asr/)
- **模式：** 只读（`readOnlyHint: true`、`idempotentHint: true`、`openWorldHint: true`）。

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `file_path` | `string` | 多选一（仅 `stdio`） | 本地 16 位 PCM WAV（8/16/22.05/24/32/44.1/48 kHz）或 Ogg Opus 音频路径（最大 8 MiB、120 秒）。HTTP 模式禁用并拒绝。 |
| `file_base64` | `string` | 多选一 | 纯标准 Base64 音频内容（不含 `data:` 前缀，解码后最大 8 MiB）。 |
| `file_url` | `string` | 多选一 | 服务端带 SSRF 防护拉取的公网 HTTP/HTTPS URL（禁止凭据，最长 8,192 字符，最大 8 MiB；HTTP 模式在 `MCP_HTTP_ALLOW_REMOTE_FILE_URLS=false` 时移除并拒绝）。 |
| `artifact_id` | `string` | 多选一（仅 HTTP） | 由 `deepseek_tts` 返回（支持零 Base64 的 TTS → ASR 闭环）或通过 `POST <mcp-path>/artifacts` 上传的临时产物 ID。仅在 HTTP 模式且 `MCP_HTTP_ARTIFACTS_ENABLED=true` 时可用。 |
| `filename` | `string` | 使用 `file_base64` 时必填 | 纯文件名（禁止 `/`、`\`、`:` 与控制字符，UTF-8 最大 512 字节）；使用 `file_path`、`file_url` 或 `artifact_id` 时可作为覆盖名。 |

- 在已启用的输入源中**且仅提供一项**（`stdio` 模式：`file_path`、`file_base64` 或 `file_url`；HTTP 模式：`file_base64`，以及启用时的 `file_url` 与/或 `artifact_id`）。
- 语种自动检测；双声道音频仅识别左声道。
- 上游限制：`8 MiB`、`120` 秒、每账户最多 `50` 个并发请求。
- 返回 `{ request_id, text, duration_ms }`。

## DeepSeek 官方 API 参考文档

- **推理接口：** [Chat Completions](https://api-docs.deepseek.com/zh-cn/api/create-chat-completion/) · [Responses](https://api-docs.deepseek.com/zh-cn/api/create-response/) · [Messages](https://api-docs.deepseek.com/zh-cn/api/create-message/) · [FIM 补全（Beta）](https://api-docs.deepseek.com/zh-cn/api/create-completion/)
- **模型与账户：** [获取模型列表](https://api-docs.deepseek.com/zh-cn/api/list-models/) · [查询余额](https://api-docs.deepseek.com/zh-cn/api/get-user-balance/)
- **Files API：** [上传文件](https://api-docs.deepseek.com/zh-cn/api/create-file/) · [列出文件](https://api-docs.deepseek.com/zh-cn/api/list-files/) · [查询文件](https://api-docs.deepseek.com/zh-cn/api/retrieve-file/) · [删除文件](https://api-docs.deepseek.com/zh-cn/api/delete-file/)
- **网页与多模态：** [网页搜索](https://api-docs.deepseek.com/zh-cn/api/search/) · [网页抓取](https://api-docs.deepseek.com/zh-cn/api/fetch/) · [OCR](https://api-docs.deepseek.com/zh-cn/api/ocr/) · [语音合成](https://api-docs.deepseek.com/zh-cn/api/tts/) · [语音识别](https://api-docs.deepseek.com/zh-cn/api/asr/)

---

← 上一篇：[内置技能](skills.md) | 下一篇：[配置项参考](configuration.md) →
