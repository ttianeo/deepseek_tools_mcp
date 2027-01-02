// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import type { SdkLogger } from '@modelcontextprotocol/server';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';
export type ActiveLogLevel = Exclude<LogLevel, 'silent'>;
export type LogFormat = 'text' | 'json';
export type LogFields = Record<string, unknown>;
export type LogOutputStream = Pick<NodeJS.WritableStream, 'write'>;

export interface ConsoleLoggerOptions {
  level?: LogLevel;
  format?: LogFormat;
  stream?: LogOutputStream;
  secrets?: ReadonlyArray<string | undefined>;
  baseFields?: LogFields;
}

const LOG_LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 50,
};

const LEVEL_LABELS: Record<ActiveLogLevel, string> = {
  debug: 'DEBUG',
  info: 'INFO',
  warn: 'WARN',
  error: 'ERROR',
};

const SENSITIVE_FIELD_KEYS = new Set([
  'authorization',
  'x-deepseek-api-key',
  'cookie',
  'set-cookie',
  'api_key',
  'apikey',
  'auth_token',
]);

const URL_SECRET_PROTOCOLS = new Set([
  'redis:',
  'rediss:',
  'postgres:',
  'postgresql:',
  'http:',
  'https:',
]);

function addUrlCredentialSecrets(target: Set<string>, candidate: string): void {
  if (!candidate.includes('://') || !candidate.includes('@')) {
    return;
  }
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return;
  }
  if (!URL_SECRET_PROTOCOLS.has(parsed.protocol)) {
    return;
  }
  if (parsed.password.length > 0) {
    target.add(parsed.password);
    try {
      const decoded = decodeURIComponent(parsed.password);
      if (decoded.length > 0) {
        target.add(decoded);
      }
    } catch {
      // Ignore malformed percent-encoding
    }
    if (parsed.username.length > 0) {
      target.add(`${parsed.username}:${parsed.password}`);
      try {
        target.add(`${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`);
      } catch {
        // Ignore malformed percent-encoding
      }
    }
  }
}

function normalizeSecrets(secrets?: ReadonlyArray<string | undefined>): string[] {
  if (!secrets || secrets.length === 0) {
    return [];
  }
  const unique = new Set<string>();
  for (const secret of secrets) {
    if (secret && secret.length > 0) {
      unique.add(secret);
      addUrlCredentialSecrets(unique, secret);
    }
  }
  // Sort longest first so longer secrets are redacted before shorter substrings.
  return Array.from(unique).sort((a, b) => b.length - a.length);
}

/**
 * Replace all occurrences of any registered non-empty secret with "[REDACTED]".
 */
export function redactSecrets(text: string, secrets: ReadonlyArray<string | undefined>): string {
  const normalized = normalizeSecrets(secrets);
  if (normalized.length === 0 || text.length === 0) {
    return text;
  }
  let result = text;
  for (const secret of normalized) {
    result = result.replaceAll(secret, '[REDACTED]');
  }
  return result;
}

/**
 * Escape CR, LF, tab, and ASCII control characters to prevent log injection
 * in single-line text log output.
 */
function sanitizeTextFragment(text: string): string {
  return text.replace(/[\x00-\x1f\x7f]/g, (ch) => {
    switch (ch) {
      case '\r':
        return '\\r';
      case '\n':
        return '\\n';
      case '\t':
        return '\\t';
      default:
        return `\\x${ch.charCodeAt(0).toString(16).padStart(2, '0')}`;
    }
  });
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function sanitizeJsonValue(
  value: unknown,
  secrets: readonly string[],
  seen: WeakSet<object>,
): unknown {
  if (typeof value === 'string') {
    return redactSecrets(value, secrets);
  }
  if (
    value === null ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'undefined'
  ) {
    return value;
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (value instanceof Error) {
    return redactSecrets(value.message, secrets);
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      return '[Circular]';
    }
    seen.add(value);
    try {
      return value.map((item) => sanitizeJsonValue(item, secrets, seen));
    } finally {
      seen.delete(value);
    }
  }
  if (typeof value === 'object') {
    if (seen.has(value)) {
      return '[Circular]';
    }
    seen.add(value);
    try {
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value)) {
        if (entry === undefined) {
          continue;
        }
        if (SENSITIVE_FIELD_KEYS.has(key.toLowerCase())) {
          out[key] = '[REDACTED]';
        } else {
          out[key] = sanitizeJsonValue(entry, secrets, seen);
        }
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  return redactSecrets(String(value), secrets);
}

function formatTextValue(value: unknown, secrets: readonly string[]): string {
  if (value === null) {
    return 'null';
  }
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  let raw: string;
  if (typeof value === 'string') {
    raw = value;
  } else if (value instanceof Error) {
    raw = value.message;
  } else {
    const sanitized = sanitizeJsonValue(value, secrets, new WeakSet<object>());
    raw = safeJsonStringify(sanitized);
  }
  const redacted = redactSecrets(raw, secrets);
  if (redacted.length === 0 || /[\s"=\x00-\x1f\x7f]/.test(redacted)) {
    return JSON.stringify(redacted).replace(/\x7f/g, '\\x7f');
  }
  return redacted;
}

function formatSdkArgs(args: unknown[]): string {
  const parts: string[] = [];
  for (const arg of args) {
    if (arg === undefined) {
      continue;
    }
    if (typeof arg === 'string') {
      parts.push(arg);
    } else if (arg instanceof Error) {
      parts.push(arg.message);
    } else if (typeof arg === 'object' && arg !== null) {
      parts.push(safeJsonStringify(arg));
    } else {
      parts.push(String(arg));
    }
  }
  return parts.join(' ').trim();
}

export class ConsoleLogger {
  readonly level: LogLevel;
  readonly format: LogFormat;
  private readonly stream: LogOutputStream;
  private readonly secrets: readonly string[];
  private readonly baseFields: Readonly<LogFields>;

  constructor(options: ConsoleLoggerOptions = {}) {
    this.level = options.level ?? 'info';
    this.format = options.format ?? 'text';
    this.stream = options.stream ?? process.stderr;
    this.secrets = normalizeSecrets(options.secrets);
    this.baseFields = options.baseFields ? { ...options.baseFields } : {};
  }

  isLevelEnabled(level: LogLevel): boolean {
    if (level === 'silent') {
      return false;
    }
    return LOG_LEVEL_PRIORITY[level] >= LOG_LEVEL_PRIORITY[this.level];
  }

  child(fields: LogFields): ConsoleLogger {
    return new ConsoleLogger({
      level: this.level,
      format: this.format,
      stream: this.stream,
      secrets: this.secrets,
      baseFields: { ...this.baseFields, ...fields },
    });
  }

  withExtraSecrets(secrets: ReadonlyArray<string | undefined>): ConsoleLogger {
    const extra = normalizeSecrets(secrets);
    if (extra.length === 0) {
      return this;
    }
    return new ConsoleLogger({
      level: this.level,
      format: this.format,
      stream: this.stream,
      secrets: [...this.secrets, ...extra],
      baseFields: this.baseFields,
    });
  }

  debug(event: string, fields?: LogFields, message?: string): void {
    this.log('debug', event, fields, message);
  }

  info(event: string, fields?: LogFields, message?: string): void {
    this.log('info', event, fields, message);
  }

  warn(event: string, fields?: LogFields, message?: string): void {
    this.log('warn', event, fields, message);
  }

  error(event: string, fields?: LogFields, message?: string): void {
    this.log('error', event, fields, message);
  }

  toSdkLogger(): SdkLogger {
    return {
      debug: (...args: unknown[]) => {
        if (!this.isLevelEnabled('debug')) {
          return;
        }
        const message = formatSdkArgs(args);
        if (message.length > 0) {
          this.debug('mcp.sdk', undefined, message);
        }
      },
      warn: (...args: unknown[]) => {
        if (!this.isLevelEnabled('warn')) {
          return;
        }
        const message = formatSdkArgs(args);
        if (message.length > 0) {
          this.warn('mcp.sdk', undefined, message);
        }
      },
    };
  }

  private log(level: ActiveLogLevel, event: string, fields?: LogFields, message?: string): void {
    if (!this.isLevelEnabled(level)) {
      return;
    }

    const timestamp = new Date().toISOString();
    const mergedFields: LogFields = fields ? { ...this.baseFields, ...fields } : { ...this.baseFields };

    const line =
      this.format === 'json'
        ? this.formatJsonLine(timestamp, level, event, mergedFields, message)
        : this.formatTextLine(timestamp, level, event, mergedFields, message);

    try {
      this.stream.write(line);
    } catch {
      // Never allow log stream write errors to disrupt request handling.
    }
  }

  private formatTextLine(
    timestamp: string,
    level: ActiveLogLevel,
    event: string,
    fields: LogFields,
    message?: string,
  ): string {
    const safeEvent = sanitizeTextFragment(redactSecrets(event, this.secrets));
    const parts: string[] = [`${timestamp} [${LEVEL_LABELS[level]}] ${safeEvent}`];

    if (message !== undefined && message.length > 0) {
      parts.push(sanitizeTextFragment(redactSecrets(message, this.secrets)));
    }

    for (const [rawKey, value] of Object.entries(fields)) {
      if (value === undefined) {
        continue;
      }
      const key = sanitizeTextFragment(rawKey);
      if (SENSITIVE_FIELD_KEYS.has(rawKey.toLowerCase())) {
        parts.push(`${key}=[REDACTED]`);
      } else {
        parts.push(`${key}=${formatTextValue(value, this.secrets)}`);
      }
    }

    return `${parts.join(' ')}\n`;
  }

  private formatJsonLine(
    timestamp: string,
    level: ActiveLogLevel,
    event: string,
    fields: LogFields,
    message?: string,
  ): string {
    const record: Record<string, unknown> = {
      timestamp,
      level,
      event: redactSecrets(event, this.secrets),
    };

    if (message !== undefined && message.length > 0) {
      record.message = redactSecrets(message, this.secrets);
    }

    const seen = new WeakSet<object>();
    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined) {
        continue;
      }
      if (key === 'timestamp' || key === 'level' || key === 'event' || key === 'message') {
        continue;
      }
      if (SENSITIVE_FIELD_KEYS.has(key.toLowerCase())) {
        record[key] = '[REDACTED]';
      } else {
        record[key] = sanitizeJsonValue(value, this.secrets, seen);
      }
    }

    return `${JSON.stringify(record)}\n`;
  }
}

export function createConsoleLogger(options?: ConsoleLoggerOptions): ConsoleLogger {
  return new ConsoleLogger(options);
}

export function createNoopLogger(): ConsoleLogger {
  return new ConsoleLogger({
    level: 'silent',
    stream: {
      write: () => true,
    },
  });
}
