import { describe, expect, it, vi } from 'vitest';
import {
  DeepSeekApiError,
  DeepSeekClient,
  isRetryableHttpStatus,
  redactSecret,
  type UpstreamApiCallEvent,
} from '../src/client.js';
import {
  DEFAULT_TTS_MAX_BYTES,
  MAX_TIMEOUT_MS,
  loadConfig,
  type DeepSeekConfig,
} from '../src/config.js';
import { formatErrorResult } from '../src/utils/results.js';
import { ValidationError } from '../src/utils/validation.js';
import path from 'node:path';

function makeConfig(overrides: Partial<DeepSeekConfig> = {}): DeepSeekConfig {
  return {
    apiKey: 'sk-test-secret-value',
    baseUrl: 'https://api.deepseek.com',
    timeoutMs: 5_000,
    ocrTimeoutMs: 5_000,
    ttsTimeoutMs: 5_000,
    asrTimeoutMs: 5_000,
    filesTimeoutMs: 5_000,
    inferenceTimeoutMs: 5_000,
    ttsOutputDir: '/tmp/deepseek-tts-test',
    ttsMaxBytes: DEFAULT_TTS_MAX_BYTES,
    ttsMaxInlineBytes: 1_024,
    ...overrides,
  };
}

describe('loadConfig', () => {
  it('applies defaults and strips trailing slashes from baseUrl', () => {
    const cfg = loadConfig({
      DEEPSEEK_API_KEY: '  sk-abc  ',
      DEEPSEEK_BASE_URL: 'https://example.com/deepseek///',
    });
    expect(cfg.apiKey).toBe('sk-abc');
    expect(cfg.baseUrl).toBe('https://example.com/deepseek');
    expect(cfg.timeoutMs).toBe(60_000);
    expect(cfg.ocrTimeoutMs).toBe(210_000);
    expect(cfg.filesTimeoutMs).toBe(210_000);
    expect(cfg.inferenceTimeoutMs).toBe(300_000);
    expect(cfg.ttsMaxInlineBytes).toBe(1_048_576);
  });

  it('rejects invalid numeric or URL environment variables', () => {
    expect(() => loadConfig({ DEEPSEEK_TIMEOUT_MS: '0' })).toThrow(/DEEPSEEK_TIMEOUT_MS/);
    expect(() => loadConfig({ DEEPSEEK_TIMEOUT_MS: String(MAX_TIMEOUT_MS + 1) })).toThrow(/DEEPSEEK_TIMEOUT_MS/);
    expect(() => loadConfig({ DEEPSEEK_INFERENCE_TIMEOUT_MS: '0' })).toThrow(/DEEPSEEK_INFERENCE_TIMEOUT_MS/);
    expect(() => loadConfig({ DEEPSEEK_INFERENCE_TIMEOUT_MS: String(MAX_TIMEOUT_MS + 1) })).toThrow(
      /DEEPSEEK_INFERENCE_TIMEOUT_MS/,
    );
    expect(() => loadConfig({ DEEPSEEK_TTS_MAX_BYTES: '0' })).toThrow(/DEEPSEEK_TTS_MAX_BYTES/);
    expect(() => loadConfig({ DEEPSEEK_TTS_MAX_INLINE_BYTES: '-1' })).toThrow(/DEEPSEEK_TTS_MAX_INLINE_BYTES/);
    expect(() => loadConfig({ DEEPSEEK_BASE_URL: 'ftp://example.com' })).toThrow(/DEEPSEEK_BASE_URL/);
    expect(() => loadConfig({ DEEPSEEK_BASE_URL: 'https://user:pass@api.deepseek.com' })).toThrow(
      /credentials/i,
    );
    expect(() => loadConfig({ DEEPSEEK_BASE_URL: 'https://api.deepseek.com?foo=bar' })).toThrow(
      /query string or fragment/i,
    );
    expect(() => loadConfig({ DEEPSEEK_BASE_URL: 'https://api.deepseek.com#section' })).toThrow(
      /query string or fragment/i,
    );
  });

  it('parses DEEPSEEK_ALLOWED_LOCAL_DIRS and DEEPSEEK_TTS_MAX_BYTES', () => {
    const defaults = loadConfig({});
    expect(defaults.allowedLocalDirs).toBeUndefined();
    expect(defaults.ttsMaxBytes).toBe(DEFAULT_TTS_MAX_BYTES);

    const emptyDirs = loadConfig({ DEEPSEEK_ALLOWED_LOCAL_DIRS: `  ${path.delimiter}  ` });
    expect(emptyDirs.allowedLocalDirs).toBeUndefined();

    const custom = loadConfig({
      DEEPSEEK_ALLOWED_LOCAL_DIRS: ` /tmp/a ${path.delimiter}${path.delimiter} /tmp/b `,
      DEEPSEEK_TTS_MAX_BYTES: '1048576',
    });
    expect(custom.allowedLocalDirs).toEqual(['/tmp/a', '/tmp/b']);
    expect(custom.ttsMaxBytes).toBe(1_048_576);
  });
});

describe('DeepSeekClient', () => {
  it('sends bearer authorization header and parses JSON responses', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ object: 'list', data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const client = new DeepSeekClient(makeConfig(), fetchMock);
    const result = await client.requestJson<{ object: string; data: unknown[] }>('/models');

    expect(result).toEqual({ object: 'list', data: [] });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://api.deepseek.com/models');
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer sk-test-secret-value');
  });

  it('fails lazily with actionable error when DEEPSEEK_API_KEY is missing', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const client = new DeepSeekClient(makeConfig({ apiKey: undefined }), fetchMock);

    await expect(client.requestJson('/models')).rejects.toThrow(/DEEPSEEK_API_KEY is not configured/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('parses OpenAI-compatible error payloads and classifies retryability', async () => {
    expect(isRetryableHttpStatus(408)).toBe(true);
    expect(isRetryableHttpStatus(429)).toBe(true);
    expect(isRetryableHttpStatus(503)).toBe(true);
    expect(isRetryableHttpStatus(400)).toBe(false);
    expect(isRetryableHttpStatus(401)).toBe(false);
    expect(isRetryableHttpStatus(402)).toBe(false);
    expect(isRetryableHttpStatus(403)).toBe(false);
    expect(isRetryableHttpStatus(404)).toBe(false);
    expect(isRetryableHttpStatus(413)).toBe(false);

    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: {
            message: 'Content Exists Risk',
            type: 'invalid_request_error',
            param: null,
            code: 'invalid_request_error',
          },
        }),
        { status: 400 },
      ),
    );

    const client = new DeepSeekClient(makeConfig(), fetchMock);
    let caught: unknown;
    try {
      await client.requestJson('/v1/tools/search', { method: 'POST', body: { query: 'test' } });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(DeepSeekApiError);
    const err = caught as DeepSeekApiError;
    expect(err.status).toBe(400);
    expect(err.retryable).toBe(false);
    expect(err.message).toContain('Content Exists Risk');
    expect(err.message).toContain('content review');
  });

  it('redacts API keys echoed in error bodies', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({ error: { message: 'Invalid key sk-test-secret-value provided' } }),
        { status: 401 },
      ),
    );

    const client = new DeepSeekClient(makeConfig(), fetchMock);
    await expect(client.requestJson('/models')).rejects.toThrow(/\[REDACTED\]/);
    try {
      await client.requestJson('/models');
    } catch (error) {
      expect((error as Error).message).not.toContain('sk-test-secret-value');
    }
  });

  it('parses leading keep-alive newlines and detects embedded HTTP 200 OCR errors', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response('\n\n\n' + JSON.stringify({ id: 'ocr-1', object: 'ocr.result' }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(
          '\n\n' +
            JSON.stringify({
              error: {
                message: 'The OCR service is temporarily unavailable. Please try again later.',
                type: 'service_unavailable_error',
                param: null,
                code: 'service_unavailable_error',
              },
            }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: {
              message: 'The file is password-protected and cannot be processed. Remove the password and upload it again.',
              type: 'invalid_request_error',
              param: null,
              code: 'invalid_request_error',
            },
          }),
          { status: 200 },
        ),
      );

    const client = new DeepSeekClient(makeConfig(), fetchMock);
    const ok = await client.requestMultipartJson('/v1/tools/ocr', new FormData(), 5_000, {
      checkEmbeddedError: 'ocr',
    });
    expect(ok).toEqual({ id: 'ocr-1', object: 'ocr.result' });

    await expect(
      client.requestMultipartJson('/v1/tools/ocr', new FormData(), 5_000, {
        checkEmbeddedError: 'ocr',
      }),
    ).rejects.toMatchObject({ retryable: true });

    await expect(
      client.requestMultipartJson('/v1/tools/ocr', new FormData(), 5_000, {
        checkEmbeddedError: 'ocr',
      }),
    ).rejects.toMatchObject({ retryable: false });
  });

  it('converts TimeoutError into retryable DeepSeekApiError', async () => {
    const timeoutErr = new DOMException('The operation timed out.', 'TimeoutError');
    const fetchMock = vi.fn<typeof fetch>().mockRejectedValue(timeoutErr);

    const client = new DeepSeekClient(makeConfig({ timeoutMs: 25 }), fetchMock);
    await expect(client.requestJson('/models')).rejects.toMatchObject({
      retryable: true,
      message: expect.stringContaining('timed out after 25ms'),
    });
  });

  it('forwards custom headers in requestJson without allowing Authorization override', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    const client = new DeepSeekClient(makeConfig(), fetchMock);
    await client.requestJson('/anthropic/v1/messages', {
      method: 'POST',
      body: { model: 'deepseek-flash', messages: [] },
      headers: {
        'anthropic-beta': 'files-api-2025-04-14',
        Authorization: 'Bearer attacker-key',
      },
    });
    const headers = fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>;
    expect(headers['anthropic-beta']).toBe('files-api-2025-04-14');
    expect(headers.Authorization).toBe('Bearer sk-test-secret-value');
  });

  it('exposes hasApiKey, requireApiKey, redactErrorText, redactSecret, and rawBody support', async () => {
    expect(redactSecret('leak sk-abc and sk-abc', 'sk-abc')).toBe('leak [REDACTED] and [REDACTED]');
    expect(redactSecret('unchanged', undefined)).toBe('unchanged');

    const noKeyClient = new DeepSeekClient(makeConfig({ apiKey: undefined }));
    expect(noKeyClient.hasApiKey()).toBe(false);
    expect(() => noKeyClient.requireApiKey()).toThrow(/DEEPSEEK_API_KEY/);

    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    const client = new DeepSeekClient(makeConfig(), fetchMock);
    expect(client.hasApiKey()).toBe(true);
    expect(client.requireApiKey()).toBe('sk-test-secret-value');
    expect(client.redactErrorText('oops sk-test-secret-value')).toBe('oops [REDACTED]');

    const rawBody = '{"preSerialized":true}';
    await client.requestJson('/v1/tools/search', { method: 'POST', rawBody });
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBe(rawBody);
    expect((fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>)['Content-Type']).toBe(
      'application/json',
    );
  });

  it('distinguishes caller AbortSignal cancellation from upstream timeout', async () => {
    const events: UpstreamApiCallEvent[] = [];
    const controller = new AbortController();
    const fetchMock = vi.fn<typeof fetch>().mockImplementation((_url, init) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        });
      });
    });

    const client = new DeepSeekClient(makeConfig({ timeoutMs: 5_000 }), fetchMock, {
      onApiCall: (event) => events.push(event),
    });

    const pending = client.requestJson('/models', { signal: controller.signal });
    controller.abort();

    await expect(pending).rejects.toMatchObject({
      retryable: false,
      message: expect.stringContaining('aborted'),
    });
    expect(events[0]?.outcome).toBe('aborted');
    expect(events[0]?.retryable).toBe(false);

    // Pre-aborted signal never invokes fetch
    const fetchMock2 = vi.fn<typeof fetch>();
    const client2 = new DeepSeekClient(makeConfig(), fetchMock2);
    await expect(client2.requestJson('/models', { signal: controller.signal })).rejects.toMatchObject({
      retryable: false,
    });
    expect(fetchMock2).not.toHaveBeenCalled();
  });

  it('classifies undici UND_ERR_HEADERS_TIMEOUT and UND_ERR_BODY_TIMEOUT as retryable timeouts', async () => {
    const events: UpstreamApiCallEvent[] = [];
    const headersTimeoutErr = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('Headers Timeout Error'), { code: 'UND_ERR_HEADERS_TIMEOUT' }),
    });
    const fetchMock = vi.fn<typeof fetch>().mockRejectedValue(headersTimeoutErr);

    const client = new DeepSeekClient(makeConfig(), fetchMock, {
      onApiCall: (event) => events.push(event),
    });

    await expect(client.requestJson('/chat/completions', { method: 'POST', body: {} })).rejects.toMatchObject({
      retryable: true,
      code: 'UND_ERR_HEADERS_TIMEOUT',
      message: expect.stringContaining('UND_ERR_HEADERS_TIMEOUT'),
    });
    expect(events[0]).toMatchObject({
      outcome: 'timeout',
      retryable: true,
      errorCode: 'UND_ERR_HEADERS_TIMEOUT',
    });
  });

  it('catches response.text() read failures and throws redacted DeepSeekApiError', async () => {
    const badResponse = {
      ok: true,
      status: 200,
      text: () => Promise.reject(new Error('socket dropped with sk-test-secret-value')),
    } as unknown as Response;
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(badResponse);
    const events: UpstreamApiCallEvent[] = [];
    const client = new DeepSeekClient(makeConfig(), fetchMock, {
      onApiCall: (event) => events.push(event),
    });

    let caught: unknown;
    try {
      await client.requestJson('/models');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DeepSeekApiError);
    expect((caught as DeepSeekApiError).retryable).toBe(true);
    expect((caught as DeepSeekApiError).status).toBe(200);
    expect((caught as DeepSeekApiError).message).toContain('[REDACTED]');
    expect((caught as DeepSeekApiError).message).not.toContain('sk-test-secret-value');
    expect(events[0]?.outcome).toBe('network_error');
  });

  it('emits onApiCall only after requestStreamWithConsumer settles and redacts mid-stream errors', async () => {
    const events: UpstreamApiCallEvent[] = [];
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('audio-bytes', { status: 200 }))
      .mockResolvedValueOnce(new Response('partial', { status: 200 }))
      .mockResolvedValueOnce(new Response('oversized', { status: 200 }));

    const client = new DeepSeekClient(makeConfig(), fetchMock, {
      onApiCall: (event) => events.push(event),
    });

    let observedEventsDuringConsumer = -1;
    const consumed = await client.requestStreamWithConsumer('/v1/tools/tts', { text: 'hi' }, 5_000, async (res) => {
      observedEventsDuringConsumer = events.length;
      return res.text();
    });
    expect(consumed).toBe('audio-bytes');
    expect(observedEventsDuringConsumer).toBe(0);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ outcome: 'ok', status: 200, normalizedPath: '/v1/tools/tts' });

    // Mid-stream network error is redacted and recorded as network_error
    await expect(
      client.requestStreamWithConsumer('/v1/tools/tts', { text: 'hi' }, 5_000, async () => {
        throw new Error('stream failed echoing sk-test-secret-value');
      }),
    ).rejects.toMatchObject({
      retryable: true,
      message: expect.stringContaining('[REDACTED]'),
    });
    expect(events[1]?.outcome).toBe('network_error');

    // ValidationError inside consumer preserves ValidationError and records upstream ok (HTTP 200)
    await expect(
      client.requestStreamWithConsumer('/v1/tools/tts', { text: 'hi' }, 5_000, async () => {
        throw new ValidationError('TTS audio exceeds maximum allowed (64 bytes).');
      }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(events[2]).toMatchObject({ outcome: 'ok', status: 200, retryable: false });
  });
});

describe('formatErrorResult', () => {
  it('formats TimeoutError, AbortError, and non-Error throws without leaking secrets', () => {
    const secret = 'sk-super-secret-for-format-test';

    const timeoutRes = formatErrorResult(
      new DOMException(`timed out calling ${secret}`, 'TimeoutError'),
      [secret],
    );
    expect(timeoutRes.isError).toBe(true);
    expect(timeoutRes.content[0]?.text).toContain('Request timed out');
    expect(timeoutRes.content[0]?.text).toContain('[REDACTED]');
    expect(timeoutRes.content[0]?.text).not.toContain(secret);

    const abortRes = formatErrorResult(
      new DOMException(`aborted ${secret}`, 'AbortError'),
      [secret],
    );
    expect(abortRes.content[0]?.text).toContain('Request was aborted');
    expect(abortRes.content[0]?.text).not.toContain(secret);

    const stringRes = formatErrorResult(`raw failure ${secret}`, [secret]);
    expect(stringRes.content[0]?.text).toBe('raw failure [REDACTED]');

    const objRes = formatErrorResult({ message: `obj error ${secret}` }, [secret]);
    expect(objRes.content[0]?.text).toBe('obj error [REDACTED]');

    const emptyObjRes = formatErrorResult({});
    expect(emptyObjRes.content[0]?.text).toBe('Unexpected error.');
  });
});
