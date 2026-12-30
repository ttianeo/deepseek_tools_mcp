import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { DeepSeekClient } from '../src/client.js';
import {
  DEFAULT_HTTP_HOST,
  DEFAULT_HTTP_MAX_BODY_BYTES,
  DEFAULT_HTTP_PATH,
  DEFAULT_HTTP_PORT,
  isLoopbackHost,
  loadConfig,
  loadHttpConfig,
  loadTransportMode,
  parseCliArgs,
} from '../src/config.js';
import { startHttpServer } from '../src/http.js';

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
      ]),
    ).toEqual({
      help: false,
      transport: 'http',
      host: '0.0.0.0',
      port: 8080,
      path: '/api/mcp',
    });
  });

  it('rejects invalid CLI arguments', () => {
    expect(() => parseCliArgs(['--unknown'])).toThrow(/Unknown CLI option/);
    expect(() => parseCliArgs(['--transport'])).toThrow(/Missing value for --transport/);
    expect(() => parseCliArgs(['--transport', 'ws'])).toThrow(/Invalid --transport/);
    expect(() => parseCliArgs(['--port', '70000'])).toThrow(/Invalid --port/);
    expect(() => parseCliArgs(['--port', '-1'])).toThrow(/Missing value for --port/);
    expect(() => parseCliArgs(['--path', '/mcp?foo=bar'])).toThrow(/Invalid --path/);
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
      },
      { port: 9001 },
    );

    expect(configured).toEqual({
      host: '0.0.0.0',
      port: 9001,
      path: '/custom/mcp',
      allowedHosts: ['mcp.example.com', 'localhost'],
      allowedOrigins: ['app.example.com'],
      authToken: 'secret-token',
      maxBodyBytes: 16_777_216,
    });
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
});

describe('Streamable HTTP server integration', () => {
  it('serves MCP clients over Streamable HTTP, lists all 15 tools, and invokes tools', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          object: 'list',
          data: [{ id: 'deepseek-flash', object: 'model', owned_by: 'deepseek' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const config = loadConfig({ DEEPSEEK_API_KEY: 'sk-http-test' });
    const deepSeekClient = new DeepSeekClient(config, fetchMock);

    const running = await startHttpServer({
      config,
      client: deepSeekClient,
      httpConfig: loadHttpConfig({ MCP_HTTP_PORT: '0' }),
    });

    const client = new Client({ name: 'http-integration-test', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(running.url));

    try {
      await client.connect(transport);

      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual(EXPECTED_TOOL_NAMES);

      const searchTool = tools.find((t) => t.name === 'deepseek_search');
      const queryProp = (searchTool?.inputSchema.properties as Record<string, { description?: string }> | undefined)
        ?.query;
      expect(queryProp?.description).toContain('Search query');

      const modelsRes = await client.callTool({ name: 'deepseek_list_models', arguments: {} });
      expect(modelsRes.isError).toBeUndefined();
      expect(modelsRes.structuredContent).toEqual({
        object: 'list',
        data: [{ id: 'deepseek-flash', object: 'model', owned_by: 'deepseek' }],
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Invalid arguments still return isError cleanly.
      const invalidRes = await client.callTool({
        name: 'deepseek_search',
        arguments: { type: 'text', count: 999 },
      });
      expect(invalidRes.isError).toBe(true);
    } finally {
      await client.close();
      await running.close();
    }
  });

  it('supports 2025-era stateless Streamable HTTP JSON-RPC requests', async () => {
    const running = await startHttpServer({
      config: loadConfig({}),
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

  it('enforces MCP_HTTP_AUTH_TOKEN and maxBodyBytes when configured', async () => {
    const running = await startHttpServer({
      config: loadConfig({}),
      httpConfig: loadHttpConfig({
        MCP_HTTP_PORT: '0',
        MCP_HTTP_AUTH_TOKEN: 'top-secret-bearer',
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
          authorization: 'Bearer top-secret-bearer',
        },
        body: JSON.stringify({ padding: 'x'.repeat(512) }),
      });
      expect(oversized.status).toBe(413);

      // Valid token with StreamableHTTPClientTransport succeeds
      const client = new Client({ name: 'authed-client', version: '1.0.0' });
      const transport = new StreamableHTTPClientTransport(new URL(running.url), {
        requestInit: {
          headers: {
            Authorization: 'Bearer top-secret-bearer',
          },
        },
      });
      try {
        await client.connect(transport);
        const { tools } = await client.listTools();
        expect(tools.length).toBe(15);

        // Missing DEEPSEEK_API_KEY still returns actionable isError
        const res = await client.callTool({ name: 'deepseek_list_models', arguments: {} });
        expect(res.isError).toBe(true);
        expect((res.content as Array<{ text: string }>)[0]?.text).toContain('DEEPSEEK_API_KEY');
      } finally {
        await client.close();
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
    expect(helpOutput.stdout).toContain('MCP_HTTP_PORT');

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
});
