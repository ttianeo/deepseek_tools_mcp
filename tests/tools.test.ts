import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArtifactBackendError, ArtifactStore, hashOwnerApiKey, type ArtifactBackend } from '../src/artifacts.js';
import { DeepSeekClient, type FetchLike } from '../src/client.js';
import { DEFAULT_HTTP_MAX_TTS_BYTES, MAX_SEARCH_BODY_BYTES, type DeepSeekConfig } from '../src/config.js';
import { createServer, type CreateServerOptions } from '../src/server.js';
import { stripOcrLayoutTokens } from '../src/tools/ocr.js';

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
  serverOptions: Omit<CreateServerOptions, 'config' | 'client'> = {},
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
    ttsMaxBytes: DEFAULT_HTTP_MAX_TTS_BYTES,
    ...configOverrides,
  };
  const deepSeekClient = new DeepSeekClient(config, fetchImpl);
  const server = createServer({ config, client: deepSeekClient, ...serverOptions });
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

    // Text-to-image search
    const textToImgRes = await client.callTool({
      name: 'deepseek_search',
      arguments: {
        type: 'text_to_image',
        query: 'mountain poster',
        count: 3,
        need_content: true,
      },
    });
    expect(textToImgRes.isError).toBeFalsy();
    expect(textToImgRes.structuredContent).toMatchObject({
      type: 'text_to_image',
      results: [{ title: 'Poster', image: { image_alt: 'Poster image' } }],
    });
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toMatchObject({
      type: 'text_to_image',
      query: 'mountain poster',
      count: 3,
      need_content: true,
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
    expect(JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body))).toMatchObject({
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
    expect(JSON.parse(String(fetchMock.mock.calls[3]?.[1]?.body))).toMatchObject({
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

    // Standard /chat/completions call with web tool and auto tool_choice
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
        tool_choice: 'auto',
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
      tool_choice: 'auto',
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

    // Invalid: forced tool_choice with deepseek_web_search even when thinking is disabled
    const badWebRequired = await client.callTool({
      name: 'deepseek_create_chat_completion',
      arguments: {
        model: 'deepseek-flash',
        reasoning_effort: 'none',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ type: 'deepseek_web_search' }],
        tool_choice: 'required',
      },
    });
    expect(badWebRequired.isError).toBe(true);
    expect((badWebRequired.content as Array<{ text: string }>)[0]?.text).toContain('deepseek_web_search');

    // Invalid: forced named function tool_choice with deepseek_read_url even when thinking is disabled
    const badWebNamed = await client.callTool({
      name: 'deepseek_create_chat_completion',
      arguments: {
        model: 'deepseek-flash',
        reasoning_effort: 'none',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [
          { type: 'function', function: { name: 'get_time' } },
          { type: 'deepseek_read_url' },
        ],
        tool_choice: { type: 'function', function: { name: 'get_time' } },
      },
    });
    expect(badWebNamed.isError).toBe(true);

    // Invalid: prefix: true combined with tools
    const badPrefixWithTools = await client.callTool({
      name: 'deepseek_create_chat_completion',
      arguments: {
        model: 'deepseek-flash',
        reasoning_effort: 'none',
        messages: [
          { role: 'user', content: 'hi' },
          { role: 'assistant', content: 'Hello', prefix: true },
        ],
        tools: [{ type: 'function', function: { name: 'get_time', strict: true } }],
      },
    });
    expect(badPrefixWithTools.isError).toBe(true);
    expect((badPrefixWithTools.content as Array<{ text: string }>)[0]?.text).toContain('prefix: true');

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

    // Invalid: forced tool_choice with deepseek_web_search in Responses API
    const badRespWebRequired = await client.callTool({
      name: 'deepseek_create_response',
      arguments: {
        model: 'deepseek-flash',
        reasoning: { effort: 'none' },
        input: 'hi',
        tools: [{ type: 'deepseek_web_search' }],
        tool_choice: 'required',
      },
    });
    expect(badRespWebRequired.isError).toBe(true);
    expect((badRespWebRequired.content as Array<{ text: string }>)[0]?.text).toContain('deepseek_web_search');

    // Invalid: forced named function tool_choice with deepseek_read_url in Responses API
    const badRespWebNamed = await client.callTool({
      name: 'deepseek_create_response',
      arguments: {
        model: 'deepseek-flash',
        reasoning: { effort: 'none' },
        input: 'hi',
        tools: [
          { type: 'function', name: 'get_time', parameters: { type: 'object' } },
          { type: 'deepseek_read_url' },
        ],
        tool_choice: { type: 'function', name: 'get_time' },
      },
    });
    expect(badRespWebNamed.isError).toBe(true);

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
    ).toBe('012345678…');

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

  it('accepts explicit null optional fields and omitted logprobs in outputSchema across tools', async () => {
    const fetchMock = vi
      .fn<FetchLike>()
      // 1. chat completion with null optional fields
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: 'chatcmpl-nulls',
            object: 'chat.completion',
            created: 1_700_000_000,
            model: 'deepseek-chat',
            system_fingerprint: null,
            choices: [
              {
                index: 0,
                finish_reason: null,
                message: {
                  role: 'assistant',
                  content: 'ok',
                  reasoning_content: null,
                  tool_calls: null,
                  annotations: null,
                  server_tool_calls: null,
                  title: null,
                  refusal: null,
                },
                logprobs: null,
              },
            ],
            usage: null,
          }),
          { status: 200 },
        ),
      )
      // 2. FIM completion with omitted logprobs and null optional fields
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: 'cmpl-nulls',
            object: 'text_completion',
            created: 1_700_000_000,
            model: 'deepseek-chat',
            system_fingerprint: null,
            choices: [{ text: 'pass', index: 0, finish_reason: null }],
            usage: null,
          }),
          { status: 200 },
        ),
      )
      // 3. responses API with null optional fields
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: 'resp-nulls',
            object: 'response',
            created_at: 1_700_000_000,
            status: 'completed',
            error: null,
            incomplete_details: null,
            model: 'deepseek-chat',
            output: [],
            title: null,
            usage: null,
          }),
          { status: 200 },
        ),
      )
      // 4. messages API with null optional fields
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: 'msg-nulls',
            type: 'message',
            role: 'assistant',
            model: 'deepseek-chat',
            content: [{ type: 'text', text: 'hi' }],
            stop_reason: null,
            stop_sequence: null,
            stop_details: null,
            title: null,
            usage: null,
          }),
          { status: 200 },
        ),
      )
      // 5. retrieve file with expires_at: null
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: 'file-api-null',
            object: 'file',
            bytes: 42,
            created_at: 1_700_000_000,
            filename: 'a.txt',
            purpose: 'user_data',
            expires_at: null,
          }),
          { status: 200 },
        ),
      )
      // 6. list models with null optional metadata
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            object: 'list',
            data: [
              {
                id: 'deepseek-chat',
                object: 'model',
                owned_by: 'deepseek',
                name: null,
                context_window: null,
                max_output_tokens: null,
                input_modalities: null,
                output_modalities: null,
                effort: null,
                api_capabilities: null,
              },
            ],
          }),
          { status: 200 },
        ),
      )
      // 7. search with null summary/snippet/content/image and null image.originurl
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            type: 'text',
            results: [
              {
                rerank_score: 1.0,
                title: 'Null Fields',
                url: 'https://example.com/1',
                snippet: null,
                summary: null,
                content: null,
                site_name: null,
                site_icon: null,
                date: null,
                authority: 1,
                image: null,
              },
              {
                rerank_score: 0.9,
                title: 'Null Originurl',
                url: 'https://example.com/2',
                snippet: 's',
                summary: 'sum',
                content: '',
                site_name: null,
                site_icon: null,
                date: null,
                authority: 1,
                image: {
                  originurl: null,
                  image_alt: null,
                  url: null,
                  thumbnail_url: null,
                },
              },
            ],
          }),
          { status: 200 },
        ),
      );

    const { client } = await setupConnectedClient(fetchMock);

    const chatRes = await client.callTool({
      name: 'deepseek_create_chat_completion',
      arguments: { model: 'deepseek-chat', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(chatRes.isError).toBeFalsy();

    const fimRes = await client.callTool({
      name: 'deepseek_create_completion',
      arguments: { model: 'deepseek-chat', prompt: 'def f():\n  ' },
    });
    expect(fimRes.isError).toBeFalsy();

    const respRes = await client.callTool({
      name: 'deepseek_create_response',
      arguments: { model: 'deepseek-chat', input: 'hi' },
    });
    expect(respRes.isError).toBeFalsy();

    const msgRes = await client.callTool({
      name: 'deepseek_create_message',
      arguments: { model: 'deepseek-chat', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(msgRes.isError).toBeFalsy();

    const fileRes = await client.callTool({
      name: 'deepseek_retrieve_file',
      arguments: { file_id: 'file-api-null' },
    });
    expect(fileRes.isError).toBeFalsy();

    const modelsRes = await client.callTool({
      name: 'deepseek_list_models',
      arguments: {},
    });
    expect(modelsRes.isError).toBeFalsy();

    const searchRes = await client.callTool({
      name: 'deepseek_search',
      arguments: { query: 'nulls' },
    });
    expect(searchRes.isError).toBeFalsy();
  });

  it('routes strict: true chat tools to /beta/chat/completions, allows assistant without content, and relaxes deepseek-chat tool_choice check', async () => {
    const mockChatResponse = {
      id: 'chatcmpl-beta-strict',
      object: 'chat.completion',
      created: 1_700_000_000,
      model: 'deepseek-chat',
      choices: [
        {
          index: 0,
          finish_reason: 'stop',
          message: { role: 'assistant', content: 'Done' },
          logprobs: null,
        },
      ],
    };

    const fetchMock = vi
      .fn<FetchLike>()
      .mockImplementation(async () => new Response(JSON.stringify(mockChatResponse), { status: 200 }));

    const { client } = await setupConnectedClient(fetchMock);

    // 1. strict: true function tool routes to /beta/chat/completions
    const strictRes = await client.callTool({
      name: 'deepseek_create_chat_completion',
      arguments: {
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: 'Get weather' }],
        tools: [
          {
            type: 'function',
            function: {
              name: 'get_weather',
              parameters: { type: 'object', properties: {}, additionalProperties: false },
              strict: true,
            },
          },
        ],
      },
    });
    expect(strictRes.isError).toBeFalsy();
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://api.deepseek.com/beta/chat/completions');

    // 2. deepseek-chat without explicit thinking allows named function tool_choice and omitted assistant.content
    const chatToolChoiceRes = await client.callTool({
      name: 'deepseek_create_chat_completion',
      arguments: {
        model: 'deepseek-chat',
        messages: [
          { role: 'user', content: 'Run lookup' },
          {
            role: 'assistant',
            tool_calls: [
              { id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{}' } },
            ],
          },
          { role: 'tool', tool_call_id: 'call_1', content: '{"ok":true}' },
          { role: 'user', content: 'Again' },
        ],
        tools: [{ type: 'function', function: { name: 'lookup' } }],
        tool_choice: { type: 'function', function: { name: 'lookup' } },
      },
    });
    expect(chatToolChoiceRes.isError).toBeFalsy();
    expect(fetchMock.mock.calls[1]?.[0]).toBe('https://api.deepseek.com/chat/completions');

    // 3. deepseek-chat with explicit thinking: enabled still rejects named function tool_choice
    const rejectedExplicitThinking = await client.callTool({
      name: 'deepseek_create_chat_completion',
      arguments: {
        model: 'deepseek-chat',
        thinking: { type: 'enabled' },
        messages: [{ role: 'user', content: 'Run lookup' }],
        tools: [{ type: 'function', function: { name: 'lookup' } }],
        tool_choice: { type: 'function', function: { name: 'lookup' } },
      },
    });
    expect(rejectedExplicitThinking.isError).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('supports Anthropic type: "custom" client tools with web tools, relaxes deepseek-chat check, and widens create_response item types', async () => {
    const mockMsg = {
      id: 'msg-custom',
      type: 'message',
      role: 'assistant',
      model: 'deepseek-chat',
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
    };
    const mockResp = {
      id: 'resp-replay',
      object: 'response',
      created_at: 1_700_000_000,
      status: 'completed',
      model: 'deepseek-chat',
      output: [],
    };

    const fetchMock = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(new Response(JSON.stringify(mockMsg), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(mockMsg), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(mockResp), { status: 200 }));

    const { client } = await setupConnectedClient(fetchMock);

    // 1. type: "custom" client tool combined with deepseek_web_search is allowed with tool_choice: auto
    const customPlusWeb = await client.callTool({
      name: 'deepseek_create_message',
      arguments: {
        model: 'deepseek-flash',
        messages: [{ role: 'user', content: 'Search and format' }],
        tools: [
          { type: 'custom', name: 'format_result', input_schema: { type: 'object' } },
          { type: 'deepseek_web_search', name: 'deepseek_web_search' },
        ],
        tool_choice: { type: 'auto' },
      },
    });
    expect(customPlusWeb.isError).toBeFalsy();

    // 1b. Forced tool_choice: any with deepseek_web_search is rejected
    const customPlusWebAny = await client.callTool({
      name: 'deepseek_create_message',
      arguments: {
        model: 'deepseek-flash',
        messages: [{ role: 'user', content: 'Search and format' }],
        tools: [
          { type: 'custom', name: 'format_result', input_schema: { type: 'object' } },
          { type: 'deepseek_web_search', name: 'deepseek_web_search' },
        ],
        tool_choice: { type: 'any' },
      },
    });
    expect(customPlusWebAny.isError).toBe(true);
    expect((customPlusWebAny.content as Array<{ text: string }>)[0]?.text).toContain('deepseek_web_search');

    // 1c. Forced tool_choice: tool with deepseek_read_url is rejected even when thinking is disabled
    const customPlusReadUrlTool = await client.callTool({
      name: 'deepseek_create_message',
      arguments: {
        model: 'deepseek-flash',
        output_config: { effort: 'none' },
        messages: [{ role: 'user', content: 'Read and format' }],
        tools: [
          { type: 'custom', name: 'format_result', input_schema: { type: 'object' } },
          { type: 'deepseek_read_url', name: 'deepseek_read_url' },
        ],
        tool_choice: { type: 'tool', name: 'format_result' },
      },
    });
    expect(customPlusReadUrlTool.isError).toBe(true);
    expect((customPlusReadUrlTool.content as Array<{ text: string }>)[0]?.text).toContain('deepseek_read_url');

    // 2. type: "custom" alone with tool_choice: { type: "any" } in thinking mode is rejected as client-only
    const customOnlyThinking = await client.callTool({
      name: 'deepseek_create_message',
      arguments: {
        model: 'deepseek-flash',
        messages: [{ role: 'user', content: 'Format' }],
        tools: [{ type: 'custom', name: 'format_result', input_schema: { type: 'object' } }],
        tool_choice: { type: 'any' },
      },
    });
    expect(customOnlyThinking.isError).toBe(true);

    // 3. deepseek-chat without explicit thinking allows tool_choice: { type: "tool" }
    const chatMessageToolChoice = await client.callTool({
      name: 'deepseek_create_message',
      arguments: {
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: 'Format' }],
        tools: [{ type: 'custom', name: 'format_result', input_schema: { type: 'object' } }],
        tool_choice: { type: 'tool', name: 'format_result' },
      },
    });
    expect(chatMessageToolChoice.isError).toBeFalsy();

    // 4. create_response accepts arbitrary server-returned output item types for multi-turn replay
    const customItemReplay = await client.callTool({
      name: 'deepseek_create_response',
      arguments: {
        model: 'deepseek-chat',
        input: [
          { type: 'file_search_call', id: 'fsc_1', status: 'completed' },
          { role: 'user', content: 'Continue' },
        ],
      },
    });
    expect(customItemReplay.isError).toBeFalsy();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('preserves Markdown, YAML, and code block indentation in stripOcrLayoutTokens', () => {
    const ocrWithIndentedContent = [
      '<｜ref｜>text<｜/ref｜><｜box｜>[[0,0,100,100]]<｜/box｜> - top item',
      '  - nested item',
      '    - deeply nested item',
      '```yaml',
      'root:',
      '  child: value',
      '    leaf: 42',
      '```',
      '<｜ref｜>text<｜/ref｜><｜box｜>[[0,100,100,200]]<｜/box｜>   def greet():',
      '    return "hi"',
    ].join('\n');

    expect(stripOcrLayoutTokens(ocrWithIndentedContent)).toBe(
      [
        '- top item',
        '  - nested item',
        '    - deeply nested item',
        '```yaml',
        'root:',
        '  child: value',
        '    leaf: 42',
        '```',
        'def greet():',
        '    return "hi"',
      ].join('\n'),
    );
  });

  it('handles Unicode surrogate pairs in search max_summary_chars and enforces MAX_SEARCH_BODY_BYTES', async () => {
    const emojiSummary = '😀😁😂😃😄'; // 5 code points, 10 UTF-16 code units
    const fetchMock = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            type: 'text',
            results: [
              {
                rerank_score: 1,
                title: 'Emoji',
                url: 'https://example.com',
                snippet: 's',
                summary: emojiSummary,
                content: '',
                site_name: null,
                site_icon: null,
                date: null,
                authority: 1,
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
                rerank_score: 1,
                title: 'Emoji',
                url: 'https://example.com',
                snippet: 's',
                summary: emojiSummary,
                content: '',
                site_name: null,
                site_icon: null,
                date: null,
                authority: 1,
              },
            ],
          }),
          { status: 200 },
        ),
      );

    const { client } = await setupConnectedClient(fetchMock);

    // Truncating to 3 code points keeps 2 full emojis + ellipsis with no lone surrogate
    const res3 = await client.callTool({
      name: 'deepseek_search',
      arguments: { query: 'emoji', count: 1, max_summary_chars: 3 },
    });
    expect(res3.isError).toBeFalsy();
    const summary3 = (res3.structuredContent as { results: Array<{ summary: string }> }).results[0]
      ?.summary;
    expect(summary3).toBe('😀😁…');
    expect(Array.from(summary3!).length).toBe(3);

    // Truncating to 1 code point yields single ellipsis
    const res1 = await client.callTool({
      name: 'deepseek_search',
      arguments: { query: 'emoji', count: 1, max_summary_chars: 1 },
    });
    expect(res1.isError).toBeFalsy();
    expect(
      (res1.structuredContent as { results: Array<{ summary: string }> }).results[0]?.summary,
    ).toBe('…');

    // Oversized search request body (> 48 MiB) rejected before network call
    const oversizedBodyRes = await client.callTool({
      name: 'deepseek_search',
      arguments: {
        query: 'test',
        localization: 'x'.repeat(MAX_SEARCH_BODY_BYTES + 1),
      },
    });
    expect(oversizedBodyRes.isError).toBe(true);
    expect((oversizedBodyRes.content as Array<{ text: string }>)[0]?.text).toContain(
      'exceeds maximum allowed',
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('enforces TTS destructiveHint, overwrite protection, directory pre-flight, redacted JSON 200 errors, and artifact_only size cap', async () => {
    const secretKey = 'sk-tts-super-secret-999';
    const wavBytes = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt new-audio');
    const fetchMock = vi.fn<FetchLike>();

    // 1. Stdio mode: destructiveHint is true, overwrite: false & directory pre-flight reject before API call
    const { client: stdioClient, ttsOutputDir } = await setupConnectedClient(fetchMock, {
      apiKey: secretKey,
    });
    const stdioTools = (await stdioClient.listTools()).tools;
    const stdioTts = stdioTools.find((t) => t.name === 'deepseek_tts');
    expect(stdioTts?.annotations?.destructiveHint).toBe(true);

    const existingFile = path.join(ttsOutputDir, 'existing.wav');
    await writeFile(existingFile, Buffer.from('original'));

    // Rejects existing file when overwrite is omitted (defaults to false) before API call
    const noOverwriteRes = await stdioClient.callTool({
      name: 'deepseek_tts',
      arguments: { text: 'Hello', output_path: existingFile },
    });
    expect(noOverwriteRes.isError).toBe(true);
    expect((noOverwriteRes.content as Array<{ text: string }>)[0]?.text).toContain('overwrite');
    expect(fetchMock).not.toHaveBeenCalled();

    // Rejects existing directory before API call
    const dirTargetRes = await stdioClient.callTool({
      name: 'deepseek_tts',
      arguments: { text: 'Hello', output_path: ttsOutputDir },
    });
    expect(dirTargetRes.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();

    // Allows overwrite when overwrite: true
    fetchMock.mockResolvedValueOnce(
      new Response(wavBytes, { status: 200, headers: { 'content-type': 'audio/wav' } }),
    );
    const overwriteOk = await stdioClient.callTool({
      name: 'deepseek_tts',
      arguments: { text: 'Hello', output_path: existingFile, overwrite: true },
    });
    expect(overwriteOk.isError).toBeFalsy();
    expect((await readFile(existingFile)).equals(wavBytes)).toBe(true);

    // Unexpected application/json HTTP 200 error is redacted and truncated
    const longLeakBody = JSON.stringify({
      error: `Failed with key ${secretKey} ${'Z'.repeat(800)}`,
    });
    fetchMock.mockResolvedValueOnce(
      new Response(longLeakBody, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const jsonErrRes = await stdioClient.callTool({
      name: 'deepseek_tts',
      arguments: { text: 'Hello' },
    });
    expect(jsonErrRes.isError).toBe(true);
    const jsonErrText = (jsonErrRes.content as Array<{ text: string }>)[0]?.text ?? '';
    expect(jsonErrText).not.toContain(secretKey);
    expect(jsonErrText).toContain('[REDACTED]');
    expect(jsonErrText.length).toBeLessThan(650);

    // 2. HTTP mode: destructiveHint is false, artifact_only caps stream at artifactStore.getMaxItemBytes()
    const artifactStore = new ArtifactStore({
      maxTotalBytes: 256,
      maxItemBytes: 64,
      ttlMs: 60_000,
    });
    cleanups.push(async () => {
      await artifactStore.close();
    });
    const httpFetchMock = vi.fn<FetchLike>().mockResolvedValueOnce(
      new Response(Buffer.alloc(128, 3), {
        status: 200,
        headers: { 'content-type': 'audio/wav' },
      }),
    );
    const { client: httpClient } = await setupConnectedClient(
      httpFetchMock,
      { apiKey: secretKey },
      {
        allowLocalFiles: false,
        maxTtsBytes: 1024,
        artifactStore,
        artifactOwnerKeyHash: hashOwnerApiKey(secretKey),
      },
    );
    const httpTools = (await httpClient.listTools()).tools;
    const httpTts = httpTools.find((t) => t.name === 'deepseek_tts');
    expect(httpTts?.annotations?.destructiveHint).toBe(false);

    const cappedRes = await httpClient.callTool({
      name: 'deepseek_tts',
      arguments: { text: 'Hello', return_audio: 'artifact_only' },
    });
    expect(cappedRes.isError).toBe(true);
    expect((cappedRes.content as Array<{ text: string }>)[0]?.text).toContain('64 bytes');
  });

  it('calls requireApiKey() before fetching file_url and omits file_url locally when allowRemoteFileUrls is false', async () => {
    const fetchMock = vi.fn<FetchLike>();
    const remoteFetcher = vi.fn(async () => ({
      data: Buffer.from('remote-bytes'),
      filename: 'remote.bin',
    }));

    const { client: noKeyClient } = await setupConnectedClient(
      fetchMock,
      { apiKey: undefined },
      { remoteFileFetcher: remoteFetcher },
    );

    const ocrRes = await noKeyClient.callTool({
      name: 'deepseek_ocr',
      arguments: { purpose: 'text_recognition', file_url: 'https://example.com/doc.pdf' },
    });
    expect(ocrRes.isError).toBe(true);
    expect((ocrRes.content as Array<{ text: string }>)[0]?.text).toContain('DEEPSEEK_API_KEY');

    const createFileRes = await noKeyClient.callTool({
      name: 'deepseek_create_file',
      arguments: { purpose: 'user_data', file_url: 'https://example.com/img.png' },
    });
    expect(createFileRes.isError).toBe(true);
    expect((createFileRes.content as Array<{ text: string }>)[0]?.text).toContain(
      'DEEPSEEK_API_KEY',
    );

    const asrRes = await noKeyClient.callTool({
      name: 'deepseek_asr',
      arguments: { file_url: 'https://example.com/audio.wav' },
    });
    expect(asrRes.isError).toBe(true);
    expect((asrRes.content as Array<{ text: string }>)[0]?.text).toContain('DEEPSEEK_API_KEY');

    expect(remoteFetcher).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();

    // Local mode with allowRemoteFileUrls: false omits file_url from advertised input schemas
    const { client: noRemoteClient } = await setupConnectedClient(
      fetchMock,
      {},
      { allowLocalFiles: true, allowRemoteFileUrls: false },
    );
    const { tools } = await noRemoteClient.listTools();
    for (const toolName of ['deepseek_create_file', 'deepseek_ocr', 'deepseek_asr']) {
      const tool = tools.find((t) => t.name === toolName);
      const props = (tool?.inputSchema as { properties?: Record<string, unknown> })?.properties ?? {};
      expect(props).toHaveProperty('file_path');
      expect(props).toHaveProperty('file_base64');
      expect(props).not.toHaveProperty('file_url');
    }
  });

  it('propagates ctx.mcpReq.signal cancellation to upstream DeepSeek requests', async () => {
    let observedSignal: AbortSignal | undefined;
    let notifyFetchStarted: (() => void) | undefined;
    const fetchStarted = new Promise<void>((resolve) => {
      notifyFetchStarted = resolve;
    });

    const fetchMock = vi.fn<FetchLike>().mockImplementation((_url, init) => {
      observedSignal = init?.signal ?? undefined;
      notifyFetchStarted?.();
      return new Promise<Response>((_resolve, reject) => {
        const onAbort = () => {
          const err = new Error('The operation was aborted');
          err.name = 'AbortError';
          reject(err);
        };
        if (observedSignal?.aborted) {
          onAbort();
          return;
        }
        observedSignal?.addEventListener('abort', onAbort, { once: true });
      });
    });

    const { client } = await setupConnectedClient(fetchMock);
    const ac = new AbortController();

    const callPromise = client
      .callTool(
        { name: 'deepseek_get_user_balance', arguments: {} },
        { signal: ac.signal },
      )
      .catch((err) => err);

    await fetchStarted;
    expect(observedSignal).toBeDefined();
    expect(observedSignal?.aborted).toBe(false);

    ac.abort();
    await callPromise;
    // Wait briefly for the cancellation notification to be processed by the server transport
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(observedSignal?.aborted).toBe(true);
  });

  it('rethrows TimeoutError/AbortError from TTS JSON error body reader instead of reporting empty body', async () => {
    const fetchMock = vi.fn<FetchLike>().mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          start(controller) {
            const err = new Error('body timed out');
            err.name = 'TimeoutError';
            controller.error(err);
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const { client } = await setupConnectedClient(fetchMock);
    const res = await client.callTool({
      name: 'deepseek_tts',
      arguments: { text: 'Hello world' },
    });
    expect(res.isError).toBe(true);
    const msg = (res.content as Array<{ text: string }>)[0]?.text ?? '';
    expect(msg).toMatch(/timed out/i);
    expect(msg).not.toContain('empty body');
  });

  it('guards null or non-object items in search applyMaxSummaryChars without throwing TypeError', async () => {
    const fetchMock = vi.fn<FetchLike>().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          type: 'text',
          results: [null, 'bad-item', { url: 'https://example.com', summary: 'abcdefghij' }],
        }),
        { status: 200 },
      ),
    );
    const { client } = await setupConnectedClient(fetchMock);
    const res = await client.callTool({
      name: 'deepseek_search',
      arguments: { query: 'test', max_summary_chars: 5 },
    });
    expect(res.isError).toBe(true);
    const msg = (res.content as Array<{ text: string }>)[0]?.text ?? '';
    expect(msg).not.toMatch(/TypeError/i);
    expect(msg).not.toContain('Cannot read properties of null');
  });

  it('strips OCR layout tokens in linear time even with thousands of unclosed tags', () => {
    const unclosed = '<｜ref｜>orphan '.repeat(5_000);
    const start = performance.now();
    const result = stripOcrLayoutTokens(unclosed);
    const elapsedMs = performance.now() - start;
    expect(result).toContain('<｜ref｜>orphan');
    expect(elapsedMs).toBeLessThan(200);

    // Unclosed <｜box｜> does not prevent subsequent closed <｜ref｜> tags from being stripped.
    expect(
      stripOcrLayoutTokens('<｜box｜>unclosed <｜ref｜>title<｜/ref｜>  Hello'),
    ).toBe('<｜box｜>unclosed Hello');
  });

  it('does not leak raw ArtifactBackendError details from deepseek_tts in HTTP mode', async () => {
    const secretInfraError = 'ECONNREFUSED 10.99.0.5:5432 password=ultra-secret-db-pass';
    const brokenStore: ArtifactBackend = {
      kind: 'postgres',
      getMaxItemBytes: () => 1024 * 1024,
      getMaxTotalBytes: () => 1024 * 1024,
      getMaxOwnerBytes: () => 1024 * 1024,
      getTtlMs: () => 60_000,
      async put() {
        throw new ArtifactBackendError('postgres', 'put', secretInfraError);
      },
      async get() {
        return undefined;
      },
      async delete() {
        return false;
      },
      async stats() {
        return { count: 0, totalBytes: 0, maxTotalBytes: 1024 * 1024 };
      },
      async ping() {},
      async close() {},
    };

    const fetchMock = vi.fn<FetchLike>().mockImplementation(
      async () => new Response(Buffer.from('RIFF-wav'), { status: 200, headers: { 'content-type': 'audio/wav' } }),
    );
    const server = createServer({
      config: {
        apiKey: 'sk-test-tts-leak',
        baseUrl: 'https://api.deepseek.com',
        timeoutMs: 5_000,
        ocrTimeoutMs: 5_000,
        ttsTimeoutMs: 5_000,
        asrTimeoutMs: 5_000,
        filesTimeoutMs: 5_000,
        inferenceTimeoutMs: 5_000,
        ttsOutputDir: os.tmpdir(),
        ttsMaxBytes: 1024 * 1024,
        ttsMaxInlineBytes: 1024,
      },
      client: new DeepSeekClient(
        {
          apiKey: 'sk-test-tts-leak',
          baseUrl: 'https://api.deepseek.com',
          timeoutMs: 5_000,
          ocrTimeoutMs: 5_000,
          ttsTimeoutMs: 5_000,
          asrTimeoutMs: 5_000,
          filesTimeoutMs: 5_000,
          inferenceTimeoutMs: 5_000,
          ttsOutputDir: os.tmpdir(),
          ttsMaxBytes: 1024 * 1024,
          ttsMaxInlineBytes: 1024,
        },
        fetchMock,
      ),
      allowLocalFiles: false,
      artifactStore: brokenStore,
      artifactOwnerKeyHash: 'owner-hash-1',
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'tts-leak-test', version: '1.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const artifactOnlyRes = await client.callTool({
        name: 'deepseek_tts',
        arguments: { text: 'hello', return_audio: 'artifact_only' },
      });
      expect(artifactOnlyRes.isError).toBe(true);
      const errText = (artifactOnlyRes.content as Array<{ text: string }>)[0]?.text ?? '';
      expect(errText).toContain('temporarily unavailable');
      expect(errText).not.toContain('10.99.0.5');
      expect(errText).not.toContain('ultra-secret-db-pass');

      const autoRes = await client.callTool({
        name: 'deepseek_tts',
        arguments: { text: 'hello', return_audio: 'auto' },
      });
      expect(autoRes.isError).toBeFalsy();
      const note = String((autoRes.structuredContent as Record<string, unknown>).note ?? '');
      expect(note).toContain('temporarily unavailable');
      expect(note).not.toContain('10.99.0.5');
      expect(note).not.toContain('ultra-secret-db-pass');
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('estimates TTS billed chars without Markdown when filter_markdown is true and reflects required Bearer auth in artifact notes', async () => {
    const fetchMock = vi.fn<FetchLike>().mockImplementation(async () => {
      return new Response(new Uint8Array([0x52, 0x49, 0x46, 0x46]), {
        status: 200,
        headers: { 'content-type': 'audio/wav' },
      });
    });
    const artifactStore = new ArtifactStore({
      maxTotalBytes: 256,
      maxItemBytes: 64,
      ttlMs: 60_000,
    });
    const config = {
      apiKey: 'sk-tts-note-test',
      baseUrl: 'https://api.deepseek.com',
      timeoutMs: 5_000,
      ocrTimeoutMs: 5_000,
      ttsTimeoutMs: 5_000,
      asrTimeoutMs: 5_000,
      filesTimeoutMs: 5_000,
      inferenceTimeoutMs: 5_000,
      ttsOutputDir: os.tmpdir(),
      ttsMaxBytes: 1024 * 1024,
      ttsMaxInlineBytes: 1024,
    };
    const server = createServer({
      config,
      client: new DeepSeekClient(config, fetchMock),
      allowLocalFiles: false,
      artifactStore,
      artifactOwnerKeyHash: 'owner-hash-1',
      artifactPublicBaseUrl: 'https://mcp.example.com/deepseek-tools/artifacts',
      artifactRequiresAuthToken: true,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'tts-billing-note-test', version: '1.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const strippedRes = await client.callTool({
        name: 'deepseek_tts',
        arguments: { text: '**OK**', filter_markdown: true, return_audio: 'artifact_only' },
      });
      expect(strippedRes.isError).toBeFalsy();
      const strippedMeta = strippedRes.structuredContent as Record<string, unknown>;
      expect(strippedMeta.billed_char_estimate).toBe(2);
      expect(String(strippedMeta.note)).toContain('Authorization and X-DeepSeek-API-Key');

      const rawRes = await client.callTool({
        name: 'deepseek_tts',
        arguments: { text: '**OK**', filter_markdown: false, return_audio: 'auto' },
      });
      expect(rawRes.isError).toBeFalsy();
      const rawMeta = rawRes.structuredContent as Record<string, unknown>;
      expect(rawMeta.billed_char_estimate).toBe(6);
      expect(String(rawMeta.note)).toContain('Authorization and X-DeepSeek-API-Key');
    } finally {
      await client.close();
      await server.close();
      await artifactStore.close();
    }
  });
});
