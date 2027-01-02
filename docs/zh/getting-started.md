# 快速开始

[文档首页](README.md) · [English](../getting-started.md) · [← 仓库 README](../../README.md)

两分钟内通过本地 `stdio` 启动 `deepseek-tools-mcp`，用自然语言指令完成端到端验证，并按需跳转至客户端配置与 HTTP 服务部署指南。

## 环境要求

- **Node.js** `>= 22`（自带 `npx`）
- 在 [DeepSeek 开放平台](https://platform.deepseek.com/) 获取的 **API Key**

通过 `npx` 运行时无需手动克隆或构建——它会直接从 npm 下载预构建的包并启动。

## 安装与运行方式

请根据使用场景选择合适的方式。

### 方式一：通过 `npx` 运行（推荐快速上手）

无需全局安装，直接在 MCP 客户端配置中引用包名即可。详见下方[首次 `stdio` 配置](#首次-stdio-配置)。

在终端中快速验证包能否正常启动：

```bash
npx -y @tianeo/deepseek-tools-mcp --help
```

> [!TIP]
> 在 Windows 上，不经 Shell 直接拉起子进程的 MCP 客户端直接配置 `"command": "npx"` 往往会报 `ENOENT`。请改用 `cmd /c npx` 包装，或采用下方方式二全局安装。各平台完整片段见[客户端配置](client-setup.md)。

### 方式二：全局安装（启动最快）

全局安装可消除 `npx` 首次下载冷启动延迟，并避免 Windows 下额外的 Shell 包装：

```bash
npm install -g @tianeo/deepseek-tools-mcp
```

安装后在 MCP 客户端中直接配置 `"command": "deepseek-tools-mcp"`（无需 `args` 数组）。

### 方式三：从源码构建

适合本地开发、调试自定义改动或固定到尚未发布的提交：

```bash
git clone https://github.com/ttianeo/deepseek_tools_mcp.git
cd deepseek_tools_mcp
npm ci && npm run build
```

然后在 MCP 客户端中直接指向编译产物入口：

```json
{
  "mcpServers": {
    "deepseek-tools": {
      "command": "node",
      "args": ["/path/to/deepseek_tools_mcp/dist/index.js"],
      "env": {
        "DEEPSEEK_API_KEY": "your-deepseek-api-key"
      }
    }
  }
}
```

## 首次 `stdio` 配置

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

> [!NOTE]
> `stdio` 模式下服务采用延迟校验 API Key 策略：未配置 `DEEPSEEK_API_KEY` 时仍可启动并响应 `tools/list`，仅在实际调用工具时返回可操作的 `isError: true` 提示。在 Streamable HTTP 模式下，服务端预置的 `DEEPSEEK_API_KEY` 会被忽略，由客户端按请求自行传入密钥。

如需覆盖默认目录或超时等可选项（例如 `DEEPSEEK_TTS_OUTPUT_DIR` 或 `DEEPSEEK_OCR_TIMEOUT_MS`），可在 `"env"` 中添加。完整变量表见[配置参考](configuration.md)。

## 快速验证提示词

接入完成后，可以直接向 AI 客户端发送以下指令验证工具调用：

- **检索并阅读文档**：*"用 `deepseek_search` 在 `site:api-docs.deepseek.com` 搜索最新的 DeepSeek API 更新，再调用 `deepseek_fetch` 抓取最相关的页面。"*
- **识别扫描版 PDF 或图片**：*"使用 `deepseek_ocr` 的 `rich_layout_recognition` 模式识别 `./docs/paper.pdf`，并整理其中的表格内容。"*
- **上传并分析文档**：*"用 `deepseek_create_file` 上传 `./report.pdf`（设置 `expires_after_seconds: 3600`），通过 `deepseek_create_message` 提取关键指标，完成后用 `deepseek_delete_file` 清理。"*
- **语音合成与转写**：*"用 `deepseek_tts`（音色 `stella`）将这段摘要合成为 WAV 文件，或用 `deepseek_asr` 转写 `./meeting.wav`。"*
- **查询模型与余额**：*"调用 `deepseek_list_models` 查看可用模型列表，并用 `deepseek_get_user_balance` 查询账户余额。"*

## 下一步

- 在[客户端配置](client-setup.md)中查看 6 类主流客户端的完整配置。
- 在[HTTP 服务模式](http-service.md)中了解如何部署无状态共享服务。
- 在[二进制传输与临时产物](binary-and-artifacts.md)中了解 HTTP 模式的大文件上传与 TTS 音频获取。
- 在[内置技能](skills.md)中了解随包发布的 SEP-2640 智能体技能。
- 在[工具参考](tools-reference.md)与[配置项参考](configuration.md)中查阅全部参数、限制与环境变量。

---

下一篇：[客户端配置](client-setup.md) →
