# Client Setup

[Docs](README.md) · [简体中文](zh/client-setup.md) · [← Repo README](../README.md)

The server speaks standard MCP over `stdio` and Streamable HTTP and works across MCP-compatible clients.

## Quick Comparison

| Client | Config File Path | Transports Supported |
| --- | --- | --- |
| [Claude Desktop](#claude-desktop) | macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`; Windows: `%APPDATA%\Claude\claude_desktop_config.json` | `stdio` |
| [Cursor](#cursor) | `.cursor/mcp.json` or `~/.cursor/mcp.json` | `stdio`, Streamable HTTP |
| [VS Code / GitHub Copilot](#vs-code--github-copilot) | `.vscode/mcp.json` | `stdio`, Streamable HTTP |
| [Windsurf & Antigravity](#windsurf--antigravity) | `mcp_config.json` | `stdio`, Streamable HTTP (`serverUrl`) |
| [Codex CLI](#codex-cli) | `~/.codex/config.toml` | `stdio` |
| [OpenCode](#opencode) | `opencode.json` | `stdio` (`local`), Streamable HTTP (`remote`) |

> [!TIP]
> **Windows `npx` & startup latency:** On Windows, MCP hosts that spawn commands without a shell often fail with `ENOENT` when given `"command": "npx"` directly. Wrap it with `cmd /c`:
> ```json
> "command": "cmd",
> "args": ["/c", "npx", "-y", "@tianeo/deepseek-tools-mcp"]
> ```
> To avoid `npx` cold-start timeouts altogether on any OS, install globally (`npm install -g @tianeo/deepseek-tools-mcp`) and use `"command": "deepseek-tools-mcp"`, or invoke `node /path/to/deepseek_tools_mcp/dist/index.js` directly.

## Claude Desktop

Add to your `claude_desktop_config.json`:
- **macOS:** `~/Library/Application Support/Claude/claude_desktop_config.json`
- **Windows:** `%APPDATA%\Claude\claude_desktop_config.json`

**macOS / Linux:**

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

**Windows (`cmd /c npx`):**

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

Add to `.cursor/mcp.json` or `~/.cursor/mcp.json` (`stdio` mode — on Windows use `"command": "cmd", "args": ["/c", "npx", "-y", "@tianeo/deepseek-tools-mcp"]`):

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

Or connect over Streamable HTTP:

> [!NOTE]
> **Streamable HTTP URL & IPv4/IPv6 `localhost`:** HTTP mode binds to IPv4 `127.0.0.1:3000` by default. Prefer `http://127.0.0.1:3000/mcp` over `http://localhost:3000/mcp` on macOS and Windows, where `localhost` often resolves to IPv6 `::1` first (causing fallback latency or connection failures unless you start the server with `--host ::1` / `MCP_HTTP_HOST=::1`).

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

Add to `.vscode/mcp.json` (`stdio` mode):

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

Or connect over Streamable HTTP (`type: "http"`):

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

Add to your MCP config (`mcp_config.json`) in `stdio` mode:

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

Or connect over Streamable HTTP using `serverUrl`:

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

Add to `~/.codex/config.toml`:

```toml
[mcp_servers.deepseek-tools]
command = "npx"
args = ["-y", "@tianeo/deepseek-tools-mcp"]

[mcp_servers.deepseek-tools.env]
DEEPSEEK_API_KEY = "your-deepseek-api-key"
```

## OpenCode

Add to `opencode.json` (`type: "local"`):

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

Or connect over Streamable HTTP (`type: "remote"`):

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

← Previous: [Getting Started](getting-started.md) | Next: [HTTP Service Mode](http-service.md) →
