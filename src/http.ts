// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import {
  createMcpHandler,
  hostHeaderValidationResponse,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  originValidationResponse,
  type McpHttpHandler,
  type SdkLogger,
} from '@modelcontextprotocol/server';
import type { SkillsExtension } from '@modelcontextprotocol/server/ext/skills';
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import {
  createOwnerHasher,
  isArtifactBackendError,
  isValidArtifactId,
  type ArtifactBackend,
  type ArtifactOwnerHasher,
} from './artifacts.js';
import { createArtifactBackend } from './artifact-backends/index.js';
import { DeepSeekClient, type DeepSeekClientOptions, type FetchLike } from './client.js';
import {
  isLoopbackHost,
  loadConfig,
  loadHttpConfig,
  MAX_TIMEOUT_MS,
  type DeepSeekConfig,
  type HttpServerConfig,
} from './config.js';
import {
  createConsoleLogger,
  redactSecrets,
  type ConsoleLogger,
  type LogFields,
} from './logger.js';
import {
  createMetricsRegistry,
  normalizeHttpRoute,
  PROMETHEUS_CONTENT_TYPE,
  type HttpRejectionReason,
  type MetricsRegistry,
} from './metrics.js';
import { createServer, SERVER_NAME, SERVER_VERSION } from './server.js';
import { loadBuiltinSkills } from './skills.js';
import type { RemoteFileFetcher } from './utils/remote-fetch.js';
import { ValidationError, sanitizeFilename } from './utils/validation.js';

type NodeRequestInit = RequestInit & { duplex?: 'half' };

interface RequestContext {
  requestId: string;
  logger: ConsoleLogger;
  apiKey?: string;
}

class BadRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BadRequestError';
  }
}

class BodyTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Request body read timed out after ${timeoutMs}ms.`);
    this.name = 'BodyTimeoutError';
  }
}

class UploadConcurrencyLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UploadConcurrencyLimitError';
  }
}

const CORS_ALLOW_METHODS = 'GET, POST, DELETE, HEAD, OPTIONS';
const CORS_ALLOW_HEADERS =
  'Content-Type, Authorization, X-DeepSeek-API-Key, MCP-Protocol-Version, MCP-Method, MCP-Name, Mcp-Session-Id, Last-Event-ID, X-Filename, X-Request-Id';
const CORS_EXPOSE_HEADERS = 'Mcp-Session-Id, Content-Disposition';
const CORS_MAX_AGE_SECONDS = '600';
const DEFAULT_SHUTDOWN_GRACE_MS = 15_000;
const MAX_AGGREGATE_IN_FLIGHT_UPLOAD_BYTES = 256 * 1024 * 1024; // 256 MiB ceiling

const timedOutRequests = new WeakSet<Request>();

function appendVaryHeader(headers: Headers, value: string): void {
  const existing = headers.get('vary');
  if (!existing) {
    headers.set('vary', value);
    return;
  }
  const tokens = existing.split(',').map((token) => token.trim().toLowerCase());
  if (!tokens.includes(value.toLowerCase())) {
    headers.set('vary', `${existing}, ${value}`);
  }
}

function withSecurityAndCorsHeaders(response: Response, allowedCorsOrigin?: string): Response {
  const needsNoSniff = !response.headers.has('x-content-type-options');
  const needsNoStore = !response.headers.has('cache-control');
  const needsCors = allowedCorsOrigin !== undefined;
  if (!needsNoSniff && !needsNoStore && !needsCors) {
    return response;
  }
  const headers = new Headers(response.headers);
  if (needsNoSniff) {
    headers.set('x-content-type-options', 'nosniff');
  }
  if (needsNoStore) {
    headers.set('cache-control', 'no-store');
  }
  if (allowedCorsOrigin !== undefined) {
    if (!headers.has('access-control-allow-origin')) {
      headers.set('access-control-allow-origin', allowedCorsOrigin);
    }
    appendVaryHeader(headers, 'Origin');
    if (!headers.has('access-control-expose-headers')) {
      headers.set('access-control-expose-headers', CORS_EXPOSE_HEADERS);
    }
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function extractValidatedCorsOrigin(request: Request): string | undefined {
  const rawOrigin = request.headers.get('origin')?.trim();
  if (!rawOrigin || rawOrigin.toLowerCase() === 'null') {
    return undefined;
  }
  try {
    const parsed = new URL(rawOrigin);
    if (!parsed.hostname) {
      return undefined;
    }
    return rawOrigin;
  } catch {
    return undefined;
  }
}

export interface CreateHttpFetchHandlerOptions {
  config?: DeepSeekConfig;
  fetchImpl?: FetchLike;
  remoteFileFetcher?: RemoteFileFetcher;
  httpConfig?: HttpServerConfig;
  logger?: ConsoleLogger;
  metrics?: MetricsRegistry;
  artifactStore?: ArtifactBackend;
  ownerHasher?: ArtifactOwnerHasher;
  skills?: SkillsExtension | null;
  onerror?: (error: Error) => void;
  /** Optional supplier returning the bound authority (e.g. "127.0.0.1:12345") for safe loopback download_url fallback. */
  getBoundAuthority?: () => string | undefined;
}

export interface HttpFetchHandler {
  fetch: (request: Request) => Promise<Response>;
  close: () => Promise<void>;
  mcpHandler: McpHttpHandler;
  metrics?: MetricsRegistry;
  artifactStore?: ArtifactBackend;
  effectiveAllowedHosts?: string[];
  effectiveAllowedOrigins?: string[];
}

export interface StartHttpServerOptions extends CreateHttpFetchHandlerOptions {
  /** Maximum milliseconds to wait for active requests to drain during close() before forcing connections closed. Defaults to 15000. */
  shutdownGraceMs?: number;
}

export interface RunningHttpServer {
  server: http.Server;
  url: string;
  artifactsUrl?: string;
  metricsUrl?: string;
  host: string;
  port: number;
  path: string;
  metrics?: MetricsRegistry;
  artifactStore?: ArtifactBackend;
  skills?: SkillsExtension;
  effectiveAllowedHosts?: string[];
  effectiveAllowedOrigins?: string[];
  close: () => Promise<void>;
}

function stripIpv6Brackets(host: string): string {
  return host.trim().replace(/^\[|\]$/g, '');
}

function formatHostForAuthority(host: string): string {
  const trimmed = host.trim();
  if (trimmed.includes(':') && !trimmed.startsWith('[')) {
    return `[${trimmed}]`;
  }
  return trimmed;
}

function dedupeHostnames(hostnames: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of hostnames) {
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(trimmed);
    }
  }
  return result;
}

function expandBoundLoopbackHostnames(host: string): string[] {
  const authority = formatHostForAuthority(host);
  const candidates: string[] = [authority];
  try {
    const normalized = new URL(`http://${authority}`).hostname;
    if (normalized) {
      candidates.push(normalized);
    }
  } catch {
    // Ignore unparseable custom host string
  }
  return candidates;
}

function deriveNonLoopbackAllowedOrigins(httpConfig: HttpServerConfig): string[] {
  const candidates: string[] = [];
  if (httpConfig.publicUrl) {
    try {
      const parsed = new URL(httpConfig.publicUrl);
      if (parsed.hostname) {
        candidates.push(parsed.hostname);
      }
    } catch {
      // publicUrl is already validated in loadHttpConfig
    }
  }
  if (httpConfig.allowedHosts) {
    for (const host of httpConfig.allowedHosts) {
      candidates.push(host);
    }
  }
  return dedupeHostnames(candidates);
}

export function formatHttpUrl(host: string, port: number, pathname: string): string {
  return `http://${formatHostForAuthority(host)}:${port}${pathname}`;
}

function constantTimeEquals(a: string, b: string): boolean {
  const digestA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const digestB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

function extractBearerToken(authHeader: string | null): string | undefined {
  if (!authHeader) {
    return undefined;
  }
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  const token = match?.[1]?.trim();
  if (!token || /[\s\r\n]/.test(token)) {
    return undefined;
  }
  return token;
}

function verifyStaticBearerToken(authHeader: string | null, expectedToken: string): boolean {
  const token = extractBearerToken(authHeader);
  if (!token) {
    return false;
  }
  return constantTimeEquals(token, expectedToken);
}

/**
 * Extract the client-supplied DeepSeek API key from inbound HTTP headers.
 * Checks `X-DeepSeek-API-Key` first, then falls back to `Authorization: Bearer <key>`
 * when `allowAuthorizationBearer` is enabled (disabled if `MCP_HTTP_AUTH_TOKEN` owns
 * the `Authorization` header). Never falls back to any server-side preset key.
 */
export function extractClientApiKey(
  headers: Headers,
  options: { allowAuthorizationBearer?: boolean } = {},
): string | undefined {
  const explicitKey = headers.get('x-deepseek-api-key')?.trim();
  if (explicitKey && !/[\s\r\n]/.test(explicitKey)) {
    return explicitKey;
  }
  if (options.allowAuthorizationBearer !== false) {
    return extractBearerToken(headers.get('authorization'));
  }
  return undefined;
}

function jsonResponse(body: unknown, status: number, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...extraHeaders,
    },
  });
}

function parseRequestPathname(requestUrl: string): string {
  try {
    return new URL(requestUrl, 'http://localhost').pathname;
  } catch {
    return '/';
  }
}

const VALID_REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

function resolveRequestId(headers: Headers): string {
  const inbound = headers.get('x-request-id')?.trim();
  if (inbound && VALID_REQUEST_ID_PATTERN.test(inbound)) {
    return inbound;
  }
  return crypto.randomBytes(4).toString('hex');
}

function roundDurationMs(durationMs: number): number {
  return Math.round(durationMs * 10) / 10;
}

const MULTIPART_OVERHEAD_BYTES = 64 * 1024; // 64 KiB envelope allowance for multipart headers/boundaries

const ARTIFACT_MIME_EXTENSIONS: Record<string, string> = {
  'application/pdf': '.pdf',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/pcm': '.pcm',
  'audio/ogg': '.ogg',
  'audio/opus': '.opus',
  'text/plain': '.txt',
};

function formatContentDisposition(filename: string): string {
  const asciiSafe = filename
    .replace(/["\\\r\n]/g, '_')
    .replace(/[^\x20-\x7e]/g, '_');
  // RFC 5987 / 8187 attr-char excludes ' ( ) * in addition to encodeURIComponent's set.
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${asciiSafe || 'download.bin'}"; filename*=UTF-8''${encoded}`;
}

function getArtifactsBasePath(mcpPath: string): string {
  return mcpPath === '/' ? '/artifacts' : `${mcpPath}/artifacts`;
}

function parseValidatedHostAuthority(hostHeader: string | null): string | undefined {
  const trimmed = hostHeader?.trim();
  if (!trimmed || /[\s/\\?#@]/.test(trimmed)) {
    return undefined;
  }
  try {
    const parsed = new URL(`http://${trimmed}`);
    if (!parsed.host || parsed.username !== '' || parsed.password !== '') {
      return undefined;
    }
    return parsed.host;
  } catch {
    return undefined;
  }
}

function resolveArtifactPublicBaseUrl(
  httpConfig: HttpServerConfig,
  loopback: boolean,
  request: Request | undefined,
  boundAuthority: string | undefined,
  artifactsBasePath: string,
): string | undefined {
  if (httpConfig.publicUrl) {
    return `${httpConfig.publicUrl}/artifacts`;
  }
  if (loopback) {
    const validatedHost = request ? parseValidatedHostAuthority(request.headers.get('host')) : undefined;
    if (validatedHost) {
      return `http://${validatedHost}${artifactsBasePath}`;
    }
    if (boundAuthority) {
      return `http://${boundAuthority}${artifactsBasePath}`;
    }
    if (httpConfig.port > 0) {
      return formatHttpUrl(httpConfig.host, httpConfig.port, artifactsBasePath);
    }
  }
  return undefined;
}

function parseContentLengthHeader(headers: Headers): number | undefined {
  const raw = headers.get('content-length')?.trim();
  if (!raw || !/^\d+$/.test(raw)) {
    return undefined;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

interface UploadByteReservation {
  reserve(bytes: number): void;
  reserveMultipartExtra(bytes: number): void;
  releaseAll(): void;
}

async function readStreamToBufferWithTimeoutAndBudget(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  label: string,
  idleTimeoutMs: number,
  maxDeadlineMs: number,
  reservation?: UploadByteReservation,
): Promise<Buffer> {
  if (!body) {
    throw new Error(`${label} returned an empty response body.`);
  }

  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let timeoutError: BodyTimeoutError | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  const triggerTimeout = (ms: number): void => {
    if (timeoutError) {
      return;
    }
    timeoutError = new BodyTimeoutError(ms);
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
    void reader.cancel(timeoutError).catch(() => {});
  };

  const resetIdleTimer = (): void => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
    }
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      triggerTimeout(idleTimeoutMs);
    }, idleTimeoutMs);
    idleTimer.unref?.();
  };

  const deadlineTimer = setTimeout(() => {
    triggerTimeout(maxDeadlineMs);
  }, maxDeadlineMs);
  deadlineTimer.unref?.();
  resetIdleTimer();

  try {
    while (true) {
      let readResult: ReadableStreamReadResult<Uint8Array>;
      try {
        readResult = await reader.read();
      } catch (error) {
        if (timeoutError) {
          throw timeoutError;
        }
        if (error instanceof BodyTimeoutError) {
          throw error;
        }
        throw error;
      }
      if (timeoutError) {
        throw timeoutError;
      }
      const { done, value } = readResult;
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      resetIdleTimer();
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new ValidationError(
          `${label} size exceeds maximum allowed (${maxBytes} bytes).`,
        );
      }
      try {
        reservation?.reserve(value.byteLength);
      } catch (error) {
        await reader.cancel().catch(() => {});
        throw error;
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
    }
    clearTimeout(deadlineTimer);
    reader.releaseLock();
  }

  if (totalBytes === 0) {
    throw new ValidationError(`${label} stream ended with 0 bytes.`);
  }

  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalBytes);
}

const MULTIPART_BOUNDARY_REGEX = /;\s*boundary\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^\s;,]+))/i;

function extractMultipartBoundary(contentType: string): {
  boundary: string;
  normalizedContentType: string;
} | null {
  const match = MULTIPART_BOUNDARY_REGEX.exec(contentType);
  if (!match) {
    return null;
  }
  const rawQuoted = match[1];
  const rawUnquoted = match[2];
  const boundary =
    rawQuoted !== undefined ? rawQuoted.replace(/\\(.)/g, '$1') : (rawUnquoted ?? '');
  if (boundary.length === 0) {
    return null;
  }
  // Unquote token-safe boundaries so strict multipart parsers accept them consistently.
  const canBeUnquoted = /^[A-Za-z0-9'()+_,\-./:=?]+$/.test(boundary);
  const normalizedContentType =
    rawQuoted !== undefined && canBeUnquoted
      ? contentType.replace(MULTIPART_BOUNDARY_REGEX, `; boundary=${boundary}`)
      : contentType;
  return { boundary, normalizedContentType };
}

function decodeRfc5987Value(rawExtValue: string): string | undefined {
  const match = /^([^']*)'([^']*)'(.*)$/.exec(rawExtValue.trim());
  if (!match) {
    return undefined;
  }
  const charset = (match[1] ?? '').toLowerCase();
  if (charset !== 'utf-8' && charset !== 'utf8') {
    return undefined;
  }
  try {
    return decodeURIComponent(match[3] ?? '');
  } catch {
    return undefined;
  }
}

function escapeQuotedHeaderValue(value: string): string {
  return value.replace(/[\r\n]/g, '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function normalizeContentDispositionHeaderLine(line: string): string {
  const colonIdx = line.indexOf(':');
  if (colonIdx < 0) {
    return line;
  }
  const headerName = line.slice(0, colonIdx);
  if (headerName.trim().toLowerCase() !== 'content-disposition') {
    return line;
  }
  const valuePart = line.slice(colonIdx + 1);
  // Split parameters on `;` while respecting quoted strings.
  const segments: string[] = [];
  let start = 0;
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i < valuePart.length; i += 1) {
    const ch = valuePart[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && inQuotes) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (ch === ';' && !inQuotes) {
      segments.push(valuePart.slice(start, i));
      start = i + 1;
    }
  }
  segments.push(valuePart.slice(start));

  let changed = false;
  let filenameExtDecoded: string | undefined;
  let hasFilenameParam = false;
  const outputSegments: string[] = [segments[0] ?? ''];

  for (let i = 1; i < segments.length; i += 1) {
    const segment = segments[i]!;
    const eqIdx = segment.indexOf('=');
    if (eqIdx < 0) {
      outputSegments.push(segment);
      continue;
    }
    const rawKey = segment.slice(0, eqIdx);
    const paramKey = rawKey.trim().toLowerCase();
    const rawVal = segment.slice(eqIdx + 1);
    const trimmedVal = rawVal.trim();

    if (paramKey === 'filename*') {
      // Node 22 (undici v6) rejects RFC 5987 `filename*` in multipart FormData headers;
      // decode UTF-8 value and fold it into a quoted `filename="..."` parameter.
      filenameExtDecoded = decodeRfc5987Value(trimmedVal);
      changed = true;
      continue;
    }

    if (paramKey !== 'name' && paramKey !== 'filename') {
      outputSegments.push(segment);
      continue;
    }

    if (paramKey === 'filename') {
      hasFilenameParam = true;
    }

    if (trimmedVal.length === 0 || (trimmedVal.startsWith('"') && trimmedVal.endsWith('"'))) {
      outputSegments.push(segment);
      continue;
    }
    const leadingWs = rawVal.slice(0, rawVal.indexOf(trimmedVal));
    const trailingWs = rawVal.slice(leadingWs.length + trimmedVal.length);
    changed = true;
    outputSegments.push(`${rawKey}=${leadingWs}"${escapeQuotedHeaderValue(trimmedVal)}"${trailingWs}`);
  }

  if (filenameExtDecoded !== undefined) {
    const encoded = `filename="${escapeQuotedHeaderValue(filenameExtDecoded)}"`;
    if (hasFilenameParam) {
      for (let i = 1; i < outputSegments.length; i += 1) {
        const seg = outputSegments[i]!;
        const eqIdx = seg.indexOf('=');
        if (eqIdx >= 0 && seg.slice(0, eqIdx).trim().toLowerCase() === 'filename') {
          const leadingWs = seg.slice(0, seg.length - seg.trimStart().length);
          outputSegments[i] = `${leadingWs}${encoded}`;
          break;
        }
      }
    } else {
      outputSegments.push(` ${encoded}`);
    }
  }

  return changed ? `${headerName}:${outputSegments.join(';')}` : line;
}

/**
 * Normalize RFC 2045/2183 unquoted Content-Disposition parameters and RFC 5987
 * `filename*` parameters (e.g. emitted by .NET Framework's `MultipartFormDataContent`,
 * which Node 22 / undici v6 rejects) in multipart part headers without touching binary
 * payload bytes. Returns null if no normalization applies.
 */
function normalizeMultipartForFormData(
  rawBody: Buffer,
  contentType: string,
): { body: Buffer; contentType: string } | null {
  const boundaryInfo = extractMultipartBoundary(contentType);
  if (!boundaryInfo) {
    return null;
  }
  const { boundary, normalizedContentType } = boundaryInfo;
  const delimiter = Buffer.from(`--${boundary}`, 'latin1');
  const outChunks: Buffer[] = [];
  let cursor = 0;
  let bodyChanged = false;

  while (cursor < rawBody.byteLength) {
    const boundaryIdx = rawBody.indexOf(delimiter, cursor);
    if (boundaryIdx < 0) {
      break;
    }
    const afterBoundary = boundaryIdx + delimiter.byteLength;
    // Check closing boundary (`--`).
    if (
      afterBoundary + 1 < rawBody.byteLength &&
      rawBody[afterBoundary] === 0x2d &&
      rawBody[afterBoundary + 1] === 0x2d
    ) {
      break;
    }
    // Determine line ending right after boundary (`\r\n` or `\n`).
    let headerStart: number;
    if (rawBody[afterBoundary] === 0x0d && rawBody[afterBoundary + 1] === 0x0a) {
      headerStart = afterBoundary + 2;
    } else if (rawBody[afterBoundary] === 0x0a) {
      headerStart = afterBoundary + 1;
    } else {
      cursor = afterBoundary;
      continue;
    }

    const crlfEnd = rawBody.indexOf('\r\n\r\n', headerStart);
    const lfEnd = rawBody.indexOf('\n\n', headerStart);
    let headerEnd = -1;
    let headerSepLen = 0;
    if (crlfEnd >= 0 && (lfEnd < 0 || crlfEnd <= lfEnd)) {
      headerEnd = crlfEnd;
      headerSepLen = 4;
    } else if (lfEnd >= 0) {
      headerEnd = lfEnd;
      headerSepLen = 2;
    }
    if (headerEnd < 0) {
      break;
    }

    // Ensure headers belong to this part (no boundary inside header block).
    const headerSlice = rawBody.subarray(headerStart, headerEnd);
    const headerText = headerSlice.toString('utf8');
    const eol = headerText.includes('\r\n') ? '\r\n' : '\n';
    const lines = headerText.split(/\r?\n/);
    let partChanged = false;
    const normalizedLines = lines.map((line) => {
      const updated = normalizeContentDispositionHeaderLine(line);
      if (updated !== line) {
        partChanged = true;
      }
      return updated;
    });

    const nextCursor = headerEnd + headerSepLen;
    if (partChanged) {
      bodyChanged = true;
      outChunks.push(rawBody.subarray(cursor, headerStart));
      outChunks.push(Buffer.from(normalizedLines.join(eol), 'utf8'));
      outChunks.push(rawBody.subarray(headerEnd, nextCursor));
      cursor = nextCursor;
    } else {
      // Advance past headers without scanning binary payload for Content-Disposition.
      outChunks.push(rawBody.subarray(cursor, nextCursor));
      cursor = nextCursor;
    }
  }

  const contentTypeChanged = normalizedContentType !== contentType;
  if (!bodyChanged && !contentTypeChanged) {
    return null;
  }
  if (!bodyChanged) {
    return { body: rawBody, contentType: normalizedContentType };
  }
  if (cursor < rawBody.byteLength) {
    outChunks.push(rawBody.subarray(cursor));
  }
  return {
    body: Buffer.concat(outChunks),
    contentType: normalizedContentType,
  };
}

async function parseArtifactUpload(
  request: Request,
  maxItemBytes: number,
  bodyTimeoutMs: number,
  maxBodyDeadlineMs: number,
  reservation: UploadByteReservation,
): Promise<{ data: Buffer; filename: string; mimeType: string }> {
  const contentType = request.headers.get('content-type')?.trim() ?? '';
  const lowerContentType = contentType.toLowerCase();
  const contentLength = parseContentLengthHeader(request.headers);

  if (lowerContentType.startsWith('multipart/form-data')) {
    const envelopeLimit = maxItemBytes + MULTIPART_OVERHEAD_BYTES;
    if (contentLength !== undefined && contentLength > envelopeLimit) {
      throw new ValidationError(
        `Artifact upload size (${contentLength} bytes) exceeds maximum allowed (${maxItemBytes} bytes).`,
      );
    }
    let rawBody: Buffer | undefined = await readStreamToBufferWithTimeoutAndBudget(
      request.body,
      envelopeLimit,
      'Artifact upload',
      bodyTimeoutMs,
      maxBodyDeadlineMs,
      reservation,
    );
    // Account for transient formData() + arrayBuffer() parsing copies (~2x extra beyond rawBody).
    // Checking against maxInFlightMultipartTransientBytes prevents OOM amplification from overlapping
    // large multipart uploads while allowing a single maxItemBytes upload or small+medium overlap.
    try {
      reservation.reserveMultipartExtra(rawBody.byteLength * 2);
    } catch (error) {
      rawBody = undefined;
      throw error;
    }
    let formData: FormData;
    try {
      const bodyView = new Uint8Array(
        rawBody.buffer as ArrayBuffer,
        rawBody.byteOffset,
        rawBody.byteLength,
      );
      const synthetic = new Response(bodyView, {
        headers: { 'content-type': contentType },
      });
      formData = await synthetic.formData();
    } catch (error) {
      const normalized = normalizeMultipartForFormData(rawBody, contentType);
      if (!normalized) {
        throw new ValidationError(
          `Invalid multipart/form-data artifact upload: ${(error as Error).message}`,
        );
      }
      // Drop reference to rawBody promptly before retrying FormData parsing.
      rawBody = undefined;
      try {
        const retryView = new Uint8Array(
          normalized.body.buffer as ArrayBuffer,
          normalized.body.byteOffset,
          normalized.body.byteLength,
        );
        const retrySynthetic = new Response(retryView, {
          headers: { 'content-type': normalized.contentType },
        });
        formData = await retrySynthetic.formData();
      } catch (retryError) {
        throw new ValidationError(
          `Invalid multipart/form-data artifact upload: ${(retryError as Error).message}`,
        );
      }
    } finally {
      // Drop reference to rawBody promptly so it can be garbage-collected before extracting file bytes.
      rawBody = undefined;
    }
    const fileEntry = formData.get('file');
    if (!fileEntry || typeof fileEntry === 'string') {
      throw new ValidationError('Invalid multipart artifact upload: missing "file" field.');
    }
    if (fileEntry.size === 0) {
      throw new ValidationError('Invalid artifact upload: file must not be empty.');
    }
    if (fileEntry.size > maxItemBytes) {
      throw new ValidationError(
        `Artifact upload size (${fileEntry.size} bytes) exceeds maximum allowed (${maxItemBytes} bytes).`,
      );
    }
    const explicitNameEntry = formData.get('filename');
    const explicitName =
      typeof explicitNameEntry === 'string' && explicitNameEntry.trim().length > 0
        ? explicitNameEntry.trim()
        : request.headers.get('x-filename')?.trim();
    const fallbackName =
      'name' in fileEntry && typeof fileEntry.name === 'string' && fileEntry.name.trim().length > 0
        ? fileEntry.name.trim()
        : 'upload.bin';
    const filename = sanitizeFilename(explicitName || fallbackName, 'filename');
    const mimeType = fileEntry.type?.trim() || 'application/octet-stream';
    const arrayBuf = await fileEntry.arrayBuffer();
    const data = Buffer.from(arrayBuf);
    return { data, filename, mimeType };
  }

  if (contentLength !== undefined && contentLength > maxItemBytes) {
    throw new ValidationError(
      `Artifact upload size (${contentLength} bytes) exceeds maximum allowed (${maxItemBytes} bytes).`,
    );
  }
  const data = await readStreamToBufferWithTimeoutAndBudget(
    request.body,
    maxItemBytes,
    'Artifact upload',
    bodyTimeoutMs,
    maxBodyDeadlineMs,
    reservation,
  );
  const parsedUrl = new URL(request.url, 'http://localhost');
  const rawFilename =
    request.headers.get('x-filename')?.trim() ||
    parsedUrl.searchParams.get('filename')?.trim();
  const baseMime = contentType.split(';', 1)[0]?.trim().toLowerCase() || 'application/octet-stream';
  const defaultExt = ARTIFACT_MIME_EXTENSIONS[baseMime] ?? '.bin';
  const filename = sanitizeFilename(rawFilename || `upload${defaultExt}`, 'filename');
  return { data, filename, mimeType: baseMime };
}

/**
 * Create a Web-Standard fetch handler wrapping the MCP Streamable HTTP handler
 * with Host/Origin DNS rebinding validation, optional Bearer token auth,
 * per-request client DeepSeek API key forwarding (never using preset keys),
 * structured console logging, Prometheus metrics, and a lightweight `/health` endpoint.
 */
export function createHttpFetchHandler(options: CreateHttpFetchHandlerOptions = {}): HttpFetchHandler {
  const baseConfig: DeepSeekConfig = {
    ...(options.config ?? loadConfig()),
    apiKey: undefined,
  };
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const httpConfig = options.httpConfig ?? loadHttpConfig();
  const loopback = isLoopbackHost(httpConfig.host);

  if (!loopback && !httpConfig.allowInsecureNonLoopback && !httpConfig.authToken) {
    throw new Error(
      `Refusing to start Streamable HTTP server on non-loopback host "${httpConfig.host}" without MCP_HTTP_AUTH_TOKEN. ` +
        'Configure MCP_HTTP_AUTH_TOKEN (note: MCP_HTTP_ALLOWED_HOSTS alone only mitigates browser DNS rebinding and does not authenticate callers) ' +
        'or set MCP_HTTP_ALLOW_INSECURE_NON_LOOPBACK=true to opt in explicitly.',
    );
  }

  const hasStaticAuthToken = httpConfig.authToken !== undefined;
  const configuredSecrets = [
    httpConfig.authToken,
    httpConfig.metricsAuthToken,
    httpConfig.artifactHmacSecret,
    httpConfig.artifactHmacSecretPrevious,
    httpConfig.redisUrl,
    httpConfig.pgUrl,
  ];
  const logger = (
    options.logger ??
    createConsoleLogger({
      level: httpConfig.logLevel,
      format: httpConfig.logFormat,
      secrets: configuredSecrets,
    })
  ).withExtraSecrets(configuredSecrets);
  const ownsMetrics = options.metrics === undefined && httpConfig.metricsEnabled;
  const metrics =
    options.metrics ?? (httpConfig.metricsEnabled ? createMetricsRegistry() : undefined);
  const ownerHasher =
    options.ownerHasher ??
    createOwnerHasher({
      secret: httpConfig.artifactHmacSecret,
      previousSecret: httpConfig.artifactHmacSecretPrevious,
    });
  const ownsArtifactStore = options.artifactStore === undefined && httpConfig.artifactsEnabled;
  const artifactStore =
    options.artifactStore ??
    (httpConfig.artifactsEnabled
      ? createArtifactBackend(httpConfig, {
          onError: (backend, err) => {
            logger.warn('artifact.backend.error', { backend, error: err.message });
          },
        })
      : undefined);
  const observeArtifactOp = <T>(
    op: 'put' | 'get' | 'delete' | 'ping',
    fn: () => Promise<T>,
    isMiss?: (result: T) => boolean,
  ): Promise<T> => {
    const backendKind = artifactStore?.kind ?? 'none';
    const started = performance.now();
    return fn().then(
      (result) => {
        metrics?.observeArtifactOp({
          backend: backendKind,
          op,
          outcome: isMiss?.(result) ? 'miss' : 'ok',
          durationSeconds: (performance.now() - started) / 1000,
        });
        return result;
      },
      (error) => {
        metrics?.observeArtifactOp({
          backend: backendKind,
          op,
          outcome: 'error',
          durationSeconds: (performance.now() - started) / 1000,
        });
        throw error;
      },
    );
  };
  const artifactsBasePath = getArtifactsBasePath(httpConfig.path);
  const skills = options.skills ?? undefined;

  const maxUpstreamTimeoutMs = Math.max(
    baseConfig.timeoutMs,
    baseConfig.inferenceTimeoutMs,
    baseConfig.ocrTimeoutMs,
    baseConfig.filesTimeoutMs,
    baseConfig.ttsTimeoutMs,
    baseConfig.asrTimeoutMs,
  );
  const maxBodyDeadlineMs = Math.min(
    MAX_TIMEOUT_MS,
    Math.max(httpConfig.bodyTimeoutMs * 10, maxUpstreamTimeoutMs),
  );

  const requestContexts = new WeakMap<Request, RequestContext>();
  const requestContextStorage = new AsyncLocalStorage<RequestContext>();
  let activeMcpRequests = 0;
  let activeSseListeners = 0;
  let inFlightArtifactUploadBytes = 0;
  let inFlightMultipartExtraBytes = 0;
  const maxInFlightArtifactUploadBytes = artifactStore
    ? Math.min(
        MAX_AGGREGATE_IN_FLIGHT_UPLOAD_BYTES,
        Math.max(artifactStore.getMaxTotalBytes(), artifactStore.getMaxItemBytes()) +
          MULTIPART_OVERHEAD_BYTES,
      )
    : 0;
  const maxInFlightMultipartTransientBytes = artifactStore
    ? Math.max(
        maxInFlightArtifactUploadBytes,
        (artifactStore.getMaxItemBytes() + MULTIPART_OVERHEAD_BYTES) * 3,
      )
    : 0;

  const createUploadReservation = (): UploadByteReservation => {
    let reserved = 0;
    let reservedMultipartExtra = 0;
    return {
      reserve(bytes: number): void {
        if (bytes <= 0) {
          return;
        }
        if (
          maxInFlightArtifactUploadBytes > 0 &&
          inFlightArtifactUploadBytes + bytes > maxInFlightArtifactUploadBytes
        ) {
          throw new UploadConcurrencyLimitError(
            'Server busy: in-flight artifact upload memory limit reached',
          );
        }
        if (
          maxInFlightMultipartTransientBytes > 0 &&
          inFlightMultipartExtraBytes > 0 &&
          inFlightArtifactUploadBytes + inFlightMultipartExtraBytes + bytes >
            maxInFlightMultipartTransientBytes
        ) {
          throw new UploadConcurrencyLimitError(
            'Server busy: in-flight artifact upload memory limit reached',
          );
        }
        inFlightArtifactUploadBytes += bytes;
        reserved += bytes;
      },
      reserveMultipartExtra(bytes: number): void {
        if (bytes <= 0) {
          return;
        }
        if (
          maxInFlightMultipartTransientBytes > 0 &&
          inFlightArtifactUploadBytes + inFlightMultipartExtraBytes + bytes >
            maxInFlightMultipartTransientBytes
        ) {
          throw new UploadConcurrencyLimitError(
            'Server busy: in-flight artifact upload memory limit reached',
          );
        }
        inFlightMultipartExtraBytes += bytes;
        reservedMultipartExtra += bytes;
      },
      releaseAll(): void {
        if (reserved > 0) {
          inFlightArtifactUploadBytes = Math.max(0, inFlightArtifactUploadBytes - reserved);
          reserved = 0;
        }
        if (reservedMultipartExtra > 0) {
          inFlightMultipartExtraBytes = Math.max(
            0,
            inFlightMultipartExtraBytes - reservedMultipartExtra,
          );
          reservedMultipartExtra = 0;
        }
      },
    };
  };

  const clientOptions: DeepSeekClientOptions = {
    missingApiKeyMessage: hasStaticAuthToken
      ? 'DeepSeek API key is missing. Configure your DeepSeek API key in the "X-DeepSeek-API-Key" request header and retry.'
      : 'DeepSeek API key is missing. Configure your DeepSeek API key in the "Authorization: Bearer <DEEPSEEK_API_KEY>" or "X-DeepSeek-API-Key" request header and retry.',
    invalidApiKeyHint: 'Verify that the DeepSeek API key provided by the client is valid.',
  };

  const effectiveAllowedHosts =
    httpConfig.allowedHosts ??
    (loopback
      ? dedupeHostnames([
          ...localhostAllowedHostnames(),
          ...expandBoundLoopbackHostnames(httpConfig.host),
        ])
      : undefined);
  const effectiveAllowedOrigins =
    httpConfig.allowedOrigins ??
    (loopback
      ? dedupeHostnames([
          ...localhostAllowedOrigins(),
          ...expandBoundLoopbackHostnames(httpConfig.host),
        ])
      : deriveNonLoopbackAllowedOrigins(httpConfig));
  const effectiveMetricsAuthToken =
    httpConfig.metricsAuthToken ?? (!loopback ? httpConfig.authToken : undefined);

  const baseSdkLogger = logger.toSdkLogger();
  const contextualSdkLogger: SdkLogger = {
    debug: (...args: unknown[]) => {
      const activeLogger = requestContextStorage.getStore()?.logger;
      if (activeLogger) {
        activeLogger.toSdkLogger().debug?.(...args);
      } else {
        baseSdkLogger.debug?.(...args);
      }
    },
    warn: (...args: unknown[]) => {
      const activeLogger = requestContextStorage.getStore()?.logger;
      if (activeLogger) {
        activeLogger.toSdkLogger().warn?.(...args);
      } else {
        baseSdkLogger.warn?.(...args);
      }
    },
  };

  const maxSubscriptions =
    httpConfig.maxConcurrentRequests > 0
      ? Math.max(1, Math.min(64, Math.floor(httpConfig.maxConcurrentRequests / 2)))
      : undefined;

  const mcpHandler = createMcpHandler(
    (ctx) => {
      const requestApiKey = ctx.requestInfo
        ? extractClientApiKey(ctx.requestInfo.headers, {
            allowAuthorizationBearer: !hasStaticAuthToken,
          })
        : undefined;
      const reqCtx =
        (ctx.requestInfo ? requestContexts.get(ctx.requestInfo) : undefined) ??
        requestContextStorage.getStore();
      const reqLogger = (reqCtx?.logger ?? logger).withExtraSecrets([requestApiKey]);

      const requestConfig: DeepSeekConfig = {
        ...baseConfig,
        apiKey: requestApiKey,
      };
      const requestClient = new DeepSeekClient(requestConfig, fetchImpl, {
        ...clientOptions,
        onApiCall: (event) => {
          metrics?.observeUpstreamRequest({
            method: event.method,
            endpoint: event.normalizedPath,
            status: event.status,
            outcome: event.outcome,
            durationSeconds: event.durationMs / 1000,
          });
          const fields: LogFields = {
            method: event.method,
            path: event.normalizedPath,
            status: event.status,
            outcome: event.outcome,
            duration_ms: roundDurationMs(event.durationMs),
            retryable: event.retryable,
            error_code: event.errorCode ?? undefined,
          };
          if (event.outcome === 'ok') {
            reqLogger.debug('deepseek.api.call', fields);
          } else {
            reqLogger.warn('deepseek.api.call', fields);
          }
        },
      });
      const artifactOwnerKeyHash = requestApiKey
        ? ownerHasher.hashPrimary(requestApiKey)
        : undefined;
      const artifactOwnerKeyHashes = requestApiKey
        ? ownerHasher.hashCandidates(requestApiKey)
        : undefined;
      const artifactPublicBaseUrl = resolveArtifactPublicBaseUrl(
        httpConfig,
        loopback,
        ctx.requestInfo,
        options.getBoundAuthority?.(),
        artifactsBasePath,
      );
      return createServer({
        config: requestConfig,
        client: requestClient,
        skills,
        allowLocalFiles: false,
        allowRemoteFileUrls: httpConfig.allowRemoteFileUrls,
        remoteFileFetcher: options.remoteFileFetcher,
        maxBodyBytes: httpConfig.maxBodyBytes,
        maxTtsBytes: httpConfig.maxTtsBytes,
        artifactStore,
        artifactOwnerKeyHash,
        artifactOwnerKeyHashes,
        artifactBasePath: artifactStore ? artifactsBasePath : undefined,
        artifactPublicBaseUrl: artifactStore ? artifactPublicBaseUrl : undefined,
        artifactRequiresAuthToken: Boolean(httpConfig.authToken),
        onToolCallStart: (toolName) => {
          metrics?.incToolInFlight(toolName);
        },
        onToolCall: (event) => {
          metrics?.decToolInFlight(event.toolName);
          metrics?.observeToolCall({
            tool: event.toolName,
            outcome: event.outcome,
            durationSeconds: event.durationMs / 1000,
          });
          const fields: LogFields = {
            tool: event.toolName,
            outcome: event.outcome,
            duration_ms: roundDurationMs(event.durationMs),
          };
          if (event.outcome === 'error') {
            if (event.errorMessage) {
              fields.error = event.errorMessage;
            }
            reqLogger.warn('mcp.tool.call', fields);
          } else {
            reqLogger.info('mcp.tool.call', fields);
          }
        },
      });
    },
    {
      maxRequestBodySize: httpConfig.maxBodyBytes,
      ...(maxSubscriptions !== undefined ? { maxSubscriptions } : {}),
      logger: contextualSdkLogger,
      onerror: (error) => {
        const reqCtx = requestContextStorage.getStore();
        const activeLogger = reqCtx?.logger ?? logger;
        const sanitizedMessage = redactSecrets(error.message, [
          ...configuredSecrets,
          reqCtx?.apiKey,
        ]);
        const sanitizedError =
          sanitizedMessage !== error.message ? new Error(sanitizedMessage) : error;
        activeLogger.error('http.error', { error: sanitizedError.message });
        options.onerror?.(sanitizedError);
      },
    },
  );

  const handleFetch = async (
    request: Request,
  ): Promise<{ response: Response; allowedCorsOrigin?: string }> => {
    const startedAt = performance.now();
    const requestId = resolveRequestId(request.headers);
    const requestApiKey = extractClientApiKey(request.headers, {
      allowAuthorizationBearer: !hasStaticAuthToken,
    });
    const reqLogger = logger.child({ request_id: requestId }).withExtraSecrets([requestApiKey]);
    const reqCtx: RequestContext = { requestId, logger: reqLogger, apiKey: requestApiKey };
    requestContexts.set(request, reqCtx);

    const pathname = parseRequestPathname(request.url);
    const method = request.method.toUpperCase();
    const route = normalizeHttpRoute(pathname, {
      mcpPath: httpConfig.path,
      artifactsEnabled: artifactStore !== undefined,
      metricsEnabled: httpConfig.metricsEnabled,
      metricsPath: httpConfig.metricsPath,
    });

    const observeHttp = (status: number): void => {
      metrics?.observeHttpRequest({
        method,
        route,
        status,
        durationSeconds: (performance.now() - startedAt) / 1000,
      });
    };

    const logRejection = (reason: HttpRejectionReason, status: number): void => {
      metrics?.incHttpRejection(reason);
      observeHttp(status);
      const fields: LogFields = {
        reason,
        method,
        path: pathname,
        status,
        duration_ms: roundDurationMs(performance.now() - startedAt),
      };
      if (status === 401 || status === 403) {
        reqLogger.warn('http.request.rejected', fields);
      } else {
        reqLogger.info('http.request.rejected', fields);
      }
    };

    const logCompletion = (status: number, isQuietRoute: boolean): void => {
      observeHttp(status);
      const fields: LogFields = {
        method,
        path: pathname,
        status,
        duration_ms: roundDurationMs(performance.now() - startedAt),
      };
      if (status >= 500) {
        reqLogger.error('http.request', fields);
      } else if (isQuietRoute) {
        reqLogger.debug('http.request', fields);
      } else {
        reqLogger.info('http.request', fields);
      }
    };

    metrics?.incHttpInFlight(route);
    let outcomeRecorded = false;
    let deferInFlightRelease = false;
    let allowedCorsOrigin: string | undefined;

    try {
      const isHealthRoute = httpConfig.path !== '/health' && pathname === '/health';
      const isReadyRoute = httpConfig.path !== '/ready' && pathname === '/ready';
      const isHealthProbe = (isHealthRoute || isReadyRoute) && (method === 'GET' || method === 'HEAD');

      if (effectiveAllowedHosts && !isHealthProbe) {
        const hostRejection = hostHeaderValidationResponse(request, effectiveAllowedHosts);
        if (hostRejection) {
          outcomeRecorded = true;
          logRejection('host', hostRejection.status);
          return { response: hostRejection };
        }
      }

      if (effectiveAllowedOrigins) {
        const originRejection = originValidationResponse(request, effectiveAllowedOrigins);
        if (originRejection) {
          outcomeRecorded = true;
          logRejection('origin', originRejection.status);
          return { response: originRejection };
        }
      }

      // Origin has been validated; record allowed CORS origin for preflight & response headers.
      allowedCorsOrigin = extractValidatedCorsOrigin(request);

      const isMetricsRoute = httpConfig.metricsEnabled && pathname === httpConfig.metricsPath;
      const isArtifactsCollection = artifactStore !== undefined && pathname === artifactsBasePath;
      const isArtifactItem =
        artifactStore !== undefined && pathname.startsWith(`${artifactsBasePath}/`);
      const isMcpRoute = pathname === httpConfig.path;

      // Handle CORS preflight OPTIONS after Host/Origin validation and before auth checks.
      if (method === 'OPTIONS') {
        if (
          !isMcpRoute &&
          !isArtifactsCollection &&
          !isArtifactItem &&
          !isHealthRoute &&
          !isReadyRoute &&
          !isMetricsRoute
        ) {
          const response = jsonResponse({ error: 'Not Found' }, 404);
          outcomeRecorded = true;
          logRejection('not_found', response.status);
          return { response, allowedCorsOrigin };
        }

        const preflightHeaders = new Headers({
          'access-control-allow-methods': CORS_ALLOW_METHODS,
          'access-control-allow-headers': CORS_ALLOW_HEADERS,
          'access-control-max-age': CORS_MAX_AGE_SECONDS,
          vary: 'Origin',
        });
        if (allowedCorsOrigin) {
          preflightHeaders.set('access-control-allow-origin', allowedCorsOrigin);
        }
        const response = new Response(null, { status: 204, headers: preflightHeaders });
        outcomeRecorded = true;
        logCompletion(response.status, true);
        return { response, allowedCorsOrigin };
      }

      if (isHealthRoute) {
        if (method === 'GET') {
          const response = jsonResponse(
            {
              status: 'ok',
              name: SERVER_NAME,
              version: SERVER_VERSION,
              transport: 'streamable-http',
            },
            200,
          );
          outcomeRecorded = true;
          logCompletion(response.status, true);
          return { response, allowedCorsOrigin };
        }
        if (method === 'HEAD') {
          const response = new Response(null, {
            status: 200,
            headers: { 'content-type': 'application/json; charset=utf-8' },
          });
          outcomeRecorded = true;
          logCompletion(response.status, true);
          return { response, allowedCorsOrigin };
        }
        const response = jsonResponse({ error: 'Method Not Allowed' }, 405, { Allow: 'GET, HEAD' });
        outcomeRecorded = true;
        logRejection('method_not_allowed', response.status);
        return { response, allowedCorsOrigin };
      }

      if (isReadyRoute) {
        if (method !== 'GET' && method !== 'HEAD') {
          const response = jsonResponse({ error: 'Method Not Allowed' }, 405, {
            Allow: 'GET, HEAD',
          });
          outcomeRecorded = true;
          logRejection('method_not_allowed', response.status);
          return { response, allowedCorsOrigin };
        }
        if (!artifactStore) {
          const response =
            method === 'HEAD'
              ? new Response(null, {
                  status: 200,
                  headers: { 'content-type': 'application/json; charset=utf-8' },
                })
              : jsonResponse(
                  {
                    status: 'ready',
                    name: SERVER_NAME,
                    version: SERVER_VERSION,
                    artifact_store: 'disabled',
                  },
                  200,
                );
          outcomeRecorded = true;
          logCompletion(response.status, true);
          return { response, allowedCorsOrigin };
        }
        try {
          await observeArtifactOp('ping', () => artifactStore.ping());
          const response =
            method === 'HEAD'
              ? new Response(null, {
                  status: 200,
                  headers: { 'content-type': 'application/json; charset=utf-8' },
                })
              : jsonResponse(
                  {
                    status: 'ready',
                    name: SERVER_NAME,
                    version: SERVER_VERSION,
                    artifact_store: artifactStore.kind,
                  },
                  200,
                );
          outcomeRecorded = true;
          logCompletion(response.status, true);
          return { response, allowedCorsOrigin };
        } catch (error) {
          const rawMsg = error instanceof Error ? error.message : String(error);
          reqLogger.warn('server.readiness.failed', {
            artifact_store: artifactStore.kind,
            error: redactSecrets(rawMsg, configuredSecrets),
          });
          const response =
            method === 'HEAD'
              ? new Response(null, {
                  status: 503,
                  headers: {
                    'content-type': 'application/json; charset=utf-8',
                    'retry-after': '1',
                  },
                })
              : jsonResponse(
                  {
                    status: 'not_ready',
                    name: SERVER_NAME,
                    version: SERVER_VERSION,
                    artifact_store: artifactStore.kind,
                    error: 'Artifact store unavailable',
                  },
                  503,
                  { 'Retry-After': '1' },
                );
          outcomeRecorded = true;
          logCompletion(response.status, false);
          return { response, allowedCorsOrigin };
        }
      }

      if (isMetricsRoute) {
        if (effectiveMetricsAuthToken !== undefined) {
          const authorized = verifyStaticBearerToken(
            request.headers.get('authorization'),
            effectiveMetricsAuthToken,
          );
          if (!authorized) {
            const response = jsonResponse({ error: 'Unauthorized' }, 401, {
              'WWW-Authenticate': 'Bearer',
            });
            outcomeRecorded = true;
            logRejection('metrics_auth', response.status);
            return { response, allowedCorsOrigin };
          }
        }

        if (method === 'GET') {
          const body = metrics ? metrics.render() : '';
          const response = new Response(body, {
            status: 200,
            headers: {
              'content-type': PROMETHEUS_CONTENT_TYPE,
              'cache-control': 'no-store',
            },
          });
          outcomeRecorded = true;
          logCompletion(response.status, true);
          return { response, allowedCorsOrigin };
        }
        if (method === 'HEAD') {
          const response = new Response(null, {
            status: 200,
            headers: {
              'content-type': PROMETHEUS_CONTENT_TYPE,
              'cache-control': 'no-store',
            },
          });
          outcomeRecorded = true;
          logCompletion(response.status, true);
          return { response, allowedCorsOrigin };
        }
        const response = jsonResponse({ error: 'Method Not Allowed' }, 405, { Allow: 'GET, HEAD' });
        outcomeRecorded = true;
        logRejection('method_not_allowed', response.status);
        return { response, allowedCorsOrigin };
      }

      if (isArtifactsCollection || isArtifactItem) {
        if (httpConfig.authToken !== undefined) {
          const authorized = verifyStaticBearerToken(
            request.headers.get('authorization'),
            httpConfig.authToken,
          );
          if (!authorized) {
            const response = jsonResponse({ error: 'Unauthorized' }, 401, {
              'WWW-Authenticate': 'Bearer',
            });
            outcomeRecorded = true;
            logRejection('auth', response.status);
            return { response, allowedCorsOrigin };
          }
        }

        if (!requestApiKey) {
          const response = jsonResponse(
            { error: clientOptions.missingApiKeyMessage },
            401,
            hasStaticAuthToken ? undefined : { 'WWW-Authenticate': 'Bearer' },
          );
          outcomeRecorded = true;
          logRejection('auth', response.status);
          return { response, allowedCorsOrigin };
        }

        const ownerKeyHash = ownerHasher.hashPrimary(requestApiKey);
        const ownerKeyHashes = ownerHasher.hashCandidates(requestApiKey);

        if (isArtifactsCollection) {
          if (method !== 'POST') {
            const response = jsonResponse({ error: 'Method Not Allowed' }, 405, { Allow: 'POST' });
            outcomeRecorded = true;
            logRejection('method_not_allowed', response.status);
            return { response, allowedCorsOrigin };
          }

          if (
            httpConfig.maxConcurrentRequests > 0 &&
            activeMcpRequests >= httpConfig.maxConcurrentRequests
          ) {
            const response = jsonResponse(
              { error: 'Server busy: too many concurrent requests' },
              503,
              { 'Retry-After': '1' },
            );
            outcomeRecorded = true;
            logRejection('concurrency', response.status);
            return { response, allowedCorsOrigin };
          }

          activeMcpRequests += 1;
          const uploadReservation = createUploadReservation();
          try {
            const uploaded = await parseArtifactUpload(
              request,
              artifactStore.getMaxItemBytes(),
              httpConfig.bodyTimeoutMs,
              maxBodyDeadlineMs,
              uploadReservation,
            );
            const meta = await observeArtifactOp('put', () =>
              artifactStore.put({
                data: uploaded.data,
                filename: uploaded.filename,
                mimeType: uploaded.mimeType,
                ownerKeyHash,
              }),
            );
            const downloadPath = `${artifactsBasePath}/${meta.artifact_id}`;
            const publicBase = resolveArtifactPublicBaseUrl(
              httpConfig,
              loopback,
              request,
              options.getBoundAuthority?.(),
              artifactsBasePath,
            );
            const downloadUrl = publicBase ? `${publicBase}/${meta.artifact_id}` : undefined;
            const response = jsonResponse(
              {
                ...meta,
                download_path: downloadPath,
                ...(downloadUrl ? { download_url: downloadUrl } : {}),
              },
              201,
            );
            outcomeRecorded = true;
            logCompletion(response.status, false);
            return { response, allowedCorsOrigin };
          } catch (error) {
            if (error instanceof BodyTimeoutError || timedOutRequests.has(request)) {
              const response = jsonResponse(
                { error: error instanceof Error ? error.message : 'Request body timed out' },
                408,
                { Connection: 'close' },
              );
              outcomeRecorded = true;
              logRejection('body_timeout', response.status);
              return { response, allowedCorsOrigin };
            }
            if (error instanceof UploadConcurrencyLimitError) {
              const response = jsonResponse({ error: error.message }, 503, { 'Retry-After': '1' });
              outcomeRecorded = true;
              logRejection('concurrency', response.status);
              return { response, allowedCorsOrigin };
            }
            if (error instanceof ValidationError) {
              const isTooLarge = /exceeds maximum allowed/i.test(error.message);
              const response = jsonResponse({ error: error.message }, isTooLarge ? 413 : 400);
              outcomeRecorded = true;
              logCompletion(response.status, false);
              return { response, allowedCorsOrigin };
            }
            if (isArtifactBackendError(error)) {
              const response = jsonResponse(
                { error: 'Artifact store temporarily unavailable' },
                503,
                { 'Retry-After': '1' },
              );
              outcomeRecorded = true;
              logCompletion(response.status, false);
              return { response, allowedCorsOrigin };
            }
            if (error instanceof Error && /empty|0 bytes/i.test(error.message)) {
              const response = jsonResponse({ error: error.message }, 400);
              outcomeRecorded = true;
              logCompletion(response.status, false);
              return { response, allowedCorsOrigin };
            }
            throw error;
          } finally {
            uploadReservation.releaseAll();
            activeMcpRequests -= 1;
          }
        }

        // Item endpoint: GET / HEAD / DELETE <artifactsBasePath>/<artifact_id>
        const rawSegment = pathname.slice(artifactsBasePath.length + 1);
        if (rawSegment.length === 0 || rawSegment.includes('/')) {
          const response = jsonResponse({ error: 'Not Found' }, 404);
          outcomeRecorded = true;
          logRejection('not_found', response.status);
          return { response, allowedCorsOrigin };
        }
        let artifactId: string;
        try {
          artifactId = decodeURIComponent(rawSegment);
        } catch {
          const response = jsonResponse({ error: 'Not Found' }, 404);
          outcomeRecorded = true;
          logRejection('not_found', response.status);
          return { response, allowedCorsOrigin };
        }

        if (!isValidArtifactId(artifactId)) {
          const response = jsonResponse({ error: 'Artifact not found or expired' }, 404);
          outcomeRecorded = true;
          logCompletion(response.status, false);
          return { response, allowedCorsOrigin };
        }

        if (method === 'GET' || method === 'HEAD') {
          let entry;
          try {
            entry = await observeArtifactOp(
              'get',
              () => artifactStore.get(artifactId, ownerKeyHashes),
              (res) => res === undefined,
            );
          } catch (error) {
            if (isArtifactBackendError(error)) {
              const response = jsonResponse(
                { error: 'Artifact store temporarily unavailable' },
                503,
                { 'Retry-After': '1' },
              );
              outcomeRecorded = true;
              logCompletion(response.status, false);
              return { response, allowedCorsOrigin };
            }
            throw error;
          }
          if (!entry) {
            const response = jsonResponse({ error: 'Artifact not found or expired' }, 404);
            outcomeRecorded = true;
            logCompletion(response.status, false);
            return { response, allowedCorsOrigin };
          }
          const headers: Record<string, string> = {
            'content-type': entry.mimeType,
            'content-length': String(entry.data.byteLength),
            'content-disposition': formatContentDisposition(entry.filename),
          };
          const bodyView =
            method === 'HEAD'
              ? null
              : new Uint8Array(
                  entry.data.buffer as ArrayBuffer,
                  entry.data.byteOffset,
                  entry.data.byteLength,
                );
          const response = new Response(bodyView, { status: 200, headers });
          outcomeRecorded = true;
          logCompletion(response.status, false);
          return { response, allowedCorsOrigin };
        }

        if (method === 'DELETE') {
          let deleted: boolean;
          try {
            deleted = await observeArtifactOp(
              'delete',
              () => artifactStore.delete(artifactId, ownerKeyHashes),
              (res) => !res,
            );
          } catch (error) {
            if (isArtifactBackendError(error)) {
              const response = jsonResponse(
                { error: 'Artifact store temporarily unavailable' },
                503,
                { 'Retry-After': '1' },
              );
              outcomeRecorded = true;
              logCompletion(response.status, false);
              return { response, allowedCorsOrigin };
            }
            throw error;
          }
          if (!deleted) {
            const response = jsonResponse({ error: 'Artifact not found or expired' }, 404);
            outcomeRecorded = true;
            logCompletion(response.status, false);
            return { response, allowedCorsOrigin };
          }
          const response = jsonResponse({ artifact_id: artifactId, deleted: true }, 200);
          outcomeRecorded = true;
          logCompletion(response.status, false);
          return { response, allowedCorsOrigin };
        }

        const response = jsonResponse({ error: 'Method Not Allowed' }, 405, {
          Allow: 'GET, HEAD, DELETE',
        });
        outcomeRecorded = true;
        logRejection('method_not_allowed', response.status);
        return { response, allowedCorsOrigin };
      }

      if (!isMcpRoute) {
        const response = jsonResponse({ error: 'Not Found' }, 404);
        outcomeRecorded = true;
        logRejection('not_found', response.status);
        return { response, allowedCorsOrigin };
      }

      if (httpConfig.authToken !== undefined) {
        const authorized = verifyStaticBearerToken(request.headers.get('authorization'), httpConfig.authToken);
        if (!authorized) {
          const response = jsonResponse(
            {
              jsonrpc: '2.0',
              error: {
                code: -32001,
                message: 'Unauthorized',
              },
              id: null,
            },
            401,
            { 'WWW-Authenticate': 'Bearer' },
          );
          outcomeRecorded = true;
          logRejection('auth', response.status);
          return { response, allowedCorsOrigin };
        }
      }

      let trackedAsSseListener = method === 'GET';
      const activeCount = trackedAsSseListener ? activeSseListeners : activeMcpRequests;
      if (httpConfig.maxConcurrentRequests > 0 && activeCount >= httpConfig.maxConcurrentRequests) {
        const response = jsonResponse(
          {
            jsonrpc: '2.0',
            error: {
              code: -32000,
              message: 'Server busy: too many concurrent requests',
            },
            id: null,
          },
          503,
          { 'Retry-After': '1' },
        );
        outcomeRecorded = true;
        logRejection('concurrency', response.status);
        return { response, allowedCorsOrigin };
      }

      let slotReleased = false;
      const releaseSlot = (deferredStatus?: number): void => {
        if (slotReleased) {
          return;
        }
        slotReleased = true;
        if (trackedAsSseListener) {
          activeSseListeners -= 1;
        } else {
          activeMcpRequests -= 1;
        }
        if (deferInFlightRelease) {
          if (deferredStatus !== undefined && !outcomeRecorded) {
            outcomeRecorded = true;
            logCompletion(deferredStatus, false);
          }
          metrics?.decHttpInFlight(route);
        }
      };

      if (trackedAsSseListener) {
        activeSseListeners += 1;
      } else {
        activeMcpRequests += 1;
      }

      const isDeclaredListen =
        method === 'POST' && request.headers.get('mcp-method')?.trim() === 'subscriptions/listen';

      try {
        const rawResponse = await requestContextStorage.run(reqCtx, () => mcpHandler.fetch(request));

        if (timedOutRequests.has(request) && rawResponse.status >= 400) {
          await rawResponse.body?.cancel().catch(() => {});
          releaseSlot();
          const response = jsonResponse(
            {
              jsonrpc: '2.0',
              error: {
                code: -32000,
                message: `Request body read timed out after ${httpConfig.bodyTimeoutMs}ms.`,
              },
              id: null,
            },
            408,
            { Connection: 'close' },
          );
          outcomeRecorded = true;
          logRejection('body_timeout', response.status);
          return { response, allowedCorsOrigin };
        }

        const responseContentType = rawResponse.headers.get('content-type')?.toLowerCase() ?? '';
        const isEventStream = responseContentType.includes('text/event-stream');

        if (!rawResponse.body || !isEventStream) {
          outcomeRecorded = true;
          logCompletion(rawResponse.status, false);
          releaseSlot();
          return { response: rawResponse, allowedCorsOrigin };
        }

        // Move confirmed modern 2026-07-28 POST subscriptions/listen SSE streams into activeSseListeners
        // so long-lived subscription streams cannot starve activeMcpRequests RPC slots (tools/call, initialize, artifacts).
        if (!trackedAsSseListener && isDeclaredListen) {
          if (
            httpConfig.maxConcurrentRequests > 0 &&
            activeSseListeners >= httpConfig.maxConcurrentRequests
          ) {
            await rawResponse.body.cancel().catch(() => {});
            releaseSlot();
            const response = jsonResponse(
              {
                jsonrpc: '2.0',
                error: {
                  code: -32000,
                  message: 'Server busy: too many concurrent requests',
                },
                id: null,
              },
              503,
              { 'Retry-After': '1' },
            );
            outcomeRecorded = true;
            logRejection('concurrency', response.status);
            return { response, allowedCorsOrigin };
          }
          activeMcpRequests -= 1;
          activeSseListeners += 1;
          trackedAsSseListener = true;
        }

        // For SSE streams, hold the slot, in-flight gauge, and duration timer until the stream finishes or cancels.
        deferInFlightRelease = true;
        const responseStatus = rawResponse.status;
        const reader = rawResponse.body.getReader();
        const trackedBody = new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const { done, value } = await reader.read();
              if (done) {
                releaseSlot(responseStatus);
                reader.releaseLock();
                controller.close();
                return;
              }
              controller.enqueue(value);
            } catch (err) {
              releaseSlot(responseStatus);
              reader.releaseLock();
              controller.error(err);
            }
          },
          async cancel(reason) {
            releaseSlot(responseStatus);
            try {
              await reader.cancel(reason);
            } finally {
              reader.releaseLock();
            }
          },
        });
        return {
          response: new Response(trackedBody, {
            status: rawResponse.status,
            statusText: rawResponse.statusText,
            headers: rawResponse.headers,
          }),
          allowedCorsOrigin,
        };
      } catch (error) {
        if (error instanceof BodyTimeoutError || timedOutRequests.has(request)) {
          releaseSlot();
          const response = jsonResponse(
            {
              jsonrpc: '2.0',
              error: {
                code: -32000,
                message: `Request body read timed out after ${httpConfig.bodyTimeoutMs}ms.`,
              },
              id: null,
            },
            408,
            { Connection: 'close' },
          );
          outcomeRecorded = true;
          logRejection('body_timeout', response.status);
          return { response, allowedCorsOrigin };
        }
        releaseSlot();
        throw error;
      }
    } catch (error) {
      if (!outcomeRecorded) {
        observeHttp(500);
      }
      throw error;
    } finally {
      if (!deferInFlightRelease) {
        metrics?.decHttpInFlight(route);
      }
    }
  };

  const fetch = async (request: Request): Promise<Response> => {
    const { response, allowedCorsOrigin } = await handleFetch(request);
    return withSecurityAndCorsHeaders(response, allowedCorsOrigin);
  };

  return {
    fetch,
    close: async () => {
      try {
        await mcpHandler.close();
      } finally {
        if (ownsArtifactStore) {
          await artifactStore?.close();
        }
        if (ownsMetrics) {
          metrics?.close();
        }
      }
    },
    mcpHandler,
    metrics,
    artifactStore,
    effectiveAllowedHosts,
    effectiveAllowedOrigins,
  };
}

function buildWebRequest(
  req: IncomingMessage,
  fallbackAuthority: string,
  signal: AbortSignal,
  bodyTimeoutMs: number,
  maxBodyDeadlineMs: number,
): { request: Request; clearBodyTimer: () => void } {
  const rawPath = req.url ?? '/';
  if (!rawPath.startsWith('/') || rawPath.startsWith('//') || /[\\\x00-\x1f\x7f]/.test(rawPath)) {
    throw new BadRequestError(
      'Invalid request target: must be an origin-form path starting with a single "/".',
    );
  }

  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(key, item);
      }
    } else {
      headers.set(key, value);
    }
  }

  const validatedHost = parseValidatedHostAuthority(req.headers.host ?? null);
  const authority = validatedHost ?? fallbackAuthority;
  const expectedBase = new URL(`http://${authority}`);
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawPath, expectedBase);
  } catch {
    throw new BadRequestError('Invalid request target URL.');
  }
  if (parsedUrl.origin !== expectedBase.origin) {
    throw new BadRequestError('Invalid request target: cross-origin request URI is not allowed.');
  }

  const method = (req.method ?? 'GET').toUpperCase();
  const init: NodeRequestInit = {
    method,
    headers,
    signal,
  };

  const hasBody = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
  let idleBodyTimer: ReturnType<typeof setTimeout> | undefined;
  let deadlineBodyTimer: ReturnType<typeof setTimeout> | undefined;
  let clearBodyTimer = (): void => {};
  let resetIdleBodyTimer = (): void => {};
  let onBodyTimeout: ((err: BodyTimeoutError) => void) | undefined;

  if (hasBody) {
    const sourceStream = Readable.toWeb(req) as unknown as ReadableStream<Uint8Array>;
    const reader = sourceStream.getReader();
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    let streamSettled = false;
    let readPending = false;

    init.body = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
      },
      async pull(controller) {
        try {
          readPending = true;
          const result = await reader.read();
          readPending = false;
          const { done, value } = result;
          if (streamSettled) {
            try {
              reader.releaseLock();
            } catch {
              // Ignore if already released
            }
            return;
          }
          if (done) {
            streamSettled = true;
            clearBodyTimer();
            reader.releaseLock();
            controller.close();
            return;
          }
          if (value && value.byteLength > 0) {
            resetIdleBodyTimer();
          }
          controller.enqueue(value);
        } catch (err) {
          readPending = false;
          if (!streamSettled) {
            streamSettled = true;
            clearBodyTimer();
            try {
              reader.releaseLock();
            } catch {
              // Ignore if already released
            }
            controller.error(err);
          } else {
            try {
              reader.releaseLock();
            } catch {
              // Ignore if already released
            }
          }
        }
      },
      cancel() {
        streamSettled = true;
        clearBodyTimer();
        // Release reader lock only when no read() is pending to avoid ERR_INVALID_STATE.
        // Do not destroy the underlying HTTP socket here so 408/413 responses can still be written.
        if (!readPending) {
          try {
            reader.releaseLock();
          } catch {
            // Ignore if already released
          }
        }
      },
    });
    init.duplex = 'half';

    onBodyTimeout = (err: BodyTimeoutError): void => {
      if (streamSettled) {
        return;
      }
      streamSettled = true;
      try {
        streamController?.error(err);
      } catch {
        // Controller may already be closed
      }
      // Only release lock immediately if no reader.read() call is pending (otherwise releaseLock throws
      // ERR_INVALID_STATE); pending reads are torn down when the 408 response finishes flushing.
      if (!readPending) {
        try {
          reader.releaseLock();
        } catch {
          // Ignore if already released
        }
      }
    };
  }

  const webRequest = new Request(parsedUrl.toString(), init);

  const fullClearBodyTimer = (): void => {
    if (idleBodyTimer !== undefined) {
      clearTimeout(idleBodyTimer);
      idleBodyTimer = undefined;
    }
    if (deadlineBodyTimer !== undefined) {
      clearTimeout(deadlineBodyTimer);
      deadlineBodyTimer = undefined;
    }
    req.off('end', fullClearBodyTimer);
    req.off('close', fullClearBodyTimer);
    req.off('error', fullClearBodyTimer);
  };
  clearBodyTimer = fullClearBodyTimer;

  const fireTimeout = (timeoutMs: number): void => {
    fullClearBodyTimer();
    if (!req.complete && !req.destroyed) {
      timedOutRequests.add(webRequest);
      onBodyTimeout?.(new BodyTimeoutError(timeoutMs));
    }
  };

  resetIdleBodyTimer = (): void => {
    if (idleBodyTimer !== undefined) {
      clearTimeout(idleBodyTimer);
    }
    if (!req.complete && !req.destroyed) {
      idleBodyTimer = setTimeout(() => {
        idleBodyTimer = undefined;
        fireTimeout(bodyTimeoutMs);
      }, bodyTimeoutMs);
      idleBodyTimer.unref?.();
    }
  };

  if (hasBody && !req.complete) {
    resetIdleBodyTimer();
    deadlineBodyTimer = setTimeout(() => {
      deadlineBodyTimer = undefined;
      fireTimeout(maxBodyDeadlineMs);
    }, maxBodyDeadlineMs);
    deadlineBodyTimer.unref?.();
    req.once('end', fullClearBodyTimer);
    req.once('close', fullClearBodyTimer);
    req.once('error', fullClearBodyTimer);
  }

  return { request: webRequest, clearBodyTimer: fullClearBodyTimer };
}

async function waitForDrainOrClose(res: ServerResponse): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const cleanup = (): void => {
      res.off('drain', onDrain);
      res.off('close', onClose);
      res.off('error', onClose);
    };
    const onDrain = (): void => {
      cleanup();
      resolve(true);
    };
    const onClose = (): void => {
      cleanup();
      resolve(false);
    };
    res.once('drain', onDrain);
    res.once('close', onClose);
    res.once('error', onClose);
  });
}

async function writeWebResponse(req: IncomingMessage, res: ServerResponse, response: Response): Promise<void> {
  try {
    if (res.writableEnded || res.destroyed) {
      if (response.body && !response.body.locked) {
        await response.body.cancel().catch(() => {});
      }
      return;
    }

    res.statusCode = response.status;
    if (response.statusText) {
      res.statusMessage = response.statusText;
    }

    const setCookies = response.headers.getSetCookie?.() ?? [];
    if (setCookies.length > 0) {
      res.setHeader('set-cookie', setCookies);
    }
    response.headers.forEach((value, key) => {
      if (key.toLowerCase() === 'set-cookie') {
        return;
      }
      res.setHeader(key, value);
    });

    if (response.body === null || (req.method ?? '').toUpperCase() === 'HEAD') {
      if (response.body && !response.body.locked) {
        await response.body.cancel().catch(() => {});
      }
      res.end();
      return;
    }

    res.flushHeaders();
    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (res.destroyed || res.writableEnded) {
          await reader.cancel().catch(() => {});
          break;
        }
        if (value && value.byteLength > 0) {
          const canContinue = res.write(value);
          if (!canContinue) {
            const drained = await waitForDrainOrClose(res);
            if (!drained) {
              await reader.cancel().catch(() => {});
              break;
            }
          }
        }
      }
    } finally {
      reader.releaseLock();
      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    }
  } catch (error) {
    if (response.body && !response.body.locked) {
      await response.body.cancel().catch(() => {});
    }
    throw error;
  }
}

/**
 * Start a Node.js HTTP server exposing the MCP Streamable HTTP endpoint.
 */
export async function startHttpServer(options: StartHttpServerOptions = {}): Promise<RunningHttpServer> {
  const httpConfig = options.httpConfig ?? loadHttpConfig();
  const configuredSecrets = [
    httpConfig.authToken,
    httpConfig.metricsAuthToken,
    httpConfig.artifactHmacSecret,
    httpConfig.artifactHmacSecretPrevious,
    httpConfig.redisUrl,
    httpConfig.pgUrl,
  ];
  const logger = (
    options.logger ??
    createConsoleLogger({
      level: httpConfig.logLevel,
      format: httpConfig.logFormat,
      secrets: configuredSecrets,
    })
  ).withExtraSecrets(configuredSecrets);
  const skills = options.skills === null ? undefined : (options.skills ?? (await loadBuiltinSkills()));
  const baseConfig = options.config ?? loadConfig();
  const maxUpstreamTimeoutMs = Math.max(
    baseConfig.timeoutMs,
    baseConfig.inferenceTimeoutMs,
    baseConfig.ocrTimeoutMs,
    baseConfig.filesTimeoutMs,
    baseConfig.ttsTimeoutMs,
    baseConfig.asrTimeoutMs,
  );
  const maxBodyDeadlineMs = Math.min(
    MAX_TIMEOUT_MS,
    Math.max(httpConfig.bodyTimeoutMs * 10, maxUpstreamTimeoutMs),
  );

  const ownsExternalArtifactStore =
    options.artifactStore === undefined &&
    httpConfig.artifactsEnabled &&
    httpConfig.artifactStore !== 'memory';
  let resolvedArtifactStore = options.artifactStore;
  if (ownsExternalArtifactStore) {
    resolvedArtifactStore = createArtifactBackend(httpConfig, {
      onError: (backend, err) => {
        logger.warn('artifact.backend.error', { backend, error: err.message });
      },
    });
    try {
      await resolvedArtifactStore.init?.();
    } catch (error) {
      await resolvedArtifactStore.close().catch(() => {});
      throw error;
    }
  }

  let fallbackAuthority = `${formatHostForAuthority(httpConfig.host)}:${httpConfig.port}`;
  const handler = createHttpFetchHandler({
    ...options,
    config: baseConfig,
    httpConfig,
    logger,
    skills,
    artifactStore: resolvedArtifactStore,
    getBoundAuthority: () => fallbackAuthority,
  });

  let isShuttingDown = false;

  const server = http.createServer((req, res) => {
    const abortController = new AbortController();
    const onResponseClose = (): void => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    res.on('close', onResponseClose);

    void (async () => {
      let webRequest: Request | undefined;
      let clearBodyTimer: (() => void) | undefined;
      try {
        const built = buildWebRequest(
          req,
          fallbackAuthority,
          abortController.signal,
          httpConfig.bodyTimeoutMs,
          maxBodyDeadlineMs,
        );
        webRequest = built.request;
        clearBodyTimer = built.clearBodyTimer;
        const webResponse = await handler.fetch(webRequest);
        if (isShuttingDown && !res.headersSent) {
          res.setHeader('connection', 'close');
        }
        await writeWebResponse(req, res, webResponse);
      } catch (error) {
        if (error instanceof BadRequestError) {
          handler.metrics?.incHttpRejection('bad_request');
          const rawBadPath = req.url ?? '/';
          logger.warn('http.request.rejected', {
            reason: 'bad_request',
            method: (req.method ?? 'GET').toUpperCase(),
            path: rawBadPath.length > 256 ? `${rawBadPath.slice(0, 256)}...` : rawBadPath,
            status: 400,
          });
          if (!res.headersSent && !res.destroyed) {
            res.statusCode = 400;
            res.setHeader('content-type', 'application/json; charset=utf-8');
            res.setHeader('x-content-type-options', 'nosniff');
            res.setHeader('cache-control', 'no-store');
            res.end(JSON.stringify({ error: error.message }));
          } else if (!res.writableEnded && !res.destroyed) {
            res.end();
          }
          return;
        }
        const rawErr = error instanceof Error ? error : new Error(String(error));
        const clientKey = webRequest
          ? extractClientApiKey(webRequest.headers, {
              allowAuthorizationBearer: httpConfig.authToken === undefined,
            })
          : undefined;
        const sanitizedMessage = redactSecrets(rawErr.message, [
          ...configuredSecrets,
          clientKey,
        ]);
        const sanitizedErr =
          sanitizedMessage !== rawErr.message ? new Error(sanitizedMessage) : rawErr;
        logger
          .withExtraSecrets([...configuredSecrets, clientKey])
          .error('http.error', {
            method: (req.method ?? 'GET').toUpperCase(),
            path: parseRequestPathname(webRequest?.url ?? req.url ?? '/'),
            error: sanitizedErr.message,
          });
        options.onerror?.(sanitizedErr);
        if (!res.headersSent && !res.destroyed) {
          res.statusCode = 500;
          res.setHeader('content-type', 'application/json; charset=utf-8');
          res.setHeader('x-content-type-options', 'nosniff');
          res.setHeader('cache-control', 'no-store');
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              error: { code: -32603, message: 'Internal server error' },
              id: null,
            }),
          );
        } else if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
      } finally {
        clearBodyTimer?.();
        res.off('close', onResponseClose);
        if (webRequest && timedOutRequests.has(webRequest)) {
          const destroyReq = (): void => {
            res.off('finish', destroyReq);
            res.off('close', destroyReq);
            if (!req.destroyed) {
              req.destroy();
            }
          };
          if (res.writableFinished || res.destroyed) {
            destroyReq();
          } else {
            res.once('finish', destroyReq);
            res.once('close', destroyReq);
          }
        }
        if (isShuttingDown) {
          server.closeIdleConnections?.();
        }
      }
    })();
  });

  server.headersTimeout = httpConfig.headersTimeoutMs;
  server.keepAliveTimeout = Math.min(65_000, Math.max(1_000, httpConfig.headersTimeoutMs - 1_000));
  server.requestTimeout = Math.min(MAX_TIMEOUT_MS, maxUpstreamTimeoutMs + 30_000);
  server.maxHeadersCount = 100;

  const listenHost = stripIpv6Brackets(httpConfig.host);
  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = (): void => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(httpConfig.port, listenHost);
    });
  } catch (error) {
    await handler.close().catch(() => {});
    if (ownsExternalArtifactStore) {
      await resolvedArtifactStore?.close().catch(() => {});
    }
    throw error;
  }

  const address = server.address();
  const boundPort = typeof address === 'object' && address !== null ? address.port : httpConfig.port;
  fallbackAuthority = `${formatHostForAuthority(httpConfig.host)}:${boundPort}`;
  const url = formatHttpUrl(httpConfig.host, boundPort, httpConfig.path);
  const artifactsUrl = httpConfig.artifactsEnabled
    ? httpConfig.publicUrl
      ? `${httpConfig.publicUrl}/artifacts`
      : formatHttpUrl(httpConfig.host, boundPort, getArtifactsBasePath(httpConfig.path))
    : undefined;
  const metricsUrl = httpConfig.metricsEnabled
    ? formatHttpUrl(httpConfig.host, boundPort, httpConfig.metricsPath)
    : undefined;

  const shutdownGraceMs = options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
  let closePromise: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (closePromise) {
      return closePromise;
    }
    isShuttingDown = true;
    closePromise = (async () => {
      let serverCloseError: unknown;
      try {
        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const finish = (err?: Error): void => {
            if (settled) {
              return;
            }
            settled = true;
            clearTimeout(graceTimer);
            if (err) {
              reject(err);
            } else {
              resolve();
            }
          };

          const graceTimer = setTimeout(() => {
            server.closeAllConnections?.();
            finish();
          }, shutdownGraceMs);
          graceTimer.unref?.();

          server.close((err) => {
            finish(err);
          });
          server.closeIdleConnections?.();
        });
      } catch (error) {
        serverCloseError = error;
      } finally {
        await handler.close();
        if (ownsExternalArtifactStore) {
          await resolvedArtifactStore?.close();
        }
      }
      if (serverCloseError) {
        throw serverCloseError;
      }
    })();
    return closePromise;
  };

  return {
    server,
    url,
    artifactsUrl,
    metricsUrl,
    host: httpConfig.host,
    port: boundPort,
    path: httpConfig.path,
    metrics: handler.metrics,
    artifactStore: handler.artifactStore,
    skills,
    effectiveAllowedHosts: handler.effectiveAllowedHosts,
    effectiveAllowedOrigins: handler.effectiveAllowedOrigins,
    close,
  };
}
