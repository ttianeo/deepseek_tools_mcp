import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeepSeekClient, type FetchLike } from '../src/client.js';
import type { DeepSeekConfig } from '../src/config.js';
import { createServer } from '../src/server.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'deepseek-mcp-tools-'));
  cleanups.push(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

async function setupConnectedClient(
  fetchImpl: FetchLike,
  configOverrides: Partial<DeepSeekConfig> = {},
) {
  const ttsOutputDir = await makeTempDir();
  const config: DeepSeekConfig = {
    apiKey: 'sk-mock-key',
    baseUrl: 'https://api.deepseek.com',
    timeoutMs: 5_000,
    ocrTimeoutMs: 5_000,
    ttsTimeoutMs: 5_000,
    asrTimeoutMs: 5_000,
    filesTimeoutMs: 5_000,
    ttsOutputDir,
    ttsMaxInlineBytes: 64,
    ...configOverrides,
  };
  const deepSeekClient = new DeepSeekClient(config, fetchImpl);
  const server = createServer({ config, client: deepSeekClient });
  const client = new Client({ name: 'test-client', version: '1.0.0' });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  cleanups.push(async () => {
    await client.close();
    await server.close();
  });

  return { client, ttsOutputDir };
}

describe('DeepSeek MCP tools', () => {
  it('lists all 11 tools with descriptions', async () => {
    const fetchMock = vi.fn<FetchLike>();
    const { client } = await setupConnectedClient(fetchMock);
    const { tools } = await client.listTools();

    expect(tools.map((t) => t.name).sort()).toEqual([
      'deepseek_asr',
      'deepseek_create_file',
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
    for (const tool of tools) {
      expect(tool.description?.length).toBeGreaterThan(20);
    }
  });

  it('calls deepseek_list_models and deepseek_get_user_balance', async () => {
    const fetchMock = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            object: 'list',
            data: [
              {
                id: 'deepseek-flash',
                object: 'model',
                owned_by: 'deepseek',
                name: 'DeepSeek-V4.1-Flash',
                context_window: 1048576,
              },
            ],
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            is_available: true,
            balance_infos: [
              {
                currency: 'USD',
                total_balance: '10.00',
                granted_balance: '2.00',
                topped_up_balance: '8.00',
              },
            ],
          }),
          { status: 200 },
        ),
      );

    const { client } = await setupConnectedClient(fetchMock);

    const modelsRes = await client.callTool({ name: 'deepseek_list_models', arguments: {} });
    expect(modelsRes.isError).toBeFalsy();
    expect(modelsRes.structuredContent).toMatchObject({
      object: 'list',
      data: [{ id: 'deepseek-flash' }],
    });

    const balanceRes = await client.callTool({ name: 'deepseek_get_user_balance', arguments: {} });
    expect(balanceRes.isError).toBeFalsy();
    expect(balanceRes.structuredContent).toMatchObject({
      is_available: true,
      balance_infos: [{ currency: 'USD', total_balance: '10.00' }],
    });
  });

  it('handles deepseek_search across text, text_to_image, and image_to_image modes', async () => {
    const dir = await makeTempDir();
    const imgPath = path.join(dir, 'query.png');
    await writeFile(imgPath, Buffer.from('fake-png-bytes'));

    const fetchMock = vi.fn<FetchLike>().mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { type: string };
      if (body.type === 'text') {
        return new Response(
          JSON.stringify({
            type: 'text',
            results: [
              {
                rerank_score: 2.5,
                title: 'Example',
                url: 'https://example.com',
                snippet: 'short',
                summary: 'long',
                content: '',
                site_name: 'Example',
                site_icon: null,
                date: '2026-06-01T08:00:00+08:00',
                authority: 3,
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          type: body.type,
          results: [
            {
              rerank_score: 2.1,
              title: 'Poster',
              url: 'https://example.com/poster',
              snippet: 'poster snippet',
              summary: 'poster summary',
              content: [{ type: 'text', text: 'Caption' }],
              site_name: null,
              site_icon: null,
              date: null,
              authority: 2,
              image: {
                image_alt: 'Poster image',
                url: 'https://example.com/img/temp',
                thumbnail_url: 'https://example.com/img/thumb',
              },
            },
          ],
        }),
        { status: 200 },
      );
    });

    const { client } = await setupConnectedClient(fetchMock);

    // Text search
    const textRes = await client.callTool({
      name: 'deepseek_search',
      arguments: { query: 'DeepSeek site:github.com', count: 5 },
    });
    expect(textRes.isError).toBeFalsy();
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({
      type: 'text',
      query: 'DeepSeek site:github.com',
      count: 5,
      need_content: false,
    });

    // Image search from URL + region
    const imgUrlRes = await client.callTool({
      name: 'deepseek_search',
      arguments: {
        type: 'image_to_image',
        image_url: 'https://example.com/photo.png',
        image_region: { x_min: 0.1, y_min: 0.2, x_max: 0.8, y_max: 0.9 },
        query: 'similar',
      },
    });
    expect(imgUrlRes.isError).toBeFalsy();
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toMatchObject({
      type: 'image_to_image',
      image: {
        url: 'https://example.com/photo.png',
        region: { x_min: 0.1, y_min: 0.2, x_max: 0.8, y_max: 0.9 },
      },
      query: 'similar',
    });

    // Image search from local file path
    const imgPathRes = await client.callTool({
      name: 'deepseek_search',
      arguments: {
        type: 'image_to_image',
        image_path: imgPath,
      },
    });
    expect(imgPathRes.isError).toBeFalsy();
    expect(JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body))).toMatchObject({
      type: 'image_to_image',
      image: { base64: Buffer.from('fake-png-bytes').toString('base64') },
    });

    // Invalid combinations rejected by Zod schema
    const badTextWithImage = await client.callTool({
      name: 'deepseek_search',
      arguments: { type: 'text', query: 'abc', image_url: 'https://example.com/a.png' },
    });
    expect(badTextWithImage.isError).toBe(true);

    const badImgNoSource = await client.callTool({
      name: 'deepseek_search',
      arguments: { type: 'image_to_image', query: 'abc' },
    });
    expect(badImgNoSource.isError).toBe(true);

    const badRegion = await client.callTool({
      name: 'deepseek_search',
      arguments: {
        type: 'image_to_image',
        image_url: 'https://example.com/a.png',
        image_region: { x_min: 0.8, x_max: 0.2 },
      },
    });
    expect(badRegion.isError).toBe(true);
  });

  it('handles deepseek_fetch and rejects invalid URLs', async () => {
    const fetchMock = vi.fn<FetchLike>().mockResolvedValue(
      new Response(JSON.stringify({ title: 'Docs', content: '# Docs\n\nHello' }), { status: 200 }),
    );
    const { client } = await setupConnectedClient(fetchMock);

    const ok = await client.callTool({
      name: 'deepseek_fetch',
      arguments: { url: 'https://api-docs.deepseek.com/' },
    });
    expect(ok.isError).toBeFalsy();
    expect(ok.structuredContent).toEqual({ title: 'Docs', content: '# Docs\n\nHello' });

    const bad = await client.callTool({
      name: 'deepseek_fetch',
      arguments: { url: 'https://user:secret@example.com/' },
    });
    expect(bad.isError).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('handles deepseek_ocr multipart fields, leading newlines, and embedded errors', async () => {
    const dir = await makeTempDir();
    const docPath = path.join(dir, 'doc.pdf');
    await writeFile(docPath, Buffer.from('%PDF-1.4'));

    const fetchMock = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(
        new Response(
          '\n\n' +
            JSON.stringify({
              id: 'ocr-123',
              object: 'ocr.result',
              created: 1762790000,
              purpose: 'text_recognition',
              page_count: 1,
              pages: [{ index: 0, text: '<｜ref｜>Title<｜/ref｜>', finish_reason: 'length' }],
              usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
            }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          '\n' +
            JSON.stringify({
              error: {
                message: 'OCR did not finish in time',
                type: 'gateway_timeout_error',
                param: null,
                code: 'gateway_timeout_error',
              },
            }),
          { status: 200 },
        ),
      );

    const { client } = await setupConnectedClient(fetchMock);

    const ok = await client.callTool({
      name: 'deepseek_ocr',
      arguments: { purpose: 'text_recognition', file_path: docPath },
    });
    expect(ok.isError).toBeFalsy();
    expect(ok.structuredContent).toMatchObject({
      id: 'ocr-123',
      pages: [{ index: 0, text: '<｜ref｜>Title<｜/ref｜>', finish_reason: 'length' }],
    });

    // Verify ONLY "purpose" and "file" fields were sent
    const formData = fetchMock.mock.calls[0]?.[1]?.body as FormData;
    expect(Array.from(formData.keys()).sort()).toEqual(['file', 'purpose']);
    expect(formData.get('purpose')).toBe('text_recognition');

    // Embedded HTTP 200 error via base64 input
    const errRes = await client.callTool({
      name: 'deepseek_ocr',
      arguments: {
        purpose: 'rich_layout_recognition',
        file_base64: Buffer.from('%PDF').toString('base64'),
        filename: 'scan.pdf',
      },
    });
    expect(errRes.isError).toBe(true);
    expect((errRes.content as Array<{ text: string }>)[0]?.text).toContain('OCR did not finish in time');
  });

  it('handles deepseek_tts file writes, return_audio modes, limits, and stream failure cleanup', async () => {
    const smallWav = Buffer.alloc(32, 7);
    const largePcm = Buffer.alloc(128, 9);

    const fetchMock = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(
        new Response(smallWav, { status: 200, headers: { 'content-type': 'audio/wav' } }),
      )
      .mockResolvedValueOnce(
        new Response(largePcm, { status: 200, headers: { 'content-type': 'audio/pcm' } }),
      )
      .mockResolvedValueOnce(
        new Response(largePcm, { status: 200, headers: { 'content-type': 'audio/pcm' } }),
      )
      .mockResolvedValueOnce(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array([1, 2, 3]));
              controller.error(new Error('stream interrupted'));
            },
          }),
          { status: 200, headers: { 'content-type': 'audio/wav' } },
        ),
      );

    const { client, ttsOutputDir } = await setupConnectedClient(fetchMock, { ttsMaxInlineBytes: 64 });

    // Small WAV with return_audio: auto -> saved + inline audio included
    const explicitPath = path.join(ttsOutputDir, 'sub', 'hello.wav');
    const res1 = await client.callTool({
      name: 'deepseek_tts',
      arguments: { text: 'Hello world', voice_id: 'stella', output_path: explicitPath },
    });
    expect(res1.isError).toBeFalsy();
    expect(res1.structuredContent).toMatchObject({
      output_path: explicitPath,
      format: 'wav',
      mime_type: 'audio/wav',
      byte_length: 32,
      audio_included: true,
    });
    expect((await readFile(explicitPath)).equals(smallWav)).toBe(true);
    const content1 = res1.content as Array<{ type: string; data?: string; mimeType?: string }>;
    expect(content1.some((c) => c.type === 'audio' && c.mimeType === 'audio/wav')).toBe(true);

    // Large PCM (>64B) with return_audio: auto -> saved to auto path, inline omitted
    const res2 = await client.callTool({
      name: 'deepseek_tts',
      arguments: { text: 'Longer output', format: 'pcm', return_audio: 'auto' },
    });
    expect(res2.isError).toBeFalsy();
    expect(res2.structuredContent).toMatchObject({
      format: 'pcm',
      mime_type: 'audio/pcm',
      byte_length: 128,
      audio_included: false,
    });
    const content2 = res2.content as Array<{ type: string }>;
    expect(content2.some((c) => c.type === 'audio')).toBe(false);

    // Large PCM with return_audio: always -> inline included
    const res3 = await client.callTool({
      name: 'deepseek_tts',
      arguments: { text: 'Force inline', format: 'pcm', return_audio: 'always' },
    });
    expect(res3.isError).toBeFalsy();
    const content3 = res3.content as Array<{ type: string; mimeType?: string }>;
    expect(content3.some((c) => c.type === 'audio' && c.mimeType === 'audio/pcm')).toBe(true);

    // Interrupted stream -> error + no target file or leftover .tmp file
    const brokenDir = await makeTempDir();
    const brokenPath = path.join(brokenDir, 'broken.wav');
    const res4 = await client.callTool({
      name: 'deepseek_tts',
      arguments: { text: 'Cut off', output_path: brokenPath },
    });
    expect(res4.isError).toBe(true);
    expect(existsSync(brokenPath)).toBe(false);
    expect(await readdir(brokenDir)).toEqual([]);

    // Exceeds 10,000 billed chars (5,001 Han chars = 10,002 billed)
    const tooManyChars = await client.callTool({
      name: 'deepseek_tts',
      arguments: { text: '中'.repeat(5_001) },
    });
    expect(tooManyChars.isError).toBe(true);
    expect((tooManyChars.content as Array<{ text: string }>)[0]?.text).toContain('10,000');
  });

  it('handles deepseek_asr with file_path and file_base64', async () => {
    const dir = await makeTempDir();
    const audioPath = path.join(dir, 'speech.wav');
    await writeFile(audioPath, Buffer.from('RIFF-fake-wav'));

    const fetchMock = vi.fn<FetchLike>().mockImplementation(async () => {
      return new Response(
        JSON.stringify({
          request_id: 'req-1',
          text: 'Hello from DeepSeek',
          duration_ms: 1500,
        }),
        { status: 200 },
      );
    });

    const { client } = await setupConnectedClient(fetchMock);

    const res1 = await client.callTool({
      name: 'deepseek_asr',
      arguments: { file_path: audioPath },
    });
    expect(res1.isError).toBeFalsy();
    expect(res1.structuredContent).toEqual({
      request_id: 'req-1',
      text: 'Hello from DeepSeek',
      duration_ms: 1500,
    });
    const formData = fetchMock.mock.calls[0]?.[1]?.body as FormData;
    expect(Array.from(formData.keys())).toEqual(['file']);

    const res2 = await client.callTool({
      name: 'deepseek_asr',
      arguments: {
        file_base64: Buffer.from('OggS-fake').toString('base64'),
        filename: 'voice.ogg',
      },
    });
    expect(res2.isError).toBeFalsy();

    // Missing filename with base64 rejected
    const bad = await client.callTool({
      name: 'deepseek_asr',
      arguments: { file_base64: Buffer.from('abc').toString('base64') },
    });
    expect(bad.isError).toBe(true);
  });

  it('handles deepseek_create_file with purpose ordering, expiration, and validation', async () => {
    const dir = await makeTempDir();
    const docPath = path.join(dir, 'report.pdf');
    await writeFile(docPath, Buffer.from('%PDF-1.4'));

    const fetchMock = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: 'file-api-doc-1',
            object: 'file',
            bytes: 8,
            created_at: 1762790000,
            filename: 'report.pdf',
            purpose: 'text_recognition',
            expires_at: 1762793600,
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: 'file-api-img-1',
            object: 'file',
            bytes: 4,
            created_at: 1762790001,
            filename: 'photo.png',
            purpose: 'user_data',
          }),
          { status: 200 },
        ),
      );

    const { client } = await setupConnectedClient(fetchMock);

    // Local file path with expiration -> verify "purpose" appears BEFORE "file"
    const res1 = await client.callTool({
      name: 'deepseek_create_file',
      arguments: {
        purpose: 'text_recognition',
        file_path: docPath,
        expires_after_seconds: 3_600,
      },
    });
    expect(res1.isError).toBeFalsy();
    expect(res1.structuredContent).toMatchObject({
      id: 'file-api-doc-1',
      purpose: 'text_recognition',
      expires_at: 1762793600,
    });
    const form1 = fetchMock.mock.calls[0]?.[1]?.body as FormData;
    expect(Array.from(form1.keys())).toEqual([
      'purpose',
      'expires_after[anchor]',
      'expires_after[seconds]',
      'file',
    ]);
    expect(form1.get('purpose')).toBe('text_recognition');
    expect(form1.get('expires_after[anchor]')).toBe('created_at');
    expect(form1.get('expires_after[seconds]')).toBe('3600');
    const file1 = form1.get('file') as File;
    expect(file1.name).toBe('report.pdf');
    expect(Buffer.from(await file1.arrayBuffer()).equals(Buffer.from('%PDF-1.4'))).toBe(true);

    // Base64 upload without expiration
    const res2 = await client.callTool({
      name: 'deepseek_create_file',
      arguments: {
        purpose: 'user_data',
        file_base64: Buffer.from('PNG!').toString('base64'),
        filename: 'photo.png',
      },
    });
    expect(res2.isError).toBeFalsy();
    const form2 = fetchMock.mock.calls[1]?.[1]?.body as FormData;
    expect(Array.from(form2.keys())).toEqual(['purpose', 'file']);
    expect(form2.get('purpose')).toBe('user_data');
    const file2 = form2.get('file') as File;
    expect(file2.name).toBe('photo.png');
    expect(Buffer.from(await file2.arrayBuffer()).equals(Buffer.from('PNG!'))).toBe(true);

    // 33 MiB non-image user_data file rejected locally (32 MiB limit)
    const { open } = await import('node:fs/promises');
    const largeTextPath = path.join(dir, 'large.txt');
    const largeTextHandle = await open(largeTextPath, 'w');
    try {
      await largeTextHandle.write(Buffer.from('plain text content'), 0);
      await largeTextHandle.truncate(33 * 1024 * 1024);
    } finally {
      await largeTextHandle.close();
    }
    const callsBeforeLargeText = fetchMock.mock.calls.length;
    const tooLargeText = await client.callTool({
      name: 'deepseek_create_file',
      arguments: {
        purpose: 'user_data',
        file_path: largeTextPath,
      },
    });
    expect(tooLargeText.isError).toBe(true);
    expect((tooLargeText.content as Array<{ text: string }>)[0]?.text).toContain('32 MiB');
    expect(fetchMock).toHaveBeenCalledTimes(callsBeforeLargeText);

    // 33 MiB image (PNG magic header) under user_data passes local 64 MiB limit
    const largePngPath = path.join(dir, 'large.bin');
    const largePngHandle = await open(largePngPath, 'w');
    try {
      await largePngHandle.write(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        0,
      );
      await largePngHandle.truncate(33 * 1024 * 1024);
    } finally {
      await largePngHandle.close();
    }
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: 'file-api-img-big',
          object: 'file',
          bytes: 33 * 1024 * 1024,
          created_at: 1762790002,
          filename: 'large.bin',
          purpose: 'user_data',
        }),
        { status: 200 },
      ),
    );
    const largeImgRes = await client.callTool({
      name: 'deepseek_create_file',
      arguments: {
        purpose: 'user_data',
        file_path: largePngPath,
      },
    });
    expect(largeImgRes.isError).toBeFalsy();
    expect(fetchMock).toHaveBeenCalledTimes(callsBeforeLargeText + 1);
    const form3 = fetchMock.mock.calls[callsBeforeLargeText]?.[1]?.body as FormData;
    expect(form3.get('purpose')).toBe('user_data');
    expect((form3.get('file') as File).size).toBe(33 * 1024 * 1024);

    // Filename exceeding 512 UTF-8 bytes
    const tooLongName = await client.callTool({
      name: 'deepseek_create_file',
      arguments: {
        purpose: 'user_data',
        file_base64: Buffer.from('abc').toString('base64'),
        filename: `${'a'.repeat(513)}.txt`,
      },
    });
    expect(tooLongName.isError).toBe(true);
    expect((tooLongName.content as Array<{ text: string }>)[0]?.text).toContain('512');

    // Out-of-range expiration rejected by schema
    const badExpiry = await client.callTool({
      name: 'deepseek_create_file',
      arguments: {
        purpose: 'user_data',
        file_base64: Buffer.from('abc').toString('base64'),
        filename: 'a.txt',
        expires_after_seconds: 100,
      },
    });
    expect(badExpiry.isError).toBe(true);
  });

  it('handles deepseek_list_files, deepseek_retrieve_file, and deepseek_delete_file', async () => {
    const fetchMock = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            object: 'list',
            data: [
              {
                id: 'file-api-1',
                object: 'file',
                bytes: 100,
                created_at: 1700000000,
                filename: 'img.jpg',
                purpose: 'user_data',
              },
            ],
            first_id: 'file-api-1',
            last_id: 'file-api-1',
            has_more: false,
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            object: 'list',
            data: [],
            first_id: null,
            last_id: null,
            has_more: false,
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: 'file-api-1',
            object: 'file',
            bytes: 100,
            created_at: 1700000000,
            filename: 'img.jpg',
            purpose: 'user_data',
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: 'file-api-1',
            object: 'file',
            deleted: true,
          }),
          { status: 200 },
        ),
      );

    const { client } = await setupConnectedClient(fetchMock);

    // List with filters & pagination
    const listRes = await client.callTool({
      name: 'deepseek_list_files',
      arguments: {
        after: 'file-api-0',
        limit: 20,
        order: 'desc',
        purpose: 'user_data',
      },
    });
    expect(listRes.isError).toBeFalsy();
    expect(listRes.structuredContent).toMatchObject({
      object: 'list',
      has_more: false,
      data: [{ id: 'file-api-1' }],
    });
    const listUrl = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(listUrl.pathname).toBe('/files');
    expect(listUrl.searchParams.get('after')).toBe('file-api-0');
    expect(listUrl.searchParams.get('limit')).toBe('20');
    expect(listUrl.searchParams.get('order')).toBe('desc');
    expect(listUrl.searchParams.get('purpose')).toBe('user_data');

    // Empty list with null cursor fields
    const emptyRes = await client.callTool({
      name: 'deepseek_list_files',
      arguments: {},
    });
    expect(emptyRes.isError).toBeFalsy();
    expect(emptyRes.structuredContent).toMatchObject({
      object: 'list',
      data: [],
      first_id: null,
      last_id: null,
      has_more: false,
    });

    // Retrieve file
    const retrieveRes = await client.callTool({
      name: 'deepseek_retrieve_file',
      arguments: { file_id: 'file-api-1' },
    });
    expect(retrieveRes.isError).toBeFalsy();
    expect(retrieveRes.structuredContent).toMatchObject({ id: 'file-api-1', filename: 'img.jpg' });
    expect(fetchMock.mock.calls[2]?.[0]).toBe('https://api.deepseek.com/files/file-api-1');
    expect(fetchMock.mock.calls[2]?.[1]?.method).toBe('GET');

    // Delete file
    const deleteRes = await client.callTool({
      name: 'deepseek_delete_file',
      arguments: { file_id: 'file-api-1' },
    });
    expect(deleteRes.isError).toBeFalsy();
    expect(deleteRes.structuredContent).toEqual({
      id: 'file-api-1',
      object: 'file',
      deleted: true,
    });
    expect(fetchMock.mock.calls[3]?.[0]).toBe('https://api.deepseek.com/files/file-api-1');
    expect(fetchMock.mock.calls[3]?.[1]?.method).toBe('DELETE');

    // Invalid file IDs rejected before network call
    const badRetrieve = await client.callTool({
      name: 'deepseek_retrieve_file',
      arguments: { file_id: '../models' },
    });
    expect(badRetrieve.isError).toBe(true);

    const badDelete = await client.callTool({
      name: 'deepseek_delete_file',
      arguments: { file_id: 'file-api-1?force=true' },
    });
    expect(badDelete.isError).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});
