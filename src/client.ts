// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import type { DeepSeekConfig } from './config.js';
import type { DeepSeekErrorEnvelope } from './types.js';

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface DeepSeekClientOptions {
  missingApiKeyMessage?: string;
  invalidApiKeyHint?: string;
}

const DEFAULT_MISSING_API_KEY_MESSAGE =
  'DEEPSEEK_API_KEY is not configured. Set the DEEPSEEK_API_KEY environment variable and retry.';
const DEFAULT_INVALID_API_KEY_HINT = 'Verify that DEEPSEEK_API_KEY is valid.';

const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 503, 504]);

const NON_RETRYABLE_OCR_MESSAGES = [
  'password-protected',
  'open password',
  'could not be parsed',
  'not supported',
  'could not be decoded',
  'more than 1000 pages',
  'more than 1,000 pages',
  'file is too large',
  'did not finish in time',
  'did not finish within',
];

export interface DeepSeekApiErrorOptions {
  message: string;
  status?: number;
  code?: string | null;
  type?: string;
  retryable: boolean;
}

export class DeepSeekApiError extends Error {
  readonly status?: number;
  readonly code?: string | null;
  readonly type?: string;
  readonly retryable: boolean;

  constructor(options: DeepSeekApiErrorOptions) {
    super(options.message);
    this.name = 'DeepSeekApiError';
    this.status = options.status;
    this.code = options.code;
    this.type = options.type;
    this.retryable = options.retryable;
  }
}

export function isRetryableHttpStatus(status: number): boolean {
  return RETRYABLE_HTTP_STATUSES.has(status);
}

function isRetryableOcrError(message: string, type?: string, code?: string | null): boolean {
  const lower = message.toLowerCase();
  if (NON_RETRYABLE_OCR_MESSAGES.some((pattern) => lower.includes(pattern))) {
    return false;
  }
  const normalizedCode = (code ?? type ?? '').toLowerCase();
  if (
    normalizedCode.includes('service_unavailable') ||
    normalizedCode.includes('rate_limit') ||
    normalizedCode.includes('internal_error')
  ) {
    return true;
  }
  return lower.includes('temporarily unavailable') || lower.includes('service is busy') || lower.includes('internal server error');
}

function getStatusHint(status: number, rawMessage: string, invalidApiKeyHint: string): string {
  switch (status) {
    case 400:
      if (rawMessage.includes('Content Exists Risk')) {
        return 'Input was blocked by content review.';
      }
      return 'Check the request parameters and payload format before retrying.';
    case 401:
      return invalidApiKeyHint;
    case 402:
      return 'Insufficient account balance. Top up your DeepSeek account before retrying.';
    case 403:
      return 'Request was rejected by the security policy.';
    case 404:
      return 'The requested resource could not be retrieved or has no extractable content.';
    case 408:
      return 'Request timed out. You may wait and retry.';
    case 413:
      return 'Payload exceeds the maximum allowed size.';
    case 429:
      return 'Rate or concurrency limit exceeded. Wait briefly before retrying.';
    case 500:
    case 503:
    case 504:
      return 'Transient server or downstream error. Wait briefly before retrying.';
    default:
      return '';
  }
}

function redactSecret(text: string, secret: string | undefined): string {
  if (!secret || secret.length === 0) {
    return text;
  }
  return text.replaceAll(secret, '[REDACTED]');
}

function extractErrorEnvelope(payload: unknown): DeepSeekErrorEnvelope['error'] | undefined {
  if (typeof payload !== 'object' || payload === null || !('error' in payload)) {
    return undefined;
  }
  const errorValue = (payload as { error?: unknown }).error;
  if (typeof errorValue !== 'object' || errorValue === null) {
    return undefined;
  }
  return errorValue as DeepSeekErrorEnvelope['error'];
}

export class DeepSeekClient {
  private readonly config: DeepSeekConfig;
  private readonly fetchImpl: FetchLike;
  private readonly missingApiKeyMessage: string;
  private readonly invalidApiKeyHint: string;

  constructor(
    config: DeepSeekConfig,
    fetchImpl: FetchLike = globalThis.fetch,
    options: DeepSeekClientOptions = {},
  ) {
    this.config = config;
    this.fetchImpl = fetchImpl;
    this.missingApiKeyMessage = options.missingApiKeyMessage ?? DEFAULT_MISSING_API_KEY_MESSAGE;
    this.invalidApiKeyHint = options.invalidApiKeyHint ?? DEFAULT_INVALID_API_KEY_HINT;
  }

  getConfig(): DeepSeekConfig {
    return this.config;
  }

  private requireApiKey(): string {
    if (!this.config.apiKey) {
      throw new DeepSeekApiError({
        message: this.missingApiKeyMessage,
        retryable: false,
      });
    }
    return this.config.apiKey;
  }

  private buildUrl(pathname: string): string {
    const normalizedPath = pathname.startsWith('/') ? pathname : `/${pathname}`;
    return `${this.config.baseUrl}${normalizedPath}`;
  }

  private async toHttpError(response: Response, apiKey: string): Promise<DeepSeekApiError> {
    const rawText = await response.text().catch(() => '');
    let parsed: unknown;
    try {
      parsed = rawText ? JSON.parse(rawText) : undefined;
    } catch {
      parsed = undefined;
    }

    const envelope = extractErrorEnvelope(parsed);
    const baseMessage =
      envelope?.message?.trim() ||
      rawText.trim() ||
      response.statusText ||
      'Unknown API error';
    const sanitizedMessage = redactSecret(baseMessage, apiKey);
    const hint = getStatusHint(response.status, sanitizedMessage, this.invalidApiKeyHint);
    const retryable = isRetryableHttpStatus(response.status);
    const parts = [`DeepSeek API error (HTTP ${response.status}): ${sanitizedMessage}`];
    if (hint) {
      parts.push(hint);
    }

    return new DeepSeekApiError({
      message: parts.join(' '),
      status: response.status,
      code: envelope?.code ?? null,
      type: envelope?.type,
      retryable,
    });
  }

  /**
   * Perform a JSON HTTP request and parse the JSON response.
   */
  async requestJson<T>(
    pathname: string,
    options: {
      method?: 'GET' | 'POST' | 'DELETE';
      body?: unknown;
      headers?: Record<string, string>;
      timeoutMs?: number;
      checkEmbeddedError?: 'ocr';
    } = {},
  ): Promise<T> {
    const apiKey = this.requireApiKey();
    const method = options.method ?? 'GET';
    const timeoutMs = options.timeoutMs ?? this.config.timeoutMs;
    const headers: Record<string, string> = {
      ...options.headers,
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json',
    };

    let body: string | undefined;
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }

    const response = await this.performFetch(
      this.buildUrl(pathname),
      { method, headers, body },
      timeoutMs,
      apiKey,
    );

    if (!response.ok) {
      throw await this.toHttpError(response, apiKey);
    }

    return this.parseJsonResponse<T>(response, apiKey, options.checkEmbeddedError);
  }

  /**
   * Perform a multipart/form-data POST request without manually setting Content-Type
   * so fetch generates the proper multipart boundary header.
   */
  async requestMultipartJson<T>(
    pathname: string,
    formData: FormData,
    timeoutMs: number,
    options: { checkEmbeddedError?: 'ocr' } = {},
  ): Promise<T> {
    const apiKey = this.requireApiKey();
    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json',
    };

    const response = await this.performFetch(
      this.buildUrl(pathname),
      { method: 'POST', headers, body: formData },
      timeoutMs,
      apiKey,
    );

    if (!response.ok) {
      throw await this.toHttpError(response, apiKey);
    }

    return this.parseJsonResponse<T>(response, apiKey, options.checkEmbeddedError);
  }

  /**
   * Perform a JSON POST request and return the raw OK Response for streaming reads.
   */
  async requestStream(pathname: string, body: unknown, timeoutMs: number): Promise<Response> {
    const apiKey = this.requireApiKey();
    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    };

    const response = await this.performFetch(
      this.buildUrl(pathname),
      { method: 'POST', headers, body: JSON.stringify(body) },
      timeoutMs,
      apiKey,
    );

    if (!response.ok) {
      throw await this.toHttpError(response, apiKey);
    }

    return response;
  }

  private async performFetch(
    url: string,
    init: RequestInit,
    timeoutMs: number,
    apiKey: string,
  ): Promise<Response> {
    try {
      return await this.fetchImpl(url, {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        throw new DeepSeekApiError({
          message: `DeepSeek API request timed out after ${timeoutMs}ms.`,
          retryable: true,
        });
      }
      const message = error instanceof Error ? redactSecret(error.message, apiKey) : String(error);
      throw new DeepSeekApiError({
        message: `DeepSeek API network error: ${message}`,
        retryable: true,
      });
    }
  }

  private async parseJsonResponse<T>(
    response: Response,
    apiKey: string,
    checkEmbeddedError?: 'ocr',
  ): Promise<T> {
    const text = await response.text();
    let parsed: unknown;
    try {
      // JSON.parse naturally ignores leading keep-alive newlines sent by the OCR API.
      parsed = JSON.parse(text);
    } catch {
      throw new DeepSeekApiError({
        message: `DeepSeek API returned invalid JSON: ${redactSecret(text.slice(0, 300), apiKey)}`,
        status: response.status,
        retryable: false,
      });
    }

    if (checkEmbeddedError === 'ocr') {
      const envelope = extractErrorEnvelope(parsed);
      if (envelope) {
        const message = redactSecret(envelope.message?.trim() || 'OCR recognition failed.', apiKey);
        const retryable = isRetryableOcrError(message, envelope.type, envelope.code);
        const hint = retryable
          ? 'Transient error. You may retry later.'
          : 'Fix the input file or request before retrying.';
        throw new DeepSeekApiError({
          message: `DeepSeek OCR error: ${message} ${hint}`,
          status: response.status,
          code: envelope.code ?? null,
          type: envelope.type,
          retryable,
        });
      }
    }

    return parsed as T;
  }
}
