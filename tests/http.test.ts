import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_HTTP_ALLOW_INSECURE_NON_LOOPBACK,
  DEFAULT_HTTP_ALLOW_REMOTE_FILE_URLS,
  DEFAULT_HTTP_ARTIFACT_MAX_ITEM_BYTES,
  DEFAULT_HTTP_ARTIFACT_MAX_TOTAL_BYTES,
  DEFAULT_HTTP_ARTIFACT_TTL_SECONDS,
  DEFAULT_HTTP_ARTIFACTS_ENABLED,
  DEFAULT_HTTP_BODY_TIMEOUT_MS,
  DEFAULT_HTTP_HEADERS_TIMEOUT_MS,
  DEFAULT_HTTP_HOST,
  DEFAULT_HTTP_LOG_FORMAT,
  DEFAULT_HTTP_LOG_LEVEL,
  DEFAULT_HTTP_MAX_BODY_BYTES,
  DEFAULT_HTTP_MAX_CONCURRENT_REQUESTS,
  DEFAULT_HTTP_MAX_TTS_BYTES,
  DEFAULT_HTTP_METRICS_ENABLED,
  DEFAULT_HTTP_METRICS_PATH,
  DEFAULT_HTTP_PATH,
  DEFAULT_HTTP_PORT,
  MAX_ARTIFACT_TTL_SECONDS,
  MAX_TIMEOUT_MS,
  isLoopbackHost,
  loadConfig,
  loadHttpConfig,
  loadTransportMode,
  parseCliArgs,
} from '../src/config.js';
import { createHttpFetchHandler, extractClientApiKey, startHttpServer } from '../src/http.js';
import { createConsoleLogger } from '../src/logger.js';
import { PROMETHEUS_CONTENT_TYPE } from '../src/metrics.js';
import { EXPECTED_BUILTIN_SKILL_NAMES } from '../src/skills.js';
import { resolveBinaryBlobInput, resolveBinaryInput } from '../src/utils/files.js';

const DIST_ENTRY = path.resolve(import.meta.dirname, '..', 'dist', 'index.js');

const EXPECTED_TOOL_NAMES = [
  'deepseek_asr',
  'deepseek_create_chat_completion',
  'deepseek_create_completion',
  'deepseek_create_file',
  'deepseek_create_message',
  'deepseek_create_response',
  'deepseek_delete_file',
  'deepseek_fetch',
  'deepseek_get_user_balance',
  'deepseek_list_files',
  'deepseek_list_models',
  'deepseek_ocr',
  'deepseek_retrieve_file',
  'deepseek_search',
  'deepseek_tts',
];

function rawHttpRequest(options: {
  port: number;
  host?: string;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: options.host ?? '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

describe('transport and HTTP config parsing', () => {
  it('parses CLI flags and shorthand options', () => {
    expect(parseCliArgs([])).toEqual({ help: false });
    expect(parseCliArgs(['--http'])).toEqual({ help: false, transport: 'http' });
    expect(parseCliArgs(['--stdio'])).toEqual({ help: false, transport: 'stdio' });
    expect(parseCliArgs(['-h'])).toEqual({ help: true });
    expect(
      parseCliArgs([
        '--transport=streamable-http',
        '--host',
        '0.0.0.0',
        '--port=8080',
        '--path',
        'api/mcp/',
        '--log-level',
        'DEBUG',
        '--log-format=json',
        '--no-metrics',
        '--metrics-path',
        'prom/metrics/',
      ]),
    ).toEqual({
      help: false,
      transport: 'http',
      host: '0.0.0.0',
      port: 8080,
      path: '/api/mcp',
      logLevel: 'debug',
      logFormat: 'json',
      metricsEnabled: false,
      metricsPath: '/prom/metrics',
    });
    expect(
      parseCliArgs([
        '--log-level=silent',
        '--log-format',
        'text',
        '--metrics',
        '--metrics-path=/telemetry',
        '--public-url=https://mcp.example.com/deepseek-tools/',
        '--no-artifacts',
      ]),
    ).toEqual({
      help: false,
      logLevel: 'silent',
      logFormat: 'text',
      metricsEnabled: true,
      metricsPath: '/telemetry',
      publicUrl: 'https://mcp.example.com/deepseek-tools',
      artifactsEnabled: false,
    });
    expect(parseCliArgs(['--artifacts'])).toEqual({ help: false, artifactsEnabled: true });
  });

  it('rejects invalid CLI arguments', () => {
    expect(() => parseCliArgs(['--unknown'])).toThrow(/Unknown CLI option/);
    expect(() => parseCliArgs(['--transport'])).toThrow(/Missing value for --transport/);
    expect(() => parseCliArgs(['--transport', 'ws'])).toThrow(/Invalid --transport/);
    expect(() => parseCliArgs(['--port', '70000'])).toThrow(/Invalid --port/);
    expect(() => parseCliArgs(['--port', '-1'])).toThrow(/Missing value for --port/);
    expect(() => parseCliArgs(['--path', '/mcp?foo=bar'])).toThrow(/Invalid --path/);
    expect(() => parseCliArgs(['--log-level'])).toThrow(/Missing value for --log-level/);
    expect(() => parseCliArgs(['--log-level', 'verbose'])).toThrow(/Invalid --log-level/);
    expect(() => parseCliArgs(['--log-format'])).toThrow(/Missing value for --log-format/);
    expect(() => parseCliArgs(['--log-format', 'yaml'])).toThrow(/Invalid --log-format/);
    expect(() => parseCliArgs(['--metrics-path'])).toThrow(/Missing value for --metrics-path/);
    expect(() => parseCliArgs(['--metrics-path', '/metrics?a=1'])).toThrow(/Invalid --metrics-path/);
    expect(() => parseCliArgs(['--public-url', 'ftp://example.com'])).toThrow(/Invalid --public-url/);
    expect(() => parseCliArgs(['--public-url', 'https://user:pass@example.com/mcp'])).toThrow(
      /Invalid --public-url/,
    );
  });

  it('loads transport and HTTP defaults from env with CLI overrides', () => {
    expect(loadTransportMode({})).toBe('stdio');
    expect(loadTransportMode({ MCP_TRANSPORT: 'streamable-http' })).toBe('http');
    expect(loadTransportMode({ MCP_TRANSPORT: 'http' }, { transport: 'stdio' })).toBe('stdio');

    const defaults = loadHttpConfig({});
    expect(defaults).toEqual({
      host: DEFAULT_HTTP_HOST,
      port: DEFAULT_HTTP_PORT,
      path: DEFAULT_HTTP_PATH,
      publicUrl: undefined,
      allowedHosts: undefined,
      allowedOrigins: undefined,
      authToken: undefined,
      allowInsecureNonLoopback: DEFAULT_HTTP_ALLOW_INSECURE_NON_LOOPBACK,
      maxBodyBytes: DEFAULT_HTTP_MAX_BODY_BYTES,
      headersTimeoutMs: DEFAULT_HTTP_HEADERS_TIMEOUT_MS,
      bodyTimeoutMs: DEFAULT_HTTP_BODY_TIMEOUT_MS,
      maxTtsBytes: DEFAULT_HTTP_MAX_TTS_BYTES,
      maxConcurrentRequests: DEFAULT_HTTP_MAX_CONCURRENT_REQUESTS,
      artifactsEnabled: DEFAULT_HTTP_ARTIFACTS_ENABLED,
      artifactStore: 'memory',
      artifactHmacSecret: undefined,
      artifactHmacSecretPrevious: undefined,
      artifactTtlSeconds: DEFAULT_HTTP_ARTIFACT_TTL_SECONDS,
      artifactMaxTotalBytes: DEFAULT_HTTP_ARTIFACT_MAX_TOTAL_BYTES,
      artifactMaxOwnerBytes: undefined,
      artifactMaxItemBytes: DEFAULT_HTTP_ARTIFACT_MAX_ITEM_BYTES,
      artifactChunkBytes: 4 * 1024 * 1024,
      artifactCacheMaxItemBytes: 4 * 1024 * 1024,
      artifactSweepIntervalMs: 30_000,
      redisUrl: undefined,
      redisKeyPrefix: 'deepseek-mcp:art:',
      pgUrl: undefined,
      pgSchema: 'public',
      pgTablePrefix: 'deepseek_mcp_',
      pgUnlogged: true,
      pgAutoMigrate: true,
      pgPoolMax: 10,
      allowRemoteFileUrls: DEFAULT_HTTP_ALLOW_REMOTE_FILE_URLS,
      logLevel: DEFAULT_HTTP_LOG_LEVEL,
      logFormat: DEFAULT_HTTP_LOG_FORMAT,
      metricsEnabled: DEFAULT_HTTP_METRICS_ENABLED,
      metricsPath: DEFAULT_HTTP_METRICS_PATH,
      metricsAuthToken: undefined,
    });

    const configured = loadHttpConfig(
      {
        MCP_HTTP_HOST: '0.0.0.0',
        MCP_HTTP_PORT: '9000',
        MCP_HTTP_PATH: '/custom/mcp/',
        MCP_HTTP_PUBLIC_URL: 'https://mcp.example.com/deepseek-tools/',
        MCP_HTTP_ALLOWED_HOSTS: 'mcp.example.com, localhost ',
        MCP_HTTP_ALLOWED_ORIGINS: 'app.example.com',
        MCP_HTTP_AUTH_TOKEN: '  secret-token  ',
        MCP_HTTP_ALLOW_INSECURE_NON_LOOPBACK: 'true',
        MCP_HTTP_MAX_BODY_BYTES: '16777216',
        MCP_HTTP_HEADERS_TIMEOUT_MS: '70000',
        MCP_HTTP_BODY_TIMEOUT_MS: '15000',
        MCP_HTTP_MAX_TTS_BYTES: '8388608',
        MCP_HTTP_MAX_CONCURRENT_REQUESTS: '32',
        MCP_HTTP_ARTIFACTS_ENABLED: '0',
        MCP_HTTP_ARTIFACT_TTL_SECONDS: '120',
        MCP_HTTP_ARTIFACT_MAX_TOTAL_BYTES: '1048576',
        MCP_HTTP_ARTIFACT_MAX_OWNER_BYTES: '262144',
        MCP_HTTP_ARTIFACT_MAX_ITEM_BYTES: '524288',
        MCP_HTTP_ALLOW_REMOTE_FILE_URLS: 'false',
        MCP_HTTP_LOG_LEVEL: 'warn',
        MCP_HTTP_LOG_FORMAT: 'json',
        MCP_HTTP_METRICS_ENABLED: '0',
        MCP_HTTP_METRICS_PATH: '/internal/metrics/',
        MCP_HTTP_METRICS_AUTH_TOKEN: '  scrape-secret  ',
      },
      { port: 9001, logLevel: 'debug', metricsEnabled: true, artifactsEnabled: true },
    );

    expect(configured).toEqual({
      host: '0.0.0.0',
      port: 9001,
      path: '/custom/mcp',
      publicUrl: 'https://mcp.example.com/deepseek-tools',
      allowedHosts: ['mcp.example.com', 'localhost'],
      allowedOrigins: ['app.example.com'],
      authToken: 'secret-token',
      allowInsecureNonLoopback: true,
      maxBodyBytes: 16_777_216,
      headersTimeoutMs: 70_000,
      bodyTimeoutMs: 15_000,
      maxTtsBytes: 8_388_608,
      maxConcurrentRequests: 32,
      artifactsEnabled: true,
      artifactStore: 'memory',
      artifactHmacSecret: undefined,
      artifactHmacSecretPrevious: undefined,
      artifactTtlSeconds: 120,
      artifactMaxTotalBytes: 1_048_576,
      artifactMaxOwnerBytes: 262_144,
      artifactMaxItemBytes: 524_288,
      artifactChunkBytes: 4 * 1024 * 1024,
      artifactCacheMaxItemBytes: 4 * 1024 * 1024,
      artifactSweepIntervalMs: 30_000,
      redisUrl: undefined,
      redisKeyPrefix: 'deepseek-mcp:art:',
      pgUrl: undefined,
      pgSchema: 'public',
      pgTablePrefix: 'deepseek_mcp_',
      pgUnlogged: true,
      pgAutoMigrate: true,
      pgPoolMax: 10,
      allowRemoteFileUrls: false,
      logLevel: 'debug',
      logFormat: 'json',
      metricsEnabled: true,
      metricsPath: '/internal/metrics',
      metricsAuthToken: 'scrape-secret',
    });

    expect(() =>
      loadHttpConfig({ MCP_HTTP_BODY_TIMEOUT_MS: String(MAX_TIMEOUT_MS + 1) }),
    ).toThrow(/MCP_HTTP_BODY_TIMEOUT_MS/);
    expect(() =>
      loadHttpConfig({ MCP_HTTP_HEADERS_TIMEOUT_MS: String(MAX_TIMEOUT_MS + 1) }),
    ).toThrow(/MCP_HTTP_HEADERS_TIMEOUT_MS/);
    expect(() =>
      loadHttpConfig({ MCP_HTTP_ARTIFACT_TTL_SECONDS: String(MAX_ARTIFACT_TTL_SECONDS + 1) }),
    ).toThrow(/MCP_HTTP_ARTIFACT_TTL_SECONDS/);
    expect(() => loadHttpConfig({ MCP_HTTP_ARTIFACT_MAX_OWNER_BYTES: '0' })).toThrow(
      /MCP_HTTP_ARTIFACT_MAX_OWNER_BYTES/,
    );

    expect(() =>
      loadHttpConfig({ MCP_HTTP_PATH: '/mcp', MCP_HTTP_METRICS_PATH: '/mcp/artifacts' }),
    ).toThrow(/must not collide with artifacts path/);

    expect(loadHttpConfig({ MCP_HTTP_MAX_CONCURRENT_REQUESTS: '0' }).maxConcurrentRequests).toBe(0);
    expect(() => loadHttpConfig({ MCP_HTTP_MAX_TTS_BYTES: '0' })).toThrow(/MCP_HTTP_MAX_TTS_BYTES/);
    expect(() => loadHttpConfig({ MCP_HTTP_MAX_CONCURRENT_REQUESTS: '-1' })).toThrow(
      /MCP_HTTP_MAX_CONCURRENT_REQUESTS/,
    );

    expect(loadHttpConfig({ MCP_HTTP_METRICS_ENABLED: 'false' }).metricsEnabled).toBe(false);
    expect(loadHttpConfig({ MCP_HTTP_METRICS_ENABLED: '1' }).metricsEnabled).toBe(true);
    expect(() => loadHttpConfig({ MCP_HTTP_LOG_LEVEL: 'trace' })).toThrow(/MCP_HTTP_LOG_LEVEL/);
    expect(() => loadHttpConfig({ MCP_HTTP_LOG_FORMAT: 'xml' })).toThrow(/MCP_HTTP_LOG_FORMAT/);
    expect(() => loadHttpConfig({ MCP_HTTP_METRICS_ENABLED: 'yes' })).toThrow(/MCP_HTTP_METRICS_ENABLED/);

    // Route collision validation when metrics are enabled
    expect(() =>
      loadHttpConfig({ MCP_HTTP_PATH: '/mcp', MCP_HTTP_METRICS_PATH: '/mcp' }),
    ).toThrow(/must not collide with MCP path/);
    expect(() =>
      loadHttpConfig({ MCP_HTTP_METRICS_PATH: '/health' }),
    ).toThrow(/must not collide with health endpoint/);

    // Collisions are ignored when metrics are disabled
    expect(
      loadHttpConfig({
        MCP_HTTP_METRICS_ENABLED: 'false',
        MCP_HTTP_PATH: '/mcp',
        MCP_HTTP_METRICS_PATH: '/mcp',
      }).metricsEnabled,
    ).toBe(false);
    expect(
      loadHttpConfig({
        MCP_HTTP_METRICS_ENABLED: 'false',
        MCP_HTTP_METRICS_PATH: '/health',
      }).metricsEnabled,
    ).toBe(false);
  });

  it('detects loopback hosts accurately', () => {
    expect(isLoopbackHost('127.0.0.1')).toBe(true);
    expect(isLoopbackHost('localhost')).toBe(true);
    expect(isLoopbackHost('LOCALHOST')).toBe(true);
    expect(isLoopbackHost('::1')).toBe(true);
    expect(isLoopbackHost('[::1]')).toBe(true);
    expect(isLoopbackHost('127.0.1.1')).toBe(true);
    expect(isLoopbackHost('0.0.0.0')).toBe(false);
    expect(isLoopbackHost('192.168.1.10')).toBe(false);
    expect(isLoopbackHost('example.com')).toBe(false);
  });

  it('extracts client DeepSeek API keys from request headers safely', () => {
    expect(extractClientApiKey(new Headers({ Authorization: 'Bearer sk-bearer-key' }))).toBe('sk-bearer-key');
    expect(extractClientApiKey(new Headers({ 'X-DeepSeek-API-Key': 'sk-header-key' }))).toBe('sk-header-key');
    expect(
      extractClientApiKey(
        new Headers({
          Authorization: 'Bearer sk-bearer-key',
          'X-DeepSeek-API-Key': 'sk-header-key',
        }),
      ),
    ).toBe('sk-header-key');
    expect(
      extractClientApiKey(new Headers({ Authorization: 'Bearer sk-gateway-token' }), {
        allowAuthorizationBearer: false,
      }),
    ).toBeUndefined();
    expect(
      extractClientApiKey(
        new Headers({
          Authorization: 'Bearer sk-gateway-token',
          'X-DeepSeek-API-Key': 'sk-user-key',
        }),
        { allowAuthorizationBearer: false },
      ),
    ).toBe('sk-user-key');
    expect(extractClientApiKey(new Headers({ Authorization: 'Basic dXNlcjpwYXNz' }))).toBeUndefined();
    expect(extractClientApiKey(new Headers({ Authorization: 'Bearer   ' }))).toBeUndefined();
    expect(extractClientApiKey(new Headers({ 'X-DeepSeek-API-Key': 'sk-bad key' }))).toBeUndefined();
  });
});

describe('Streamable HTTP server integration', () => {
  it('ignores preset DEEPSEEK_API_KEY and forwards each client-provided key per request', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
      if (auth === 'Bearer sk-invalid-client-key') {
        return new Response(
          JSON.stringify({ error: { message: 'Authentication Fails: sk-invalid-client-key' } }),
          { status: 401, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          object: 'list',
          data: [{ id: 'deepseek-flash', object: 'model', owned_by: 'deepseek' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    // Even when the server config contains a preset apiKey, HTTP mode must never use it.
    const config = loadConfig({ DEEPSEEK_API_KEY: 'sk-server-preset-must-not-be-used' });

    const running = await startHttpServer({
      config,
      fetchImpl: fetchMock,
      httpConfig: loadHttpConfig({ MCP_HTTP_PORT: '0' }),
    });

    const clientNoKey = new Client({ name: 'client-no-key', version: '1.0.0' });
    const clientBearer = new Client({ name: 'client-bearer', version: '1.0.0' });
    const clientHeader = new Client({ name: 'client-header', version: '1.0.0' });
    const clientInvalid = new Client({ name: 'client-invalid', version: '1.0.0' });

    try {
      // 1. Client without key can inspect tools/list, but tool calls fail without calling upstream.
      await clientNoKey.connect(new StreamableHTTPClientTransport(new URL(running.url)));
      const { tools } = await clientNoKey.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual(EXPECTED_TOOL_NAMES);

      const searchTool = tools.find((t) => t.name === 'deepseek_search');
      const queryProp = (searchTool?.inputSchema.properties as Record<string, { description?: string }> | undefined)
        ?.query;
      expect(queryProp?.description).toContain('Search query');

      const missingKeyRes = await clientNoKey.callTool({ name: 'deepseek_list_models', arguments: {} });
      expect(missingKeyRes.isError).toBe(true);
      expect((missingKeyRes.content as Array<{ text: string }>)[0]?.text).toContain('Authorization: Bearer');
      expect((missingKeyRes.content as Array<{ text: string }>)[0]?.text).toContain('X-DeepSeek-API-Key');
      expect(fetchMock).not.toHaveBeenCalled();

      // 2. Client passing DeepSeek API key via Authorization: Bearer forwards its own key.
      await clientBearer.connect(
        new StreamableHTTPClientTransport(new URL(running.url), {
          requestInit: { headers: { Authorization: 'Bearer sk-client-bearer-key' } },
        }),
      );
      const bearerRes = await clientBearer.callTool({ name: 'deepseek_list_models', arguments: {} });
      expect(bearerRes.isError).toBeUndefined();
      expect(bearerRes.structuredContent).toEqual({
        object: 'list',
        data: [{ id: 'deepseek-flash', object: 'model', owned_by: 'deepseek' }],
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect((fetchMock.mock.calls[0]![1]?.headers as Record<string, string>).Authorization).toBe(
        'Bearer sk-client-bearer-key',
      );

      // 3. Client passing DeepSeek API key via X-DeepSeek-API-Key forwards its own key.
      await clientHeader.connect(
        new StreamableHTTPClientTransport(new URL(running.url), {
          requestInit: { headers: { 'X-DeepSeek-API-Key': 'sk-client-header-key' } },
        }),
      );
      const headerRes = await clientHeader.callTool({ name: 'deepseek_list_models', arguments: {} });
      expect(headerRes.isError).toBeUndefined();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect((fetchMock.mock.calls[1]![1]?.headers as Record<string, string>).Authorization).toBe(
        'Bearer sk-client-header-key',
      );

      // 4. Upstream 401 redacts the client key and hints about the client-provided key.
      await clientInvalid.connect(
        new StreamableHTTPClientTransport(new URL(running.url), {
          requestInit: { headers: { Authorization: 'Bearer sk-invalid-client-key' } },
        }),
      );
      const invalidKeyRes = await clientInvalid.callTool({ name: 'deepseek_list_models', arguments: {} });
      expect(invalidKeyRes.isError).toBe(true);
      const errText = (invalidKeyRes.content as Array<{ text: string }>)[0]?.text ?? '';
      expect(errText).toContain('[REDACTED]');
      expect(errText).not.toContain('sk-invalid-client-key');
      expect(errText).toContain('provided by the client');

      // 5. Invalid arguments still return isError cleanly.
      const invalidArgsRes = await clientBearer.callTool({
        name: 'deepseek_search',
        arguments: { type: 'text', count: 999 },
      });
      expect(invalidArgsRes.isError).toBe(true);
    } finally {
      await Promise.all([
        clientNoKey.close(),
        clientBearer.close(),
        clientHeader.close(),
        clientInvalid.close(),
      ]);
      await running.close();
    }
  });

  it('supports 2025-era stateless Streamable HTTP JSON-RPC requests with client key forwarding', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ object: 'list', data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const running = await startHttpServer({
      config: loadConfig({ DEEPSEEK_API_KEY: 'sk-preset-ignored' }),
      fetchImpl: fetchMock,
      httpConfig: loadHttpConfig({ MCP_HTTP_PORT: '0' }),
    });

    try {
      const initRes = await fetch(running.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'legacy-http-client', version: '1.0.0' },
          },
        }),
      });
      expect(initRes.status).toBe(200);
      const initBody = await initRes.text();
      expect(initBody).toContain('deepseek-tools-mcp');

      const listRes = await fetch(running.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2025-06-18',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/list',
          params: {},
        }),
      });
      expect(listRes.status).toBe(200);
      const listBody = await listRes.text();
      expect(listBody).toContain('deepseek_list_models');
      expect(listBody).toContain('deepseek_ocr');

      const callRes = await fetch(running.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2025-06-18',
          authorization: 'Bearer sk-legacy-client-key',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'deepseek_list_models', arguments: {} },
        }),
      });
      expect(callRes.status).toBe(200);
      await callRes.text();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect((fetchMock.mock.calls[0]![1]?.headers as Record<string, string>).Authorization).toBe(
        'Bearer sk-legacy-client-key',
      );
    } finally {
      await running.close();
    }
  });

  it('exposes /health, rejects unknown routes, and enforces Host/Origin DNS rebinding protection', async () => {
    const running = await startHttpServer({
      config: loadConfig({}),
      httpConfig: loadHttpConfig({ MCP_HTTP_PORT: '0' }),
    });

    try {
      // Health endpoint
      const healthRes = await fetch(`http://127.0.0.1:${running.port}/health`);
      expect(healthRes.status).toBe(200);
      const healthJson = (await healthRes.json()) as { status: string; transport: string };
      expect(healthJson.status).toBe('ok');
      expect(healthJson.transport).toBe('streamable-http');

      // Method not allowed on /health
      const healthPost = await fetch(`http://127.0.0.1:${running.port}/health`, { method: 'POST' });
      expect(healthPost.status).toBe(405);
      expect(healthPost.headers.get('allow')).toContain('GET');

      // Unknown path
      const notFound = await fetch(`http://127.0.0.1:${running.port}/unknown`);
      expect(notFound.status).toBe(404);

      // DNS rebinding Host rejection
      const badHost = await rawHttpRequest({
        port: running.port,
        method: 'POST',
        path: '/mcp',
        headers: {
          Host: 'evil.example:3000',
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
      expect(badHost.status).toBe(403);

      // DNS rebinding Origin rejection
      const badOrigin = await rawHttpRequest({
        port: running.port,
        method: 'POST',
        path: '/mcp',
        headers: {
          Host: `127.0.0.1:${running.port}`,
          Origin: 'https://evil.example',
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
      expect(badOrigin.status).toBe(403);
    } finally {
      await running.close();
    }
  });

  it('enforces MCP_HTTP_AUTH_TOKEN without leaking it upstream and requires X-DeepSeek-API-Key', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ object: 'list', data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const running = await startHttpServer({
      config: loadConfig({ DEEPSEEK_API_KEY: 'sk-preset-ignored' }),
      fetchImpl: fetchMock,
      httpConfig: loadHttpConfig({
        MCP_HTTP_PORT: '0',
        MCP_HTTP_AUTH_TOKEN: 'top-secret-gateway-token',
        MCP_HTTP_MAX_BODY_BYTES: '256',
      }),
    });

    try {
      // Missing auth header -> 401
      const unauth = await fetch(running.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(unauth.status).toBe(401);
      expect(unauth.headers.get('www-authenticate')).toBe('Bearer');

      // Wrong token -> 401
      const wrongAuth = await fetch(running.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer wrong-token',
        },
        body: '{}',
      });
      expect(wrongAuth.status).toBe(401);

      // Oversized body with valid token -> 413
      const oversized = await fetch(running.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: 'Bearer top-secret-gateway-token',
        },
        body: JSON.stringify({ padding: 'x'.repeat(512) }),
      });
      expect(oversized.status).toBe(413);

      // Valid gateway token alone must NOT be forwarded as DeepSeek API key.
      const gatewayOnlyClient = new Client({ name: 'gateway-only', version: '1.0.0' });
      try {
        await gatewayOnlyClient.connect(
          new StreamableHTTPClientTransport(new URL(running.url), {
            requestInit: {
              headers: { Authorization: 'Bearer top-secret-gateway-token' },
            },
          }),
        );
        const { tools } = await gatewayOnlyClient.listTools();
        expect(tools.length).toBe(15);

        const missingDsKey = await gatewayOnlyClient.callTool({ name: 'deepseek_list_models', arguments: {} });
        expect(missingDsKey.isError).toBe(true);
        expect((missingDsKey.content as Array<{ text: string }>)[0]?.text).toContain('X-DeepSeek-API-Key');
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        await gatewayOnlyClient.close();
      }

      // Gateway token + X-DeepSeek-API-Key forwards only the client's DeepSeek API key.
      const fullClient = new Client({ name: 'gateway-plus-ds-key', version: '1.0.0' });
      try {
        await fullClient.connect(
          new StreamableHTTPClientTransport(new URL(running.url), {
            requestInit: {
              headers: {
                Authorization: 'Bearer top-secret-gateway-token',
                'X-DeepSeek-API-Key': 'sk-end-user-deepseek-key',
              },
            },
          }),
        );
        const res = await fullClient.callTool({ name: 'deepseek_list_models', arguments: {} });
        expect(res.isError).toBeUndefined();
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect((fetchMock.mock.calls[0]![1]?.headers as Record<string, string>).Authorization).toBe(
          'Bearer sk-end-user-deepseek-key',
        );
      } finally {
        await fullClient.close();
      }
    } finally {
      await running.close();
    }
  });

  it('starts via CLI binary with --transport http --port 0 and prints help with --help', async () => {
    // --help exits 0 with usage info
    const helpOutput = await new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [DIST_ENTRY, '--help'], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.on('error', reject);
      child.on('exit', (code) => resolve({ code, stdout }));
    });
    expect(helpOutput.code).toBe(0);
    expect(helpOutput.stdout).toContain('--transport');
    expect(helpOutput.stdout).toContain('--log-level');
    expect(helpOutput.stdout).toContain('--log-format');
    expect(helpOutput.stdout).toContain('MCP_HTTP_LOG_LEVEL');
    expect(helpOutput.stdout).toContain('MCP_HTTP_LOG_FORMAT');
    expect(helpOutput.stdout).toContain('--metrics');
    expect(helpOutput.stdout).toContain('--no-metrics');
    expect(helpOutput.stdout).toContain('--metrics-path');
    expect(helpOutput.stdout).toContain('MCP_HTTP_METRICS_ENABLED');
    expect(helpOutput.stdout).toContain('MCP_HTTP_METRICS_PATH');
    expect(helpOutput.stdout).toContain('MCP_HTTP_METRICS_AUTH_TOKEN');
    expect(helpOutput.stdout).toContain('MCP_HTTP_MAX_TTS_BYTES');
    expect(helpOutput.stdout).toContain('MCP_HTTP_MAX_CONCURRENT_REQUESTS');
    expect(helpOutput.stdout).toContain('DEEPSEEK_TIMEOUT_MS');
    expect(helpOutput.stdout).toContain('DEEPSEEK_INFERENCE_TIMEOUT_MS');
    expect(helpOutput.stdout).toContain('DEEPSEEK_FILES_TIMEOUT_MS');
    expect(helpOutput.stdout).toContain('DEEPSEEK_OCR_TIMEOUT_MS');
    expect(helpOutput.stdout).toContain('DEEPSEEK_TTS_TIMEOUT_MS');
    expect(helpOutput.stdout).toContain('DEEPSEEK_ASR_TIMEOUT_MS');
    expect(helpOutput.stdout).toContain('DEEPSEEK_TTS_OUTPUT_DIR');
    expect(helpOutput.stdout).toContain('DEEPSEEK_TTS_MAX_INLINE_BYTES');
    expect(helpOutput.stdout).toContain('X-DeepSeek-API-Key');

    // Start real CLI process in HTTP mode on ephemeral port
    const child = spawn(process.execPath, [DIST_ENTRY, '--transport', 'http', '--port', '0'], {
      env: { PATH: process.env.PATH ?? '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    try {
      const listeningUrl = await new Promise<string>((resolve, reject) => {
        let stderr = '';
        const timeout = setTimeout(() => {
          reject(new Error(`Timed out waiting for HTTP server startup. stderr: ${stderr}`));
        }, 10_000);

        child.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8');
          const match = /listening on (http:\/\/[^\s]+)/.exec(stderr);
          if (match?.[1]) {
            clearTimeout(timeout);
            resolve(match[1]);
          }
        });
        child.once('error', (err) => {
          clearTimeout(timeout);
          reject(err);
        });
        child.once('exit', (code) => {
          clearTimeout(timeout);
          reject(new Error(`Process exited early with code ${code}. stderr: ${stderr}`));
        });
      });

      const client = new Client({ name: 'cli-http-test', version: '1.0.0' });
      const transport = new StreamableHTTPClientTransport(new URL(listeningUrl));
      try {
        await client.connect(transport);
        const { tools } = await client.listTools();
        expect(tools.map((t) => t.name).sort()).toEqual(EXPECTED_TOOL_NAMES);

        const skillsClient = new SkillsClient(client);
        expect(skillsClient.supported).toBe(true);
        const { skills, invalid } = await skillsClient.list();
        expect(invalid).toEqual([]);
        expect(skills.map((s) => s.frontmatter.name)).toEqual([...EXPECTED_BUILTIN_SKILL_NAMES]);
      } finally {
        await client.close();
      }
    } finally {
      child.kill();
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.killed) {
          child.once('exit', () => resolve());
          setTimeout(resolve, 1_000);
        } else {
          resolve();
        }
      });
    }
  });

  it('emits correlated HTTP, MCP tool, and upstream DeepSeek logs with secret redaction and /health debug filtering', async () => {
    const gatewayToken = 'gw-super-secret-token';
    const clientApiKey = 'sk-client-secret-for-logs';
    const badClientKey = 'sk-bad-client-secret-echoed';

    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
      const urlStr = typeof input === 'string' ? input : input.toString();
      if (auth === `Bearer ${badClientKey}`) {
        return new Response(
          JSON.stringify({
            error: { message: `Invalid key ${badClientKey}`, code: 'invalid_api_key' },
          }),
          { status: 401, headers: { 'content-type': 'application/json' } },
        );
      }
      if (urlStr.includes('/files/file-api-999')) {
        return new Response(
          JSON.stringify({
            id: 'file-api-999',
            object: 'file',
            bytes: 128,
            created_at: 1_700_000_000,
            filename: 'doc.txt',
            purpose: 'user_data',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ object: 'list', data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    // 1. Info level: /health GET is suppressed, rejections and tool calls are logged.
    const infoLines: string[] = [];
    const infoLogger = createConsoleLogger({
      level: 'info',
      format: 'json',
      stream: {
        write(chunk: string) {
          infoLines.push(chunk);
          return true;
        },
      },
      secrets: [gatewayToken],
    });

    const runningInfo = await startHttpServer({
      config: loadConfig({ DEEPSEEK_API_KEY: 'sk-preset-secret-ignored' }),
      fetchImpl: fetchMock,
      httpConfig: loadHttpConfig({
        MCP_HTTP_PORT: '0',
        MCP_HTTP_AUTH_TOKEN: gatewayToken,
        MCP_HTTP_LOG_LEVEL: 'info',
        MCP_HTTP_LOG_FORMAT: 'json',
      }),
      logger: infoLogger,
    });

    try {
      const healthRes = await fetch(`http://127.0.0.1:${runningInfo.port}/health`);
      expect(healthRes.status).toBe(200);
      expect(infoLines).toHaveLength(0);

      const notFoundRes = await fetch(`http://127.0.0.1:${runningInfo.port}/nope`);
      expect(notFoundRes.status).toBe(404);

      const unauthRes = await fetch(runningInfo.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(unauthRes.status).toBe(401);

      const badHostRes = await rawHttpRequest({
        port: runningInfo.port,
        method: 'POST',
        path: '/mcp',
        headers: { Host: 'evil.example:3000', 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(badHostRes.status).toBe(403);

      const parsedInfo = infoLines.map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(parsedInfo).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            level: 'info',
            event: 'http.request.rejected',
            reason: 'not_found',
            status: 404,
            path: '/nope',
          }),
          expect.objectContaining({
            level: 'warn',
            event: 'http.request.rejected',
            reason: 'auth',
            status: 401,
            path: '/mcp',
          }),
          expect.objectContaining({
            level: 'warn',
            event: 'http.request.rejected',
            reason: 'host',
            status: 403,
            path: '/mcp',
          }),
        ]),
      );
    } finally {
      await runningInfo.close();
    }

    // 2. Debug level: /health, http.request, mcp.tool.call, and deepseek.api.call all correlate via request_id.
    const debugLines: string[] = [];
    const debugLogger = createConsoleLogger({
      level: 'debug',
      format: 'json',
      stream: {
        write(chunk: string) {
          debugLines.push(chunk);
          return true;
        },
      },
      secrets: [gatewayToken],
    });

    const runningDebug = await startHttpServer({
      config: loadConfig({ DEEPSEEK_API_KEY: 'sk-preset-secret-ignored' }),
      fetchImpl: fetchMock,
      httpConfig: loadHttpConfig({
        MCP_HTTP_PORT: '0',
        MCP_HTTP_AUTH_TOKEN: gatewayToken,
        MCP_HTTP_LOG_LEVEL: 'debug',
        MCP_HTTP_LOG_FORMAT: 'json',
      }),
      logger: debugLogger,
    });

    try {
      // /health logged at debug
      const healthRes = await fetch(`http://127.0.0.1:${runningDebug.port}/health`, {
        headers: { 'x-request-id': 'health-req-01' },
      });
      expect(healthRes.status).toBe(200);

      // Successful tool call with custom X-Request-Id and normalized /files/:file_id upstream path
      const okCallRes = await fetch(runningDebug.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2025-06-18',
          authorization: `Bearer ${gatewayToken}`,
          'x-deepseek-api-key': clientApiKey,
          'x-request-id': 'trace-ok-123',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'deepseek_retrieve_file', arguments: { file_id: 'file-api-999' } },
        }),
      });
      expect(okCallRes.status).toBe(200);
      await okCallRes.text();

      // Failing tool call where upstream echoes client secret
      const errCallRes = await fetch(runningDebug.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2025-06-18',
          authorization: `Bearer ${gatewayToken}`,
          'x-deepseek-api-key': badClientKey,
          'x-request-id': 'invalid request id with spaces',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'deepseek_list_models', arguments: {} },
        }),
      });
      expect(errCallRes.status).toBe(200);
      await errCallRes.text();

      const rawOutput = debugLines.join('');
      expect(rawOutput).not.toContain(gatewayToken);
      expect(rawOutput).not.toContain(clientApiKey);
      expect(rawOutput).not.toContain(badClientKey);
      expect(rawOutput).not.toContain('sk-preset-secret-ignored');

      const records = debugLines.map((line) => JSON.parse(line) as Record<string, unknown>);

      // /health at debug
      expect(records).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            level: 'debug',
            event: 'http.request',
            path: '/health',
            status: 200,
            request_id: 'health-req-01',
          }),
        ]),
      );

      // Correlated ok tool call
      const okRecords = records.filter((r) => r.request_id === 'trace-ok-123');
      expect(okRecords).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            level: 'debug',
            event: 'deepseek.api.call',
            method: 'GET',
            path: '/files/:file_id',
            status: 200,
            outcome: 'ok',
          }),
          expect.objectContaining({
            level: 'info',
            event: 'mcp.tool.call',
            tool: 'deepseek_retrieve_file',
            outcome: 'ok',
          }),
          expect.objectContaining({
            level: 'info',
            event: 'http.request',
            method: 'POST',
            path: '/mcp',
            status: 200,
          }),
        ]),
      );

      // Correlated error tool call with generated 8-char hex request_id
      const errToolRecord = records.find(
        (r) => r.event === 'mcp.tool.call' && r.tool === 'deepseek_list_models',
      );
      expect(errToolRecord).toBeDefined();
      expect(errToolRecord?.level).toBe('warn');
      expect(errToolRecord?.outcome).toBe('error');
      expect(String(errToolRecord?.error)).toContain('[REDACTED]');
      expect(String(errToolRecord?.request_id)).toMatch(/^[0-9a-f]{8}$/);

      const errUpstreamRecord = records.find(
        (r) => r.event === 'deepseek.api.call' && r.request_id === errToolRecord?.request_id,
      );
      expect(errUpstreamRecord).toMatchObject({
        level: 'warn',
        method: 'GET',
        path: '/models',
        status: 401,
        outcome: 'http_error',
        retryable: false,
        error_code: 'invalid_api_key',
      });
    } finally {
      await runningDebug.close();
    }
  });

  it('supports CLI --log-format json and --log-level silent', async () => {
    // 1. CLI --log-format json
    const jsonChild = spawn(
      process.execPath,
      [DIST_ENTRY, '--http', '--port', '0', '--log-format', 'json'],
      {
        env: { PATH: process.env.PATH ?? '' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    try {
      const { listeningUrl, startLine } = await new Promise<{
        listeningUrl: string;
        startLine: string;
      }>((resolve, reject) => {
        let stderr = '';
        const timeout = setTimeout(() => {
          reject(new Error(`Timed out waiting for JSON startup log. stderr: ${stderr}`));
        }, 10_000);

        jsonChild.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8');
          const lines = stderr.split('\n').filter((line) => line.trim().length > 0);
          for (const line of lines) {
            try {
              const parsed = JSON.parse(line) as { event?: string; url?: string; message?: string };
              if (parsed.event === 'server.start' && parsed.url) {
                clearTimeout(timeout);
                resolve({ listeningUrl: parsed.url, startLine: line });
                return;
              }
            } catch {
              // Wait for complete line
            }
          }
        });
        jsonChild.once('error', (err) => {
          clearTimeout(timeout);
          reject(err);
        });
        jsonChild.once('exit', (code) => {
          clearTimeout(timeout);
          reject(new Error(`JSON CLI exited early with code ${code}. stderr: ${stderr}`));
        });
      });

      const startRecord = JSON.parse(startLine) as Record<string, unknown>;
      expect(startRecord.level).toBe('info');
      expect(startRecord.event).toBe('server.start');
      expect(String(startRecord.message)).toContain(`listening on ${listeningUrl}`);
      expect(startRecord.log_format).toBe('json');
      expect(startRecord.skills_count).toBe(EXPECTED_BUILTIN_SKILL_NAMES.length);

      const notFoundRes = await fetch(new URL('/missing', listeningUrl));
      expect(notFoundRes.status).toBe(404);
    } finally {
      jsonChild.kill();
      await new Promise<void>((resolve) => {
        jsonChild.once('exit', () => resolve());
        setTimeout(resolve, 1_000);
      });
    }

    // 2. CLI --log-level silent produces zero stderr output while serving requests
    const freePort = await new Promise<number>((resolve, reject) => {
      const probe = net.createServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const addr = probe.address();
        const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
        probe.close((err) => {
          if (err) {
            reject(err);
          } else {
            resolve(port);
          }
        });
      });
    });

    const silentChild = spawn(
      process.execPath,
      [DIST_ENTRY, '--http', '--port', String(freePort), '--log-level', 'silent'],
      {
        env: { PATH: process.env.PATH ?? '' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    let silentStderr = '';
    silentChild.stderr.on('data', (chunk: Buffer) => {
      silentStderr += chunk.toString('utf8');
    });

    try {
      const healthUrl = `http://127.0.0.1:${freePort}/health`;
      let healthOk = false;
      for (let attempt = 0; attempt < 40; attempt += 1) {
        try {
          const res = await fetch(healthUrl);
          if (res.status === 200) {
            healthOk = true;
            break;
          }
        } catch {
          // Server still starting
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(healthOk).toBe(true);

      const notFoundRes = await fetch(`http://127.0.0.1:${freePort}/missing`);
      expect(notFoundRes.status).toBe(404);
      expect(silentStderr).toBe('');
    } finally {
      silentChild.kill();
      await new Promise<void>((resolve) => {
        silentChild.once('exit', () => resolve());
        setTimeout(resolve, 1_000);
      });
    }
  });

  it('exposes Prometheus /metrics, tracks HTTP/tool/upstream/rejection metrics, and enforces auth & disable options', async () => {
    let releaseSlowTool: (() => void) | undefined;
    let slowToolStartedResolve: (() => void) | undefined;
    const slowToolStarted = new Promise<void>((resolve) => {
      slowToolStartedResolve = resolve;
    });

    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
      const urlStr = typeof input === 'string' ? input : input.toString();

      if (auth === 'Bearer sk-timeout-key') {
        const err = new Error('The operation timed out');
        err.name = 'TimeoutError';
        throw err;
      }
      if (auth === 'Bearer sk-bad-key') {
        return new Response(
          JSON.stringify({ error: { message: 'Authentication failed', code: 'invalid_api_key' } }),
          { status: 401, headers: { 'content-type': 'application/json' } },
        );
      }
      if (urlStr.includes('/files/file-api-42')) {
        return new Response(
          JSON.stringify({
            id: 'file-api-42',
            object: 'file',
            bytes: 64,
            created_at: 1_700_000_000,
            filename: 'notes.txt',
            purpose: 'user_data',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (urlStr.includes('/user/balance')) {
        slowToolStartedResolve?.();
        await new Promise<void>((resolve) => {
          releaseSlowTool = resolve;
        });
        return new Response(
          JSON.stringify({
            is_available: true,
            balance_infos: [
              { currency: 'USD', total_balance: '10.00', granted_balance: '0.00', topped_up_balance: '10.00' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ object: 'list', data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    // 1. MCP_HTTP_AUTH_TOKEN set, MCP_HTTP_METRICS_AUTH_TOKEN unset -> /metrics stays unauthenticated
    const gatewayToken = 'gw-mcp-only-token';
    const infoLogs: string[] = [];
    const infoLogger = createConsoleLogger({
      level: 'info',
      format: 'json',
      stream: {
        write(chunk: string) {
          infoLogs.push(chunk);
          return true;
        },
      },
      secrets: [gatewayToken],
    });

    const running = await startHttpServer({
      config: loadConfig({}),
      fetchImpl: fetchMock,
      httpConfig: loadHttpConfig({
        MCP_HTTP_PORT: '0',
        MCP_HTTP_AUTH_TOKEN: gatewayToken,
        MCP_HTTP_LOG_LEVEL: 'info',
        MCP_HTTP_LOG_FORMAT: 'json',
      }),
      logger: infoLogger,
    });

    try {
      expect(running.metrics).toBeDefined();
      expect(running.metricsUrl).toBe(`http://127.0.0.1:${running.port}/metrics`);

      // GET /health, HEAD /health, POST /health (405)
      expect((await fetch(`http://127.0.0.1:${running.port}/health`)).status).toBe(200);
      expect((await fetch(`http://127.0.0.1:${running.port}/health`, { method: 'HEAD' })).status).toBe(200);
      expect((await fetch(`http://127.0.0.1:${running.port}/health`, { method: 'POST' })).status).toBe(405);

      // HEAD /metrics and POST /metrics (405)
      const headMetrics = await fetch(running.metricsUrl!, { method: 'HEAD' });
      expect(headMetrics.status).toBe(200);
      expect(headMetrics.headers.get('content-type')).toBe(PROMETHEUS_CONTENT_TYPE);
      expect(headMetrics.headers.get('cache-control')).toBe('no-store');
      expect(await headMetrics.text()).toBe('');

      const postMetrics = await fetch(running.metricsUrl!, { method: 'POST' });
      expect(postMetrics.status).toBe(405);
      expect(postMetrics.headers.get('allow')).toBe('GET, HEAD');

      // Unknown path -> 404 (normalized to route="unmatched")
      expect((await fetch(`http://127.0.0.1:${running.port}/random-card-12345`)).status).toBe(404);

      // Host & Origin rejections on /metrics
      const badHostMetrics = await rawHttpRequest({
        port: running.port,
        method: 'GET',
        path: '/metrics',
        headers: { Host: 'evil.example:3000' },
      });
      expect(badHostMetrics.status).toBe(403);

      const badOriginMetrics = await rawHttpRequest({
        port: running.port,
        method: 'GET',
        path: '/metrics',
        headers: { Host: `127.0.0.1:${running.port}`, Origin: 'https://evil.example' },
      });
      expect(badOriginMetrics.status).toBe(403);

      // Unauthorized /mcp -> 401
      const unauthMcp = await fetch(running.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(unauthMcp.status).toBe(401);

      // Valid MCP requests: tools/list, successful retrieve_file (/files/:file_id), 401 error, timeout error
      const mcpPost = (id: number, method: string, params: Record<string, unknown>, apiKey?: string) =>
        fetch(running.url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'mcp-protocol-version': '2025-06-18',
            authorization: `Bearer ${gatewayToken}`,
            ...(apiKey ? { 'x-deepseek-api-key': apiKey } : {}),
          },
          body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        });

      const listRes = await mcpPost(1, 'tools/list', {});
      expect(listRes.status).toBe(200);
      await listRes.text();

      const okToolRes = await mcpPost(
        2,
        'tools/call',
        { name: 'deepseek_retrieve_file', arguments: { file_id: 'file-api-42' } },
        'sk-valid-key',
      );
      expect(okToolRes.status).toBe(200);
      await okToolRes.text();

      const errToolRes = await mcpPost(
        3,
        'tools/call',
        { name: 'deepseek_list_models', arguments: {} },
        'sk-bad-key',
      );
      expect(errToolRes.status).toBe(200);
      await errToolRes.text();

      const timeoutToolRes = await mcpPost(
        4,
        'tools/call',
        { name: 'deepseek_list_models', arguments: {} },
        'sk-timeout-key',
      );
      expect(timeoutToolRes.status).toBe(200);
      await timeoutToolRes.text();

      // Verify in-flight tool gauge increments during active call and decrements in finally
      const slowCallPromise = mcpPost(
        5,
        'tools/call',
        { name: 'deepseek_get_user_balance', arguments: {} },
        'sk-valid-key',
      );
      await slowToolStarted;
      const inFlightScrape = await (await fetch(running.metricsUrl!)).text();
      expect(inFlightScrape).toContain('deepseek_mcp_tool_calls_in_flight{tool="deepseek_get_user_balance"} 1');
      releaseSlowTool?.();
      const slowRes = await slowCallPromise;
      expect(slowRes.status).toBe(200);
      await slowRes.text();

      // Scrape GET /metrics without Authorization (must succeed despite MCP_HTTP_AUTH_TOKEN)
      const metricsRes = await fetch(running.metricsUrl!);
      expect(metricsRes.status).toBe(200);
      expect(metricsRes.headers.get('content-type')).toBe(PROMETHEUS_CONTENT_TYPE);
      expect(metricsRes.headers.get('cache-control')).toBe('no-store');
      const body = await metricsRes.text();

      // HTTP counters & histograms (no cardinality leak from /random-card-12345)
      expect(body).not.toContain('random-card-12345');
      expect(body).toContain('deepseek_mcp_http_requests_total{method="GET",route="health",status="200"} 1');
      expect(body).toContain('deepseek_mcp_http_requests_total{method="HEAD",route="health",status="200"} 1');
      expect(body).toContain('deepseek_mcp_http_requests_total{method="GET",route="unmatched",status="404"} 1');
      expect(body).toContain('deepseek_mcp_http_requests_total{method="POST",route="mcp",status="401"} 1');
      expect(body).toContain('deepseek_mcp_http_requests_total{method="POST",route="mcp",status="200"} 5');
      expect(body).toContain('deepseek_mcp_http_request_duration_seconds_count{method="POST",route="mcp"} 6');

      // Rejection counters
      expect(body).toContain('deepseek_mcp_http_rejections_total{reason="host"} 1');
      expect(body).toContain('deepseek_mcp_http_rejections_total{reason="origin"} 1');
      expect(body).toContain('deepseek_mcp_http_rejections_total{reason="auth"} 1');
      expect(body).toContain('deepseek_mcp_http_rejections_total{reason="not_found"} 1');
      expect(body).toContain('deepseek_mcp_http_rejections_total{reason="method_not_allowed"} 2');

      // Tool counters, histograms, and in-flight reset
      expect(body).toContain('deepseek_mcp_tool_calls_total{tool="deepseek_retrieve_file",outcome="ok"} 1');
      expect(body).toContain('deepseek_mcp_tool_calls_total{tool="deepseek_get_user_balance",outcome="ok"} 1');
      expect(body).toContain('deepseek_mcp_tool_calls_total{tool="deepseek_list_models",outcome="error"} 2');
      expect(body).toContain('deepseek_mcp_tool_call_duration_seconds_count{tool="deepseek_list_models"} 2');
      expect(body).toContain('deepseek_mcp_tool_calls_in_flight{tool="deepseek_get_user_balance"} 0');

      // Upstream DeepSeek counters (normalized /files/:file_id, 401 http_error, and timeout with status="none")
      expect(body).not.toContain('file-api-42');
      expect(body).toContain(
        'deepseek_mcp_upstream_requests_total{method="GET",endpoint="/files/:file_id",status="200",outcome="ok"} 1',
      );
      expect(body).toContain(
        'deepseek_mcp_upstream_requests_total{method="GET",endpoint="/models",status="401",outcome="http_error"} 1',
      );
      expect(body).toContain(
        'deepseek_mcp_upstream_requests_total{method="GET",endpoint="/models",status="none",outcome="timeout"} 1',
      );
      expect(body).toContain(
        'deepseek_mcp_upstream_request_duration_seconds_count{method="GET",endpoint="/models"} 2',
      );

      // Build info & process metrics
      expect(body).toContain('deepseek_mcp_build_info{');
      expect(body).toContain('deepseek_mcp_process_uptime_seconds ');
      expect(body).toContain('deepseek_mcp_process_resident_memory_bytes ');
      expect(body).toContain('deepseek_mcp_nodejs_eventloop_lag_seconds ');

      // /metrics 200 scrapes are debug-only and do not appear in info logs
      const infoRecords = infoLogs.map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(infoRecords.some((r) => r.event === 'http.request' && r.path === '/metrics')).toBe(false);
    } finally {
      await running.close();
    }

    // 2. Dedicated MCP_HTTP_METRICS_AUTH_TOKEN + custom metrics path + log redaction
    const metricsToken = 'prom-dedicated-scrape-token';
    const debugLogs: string[] = [];
    const debugLogger = createConsoleLogger({
      level: 'debug',
      format: 'json',
      stream: {
        write(chunk: string) {
          debugLogs.push(chunk);
          return true;
        },
      },
    });

    const protectedRunning = await startHttpServer({
      config: loadConfig({}),
      httpConfig: loadHttpConfig({
        MCP_HTTP_PORT: '0',
        MCP_HTTP_AUTH_TOKEN: gatewayToken,
        MCP_HTTP_METRICS_PATH: '/prom',
        MCP_HTTP_METRICS_AUTH_TOKEN: metricsToken,
        MCP_HTTP_LOG_LEVEL: 'debug',
        MCP_HTTP_LOG_FORMAT: 'json',
      }),
      logger: debugLogger,
    });

    try {
      expect(protectedRunning.metricsUrl).toBe(`http://127.0.0.1:${protectedRunning.port}/prom`);

      // Default /metrics returns 404 when custom path is configured
      expect((await fetch(`http://127.0.0.1:${protectedRunning.port}/metrics`)).status).toBe(404);

      // Missing token -> 401 + WWW-Authenticate: Bearer
      const noToken = await fetch(protectedRunning.metricsUrl!);
      expect(noToken.status).toBe(401);
      expect(noToken.headers.get('www-authenticate')).toBe('Bearer');

      // MCP gateway token is rejected for metrics endpoint -> 401
      const wrongToken = await fetch(protectedRunning.metricsUrl!, {
        headers: { Authorization: `Bearer ${gatewayToken}` },
      });
      expect(wrongToken.status).toBe(401);

      // Valid dedicated metrics token -> 200 with metrics_auth rejection count == 2
      const okScrape = await fetch(protectedRunning.metricsUrl!, {
        headers: { Authorization: `Bearer ${metricsToken}` },
      });
      expect(okScrape.status).toBe(200);
      const protectedBody = await okScrape.text();
      expect(protectedBody).toContain('deepseek_mcp_http_rejections_total{reason="metrics_auth"} 2');

      // Debug logs record /prom scrape and never leak metricsAuthToken or gatewayToken
      const rawDebugLogs = debugLogs.join('');
      expect(rawDebugLogs).not.toContain(metricsToken);
      expect(rawDebugLogs).not.toContain(gatewayToken);
      const parsedDebug = debugLogs.map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(parsedDebug).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            level: 'warn',
            event: 'http.request.rejected',
            reason: 'metrics_auth',
            status: 401,
            path: '/prom',
          }),
          expect.objectContaining({
            level: 'debug',
            event: 'http.request',
            path: '/prom',
            status: 200,
          }),
        ]),
      );
    } finally {
      await protectedRunning.close();
    }

    // 3. Disabled metrics (MCP_HTTP_METRICS_ENABLED=false) -> 404 on /metrics
    const disabledRunning = await startHttpServer({
      config: loadConfig({}),
      httpConfig: loadHttpConfig({
        MCP_HTTP_PORT: '0',
        MCP_HTTP_METRICS_ENABLED: 'false',
      }),
    });

    try {
      expect(disabledRunning.metrics).toBeUndefined();
      expect(disabledRunning.metricsUrl).toBeUndefined();
      const res = await fetch(`http://127.0.0.1:${disabledRunning.port}/metrics`);
      expect(res.status).toBe(404);
    } finally {
      await disabledRunning.close();
    }
  });

  it('supports CLI --no-metrics and logs metrics_url when enabled', async () => {
    // 1. Default enabled via CLI logs metrics_url and serves /metrics
    const enabledChild = spawn(
      process.execPath,
      [DIST_ENTRY, '--http', '--port', '0', '--log-format', 'json'],
      {
        env: { PATH: process.env.PATH ?? '' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    try {
      const startRecord = await new Promise<Record<string, unknown>>((resolve, reject) => {
        let stderr = '';
        const timeout = setTimeout(() => {
          reject(new Error(`Timed out waiting for CLI startup. stderr: ${stderr}`));
        }, 10_000);
        enabledChild.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8');
          for (const line of stderr.split('\n').filter((l) => l.trim().length > 0)) {
            try {
              const parsed = JSON.parse(line) as Record<string, unknown>;
              if (parsed.event === 'server.start') {
                clearTimeout(timeout);
                resolve(parsed);
                return;
              }
            } catch {
              // Wait for full JSON line
            }
          }
        });
        enabledChild.once('error', (err) => {
          clearTimeout(timeout);
          reject(err);
        });
        enabledChild.once('exit', (code) => {
          clearTimeout(timeout);
          reject(new Error(`CLI exited early with code ${code}. stderr: ${stderr}`));
        });
      });

      expect(typeof startRecord.metrics_url).toBe('string');
      const metricsRes = await fetch(String(startRecord.metrics_url));
      expect(metricsRes.status).toBe(200);
      expect(metricsRes.headers.get('content-type')).toBe(PROMETHEUS_CONTENT_TYPE);
      expect(await metricsRes.text()).toContain('deepseek_mcp_build_info');
    } finally {
      enabledChild.kill();
      await new Promise<void>((resolve) => {
        enabledChild.once('exit', () => resolve());
        setTimeout(resolve, 1_000);
      });
    }

    // 2. CLI --no-metrics omits metrics_url and returns 404 on /metrics
    const disabledChild = spawn(
      process.execPath,
      [DIST_ENTRY, '--http', '--port', '0', '--no-metrics', '--log-format', 'json'],
      {
        env: { PATH: process.env.PATH ?? '' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    try {
      const startRecord = await new Promise<Record<string, unknown>>((resolve, reject) => {
        let stderr = '';
        const timeout = setTimeout(() => {
          reject(new Error(`Timed out waiting for --no-metrics startup. stderr: ${stderr}`));
        }, 10_000);
        disabledChild.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8');
          for (const line of stderr.split('\n').filter((l) => l.trim().length > 0)) {
            try {
              const parsed = JSON.parse(line) as Record<string, unknown>;
              if (parsed.event === 'server.start') {
                clearTimeout(timeout);
                resolve(parsed);
                return;
              }
            } catch {
              // Wait for full JSON line
            }
          }
        });
        disabledChild.once('error', (err) => {
          clearTimeout(timeout);
          reject(err);
        });
        disabledChild.once('exit', (code) => {
          clearTimeout(timeout);
          reject(new Error(`--no-metrics CLI exited early with code ${code}. stderr: ${stderr}`));
        });
      });

      expect(startRecord.metrics_url).toBeUndefined();
      const metricsRes = await fetch(new URL('/metrics', String(startRecord.url)));
      expect(metricsRes.status).toBe(404);
    } finally {
      disabledChild.kill();
      await new Promise<void>((resolve) => {
        disabledChild.once('exit', () => resolve());
        setTimeout(resolve, 1_000);
      });
    }
  });

  it('disables local path parameters in HTTP mode and rejects attempts without touching disk or upstream', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ds-http-hardening-'));
    const secretFile = path.join(tempDir, 'secret.txt');
    const ttsOutFile = path.join(tempDir, 'should-not-exist.wav');
    await fs.writeFile(secretFile, 'TOP_SECRET_DATA', 'utf8');

    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      if (urlStr.includes('/files')) {
        return new Response(
          JSON.stringify({
            id: 'file-api-http-1',
            object: 'file',
            bytes: 5,
            created_at: 1_700_000_000,
            filename: 'hello.txt',
            purpose: 'user_data',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (urlStr.includes('/v1/tools/ocr')) {
        return new Response(
          JSON.stringify({
            id: 'ocr-http-1',
            object: 'ocr.result',
            created: 1_700_000_000,
            purpose: 'text_recognition',
            page_count: 1,
            pages: [{ index: 0, text: 'hello', finish_reason: 'stop' }],
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (urlStr.includes('/v1/tools/asr')) {
        return new Response(
          JSON.stringify({ request_id: 'asr-http-1', text: 'hi', duration_ms: 500 }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ type: 'image_to_image', results: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const running = await startHttpServer({
      config: loadConfig({ DEEPSEEK_TTS_OUTPUT_DIR: path.join(tempDir, 'tts-dir') }),
      fetchImpl: fetchMock,
      httpConfig: loadHttpConfig({ MCP_HTTP_PORT: '0' }),
    });
    const client = new Client({ name: 'hardening-client', version: '1.0.0' });

    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(running.url), {
          requestInit: { headers: { Authorization: 'Bearer sk-http-client' } },
        }),
      );

      // 1. Schemas exposed in tools/list must omit local filesystem path fields.
      const { tools } = await client.listTools();
      const byName = new Map(tools.map((t) => [t.name, t]));
      const props = (name: string) =>
        Object.keys(
          (byName.get(name)?.inputSchema.properties as Record<string, unknown> | undefined) ?? {},
        );

      expect(props('deepseek_create_file')).not.toContain('file_path');
      expect(props('deepseek_ocr')).not.toContain('file_path');
      expect(props('deepseek_asr')).not.toContain('file_path');
      expect(props('deepseek_search')).not.toContain('image_path');
      expect(props('deepseek_tts')).not.toContain('output_path');

      const ttsOutputProps = Object.keys(
        (byName.get('deepseek_tts')?.outputSchema?.properties as
          | Record<string, unknown>
          | undefined) ?? {},
      );
      expect(ttsOutputProps).not.toContain('output_path');

      const returnAudioEnum = (
        byName.get('deepseek_tts')?.inputSchema.properties as
          | Record<string, { enum?: string[] }>
          | undefined
      )?.return_audio?.enum;
      expect(returnAudioEnum).toEqual(['auto', 'always', 'text_base64', 'artifact_only']);

      // HTTP schemas expose file_url and artifact_id alternatives for large transfers.
      expect(props('deepseek_create_file')).toEqual(
        expect.arrayContaining(['file_base64', 'file_url', 'artifact_id']),
      );
      expect(props('deepseek_ocr')).toEqual(
        expect.arrayContaining(['file_base64', 'file_url', 'artifact_id', 'strip_layout_tokens']),
      );
      expect(props('deepseek_asr')).toEqual(
        expect.arrayContaining(['file_base64', 'file_url', 'artifact_id']),
      );
      expect(props('deepseek_search')).toEqual(
        expect.arrayContaining(['image_url', 'image_base64', 'artifact_id', 'max_summary_chars']),
      );

      // 2. Reject local path arguments across all 5 tools without calling upstream or touching disk.
      const rejectCases: Array<{ name: string; args: Record<string, unknown> }> = [
        {
          name: 'deepseek_create_file',
          args: {
            purpose: 'user_data',
            file_path: secretFile,
            file_base64: Buffer.from('hello').toString('base64'),
            filename: 'hello.txt',
          },
        },
        {
          name: 'deepseek_ocr',
          args: {
            purpose: 'text_recognition',
            file_path: secretFile,
            file_base64: Buffer.from('hello').toString('base64'),
            filename: 'doc.pdf',
          },
        },
        {
          name: 'deepseek_asr',
          args: {
            file_path: secretFile,
            file_base64: Buffer.from('hello').toString('base64'),
            filename: 'audio.wav',
          },
        },
        {
          name: 'deepseek_search',
          args: {
            type: 'image_to_image',
            image_path: secretFile,
          },
        },
        {
          name: 'deepseek_tts',
          args: {
            text: 'hello',
            output_path: ttsOutFile,
          },
        },
        {
          name: 'deepseek_tts',
          args: {
            text: 'hello',
            return_audio: 'never',
          },
        },
      ];

      for (const tc of rejectCases) {
        const res = await client.callTool({ name: tc.name, arguments: tc.args });
        expect(res.isError, `expected ${tc.name} to reject ${JSON.stringify(tc.args)}`).toBe(true);
        if ('file_path' in tc.args || 'image_path' in tc.args || 'output_path' in tc.args) {
          const text = (res.content as Array<{ text?: string }>)[0]?.text ?? '';
          expect(text).toContain('HTTP mode');
          expect(text).toContain('refresh');
        }
      }
      expect(fetchMock).not.toHaveBeenCalled();
      await expect(fs.access(ttsOutFile)).rejects.toThrow();

      // 3. Base64 and URL alternatives still work in HTTP mode.
      const createRes = await client.callTool({
        name: 'deepseek_create_file',
        arguments: {
          purpose: 'user_data',
          file_base64: Buffer.from('hello').toString('base64'),
          filename: 'hello.txt',
        },
      });
      expect(createRes.isError).toBeUndefined();
      expect(createRes.structuredContent).toMatchObject({ id: 'file-api-http-1' });

      const ocrRes = await client.callTool({
        name: 'deepseek_ocr',
        arguments: {
          purpose: 'text_recognition',
          file_base64: Buffer.from('pdf').toString('base64'),
          filename: 'doc.pdf',
        },
      });
      expect(ocrRes.isError).toBeUndefined();

      const asrRes = await client.callTool({
        name: 'deepseek_asr',
        arguments: {
          file_base64: Buffer.from('wav').toString('base64'),
          filename: 'audio.wav',
        },
      });
      expect(asrRes.isError).toBeUndefined();

      const searchRes = await client.callTool({
        name: 'deepseek_search',
        arguments: {
          type: 'image_to_image',
          image_url: 'https://example.com/cat.png',
        },
      });
      expect(searchRes.isError).toBeUndefined();

      // 4. Utility-level defense in depth also refuses filePath when allowLocalFiles is false.
      await expect(
        resolveBinaryInput({
          filePath: secretFile,
          maxBytes: 1024,
          label: 'test',
          allowLocalFiles: false,
        }),
      ).rejects.toThrow(/disabled/i);
      await expect(
        resolveBinaryBlobInput({
          filePath: secretFile,
          maxBytes: 1024,
          label: 'test',
          allowLocalFiles: false,
        }),
      ).rejects.toThrow(/disabled/i);
    } finally {
      await client.close();
      await running.close();
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('forwards TTS audio in memory without writing to disk and enforces MCP_HTTP_MAX_TTS_BYTES', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ds-http-tts-'));
    const ttsDir = path.join(tempDir, 'should-not-be-created');
    const wavBytes = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt mock-audio');

    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_input, init) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { text?: string };
      if (parsed.text === 'too-big-header') {
        return new Response(new Uint8Array(64), {
          status: 200,
          headers: { 'content-type': 'audio/wav', 'content-length': '9999' },
        });
      }
      if (parsed.text === 'too-big-stream') {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(40));
            controller.enqueue(new Uint8Array(40));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'audio/wav' },
        });
      }
      return new Response(wavBytes, {
        status: 200,
        headers: { 'content-type': 'audio/wav' },
      });
    });

    const running = await startHttpServer({
      config: loadConfig({ DEEPSEEK_TTS_OUTPUT_DIR: ttsDir, DEEPSEEK_TTS_MAX_INLINE_BYTES: '4' }),
      fetchImpl: fetchMock,
      httpConfig: loadHttpConfig({
        MCP_HTTP_PORT: '0',
        MCP_HTTP_MAX_TTS_BYTES: '64',
      }),
    });
    const client = new Client({ name: 'tts-http-client', version: '1.0.0' });

    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(running.url), {
          requestInit: { headers: { Authorization: 'Bearer sk-tts-client' } },
        }),
      );

      // Even though wavBytes exceeds DEEPSEEK_TTS_MAX_INLINE_BYTES (4), HTTP mode forwards it inline.
      const okRes = await client.callTool({
        name: 'deepseek_tts',
        arguments: { text: 'hello world', voice_id: 'stella', format: 'wav' },
      });
      expect(okRes.isError).toBeUndefined();
      const meta = okRes.structuredContent as Record<string, unknown>;
      expect(meta).toMatchObject({
        format: 'wav',
        mime_type: 'audio/wav',
        byte_length: wavBytes.byteLength,
        audio_included: true,
      });
      expect(meta.output_path).toBeUndefined();
      expect(okRes.content).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'audio',
            data: wavBytes.toString('base64'),
            mimeType: 'audio/wav',
          }),
        ]),
      );

      // Content-Length over MCP_HTTP_MAX_TTS_BYTES is rejected immediately.
      const bigHeaderRes = await client.callTool({
        name: 'deepseek_tts',
        arguments: { text: 'too-big-header' },
      });
      expect(bigHeaderRes.isError).toBe(true);
      expect((bigHeaderRes.content as Array<{ text: string }>)[0]?.text).toContain('exceeds maximum allowed');

      // Chunked stream exceeding MCP_HTTP_MAX_TTS_BYTES is canceled and rejected.
      const bigStreamRes = await client.callTool({
        name: 'deepseek_tts',
        arguments: { text: 'too-big-stream' },
      });
      expect(bigStreamRes.isError).toBe(true);
      expect((bigStreamRes.content as Array<{ text: string }>)[0]?.text).toContain('exceeds maximum allowed');

      // Output directory was never created or written to.
      await expect(fs.access(ttsDir)).rejects.toThrow();
    } finally {
      await client.close();
      await running.close();
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('sets defensive headers, server timeouts, and enforces MCP_HTTP_MAX_CONCURRENT_REQUESTS', async () => {
    let releaseSlow: (() => void) | undefined;
    let slowStartedResolve: (() => void) | undefined;
    const slowStarted = new Promise<void>((resolve) => {
      slowStartedResolve = resolve;
    });

    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => {
      slowStartedResolve?.();
      await new Promise<void>((resolve) => {
        releaseSlow = resolve;
      });
      return new Response(JSON.stringify({ object: 'list', data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const running = await startHttpServer({
      config: loadConfig({}),
      fetchImpl: fetchMock,
      httpConfig: loadHttpConfig({
        MCP_HTTP_PORT: '0',
        MCP_HTTP_MAX_CONCURRENT_REQUESTS: '1',
      }),
    });

    try {
      // Server timeout hardening
      expect(running.server.headersTimeout).toBe(DEFAULT_HTTP_HEADERS_TIMEOUT_MS);
      expect(running.server.requestTimeout).toBeGreaterThanOrEqual(330_000);
      expect(running.server.maxHeadersCount).toBe(100);

      // Defensive response headers on /health, /metrics, and 404
      const healthRes = await fetch(`http://127.0.0.1:${running.port}/health`);
      expect(healthRes.headers.get('x-content-type-options')).toBe('nosniff');
      expect(healthRes.headers.get('cache-control')).toBe('no-store');

      const notFoundRes = await fetch(`http://127.0.0.1:${running.port}/does-not-exist`);
      expect(notFoundRes.status).toBe(404);
      expect(notFoundRes.headers.get('x-content-type-options')).toBe('nosniff');
      expect(notFoundRes.headers.get('cache-control')).toBe('no-store');

      // Saturate concurrency limit (1)
      const firstReq = fetch(running.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2025-06-18',
          authorization: 'Bearer sk-conc-1',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'deepseek_list_models', arguments: {} },
        }),
      });
      await slowStarted;

      const secondReq = await fetch(running.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2025-06-18',
          authorization: 'Bearer sk-conc-2',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'deepseek_list_models', arguments: {} },
        }),
      });
      expect(secondReq.status).toBe(503);
      expect(secondReq.headers.get('retry-after')).toBe('1');
      expect(secondReq.headers.get('x-content-type-options')).toBe('nosniff');

      // /health and /metrics remain responsive while /mcp is saturated
      expect((await fetch(`http://127.0.0.1:${running.port}/health`)).status).toBe(200);
      const metricsText = await (await fetch(running.metricsUrl!)).text();
      expect(metricsText).toContain('deepseek_mcp_http_rejections_total{reason="concurrency"} 1');

      releaseSlow?.();
      const firstRes = await firstReq;
      expect(firstRes.status).toBe(200);
      await firstRes.text();
    } finally {
      releaseSlow?.();
      await running.close();
    }
  });

  it('delivers TTS audio via text_base64, artifact_only, HTTP download with owner isolation, and TTS -> ASR closed loop', async () => {
    const wavBytes = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt mock-tts-audio-payload');
    let capturedAsrBytes: Buffer | undefined;
    let capturedAsrFilename: string | undefined;

    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      if (urlStr.includes('/v1/tools/tts')) {
        return new Response(wavBytes, {
          status: 200,
          headers: { 'content-type': 'audio/wav' },
        });
      }
      if (urlStr.includes('/v1/tools/asr')) {
        const form = init?.body as FormData;
        const file = form.get('file') as File;
        capturedAsrFilename = file.name;
        capturedAsrBytes = Buffer.from(await file.arrayBuffer());
        return new Response(
          JSON.stringify({ request_id: 'asr-loop-1', text: 'hello round trip', duration_ms: 1200 }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 200 });
    });

    const running = await startHttpServer({
      config: loadConfig({}),
      fetchImpl: fetchMock,
      httpConfig: loadHttpConfig({
        MCP_HTTP_PORT: '0',
        MCP_HTTP_PUBLIC_URL: 'https://mcp.example.com/deepseek-tools',
      }),
    });

    const ownerClient = new Client({ name: 'tts-owner', version: '1.0.0' });
    const otherClient = new Client({ name: 'tts-other', version: '1.0.0' });

    try {
      await ownerClient.connect(
        new StreamableHTTPClientTransport(new URL(running.url), {
          requestInit: { headers: { Authorization: 'Bearer sk-owner-key' } },
        }),
      );
      await otherClient.connect(
        new StreamableHTTPClientTransport(new URL(running.url), {
          requestInit: { headers: { Authorization: 'Bearer sk-other-key' } },
        }),
      );

      // 1. return_audio: "text_base64" embeds audio_base64 directly in JSON text (works even when clients drop binary audio blocks).
      const textB64Res = await ownerClient.callTool({
        name: 'deepseek_tts',
        arguments: { text: 'hello round trip', return_audio: 'text_base64' },
      });
      expect(textB64Res.isError).toBeUndefined();
      const textB64Meta = textB64Res.structuredContent as Record<string, unknown>;
      expect(textB64Meta.audio_included).toBe(true);
      expect(textB64Meta.audio_base64).toBe(wavBytes.toString('base64'));
      expect(textB64Meta.artifact_id).toMatch(/^art_/);
      expect(textB64Meta.download_url).toBe(
        `https://mcp.example.com/deepseek-tools/artifacts/${String(textB64Meta.artifact_id)}`,
      );
      // No redundant binary audio content block when text_base64 is selected.
      expect(textB64Res.content).toHaveLength(1);
      expect((textB64Res.content as Array<{ type: string }>)[0]?.type).toBe('text');

      // 2. return_audio: "artifact_only" omits inline audio & returns artifact_id + download metadata.
      const artifactOnlyRes = await ownerClient.callTool({
        name: 'deepseek_tts',
        arguments: { text: 'hello round trip', return_audio: 'artifact_only' },
      });
      expect(artifactOnlyRes.isError).toBeUndefined();
      const artMeta = artifactOnlyRes.structuredContent as Record<string, unknown>;
      const artifactId = String(artMeta.artifact_id);
      expect(artMeta.audio_included).toBe(false);
      expect(artMeta.audio_base64).toBeUndefined();
      expect(artMeta.download_path).toBe(`/mcp/artifacts/${artifactId}`);
      expect(artMeta.download_url).toBe(
        `https://mcp.example.com/deepseek-tools/artifacts/${artifactId}`,
      );
      expect(artifactOnlyRes.content).toHaveLength(1);

      // 3. Owner can download the raw WAV over HTTP; missing key -> 401; different API key -> 404.
      const localDownloadUrl = `http://127.0.0.1:${running.port}/mcp/artifacts/${artifactId}`;
      const noAuthDownload = await fetch(localDownloadUrl);
      expect(noAuthDownload.status).toBe(401);

      const otherUserDownload = await fetch(localDownloadUrl, {
        headers: { Authorization: 'Bearer sk-other-key' },
      });
      expect(otherUserDownload.status).toBe(404);

      const ownerHead = await fetch(localDownloadUrl, {
        method: 'HEAD',
        headers: { Authorization: 'Bearer sk-owner-key' },
      });
      expect(ownerHead.status).toBe(200);
      expect(ownerHead.headers.get('content-type')).toBe('audio/wav');
      expect(ownerHead.headers.get('content-length')).toBe(String(wavBytes.byteLength));
      expect(ownerHead.headers.get('content-disposition')).toContain('attachment;');

      const ownerDownload = await fetch(localDownloadUrl, {
        headers: { Authorization: 'Bearer sk-owner-key' },
      });
      expect(ownerDownload.status).toBe(200);
      expect(Buffer.from(await ownerDownload.arrayBuffer()).equals(wavBytes)).toBe(true);

      // 4. Zero-Base64 TTS -> ASR closed loop using artifact_id; other user cannot access owner's artifact.
      const otherAsrRes = await otherClient.callTool({
        name: 'deepseek_asr',
        arguments: { artifact_id: artifactId },
      });
      expect(otherAsrRes.isError).toBe(true);

      const asrRes = await ownerClient.callTool({
        name: 'deepseek_asr',
        arguments: { artifact_id: artifactId },
      });
      expect(asrRes.isError).toBeUndefined();
      expect(asrRes.structuredContent).toMatchObject({ text: 'hello round trip' });
      expect(capturedAsrBytes?.equals(wavBytes)).toBe(true);
      expect(capturedAsrFilename).toMatch(/^tts-.*\.wav$/);

      // 5. Owner can DELETE the artifact; subsequent GET returns 404.
      const delRes = await fetch(localDownloadUrl, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer sk-owner-key' },
      });
      expect(delRes.status).toBe(200);
      expect(await delRes.json()).toEqual({ artifact_id: artifactId, deleted: true });

      const afterDelete = await fetch(localDownloadUrl, {
        headers: { Authorization: 'Bearer sk-owner-key' },
      });
      expect(afterDelete.status).toBe(404);
    } finally {
      await Promise.all([ownerClient.close(), otherClient.close()]);
      await running.close();
    }
  });

  it('supports staging large binaries via POST /mcp/artifacts and SSRF-protected file_url in HTTP mode', async () => {
    const uploadedPdf = Buffer.from('%PDF-1.4 staged-large-document-payload');
    const uploadedPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const remoteDoc = Buffer.from('%PDF-1.4 remote-url-document');
    let seenFileBytes: Buffer | undefined;
    let seenOcrBytes: Buffer | undefined;
    let seenSearchImageBase64: string | undefined;

    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      if (urlStr.includes('/files')) {
        const form = init?.body as FormData;
        const file = form.get('file') as File;
        seenFileBytes = Buffer.from(await file.arrayBuffer());
        return new Response(
          JSON.stringify({
            id: 'file-api-staged-1',
            object: 'file',
            bytes: seenFileBytes.byteLength,
            created_at: 1_700_000_000,
            filename: file.name,
            purpose: String(form.get('purpose')),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (urlStr.includes('/v1/tools/ocr')) {
        const form = init?.body as FormData;
        const file = form.get('file') as File;
        seenOcrBytes = Buffer.from(await file.arrayBuffer());
        return new Response(
          JSON.stringify({
            id: 'ocr-staged-1',
            object: 'ocr.result',
            created: 1_700_000_000,
            purpose: 'rich_layout_recognition',
            page_count: 1,
            pages: [
              {
                index: 0,
                text: '<｜ref｜>title<｜/ref｜><｜box｜>[[10,10,500,100]]<｜/box｜> Clean Heading',
                finish_reason: 'stop',
              },
            ],
            usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (urlStr.includes('/v1/tools/search')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { image?: { base64?: string } };
        seenSearchImageBase64 = body.image?.base64;
        return new Response(
          JSON.stringify({
            type: 'image_to_image',
            results: [],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 200 });
    });

    const remoteFileFetcher = vi.fn().mockResolvedValue({
      data: remoteDoc,
      filename: 'remote.pdf',
      contentType: 'application/pdf',
      finalUrl: 'https://files.example.com/remote.pdf',
    });

    // Small MCP_HTTP_MAX_BODY_BYTES (512 bytes) while artifact upload allows 4096 bytes.
    const running = await startHttpServer({
      config: loadConfig({}),
      fetchImpl: fetchMock,
      remoteFileFetcher,
      httpConfig: loadHttpConfig({
        MCP_HTTP_PORT: '0',
        MCP_HTTP_MAX_BODY_BYTES: '4096',
        MCP_HTTP_ARTIFACT_MAX_ITEM_BYTES: '1024',
      }),
    });
    const client = new Client({ name: 'staging-client', version: '1.0.0' });

    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(running.url), {
          requestInit: { headers: { Authorization: 'Bearer sk-stage-user' } },
        }),
      );

      // 1. Upload via multipart/form-data to POST /mcp/artifacts
      const form = new FormData();
      form.append('file', new Blob([uploadedPdf], { type: 'application/pdf' }), 'paper.pdf');
      const uploadPdfRes = await fetch(running.artifactsUrl!, {
        method: 'POST',
        headers: { Authorization: 'Bearer sk-stage-user' },
        body: form,
      });
      expect(uploadPdfRes.status).toBe(201);
      const pdfArtifact = (await uploadPdfRes.json()) as { artifact_id: string; filename: string };
      expect(pdfArtifact.filename).toBe('paper.pdf');

      // 2. Upload raw binary via X-Filename header
      const uploadPngRes = await fetch(running.artifactsUrl!, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer sk-stage-user',
          'Content-Type': 'image/png',
          'X-Filename': 'query.png',
        },
        body: uploadedPng,
      });
      expect(uploadPngRes.status).toBe(201);
      const pngArtifact = (await uploadPngRes.json()) as { artifact_id: string };

      // Oversized artifact upload returns 413
      const oversizedRes = await fetch(running.artifactsUrl!, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer sk-stage-user',
          'Content-Type': 'application/octet-stream',
          'X-Filename': 'huge.bin',
        },
        body: Buffer.alloc(2048, 1),
      });
      expect(oversizedRes.status).toBe(413);

      // 3. Pass artifact_id to deepseek_create_file, deepseek_ocr (with strip_layout_tokens), and deepseek_search
      const createRes = await client.callTool({
        name: 'deepseek_create_file',
        arguments: { purpose: 'text_recognition', artifact_id: pdfArtifact.artifact_id },
      });
      expect(createRes.isError).toBeUndefined();
      expect(seenFileBytes?.equals(uploadedPdf)).toBe(true);

      const ocrRes = await client.callTool({
        name: 'deepseek_ocr',
        arguments: {
          purpose: 'rich_layout_recognition',
          artifact_id: pdfArtifact.artifact_id,
          strip_layout_tokens: true,
        },
      });
      expect(ocrRes.isError).toBeUndefined();
      expect(seenOcrBytes?.equals(uploadedPdf)).toBe(true);
      expect((ocrRes.structuredContent as { pages: Array<{ text: string }> }).pages[0]?.text).toBe(
        'Clean Heading',
      );

      const imgSearchRes = await client.callTool({
        name: 'deepseek_search',
        arguments: { type: 'image_to_image', artifact_id: pngArtifact.artifact_id },
      });
      expect(imgSearchRes.isError).toBeUndefined();
      expect(seenSearchImageBase64).toBe(uploadedPng.toString('base64'));

      // 4. file_url fetches via remoteFileFetcher and uploads to DeepSeek
      const urlOcrRes = await client.callTool({
        name: 'deepseek_ocr',
        arguments: {
          purpose: 'text_recognition',
          file_url: 'https://files.example.com/remote.pdf',
        },
      });
      expect(urlOcrRes.isError).toBeUndefined();
      expect(remoteFileFetcher).toHaveBeenCalledTimes(1);
      expect(seenOcrBytes?.equals(remoteDoc)).toBe(true);

      // Prometheus metrics record the bounded "artifacts" route label
      const metricsText = await (await fetch(running.metricsUrl!)).text();
      expect(metricsText).toContain('route="artifacts"');
    } finally {
      await client.close();
      await running.close();
    }
  });

  it('blocks SSRF file_url targets in HTTP mode and adapts schemas when artifacts or remote URLs are disabled', async () => {
    const fetchMock = vi.fn<typeof fetch>();

    // 1. Real default SSRF fetcher blocks private/metadata file_url before calling DeepSeek.
    const ssrfServer = await startHttpServer({
      config: loadConfig({}),
      fetchImpl: fetchMock,
      httpConfig: loadHttpConfig({ MCP_HTTP_PORT: '0' }),
    });
    const ssrfClient = new Client({ name: 'ssrf-test', version: '1.0.0' });
    try {
      await ssrfClient.connect(
        new StreamableHTTPClientTransport(new URL(ssrfServer.url), {
          requestInit: { headers: { Authorization: 'Bearer sk-ssrf-test' } },
        }),
      );
      const blockedRes = await ssrfClient.callTool({
        name: 'deepseek_ocr',
        arguments: {
          purpose: 'text_recognition',
          file_url: 'http://169.254.169.254/latest/meta-data/',
        },
      });
      expect(blockedRes.isError).toBe(true);
      expect((blockedRes.content as Array<{ text: string }>)[0]?.text).toMatch(/SSRF/i);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      await ssrfClient.close();
      await ssrfServer.close();
    }

    // 2. Disabling artifacts and remote URLs omits those fields from tools/list and returns 404 on /mcp/artifacts.
    const restrictedServer = await startHttpServer({
      config: loadConfig({}),
      fetchImpl: fetchMock,
      httpConfig: loadHttpConfig({
        MCP_HTTP_PORT: '0',
        MCP_HTTP_ARTIFACTS_ENABLED: 'false',
        MCP_HTTP_ALLOW_REMOTE_FILE_URLS: 'false',
      }),
    });
    const restrictedClient = new Client({ name: 'restricted-test', version: '1.0.0' });
    try {
      expect(restrictedServer.artifactsUrl).toBeUndefined();
      const artifacts404 = await fetch(`http://127.0.0.1:${restrictedServer.port}/mcp/artifacts`, {
        method: 'POST',
        headers: { Authorization: 'Bearer sk-test' },
        body: 'hi',
      });
      expect(artifacts404.status).toBe(404);

      await restrictedClient.connect(
        new StreamableHTTPClientTransport(new URL(restrictedServer.url), {
          requestInit: { headers: { Authorization: 'Bearer sk-test' } },
        }),
      );
      const { tools } = await restrictedClient.listTools();
      const byName = new Map(tools.map((t) => [t.name, t]));
      const props = (name: string) =>
        Object.keys(
          (byName.get(name)?.inputSchema.properties as Record<string, unknown> | undefined) ?? {},
        );
      expect(props('deepseek_ocr')).not.toContain('artifact_id');
      expect(props('deepseek_ocr')).not.toContain('file_url');
      expect(props('deepseek_create_file')).not.toContain('artifact_id');
      expect(props('deepseek_create_file')).not.toContain('file_url');
      expect(props('deepseek_asr')).not.toContain('artifact_id');
      expect(props('deepseek_asr')).not.toContain('file_url');
      expect(props('deepseek_search')).not.toContain('artifact_id');

      const returnAudioEnum = (
        byName.get('deepseek_tts')?.inputSchema.properties as
          | Record<string, { enum?: string[] }>
          | undefined
      )?.return_audio?.enum;
      expect(returnAudioEnum).toEqual(['auto', 'always', 'text_base64']);
    } finally {
      await restrictedClient.close();
      await restrictedServer.close();
    }
  });

  it('enforces non-loopback fail-closed guard, default Origin allowlist, and /metrics auth fallback', async () => {
    // 1. Non-loopback without authToken or allowInsecureNonLoopback throws (even if allowedHosts is set)
    expect(() =>
      createHttpFetchHandler({
        httpConfig: loadHttpConfig({ MCP_HTTP_HOST: '0.0.0.0' }),
      }),
    ).toThrow(/MCP_HTTP_ALLOW_INSECURE_NON_LOOPBACK/);

    expect(() =>
      createHttpFetchHandler({
        httpConfig: loadHttpConfig({
          MCP_HTTP_HOST: '0.0.0.0',
          MCP_HTTP_ALLOWED_HOSTS: 'mcp.example.com',
        }),
      }),
    ).toThrow(/MCP_HTTP_AUTH_TOKEN/);

    // 2. Explicit allowInsecureNonLoopback=true permits startup, does NOT auto-trust localhost CORS origins,
    // and blocks browser cross-origin requests.
    const insecureHandler = createHttpFetchHandler({
      httpConfig: loadHttpConfig({
        MCP_HTTP_HOST: '0.0.0.0',
        MCP_HTTP_ALLOW_INSECURE_NON_LOOPBACK: 'true',
      }),
    });
    try {
      expect(insecureHandler.effectiveAllowedOrigins).toEqual([]);
      const crossOriginRes = await insecureHandler.fetch(
        new Request('http://0.0.0.0:3000/mcp', {
          method: 'POST',
          headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
          body: '{}',
        }),
      );
      expect(crossOriginRes.status).toBe(403);

      const localhostOriginRes = await insecureHandler.fetch(
        new Request('http://0.0.0.0:3000/mcp', {
          method: 'POST',
          headers: { Origin: 'http://localhost:3000', 'Content-Type': 'application/json' },
          body: '{}',
        }),
      );
      expect(localhostOriginRes.status).toBe(403);
    } finally {
      await insecureHandler.close();
    }

    // 3. Non-loopback with MCP_HTTP_AUTH_TOKEN falls back to authToken on /metrics and derives origins
    // only from publicUrl and allowedHosts (without implicitly trusting localhost).
    const authHandler = createHttpFetchHandler({
      httpConfig: loadHttpConfig({
        MCP_HTTP_HOST: '0.0.0.0',
        MCP_HTTP_AUTH_TOKEN: 'non-loopback-secret',
        MCP_HTTP_PUBLIC_URL: 'https://mcp.example.com/deepseek',
        MCP_HTTP_ALLOWED_HOSTS: 'api.example.com',
      }),
    });
    try {
      expect(authHandler.effectiveAllowedOrigins).toEqual(['mcp.example.com', 'api.example.com']);

      // /metrics requires MCP_HTTP_AUTH_TOKEN on non-loopback when MCP_HTTP_METRICS_AUTH_TOKEN is unset
      const unauthMetrics = await authHandler.fetch(
        new Request('http://api.example.com/metrics', {
          method: 'GET',
          headers: { Host: 'api.example.com' },
        }),
      );
      expect(unauthMetrics.status).toBe(401);

      const authMetrics = await authHandler.fetch(
        new Request('http://api.example.com/metrics', {
          method: 'GET',
          headers: { Host: 'api.example.com', Authorization: 'Bearer non-loopback-secret' },
        }),
      );
      expect(authMetrics.status).toBe(200);
    } finally {
      await authHandler.close();
    }
  });

  it('supports CORS preflight OPTIONS before auth and attaches CORS response headers for allowed origins', async () => {
    const running = await startHttpServer({
      config: loadConfig({}),
      httpConfig: loadHttpConfig({
        MCP_HTTP_PORT: '0',
        MCP_HTTP_AUTH_TOKEN: 'cors-gateway-token',
        MCP_HTTP_ALLOWED_ORIGINS: 'inspector.example.com, localhost',
      }),
    });

    try {
      // Allowed origin OPTIONS preflight returns 204 without requiring Authorization header
      const preflight = await fetch(running.url, {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://inspector.example.com',
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'Authorization, X-DeepSeek-API-Key, Content-Type',
        },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get('access-control-allow-origin')).toBe(
        'https://inspector.example.com',
      );
      expect(preflight.headers.get('vary')).toContain('Origin');
      expect(preflight.headers.get('access-control-allow-methods')).toContain('POST');
      const allowHeaders = preflight.headers.get('access-control-allow-headers') ?? '';
      expect(allowHeaders).toContain('X-DeepSeek-API-Key');
      expect(allowHeaders).toContain('MCP-Method');
      expect(allowHeaders).toContain('MCP-Name');
      expect(allowHeaders).toContain('Mcp-Session-Id');
      expect(preflight.headers.get('access-control-max-age')).toBe('600');

      // Disallowed origin OPTIONS preflight is rejected with 403
      const badPreflight = await fetch(running.url, {
        method: 'OPTIONS',
        headers: { Origin: 'https://evil.example' },
      });
      expect(badPreflight.status).toBe(403);

      // Actual cross-origin response includes Access-Control-Allow-Origin, Vary, and Expose-Headers
      const initRes = await fetch(running.url, {
        method: 'POST',
        headers: {
          Origin: 'https://inspector.example.com',
          Authorization: 'Bearer cors-gateway-token',
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'browser-client', version: '1.0.0' },
          },
        }),
      });
      expect(initRes.status).toBe(200);
      expect(initRes.headers.get('access-control-allow-origin')).toBe(
        'https://inspector.example.com',
      );
      expect(initRes.headers.get('vary')).toContain('Origin');
      expect(initRes.headers.get('access-control-expose-headers')).toContain('Mcp-Session-Id');
      expect(initRes.headers.get('access-control-expose-headers')).toContain('Content-Disposition');
      await initRes.text();
    } finally {
      await running.close();
    }
  });

  it('rejects host-poisoned request targets (// and absolute URI) with HTTP 400 and allows K8s Pod IP /health probes', async () => {
    const running = await startHttpServer({
      config: loadConfig({}),
      httpConfig: loadHttpConfig({ MCP_HTTP_PORT: '0' }),
    });

    try {
      // Double-slash request target rejected with 400
      const doubleSlash = await rawHttpRequest({
        port: running.port,
        method: 'POST',
        path: '//evil.example/mcp/artifacts',
        headers: {
          Host: `127.0.0.1:${running.port}`,
          Authorization: 'Bearer sk-test',
        },
        body: 'payload',
      });
      expect(doubleSlash.status).toBe(400);

      // Absolute-form URI rejected with 400
      const absUri = await rawHttpRequest({
        port: running.port,
        method: 'GET',
        path: 'http://evil.example/health',
        headers: { Host: `127.0.0.1:${running.port}` },
      });
      expect(absUri.status).toBe(400);

      // K8s Pod IP Host on GET /health succeeds (200) without Origin
      const k8sProbe = await rawHttpRequest({
        port: running.port,
        method: 'GET',
        path: '/health',
        headers: { Host: '10.244.0.15:3000' },
      });
      expect(k8sProbe.status).toBe(200);

      // Cross-origin browser probe to /health is still blocked (403)
      const browserHealthProbe = await rawHttpRequest({
        port: running.port,
        method: 'GET',
        path: '/health',
        headers: { Host: '10.244.0.15:3000', Origin: 'https://evil.example' },
      });
      expect(browserHealthProbe.status).toBe(403);

      // Non-read-only POST /health with bad Host is still blocked (403)
      const postHealthBadHost = await rawHttpRequest({
        port: running.port,
        method: 'POST',
        path: '/health',
        headers: { Host: 'evil.example:3000' },
      });
      expect(postHealthBadHost.status).toBe(403);

      // Reverse proxy keepAliveTimeout < headersTimeout (65s < 66s)
      expect(running.server.headersTimeout).toBe(66_000);
      expect(running.server.keepAliveTimeout).toBe(65_000);
    } finally {
      await running.close();
    }
  });

  it('includes bound loopback host (127.0.0.2 / expanded IPv6) in default allowlists and strips IPv6 brackets on listen', async () => {
    const handler127002 = createHttpFetchHandler({
      httpConfig: loadHttpConfig({ MCP_HTTP_HOST: '127.0.0.2' }),
    });
    try {
      expect(handler127002.effectiveAllowedHosts).toContain('127.0.0.2');
      expect(handler127002.effectiveAllowedOrigins).toContain('127.0.0.2');
      const okRes = await handler127002.fetch(
        new Request('http://127.0.0.2:3000/health', {
          headers: { Host: '127.0.0.2:3000', Origin: 'http://127.0.0.2:3000' },
        }),
      );
      expect(okRes.status).toBe(200);
    } finally {
      await handler127002.close();
    }

    const handlerIpv6Expanded = createHttpFetchHandler({
      httpConfig: loadHttpConfig({ MCP_HTTP_HOST: '0:0:0:0:0:0:0:1' }),
    });
    try {
      expect(handlerIpv6Expanded.effectiveAllowedHosts).toContain('[::1]');
      expect(handlerIpv6Expanded.effectiveAllowedOrigins).toContain('[::1]');
    } finally {
      await handlerIpv6Expanded.close();
    }

    // Binding with bracketed [::1] strips brackets cleanly for Linux/macOS/Windows compatibility
    try {
      const ipv6Server = await startHttpServer({
        config: loadConfig({}),
        httpConfig: loadHttpConfig({ MCP_HTTP_HOST: '[::1]', MCP_HTTP_PORT: '0' }),
      });
      try {
        const res = await fetch(`http://[::1]:${ipv6Server.port}/health`);
        expect(res.status).toBe(200);
      } finally {
        await ipv6Server.close();
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EADDRNOTAVAIL' && code !== 'EAFNOSUPPORT') {
        throw error;
      }
    }
  });

  it('drains active requests before closing ArtifactStore during graceful shutdown and deduplicates concurrent close()', async () => {
    let releaseUpstream: (() => void) | undefined;
    let upstreamStartedResolve: (() => void) | undefined;
    const upstreamStarted = new Promise<void>((resolve) => {
      upstreamStartedResolve = resolve;
    });

    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => {
      upstreamStartedResolve?.();
      await new Promise<void>((resolve) => {
        releaseUpstream = resolve;
      });
      return new Response(Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt drained'), {
        status: 200,
        headers: { 'content-type': 'audio/wav' },
      });
    });

    const running = await startHttpServer({
      config: loadConfig({}),
      fetchImpl: fetchMock,
      httpConfig: loadHttpConfig({ MCP_HTTP_PORT: '0' }),
      shutdownGraceMs: 2_000,
    });

    const inFlightReq = fetch(running.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-06-18',
        authorization: 'Bearer sk-drain-test',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'deepseek_tts', arguments: { text: 'drain me', return_audio: 'artifact_only' } },
      }),
    });

    await upstreamStarted;

    // Trigger concurrent close() calls while TTS tool (which writes to ArtifactStore!) is still in flight
    const closePromise1 = running.close();
    const closePromise2 = running.close();

    // Release upstream after a short delay; ArtifactStore must still be open so put() succeeds!
    setTimeout(() => releaseUpstream?.(), 40);

    const res = await inFlightReq;
    expect(res.status).toBe(200);
    const bodyText = await res.text();
    expect(bodyText).toContain('art_');

    await Promise.all([closePromise1, closePromise2]);
  });

  it('enforces MCP_HTTP_BODY_TIMEOUT_MS against slow-loris uploads and wires MCP_HTTP_ARTIFACT_MAX_OWNER_BYTES', async () => {
    const running = await startHttpServer({
      config: loadConfig({}),
      httpConfig: loadHttpConfig({
        MCP_HTTP_PORT: '0',
        MCP_HTTP_BODY_TIMEOUT_MS: '120',
        MCP_HTTP_ARTIFACT_MAX_OWNER_BYTES: '4096',
      }),
    });

    try {
      expect(running.artifactStore?.getMaxOwnerBytes()).toBe(4_096);

      // Slow-loris POST to /mcp/artifacts stalls mid-body -> 408 Request Timeout
      const slowResult = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: running.port,
            method: 'POST',
            path: '/mcp/artifacts',
            headers: {
              Authorization: 'Bearer sk-slow-loris',
              'Content-Type': 'application/octet-stream',
              'Content-Length': '100',
              'X-Filename': 'slow.bin',
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () => {
              resolve({
                status: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString('utf8'),
              });
            });
          },
        );
        req.on('error', (err) => {
          // If server closes socket after writing 408, tolerate ECONNRESET only if response already handled
          reject(err);
        });
        req.write('abc');
        // Intentionally never finish sending the remaining 97 bytes
      });

      expect(slowResult.status).toBe(408);

      const metricsText = await (await fetch(running.metricsUrl!)).text();
      expect(metricsText).toContain('deepseek_mcp_http_rejections_total{reason="body_timeout"} 1');

      // Steady chunked upload lasting longer than bodyTimeoutMs (120ms) succeeds because timer resets on chunks.
      const steadyResult = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const chunks = [
          Buffer.from('chunk-1-'),
          Buffer.from('chunk-2-'),
          Buffer.from('chunk-3-'),
          Buffer.from('chunk-4-'),
          Buffer.from('chunk-5-'),
          Buffer.from('chunk-6'),
        ];
        const totalLength = chunks.reduce((sum, c) => sum + c.byteLength, 0);
        const req = http.request(
          {
            host: '127.0.0.1',
            port: running.port,
            method: 'POST',
            path: '/mcp/artifacts',
            headers: {
              Authorization: 'Bearer sk-steady-upload',
              'Content-Type': 'application/octet-stream',
              'Content-Length': String(totalLength),
              'X-Filename': 'steady.bin',
            },
          },
          (res) => {
            const respChunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => respChunks.push(chunk));
            res.on('end', () => {
              resolve({
                status: res.statusCode ?? 0,
                body: Buffer.concat(respChunks).toString('utf8'),
              });
            });
          },
        );
        req.on('error', reject);
        let idx = 0;
        const sendNext = (): void => {
          if (idx >= chunks.length) {
            req.end();
            return;
          }
          req.write(chunks[idx]!);
          idx += 1;
          setTimeout(sendNext, 45);
        };
        sendNext();
      });
      expect(steadyResult.status).toBe(201);
    } finally {
      await running.close();
    }
  });

  it('allows exact maxItemBytes multipart upload and small+medium overlap while rejecting concurrent multipart overflow with 503', async () => {
    const exactLimit = 262_144; // 256 KiB
    const running = await startHttpServer({
      config: loadConfig({}),
      httpConfig: loadHttpConfig({
        MCP_HTTP_PORT: '0',
        MCP_HTTP_ARTIFACT_MAX_TOTAL_BYTES: String(exactLimit * 2), // 512 KiB (raw ceiling = 576 KiB)
        MCP_HTTP_ARTIFACT_MAX_ITEM_BYTES: String(exactLimit), // 256 KiB (transient ceiling = 960 KiB)
        MCP_HTTP_ARTIFACT_MAX_OWNER_BYTES: String(exactLimit * 2),
      }),
    });

    const boundary = '----ConcurrentTestBoundary';
    const makeMultipartBody = (payload: Buffer, filename: string) => {
      const partHeader = Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
      );
      const partFooter = Buffer.from(`\r\n--${boundary}--\r\n`);
      return Buffer.concat([partHeader, payload, partFooter]);
    };

    const sendHeldMultipart = (mpBody: Buffer, releasePromise: Promise<void>) =>
      new Promise<{ status: number }>((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: running.port,
            method: 'POST',
            path: '/mcp/artifacts',
            headers: {
              Authorization: 'Bearer sk-conc-mp',
              'Content-Type': `multipart/form-data; boundary=${boundary}`,
              'Content-Length': String(mpBody.byteLength),
            },
          },
          (resp) => {
            resp.resume();
            resp.on('end', () => resolve({ status: resp.statusCode ?? 0 }));
          },
        );
        req.on('error', reject);
        req.write(mpBody.subarray(0, mpBody.byteLength - 1));
        void releasePromise.then(() => {
          req.end(mpBody.subarray(mpBody.byteLength - 1));
        });
      });

    try {
      // 1. Single exact-maxItemBytes multipart upload succeeds.
      const payload = Buffer.alloc(exactLimit, 0x41);
      const form = new FormData();
      form.append('file', new Blob([payload], { type: 'application/octet-stream' }), 'exact.bin');
      const res = await fetch(running.artifactsUrl!, {
        method: 'POST',
        headers: { Authorization: 'Bearer sk-exact-multipart' },
        body: form,
      });
      expect(res.status).toBe(201);
      const meta = (await res.json()) as { artifact_id: string; byte_length: number };
      expect(meta.byte_length).toBe(exactLimit);

      // 1b. FUNC4-01: exact-maxItemBytes multipart upload with 40 KiB of extra form fields
      // fits within (maxItemBytes + MULTIPART_OVERHEAD_BYTES) * 3 and succeeds.
      const paddedForm = new FormData();
      paddedForm.append('note', 'x'.repeat(40 * 1024));
      paddedForm.append('file', new Blob([payload], { type: 'application/octet-stream' }), 'exact-padded.bin');
      const paddedRes = await fetch(`${running.url}/artifacts`, {
        method: 'POST',
        headers: { Authorization: 'Bearer sk-exact-multipart-padded' },
        body: paddedForm,
      });
      expect(paddedRes.status).toBe(201);

      // 2. FUNC3-01: holding a tiny 10-byte multipart upload open must NOT cause a valid overlapping
      // medium multipart upload (~45% of maxItemBytes) to fail with 503.
      const tinyBody = makeMultipartBody(Buffer.alloc(10, 0x43), 'tiny.bin');
      const mediumBody = makeMultipartBody(Buffer.alloc(115_000, 0x44), 'medium.bin'); // ~115 KiB * 3 = 345 KiB <= 960 KiB
      let releaseTiny!: () => void;
      const tinyGate = new Promise<void>((r) => {
        releaseTiny = r;
      });
      const tinyPromise = sendHeldMultipart(tinyBody, tinyGate);
      await new Promise((r) => setTimeout(r, 30));
      const mediumResult = await sendHeldMultipart(mediumBody, Promise.resolve());
      releaseTiny();
      const tinyResult = await tinyPromise;

      expect(mediumResult.status).toBe(201);
      expect(tinyResult.status).toBe(201);

      // 3. SEC2-08: two concurrent 256 KiB multipart uploads fit under raw ceiling (512 KiB <= 576 KiB)
      // but exceed the transient parsing ceiling (512 KiB raw + 512 KiB extra = 1024 KiB > 960 KiB) -> 503.
      const maxBody = makeMultipartBody(Buffer.alloc(exactLimit, 0x42), 'big.bin');
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((r) => {
        releaseFirst = r;
      });
      const firstPromise = sendHeldMultipart(maxBody, firstGate);
      await new Promise((r) => setTimeout(r, 30));
      const secondResult = await sendHeldMultipart(maxBody, Promise.resolve());
      releaseFirst();
      const firstResult = await firstPromise;

      expect(firstResult.status).toBe(201);
      expect(secondResult.status).toBe(503);
    } finally {
      await running.close();
    }
  });

  it('allows 10-byte + 450 KiB overlapping multipart uploads on 1 MiB / 1000 KiB config (FUNC3-01 repro)', async () => {
    const running = await startHttpServer({
      config: loadConfig({}),
      httpConfig: loadHttpConfig({
        MCP_HTTP_PORT: '0',
        MCP_HTTP_ARTIFACT_MAX_TOTAL_BYTES: String(1024 * 1024),
        MCP_HTTP_ARTIFACT_MAX_ITEM_BYTES: String(1000 * 1024),
        MCP_HTTP_ARTIFACT_MAX_OWNER_BYTES: String(1024 * 1024),
      }),
    });

    const boundary = '----Func301ReproBoundary';
    const makeMultipartBody = (payload: Buffer, filename: string) => {
      const partHeader = Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
      );
      const partFooter = Buffer.from(`\r\n--${boundary}--\r\n`);
      return Buffer.concat([partHeader, payload, partFooter]);
    };

    const sendHeldMultipart = (mpBody: Buffer, releasePromise: Promise<void>) =>
      new Promise<{ status: number }>((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: running.port,
            method: 'POST',
            path: '/mcp/artifacts',
            headers: {
              Authorization: 'Bearer sk-func301-repro',
              'Content-Type': `multipart/form-data; boundary=${boundary}`,
              'Content-Length': String(mpBody.byteLength),
            },
          },
          (resp) => {
            resp.resume();
            resp.on('end', () => resolve({ status: resp.statusCode ?? 0 }));
          },
        );
        req.on('error', reject);
        req.write(mpBody.subarray(0, mpBody.byteLength - 1));
        void releasePromise.then(() => {
          req.end(mpBody.subarray(mpBody.byteLength - 1));
        });
      });

    try {
      const tinyBody = makeMultipartBody(Buffer.alloc(10, 0x61), 'tiny.bin');
      const midBody = makeMultipartBody(Buffer.alloc(450 * 1024, 0x62), 'mid.bin');
      let releaseTiny!: () => void;
      const tinyGate = new Promise<void>((r) => {
        releaseTiny = r;
      });
      const tinyPromise = sendHeldMultipart(tinyBody, tinyGate);
      await new Promise((r) => setTimeout(r, 30));
      const midResult = await sendHeldMultipart(midBody, Promise.resolve());
      releaseTiny();
      const tinyResult = await tinyPromise;

      expect(midResult.status).toBe(201);
      expect(tinyResult.status).toBe(201);
    } finally {
      await running.close();
    }
  });

  it('tracks modern 2026-07-28 POST subscriptions/listen SSE streams separately so they do not starve RPC slots', async () => {
    const running = await startHttpServer({
      config: loadConfig({}),
      httpConfig: loadHttpConfig({
        MCP_HTTP_PORT: '0',
        MCP_HTTP_MAX_CONCURRENT_REQUESTS: '1',
      }),
    });
    const abortController = new AbortController();

    try {
      // Open a modern 2026-07-28 POST subscriptions/listen SSE stream while maxConcurrentRequests=1.
      const listenRes = await fetch(running.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'text/event-stream, application/json',
          'mcp-protocol-version': '2026-07-28',
          'mcp-method': 'subscriptions/listen',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'subscriptions/listen',
          params: {
            notifications: { toolsListChanged: true },
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          },
        }),
        signal: abortController.signal,
      });
      expect(listenRes.status).toBe(200);
      expect(listenRes.headers.get('content-type')).toContain('text/event-stream');

      // While the subscription SSE stream remains open, regular RPC calls and artifact uploads must still succeed (not 503).
      const listRes = await fetch(running.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2025-06-18',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/list',
          params: {},
        }),
      });
      expect(listRes.status).toBe(200);
      await listRes.text();

      const artifactRes = await fetch(running.artifactsUrl!, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer sk-listen-coexist',
          'Content-Type': 'application/octet-stream',
          'X-Filename': 'ok.bin',
        },
        body: Buffer.from('hello'),
      });
      expect(artifactRes.status).toBe(201);
    } finally {
      abortController.abort();
      await running.close();
    }
  });

  it('encodes RFC 5987 Content-Disposition chars, rejects trailing-space artifact IDs, and cleans up on listen failure', async () => {
    const running = await startHttpServer({
      config: loadConfig({}),
      httpConfig: loadHttpConfig({
        MCP_HTTP_PORT: '0',
      }),
    });

    try {
      // 1. RFC 5987 encodes ', (, ), * in filename*=UTF-8''...
      const uploadRes = await fetch(running.artifactsUrl!, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer sk-disp-test',
          'Content-Type': 'application/octet-stream',
          'X-Filename': "it's (v1)*.bin",
        },
        body: Buffer.from('hello'),
      });
      expect(uploadRes.status).toBe(201);
      const uploaded = (await uploadRes.json()) as { artifact_id: string };

      const getRes = await fetch(`${running.artifactsUrl!}/${uploaded.artifact_id}`, {
        headers: { Authorization: 'Bearer sk-disp-test' },
      });
      expect(getRes.status).toBe(200);
      const disp = getRes.headers.get('content-disposition') ?? '';
      expect(disp).toContain("filename*=UTF-8''it%27s%20%28v1%29%2A.bin");

      // 2. Trailing encoded space on artifact_id must return 404 (not trimmed & accepted).
      const paddedGet = await fetch(`${running.artifactsUrl!}/${uploaded.artifact_id}%20`, {
        headers: { Authorization: 'Bearer sk-disp-test' },
      });
      expect(paddedGet.status).toBe(404);
      const paddedDel = await fetch(`${running.artifactsUrl!}/${uploaded.artifact_id}%20`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer sk-disp-test' },
      });
      expect(paddedDel.status).toBe(404);

      // 3. EADDRINUSE during startHttpServer must close internal artifactStore & metrics cleanly.
      await expect(
        startHttpServer({
          config: loadConfig({}),
          httpConfig: loadHttpConfig({
            MCP_HTTP_PORT: String(running.port),
          }),
        }),
      ).rejects.toThrow(/EADDRINUSE/i);

      // 4. Oversized bodyTimeoutMs (near MAX_TIMEOUT_MS) must not trigger TimeoutOverflowWarning or 1ms timeout.
      const largeTimeoutServer = await startHttpServer({
        config: loadConfig({}),
        httpConfig: loadHttpConfig({
          MCP_HTTP_PORT: '0',
          MCP_HTTP_BODY_TIMEOUT_MS: '300000000',
          DEEPSEEK_INFERENCE_TIMEOUT_MS: '2147483647',
        }),
      });
      try {
        expect(largeTimeoutServer.server.requestTimeout).toBeLessThanOrEqual(2_147_483_647);
      } finally {
        await largeTimeoutServer.close();
      }
    } finally {
      await running.close();
    }
  });

  it('accepts .NET Framework style multipart/form-data uploads with unquoted Content-Disposition parameters and quoted boundary', async () => {
    const running = await startHttpServer({
      config: loadConfig({}),
      httpConfig: loadHttpConfig({
        MCP_HTTP_PORT: '0',
      }),
    });

    try {
      const boundary = 'b5c8fb7a-ec2a-4cd1-8bc3-74bf2a83205a';
      const filePayload = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        // Ensure binary content containing "Content-Disposition:" is left untouched.
        Buffer.from('Content-Disposition: form-data; name=fake; filename=keep.bin\r\n'),
      ]);
      const body = Buffer.concat([
        Buffer.from(
          `--${boundary}\r\n` +
            `Content-Type: image/png\r\n` +
            `Content-Disposition: form-data; name=file; filename=unquoted.png; filename*=utf-8''unquoted.png\r\n` +
            `\r\n`,
          'latin1',
        ),
        filePayload,
        Buffer.from(`\r\n--${boundary}--\r\n`, 'latin1'),
      ]);

      const uploadRes = await fetch(running.artifactsUrl!, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer sk-dotnet-multipart',
          'Content-Type': `multipart/form-data; boundary="${boundary}"`,
        },
        body,
      });
      expect(uploadRes.status).toBe(201);
      const meta = (await uploadRes.json()) as {
        artifact_id: string;
        filename: string;
        mime_type: string;
        byte_length: number;
      };
      expect(meta.filename).toBe('unquoted.png');
      expect(meta.mime_type).toBe('image/png');
      expect(meta.byte_length).toBe(filePayload.byteLength);

      const getRes = await fetch(`${running.artifactsUrl!}/${meta.artifact_id}`, {
        headers: { Authorization: 'Bearer sk-dotnet-multipart' },
      });
      expect(getRes.status).toBe(200);
      const downloaded = Buffer.from(await getRes.arrayBuffer());
      expect(downloaded.equals(filePayload)).toBe(true);

      // Also verify RFC 5987 UTF-8 filename* without fallback filename or with ASCII fallback.
      const utf8Body = Buffer.concat([
        Buffer.from(
          `--${boundary}\r\n` +
            `Content-Type: text/plain\r\n` +
            `Content-Disposition: form-data; name=file; filename*=utf-8''%E6%B5%8B%E8%AF%95.txt\r\n` +
            `\r\n` +
            `hello utf8` +
            `\r\n--${boundary}--\r\n`,
          'latin1',
        ),
      ]);
      const utf8UploadRes = await fetch(running.artifactsUrl!, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer sk-dotnet-multipart',
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
        },
        body: utf8Body,
      });
      expect(utf8UploadRes.status).toBe(201);
      const utf8Meta = (await utf8UploadRes.json()) as { filename: string; mime_type: string };
      expect(utf8Meta.filename).toBe('测试.txt');
      expect(utf8Meta.mime_type).toBe('text/plain');
    } finally {
      await running.close();
    }
  });
});
