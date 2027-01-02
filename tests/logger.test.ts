import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { describe, expect, it, vi } from 'vitest';
import {
  DeepSeekClient,
  normalizeUpstreamPath,
  type UpstreamApiCallEvent,
} from '../src/client.js';
import type { DeepSeekConfig } from '../src/config.js';
import {
  ConsoleLogger,
  createConsoleLogger,
  createNoopLogger,
  redactSecrets,
  type LogFormat,
  type LogLevel,
} from '../src/logger.js';
import { createServer, type ToolCallEvent } from '../src/server.js';

function createMemoryStream(): { lines: string[]; stream: { write: (chunk: string) => boolean } } {
  const lines: string[] = [];
  return {
    lines,
    stream: {
      write(chunk: string) {
        lines.push(chunk);
        return true;
      },
    },
  };
}

function makeConfig(overrides: Partial<DeepSeekConfig> = {}): DeepSeekConfig {
  return {
    apiKey: 'sk-test-secret-key',
    baseUrl: 'https://api.deepseek.com',
    timeoutMs: 5_000,
    ocrTimeoutMs: 5_000,
    ttsTimeoutMs: 5_000,
    asrTimeoutMs: 5_000,
    filesTimeoutMs: 5_000,
    inferenceTimeoutMs: 5_000,
    ttsOutputDir: '/tmp/deepseek-tts-test',
    ttsMaxInlineBytes: 1_024,
    ...overrides,
  };
}

describe('redactSecrets', () => {
  it('redacts all non-empty secrets with longest-first precedence', () => {
    expect(redactSecrets('token=abc-12345 and short=abc', ['abc', 'abc-12345', undefined, ''])).toBe(
      'token=[REDACTED] and short=[REDACTED]',
    );
    expect(redactSecrets('no secrets here', [])).toBe('no secrets here');
    expect(redactSecrets('', ['secret'])).toBe('');
  });

  it('extracts and redacts embedded credentials from Redis/PostgreSQL/HTTP URLs', () => {
    const redisUrl = 'rediss://default:s3cr3t%20pass@redis.internal:6380/0';
    const pgUrl = 'postgresql://appuser:PgPass!99@db.internal:5432/mcp';
    expect(
      redactSecrets(
        'auth failed for s3cr3t pass (encoded s3cr3t%20pass) and appuser:PgPass!99 on PgPass!99',
        [redisUrl, pgUrl],
      ),
    ).toBe('auth failed for [REDACTED] (encoded [REDACTED]) and [REDACTED] on [REDACTED]');
  });
});

describe('ConsoleLogger', () => {
  it('filters log events according to configured level and isLevelEnabled()', () => {
    const levels: LogLevel[] = ['debug', 'info', 'warn', 'error', 'silent'];
    const expectedCounts: Record<LogLevel, number> = {
      debug: 4,
      info: 3,
      warn: 2,
      error: 1,
      silent: 0,
    };

    for (const level of levels) {
      const { lines, stream } = createMemoryStream();
      const logger = createConsoleLogger({ level, format: 'text', stream });

      expect(logger.isLevelEnabled('silent')).toBe(false);
      expect(logger.isLevelEnabled('debug')).toBe(level === 'debug');
      expect(logger.isLevelEnabled('info')).toBe(level === 'debug' || level === 'info');
      expect(logger.isLevelEnabled('warn')).toBe(
        level === 'debug' || level === 'info' || level === 'warn',
      );
      expect(logger.isLevelEnabled('error')).toBe(level !== 'silent');

      logger.debug('evt.debug');
      logger.info('evt.info');
      logger.warn('evt.warn');
      logger.error('evt.error');

      expect(lines).toHaveLength(expectedCounts[level]);
    }
  });

  it('formats concise single-line text logs with key=value fields and CRLF sanitization', () => {
    const { lines, stream } = createMemoryStream();
    const logger = createConsoleLogger({
      level: 'debug',
      format: 'text',
      stream,
      secrets: ['sk-super-secret'],
    });

    logger.info('http.request', {
      method: 'POST',
      path: '/mcp',
      status: 200,
      duration_ms: 42.3,
      request_id: 'a1b2c3d4',
      skipped: undefined,
      note: 'contains spaces=yes',
      empty: '',
      flag: true,
      none: null,
    });

    expect(lines).toHaveLength(1);
    const line = lines[0]!;
    expect(line.endsWith('\n')).toBe(true);
    expect(line.slice(0, -1)).not.toMatch(/[\r\n]/);
    expect(line).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \[INFO\] http\.request method=POST path=\/mcp status=200 duration_ms=42\.3 request_id=a1b2c3d4 note="contains spaces=yes" empty="" flag=true none=null\n$/,
    );

    // CRLF log injection & secret redaction in text mode
    logger.warn(
      'http.error',
      {
        error: 'failed with sk-super-secret\r\nFAKE [INFO] injected',
        authorization: 'Bearer raw-header',
      },
      'line1\nline2 with sk-super-secret',
    );
    expect(lines).toHaveLength(2);
    const injectedLine = lines[1]!;
    expect(injectedLine.slice(0, -1)).not.toMatch(/[\r\n]/);
    expect(injectedLine).not.toContain('sk-super-secret');
    expect(injectedLine).not.toContain('raw-header');
    expect(injectedLine).toContain('[REDACTED]');
    expect(injectedLine).toContain('authorization=[REDACTED]');
    expect(injectedLine).toContain('\\r\\n');
  });

  it('formats single-line NDJSON logs with secret redaction and cycle safety', () => {
    const { lines, stream } = createMemoryStream();
    const logger = createConsoleLogger({
      level: 'info',
      format: 'json',
      stream,
      secrets: ['sk-json-secret', 'gw-token'],
    });

    const circular: Record<string, unknown> = { secret: 'has sk-json-secret' };
    circular.self = circular;

    logger.error(
      'http.error',
      {
        request_id: 'req-1',
        nested: { detail: 'gw-token leaked', authorization: 'Bearer should-redact' },
        circular,
        err: new Error('upstream sk-json-secret failure'),
        timestamp: 'should-not-override',
        level: 'should-not-override',
        event: 'should-not-override',
      },
      'failure with sk-json-secret\nand newline',
    );

    expect(lines).toHaveLength(1);
    const raw = lines[0]!;
    expect(raw.endsWith('\n')).toBe(true);
    expect(raw.slice(0, -1)).not.toMatch(/[\r\n]/);
    expect(raw).not.toContain('sk-json-secret');
    expect(raw).not.toContain('gw-token');
    expect(raw).not.toContain('should-redact');

    const parsed = JSON.parse(raw) as Record<string, unknown>;
    expect(parsed.level).toBe('error');
    expect(parsed.event).toBe('http.error');
    expect(parsed.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(parsed.message).toBe('failure with [REDACTED]\nand newline');
    expect(parsed.request_id).toBe('req-1');
    expect(parsed.err).toBe('upstream [REDACTED] failure');
    expect(parsed.nested).toEqual({
      detail: '[REDACTED] leaked',
      authorization: '[REDACTED]',
    });
    expect(parsed.circular).toEqual({
      secret: 'has [REDACTED]',
      self: '[Circular]',
    });
  });

  it('serializes shared non-circular DAG references without false [Circular] and protects message from fields.message', () => {
    const { lines, stream } = createMemoryStream();
    const logger = createConsoleLogger({
      level: 'info',
      format: 'json',
      stream,
      secrets: ['sk-dag-secret'],
    });

    const sharedLeaf = { token: 'sk-dag-secret', count: 3 };
    const sharedArray = ['a', sharedLeaf];

    logger.info(
      'dag.test',
      {
        first: sharedLeaf,
        second: sharedLeaf,
        list: [sharedLeaf, sharedArray, sharedArray],
        message: 'spoofed-field-message',
      },
      'real-envelope-message',
    );

    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(parsed.message).toBe('real-envelope-message');
    expect(parsed.first).toEqual({ token: '[REDACTED]', count: 3 });
    expect(parsed.second).toEqual({ token: '[REDACTED]', count: 3 });
    expect(parsed.list).toEqual([
      { token: '[REDACTED]', count: 3 },
      ['a', { token: '[REDACTED]', count: 3 }],
      ['a', { token: '[REDACTED]', count: 3 }],
    ]);
  });

  it('supports child() and withExtraSecrets() without mutating parent logger', () => {
    const { lines, stream } = createMemoryStream();
    const parent = createConsoleLogger({
      level: 'info',
      format: 'json',
      stream,
      secrets: ['parent-secret'],
    });

    expect(parent.withExtraSecrets([undefined, ''])).toBe(parent);

    const child = parent.child({ request_id: 'abc12345' }).withExtraSecrets(['client-secret']);
    child.info('mcp.tool.call', { detail: 'parent-secret client-secret' });
    parent.info('parent.event', { detail: 'parent-secret client-secret' });

    expect(lines).toHaveLength(2);
    const childRecord = JSON.parse(lines[0]!) as Record<string, unknown>;
    const parentRecord = JSON.parse(lines[1]!) as Record<string, unknown>;

    expect(childRecord.request_id).toBe('abc12345');
    expect(childRecord.detail).toBe('[REDACTED] [REDACTED]');
    expect(parentRecord.request_id).toBeUndefined();
    expect(parentRecord.detail).toBe('[REDACTED] client-secret');
  });

  it('bridges SDK diagnostics via toSdkLogger() with level filtering and redaction', () => {
    const formats: LogFormat[] = ['text', 'json'];
    for (const format of formats) {
      const { lines, stream } = createMemoryStream();
      const logger = createConsoleLogger({
        level: 'warn',
        format,
        stream,
        secrets: ['sdk-secret'],
      });
      const sdkLogger = logger.toSdkLogger();

      sdkLogger.debug?.('ignored debug message');
      sdkLogger.warn?.('sdk warning:', new Error('token sdk-secret failed'), { code: 42 });

      expect(lines).toHaveLength(1);
      expect(lines[0]).not.toContain('sdk-secret');
      expect(lines[0]).toContain('[REDACTED]');
      expect(lines[0]).toContain('mcp.sdk');
    }

    const { lines, stream } = createMemoryStream();
    const debugLogger = createConsoleLogger({ level: 'debug', format: 'json', stream });
    debugLogger.toSdkLogger().debug?.('transport detail', { ok: true });
    expect(lines).toHaveLength(1);
    const record = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(record.level).toBe('debug');
    expect(record.event).toBe('mcp.sdk');
    expect(record.message).toContain('transport detail');
  });

  it('creates a silent noop logger and swallows stream write errors', () => {
    const noop = createNoopLogger();
    expect(noop).toBeInstanceOf(ConsoleLogger);
    expect(noop.isLevelEnabled('error')).toBe(false);
    expect(() => noop.error('ignored')).not.toThrow();

    const throwingLogger = createConsoleLogger({
      level: 'info',
      stream: {
        write() {
          throw new Error('broken pipe');
        },
      },
    });
    expect(() => throwingLogger.info('test.event')).not.toThrow();
  });
});

describe('normalizeUpstreamPath', () => {
  it('strips query strings, normalizes dynamic file IDs, and preserves fixed paths', () => {
    expect(normalizeUpstreamPath('/models')).toBe('/models');
    expect(normalizeUpstreamPath('models')).toBe('/models');
    expect(normalizeUpstreamPath('/user/balance')).toBe('/user/balance');
    expect(normalizeUpstreamPath('/files?limit=10&order=desc')).toBe('/files');
    expect(normalizeUpstreamPath('/files/')).toBe('/files');
    expect(normalizeUpstreamPath('/files/file-api-abc123')).toBe('/files/:file_id');
    expect(normalizeUpstreamPath('/files/file-api-abc123?foo=bar')).toBe('/files/:file_id');
    expect(normalizeUpstreamPath('/files/file-api-abc123/content')).toBe('/files/:file_id/content');
    expect(normalizeUpstreamPath('/v1/tools/search')).toBe('/v1/tools/search');
    expect(normalizeUpstreamPath('/beta/chat/completions')).toBe('/beta/chat/completions');
    expect(normalizeUpstreamPath('/anthropic/v1/messages')).toBe('/anthropic/v1/messages');
    expect(normalizeUpstreamPath('/')).toBe('/');
    expect(normalizeUpstreamPath('')).toBe('/');
  });
});

describe('DeepSeekClient onApiCall telemetry hook', () => {
  it('emits events for ok, http_error, timeout, network_error, invalid_json, ocr_error, missing_api_key, and stream', async () => {
    const events: UpstreamApiCallEvent[] = [];
    const onApiCall = (event: UpstreamApiCallEvent): void => {
      events.push(event);
    };

    // 1. JSON ok
    const okFetch = vi.fn<typeof fetch>().mockImplementation(
      async () => new Response(JSON.stringify({ id: 'file-api-1' }), { status: 200 }),
    );
    const okClient = new DeepSeekClient(makeConfig(), okFetch, { onApiCall });
    await okClient.requestJson('/files/file-api-1?extra=1', { method: 'GET' });
    expect(events.at(-1)).toMatchObject({
      method: 'GET',
      pathname: '/files/file-api-1?extra=1',
      normalizedPath: '/files/:file_id',
      status: 200,
      outcome: 'ok',
    });

    // 2. Multipart ok
    const formData = new FormData();
    formData.append('purpose', 'user_data');
    await okClient.requestMultipartJson('/files', formData, 5_000);
    expect(events.at(-1)).toMatchObject({
      method: 'POST',
      normalizedPath: '/files',
      status: 200,
      outcome: 'ok',
    });

    // 3. Stream ok
    const streamClient = new DeepSeekClient(
      makeConfig(),
      vi.fn<typeof fetch>().mockResolvedValue(new Response('audio-bytes', { status: 200 })),
      { onApiCall },
    );
    await streamClient.requestStream('/v1/tools/tts', { text: 'hi' }, 5_000);
    expect(events.at(-1)).toMatchObject({
      method: 'POST',
      normalizedPath: '/v1/tools/tts',
      status: 200,
      outcome: 'ok',
    });

    // 4. HTTP error
    const errClient = new DeepSeekClient(
      makeConfig(),
      vi.fn<typeof fetch>().mockResolvedValue(
        new Response(JSON.stringify({ error: { message: 'rate limited', code: 'rate_limit' } }), {
          status: 429,
        }),
      ),
      { onApiCall },
    );
    await expect(errClient.requestJson('/models')).rejects.toThrow(/HTTP 429/);
    expect(events.at(-1)).toMatchObject({
      method: 'GET',
      normalizedPath: '/models',
      status: 429,
      outcome: 'http_error',
      retryable: true,
      errorCode: 'rate_limit',
    });

    // 5. Timeout
    const timeoutErr = new Error('timed out');
    timeoutErr.name = 'TimeoutError';
    const timeoutClient = new DeepSeekClient(
      makeConfig(),
      vi.fn<typeof fetch>().mockRejectedValue(timeoutErr),
      { onApiCall },
    );
    await expect(timeoutClient.requestJson('/models')).rejects.toThrow(/timed out/);
    expect(events.at(-1)).toMatchObject({
      outcome: 'timeout',
      retryable: true,
    });

    // 6. Network error
    const netClient = new DeepSeekClient(
      makeConfig(),
      vi.fn<typeof fetch>().mockRejectedValue(new Error('ECONNRESET')),
      { onApiCall },
    );
    await expect(netClient.requestJson('/models')).rejects.toThrow(/network error/);
    expect(events.at(-1)).toMatchObject({
      outcome: 'network_error',
      retryable: true,
    });

    // 7. Invalid JSON
    const badJsonClient = new DeepSeekClient(
      makeConfig(),
      vi.fn<typeof fetch>().mockResolvedValue(new Response('not-json', { status: 200 })),
      { onApiCall },
    );
    await expect(badJsonClient.requestJson('/models')).rejects.toThrow(/invalid JSON/);
    expect(events.at(-1)).toMatchObject({
      status: 200,
      outcome: 'invalid_json',
      retryable: false,
    });

    // 8. Embedded OCR error
    const ocrErrClient = new DeepSeekClient(
      makeConfig(),
      vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          `\n\n${JSON.stringify({ error: { message: 'service is busy', code: 'service_unavailable' } })}`,
          { status: 200 },
        ),
      ),
      { onApiCall },
    );
    await expect(
      ocrErrClient.requestMultipartJson('/v1/tools/ocr', new FormData(), 5_000, {
        checkEmbeddedError: 'ocr',
      }),
    ).rejects.toThrow(/DeepSeek OCR error/);
    expect(events.at(-1)).toMatchObject({
      status: 200,
      outcome: 'ocr_error',
      retryable: true,
      errorCode: 'service_unavailable',
    });

    // 9. Missing API key
    const noKeyClient = new DeepSeekClient(makeConfig({ apiKey: undefined }), okFetch, { onApiCall });
    await expect(noKeyClient.requestJson('/models')).rejects.toThrow(/DEEPSEEK_API_KEY/);
    expect(events.at(-1)).toMatchObject({
      outcome: 'missing_api_key',
      retryable: false,
    });

    // 10. Observer exception is swallowed cleanly
    const throwingObserverClient = new DeepSeekClient(makeConfig(), okFetch, {
      onApiCall: () => {
        throw new Error('observer boom');
      },
    });
    await expect(throwingObserverClient.requestJson('/models')).resolves.toEqual({ id: 'file-api-1' });
  });
});

describe('createServer onToolCall telemetry hook', () => {
  it('captures ok and error tool calls and swallows observer errors', async () => {
    const toolEvents: ToolCallEvent[] = [];
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ object: 'list', data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const server = createServer({
      config: makeConfig(),
      client: new DeepSeekClient(makeConfig(), fetchMock),
      onToolCall: (event) => {
        toolEvents.push(event);
        if (toolEvents.length === 2) {
          throw new Error('observer error should be swallowed');
        }
      },
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'tool-hook-test', version: '1.0.0' });

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const okRes = await client.callTool({ name: 'deepseek_list_models', arguments: {} });
      expect(okRes.isError).toBeUndefined();
      expect(toolEvents).toHaveLength(1);
      expect(toolEvents[0]).toMatchObject({
        toolName: 'deepseek_list_models',
        outcome: 'ok',
      });
      expect(toolEvents[0]!.durationMs).toBeGreaterThanOrEqual(0);

      // Tool-level validation error (isError: true)
      const errRes = await client.callTool({
        name: 'deepseek_retrieve_file',
        arguments: { file_id: '../escape' },
      });
      expect(errRes.isError).toBe(true);
      expect(toolEvents).toHaveLength(2);
      expect(toolEvents[1]).toMatchObject({
        toolName: 'deepseek_retrieve_file',
        outcome: 'error',
      });
      expect(toolEvents[1]!.errorMessage).toBeTruthy();
    } finally {
      await client.close();
      await server.close();
    }
  });
});
