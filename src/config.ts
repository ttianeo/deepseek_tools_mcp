// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import os from 'node:os';
import path from 'node:path';
import type { LogFormat, LogLevel } from './logger.js';

export const DEFAULT_BASE_URL = 'https://api.deepseek.com';
export const DEFAULT_TIMEOUT_MS = 60_000;
export const DEFAULT_OCR_TIMEOUT_MS = 210_000;
export const DEFAULT_TTS_TIMEOUT_MS = 180_000;
export const DEFAULT_ASR_TIMEOUT_MS = 180_000;
export const DEFAULT_FILES_TIMEOUT_MS = 210_000;
export const DEFAULT_INFERENCE_TIMEOUT_MS = 300_000;
export const DEFAULT_TTS_MAX_INLINE_BYTES = 1_048_576; // 1 MiB
export const DEFAULT_TTS_MAX_BYTES = 64 * 1024 * 1024; // 64 MiB
export const DEFAULT_TTS_OUTPUT_DIR =
  typeof process.getuid === 'function'
    ? path.join(os.tmpdir(), `deepseek-tools-mcp-tts-${process.getuid()}`)
    : path.join(os.tmpdir(), 'deepseek-tools-mcp-tts');
export const DEFAULT_TRANSPORT: TransportMode = 'stdio';
export const DEFAULT_HTTP_HOST = '127.0.0.1';
export const DEFAULT_HTTP_PORT = 3000;
export const DEFAULT_HTTP_PATH = '/mcp';
export const DEFAULT_HTTP_MAX_BODY_BYTES = 4 * 1024 * 1024; // 4 MiB
export const DEFAULT_HTTP_MAX_TTS_BYTES = 16 * 1024 * 1024; // 16 MiB
export const DEFAULT_HTTP_MAX_CONCURRENT_REQUESTS = 100;
export const DEFAULT_HTTP_HEADERS_TIMEOUT_MS = 66_000;
export const DEFAULT_HTTP_BODY_TIMEOUT_MS = 30_000;
export const DEFAULT_HTTP_ALLOW_INSECURE_NON_LOOPBACK = false;
export const MAX_TIMEOUT_MS = 2_147_483_647; // Max 32-bit signed int (prevents Node.js TimeoutOverflowWarning)
export const MAX_ARTIFACT_TTL_SECONDS = Math.floor(MAX_TIMEOUT_MS / 1000);
export const DEFAULT_HTTP_LOG_LEVEL: LogLevel = 'info';
export const DEFAULT_HTTP_LOG_FORMAT: LogFormat = 'text';
export const DEFAULT_HTTP_METRICS_ENABLED = true;
export const DEFAULT_HTTP_METRICS_PATH = '/metrics';
export const DEFAULT_HTTP_ARTIFACTS_ENABLED = true;
export const DEFAULT_HTTP_ARTIFACT_TTL_SECONDS = 600; // 10 minutes
export const DEFAULT_HTTP_ARTIFACT_MAX_TOTAL_BYTES = 128 * 1024 * 1024; // 128 MiB
export const DEFAULT_HTTP_ARTIFACT_MAX_ITEM_BYTES = 100 * 1024 * 1024; // 100 MiB
export const DEFAULT_HTTP_ARTIFACT_STORE: ArtifactStoreMode = 'memory';
export const DEFAULT_HTTP_ARTIFACT_CHUNK_BYTES = 4 * 1024 * 1024; // 4 MiB
export const DEFAULT_HTTP_ARTIFACT_CACHE_MAX_ITEM_BYTES = 4 * 1024 * 1024; // 4 MiB
export const DEFAULT_HTTP_ARTIFACT_SWEEP_INTERVAL_MS = 30_000;
export const DEFAULT_HTTP_REDIS_KEY_PREFIX = 'deepseek-mcp:art:';
export const DEFAULT_HTTP_PG_SCHEMA = 'public';
export const DEFAULT_HTTP_PG_TABLE_PREFIX = 'deepseek_mcp_';
export const DEFAULT_HTTP_PG_UNLOGGED = true;
export const DEFAULT_HTTP_PG_AUTO_MIGRATE = true;
export const DEFAULT_HTTP_PG_POOL_MAX = 10;
export const MIN_ARTIFACT_HMAC_SECRET_BYTES = 32;
export const DEFAULT_HTTP_ALLOW_REMOTE_FILE_URLS = true;

export const MAX_URL_LENGTH = 8_192;
export const MAX_SEARCH_IMAGE_BYTES = 32 * 1024 * 1024; // 32 MiB
export const MAX_SEARCH_BODY_BYTES = 48 * 1024 * 1024; // 48 MiB
export const MAX_OCR_FILE_BYTES = 100 * 1024 * 1024; // 100 MiB
export const MAX_ASR_FILE_BYTES = 8 * 1024 * 1024; // 8 MiB
export const MAX_FILE_USER_DATA_IMAGE_BYTES = 64 * 1024 * 1024; // 64 MiB (JPEG, PNG, GIF, WebP)
export const MAX_FILE_USER_DATA_OTHER_BYTES = 32 * 1024 * 1024; // 32 MiB (plain text, spreadsheets, ebooks)
export const MAX_FILE_DOCUMENT_BYTES = 100 * 1024 * 1024; // 100 MiB
export const MAX_FILENAME_BYTES = 512;
export const MAX_TTS_BODY_BYTES = 64 * 1024; // 64 KiB
export const MAX_TTS_BILLED_CHARS = 10_000;
export const MAX_STOP_SEQUENCES = 16;
export const MAX_STOP_SEQUENCE_BYTES = 512;
export const MAX_USER_ID_BYTES = 512;
export const MAX_FUNCTION_NAME_LENGTH = 128;
export const MAX_CHAT_MAX_TOKENS = 393_216;
export const MAX_TOP_LOGPROBS = 20;

export interface DeepSeekConfig {
  apiKey?: string;
  baseUrl: string;
  timeoutMs: number;
  ocrTimeoutMs: number;
  ttsTimeoutMs: number;
  asrTimeoutMs: number;
  filesTimeoutMs: number;
  inferenceTimeoutMs: number;
  ttsOutputDir: string;
  ttsMaxBytes: number;
  ttsMaxInlineBytes: number;
  allowedLocalDirs?: string[];
}

function parseIntegerEnv(
  raw: string | undefined,
  name: string,
  fallback: number,
  min: number,
  max?: number,
): number {
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const trimmed = raw.trim();
  const rangeHint = max !== undefined ? `between ${min} and ${max}` : `>= ${min}`;
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid environment variable ${name}: expected an integer ${rangeHint}, received "${raw}".`);
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || (max !== undefined && parsed > max)) {
    throw new Error(`Invalid environment variable ${name}: expected an integer ${rangeHint}, received "${raw}".`);
  }
  return parsed;
}

function parseOptionalIntegerEnv(
  raw: string | undefined,
  name: string,
  min: number,
  max?: number,
): number | undefined {
  if (raw === undefined || raw.trim() === '') {
    return undefined;
  }
  return parseIntegerEnv(raw, name, min, min, max);
}

function parsePathDelimitedList(raw: string | undefined): string[] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const items = raw
    .split(path.delimiter)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return items.length > 0 ? items : undefined;
}

function normalizeBaseUrl(raw: string | undefined): string {
  const value = (raw ?? DEFAULT_BASE_URL).trim();
  if (value === '') {
    return DEFAULT_BASE_URL;
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`Invalid environment variable DEEPSEEK_BASE_URL: "${value}" is not a valid URL.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid environment variable DEEPSEEK_BASE_URL: must use http or https protocol.`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error(`Invalid environment variable DEEPSEEK_BASE_URL: must not include embedded credentials.`);
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new Error(`Invalid environment variable DEEPSEEK_BASE_URL: must not include query string or fragment.`);
  }
  return value.replace(/\/+$/, '');
}

/**
 * Load runtime configuration from environment variables.
 * DEEPSEEK_API_KEY is validated lazily on tool invocation so MCP clients can
 * inspect tools/list before credentials are configured.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): DeepSeekConfig {
  const apiKey = env.DEEPSEEK_API_KEY?.trim();
  const ttsOutputDir = env.DEEPSEEK_TTS_OUTPUT_DIR?.trim() || DEFAULT_TTS_OUTPUT_DIR;

  return {
    apiKey: apiKey && apiKey.length > 0 ? apiKey : undefined,
    baseUrl: normalizeBaseUrl(env.DEEPSEEK_BASE_URL),
    timeoutMs: parseIntegerEnv(
      env.DEEPSEEK_TIMEOUT_MS,
      'DEEPSEEK_TIMEOUT_MS',
      DEFAULT_TIMEOUT_MS,
      1,
      MAX_TIMEOUT_MS,
    ),
    ocrTimeoutMs: parseIntegerEnv(
      env.DEEPSEEK_OCR_TIMEOUT_MS,
      'DEEPSEEK_OCR_TIMEOUT_MS',
      DEFAULT_OCR_TIMEOUT_MS,
      1,
      MAX_TIMEOUT_MS,
    ),
    ttsTimeoutMs: parseIntegerEnv(
      env.DEEPSEEK_TTS_TIMEOUT_MS,
      'DEEPSEEK_TTS_TIMEOUT_MS',
      DEFAULT_TTS_TIMEOUT_MS,
      1,
      MAX_TIMEOUT_MS,
    ),
    asrTimeoutMs: parseIntegerEnv(
      env.DEEPSEEK_ASR_TIMEOUT_MS,
      'DEEPSEEK_ASR_TIMEOUT_MS',
      DEFAULT_ASR_TIMEOUT_MS,
      1,
      MAX_TIMEOUT_MS,
    ),
    filesTimeoutMs: parseIntegerEnv(
      env.DEEPSEEK_FILES_TIMEOUT_MS,
      'DEEPSEEK_FILES_TIMEOUT_MS',
      DEFAULT_FILES_TIMEOUT_MS,
      1,
      MAX_TIMEOUT_MS,
    ),
    inferenceTimeoutMs: parseIntegerEnv(
      env.DEEPSEEK_INFERENCE_TIMEOUT_MS,
      'DEEPSEEK_INFERENCE_TIMEOUT_MS',
      DEFAULT_INFERENCE_TIMEOUT_MS,
      1,
      MAX_TIMEOUT_MS,
    ),
    ttsOutputDir,
    ttsMaxBytes: parseIntegerEnv(
      env.DEEPSEEK_TTS_MAX_BYTES,
      'DEEPSEEK_TTS_MAX_BYTES',
      DEFAULT_TTS_MAX_BYTES,
      1,
    ),
    ttsMaxInlineBytes: parseIntegerEnv(
      env.DEEPSEEK_TTS_MAX_INLINE_BYTES,
      'DEEPSEEK_TTS_MAX_INLINE_BYTES',
      DEFAULT_TTS_MAX_INLINE_BYTES,
      0,
    ),
    allowedLocalDirs: parsePathDelimitedList(env.DEEPSEEK_ALLOWED_LOCAL_DIRS),
  };
}

export type TransportMode = 'stdio' | 'http';

export type ArtifactStoreMode = 'memory' | 'redis' | 'postgres' | 'hybrid';

export interface HttpServerConfig {
  host: string;
  port: number;
  path: string;
  publicUrl?: string;
  allowedHosts?: string[];
  allowedOrigins?: string[];
  authToken?: string;
  allowInsecureNonLoopback: boolean;
  maxBodyBytes: number;
  headersTimeoutMs: number;
  bodyTimeoutMs: number;
  maxTtsBytes: number;
  maxConcurrentRequests: number;
  artifactsEnabled: boolean;
  artifactStore: ArtifactStoreMode;
  artifactHmacSecret?: string;
  artifactHmacSecretPrevious?: string;
  artifactTtlSeconds: number;
  artifactMaxTotalBytes: number;
  artifactMaxOwnerBytes?: number;
  artifactMaxItemBytes: number;
  artifactChunkBytes: number;
  artifactCacheMaxItemBytes: number;
  artifactSweepIntervalMs: number;
  redisUrl?: string;
  redisKeyPrefix: string;
  pgUrl?: string;
  pgSchema: string;
  pgTablePrefix: string;
  pgUnlogged: boolean;
  pgAutoMigrate: boolean;
  pgPoolMax: number;
  allowRemoteFileUrls: boolean;
  logLevel: LogLevel;
  logFormat: LogFormat;
  metricsEnabled: boolean;
  metricsPath: string;
  metricsAuthToken?: string;
}

export type HttpConfig = HttpServerConfig;

export interface CliOptions {
  transport?: TransportMode;
  host?: string;
  port?: number;
  path?: string;
  publicUrl?: string;
  artifactsEnabled?: boolean;
  logLevel?: LogLevel;
  logFormat?: LogFormat;
  metricsEnabled?: boolean;
  metricsPath?: string;
  help: boolean;
}

const VALID_LOG_LEVELS = new Set<LogLevel>(['debug', 'info', 'warn', 'error', 'silent']);
const VALID_LOG_FORMATS = new Set<LogFormat>(['text', 'json']);
const VALID_ARTIFACT_STORES = new Set<ArtifactStoreMode>(['memory', 'redis', 'postgres', 'hybrid']);
const SQL_IDENTIFIER_PATTERN = /^[a-z_][a-z0-9_]*$/;
const SQL_PREFIX_PATTERN = /^[a-z_][a-z0-9_]*$/i;

function parseArtifactStoreValue(raw: string | undefined): ArtifactStoreMode {
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_HTTP_ARTIFACT_STORE;
  }
  const normalized = raw.trim().toLowerCase() as ArtifactStoreMode;
  if (VALID_ARTIFACT_STORES.has(normalized)) {
    return normalized;
  }
  throw new Error(
    `Invalid environment variable MCP_HTTP_ARTIFACT_STORE: expected one of "memory", "redis", "postgres", or "hybrid", received "${raw}".`,
  );
}

function validateConnectionUrl(
  raw: string | undefined,
  envName: string,
  allowedProtocols: readonly string[],
): string | undefined {
  if (raw === undefined || raw.trim() === '') {
    return undefined;
  }
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid environment variable ${envName}: not a valid URL.`);
  }
  if (!allowedProtocols.includes(parsed.protocol)) {
    throw new Error(
      `Invalid environment variable ${envName}: protocol must be one of ${allowedProtocols.join(', ')}.`,
    );
  }
  return trimmed;
}

function validateSqlIdentifier(raw: string | undefined, envName: string, fallback: string): string {
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const trimmed = raw.trim();
  if (!SQL_IDENTIFIER_PATTERN.test(trimmed) || trimmed.length > 63) {
    throw new Error(
      `Invalid environment variable ${envName}: must match /^[a-z_][a-z0-9_]*$/ (max 63 chars), received "${raw}".`,
    );
  }
  return trimmed;
}

function validateSqlPrefix(raw: string | undefined, envName: string, fallback: string): string {
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const trimmed = raw.trim();
  if (!SQL_PREFIX_PATTERN.test(trimmed) || trimmed.length > 32) {
    throw new Error(
      `Invalid environment variable ${envName}: must match /^[a-z_][a-z0-9_]*$/i (max 32 chars), received "${raw}".`,
    );
  }
  return trimmed.toLowerCase();
}

function parseLogLevelValue(raw: string, source: string): LogLevel {
  const normalized = raw.trim().toLowerCase() as LogLevel;
  if (VALID_LOG_LEVELS.has(normalized)) {
    return normalized;
  }
  throw new Error(
    `Invalid ${source}: expected one of "debug", "info", "warn", "error", or "silent", received "${raw}".`,
  );
}

function parseLogFormatValue(raw: string, source: string): LogFormat {
  const normalized = raw.trim().toLowerCase() as LogFormat;
  if (VALID_LOG_FORMATS.has(normalized)) {
    return normalized;
  }
  throw new Error(`Invalid ${source}: expected "text" or "json", received "${raw}".`);
}

function parseBooleanEnv(
  raw: string | undefined,
  name: string,
  fallback: boolean,
): boolean {
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') {
    return true;
  }
  if (normalized === 'false' || normalized === '0') {
    return false;
  }
  throw new Error(
    `Invalid environment variable ${name}: expected "true", "false", "1", or "0", received "${raw}".`,
  );
}

function parseTransportValue(raw: string, source: string): TransportMode {
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'stdio') {
    return 'stdio';
  }
  if (normalized === 'http' || normalized === 'streamable-http') {
    return 'http';
  }
  throw new Error(
    `Invalid ${source}: expected "stdio" or "http" (or "streamable-http"), received "${raw}".`,
  );
}

function parsePortValue(raw: string, source: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${source}: expected an integer between 0 and 65535, received "${raw}".`);
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`Invalid ${source}: expected an integer between 0 and 65535, received "${raw}".`);
  }
  return parsed;
}

function normalizeHttpPathValue(raw: string, source: string): string {
  const trimmed = raw.trim();
  if (trimmed === '' || /[\s?#]/.test(trimmed)) {
    throw new Error(`Invalid ${source}: expected a URL pathname without whitespace, query, or fragment, received "${raw}".`);
  }
  const withLeadingSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  if (withLeadingSlash === '/') {
    return '/';
  }
  return withLeadingSlash.replace(/\/+$/, '') || '/';
}

function normalizePublicUrlValue(raw: string, source: string): string {
  const trimmed = raw.trim();
  if (trimmed === '') {
    throw new Error(`Invalid ${source}: URL must not be empty.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid ${source}: "${raw}" is not a valid URL.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid ${source}: must use http or https protocol.`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error(`Invalid ${source}: must not include credentials.`);
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new Error(`Invalid ${source}: must not include query string or fragment.`);
  }
  return trimmed.replace(/\/+$/, '');
}

function parseCommaSeparatedList(raw: string | undefined): string[] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const items = raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return items.length > 0 ? items : undefined;
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (normalized === 'localhost' || normalized === '::1' || normalized === '0:0:0:0:0:0:0:1') {
    return true;
  }
  if (/^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(normalized)) {
    return true;
  }
  if (normalized.includes(':')) {
    try {
      return new URL(`http://[${normalized}]`).hostname === '[::1]';
    } catch {
      return false;
    }
  }
  return false;
}

export function parseCliArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = { help: false };

  const readFlagValue = (index: number, flagName: string, inlineValue?: string): [string, number] => {
    if (inlineValue !== undefined) {
      if (inlineValue === '') {
        throw new Error(`Missing value for ${flagName}.`);
      }
      return [inlineValue, index];
    }
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('-')) {
      throw new Error(`Missing value for ${flagName}.`);
    }
    return [next, index + 1];
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '-h' || arg === '--help') {
      options.help = true;
      continue;
    }
    if (arg === '--http') {
      options.transport = 'http';
      continue;
    }
    if (arg === '--stdio') {
      options.transport = 'stdio';
      continue;
    }
    if (arg === '--metrics') {
      options.metricsEnabled = true;
      continue;
    }
    if (arg === '--no-metrics') {
      options.metricsEnabled = false;
      continue;
    }
    if (arg === '--artifacts') {
      options.artifactsEnabled = true;
      continue;
    }
    if (arg === '--no-artifacts') {
      options.artifactsEnabled = false;
      continue;
    }

    const eqIndex = arg.indexOf('=');
    const flag = eqIndex >= 0 ? arg.slice(0, eqIndex) : arg;
    const inlineValue = eqIndex >= 0 ? arg.slice(eqIndex + 1) : undefined;

    switch (flag) {
      case '--transport': {
        const [value, nextIndex] = readFlagValue(i, '--transport', inlineValue);
        options.transport = parseTransportValue(value, '--transport');
        i = nextIndex;
        break;
      }
      case '--host': {
        const [value, nextIndex] = readFlagValue(i, '--host', inlineValue);
        const trimmed = value.trim();
        if (trimmed === '') {
          throw new Error('Invalid --host: hostname must not be empty.');
        }
        options.host = trimmed;
        i = nextIndex;
        break;
      }
      case '--port': {
        const [value, nextIndex] = readFlagValue(i, '--port', inlineValue);
        options.port = parsePortValue(value, '--port');
        i = nextIndex;
        break;
      }
      case '--path': {
        const [value, nextIndex] = readFlagValue(i, '--path', inlineValue);
        options.path = normalizeHttpPathValue(value, '--path');
        i = nextIndex;
        break;
      }
      case '--public-url': {
        const [value, nextIndex] = readFlagValue(i, '--public-url', inlineValue);
        options.publicUrl = normalizePublicUrlValue(value, '--public-url');
        i = nextIndex;
        break;
      }
      case '--log-level': {
        const [value, nextIndex] = readFlagValue(i, '--log-level', inlineValue);
        options.logLevel = parseLogLevelValue(value, '--log-level');
        i = nextIndex;
        break;
      }
      case '--log-format': {
        const [value, nextIndex] = readFlagValue(i, '--log-format', inlineValue);
        options.logFormat = parseLogFormatValue(value, '--log-format');
        i = nextIndex;
        break;
      }
      case '--metrics-path': {
        const [value, nextIndex] = readFlagValue(i, '--metrics-path', inlineValue);
        options.metricsPath = normalizeHttpPathValue(value, '--metrics-path');
        i = nextIndex;
        break;
      }
      default:
        throw new Error(`Unknown CLI option "${arg}". Run with --help for usage.`);
    }
  }

  return options;
}

export function loadTransportMode(
  env: NodeJS.ProcessEnv = process.env,
  cli: Partial<CliOptions> = {},
): TransportMode {
  if (cli.transport !== undefined) {
    return cli.transport;
  }
  const raw = env.MCP_TRANSPORT;
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_TRANSPORT;
  }
  return parseTransportValue(raw, 'environment variable MCP_TRANSPORT');
}

export function loadHttpConfig(
  env: NodeJS.ProcessEnv = process.env,
  cli: Partial<CliOptions> = {},
): HttpServerConfig {
  const host = cli.host ?? (env.MCP_HTTP_HOST?.trim() || DEFAULT_HTTP_HOST);
  const port =
    cli.port ??
    (env.MCP_HTTP_PORT !== undefined && env.MCP_HTTP_PORT.trim() !== ''
      ? parsePortValue(env.MCP_HTTP_PORT, 'environment variable MCP_HTTP_PORT')
      : DEFAULT_HTTP_PORT);
  const pathValue =
    cli.path ??
    (env.MCP_HTTP_PATH !== undefined && env.MCP_HTTP_PATH.trim() !== ''
      ? normalizeHttpPathValue(env.MCP_HTTP_PATH, 'environment variable MCP_HTTP_PATH')
      : DEFAULT_HTTP_PATH);
  const publicUrl =
    cli.publicUrl ??
    (env.MCP_HTTP_PUBLIC_URL !== undefined && env.MCP_HTTP_PUBLIC_URL.trim() !== ''
      ? normalizePublicUrlValue(env.MCP_HTTP_PUBLIC_URL, 'environment variable MCP_HTTP_PUBLIC_URL')
      : undefined);
  const artifactsEnabled =
    cli.artifactsEnabled ??
    parseBooleanEnv(
      env.MCP_HTTP_ARTIFACTS_ENABLED,
      'MCP_HTTP_ARTIFACTS_ENABLED',
      DEFAULT_HTTP_ARTIFACTS_ENABLED,
    );
  const allowRemoteFileUrls = parseBooleanEnv(
    env.MCP_HTTP_ALLOW_REMOTE_FILE_URLS,
    'MCP_HTTP_ALLOW_REMOTE_FILE_URLS',
    DEFAULT_HTTP_ALLOW_REMOTE_FILE_URLS,
  );
  const authToken = env.MCP_HTTP_AUTH_TOKEN?.trim();
  const logLevel =
    cli.logLevel ??
    (env.MCP_HTTP_LOG_LEVEL !== undefined && env.MCP_HTTP_LOG_LEVEL.trim() !== ''
      ? parseLogLevelValue(env.MCP_HTTP_LOG_LEVEL, 'environment variable MCP_HTTP_LOG_LEVEL')
      : DEFAULT_HTTP_LOG_LEVEL);
  const logFormat =
    cli.logFormat ??
    (env.MCP_HTTP_LOG_FORMAT !== undefined && env.MCP_HTTP_LOG_FORMAT.trim() !== ''
      ? parseLogFormatValue(env.MCP_HTTP_LOG_FORMAT, 'environment variable MCP_HTTP_LOG_FORMAT')
      : DEFAULT_HTTP_LOG_FORMAT);
  const metricsEnabled =
    cli.metricsEnabled ??
    parseBooleanEnv(
      env.MCP_HTTP_METRICS_ENABLED,
      'MCP_HTTP_METRICS_ENABLED',
      DEFAULT_HTTP_METRICS_ENABLED,
    );
  const metricsPath =
    cli.metricsPath ??
    (env.MCP_HTTP_METRICS_PATH !== undefined && env.MCP_HTTP_METRICS_PATH.trim() !== ''
      ? normalizeHttpPathValue(env.MCP_HTTP_METRICS_PATH, 'environment variable MCP_HTTP_METRICS_PATH')
      : DEFAULT_HTTP_METRICS_PATH);
  const metricsAuthToken = env.MCP_HTTP_METRICS_AUTH_TOKEN?.trim();

  if (metricsEnabled) {
    if (metricsPath === pathValue) {
      throw new Error(
        `Invalid HTTP metrics configuration: metrics path "${metricsPath}" must not collide with MCP path "${pathValue}".`,
      );
    }
    if (metricsPath === '/health') {
      throw new Error(
        `Invalid HTTP metrics configuration: metrics path "${metricsPath}" must not collide with health endpoint "/health".`,
      );
    }
    if (metricsPath === '/ready') {
      throw new Error(
        `Invalid HTTP metrics configuration: metrics path "${metricsPath}" must not collide with readiness endpoint "/ready".`,
      );
    }
    if (artifactsEnabled) {
      const artifactsBase = pathValue === '/' ? '/artifacts' : `${pathValue}/artifacts`;
      if (metricsPath === artifactsBase || metricsPath.startsWith(`${artifactsBase}/`)) {
        throw new Error(
          `Invalid HTTP metrics configuration: metrics path "${metricsPath}" must not collide with artifacts path "${artifactsBase}".`,
        );
      }
    }
  }

  const allowInsecureNonLoopback = parseBooleanEnv(
    env.MCP_HTTP_ALLOW_INSECURE_NON_LOOPBACK,
    'MCP_HTTP_ALLOW_INSECURE_NON_LOOPBACK',
    DEFAULT_HTTP_ALLOW_INSECURE_NON_LOOPBACK,
  );

  const artifactStore = parseArtifactStoreValue(env.MCP_HTTP_ARTIFACT_STORE);
  const rawHmacSecret = env.MCP_HTTP_ARTIFACT_HMAC_SECRET?.trim();
  const artifactHmacSecret = rawHmacSecret && rawHmacSecret.length > 0 ? rawHmacSecret : undefined;
  const rawHmacSecretPrev = env.MCP_HTTP_ARTIFACT_HMAC_SECRET_PREVIOUS?.trim();
  const artifactHmacSecretPrevious =
    rawHmacSecretPrev && rawHmacSecretPrev.length > 0 ? rawHmacSecretPrev : undefined;
  const redisUrl = validateConnectionUrl(env.MCP_HTTP_REDIS_URL, 'MCP_HTTP_REDIS_URL', [
    'redis:',
    'rediss:',
  ]);
  const redisKeyPrefix =
    env.MCP_HTTP_REDIS_KEY_PREFIX !== undefined && env.MCP_HTTP_REDIS_KEY_PREFIX.trim() !== ''
      ? env.MCP_HTTP_REDIS_KEY_PREFIX.trim()
      : DEFAULT_HTTP_REDIS_KEY_PREFIX;
  const pgUrl = validateConnectionUrl(env.MCP_HTTP_PG_URL, 'MCP_HTTP_PG_URL', [
    'postgres:',
    'postgresql:',
  ]);
  const pgSchema = validateSqlIdentifier(
    env.MCP_HTTP_PG_SCHEMA,
    'MCP_HTTP_PG_SCHEMA',
    DEFAULT_HTTP_PG_SCHEMA,
  );
  const pgTablePrefix = validateSqlPrefix(
    env.MCP_HTTP_PG_TABLE_PREFIX,
    'MCP_HTTP_PG_TABLE_PREFIX',
    DEFAULT_HTTP_PG_TABLE_PREFIX,
  );
  const pgUnlogged = parseBooleanEnv(
    env.MCP_HTTP_PG_UNLOGGED,
    'MCP_HTTP_PG_UNLOGGED',
    DEFAULT_HTTP_PG_UNLOGGED,
  );
  const pgAutoMigrate = parseBooleanEnv(
    env.MCP_HTTP_PG_AUTO_MIGRATE,
    'MCP_HTTP_PG_AUTO_MIGRATE',
    DEFAULT_HTTP_PG_AUTO_MIGRATE,
  );
  const pgPoolMax = parseIntegerEnv(
    env.MCP_HTTP_PG_POOL_MAX,
    'MCP_HTTP_PG_POOL_MAX',
    DEFAULT_HTTP_PG_POOL_MAX,
    1,
    200,
  );

  if (artifactsEnabled && artifactStore !== 'memory') {
    if (
      !artifactHmacSecret ||
      Buffer.byteLength(artifactHmacSecret, 'utf8') < MIN_ARTIFACT_HMAC_SECRET_BYTES
    ) {
      throw new Error(
        `Invalid artifact store configuration: MCP_HTTP_ARTIFACT_HMAC_SECRET (at least ${MIN_ARTIFACT_HMAC_SECRET_BYTES} bytes) is required when MCP_HTTP_ARTIFACT_STORE="${artifactStore}".`,
      );
    }
    if ((artifactStore === 'redis' || artifactStore === 'hybrid') && !redisUrl) {
      throw new Error(
        `Invalid artifact store configuration: MCP_HTTP_REDIS_URL is required when MCP_HTTP_ARTIFACT_STORE="${artifactStore}".`,
      );
    }
    if ((artifactStore === 'postgres' || artifactStore === 'hybrid') && !pgUrl) {
      throw new Error(
        `Invalid artifact store configuration: MCP_HTTP_PG_URL is required when MCP_HTTP_ARTIFACT_STORE="${artifactStore}".`,
      );
    }
  }
  if (
    artifactHmacSecret &&
    Buffer.byteLength(artifactHmacSecret, 'utf8') < MIN_ARTIFACT_HMAC_SECRET_BYTES
  ) {
    throw new Error(
      `Invalid environment variable MCP_HTTP_ARTIFACT_HMAC_SECRET: must be at least ${MIN_ARTIFACT_HMAC_SECRET_BYTES} bytes.`,
    );
  }
  if (
    artifactHmacSecretPrevious &&
    Buffer.byteLength(artifactHmacSecretPrevious, 'utf8') < MIN_ARTIFACT_HMAC_SECRET_BYTES
  ) {
    throw new Error(
      `Invalid environment variable MCP_HTTP_ARTIFACT_HMAC_SECRET_PREVIOUS: must be at least ${MIN_ARTIFACT_HMAC_SECRET_BYTES} bytes.`,
    );
  }

  return {
    host,
    port,
    path: pathValue,
    publicUrl,
    allowedHosts: parseCommaSeparatedList(env.MCP_HTTP_ALLOWED_HOSTS),
    allowedOrigins: parseCommaSeparatedList(env.MCP_HTTP_ALLOWED_ORIGINS),
    authToken: authToken && authToken.length > 0 ? authToken : undefined,
    allowInsecureNonLoopback,
    maxBodyBytes: parseIntegerEnv(
      env.MCP_HTTP_MAX_BODY_BYTES,
      'MCP_HTTP_MAX_BODY_BYTES',
      DEFAULT_HTTP_MAX_BODY_BYTES,
      1,
    ),
    headersTimeoutMs: parseIntegerEnv(
      env.MCP_HTTP_HEADERS_TIMEOUT_MS,
      'MCP_HTTP_HEADERS_TIMEOUT_MS',
      DEFAULT_HTTP_HEADERS_TIMEOUT_MS,
      1,
      MAX_TIMEOUT_MS,
    ),
    bodyTimeoutMs: parseIntegerEnv(
      env.MCP_HTTP_BODY_TIMEOUT_MS,
      'MCP_HTTP_BODY_TIMEOUT_MS',
      DEFAULT_HTTP_BODY_TIMEOUT_MS,
      1,
      MAX_TIMEOUT_MS,
    ),
    maxTtsBytes: parseIntegerEnv(
      env.MCP_HTTP_MAX_TTS_BYTES,
      'MCP_HTTP_MAX_TTS_BYTES',
      DEFAULT_HTTP_MAX_TTS_BYTES,
      1,
    ),
    maxConcurrentRequests: parseIntegerEnv(
      env.MCP_HTTP_MAX_CONCURRENT_REQUESTS,
      'MCP_HTTP_MAX_CONCURRENT_REQUESTS',
      DEFAULT_HTTP_MAX_CONCURRENT_REQUESTS,
      0,
    ),
    artifactsEnabled,
    artifactStore,
    artifactHmacSecret,
    artifactHmacSecretPrevious,
    artifactTtlSeconds: parseIntegerEnv(
      env.MCP_HTTP_ARTIFACT_TTL_SECONDS,
      'MCP_HTTP_ARTIFACT_TTL_SECONDS',
      DEFAULT_HTTP_ARTIFACT_TTL_SECONDS,
      1,
      MAX_ARTIFACT_TTL_SECONDS,
    ),
    artifactMaxTotalBytes: parseIntegerEnv(
      env.MCP_HTTP_ARTIFACT_MAX_TOTAL_BYTES,
      'MCP_HTTP_ARTIFACT_MAX_TOTAL_BYTES',
      DEFAULT_HTTP_ARTIFACT_MAX_TOTAL_BYTES,
      1,
    ),
    artifactMaxOwnerBytes: parseOptionalIntegerEnv(
      env.MCP_HTTP_ARTIFACT_MAX_OWNER_BYTES,
      'MCP_HTTP_ARTIFACT_MAX_OWNER_BYTES',
      1,
    ),
    artifactMaxItemBytes: parseIntegerEnv(
      env.MCP_HTTP_ARTIFACT_MAX_ITEM_BYTES,
      'MCP_HTTP_ARTIFACT_MAX_ITEM_BYTES',
      DEFAULT_HTTP_ARTIFACT_MAX_ITEM_BYTES,
      1,
    ),
    artifactChunkBytes: parseIntegerEnv(
      env.MCP_HTTP_ARTIFACT_CHUNK_BYTES,
      'MCP_HTTP_ARTIFACT_CHUNK_BYTES',
      DEFAULT_HTTP_ARTIFACT_CHUNK_BYTES,
      1024,
      64 * 1024 * 1024,
    ),
    artifactCacheMaxItemBytes: parseIntegerEnv(
      env.MCP_HTTP_ARTIFACT_CACHE_MAX_ITEM_BYTES,
      'MCP_HTTP_ARTIFACT_CACHE_MAX_ITEM_BYTES',
      DEFAULT_HTTP_ARTIFACT_CACHE_MAX_ITEM_BYTES,
      0,
    ),
    artifactSweepIntervalMs: parseIntegerEnv(
      env.MCP_HTTP_ARTIFACT_SWEEP_INTERVAL_MS,
      'MCP_HTTP_ARTIFACT_SWEEP_INTERVAL_MS',
      DEFAULT_HTTP_ARTIFACT_SWEEP_INTERVAL_MS,
      0,
      MAX_TIMEOUT_MS,
    ),
    redisUrl,
    redisKeyPrefix,
    pgUrl,
    pgSchema,
    pgTablePrefix,
    pgUnlogged,
    pgAutoMigrate,
    pgPoolMax,
    allowRemoteFileUrls,
    logLevel,
    logFormat,
    metricsEnabled,
    metricsPath,
    metricsAuthToken: metricsAuthToken && metricsAuthToken.length > 0 ? metricsAuthToken : undefined,
  };
}
