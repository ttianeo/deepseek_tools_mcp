# 内置技能

[文档首页](README.md) · [English](../skills.md) · [← 仓库 README](../../README.md)

`deepseek-tools-mcp` 内置 4 份精选智能体技能，指导 MCP 客户端正确选型、遵守参数约束并处理 DeepSeek 接口细节，减少无效重试与上下文浪费。

## SEP-2640 Skills 扩展与 MCP Resources

在 `stdio` 与 Streamable HTTP 两种模式下，全部 4 份技能同时通过两套标准接口暴露：

- **官方 MCP Skills 扩展（SEP-2640）：** 基于 `@modelcontextprotocol/server/ext/skills`，通过 `io.modelcontextprotocol/skills` 扩展提供 `skills/list`、`skills/get` 与 `resources/directory/read`。
- **标准 MCP Resources：** 每份技能的 `SKILL.md` 均可直接通过 `resources/list` 与 `resources/read` 按简洁 URI `skill://<name>/SKILL.md` 读取（无多余命名空间前缀）。

`skills/` 目录已纳入 npm 发布包（`package.json` 的 `files` 字段）及 Docker 镜像中，因此在 `src/`、`dist/`、`npx`、全局安装和容器环境中均有一致的加载路径。

## 内置技能一览

| 技能名称 | 资源 URI | 涵盖工具 | 定位与核心工作流 |
| --- | --- | --- | --- |
| `deepseek-web-research` | `skill://deepseek-web-research/SKILL.md` | `deepseek_search`、`deepseek_fetch` | 搜索模式、运算符、先搜后抓与 `need_content` 取舍、裁剪、7 天链接过期与 QPS 规则 |
| `deepseek-document-ocr` | `skill://deepseek-document-ocr/SKILL.md` | `deepseek_ocr`、`deepseek_create_file`、`deepseek_list_files`、`deepseek_retrieve_file`、`deepseek_delete_file` | OCR 与 Files API 选型、`purpose` 限制、二进制传输、布局标签、有效期与清理要点 |
| `deepseek-audio-workflow` | `skill://deepseek-audio-workflow/SKILL.md` | `deepseek_tts`、`deepseek_asr` | TTS 计费字符预算与分段、`return_audio` 对比、TTS → ASR 闭环与 ASR 格式/声道限制 |
| `deepseek-inference-routing` | `skill://deepseek-inference-routing/SKILL.md` | `deepseek_list_models`、`deepseek_get_user_balance`、`deepseek_create_chat_completion`、`deepseek_create_response`、`deepseek_create_message`、`deepseek_create_completion` | 模型与余额检查、接口选型、Beta 路由、消息顺序、思考模式 `tool_choice` 与重试规范 |

## MCP 客户端如何发现与加载技能

1. **支持 SEP-2640（`io.modelcontextprotocol/skills`）的客户端：** 初始化后调用 `skills/list` 浏览技能名称与摘要，再调用 `skills/get`（或 `resources/directory/read`）读取对应 `SKILL.md` 指南。
2. **仅支持标准 MCP Resources 的客户端：** 调用 `resources/list` 发现 `skill://<name>/SKILL.md` URI，再调用 `resources/read` 读取目标技能内容（例如 `skill://deepseek-audio-workflow/SKILL.md`）。
3. **人工查阅 / 本地源码：** 直接查看仓库中的 `skills/<name>/SKILL.md` 或 `node_modules/@tianeo/deepseek-tools-mcp/skills/`。

> [!TIP]
> 也可以在对话中显式让智能体先加载对应技能，例如：*"先读取 `skill://deepseek-document-ocr/SKILL.md`，再用 OCR 识别 `./invoice.pdf`。"*

## 相关参考

全部 15 个工具的精确参数 Schema、前置校验规则、上游端点与配额上限见[工具参考](tools-reference.md)。

---

← 上一篇：[二进制传输与临时产物](binary-and-artifacts.md) | 下一篇：[工具参考](tools-reference.md) →
