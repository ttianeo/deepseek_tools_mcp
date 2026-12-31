#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { DeepSeekClient } from './client.js';
import {
  DEFAULT_HTTP_HOST,
  DEFAULT_HTTP_MAX_BODY_BYTES,
  DEFAULT_HTTP_PATH,
  DEFAULT_HTTP_PORT,
  isLoopbackHost,
  loadConfig,
  loadHttpConfig,
  loadTransportMode,
  parseCliArgs,
} from './config.js';
import { startHttpServer } from './http.js';
import { createServer } from './server.js';

function printUsage(): void {
  const usage = `Usage: deepseek-tools-mcp [options]

Options:
  --transport <stdio|http>  Transport mode ("stdio", "http", or "streamable-http"; default: stdio)
  --stdio                   Shorthand for --transport stdio
  --http                    Shorthand for --transport http
  --host <host>             HTTP bind host (default: ${DEFAULT_HTTP_HOST}, env: MCP_HTTP_HOST)
  --port <port>             HTTP bind port (default: ${DEFAULT_HTTP_PORT}, env: MCP_HTTP_PORT)
  --path <path>             HTTP MCP endpoint path (default: ${DEFAULT_HTTP_PATH}, env: MCP_HTTP_PATH)
  -h, --help                Show this help message

HTTP environment variables:
  MCP_TRANSPORT             Transport mode ("stdio" or "http" / "streamable-http")
  MCP_HTTP_HOST             Bind host (default: ${DEFAULT_HTTP_HOST})
  MCP_HTTP_PORT             Bind port (default: ${DEFAULT_HTTP_PORT})
  MCP_HTTP_PATH             Endpoint path (default: ${DEFAULT_HTTP_PATH})
  MCP_HTTP_ALLOWED_HOSTS    Comma-separated allowed Host header hostnames
  MCP_HTTP_ALLOWED_ORIGINS  Comma-separated allowed Origin header hostnames
  MCP_HTTP_AUTH_TOKEN       Optional static Bearer token for MCP endpoint access
  MCP_HTTP_MAX_BODY_BYTES   Max POST body size in bytes (default: ${DEFAULT_HTTP_MAX_BODY_BYTES})

Note: In Streamable HTTP mode, DEEPSEEK_API_KEY is never used as a preset key.
Clients must supply their DeepSeek API key per request via "Authorization: Bearer <key>"
or "X-DeepSeek-API-Key" ("X-DeepSeek-API-Key" is required when MCP_HTTP_AUTH_TOKEN is set).
`;
  process.stdout.write(usage);
}

function redactSecrets(message: string, secrets: Array<string | undefined>): string {
  let result = message;
  for (const secret of secrets) {
    if (secret && secret.length > 0) {
      result = result.replaceAll(secret, '[REDACTED]');
    }
  }
  return result;
}

async function main(): Promise<void> {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.help) {
    printUsage();
    return;
  }

  const config = loadConfig();
  const transport = loadTransportMode(process.env, cli);

  if (transport === 'stdio') {
    const client = new DeepSeekClient(config);
    void serveStdio(() => createServer({ config, client }));
    console.error('deepseek-tools-mcp server running on stdio');
    return;
  }

  const httpConfig = loadHttpConfig(process.env, cli);
  const secrets = [config.apiKey, httpConfig.authToken];
  const running = await startHttpServer({
    config,
    httpConfig,
    onerror: (error) => {
      console.error(`HTTP MCP error: ${redactSecrets(error.message, secrets)}`);
    },
  });

  console.error(`deepseek-tools-mcp server listening on ${running.url} (streamable-http)`);
  if (config.apiKey) {
    console.error(
      'Note: DEEPSEEK_API_KEY is ignored in Streamable HTTP mode; clients must provide their own DeepSeek API key per request.',
    );
  }
  if (!isLoopbackHost(httpConfig.host)) {
    const missingGuards: string[] = [];
    if (!httpConfig.allowedHosts) {
      missingGuards.push('MCP_HTTP_ALLOWED_HOSTS');
    }
    if (!httpConfig.authToken) {
      missingGuards.push('MCP_HTTP_AUTH_TOKEN');
    }
    if (missingGuards.length > 0) {
      console.error(
        `Warning: listening on non-loopback host "${httpConfig.host}" without ${missingGuards.join(' or ')}. ` +
          'Configure allowlists/authentication or place the server behind a trusted reverse proxy.',
      );
    }
  }

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.error(`Received ${signal}, shutting down HTTP server...`);
    void running
      .close()
      .then(() => {
        process.exit(0);
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`Error during shutdown: ${redactSecrets(message, secrets)}`);
        process.exit(1);
      });
  };

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

void main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Failed to start deepseek-tools-mcp: ${message}`);
  process.exit(1);
});
