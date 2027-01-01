import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { SKILLS_EXTENSION_ID, SkillsClient } from '@modelcontextprotocol/client/ext/skills';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import type { SkillWarning } from '@modelcontextprotocol/server/ext/skills';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { loadConfig, loadHttpConfig } from '../src/config.js';
import { startHttpServer } from '../src/http.js';
import {
  BUILTIN_SKILLS_DIR,
  EXPECTED_BUILTIN_SKILL_NAMES,
  loadBuiltinSkills,
} from '../src/skills.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const DIST_ENTRY = path.resolve(REPO_ROOT, 'dist', 'index.js');

const EXPECTED_SKILL_URIS = EXPECTED_BUILTIN_SKILL_NAMES.map((name) => `skill://${name}/SKILL.md`);

async function assertAllSkillsServed(client: Client): Promise<void> {
  const skillsClient = new SkillsClient(client);
  expect(skillsClient.supported).toBe(true);
  expect(skillsClient.directoryRead).toBe(true);

  const listing = await skillsClient.list();
  expect(listing.invalid).toEqual([]);
  expect(listing.skills.map((skill) => skill.frontmatter.name)).toEqual([
    ...EXPECTED_BUILTIN_SKILL_NAMES,
  ]);
  expect(listing.skills.map((skill) => skill.uri)).toEqual(EXPECTED_SKILL_URIS);

  const listedResources = await client.listResources();
  expect(listedResources.resources.map((resource) => resource.uri)).toEqual(EXPECTED_SKILL_URIS);

  for (const skill of listing.skills) {
    const fetched = await skillsClient.get(skill.uri);
    expect(fetched.skill).toEqual(skill);

    const file = await skillsClient.read(skill);
    expect(file.verified).toBe(true);
    expect(file.uri).toBe(skill.uri);
    expect(file.frontmatter).toEqual(skill.frontmatter);
    expect(file.body?.trim().length).toBeGreaterThan(100);
    expect(file.text).toContain(`name: ${skill.frontmatter.name}`);

    const resourceResult = await client.readResource({ uri: skill.uri });
    expect(resourceResult.contents).toHaveLength(1);
    const content = resourceResult.contents[0]!;
    expect('text' in content ? content.text : '').toBe(file.text);

    const dirUri = skill.uri.slice(0, -'/SKILL.md'.length);
    const dirResult = await skillsClient.readDirectory(dirUri);
    expect(dirResult.resources.map((entry) => entry.uri)).toEqual([skill.uri]);
  }
}

describe('built-in DeepSeek MCP skills', () => {
  it('loads all 4 built-in skills in strict mode with zero warnings and clean skill:// URIs', async () => {
    expect(BUILTIN_SKILLS_DIR).toBe(path.join(REPO_ROOT, 'skills'));

    const onWarning = vi.fn<(warning: SkillWarning) => void>();
    const catalog = await loadBuiltinSkills({ strict: true, onWarning });

    expect(onWarning).not.toHaveBeenCalled();
    expect(catalog.id).toBe(SKILLS_EXTENSION_ID);
    expect(catalog.entries.map((entry) => entry.frontmatter.name)).toEqual([
      ...EXPECTED_BUILTIN_SKILL_NAMES,
    ]);
    expect(catalog.entries.map((entry) => entry.uri)).toEqual(EXPECTED_SKILL_URIS);

    for (const entry of catalog.entries) {
      expect(entry.frontmatter.description.length).toBeGreaterThan(20);
      expect(entry.frontmatter.description.length).toBeLessThanOrEqual(1024);
      expect(Array.isArray(entry.resources)).toBe(true);
      if (Array.isArray(entry.resources)) {
        const manifest = entry.resources.find((r) => r.uri === entry.uri);
        expect(manifest).toBeDefined();
        expect(manifest?.digest).toMatch(/^sha256:[\da-f]{64}$/);
        expect(manifest?.size).toBeGreaterThan(200);
      }
    }
  });

  it('serves all 4 verified skills over stdio (built dist/index.js) via SkillsClient and standard resources', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [DIST_ENTRY],
      env: {
        PATH: process.env.PATH ?? '',
      },
      stderr: 'pipe',
    });

    const client = new Client({ name: 'skills-stdio-test', version: '1.0.0' });
    await client.connect(transport);

    try {
      await assertAllSkillsServed(client);
    } finally {
      await client.close();
    }
  });

  it('serves all 4 verified skills over Streamable HTTP via SkillsClient and standard resources', async () => {
    const running = await startHttpServer({
      config: loadConfig({}),
      httpConfig: loadHttpConfig({ MCP_HTTP_PORT: '0', MCP_HTTP_LOG_LEVEL: 'silent' }),
    });

    const client = new Client({ name: 'skills-http-test', version: '1.0.0' });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(running.url)));
      await assertAllSkillsServed(client);
    } finally {
      await client.close();
      await running.close();
    }
  });

  it('disables built-in skills cleanly when startHttpServer receives skills: null', async () => {
    const running = await startHttpServer({
      config: loadConfig({}),
      httpConfig: loadHttpConfig({ MCP_HTTP_PORT: '0', MCP_HTTP_LOG_LEVEL: 'silent' }),
      skills: null,
    });

    const client = new Client(
      { name: 'skills-disabled-http-test', version: '1.0.0' },
      { logger: {} },
    );
    try {
      expect(running.skills).toBeUndefined();
      await client.connect(new StreamableHTTPClientTransport(new URL(running.url)));

      const skillsClient = new SkillsClient(client);
      expect(skillsClient.supported).toBe(false);
      expect(skillsClient.directoryRead).toBe(false);

      const listing = await skillsClient.list();
      expect(listing.skills).toEqual([]);
      expect(listing.invalid).toEqual([]);
    } finally {
      await client.close();
      await running.close();
    }
  });

  it('forwards custom cacheHint options through loadBuiltinSkills and startHttpServer', async () => {
    const customSkills = await loadBuiltinSkills({
      strict: true,
      cacheHint: { ttlMs: 60_000, cacheScope: 'public' },
    });
    const running = await startHttpServer({
      config: loadConfig({}),
      httpConfig: loadHttpConfig({ MCP_HTTP_PORT: '0', MCP_HTTP_LOG_LEVEL: 'silent' }),
      skills: customSkills,
    });

    const client = new Client({ name: 'skills-cache-hint-test', version: '1.0.0' });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(running.url)));
      const skillsClient = new SkillsClient(client);
      const listing = await skillsClient.list();
      expect(listing.skills).toHaveLength(EXPECTED_BUILTIN_SKILL_NAMES.length);

      // @modelcontextprotocol/client@2.6.0 negotiates 2025-11-25 legacy envelopes,
      // which omit ttlMs/cacheScope; verify cacheHint propagation over 2026-07-28 directly.
      const modernResponse = await fetch(running.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2026-07-28',
          'mcp-method': 'skills/list',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'skills/list',
          params: {
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          },
        }),
      });
      expect(modernResponse.status).toBe(200);
      const payload = (await modernResponse.json()) as {
        result?: {
          skills?: unknown[];
          ttlMs?: number;
          cacheScope?: string;
        };
      };
      expect(payload.result?.skills).toHaveLength(EXPECTED_BUILTIN_SKILL_NAMES.length);
      expect(payload.result?.ttlMs).toBe(60_000);
      expect(payload.result?.cacheScope).toBe('public');
    } finally {
      await client.close();
      await running.close();
    }
  });
});
