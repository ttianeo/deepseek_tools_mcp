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
    inferenceTimeoutMs: 5_000,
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
  it('lists all 15 tools with descriptions', async () => {
    const fetchMock = vi.fn<FetchLike>();
    const { client } = await setupConnectedClient(fetchMock);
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

  it('calls deepseek_create_chat_completion, routes beta prefix, and validates constraints', async () => {
    const mockChatResponse = {
      id: 'chatcmpl-1',
      object: 'chat.completion',
      created: 1793084842,
      model: 'deepseek-flash',
      choices: [
        {
          index: 0,
          finish_reason: 'stop',
          message: { role: 'assistant', content: 'Hello!' },
          logprobs: null,
        },
      ],
      usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 },
      system_fingerprint: 'fp-1',
    };

    const fetchMock = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(new Response(JSON.stringify(mockChatResponse), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(mockChatResponse), { status: 200 }));

    const { client } = await setupConnectedClient(fetchMock);

    // Standard /chat/completions call with web tool and required tool_choice (allowed with web tools)
    const standardRes = await client.callTool({
      name: 'deepseek_create_chat_completion',
      arguments: {
        model: 'deepseek-flash',
        messages: [
          { role: 'latest_reminder', content: '2026-12-29,星期二,东京,Web,中文' },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Describe this' },
              { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=', detail: 'low' } },
              { type: 'file', file_id: 'file-api-img1' },
            ],
          },
        ],
        tools: [{ type: 'deepseek_web_search' }],
        tool_choice: 'required',
        title: { enabled: true },
        safety_check: { level: 'high' },
      },
    });
    expect(standardRes.isError).toBeFalsy();
    expect(standardRes.structuredContent).toMatchObject({ id: 'chatcmpl-1' });
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://api.deepseek.com/chat/completions');
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({
      model: 'deepseek-flash',
      stream: false,
      tool_choice: 'required',
    });

    // Beta prefix continuation routes to /beta/chat/completions
    const betaRes = await client.callTool({
      name: 'deepseek_create_chat_completion',
      arguments: {
        model: 'deepseek-flash',
        messages: [
          { role: 'user', content: 'Write a haiku' },
          { role: 'assistant', content: 'Soft wind', prefix: true, reasoning_content: 'Start gently.' },
        ],
      },
    });
    expect(betaRes.isError).toBeFalsy();
    expect(fetchMock.mock.calls[1]?.[0]).toBe('https://api.deepseek.com/beta/chat/completions');

    // Invalid: latest_reminder not followed by user
    const badReminder = await client.callTool({
      name: 'deepseek_create_chat_completion',
      arguments: {
        model: 'deepseek-flash',
        messages: [
          { role: 'latest_reminder', content: '2026-12-29,星期二,东京,Web,中文' },
          { role: 'system', content: 'hi' },
        ],
      },
    });
    expect(badReminder.isError).toBe(true);

    // Invalid: file with both file_id and file_data
    const badFile = await client.callTool({
      name: 'deepseek_create_chat_completion',
      arguments: {
        model: 'deepseek-flash',
        messages: [
          {
            role: 'user',
            content: [{ type: 'file', file_id: 'file-1', file_data: 'data:image/png;base64,YQ==' }],
          },
        ],
      },
    });
    expect(badFile.isError).toBe(true);

    // Invalid: named function tool_choice in thinking mode
    const badToolChoice = await client.callTool({
      name: 'deepseek_create_chat_completion',
      arguments: {
        model: 'deepseek-flash',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ type: 'function', function: { name: 'get_time' } }],
        tool_choice: { type: 'function', function: { name: 'get_time' } },
      },
    });
    expect(badToolChoice.isError).toBe(true);

    // Invalid: required tool_choice in thinking mode without web tools
    const badRequired = await client.callTool({
      name: 'deepseek_create_chat_completion',
      arguments: {
        model: 'deepseek-flash',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ type: 'function', function: { name: 'get_time' } }],
        tool_choice: 'required',
      },
    });
    expect(badRequired.isError).toBe(true);

    // Invalid: top_logprobs without logprobs: true
    const badLogprobs = await client.callTool({
      name: 'deepseek_create_chat_completion',
      arguments: {
        model: 'deepseek-flash',
        messages: [{ role: 'user', content: 'hi' }],
        top_logprobs: 5,
      },
    });
    expect(badLogprobs.isError).toBe(true);

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('calls deepseek_create_response and enforces Responses API constraints', async () => {
    const mockResponse = {
      id: 'resp-1',
      object: 'response',
      created_at: 1793084842,
      status: 'completed',
      model: 'deepseek-flash',
      output: [
        {
          type: 'message',
          id: 'msg-1',
          status: 'completed',
          role: 'assistant',
          content: [{ type: 'output_text', text: '{"ok":true}' }],
        },
      ],
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    };

    const fetchMock = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(new Response(JSON.stringify(mockResponse), { status: 200 }));

    const { client } = await setupConnectedClient(fetchMock);

    const okRes = await client.callTool({
      name: 'deepseek_create_response',
      arguments: {
        model: 'deepseek-flash',
        instructions: 'Return JSON only.',
        input: [
          {
            role: 'user',
            content: [
              { type: 'input_text', text: 'Analyze' },
              { type: 'input_image', image_url: 'https://example.com/pic.png', detail: 'low' },
              { type: 'input_file', file_id: 'file-api-doc1' },
            ],
          },
        ],
        text: {
          format: {
            type: 'json_schema',
            name: 'result',
            schema: { type: 'object', properties: { ok: { type: 'boolean' } } },
          },
        },
        tools: [
          { type: 'function', name: 'lookup', parameters: { type: 'object' } },
          { type: 'tool_search', execution: 'client' },
        ],
      },
    });
    expect(okRes.isError).toBeFalsy();
    expect(okRes.structuredContent).toMatchObject({ id: 'resp-1', status: 'completed' });
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://api.deepseek.com/responses');
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({
      stream: false,
      instructions: 'Return JSON only.',
    });

    // Invalid: neither input nor instructions
    const missingInput = await client.callTool({
      name: 'deepseek_create_response',
      arguments: { model: 'deepseek-flash' },
    });
    expect(missingInput.isError).toBe(true);

    // Invalid: json_schema without schema
    const badSchema = await client.callTool({
      name: 'deepseek_create_response',
      arguments: {
        model: 'deepseek-flash',
        input: 'hi',
        text: { format: { type: 'json_schema', name: 'empty' } },
      },
    });
    expect(badSchema.isError).toBe(true);

    // Invalid: web_search combined with deepseek_web_search
    const badTools = await client.callTool({
      name: 'deepseek_create_response',
      arguments: {
        model: 'deepseek-v4-pro',
        input: 'hi',
        tools: [{ type: 'web_search' }, { type: 'deepseek_web_search' }],
      },
    });
    expect(badTools.isError).toBe(true);

    // Invalid: image in assistant message
    const assistantImg = await client.callTool({
      name: 'deepseek_create_response',
      arguments: {
        model: 'deepseek-flash',
        input: [
          {
            role: 'assistant',
            content: [{ type: 'input_image', image_url: 'https://example.com/pic.png' }],
          },
        ],
      },
    });
    expect(assistantImg.isError).toBe(true);

    // Invalid: input_image with both image_url and file_id
    const bothImgFields = await client.callTool({
      name: 'deepseek_create_response',
      arguments: {
        model: 'deepseek-flash',
        input: [
          {
            role: 'user',
            content: [{ type: 'input_image', image_url: 'https://example.com/a.png', file_id: 'file-1' }],
          },
        ],
      },
    });
    expect(bothImgFields.isError).toBe(true);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('calls deepseek_create_message, adds anthropic-beta for file blocks, and validates constraints', async () => {
    const mockMessage = {
      id: 'msg-1',
      type: 'message',
      role: 'assistant',
      model: 'deepseek-flash',
      content: [{ type: 'text', text: 'Done.' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 12, output_tokens: 4, cache_read_input_tokens: 0 },
    };

    const fetchMock = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(new Response(JSON.stringify(mockMessage), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(mockMessage), { status: 200 }));

    const { client } = await setupConnectedClient(fetchMock);

    // Without file source: no anthropic-beta header
    const plainRes = await client.callTool({
      name: 'deepseek_create_message',
      arguments: {
        model: 'deepseek-flash',
        messages: [{ role: 'user', content: 'Hello' }],
        system: 'Be concise.',
        thinking: { type: 'disabled' },
        tools: [{ name: 'get_weather', input_schema: { type: 'object' } }],
        tool_choice: { type: 'tool', name: 'get_weather' },
      },
    });
    expect(plainRes.isError).toBeFalsy();
    expect(plainRes.structuredContent).toMatchObject({ id: 'msg-1', stop_reason: 'end_turn' });
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://api.deepseek.com/anthropic/v1/messages');
    expect((fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>)['anthropic-beta']).toBeUndefined();

    // With nested file source inside tool_result: auto-sets anthropic-beta header
    const fileRes = await client.callTool({
      name: 'deepseek_create_message',
      arguments: {
        model: 'deepseek-flash',
        messages: [
          {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'tu_1', name: 'read_doc', input: {} }],
          },
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'tu_1',
                content: [{ type: 'image', source: { type: 'file', file_id: 'file-api-img1' } }],
              },
              { type: 'text', text: 'What is in this image?' },
            ],
          },
        ],
      },
    });
    expect(fileRes.isError).toBeFalsy();
    expect((fetchMock.mock.calls[1]?.[1]?.headers as Record<string, string>)['anthropic-beta']).toBe(
      'files-api-2025-04-14',
    );

    // Invalid: tool_result after text block
    const badOrder = await client.callTool({
      name: 'deepseek_create_message',
      arguments: {
        model: 'deepseek-flash',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Hi' },
              { type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' },
            ],
          },
        ],
      },
    });
    expect(badOrder.isError).toBe(true);

    // Invalid: system message between assistant tool_use and tool_result
    const badSystem = await client.callTool({
      name: 'deepseek_create_message',
      arguments: {
        model: 'deepseek-flash',
        messages: [
          { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name: 'fn', input: {} }] },
          { role: 'system', content: 'Update prompt' },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' }] },
        ],
      },
    });
    expect(badSystem.isError).toBe(true);

    // Invalid: tool_choice any in thinking mode with only client tools
    const badAny = await client.callTool({
      name: 'deepseek_create_message',
      arguments: {
        model: 'deepseek-flash',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ name: 'fn', input_schema: { type: 'object' } }],
        tool_choice: { type: 'any' },
      },
    });
    expect(badAny.isError).toBe(true);

    // Invalid: defer_loading combined with deepseek_web_search
    const badDefer = await client.callTool({
      name: 'deepseek_create_message',
      arguments: {
        model: 'deepseek-flash',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [
          { type: 'deepseek_web_search', name: 'deepseek_web_search' },
          { name: 'deferred_fn', defer_loading: true },
        ],
      },
    });
    expect(badDefer.isError).toBe(true);

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('calls deepseek_create_completion and validates echo exclusivity', async () => {
    const mockFim = {
      id: 'cmpl-1',
      object: 'text_completion',
      created: 1793084841,
      model: 'deepseek-flash',
      system_fingerprint: 'fp-1',
      choices: [{ text: 'return a + b', index: 0, logprobs: null, finish_reason: 'stop' }],
      usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
    };

    const fetchMock = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(new Response(JSON.stringify(mockFim), { status: 200 }));

    const { client } = await setupConnectedClient(fetchMock);

    const okRes = await client.callTool({
      name: 'deepseek_create_completion',
      arguments: {
        model: 'deepseek-flash',
        prompt: 'def add(a, b):\n  ',
        suffix: '\n',
        max_tokens: 32,
        temperature: 0,
      },
    });
    expect(okRes.isError).toBeFalsy();
    expect(okRes.structuredContent).toMatchObject({ id: 'cmpl-1', object: 'text_completion' });
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://api.deepseek.com/beta/completions');
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({
      model: 'deepseek-flash',
      prompt: 'def add(a, b):\n  ',
      suffix: '\n',
      stream: false,
    });

    // Invalid: echo: true with suffix
    const badSuffix = await client.callTool({
      name: 'deepseek_create_completion',
      arguments: {
        model: 'deepseek-flash',
        prompt: 'hello',
        suffix: 'world',
        echo: true,
      },
    });
    expect(badSuffix.isError).toBe(true);

    // Invalid: echo: true with logprobs
    const badLogprobs = await client.callTool({
      name: 'deepseek_create_completion',
      arguments: {
        model: 'deepseek-flash',
        prompt: 'hello',
        logprobs: 5,
        echo: true,
      },
    });
    expect(badLogprobs.isError).toBe(true);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('supports optional strip_layout_tokens in deepseek_ocr, max_summary_chars in deepseek_search, and text_base64 in deepseek_tts', async () => {
    const rawOcrText =
      '<｜ref｜>title<｜/ref｜><｜box｜>[[58,138,527,286]]<｜/box｜> DeepSeek OCR Test\n<｜ref｜>text<｜/ref｜><｜box｜>[[55,400,647,495]]<｜/box｜> Line 2';
    const wavBytes = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt stdio-text-b64');

    const fetchMock = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: 'ocr-clean-1',
            object: 'ocr.result',
            created: 1_700_000_000,
            purpose: 'rich_layout_recognition',
            page_count: 1,
            pages: [{ index: 0, text: rawOcrText, finish_reason: 'stop' }],
            usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 },
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            type: 'text',
            results: [
              {
                rerank_score: 2.5,
                title: 'Long Doc',
                url: 'https://example.com',
                snippet: 'short snippet',
                summary: '0123456789ABCDEFGHIJ',
                content: '',
                site_name: 'Example',
                site_icon: null,
                date: null,
                authority: 3,
              },
            ],
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            type: 'text',
            results: [
              {
                rerank_score: 2.5,
                title: 'Long Doc',
                url: 'https://example.com',
                snippet: 'short snippet',
                summary: '0123456789ABCDEFGHIJ',
                content: '',
                site_name: 'Example',
                site_icon: null,
                date: null,
                authority: 3,
              },
            ],
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(wavBytes, { status: 200, headers: { 'content-type': 'audio/wav' } }),
      );

    const { client } = await setupConnectedClient(fetchMock);

    // 1. OCR strip_layout_tokens: true removes <｜ref｜> and <｜box｜> tags cleanly.
    const ocrRes = await client.callTool({
      name: 'deepseek_ocr',
      arguments: {
        purpose: 'rich_layout_recognition',
        file_base64: Buffer.from('img').toString('base64'),
        filename: 'sample.png',
        strip_layout_tokens: true,
      },
    });
    expect(ocrRes.isError).toBeFalsy();
    expect((ocrRes.structuredContent as { pages: Array<{ text: string }> }).pages[0]?.text).toBe(
      'DeepSeek OCR Test\nLine 2',
    );

    // 2. Search max_summary_chars truncates summary cleanly (and 0 clears it).
    const searchTrunc = await client.callTool({
      name: 'deepseek_search',
      arguments: { query: 'test', count: 1, max_summary_chars: 10 },
    });
    expect(searchTrunc.isError).toBeFalsy();
    expect(
      (searchTrunc.structuredContent as { results: Array<{ summary: string }> }).results[0]
        ?.summary,
    ).toBe('0123456789…');

    const searchZero = await client.callTool({
      name: 'deepseek_search',
      arguments: { query: 'test', count: 1, max_summary_chars: 0 },
    });
    expect(searchZero.isError).toBeFalsy();
    expect(
      (searchZero.structuredContent as { results: Array<{ summary: string }> }).results[0]
        ?.summary,
    ).toBe('');

    // 3. Stdio TTS supports return_audio: "text_base64" alongside saving to disk.
    const ttsRes = await client.callTool({
      name: 'deepseek_tts',
      arguments: { text: 'hello', return_audio: 'text_base64' },
    });
    expect(ttsRes.isError).toBeFalsy();
    const ttsMeta = ttsRes.structuredContent as Record<string, unknown>;
    expect(ttsMeta.audio_included).toBe(true);
    expect(ttsMeta.audio_base64).toBe(wavBytes.toString('base64'));
    expect(existsSync(String(ttsMeta.output_path))).toBe(true);
    expect(ttsRes.content).toHaveLength(1);
  });
});
