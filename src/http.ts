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
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { DeepSeekClient, type DeepSeekClientOptions, type FetchLike } from './client.js';
import {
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
import { createServer, SERVER_NAME, SERVER_VERSION } from './server.js';

type NodeRequestInit = RequestInit & { duplex?: 'half' };

interface RequestContext {
  requestId: string;
  logger: ConsoleLogger;
}

export interface CreateHttpFetchHandlerOptions {
  config?: DeepSeekConfig;
  fetchImpl?: FetchLike;
  httpConfig?: HttpServerConfig;
  logger?: ConsoleLogger;
  onerror?: (error: Error) => void;
}

export interface HttpFetchHandler {
  fetch: (request: Request) => Promise<Response>;
  close: () => Promise<void>;
  mcpHandler: McpHttpHandler;
  effectiveAllowedHosts?: string[];
  effectiveAllowedOrigins?: string[];
}

export interface StartHttpServerOptions extends CreateHttpFetchHandlerOptions {}

export interface RunningHttpServer {
  server: http.Server;
  url: string;
  host: string;
  port: number;
  path: string;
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

/**
 * Create a Web-Standard fetch handler wrapping the MCP Streamable HTTP handler
 * with Host/Origin DNS rebinding validation, optional Bearer token auth,
 * per-request client DeepSeek API key forwarding (never using preset keys),
 * structured console logging, and a lightweight `/health` endpoint.
 */
export function createHttpFetchHandler(options: CreateHttpFetchHandlerOptions = {}): HttpFetchHandler {
  const baseConfig: DeepSeekConfig = {
    ...(options.config ?? loadConfig()),
    apiKey: undefined,
  };
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const httpConfig = options.httpConfig ?? loadHttpConfig();
  const hasStaticAuthToken = httpConfig.authToken !== undefined;
  const logger = (
    options.logger ??
    createConsoleLogger({
      level: httpConfig.logLevel,
      format: httpConfig.logFormat,
      secrets: [httpConfig.authToken],
    })
  ).withExtraSecrets([httpConfig.authToken]);

  const requestContexts = new WeakMap<Request, RequestContext>();
  const requestContextStorage = new AsyncLocalStorage<RequestContext>();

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
      return createServer({
        config: requestConfig,
        client: requestClient,
        onToolCall: (event) => {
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
        const sanitizedMessage = redactSecrets(error.message, [httpConfig.authToken]);
        const sanitizedError =
          sanitizedMessage !== error.message ? new Error(sanitizedMessage) : error;
        activeLogger.error('http.error', { error: sanitizedError.message });
        options.onerror?.(sanitizedError);
      },
    },
  );

  const fetch = async (request: Request): Promise<Response> => {
    const startedAt = performance.now();
    const requestId = resolveRequestId(request.headers);
    const requestApiKey = extractClientApiKey(request.headers, {
      allowAuthorizationBearer: !hasStaticAuthToken,
    });
    const reqLogger = logger.child({ request_id: requestId }).withExtraSecrets([requestApiKey]);
    const reqCtx: RequestContext = { requestId, logger: reqLogger };
    requestContexts.set(request, reqCtx);

    const pathname = parseRequestPathname(request.url);
    const method = request.method.toUpperCase();

    const logRejection = (
      reason: 'host' | 'origin' | 'auth' | 'not_found' | 'method_not_allowed',
      status: number,
    ): void => {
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

    const logCompletion = (status: number, isHealthRoute: boolean): void => {
      const fields: LogFields = {
        method,
        path: pathname,
        status,
        duration_ms: roundDurationMs(performance.now() - startedAt),
      };
      if (status >= 500) {
        reqLogger.error('http.request', fields);
      } else if (isHealthRoute) {
        reqLogger.debug('http.request', fields);
      } else {
        reqLogger.info('http.request', fields);
      }
    };

    if (effectiveAllowedHosts) {
      const hostRejection = hostHeaderValidationResponse(request, effectiveAllowedHosts);
      if (hostRejection) {
        logRejection('host', hostRejection.status);
        return hostRejection;
      }
    }

    if (effectiveAllowedOrigins) {
      const originRejection = originValidationResponse(request, effectiveAllowedOrigins);
      if (originRejection) {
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
        logCompletion(response.status, true);
        return response;
      }
      if (method === 'HEAD') {
        const response = new Response(null, {
          status: 200,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        });
        logCompletion(response.status, true);
        return response;
      }
      const response = jsonResponse({ error: 'Method Not Allowed' }, 405, { Allow: 'GET, HEAD' });
      logRejection('method_not_allowed', response.status);
      return response;
    }

    if (pathname !== httpConfig.path) {
      const response = jsonResponse({ error: 'Not Found' }, 404);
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
        logRejection('auth', response.status);
        return response;
      }
    }

    const response = await requestContextStorage.run(reqCtx, () => mcpHandler.fetch(request));
    logCompletion(response.status, false);
    return response;
  };

  return {
    fetch,
    close: () => mcpHandler.close(),
    mcpHandler,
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
  const logger = (
    options.logger ??
    createConsoleLogger({
      level: httpConfig.logLevel,
      format: httpConfig.logFormat,
      secrets: [httpConfig.authToken],
    })
  ).withExtraSecrets([httpConfig.authToken]);
  const handler = createHttpFetchHandler({ ...options, httpConfig, logger });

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
        const sanitizedMessage = redactSecrets(rawErr.message, [httpConfig.authToken, clientKey]);
        const sanitizedErr =
          sanitizedMessage !== rawErr.message ? new Error(sanitizedMessage) : rawErr;
        logger
          .withExtraSecrets([httpConfig.authToken, clientKey])
          .error('http.error', {
            method: (req.method ?? 'GET').toUpperCase(),
            path: parseRequestPathname(webRequest?.url ?? req.url ?? '/'),
            error: sanitizedErr.message,
          });
        options.onerror?.(sanitizedErr);
        if (!res.headersSent && !res.destroyed) {
          res.statusCode = 500;
          res.setHeader('content-type', 'application/json; charset=utf-8');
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
    host: httpConfig.host,
    port: boundPort,
    path: httpConfig.path,
    effectiveAllowedHosts: handler.effectiveAllowedHosts,
    effectiveAllowedOrigins: handler.effectiveAllowedOrigins,
    close,
  };
}
