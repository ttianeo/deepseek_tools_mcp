import { describe, expect, it, vi } from 'vitest';
import { DeepSeekApiError, DeepSeekClient, isRetryableHttpStatus } from '../src/client.js';
import { loadConfig, type DeepSeekConfig } from '../src/config.js';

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
    expect(() => loadConfig({ DEEPSEEK_INFERENCE_TIMEOUT_MS: '0' })).toThrow(/DEEPSEEK_INFERENCE_TIMEOUT_MS/);
    expect(() => loadConfig({ DEEPSEEK_TTS_MAX_INLINE_BYTES: '-1' })).toThrow(/DEEPSEEK_TTS_MAX_INLINE_BYTES/);
    expect(() => loadConfig({ DEEPSEEK_BASE_URL: 'ftp://example.com' })).toThrow(/DEEPSEEK_BASE_URL/);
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
});
