# 客户端配置

[文档首页](README.md) · [English](../client-setup.md) · [← 仓库 README](../../README.md)

本服务遵循标准 `stdio` 与 Streamable HTTP MCP 协议，支持各类兼容 MCP 的客户端。

## 快速对比

| 客户端 | 配置文件路径 | 支持的传输方式 |
| --- | --- | --- |
| [Claude Desktop](#claude-desktop) | macOS：`~/Library/Application Support/Claude/claude_desktop_config.json`；Windows：`%APPDATA%\Claude\claude_desktop_config.json` | `stdio` |
| [Cursor](#cursor) | `.cursor/mcp.json` 或 `~/.cursor/mcp.json` | `stdio`、Streamable HTTP |
| [VS Code / GitHub Copilot](#vs-code--github-copilot) | `.vscode/mcp.json` | `stdio`、Streamable HTTP |
| [Windsurf & Antigravity](#windsurf--antigravity) | `mcp_config.json` | `stdio`、Streamable HTTP（`serverUrl`） |
| [Codex CLI](#codex-cli) | `~/.codex/config.toml` | `stdio` |
| [OpenCode](#opencode) | `opencode.json` | `stdio`（`local`）、Streamable HTTP（`remote`） |

> [!TIP]
> **Windows `npx` 与冷启动超时提示：** 在 Windows 上，不经 Shell 直接拉起子进程的 MCP 客户端（如 Claude Desktop、Cursor）直接配置 `"command": "npx"` 往往会报 `ENOENT`。请改用 `cmd /c` 包装：
> ```json
> "command": "cmd",
> "args": ["/c", "npx", "-y", "@tianeo/deepseek-tools-mcp"]
> ```
> 如需在任意系统上彻底避免 `ENOENT` 或 `npx` 首次下载冷启动超时，推荐全局安装（`npm install -g @tianeo/deepseek-tools-mcp`）后直接运行 `"command": "deepseek-tools-mcp"`，或直接使用 `node /path/to/deepseek_tools_mcp/dist/index.js`。

## Claude Desktop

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

## Cursor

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

> [!NOTE]
> **Streamable HTTP 地址与 IPv4/IPv6 `localhost` 说明：** HTTP 模式默认监听 IPv4 `127.0.0.1:3000`。在 macOS 和 Windows 上，`localhost` 通常优先解析到 IPv6 `::1`，可能导致连接回退延迟或失败；建议直接使用 `http://127.0.0.1:3000/mcp`（或使用 `--host ::1` / `MCP_HTTP_HOST=::1` 启动 IPv6 监听）。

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

## VS Code / GitHub Copilot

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

## Windsurf & Antigravity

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

## Codex CLI

添加到 `~/.codex/config.toml`：

```toml
[mcp_servers.deepseek-tools]
command = "npx"
args = ["-y", "@tianeo/deepseek-tools-mcp"]

[mcp_servers.deepseek-tools.env]
DEEPSEEK_API_KEY = "your-deepseek-api-key"
```

## OpenCode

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

---

← 上一篇：[快速开始](getting-started.md) | 下一篇：[HTTP 服务模式](http-service.md) →
