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
  isLoopbackHost,
  loadConfig,
  loadHttpConfig,
  loadTransportMode,
  parseCliArgs,
} from '../src/config.js';
import { extractClientApiKey, startHttpServer } from '../src/http.js';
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
      parseCliArgs(['--log-level=silent', '--log-format', 'text', '--metrics', '--metrics-path=/telemetry']),
    ).toEqual({
      help: false,
      logLevel: 'silent',
      logFormat: 'text',
      metricsEnabled: true,
      metricsPath: '/telemetry',
    });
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
      allowedHosts: undefined,
      allowedOrigins: undefined,
      authToken: undefined,
      maxBodyBytes: DEFAULT_HTTP_MAX_BODY_BYTES,
      maxTtsBytes: DEFAULT_HTTP_MAX_TTS_BYTES,
      maxConcurrentRequests: DEFAULT_HTTP_MAX_CONCURRENT_REQUESTS,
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
        MCP_HTTP_ALLOWED_HOSTS: 'mcp.example.com, localhost ',
        MCP_HTTP_ALLOWED_ORIGINS: 'app.example.com',
        MCP_HTTP_AUTH_TOKEN: '  secret-token  ',
        MCP_HTTP_MAX_BODY_BYTES: '16777216',
        MCP_HTTP_MAX_TTS_BYTES: '8388608',
        MCP_HTTP_MAX_CONCURRENT_REQUESTS: '32',
        MCP_HTTP_LOG_LEVEL: 'warn',
        MCP_HTTP_LOG_FORMAT: 'json',
        MCP_HTTP_METRICS_ENABLED: '0',
        MCP_HTTP_METRICS_PATH: '/internal/metrics/',
        MCP_HTTP_METRICS_AUTH_TOKEN: '  scrape-secret  ',
      },
      { port: 9001, logLevel: 'debug', metricsEnabled: true },
    );

    expect(configured).toEqual({
      host: '0.0.0.0',
      port: 9001,
      path: '/custom/mcp',
      allowedHosts: ['mcp.example.com', 'localhost'],
      allowedOrigins: ['app.example.com'],
      authToken: 'secret-token',
      maxBodyBytes: 16_777_216,
      maxTtsBytes: 8_388_608,
      maxConcurrentRequests: 32,
      logLevel: 'debug',
      logFormat: 'json',
      metricsEnabled: true,
      metricsPath: '/internal/metrics',
      metricsAuthToken: 'scrape-secret',
    });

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
      expect(returnAudioEnum).toEqual(['auto', 'always']);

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
});
