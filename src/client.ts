// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import type { DeepSeekConfig } from './config.js';
import type { DeepSeekErrorEnvelope } from './types.js';

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type UpstreamApiCallOutcome =
  | 'ok'
  | 'http_error'
  | 'timeout'
  | 'aborted'
  | 'network_error'
  | 'invalid_json'
  | 'ocr_error'
  | 'missing_api_key';

export interface UpstreamApiCallEvent {
  method: string;
  pathname: string;
  normalizedPath: string;
  durationMs: number;
  status?: number;
  outcome: UpstreamApiCallOutcome;
  retryable?: boolean;
  errorCode?: string | null;
}

export interface DeepSeekClientOptions {
  missingApiKeyMessage?: string;
  invalidApiKeyHint?: string;
  onApiCall?: (event: UpstreamApiCallEvent) => void;
}

/**
 * Normalize an upstream DeepSeek API pathname for structured logging and metrics:
 * strips query strings and fragments, collapses trailing slashes, and replaces
 * dynamic resource IDs (such as `/files/<id>`) with bounded placeholders.
 */
export function normalizeUpstreamPath(pathname: string): string {
  const withoutQuery = pathname.split(/[?#]/, 1)[0]?.trim() ?? '';
  if (withoutQuery.length === 0 || withoutQuery === '/') {
    return '/';
  }
  const withLeadingSlash = withoutQuery.startsWith('/') ? withoutQuery : `/${withoutQuery}`;
  const trimmed = withLeadingSlash.replace(/\/+$/, '') || '/';
  const fileMatch = /^\/files\/[^/]+(\/.*)?$/.exec(trimmed);
  if (fileMatch) {
    return `/files/:file_id${fileMatch[1] ?? ''}`;
  }
  return trimmed;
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

export function redactSecret(text: string, secret: string | undefined): string {
  if (!secret || secret.length === 0) {
    return text;
  }
  return text.replaceAll(secret, '[REDACTED]');
}

type UndiciTimeoutCode = 'UND_ERR_HEADERS_TIMEOUT' | 'UND_ERR_BODY_TIMEOUT';

function getUndiciTimeoutCode(error: unknown): UndiciTimeoutCode | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && typeof current === 'object' && current !== null; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT') {
      return code;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

function isTimeoutOrAbortName(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

function createUndiciTimeoutError(code: UndiciTimeoutCode, status?: number): DeepSeekApiError {
  if (code === 'UND_ERR_HEADERS_TIMEOUT') {
    return new DeepSeekApiError({
      message:
        'DeepSeek API request timed out waiting for response headers (Node.js fetch headersTimeout limit exceeded, code: UND_ERR_HEADERS_TIMEOUT). Long-running requests exceeding 300s may hit the built-in Node.js fetch headers timeout.',
      status,
      code,
      retryable: true,
    });
  }
  return new DeepSeekApiError({
    message:
      'DeepSeek API request timed out while reading the response body (code: UND_ERR_BODY_TIMEOUT). You may wait and retry.',
    status,
    code,
    retryable: true,
  });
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
  private readonly onApiCall?: (event: UpstreamApiCallEvent) => void;

  constructor(
    config: DeepSeekConfig,
    fetchImpl: FetchLike = globalThis.fetch,
    options: DeepSeekClientOptions = {},
  ) {
    this.config = config;
    this.fetchImpl = fetchImpl;
    this.missingApiKeyMessage = options.missingApiKeyMessage ?? DEFAULT_MISSING_API_KEY_MESSAGE;
    this.invalidApiKeyHint = options.invalidApiKeyHint ?? DEFAULT_INVALID_API_KEY_HINT;
    this.onApiCall = options.onApiCall;
  }

  private emitApiCall(event: UpstreamApiCallEvent): void {
    if (!this.onApiCall) {
      return;
    }
    try {
      this.onApiCall(event);
    } catch {
      // Never allow observability observers to disrupt upstream API calls.
    }
  }

  getConfig(): DeepSeekConfig {
    return this.config;
  }

  public hasApiKey(): boolean {
    return Boolean(this.config.apiKey && this.config.apiKey.length > 0);
  }

  public requireApiKey(): string {
    if (!this.config.apiKey) {
      throw new DeepSeekApiError({
        message: this.missingApiKeyMessage,
        retryable: false,
      });
    }
    return this.config.apiKey;
  }

  public redactErrorText(text: string): string {
    return redactSecret(text, this.config.apiKey);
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
      rawBody?: string;
      headers?: Record<string, string>;
      timeoutMs?: number;
      checkEmbeddedError?: 'ocr';
      signal?: AbortSignal;
    } = {},
  ): Promise<T> {
    const method = options.method ?? 'GET';
    const startedAt = performance.now();
    const normalizedPath = normalizeUpstreamPath(pathname);

    const apiKey = this.requireApiKeyOrEmit(method, pathname, normalizedPath, startedAt);
    const timeoutMs = options.timeoutMs ?? this.config.timeoutMs;
    const headers: Record<string, string> = {
      ...options.headers,
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json',
    };

    let body: string | undefined;
    if (options.rawBody !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = options.rawBody;
    } else if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }

    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const response = await this.performFetch(
      method,
      pathname,
      normalizedPath,
      startedAt,
      this.buildUrl(pathname),
      { method, headers, body },
      timeoutMs,
      apiKey,
      timeoutSignal,
      options.signal,
    );

    if (!response.ok) {
      const apiError = await this.toHttpError(response, apiKey);
      this.emitApiCall({
        method,
        pathname,
        normalizedPath,
        durationMs: performance.now() - startedAt,
        status: apiError.status,
        outcome: 'http_error',
        retryable: apiError.retryable,
        errorCode: apiError.code,
      });
      throw apiError;
    }

    return this.parseJsonResponse<T>(
      method,
      pathname,
      normalizedPath,
      startedAt,
      response,
      apiKey,
      timeoutMs,
      timeoutSignal,
      options.signal,
      options.checkEmbeddedError,
    );
  }

  /**
   * Perform a multipart/form-data POST request without manually setting Content-Type
   * so fetch generates the proper multipart boundary header.
   */
  async requestMultipartJson<T>(
    pathname: string,
    formData: FormData,
    timeoutMs: number,
    options: { checkEmbeddedError?: 'ocr'; signal?: AbortSignal } = {},
  ): Promise<T> {
    const method = 'POST';
    const startedAt = performance.now();
    const normalizedPath = normalizeUpstreamPath(pathname);

    const apiKey = this.requireApiKeyOrEmit(method, pathname, normalizedPath, startedAt);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json',
    };

    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const response = await this.performFetch(
      method,
      pathname,
      normalizedPath,
      startedAt,
      this.buildUrl(pathname),
      { method, headers, body: formData },
      timeoutMs,
      apiKey,
      timeoutSignal,
      options.signal,
    );

    if (!response.ok) {
      const apiError = await this.toHttpError(response, apiKey);
      this.emitApiCall({
        method,
        pathname,
        normalizedPath,
        durationMs: performance.now() - startedAt,
        status: apiError.status,
        outcome: 'http_error',
        retryable: apiError.retryable,
        errorCode: apiError.code,
      });
      throw apiError;
    }

    return this.parseJsonResponse<T>(
      method,
      pathname,
      normalizedPath,
      startedAt,
      response,
      apiKey,
      timeoutMs,
      timeoutSignal,
      options.signal,
      options.checkEmbeddedError,
    );
  }

  /**
   * Perform a JSON POST request and return the raw OK Response for streaming reads.
   */
  async requestStream(
    pathname: string,
    body: unknown,
    timeoutMs: number,
    options: { signal?: AbortSignal } = {},
  ): Promise<Response> {
    const method = 'POST';
    const startedAt = performance.now();
    const normalizedPath = normalizeUpstreamPath(pathname);

    const apiKey = this.requireApiKeyOrEmit(method, pathname, normalizedPath, startedAt);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    };

    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const response = await this.performFetch(
      method,
      pathname,
      normalizedPath,
      startedAt,
      this.buildUrl(pathname),
      { method, headers, body: JSON.stringify(body) },
      timeoutMs,
      apiKey,
      timeoutSignal,
      options.signal,
    );

    if (!response.ok) {
      const apiError = await this.toHttpError(response, apiKey);
      this.emitApiCall({
        method,
        pathname,
        normalizedPath,
        durationMs: performance.now() - startedAt,
        status: apiError.status,
        outcome: 'http_error',
        retryable: apiError.retryable,
        errorCode: apiError.code,
      });
      throw apiError;
    }

    this.emitApiCall({
      method,
      pathname,
      normalizedPath,
      durationMs: performance.now() - startedAt,
      status: response.status,
      outcome: 'ok',
    });

    return response;
  }

  /**
   * Perform a JSON POST request, consume the streaming OK Response inside `consumer`,
   * and emit `onApiCall` only after `consumer` settles so metrics capture full stream
   * duration and mid-stream failures accurately.
   */
  async requestStreamWithConsumer<T>(
    pathname: string,
    body: unknown,
    timeoutMs: number,
    consumer: (response: Response) => Promise<T>,
    options: { signal?: AbortSignal } = {},
  ): Promise<T> {
    const method = 'POST';
    const startedAt = performance.now();
    const normalizedPath = normalizeUpstreamPath(pathname);

    const apiKey = this.requireApiKeyOrEmit(method, pathname, normalizedPath, startedAt);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    };

    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const response = await this.performFetch(
      method,
      pathname,
      normalizedPath,
      startedAt,
      this.buildUrl(pathname),
      { method, headers, body: JSON.stringify(body) },
      timeoutMs,
      apiKey,
      timeoutSignal,
      options.signal,
    );

    if (!response.ok) {
      const apiError = await this.toHttpError(response, apiKey);
      this.emitApiCall({
        method,
        pathname,
        normalizedPath,
        durationMs: performance.now() - startedAt,
        status: apiError.status,
        outcome: 'http_error',
        retryable: apiError.retryable,
        errorCode: apiError.code,
      });
      throw apiError;
    }

    try {
      const result = await consumer(response);
      this.emitApiCall({
        method,
        pathname,
        normalizedPath,
        durationMs: performance.now() - startedAt,
        status: response.status,
        outcome: 'ok',
      });
      return result;
    } catch (error) {
      if (response.body && !response.body.locked) {
        await response.body.cancel().catch(() => {});
      }

      const durationMs = performance.now() - startedAt;

      if (error instanceof DeepSeekApiError) {
        const redactedMessage = redactSecret(error.message, apiKey);
        const finalError =
          redactedMessage !== error.message
            ? new DeepSeekApiError({
                message: redactedMessage,
                status: error.status,
                code: error.code,
                type: error.type,
                retryable: error.retryable,
              })
            : error;
        this.emitApiCall({
          method,
          pathname,
          normalizedPath,
          durationMs,
          status: finalError.status ?? response.status,
          outcome: 'http_error',
          retryable: finalError.retryable,
          errorCode: finalError.code,
        });
        throw finalError;
      }

      const undiciCode = getUndiciTimeoutCode(error);
      if (undiciCode) {
        this.emitApiCall({
          method,
          pathname,
          normalizedPath,
          durationMs,
          status: response.status,
          outcome: 'timeout',
          retryable: true,
          errorCode: undiciCode,
        });
        throw createUndiciTimeoutError(undiciCode, response.status);
      }

      const isCallerAbort = Boolean(options.signal?.aborted) && !timeoutSignal.aborted;
      const isTimeout = timeoutSignal.aborted || (!isCallerAbort && isTimeoutOrAbortName(error));

      if (isCallerAbort) {
        this.emitApiCall({
          method,
          pathname,
          normalizedPath,
          durationMs,
          status: response.status,
          outcome: 'aborted',
          retryable: false,
        });
        throw new DeepSeekApiError({
          message: 'DeepSeek API request was aborted.',
          status: response.status,
          retryable: false,
        });
      }

      if (isTimeout) {
        this.emitApiCall({
          method,
          pathname,
          normalizedPath,
          durationMs,
          status: response.status,
          outcome: 'timeout',
          retryable: true,
        });
        throw new DeepSeekApiError({
          message: `DeepSeek API request timed out after ${timeoutMs}ms while reading stream.`,
          status: response.status,
          retryable: true,
        });
      }

      if (error instanceof Error && error.name === 'ValidationError') {
        this.emitApiCall({
          method,
          pathname,
          normalizedPath,
          durationMs,
          status: response.status,
          outcome: 'ok',
          retryable: false,
        });
        const redactedMessage = redactSecret(error.message, apiKey);
        if (redactedMessage !== error.message) {
          error.message = redactedMessage;
        }
        throw error;
      }

      const rawMessage = error instanceof Error ? error.message : String(error);
      const sanitizedMessage = redactSecret(rawMessage, apiKey);
      this.emitApiCall({
        method,
        pathname,
        normalizedPath,
        durationMs,
        status: response.status,
        outcome: 'network_error',
        retryable: true,
      });
      throw new DeepSeekApiError({
        message: `DeepSeek API stream error: ${sanitizedMessage}`,
        status: response.status,
        retryable: true,
      });
    }
  }

  private requireApiKeyOrEmit(
    method: string,
    pathname: string,
    normalizedPath: string,
    startedAt: number,
  ): string {
    try {
      return this.requireApiKey();
    } catch (error) {
      this.emitApiCall({
        method,
        pathname,
        normalizedPath,
        durationMs: performance.now() - startedAt,
        outcome: 'missing_api_key',
        retryable: false,
      });
      throw error;
    }
  }

  private async performFetch(
    method: string,
    pathname: string,
    normalizedPath: string,
    startedAt: number,
    url: string,
    init: RequestInit,
    timeoutMs: number,
    apiKey: string,
    timeoutSignal: AbortSignal,
    callerSignal?: AbortSignal,
  ): Promise<Response> {
    if (callerSignal?.aborted) {
      this.emitApiCall({
        method,
        pathname,
        normalizedPath,
        durationMs: performance.now() - startedAt,
        outcome: 'aborted',
        retryable: false,
      });
      throw new DeepSeekApiError({
        message: 'DeepSeek API request was aborted.',
        retryable: false,
      });
    }

    const combinedSignal = callerSignal
      ? AbortSignal.any([timeoutSignal, callerSignal])
      : timeoutSignal;

    try {
      return await this.fetchImpl(url, {
        ...init,
        signal: combinedSignal,
      });
    } catch (error) {
      const undiciCode = getUndiciTimeoutCode(error);
      if (undiciCode) {
        this.emitApiCall({
          method,
          pathname,
          normalizedPath,
          durationMs: performance.now() - startedAt,
          outcome: 'timeout',
          retryable: true,
          errorCode: undiciCode,
        });
        throw createUndiciTimeoutError(undiciCode);
      }

      const isCallerAbort = Boolean(callerSignal?.aborted) && !timeoutSignal.aborted;
      if (isCallerAbort) {
        this.emitApiCall({
          method,
          pathname,
          normalizedPath,
          durationMs: performance.now() - startedAt,
          outcome: 'aborted',
          retryable: false,
        });
        throw new DeepSeekApiError({
          message: 'DeepSeek API request was aborted.',
          retryable: false,
        });
      }

      if (timeoutSignal.aborted || isTimeoutOrAbortName(error)) {
        this.emitApiCall({
          method,
          pathname,
          normalizedPath,
          durationMs: performance.now() - startedAt,
          outcome: 'timeout',
          retryable: true,
        });
        throw new DeepSeekApiError({
          message: `DeepSeek API request timed out after ${timeoutMs}ms.`,
          retryable: true,
        });
      }

      this.emitApiCall({
        method,
        pathname,
        normalizedPath,
        durationMs: performance.now() - startedAt,
        outcome: 'network_error',
        retryable: true,
      });
      const message = error instanceof Error ? redactSecret(error.message, apiKey) : redactSecret(String(error), apiKey);
      throw new DeepSeekApiError({
        message: `DeepSeek API network error: ${message}`,
        retryable: true,
      });
    }
  }

  private async parseJsonResponse<T>(
    method: string,
    pathname: string,
    normalizedPath: string,
    startedAt: number,
    response: Response,
    apiKey: string,
    timeoutMs: number,
    timeoutSignal: AbortSignal,
    callerSignal?: AbortSignal,
    checkEmbeddedError?: 'ocr',
  ): Promise<T> {
    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      const durationMs = performance.now() - startedAt;
      const undiciCode = getUndiciTimeoutCode(error);
      if (undiciCode) {
        this.emitApiCall({
          method,
          pathname,
          normalizedPath,
          durationMs,
          status: response.status,
          outcome: 'timeout',
          retryable: true,
          errorCode: undiciCode,
        });
        throw createUndiciTimeoutError(undiciCode, response.status);
      }

      const isCallerAbort = Boolean(callerSignal?.aborted) && !timeoutSignal.aborted;
      if (isCallerAbort) {
        this.emitApiCall({
          method,
          pathname,
          normalizedPath,
          durationMs,
          status: response.status,
          outcome: 'aborted',
          retryable: false,
        });
        throw new DeepSeekApiError({
          message: 'DeepSeek API request was aborted while reading response body.',
          status: response.status,
          retryable: false,
        });
      }

      const isTimeout = timeoutSignal.aborted || isTimeoutOrAbortName(error);
      this.emitApiCall({
        method,
        pathname,
        normalizedPath,
        durationMs,
        status: response.status,
        outcome: isTimeout ? 'timeout' : 'network_error',
        retryable: true,
      });
      if (isTimeout) {
        throw new DeepSeekApiError({
          message: `DeepSeek API request timed out after ${timeoutMs}ms while reading response body.`,
          status: response.status,
          retryable: true,
        });
      }
      const rawMessage = error instanceof Error ? error.message : String(error);
      throw new DeepSeekApiError({
        message: `DeepSeek API failed to read response body: ${redactSecret(rawMessage, apiKey)}`,
        status: response.status,
        retryable: true,
      });
    }

    let parsed: unknown;
    try {
      // JSON.parse naturally ignores leading keep-alive newlines sent by the OCR API.
      parsed = JSON.parse(text);
    } catch {
      this.emitApiCall({
        method,
        pathname,
        normalizedPath,
        durationMs: performance.now() - startedAt,
        status: response.status,
        outcome: 'invalid_json',
        retryable: false,
      });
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
        this.emitApiCall({
          method,
          pathname,
          normalizedPath,
          durationMs: performance.now() - startedAt,
          status: response.status,
          outcome: 'ocr_error',
          retryable,
          errorCode: envelope.code ?? null,
        });
        throw new DeepSeekApiError({
          message: `DeepSeek OCR error: ${message} ${hint}`,
          status: response.status,
          code: envelope.code ?? null,
          type: envelope.type,
          retryable,
        });
      }
    }

    this.emitApiCall({
      method,
      pathname,
      normalizedPath,
      durationMs: performance.now() - startedAt,
      status: response.status,
      outcome: 'ok',
    });

    return parsed as T;
  }
}
