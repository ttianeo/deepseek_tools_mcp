#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE
import { SkillCatalog } from '@modelcontextprotocol/server/ext/skills';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { DeepSeekClient } from './client.js';
import {
  DEFAULT_HTTP_ALLOW_REMOTE_FILE_URLS,
  DEFAULT_HTTP_ARTIFACT_MAX_ITEM_BYTES,
  DEFAULT_HTTP_ARTIFACT_MAX_TOTAL_BYTES,
  DEFAULT_HTTP_ARTIFACT_TTL_SECONDS,
  DEFAULT_HTTP_ARTIFACTS_ENABLED,
  DEFAULT_HTTP_HOST,
  DEFAULT_HTTP_LOG_FORMAT,
  DEFAULT_HTTP_LOG_LEVEL,
  DEFAULT_HTTP_MAX_BODY_BYTES,
  DEFAULT_HTTP_MAX_CONCURRENT_REQUESTS,
  DEFAULT_HTTP_MAX_TTS_BYTES,
  DEFAULT_HTTP_METRICS_ENABLED,
  DEFAULT_HTTP_METRICS_PATH,
  DEFAULT_HTTP_PATH,
  DEFAULT_HTTP_PORT,
  isLoopbackHost,
  loadConfig,
  loadHttpConfig,
  loadTransportMode,
  parseCliArgs,
} from './config.js';
import { startHttpServer } from './http.js';
import { createConsoleLogger, redactSecrets } from './logger.js';
import { createServer } from './server.js';
import { loadBuiltinSkills } from './skills.js';

function printUsage(): void {
  const usage = `Usage: deepseek-tools-mcp [options]

Options:
  --transport <stdio|http>  Transport mode ("stdio", "http", or "streamable-http"; default: stdio)
  --stdio                   Shorthand for --transport stdio
  --http                    Shorthand for --transport http
  --host <host>             HTTP bind host (default: ${DEFAULT_HTTP_HOST}, env: MCP_HTTP_HOST)
  --port <port>             HTTP bind port (default: ${DEFAULT_HTTP_PORT}, env: MCP_HTTP_PORT)
  --path <path>             HTTP MCP endpoint path (default: ${DEFAULT_HTTP_PATH}, env: MCP_HTTP_PATH)
  --public-url <url>        Public base URL for the HTTP MCP endpoint (env: MCP_HTTP_PUBLIC_URL)
  --artifacts               Enable in-memory HTTP artifact staging/download routes (default: ${DEFAULT_HTTP_ARTIFACTS_ENABLED}, env: MCP_HTTP_ARTIFACTS_ENABLED)
  --no-artifacts            Disable in-memory HTTP artifact staging/download routes
  --log-level <level>       HTTP console log level (debug|info|warn|error|silent; default: ${DEFAULT_HTTP_LOG_LEVEL}, env: MCP_HTTP_LOG_LEVEL)
  --log-format <format>     HTTP console log format (text|json; default: ${DEFAULT_HTTP_LOG_FORMAT}, env: MCP_HTTP_LOG_FORMAT)
  --metrics                 Enable Prometheus metrics endpoint in HTTP mode (default: ${DEFAULT_HTTP_METRICS_ENABLED}, env: MCP_HTTP_METRICS_ENABLED)
  --no-metrics              Disable Prometheus metrics endpoint in HTTP mode
  --metrics-path <path>     HTTP Prometheus metrics path (default: ${DEFAULT_HTTP_METRICS_PATH}, env: MCP_HTTP_METRICS_PATH)
  -h, --help                Show this help message

HTTP environment variables:
  MCP_TRANSPORT                  Transport mode ("stdio" or "http" / "streamable-http")
  MCP_HTTP_HOST                  Bind host (default: ${DEFAULT_HTTP_HOST})
  MCP_HTTP_PORT                  Bind port (default: ${DEFAULT_HTTP_PORT})
  MCP_HTTP_PATH                  Endpoint path (default: ${DEFAULT_HTTP_PATH})
  MCP_HTTP_PUBLIC_URL            Optional public base URL of the MCP endpoint (used to build artifact download_url behind proxies)
  MCP_HTTP_ALLOWED_HOSTS         Comma-separated allowed Host header hostnames
  MCP_HTTP_ALLOWED_ORIGINS       Comma-separated allowed Origin header hostnames
  MCP_HTTP_AUTH_TOKEN            Optional static Bearer token for MCP endpoint access
  MCP_HTTP_MAX_BODY_BYTES        Max POST body size in bytes (default: ${DEFAULT_HTTP_MAX_BODY_BYTES})
  MCP_HTTP_MAX_TTS_BYTES         Max in-memory TTS audio response bytes (default: ${DEFAULT_HTTP_MAX_TTS_BYTES})
  MCP_HTTP_MAX_CONCURRENT_REQUESTS  Max concurrent MCP requests (0 to disable; default: ${DEFAULT_HTTP_MAX_CONCURRENT_REQUESTS})
  MCP_HTTP_ARTIFACTS_ENABLED     Enable in-memory artifact upload/download routes ("true"|"false"|"1"|"0"; default: ${DEFAULT_HTTP_ARTIFACTS_ENABLED})
  MCP_HTTP_ARTIFACT_TTL_SECONDS  In-memory artifact lifetime in seconds (default: ${DEFAULT_HTTP_ARTIFACT_TTL_SECONDS})
  MCP_HTTP_ARTIFACT_MAX_TOTAL_BYTES  Max total RAM across all in-memory artifacts (default: ${DEFAULT_HTTP_ARTIFACT_MAX_TOTAL_BYTES})
  MCP_HTTP_ARTIFACT_MAX_ITEM_BYTES   Max single artifact size in bytes (default: ${DEFAULT_HTTP_ARTIFACT_MAX_ITEM_BYTES})
  MCP_HTTP_ALLOW_REMOTE_FILE_URLS    Allow SSRF-protected file_url downloads in HTTP mode ("true"|"false"|"1"|"0"; default: ${DEFAULT_HTTP_ALLOW_REMOTE_FILE_URLS})
  MCP_HTTP_LOG_LEVEL             Console log level (debug|info|warn|error|silent; default: ${DEFAULT_HTTP_LOG_LEVEL})
  MCP_HTTP_LOG_FORMAT            Console log format (text|json; default: ${DEFAULT_HTTP_LOG_FORMAT})
  MCP_HTTP_METRICS_ENABLED       Enable Prometheus metrics endpoint ("true"|"false"|"1"|"0"; default: ${DEFAULT_HTTP_METRICS_ENABLED})
  MCP_HTTP_METRICS_PATH          Prometheus metrics endpoint path (default: ${DEFAULT_HTTP_METRICS_PATH})
  MCP_HTTP_METRICS_AUTH_TOKEN    Optional static Bearer token dedicated to the Prometheus metrics endpoint

Note: In Streamable HTTP mode, DEEPSEEK_API_KEY is never used as a preset key,
local file path parameters (file_path, image_path, output_path) are disabled,
and deepseek_tts forwards audio in memory without writing to disk.
Clients must supply their DeepSeek API key per request via "Authorization: Bearer <key>"
or "X-DeepSeek-API-Key" ("X-DeepSeek-API-Key" is required when MCP_HTTP_AUTH_TOKEN is set).
`;
  process.stdout.write(usage);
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
    const skills = await loadBuiltinSkills();
    void serveStdio(() => createServer({ config, client, skills }));
    console.error('deepseek-tools-mcp server running on stdio');
    return;
  }

  const httpConfig = loadHttpConfig(process.env, cli);
  const secrets = [config.apiKey, httpConfig.authToken, httpConfig.metricsAuthToken];
  const logger = createConsoleLogger({
    level: httpConfig.logLevel,
    format: httpConfig.logFormat,
    secrets,
  });
  const running = await startHttpServer({
    config,
    httpConfig,
    logger,
  });

  logger.info(
    'server.start',
    {
      url: running.url,
      ...(running.artifactsUrl ? { artifacts_url: running.artifactsUrl } : {}),
      ...(running.metricsUrl ? { metrics_url: running.metricsUrl } : {}),
      ...(running.skills instanceof SkillCatalog
        ? { skills_count: running.skills.entries.length }
        : {}),
      host: running.host,
      port: running.port,
      path: running.path,
      transport: 'streamable-http',
      log_level: httpConfig.logLevel,
      log_format: httpConfig.logFormat,
    },
    `deepseek-tools-mcp server listening on ${running.url} (streamable-http)`,
  );
  if (config.apiKey) {
    logger.warn(
      'server.config.warning',
      { reason: 'preset_api_key_ignored' },
      'DEEPSEEK_API_KEY is ignored in Streamable HTTP mode; clients must provide their own DeepSeek API key per request.',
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
      logger.warn(
        'server.config.warning',
        {
          reason: 'non_loopback_without_guards',
          host: httpConfig.host,
          missing_guards: missingGuards.join(','),
        },
        `Listening on non-loopback host "${httpConfig.host}" without ${missingGuards.join(' or ')}. ` +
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
    logger.info('server.shutdown', { signal }, `Received ${signal}, shutting down HTTP server...`);
    void running
      .close()
      .then(() => {
        process.exit(0);
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        logger.error('server.shutdown.error', { signal, error: message }, 'Error during HTTP server shutdown');
        process.exit(1);
      });
  };

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

void main().catch((error: unknown) => {
  const rawMessage = error instanceof Error ? error.message : String(error);
  const message = redactSecrets(rawMessage, [
    process.env.DEEPSEEK_API_KEY,
    process.env.MCP_HTTP_AUTH_TOKEN,
    process.env.MCP_HTTP_METRICS_AUTH_TOKEN,
  ]);
  console.error(`Failed to start deepseek-tools-mcp: ${message}`);
  process.exit(1);
});
