import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_HTTP_HOST,
  DEFAULT_HTTP_LOG_FORMAT,
  DEFAULT_HTTP_LOG_LEVEL,
  DEFAULT_HTTP_MAX_BODY_BYTES,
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
      ]),
    ).toEqual({
      help: false,
      transport: 'http',
      host: '0.0.0.0',
      port: 8080,
      path: '/api/mcp',
      logLevel: 'debug',
      logFormat: 'json',
    });
    expect(parseCliArgs(['--log-level=silent', '--log-format', 'text'])).toEqual({
      help: false,
      logLevel: 'silent',
      logFormat: 'text',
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
      logLevel: DEFAULT_HTTP_LOG_LEVEL,
      logFormat: DEFAULT_HTTP_LOG_FORMAT,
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
        MCP_HTTP_LOG_LEVEL: 'warn',
        MCP_HTTP_LOG_FORMAT: 'json',
      },
      { port: 9001, logLevel: 'debug' },
    );

    expect(configured).toEqual({
      host: '0.0.0.0',
      port: 9001,
      path: '/custom/mcp',
      allowedHosts: ['mcp.example.com', 'localhost'],
      allowedOrigins: ['app.example.com'],
      authToken: 'secret-token',
      maxBodyBytes: 16_777_216,
      logLevel: 'debug',
      logFormat: 'json',
    });

    expect(() => loadHttpConfig({ MCP_HTTP_LOG_LEVEL: 'trace' })).toThrow(/MCP_HTTP_LOG_LEVEL/);
    expect(() => loadHttpConfig({ MCP_HTTP_LOG_FORMAT: 'xml' })).toThrow(/MCP_HTTP_LOG_FORMAT/);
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
});
