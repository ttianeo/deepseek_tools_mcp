import { Client } from '@modelcontextprotocol/client';
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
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
});
