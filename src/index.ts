#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE
import { SkillCatalog } from '@modelcontextprotocol/server/ext/skills';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { DeepSeekClient } from './client.js';
import {
  DEFAULT_ASR_TIMEOUT_MS,
  DEFAULT_FILES_TIMEOUT_MS,
  DEFAULT_HTTP_ALLOW_INSECURE_NON_LOOPBACK,
  DEFAULT_HTTP_ALLOW_REMOTE_FILE_URLS,
  DEFAULT_HTTP_ARTIFACT_CACHE_MAX_ITEM_BYTES,
  DEFAULT_HTTP_ARTIFACT_CHUNK_BYTES,
  DEFAULT_HTTP_ARTIFACT_MAX_ITEM_BYTES,
  DEFAULT_HTTP_ARTIFACT_MAX_TOTAL_BYTES,
  DEFAULT_HTTP_ARTIFACT_STORE,
  DEFAULT_HTTP_ARTIFACT_SWEEP_INTERVAL_MS,
  DEFAULT_HTTP_ARTIFACT_TTL_SECONDS,
  DEFAULT_HTTP_ARTIFACTS_ENABLED,
  DEFAULT_HTTP_BODY_TIMEOUT_MS,
  DEFAULT_HTTP_HEADERS_TIMEOUT_MS,
  DEFAULT_HTTP_HOST,
  DEFAULT_HTTP_LOG_FORMAT,
  DEFAULT_HTTP_LOG_LEVEL,
  DEFAULT_HTTP_MAX_BODY_BYTES,
  DEFAULT_HTTP_MAX_CONCURRENT_REQUESTS,
  DEFAULT_HTTP_MAX_TTS_BYTES,
  DEFAULT_HTTP_METRICS_ENABLED,
  DEFAULT_HTTP_METRICS_PATH,
  DEFAULT_HTTP_PATH,
  DEFAULT_HTTP_PG_AUTO_MIGRATE,
  DEFAULT_HTTP_PG_POOL_MAX,
  DEFAULT_HTTP_PG_SCHEMA,
  DEFAULT_HTTP_PG_TABLE_PREFIX,
  DEFAULT_HTTP_PG_UNLOGGED,
  DEFAULT_HTTP_PORT,
  DEFAULT_HTTP_REDIS_KEY_PREFIX,
  DEFAULT_INFERENCE_TIMEOUT_MS,
  DEFAULT_OCR_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_TTS_MAX_BYTES,
  DEFAULT_TTS_MAX_INLINE_BYTES,
  DEFAULT_TTS_TIMEOUT_MS,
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
  MCP_HTTP_ALLOW_INSECURE_NON_LOOPBACK  Allow non-loopback bind without MCP_HTTP_AUTH_TOKEN ("true"|"false"|"1"|"0"; default: ${DEFAULT_HTTP_ALLOW_INSECURE_NON_LOOPBACK})
  MCP_HTTP_MAX_BODY_BYTES        Max POST body size in bytes (default: ${DEFAULT_HTTP_MAX_BODY_BYTES})
  MCP_HTTP_HEADERS_TIMEOUT_MS    HTTP headers timeout in ms (default: ${DEFAULT_HTTP_HEADERS_TIMEOUT_MS})
  MCP_HTTP_BODY_TIMEOUT_MS       HTTP request body inactivity timeout in ms (default: ${DEFAULT_HTTP_BODY_TIMEOUT_MS})
  MCP_HTTP_MAX_TTS_BYTES         Max in-memory TTS audio response bytes (default: ${DEFAULT_HTTP_MAX_TTS_BYTES})
  MCP_HTTP_MAX_CONCURRENT_REQUESTS  Max concurrent MCP requests (0 to disable; default: ${DEFAULT_HTTP_MAX_CONCURRENT_REQUESTS})
  MCP_HTTP_ARTIFACTS_ENABLED     Enable in-memory artifact upload/download routes ("true"|"false"|"1"|"0"; default: ${DEFAULT_HTTP_ARTIFACTS_ENABLED})
  MCP_HTTP_ARTIFACT_STORE        Artifact backend: "memory", "redis", "postgres", or "hybrid" (default: ${DEFAULT_HTTP_ARTIFACT_STORE})
  MCP_HTTP_ARTIFACT_HMAC_SECRET  Shared HMAC secret (>=32 bytes) required for non-memory artifact stores
  MCP_HTTP_ARTIFACT_HMAC_SECRET_PREVIOUS  Optional previous HMAC secret for zero-downtime key rotation
  MCP_HTTP_ARTIFACT_TTL_SECONDS  Artifact lifetime in seconds (default: ${DEFAULT_HTTP_ARTIFACT_TTL_SECONDS})
  MCP_HTTP_ARTIFACT_MAX_TOTAL_BYTES  Max total bytes across all artifacts (default: ${DEFAULT_HTTP_ARTIFACT_MAX_TOTAL_BYTES})
  MCP_HTTP_ARTIFACT_MAX_OWNER_BYTES  Optional per-owner byte quota (default: min(maxTotalBytes, max(maxItemBytes, floor(maxTotalBytes / 2))))
  MCP_HTTP_ARTIFACT_MAX_ITEM_BYTES   Max single artifact size in bytes (default: ${DEFAULT_HTTP_ARTIFACT_MAX_ITEM_BYTES})
  MCP_HTTP_ARTIFACT_CHUNK_BYTES  Binary chunk size for redis/postgres backends (default: ${DEFAULT_HTTP_ARTIFACT_CHUNK_BYTES})
  MCP_HTTP_ARTIFACT_CACHE_MAX_ITEM_BYTES  Max artifact size cached in Redis under hybrid mode (default: ${DEFAULT_HTTP_ARTIFACT_CACHE_MAX_ITEM_BYTES})
  MCP_HTTP_ARTIFACT_SWEEP_INTERVAL_MS  Background expired artifact sweep interval in ms (default: ${DEFAULT_HTTP_ARTIFACT_SWEEP_INTERVAL_MS})
  MCP_HTTP_REDIS_URL             Redis URL (redis:// or rediss://) for "redis" or "hybrid" store
  MCP_HTTP_REDIS_KEY_PREFIX      Redis key prefix (default: ${DEFAULT_HTTP_REDIS_KEY_PREFIX})
  MCP_HTTP_PG_URL                PostgreSQL URL (postgres:// or postgresql://) for "postgres" or "hybrid" store
  MCP_HTTP_PG_SCHEMA             PostgreSQL schema name (default: ${DEFAULT_HTTP_PG_SCHEMA})
  MCP_HTTP_PG_TABLE_PREFIX       PostgreSQL table prefix (default: ${DEFAULT_HTTP_PG_TABLE_PREFIX})
  MCP_HTTP_PG_UNLOGGED           Use UNLOGGED tables for PostgreSQL artifacts ("true"|"false"; default: ${DEFAULT_HTTP_PG_UNLOGGED})
  MCP_HTTP_PG_AUTO_MIGRATE       Auto-run idempotent DDL on startup ("true"|"false"; default: ${DEFAULT_HTTP_PG_AUTO_MIGRATE})
  MCP_HTTP_PG_POOL_MAX           PostgreSQL pool max connections (default: ${DEFAULT_HTTP_PG_POOL_MAX})
  MCP_HTTP_ALLOW_REMOTE_FILE_URLS    Allow SSRF-protected file_url downloads in HTTP mode ("true"|"false"|"1"|"0"; default: ${DEFAULT_HTTP_ALLOW_REMOTE_FILE_URLS})
  MCP_HTTP_LOG_LEVEL             Console log level (debug|info|warn|error|silent; default: ${DEFAULT_HTTP_LOG_LEVEL})
  MCP_HTTP_LOG_FORMAT            Console log format (text|json; default: ${DEFAULT_HTTP_LOG_FORMAT})
  MCP_HTTP_METRICS_ENABLED       Enable Prometheus metrics endpoint ("true"|"false"|"1"|"0"; default: ${DEFAULT_HTTP_METRICS_ENABLED})
  MCP_HTTP_METRICS_PATH          Prometheus metrics endpoint path (default: ${DEFAULT_HTTP_METRICS_PATH})
  MCP_HTTP_METRICS_AUTH_TOKEN    Optional static Bearer token dedicated to the Prometheus metrics endpoint

DeepSeek API & stdio environment variables:
  DEEPSEEK_TIMEOUT_MS            Timeout in ms for standard API calls (default: ${DEFAULT_TIMEOUT_MS})
  DEEPSEEK_INFERENCE_TIMEOUT_MS  Timeout in ms for inference calls (default: ${DEFAULT_INFERENCE_TIMEOUT_MS})
  DEEPSEEK_FILES_TIMEOUT_MS      Timeout in ms for Files API uploads/parsing (default: ${DEFAULT_FILES_TIMEOUT_MS})
  DEEPSEEK_OCR_TIMEOUT_MS        Timeout in ms for OCR calls (default: ${DEFAULT_OCR_TIMEOUT_MS})
  DEEPSEEK_TTS_TIMEOUT_MS        Timeout in ms for TTS streaming calls (default: ${DEFAULT_TTS_TIMEOUT_MS})
  DEEPSEEK_ASR_TIMEOUT_MS        Timeout in ms for ASR calls (default: ${DEFAULT_ASR_TIMEOUT_MS})
  DEEPSEEK_ALLOWED_LOCAL_DIRS    Optional path-delimiter separated allowlist restricting local file paths in stdio mode
  DEEPSEEK_TTS_OUTPUT_DIR        Default TTS output directory in stdio mode (UID-scoped on POSIX)
  DEEPSEEK_TTS_MAX_BYTES         Max TTS audio bytes written to disk in stdio mode (default: ${DEFAULT_TTS_MAX_BYTES})
  DEEPSEEK_TTS_MAX_INLINE_BYTES  Max inline Base64 TTS audio bytes when return_audio="auto" in stdio mode (default: ${DEFAULT_TTS_MAX_INLINE_BYTES})

Note: In Streamable HTTP mode, DEEPSEEK_API_KEY is never used as a preset key,
local file path parameters (file_path, image_path, output_path) are disabled,
and deepseek_tts forwards audio in memory without writing to disk.
Clients must supply their DeepSeek API key per request via "Authorization: Bearer <key>"
or "X-DeepSeek-API-Key" ("X-DeepSeek-API-Key" is required when MCP_HTTP_AUTH_TOKEN is set).
`;
  process.stdout.write(usage);
}

function isPlaintextNonLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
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
    if (isPlaintextNonLoopbackUrl(config.baseUrl)) {
      console.error(
        `Warning: DEEPSEEK_BASE_URL ("${config.baseUrl}") uses unencrypted http:// on a non-loopback host; API keys may be sent in plaintext.`,
      );
    }
    const client = new DeepSeekClient(config);
    const skills = await loadBuiltinSkills();
    const handle = serveStdio(() => createServer({ config, client, skills }), {
      onerror: (error) => {
        const message = redactSecrets(error.message, [config.apiKey]);
        console.error(`deepseek-tools-mcp stdio error: ${message}`);
      },
    });
    let shuttingDown = false;
    const shutdownStdio = (signal: string): void => {
      if (shuttingDown) {
        return;
      }
      shuttingDown = true;
      void handle
        .close()
        .then(() => {
          process.exit(0);
        })
        .catch((error: unknown) => {
          const rawMessage = error instanceof Error ? error.message : String(error);
          const message = redactSecrets(rawMessage, [config.apiKey]);
          console.error(`Error during stdio shutdown (${signal}): ${message}`);
          process.exit(1);
        });
    };
    process.once('SIGINT', () => shutdownStdio('SIGINT'));
    process.once('SIGTERM', () => shutdownStdio('SIGTERM'));
    if (process.platform === 'win32') {
      process.once('SIGBREAK', () => shutdownStdio('SIGBREAK'));
    }
    console.error('deepseek-tools-mcp server running on stdio');
    return;
  }

  const httpConfig = loadHttpConfig(process.env, cli);
  const secrets = [
    config.apiKey,
    httpConfig.authToken,
    httpConfig.metricsAuthToken,
    httpConfig.artifactHmacSecret,
    httpConfig.artifactHmacSecretPrevious,
    httpConfig.redisUrl,
    httpConfig.pgUrl,
  ];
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
      artifact_store: httpConfig.artifactStore,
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
  if (isPlaintextNonLoopbackUrl(config.baseUrl)) {
    logger.warn(
      'server.config.warning',
      { reason: 'insecure_upstream_base_url', base_url: config.baseUrl },
      `DEEPSEEK_BASE_URL ("${config.baseUrl}") uses unencrypted http:// on a non-loopback host; client API keys may be sent in plaintext.`,
    );
  }
  if (!isLoopbackHost(httpConfig.host)) {
    if (httpConfig.artifactsEnabled && httpConfig.artifactStore === 'memory') {
      logger.warn(
        'server.config.warning',
        { reason: 'memory_artifact_store_non_loopback', artifact_store: 'memory' },
        'Using in-memory artifact store on a non-loopback host. For multi-replica horizontal scaling, configure MCP_HTTP_ARTIFACT_STORE="redis", "postgres", or "hybrid" with a shared MCP_HTTP_ARTIFACT_HMAC_SECRET.',
      );
    }
    const missingGuards: string[] = [];
    if (!httpConfig.allowedHosts) {
      missingGuards.push('MCP_HTTP_ALLOWED_HOSTS');
    }
    if (!httpConfig.allowedOrigins) {
      missingGuards.push('MCP_HTTP_ALLOWED_ORIGINS');
    }
    if (!httpConfig.authToken) {
      missingGuards.push('MCP_HTTP_AUTH_TOKEN');
    }
    if (httpConfig.metricsEnabled && !httpConfig.metricsAuthToken) {
      missingGuards.push('MCP_HTTP_METRICS_AUTH_TOKEN');
    }
    if (missingGuards.length > 0) {
      logger.warn(
        'server.config.warning',
        {
          reason: 'non_loopback_without_guards',
          host: httpConfig.host,
          missing_guards: missingGuards.join(','),
        },
        `Listening on non-loopback host "${httpConfig.host}" without ${missingGuards.join(', ')}. ` +
          'MCP_HTTP_AUTH_TOKEN is required for non-loopback deployments unless MCP_HTTP_ALLOW_INSECURE_NON_LOOPBACK=true is set (Host/Origin allowlists alone do not authenticate callers).',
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
  if (process.platform === 'win32') {
    process.once('SIGBREAK', () => shutdown('SIGBREAK'));
  }
}

void main().catch((error: unknown) => {
  const rawMessage = error instanceof Error ? error.message : String(error);
  const message = redactSecrets(rawMessage, [
    process.env.DEEPSEEK_API_KEY,
    process.env.MCP_HTTP_AUTH_TOKEN,
    process.env.MCP_HTTP_METRICS_AUTH_TOKEN,
    process.env.MCP_HTTP_ARTIFACT_HMAC_SECRET,
    process.env.MCP_HTTP_ARTIFACT_HMAC_SECRET_PREVIOUS,
    process.env.MCP_HTTP_REDIS_URL,
    process.env.MCP_HTTP_PG_URL,
  ]);
  console.error(`Failed to start deepseek-tools-mcp: ${message}`);
  process.exit(1);
});
