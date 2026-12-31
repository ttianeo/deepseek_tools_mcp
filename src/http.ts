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
import { createServer, SERVER_NAME, SERVER_VERSION } from './server.js';

type NodeRequestInit = RequestInit & { duplex?: 'half' };

export interface CreateHttpFetchHandlerOptions {
  config?: DeepSeekConfig;
  fetchImpl?: FetchLike;
  httpConfig?: HttpServerConfig;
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
    return new URL(requestUrl).pathname;
  } catch {
    return '/';
  }
}

/**
 * Create a Web-Standard fetch handler wrapping the MCP Streamable HTTP handler
 * with Host/Origin DNS rebinding validation, optional Bearer token auth,
 * per-request client DeepSeek API key forwarding (never using preset keys),
 * and a lightweight `/health` endpoint.
 */
export function createHttpFetchHandler(options: CreateHttpFetchHandlerOptions = {}): HttpFetchHandler {
  const baseConfig: DeepSeekConfig = {
    ...(options.config ?? loadConfig()),
    apiKey: undefined,
  };
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const httpConfig = options.httpConfig ?? loadHttpConfig();
  const hasStaticAuthToken = httpConfig.authToken !== undefined;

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
      const requestConfig: DeepSeekConfig = {
        ...baseConfig,
        apiKey: requestApiKey,
      };
      const requestClient = new DeepSeekClient(requestConfig, fetchImpl, clientOptions);
      return createServer({ config: requestConfig, client: requestClient });
    },
    {
      maxRequestBodySize: httpConfig.maxBodyBytes,
      onerror: options.onerror,
    },
  );

  const fetch = async (request: Request): Promise<Response> => {
    if (effectiveAllowedHosts) {
      const hostRejection = hostHeaderValidationResponse(request, effectiveAllowedHosts);
      if (hostRejection) {
        return hostRejection;
      }
    }

    if (effectiveAllowedOrigins) {
      const originRejection = originValidationResponse(request, effectiveAllowedOrigins);
      if (originRejection) {
        return originRejection;
      }
    }

    const pathname = parseRequestPathname(request.url);
    const method = request.method.toUpperCase();

    if (httpConfig.path !== '/health' && pathname === '/health') {
      if (method === 'GET') {
        return jsonResponse(
          {
            status: 'ok',
            name: SERVER_NAME,
            version: SERVER_VERSION,
            transport: 'streamable-http',
          },
          200,
        );
      }
      if (method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        });
      }
      return jsonResponse({ error: 'Method Not Allowed' }, 405, { Allow: 'GET, HEAD' });
    }

    if (pathname !== httpConfig.path) {
      return jsonResponse({ error: 'Not Found' }, 404);
    }

    if (httpConfig.authToken !== undefined) {
      const authorized = verifyStaticBearerToken(request.headers.get('authorization'), httpConfig.authToken);
      if (!authorized) {
        return jsonResponse(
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
      }
    }

    return mcpHandler.fetch(request);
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
  const handler = createHttpFetchHandler({ ...options, httpConfig });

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
        const sanitizedErr =
          clientKey && rawErr.message.includes(clientKey)
            ? new Error(rawErr.message.replaceAll(clientKey, '[REDACTED]'))
            : rawErr;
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
