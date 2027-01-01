// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import {
  createMcpHandler,
  hostHeaderValidationResponse,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  originValidationResponse,
  type McpHttpHandler,
} from '@modelcontextprotocol/server';
import type { SkillsExtension } from '@modelcontextprotocol/server/ext/skills';
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { ArtifactStore, hashOwnerApiKey } from './artifacts.js';
import { DeepSeekClient, type DeepSeekClientOptions, type FetchLike } from './client.js';
import {
  DEFAULT_HTTP_HEADERS_TIMEOUT_MS,
  isLoopbackHost,
  loadConfig,
  loadHttpConfig,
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
import { readStreamToBufferWithLimit } from './utils/files.js';
import type { RemoteFileFetcher } from './utils/remote-fetch.js';
import { ValidationError, sanitizeFilename } from './utils/validation.js';

type NodeRequestInit = RequestInit & { duplex?: 'half' };

interface RequestContext {
  requestId: string;
  logger: ConsoleLogger;
  apiKey?: string;
}

function withSecurityHeaders(response: Response): Response {
  const needsNoSniff = !response.headers.has('x-content-type-options');
  const needsNoStore = !response.headers.has('cache-control');
  if (!needsNoSniff && !needsNoStore) {
    return response;
  }
  const headers = new Headers(response.headers);
  if (needsNoSniff) {
    headers.set('x-content-type-options', 'nosniff');
  }
  if (needsNoStore) {
    headers.set('cache-control', 'no-store');
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export interface CreateHttpFetchHandlerOptions {
  config?: DeepSeekConfig;
  fetchImpl?: FetchLike;
  remoteFileFetcher?: RemoteFileFetcher;
  httpConfig?: HttpServerConfig;
  logger?: ConsoleLogger;
  metrics?: MetricsRegistry;
  artifactStore?: ArtifactStore;
  skills?: SkillsExtension | null;
  onerror?: (error: Error) => void;
}

export interface HttpFetchHandler {
  fetch: (request: Request) => Promise<Response>;
  close: () => Promise<void>;
  mcpHandler: McpHttpHandler;
  metrics?: MetricsRegistry;
  artifactStore?: ArtifactStore;
  effectiveAllowedHosts?: string[];
  effectiveAllowedOrigins?: string[];
}

export interface StartHttpServerOptions extends CreateHttpFetchHandlerOptions {}

export interface RunningHttpServer {
  server: http.Server;
  url: string;
  artifactsUrl?: string;
  metricsUrl?: string;
  host: string;
  port: number;
  path: string;
  metrics?: MetricsRegistry;
  artifactStore?: ArtifactStore;
  skills?: SkillsExtension;
  effectiveAllowedHosts?: string[];
  effectiveAllowedOrigins?: string[];
  close: () => Promise<void>;
}

function formatHostForAuthority(host: string): string {
  const trimmed = host.trim();
  if (trimmed.includes(':') && !trimmed.startsWith('[')) {
    return `[${trimmed}]`;
  }
  return trimmed;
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
  const encoded = encodeURIComponent(filename);
  return `attachment; filename="${asciiSafe || 'download.bin'}"; filename*=UTF-8''${encoded}`;
}

function getArtifactsBasePath(mcpPath: string): string {
  return mcpPath === '/' ? '/artifacts' : `${mcpPath}/artifacts`;
}

function resolveArtifactPublicBaseUrl(
  httpConfig: HttpServerConfig,
  loopback: boolean,
  requestUrl: string | undefined,
  artifactsBasePath: string,
): string | undefined {
  if (httpConfig.publicUrl) {
    return `${httpConfig.publicUrl}/artifacts`;
  }
  if (loopback && requestUrl) {
    try {
      const parsed = new URL(requestUrl);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return `${parsed.origin}${artifactsBasePath}`;
      }
    } catch {
      return undefined;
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

async function parseArtifactUpload(
  request: Request,
  maxItemBytes: number,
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
    const rawBody = await readStreamToBufferWithLimit(
      request.body,
      envelopeLimit,
      'Artifact upload',
    );
    const bodyView = new Uint8Array(
      rawBody.buffer as ArrayBuffer,
      rawBody.byteOffset,
      rawBody.byteLength,
    );
    let formData: FormData;
    try {
      const synthetic = new Response(bodyView, {
        headers: { 'content-type': contentType },
      });
      formData = await synthetic.formData();
    } catch (error) {
      throw new ValidationError(
        `Invalid multipart/form-data artifact upload: ${(error as Error).message}`,
      );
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
    const data = Buffer.from(await fileEntry.arrayBuffer());
    return { data, filename, mimeType };
  }

  if (contentLength !== undefined && contentLength > maxItemBytes) {
    throw new ValidationError(
      `Artifact upload size (${contentLength} bytes) exceeds maximum allowed (${maxItemBytes} bytes).`,
    );
  }
  const data = await readStreamToBufferWithLimit(request.body, maxItemBytes, 'Artifact upload');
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
  const hasStaticAuthToken = httpConfig.authToken !== undefined;
  const configuredSecrets = [httpConfig.authToken, httpConfig.metricsAuthToken];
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
  const ownsArtifactStore = options.artifactStore === undefined && httpConfig.artifactsEnabled;
  const artifactStore =
    options.artifactStore ??
    (httpConfig.artifactsEnabled
      ? new ArtifactStore({
          maxTotalBytes: httpConfig.artifactMaxTotalBytes,
          maxItemBytes: httpConfig.artifactMaxItemBytes,
          ttlMs: httpConfig.artifactTtlSeconds * 1000,
        })
      : undefined);
  const artifactsBasePath = getArtifactsBasePath(httpConfig.path);
  const skills = options.skills ?? undefined;

  const requestContexts = new WeakMap<Request, RequestContext>();
  const requestContextStorage = new AsyncLocalStorage<RequestContext>();
  let activeMcpRequests = 0;

  const clientOptions: DeepSeekClientOptions = {
    missingApiKeyMessage: hasStaticAuthToken
      ? 'DeepSeek API key is missing. Configure your DeepSeek API key in the "X-DeepSeek-API-Key" request header and retry.'
      : 'DeepSeek API key is missing. Configure your DeepSeek API key in the "Authorization: Bearer <DEEPSEEK_API_KEY>" or "X-DeepSeek-API-Key" request header and retry.',
    invalidApiKeyHint: 'Verify that the DeepSeek API key provided by the client is valid.',
  };

  const loopback = isLoopbackHost(httpConfig.host);
  const effectiveAllowedHosts = httpConfig.allowedHosts ?? (loopback ? localhostAllowedHostnames() : undefined);
  const effectiveAllowedOrigins = httpConfig.allowedOrigins ?? (loopback ? localhostAllowedOrigins() : undefined);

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
      const artifactOwnerKeyHash = requestApiKey ? hashOwnerApiKey(requestApiKey) : undefined;
      const artifactPublicBaseUrl = resolveArtifactPublicBaseUrl(
        httpConfig,
        loopback,
        ctx.requestInfo?.url,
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
        artifactBasePath: artifactStore ? artifactsBasePath : undefined,
        artifactPublicBaseUrl: artifactStore ? artifactPublicBaseUrl : undefined,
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
      logger: logger.toSdkLogger(),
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

  const handleFetch = async (request: Request): Promise<Response> => {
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
    try {
      if (effectiveAllowedHosts) {
        const hostRejection = hostHeaderValidationResponse(request, effectiveAllowedHosts);
        if (hostRejection) {
          outcomeRecorded = true;
          logRejection('host', hostRejection.status);
          return hostRejection;
        }
      }

      if (effectiveAllowedOrigins) {
        const originRejection = originValidationResponse(request, effectiveAllowedOrigins);
        if (originRejection) {
          outcomeRecorded = true;
          logRejection('origin', originRejection.status);
          return originRejection;
        }
      }

      if (httpConfig.path !== '/health' && pathname === '/health') {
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
          return response;
        }
        if (method === 'HEAD') {
          const response = new Response(null, {
            status: 200,
            headers: { 'content-type': 'application/json; charset=utf-8' },
          });
          outcomeRecorded = true;
          logCompletion(response.status, true);
          return response;
        }
        const response = jsonResponse({ error: 'Method Not Allowed' }, 405, { Allow: 'GET, HEAD' });
        outcomeRecorded = true;
        logRejection('method_not_allowed', response.status);
        return response;
      }

      if (httpConfig.metricsEnabled && pathname === httpConfig.metricsPath) {
        if (httpConfig.metricsAuthToken !== undefined) {
          const authorized = verifyStaticBearerToken(
            request.headers.get('authorization'),
            httpConfig.metricsAuthToken,
          );
          if (!authorized) {
            const response = jsonResponse({ error: 'Unauthorized' }, 401, {
              'WWW-Authenticate': 'Bearer',
            });
            outcomeRecorded = true;
            logRejection('metrics_auth', response.status);
            return response;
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
          return response;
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
          return response;
        }
        const response = jsonResponse({ error: 'Method Not Allowed' }, 405, { Allow: 'GET, HEAD' });
        outcomeRecorded = true;
        logRejection('method_not_allowed', response.status);
        return response;
      }

      const isArtifactsCollection = artifactStore !== undefined && pathname === artifactsBasePath;
      const isArtifactItem =
        artifactStore !== undefined && pathname.startsWith(`${artifactsBasePath}/`);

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
            return response;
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
          return response;
        }

        const ownerKeyHash = hashOwnerApiKey(requestApiKey);

        if (isArtifactsCollection) {
          if (method !== 'POST') {
            const response = jsonResponse({ error: 'Method Not Allowed' }, 405, { Allow: 'POST' });
            outcomeRecorded = true;
            logRejection('method_not_allowed', response.status);
            return response;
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
            return response;
          }

          activeMcpRequests += 1;
          try {
            const uploaded = await parseArtifactUpload(request, artifactStore.getMaxItemBytes());
            const meta = artifactStore.put({
              data: uploaded.data,
              filename: uploaded.filename,
              mimeType: uploaded.mimeType,
              ownerKeyHash,
            });
            const downloadPath = `${artifactsBasePath}/${meta.artifact_id}`;
            const publicBase = resolveArtifactPublicBaseUrl(
              httpConfig,
              loopback,
              request.url,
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
            return response;
          } catch (error) {
            if (error instanceof ValidationError) {
              const isTooLarge = /exceeds maximum allowed/i.test(error.message);
              const response = jsonResponse({ error: error.message }, isTooLarge ? 413 : 400);
              outcomeRecorded = true;
              logCompletion(response.status, false);
              return response;
            }
            if (error instanceof Error && /empty|0 bytes/i.test(error.message)) {
              const response = jsonResponse({ error: error.message }, 400);
              outcomeRecorded = true;
              logCompletion(response.status, false);
              return response;
            }
            throw error;
          } finally {
            activeMcpRequests -= 1;
          }
        }

        // Item endpoint: GET / HEAD / DELETE <artifactsBasePath>/<artifact_id>
        const rawSegment = pathname.slice(artifactsBasePath.length + 1);
        if (rawSegment.length === 0 || rawSegment.includes('/')) {
          const response = jsonResponse({ error: 'Not Found' }, 404);
          outcomeRecorded = true;
          logRejection('not_found', response.status);
          return response;
        }
        let artifactId: string;
        try {
          artifactId = decodeURIComponent(rawSegment);
        } catch {
          const response = jsonResponse({ error: 'Not Found' }, 404);
          outcomeRecorded = true;
          logRejection('not_found', response.status);
          return response;
        }

        if (method === 'GET' || method === 'HEAD') {
          const entry = artifactStore.get(artifactId, ownerKeyHash);
          if (!entry) {
            const response = jsonResponse({ error: 'Artifact not found or expired' }, 404);
            outcomeRecorded = true;
            logCompletion(response.status, false);
            return response;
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
          return response;
        }

        if (method === 'DELETE') {
          const deleted = artifactStore.delete(artifactId, ownerKeyHash);
          if (!deleted) {
            const response = jsonResponse({ error: 'Artifact not found or expired' }, 404);
            outcomeRecorded = true;
            logCompletion(response.status, false);
            return response;
          }
          const response = jsonResponse({ artifact_id: artifactId, deleted: true }, 200);
          outcomeRecorded = true;
          logCompletion(response.status, false);
          return response;
        }

        const response = jsonResponse({ error: 'Method Not Allowed' }, 405, {
          Allow: 'GET, HEAD, DELETE',
        });
        outcomeRecorded = true;
        logRejection('method_not_allowed', response.status);
        return response;
      }

      if (pathname !== httpConfig.path) {
        const response = jsonResponse({ error: 'Not Found' }, 404);
        outcomeRecorded = true;
        logRejection('not_found', response.status);
        return response;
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
          return response;
        }
      }

      if (
        httpConfig.maxConcurrentRequests > 0 &&
        activeMcpRequests >= httpConfig.maxConcurrentRequests
      ) {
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
        return response;
      }

      let slotReleased = false;
      const releaseSlot = (): void => {
        if (!slotReleased) {
          slotReleased = true;
          activeMcpRequests -= 1;
        }
      };
      activeMcpRequests += 1;
      try {
        const rawResponse = await requestContextStorage.run(reqCtx, () => mcpHandler.fetch(request));
        outcomeRecorded = true;
        logCompletion(rawResponse.status, false);
        if (!rawResponse.body) {
          releaseSlot();
          return rawResponse;
        }
        const reader = rawResponse.body.getReader();
        const trackedBody = new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const { done, value } = await reader.read();
              if (done) {
                releaseSlot();
                reader.releaseLock();
                controller.close();
                return;
              }
              controller.enqueue(value);
            } catch (err) {
              releaseSlot();
              reader.releaseLock();
              controller.error(err);
            }
          },
          async cancel(reason) {
            releaseSlot();
            try {
              await reader.cancel(reason);
            } finally {
              reader.releaseLock();
            }
          },
        });
        return new Response(trackedBody, {
          status: rawResponse.status,
          statusText: rawResponse.statusText,
          headers: rawResponse.headers,
        });
      } catch (error) {
        releaseSlot();
        throw error;
      }
    } catch (error) {
      if (!outcomeRecorded) {
        observeHttp(500);
      }
      throw error;
    } finally {
      metrics?.decHttpInFlight(route);
    }
  };

  const fetch = async (request: Request): Promise<Response> =>
    withSecurityHeaders(await handleFetch(request));

  return {
    fetch,
    close: async () => {
      try {
        await mcpHandler.close();
      } finally {
        if (ownsArtifactStore) {
          artifactStore?.close();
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
): Request {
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

  const rawPath = req.url ?? '/';
  const rawHost = req.headers.host;
  let url: string;
  try {
    url = new URL(rawPath, `http://${rawHost ?? fallbackAuthority}`).toString();
  } catch {
    try {
      url = new URL(rawPath, `http://${fallbackAuthority}`).toString();
    } catch {
      url = `http://${fallbackAuthority}/`;
    }
  }

  const method = (req.method ?? 'GET').toUpperCase();
  const init: NodeRequestInit = {
    method,
    headers,
    signal,
  };

  if (method !== 'GET' && method !== 'HEAD') {
    init.body = Readable.toWeb(req) as unknown as ReadableStream<Uint8Array>;
    init.duplex = 'half';
  }

  return new Request(url, init);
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
  if (res.writableEnded || res.destroyed) {
    if (response.body) {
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
    if (response.body) {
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
}

/**
 * Start a Node.js HTTP server exposing the MCP Streamable HTTP endpoint.
 */
export async function startHttpServer(options: StartHttpServerOptions = {}): Promise<RunningHttpServer> {
  const httpConfig = options.httpConfig ?? loadHttpConfig();
  const configuredSecrets = [httpConfig.authToken, httpConfig.metricsAuthToken];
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
  const handler = createHttpFetchHandler({ ...options, config: baseConfig, httpConfig, logger, skills });

  let fallbackAuthority = `${formatHostForAuthority(httpConfig.host)}:${httpConfig.port}`;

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
      try {
        webRequest = buildWebRequest(req, fallbackAuthority, abortController.signal);
        const webResponse = await handler.fetch(webRequest);
        await writeWebResponse(req, res, webResponse);
      } catch (error) {
        const rawErr = error instanceof Error ? error : new Error(String(error));
        const clientKey = webRequest
          ? extractClientApiKey(webRequest.headers, {
              allowAuthorizationBearer: httpConfig.authToken === undefined,
            })
          : undefined;
        const sanitizedMessage = redactSecrets(rawErr.message, [
          httpConfig.authToken,
          httpConfig.metricsAuthToken,
          clientKey,
        ]);
        const sanitizedErr =
          sanitizedMessage !== rawErr.message ? new Error(sanitizedMessage) : rawErr;
        logger
          .withExtraSecrets([httpConfig.authToken, httpConfig.metricsAuthToken, clientKey])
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
        res.off('close', onResponseClose);
      }
    })();
  });

  server.headersTimeout = DEFAULT_HTTP_HEADERS_TIMEOUT_MS;
  server.requestTimeout = maxUpstreamTimeoutMs + 30_000;
  server.maxHeadersCount = 100;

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
    server.listen(httpConfig.port, httpConfig.host);
  });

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

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) {
      return;
    }
    closed = true;
    await handler.close();
    await new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err) {
          reject(err);
          return;
        }
        resolve();
      });
      server.closeAllConnections?.();
    });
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
