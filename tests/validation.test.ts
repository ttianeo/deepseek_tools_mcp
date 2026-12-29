import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fsSpies = vi.hoisted(() => ({
  openAsBlob: vi.fn(),
  readFile: vi.fn(),
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  fsSpies.openAsBlob.mockImplementation(actual.openAsBlob);
  return { ...actual, openAsBlob: fsSpies.openAsBlob };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  fsSpies.readFile.mockImplementation(actual.readFile);
  return { ...actual, readFile: fsSpies.readFile };
});
import {
  decodeBase64Strict,
  isSupportedImageMagic,
  readLocalFileWithLimit,
  resolveBinaryBlobInput,
  resolveBinaryInput,
} from '../src/utils/files.js';
import {
  countTtsBilledChars,
  sanitizeFilename,
  validateFileId,
  validateHttpUrl,
} from '../src/utils/validation.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'deepseek-mcp-val-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('validateHttpUrl', () => {
  it('accepts valid http and https URLs', () => {
    expect(validateHttpUrl('https://api.deepseek.com/docs')).toBe('https://api.deepseek.com/docs');
    expect(validateHttpUrl('http://example.com:8080/page?a=1')).toBe('http://example.com:8080/page?a=1');
  });

  it('rejects non-http protocols, credentials, empty strings, and oversized URLs', () => {
    expect(() => validateHttpUrl('')).toThrow(/empty/);
    expect(() => validateHttpUrl('ftp://example.com/file')).toThrow(/http and https/);
    expect(() => validateHttpUrl('https://user:pass@example.com')).toThrow(/username or password/);
    expect(() => validateHttpUrl('not a url')).toThrow(/not a valid URL/);
    expect(() => validateHttpUrl(`https://example.com/${'a'.repeat(8_200)}`)).toThrow(/exceeds maximum/);
  });
});

describe('sanitizeFilename', () => {
  it('accepts bare filenames and rejects traversal or separators', () => {
    expect(sanitizeFilename('report.pdf')).toBe('report.pdf');
    expect(() => sanitizeFilename('')).toThrow(/empty/);
    expect(() => sanitizeFilename('..')).toThrow();
    expect(() => sanitizeFilename('../secret.pdf')).toThrow(/separators/);
    expect(() => sanitizeFilename('dir\\file.wav')).toThrow(/separators/);
  });
});

describe('countTtsBilledChars', () => {
  it('weights Chinese (Han) characters as 2 and other characters as 1', () => {
    expect(countTtsBilledChars('Hello')).toBe(5);
    expect(countTtsBilledChars('你好')).toBe(4);
    expect(countTtsBilledChars('你好 DeepSeek!')).toBe(4 + 1 + 9);
  });
});

describe('decodeBase64Strict', () => {
  it('decodes valid standard base64 including optional newlines', () => {
    const raw = Buffer.from('DeepSeek Tools MCP').toString('base64');
    const wrapped = `${raw.slice(0, 8)}\n${raw.slice(8)}`;
    expect(decodeBase64Strict(wrapped, 64, 'test').toString('utf8')).toBe('DeepSeek Tools MCP');
  });

  it('rejects data URIs, URL-safe base64, invalid padding, and oversized payloads', () => {
    expect(() => decodeBase64Strict('data:image/png;base64,AAAA', 64, 'img')).toThrow(/data:/);
    expect(() => decodeBase64Strict('ab-_cd==', 64, 'img')).toThrow(/standard Base64/);
    expect(() => decodeBase64Strict('abc', 64, 'img')).toThrow(/standard Base64/);
    expect(() => decodeBase64Strict('====', 64, 'img')).toThrow(/standard Base64/);

    const large = Buffer.alloc(32, 1).toString('base64');
    expect(() => decodeBase64Strict(large, 16, 'img')).toThrow(/exceeds maximum/);
  });
});

describe('readLocalFileWithLimit and resolveBinaryInput', () => {
  it('reads regular files within limit and rejects missing, directory, or oversized files', async () => {
    const dir = await makeTempDir();
    const okFile = path.join(dir, 'sample.txt');
    const bigFile = path.join(dir, 'big.bin');
    await writeFile(okFile, 'hello');
    await writeFile(bigFile, Buffer.alloc(64, 0));

    const result = await readLocalFileWithLimit(okFile, 16, 'file_path');
    expect(result.filename).toBe('sample.txt');
    expect(result.data.toString('utf8')).toBe('hello');

    await expect(readLocalFileWithLimit(path.join(dir, 'missing.txt'), 16, 'file_path')).rejects.toThrow(
      /not found/,
    );
    await expect(readLocalFileWithLimit(dir, 16, 'file_path')).rejects.toThrow(/not a regular file/);
    await expect(readLocalFileWithLimit(bigFile, 16, 'file_path')).rejects.toThrow(/exceeds maximum/);
  });

  it('enforces exactly one source and filename requirement for base64', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'audio.wav');
    await writeFile(filePath, Buffer.from('RIFF'));

    await expect(resolveBinaryInput({ maxBytes: 100, label: 'ASR' })).rejects.toThrow(/exactly one/);
    await expect(
      resolveBinaryInput({ filePath, fileBase64: Buffer.from('x').toString('base64'), maxBytes: 100, label: 'ASR' }),
    ).rejects.toThrow(/exactly one/);
    await expect(
      resolveBinaryInput({ fileBase64: Buffer.from('x').toString('base64'), maxBytes: 100, label: 'ASR' }),
    ).rejects.toThrow(/filename is required/);

    const resolved = await resolveBinaryInput({
      fileBase64: Buffer.from('audio-bytes').toString('base64'),
      filename: 'clip.wav',
      maxBytes: 100,
      label: 'ASR',
    });
    expect(resolved.filename).toBe('clip.wav');
    expect(resolved.data.toString('utf8')).toBe('audio-bytes');
  });
});

describe('validateFileId', () => {
  it('accepts valid file IDs and rejects empty, traversal, whitespace, or delimiter characters', () => {
    expect(validateFileId('file-api-0a1b2c3d')).toBe('file-api-0a1b2c3d');
    expect(validateFileId('  file-api-123  ')).toBe('file-api-123');
    expect(() => validateFileId('')).toThrow(/empty/);
    expect(() => validateFileId('.')).toThrow();
    expect(() => validateFileId('..')).toThrow();
    expect(() => validateFileId('file/123')).toThrow(/delimiters/);
    expect(() => validateFileId('file?x=1')).toThrow(/delimiters/);
    expect(() => validateFileId('file#frag')).toThrow(/delimiters/);
    expect(() => validateFileId('file 123')).toThrow(/delimiters/);
  });
});

describe('isSupportedImageMagic', () => {
  it('recognizes JPEG, PNG, GIF87a, GIF89a, and WebP magic headers', () => {
    expect(isSupportedImageMagic(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe(true);
    expect(isSupportedImageMagic(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);
    expect(isSupportedImageMagic(Buffer.from('GIF87a'))).toBe(true);
    expect(isSupportedImageMagic(Buffer.from('GIF89a'))).toBe(true);
    expect(isSupportedImageMagic(Buffer.from('RIFF\x00\x00\x00\x00WEBP'))).toBe(true);
  });

  it('rejects non-image or truncated headers', () => {
    expect(isSupportedImageMagic(Buffer.from('plain text'))).toBe(false);
    expect(isSupportedImageMagic(Buffer.from('%PDF-1.4'))).toBe(false);
    expect(isSupportedImageMagic(Buffer.from('RIFF\x00\x00\x00\x00WAVE'))).toBe(false);
    expect(isSupportedImageMagic(Buffer.from([0xff, 0xd8]))).toBe(false);
  });
});

describe('resolveBinaryBlobInput', () => {
  it('uses openAsBlob (without readFile) for file_path and validates header before decoding full Base64', async () => {
    const dir = await makeTempDir();
    const imgPath = path.join(dir, 'sample.png');
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
    await writeFile(imgPath, pngBytes);

    fsSpies.openAsBlob.mockClear();
    fsSpies.readFile.mockClear();

    const fromPath = await resolveBinaryBlobInput({
      filePath: imgPath,
      maxBytes: 64,
      label: 'upload',
      validateSize: async (_len, readHeader) => {
        expect(isSupportedImageMagic(await readHeader())).toBe(true);
      },
    });
    expect(fsSpies.openAsBlob).toHaveBeenCalledTimes(1);
    expect(fsSpies.openAsBlob).toHaveBeenCalledWith(imgPath);
    expect(fsSpies.readFile).not.toHaveBeenCalled();
    expect(fromPath.filename).toBe('sample.png');
    expect(Buffer.from(await fromPath.blob.arrayBuffer()).equals(pngBytes)).toBe(true);

    const nonImageBase64 = Buffer.from('not an image at all').toString('base64');
    const bufferFromSpy = vi.spyOn(Buffer, 'from');
    let peekedIsImage: boolean | undefined;
    try {
      await expect(
        resolveBinaryBlobInput({
          fileBase64: nonImageBase64,
          filename: 'notes.txt',
          maxBytes: 64,
          label: 'upload',
          validateSize: async (_len, readHeader) => {
            peekedIsImage = isSupportedImageMagic(await readHeader());
            if (!peekedIsImage) {
              throw new Error('rejected non-image');
            }
          },
        }),
      ).rejects.toThrow(/rejected non-image/);

      const base64Calls = bufferFromSpy.mock.calls.filter((args) => args[1] === 'base64');
      expect(base64Calls).toEqual([[nonImageBase64.slice(0, 16), 'base64']]);
    } finally {
      bufferFromSpy.mockRestore();
    }
    expect(peekedIsImage).toBe(false);
  });

  it('rejects file_path uploads if file size changes between stat and openAsBlob', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'race.bin');
    await writeFile(filePath, Buffer.alloc(10, 1));

    fsSpies.openAsBlob.mockResolvedValueOnce(new Blob([Buffer.alloc(128, 2)]));

    await expect(
      resolveBinaryBlobInput({
        filePath,
        maxBytes: 64,
        label: 'upload',
      }),
    ).rejects.toThrow(/file size changed during validation/);
  });
});
