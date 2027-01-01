import { Client } from '@modelcontextprotocol/client';
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { DeepSeekClient } from '../src/client.js';
import { loadConfig } from '../src/config.js';
import { createServer, type ToolCallEvent } from '../src/server.js';
import { EXPECTED_BUILTIN_SKILL_NAMES } from '../src/skills.js';

const DIST_ENTRY = path.resolve(import.meta.dirname, '..', 'dist', 'index.js');
const PACKAGE_VERSION = (
  JSON.parse(readFileSync(path.resolve(import.meta.dirname, '..', 'package.json'), 'utf8')) as {
    version: string;
  }
).version;

describe('stdio server integration', () => {
  it('performs MCP handshake, exposes all 15 tools with schemas, and handles missing API key cleanly', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [DIST_ENTRY],
      env: {
        PATH: process.env.PATH ?? '',
      },
      stderr: 'pipe',
    });

    const client = new Client({ name: 'integration-test', version: '1.0.0' });
    await client.connect(transport);

    try {
      expect(client.getServerVersion()?.version).toBe(PACKAGE_VERSION);

      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([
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
      ]);

      // Confirm Zod v4 .describe() metadata survives JSON Schema conversion.
      const searchTool = tools.find((t) => t.name === 'deepseek_search');
      const queryProp = (searchTool?.inputSchema.properties as Record<string, { description?: string }> | undefined)?.query;
      expect(queryProp?.description).toContain('Search query');

      const chatTool = tools.find((t) => t.name === 'deepseek_create_chat_completion');
      const modelProp = (chatTool?.inputSchema.properties as Record<string, { description?: string }> | undefined)?.model;
      expect(modelProp?.description).toContain('deepseek-flash');

      // Confirm built-in SEP-2640 skills extension is advertised and readable.
      const skillsClient = new SkillsClient(client);
      expect(skillsClient.supported).toBe(true);
      const { skills, invalid } = await skillsClient.list();
      expect(invalid).toEqual([]);
      expect(skills.map((s) => s.frontmatter.name)).toEqual([...EXPECTED_BUILTIN_SKILL_NAMES]);

      // Missing DEEPSEEK_API_KEY returns actionable isError without crashing server.
      const missingKeyRes = await client.callTool({ name: 'deepseek_list_models', arguments: {} });
      expect(missingKeyRes.isError).toBe(true);
      expect((missingKeyRes.content as Array<{ text: string }>)[0]?.text).toContain('DEEPSEEK_API_KEY');

      // Invalid arguments return isError.
      const invalidArgsRes = await client.callTool({
        name: 'deepseek_search',
        arguments: { type: 'text', count: 999 },
      });
      expect(invalidArgsRes.isError).toBe(true);
    } finally {
      await client.close();
    }
  });

  it('captures input validation errors and outputSchema validation errors in onToolCall instrumentation', async () => {
    const started: string[] = [];
    const events: ToolCallEvent[] = [];

    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      // Invalid payload for deepseek_get_user_balance outputSchema (is_available must be boolean)
      new Response(JSON.stringify({ is_available: 'not-a-boolean', balance_infos: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const config = loadConfig({ DEEPSEEK_API_KEY: 'sk-instrumentation-test' });
    const dsClient = new DeepSeekClient(config, fetchMock);
    const server = createServer({
      config,
      client: dsClient,
      onToolCallStart: (name) => started.push(name),
      onToolCall: (event) => events.push(event),
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: 'instrumentation-test', version: '1.0.0' });

    await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);

    try {
      // 1. Input validation error must still be observed with outcome="error"
      const badInput = await mcpClient.callTool({
        name: 'deepseek_search',
        arguments: { type: 'text', count: 999 },
      });
      expect(badInput.isError).toBe(true);
      expect(started).toContain('deepseek_search');
      expect(events.find((e) => e.toolName === 'deepseek_search')).toMatchObject({
        toolName: 'deepseek_search',
        outcome: 'error',
      });

      // 2. Output validation error must be observed as outcome="error" (never mislabeled "ok")
      const badOutput = await mcpClient.callTool({
        name: 'deepseek_get_user_balance',
        arguments: {},
      });
      expect(badOutput.isError).toBe(true);
      expect(started).toContain('deepseek_get_user_balance');
      expect(events.find((e) => e.toolName === 'deepseek_get_user_balance')).toMatchObject({
        toolName: 'deepseek_get_user_balance',
        outcome: 'error',
        errorMessage: expect.stringMatching(/output validation|Structured content|boolean/i),
      });

      // 3. Unknown nonexistent tool must not pollute instrumentation cardinality
      await expect(
        mcpClient.callTool({
          name: 'nonexistent_tool_for_cardinality_check',
          arguments: {},
        }),
      ).rejects.toThrow(/not found/i);
      expect(started).not.toContain('nonexistent_tool_for_cardinality_check');
      expect(events.some((e) => e.toolName === 'nonexistent_tool_for_cardinality_check')).toBe(false);
    } finally {
      await Promise.all([mcpClient.close(), server.close()]);
    }
  });
});
