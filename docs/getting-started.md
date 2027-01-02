# Getting Started

[Docs](README.md) · [简体中文](zh/getting-started.md) · [← Repo README](../README.md)

Get `deepseek-tools-mcp` running in under two minutes over local `stdio`, verify your setup with natural-language prompts, and explore next steps for clients and HTTP service deployments.

## Prerequisites

- **Node.js** `>= 22` (`npx` ships with Node.js)
- A **DeepSeek API key** from the [DeepSeek Platform](https://platform.deepseek.com/)

No manual clone or build is required when running via `npx` — it downloads the prebuilt package directly from npm.

## Installation & Run Paths

Choose the path that best fits your workflow.

### Option 1: Run via `npx` (Recommended for Quick Start)

Add the package directly in your MCP client config without installing it globally. See [First `stdio` Configuration](#first-stdio-configuration) below.

To verify the package launches cleanly from a terminal:

```bash
npx -y @tianeo/deepseek-tools-mcp --help
```

> [!TIP]
> On Windows, MCP hosts that spawn commands without a shell often fail with `ENOENT` when given `"command": "npx"` directly. Wrap it with `cmd /c npx` or use Option 2 below. See [Client Setup](client-setup.md) for platform-specific snippets.

### Option 2: Global Install (Fastest Startup)

Installing globally removes `npx` cold-start download latency and avoids Windows shell-wrapping issues:

```bash
npm install -g @tianeo/deepseek-tools-mcp
```

Then configure your MCP client with `"command": "deepseek-tools-mcp"` (and no `args` array needed).

### Option 3: Build from Source

Use a local clone when developing, testing custom patches, or pinning to an unreleased commit:

```bash
git clone https://github.com/ttianeo/deepseek_tools_mcp.git
cd deepseek_tools_mcp
npm ci && npm run build
```

Then point your MCP client to the compiled entrypoint:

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

## First `stdio` Configuration

Add the standard `mcpServers` entry to your MCP client:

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
> The server uses lazy API key validation in `stdio` mode: it starts and responds to `tools/list` even if `DEEPSEEK_API_KEY` is unset, returning an actionable `isError: true` hint only when a tool is invoked. In Streamable HTTP mode, `DEEPSEEK_API_KEY` on the server is ignored — clients send their own key per request.

For optional environment overrides (such as `DEEPSEEK_TTS_OUTPUT_DIR` or `DEEPSEEK_OCR_TIMEOUT_MS`), pass them inside `"env"`. See [Configuration Reference](configuration.md) for all supported variables.

## Quick Verification Prompts

Once connected, try any of these prompts in your AI client to verify end-to-end tool execution:

- **Search and read documentation**: *"Use `deepseek_search` to find recent DeepSeek API updates on `site:api-docs.deepseek.com`, then fetch the most relevant page with `deepseek_fetch`."*
- **OCR a scanned PDF or image**: *"Run `deepseek_ocr` with `rich_layout_recognition` on `./docs/paper.pdf` and summarize the extracted tables."*
- **Upload and query documents**: *"Upload `./report.pdf` via `deepseek_create_file` with `expires_after_seconds: 3600`, ask `deepseek_create_message` to extract the key metrics, and remove the file afterward with `deepseek_delete_file`."*
- **Synthesize or transcribe audio**: *"Convert this summary to a WAV file using `deepseek_tts` with voice `stella`, or transcribe `./meeting.wav` with `deepseek_asr`."*
- **Check models and balance**: *"List available models with `deepseek_list_models` and check my remaining balance with `deepseek_get_user_balance`."*

## Next Steps

- Configure your editor or CLI host in [Client Setup](client-setup.md).
- Deploy a shared stateless server with [HTTP Service Mode](http-service.md).
- Learn how large uploads and TTS audio work in HTTP mode in [Binary Transfers & Artifacts](binary-and-artifacts.md).
- Explore bundled agent workflows in [Built-in Skills](skills.md).
- Look up every parameter and limit in [Tools Reference](tools-reference.md) and [Configuration](configuration.md).

---

Next: [Client Setup](client-setup.md) →
