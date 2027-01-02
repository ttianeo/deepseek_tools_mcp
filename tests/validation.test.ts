import { constants as fsConstants } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fsSpies = vi.hoisted(() => ({
  openAsBlob: vi.fn(),
  readFile: vi.fn(),
  link: vi.fn(),
  copyFile: vi.fn(),
  rm: vi.fn(),
}));

const actualFsPromises = vi.hoisted(() => ({
  link: null as null | typeof import('node:fs/promises').link,
  copyFile: null as null | typeof import('node:fs/promises').copyFile,
  rm: null as null | typeof import('node:fs/promises').rm,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  fsSpies.openAsBlob.mockImplementation(actual.openAsBlob);
  return { ...actual, openAsBlob: fsSpies.openAsBlob };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  actualFsPromises.link = actual.link;
  actualFsPromises.copyFile = actual.copyFile;
  actualFsPromises.rm = actual.rm;
  fsSpies.readFile.mockImplementation(actual.readFile);
  fsSpies.link.mockImplementation(actual.link);
  fsSpies.copyFile.mockImplementation(actual.copyFile);
  fsSpies.rm.mockImplementation(actual.rm);
  return {
    ...actual,
    readFile: fsSpies.readFile,
    link: fsSpies.link,
    copyFile: fsSpies.copyFile,
    rm: fsSpies.rm,
  };
});
import {
  decodeBase64Strict,
  isSupportedImageMagic,
  readLocalFileWithLimit,
  resolveBinaryBlobInput,
  resolveBinaryInput,
  resolveTtsOutputPath,
  validateAndCleanBase64,
  validateTtsOutputPathPreFlight,
  writeStreamToFileAtomic,
} from '../src/utils/files.js';
import {
  countTtsBilledChars,
  sanitizeFilename,
  stripMarkdownForTtsEstimate,
  validateFileId,
  validateFunctionName,
  validateHttpUrl,
  validateImageUrlOrDataUrl,
  validateStopSequences,
  validateUtf8MaxBytes,
} from '../src/utils/validation.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'deepseek-mcp-val-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  if (actualFsPromises.link) fsSpies.link.mockImplementation(actualFsPromises.link);
  if (actualFsPromises.copyFile) fsSpies.copyFile.mockImplementation(actualFsPromises.copyFile);
  if (actualFsPromises.rm) fsSpies.rm.mockImplementation(actualFsPromises.rm);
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
  it('accepts bare filenames and rejects traversal, separators, control chars, colons, and oversized names', () => {
    expect(sanitizeFilename('report.pdf')).toBe('report.pdf');
    expect(sanitizeFilename('中文文档.pdf')).toBe('中文文档.pdf');
    expect(() => sanitizeFilename('')).toThrow(/empty/);
    expect(() => sanitizeFilename('..')).toThrow();
    expect(() => sanitizeFilename('../secret.pdf')).toThrow(/separators/);
    expect(() => sanitizeFilename('dir\\file.wav')).toThrow(/separators/);
    expect(() => sanitizeFilename('null\0byte.wav')).toThrow(/separators|null/);
    expect(() => sanitizeFilename('bad\r\nheader.pdf')).toThrow(/control characters/);
    expect(() => sanitizeFilename('bad\x07bell.pdf')).toThrow(/control characters/);
    expect(() => sanitizeFilename('bad\x7fdel.pdf')).toThrow(/control characters/);
    expect(() => sanitizeFilename('C:drive.pdf')).toThrow(/":"/);
    expect(() => sanitizeFilename('a'.repeat(513))).toThrow(/exceeds maximum of 512 bytes/);
    expect(() => sanitizeFilename('a'.repeat(20), 10)).toThrow(/exceeds maximum of 10 bytes/);
    expect(() => sanitizeFilename('中'.repeat(4), 'custom', 10)).toThrow(/Invalid custom.*10 bytes/);
  });
});

describe('countTtsBilledChars', () => {
  it('weights Chinese (Han) characters as 2 and other characters as 1', () => {
    expect(countTtsBilledChars('Hello')).toBe(5);
    expect(countTtsBilledChars('你好')).toBe(4);
    expect(countTtsBilledChars('你好 DeepSeek!')).toBe(4 + 1 + 9);
  });
});

describe('stripMarkdownForTtsEstimate', () => {
  it('strips common Markdown delimiters while preserving literal math and snake_case', () => {
    expect(stripMarkdownForTtsEstimate('**OK**')).toBe('OK');
    expect(stripMarkdownForTtsEstimate('你好，**测试**！')).toBe('你好，测试！');
    expect(stripMarkdownForTtsEstimate('# Title\n- *item* with `code` and [link](https://example.com)')).toBe(
      'Title\nitem with code and link',
    );
    expect(stripMarkdownForTtsEstimate('2 * 3 * 4 and foo_bar_baz')).toBe('2 * 3 * 4 and foo_bar_baz');
  });
});

describe('decodeBase64Strict and validateAndCleanBase64', () => {
  it('validates and decodes valid standard base64 including optional newlines', () => {
    const raw = Buffer.from('DeepSeek Tools MCP').toString('base64');
    const wrapped = `${raw.slice(0, 8)}\n${raw.slice(8)}`;
    const validated = validateAndCleanBase64(wrapped, 64, 'test');
    expect(validated.cleaned).toBe(raw);
    expect(validated.expectedBytes).toBe('DeepSeek Tools MCP'.length);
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
  it('reads regular files (including file:// URIs) within limit and rejects missing, empty (0-byte), directory, or oversized files', async () => {
    const dir = await makeTempDir();
    const okFile = path.join(dir, 'sample.txt');
    const emptyFile = path.join(dir, 'empty.txt');
    const bigFile = path.join(dir, 'big.bin');
    await writeFile(okFile, 'hello');
    await writeFile(emptyFile, '');
    await writeFile(bigFile, Buffer.alloc(64, 0));

    const result = await readLocalFileWithLimit(okFile, 16, 'file_path');
    expect(result.filename).toBe('sample.txt');
    expect(result.data.toString('utf8')).toBe('hello');

    // file:// URI support
    const fileUriResult = await readLocalFileWithLimit(pathToFileURL(okFile).href, 16, 'file_path');
    expect(fileUriResult.filename).toBe('sample.txt');
    expect(fileUriResult.data.toString('utf8')).toBe('hello');

    await expect(readLocalFileWithLimit(emptyFile, 16, 'file_path')).rejects.toThrow(/empty \(0 bytes\)/);
    await expect(readLocalFileWithLimit(path.join(dir, 'missing.txt'), 16, 'file_path')).rejects.toThrow(
      /not found/,
    );
    await expect(readLocalFileWithLimit(dir, 16, 'file_path')).rejects.toThrow(/not a regular file/);
    await expect(readLocalFileWithLimit(bigFile, 16, 'file_path')).rejects.toThrow(/exceeds maximum/);
  });

  it('enforces allowedLocalDirs containment and blocks symlink/junction escapes', async () => {
    const root = await makeTempDir();
    const allowedDir = path.join(root, 'allowed');
    const outsideDir = path.join(root, 'outside');
    await mkdir(allowedDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    const insideFile = path.join(allowedDir, 'ok.txt');
    const outsideFile = path.join(outsideDir, 'secret.txt');
    await writeFile(insideFile, 'safe-data');
    await writeFile(outsideFile, 'secret-data');

    // Direct read inside allowedDir succeeds
    const ok = await readLocalFileWithLimit(insideFile, 64, 'file_path', {
      allowedLocalDirs: [allowedDir],
    });
    expect(ok.data.toString('utf8')).toBe('safe-data');

    // Direct read outside allowedDir fails
    await expect(
      readLocalFileWithLimit(outsideFile, 64, 'file_path', {
        allowedLocalDirs: [allowedDir],
      }),
    ).rejects.toThrow(/outside the allowed local directories/i);

    // Symlink / Windows junction inside allowedDir pointing to outsideDir is blocked via realpath
    const escapeLinkDir = path.join(allowedDir, 'escape-link');
    await symlink(outsideDir, escapeLinkDir, process.platform === 'win32' ? 'junction' : 'dir');
    const escapedPath = path.join(escapeLinkDir, 'secret.txt');

    await expect(
      readLocalFileWithLimit(escapedPath, 64, 'file_path', {
        allowedLocalDirs: [allowedDir],
      }),
    ).rejects.toThrow(/outside the allowed local directories/i);

    await expect(
      resolveBinaryBlobInput({
        filePath: escapedPath,
        maxBytes: 64,
        label: 'upload',
        allowedLocalDirs: [allowedDir],
      }),
    ).rejects.toThrow(/outside the allowed local directories/i);

    // When allowedLocalDirs is configured, resolveBinaryBlobInput reads via single-FD
    // readLocalFileWithLimit (avoiding stat -> openAsBlob TOCTOU) and validates header first.
    const validPng = path.join(allowedDir, 'ok.png');
    await writeFile(validPng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]));
    fsSpies.openAsBlob.mockClear();
    const blobRes = await resolveBinaryBlobInput({
      filePath: validPng,
      maxBytes: 64,
      label: 'upload',
      allowedLocalDirs: [allowedDir],
      validateSize: async (_len, readHeader) => {
        expect(isSupportedImageMagic(await readHeader())).toBe(true);
      },
    });
    expect(fsSpies.openAsBlob).not.toHaveBeenCalled();
    expect(blobRes.filename).toBe('ok.png');
    expect(Buffer.from(await blobRes.blob.arrayBuffer()).length).toBe(9);

    // On POSIX, O_NOFOLLOW rejects leaf symlinks in readLocalFileWithLimit even inside allowedLocalDirs.
    if (process.platform !== 'win32') {
      const leafLink = path.join(allowedDir, 'leaf-link.txt');
      await symlink(insideFile, leafLink);
      await expect(
        readLocalFileWithLimit(leafLink, 64, 'file_path', {
          allowedLocalDirs: [allowedDir],
        }),
      ).rejects.toThrow(/symlink/i);
    }
  });

  it('rejects remote file:// hosts on all platforms and Windows device namespace / unallowed UNC paths', async () => {
    const dir = await makeTempDir();
    for (const badUri of [
      'file://attacker.example/share/secret.txt',
      'file://127.0.0.1/c$/Windows/win.ini',
      'file://[::1]/c$/Windows/win.ini',
    ]) {
      await expect(readLocalFileWithLimit(badUri, 64, 'file_path')).rejects.toThrow(
        /remote file:\/\/ host/i,
      );
      await expect(
        readLocalFileWithLimit(badUri, 64, 'file_path', { allowedLocalDirs: [dir] }),
      ).rejects.toThrow(/remote file:\/\/ host/i);
      expect(() => resolveTtsOutputPath(badUri, dir, 'wav')).toThrow(/remote file:\/\/ host/i);
      await expect(
        validateTtsOutputPathPreFlight(badUri, { allowedLocalDirs: [dir] }),
      ).rejects.toThrow(/remote file:\/\/ host/i);
    }

    if (process.platform === 'win32') {
      for (const devPath of [
        '\\\\.\\pipe\\foo',
        '\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1\\secret',
        '\\\\?\\C:\\Windows\\win.ini',
      ]) {
        await expect(readLocalFileWithLimit(devPath, 64, 'file_path')).rejects.toThrow(
          /device namespace/i,
        );
        expect(() => resolveTtsOutputPath(devPath, dir, 'wav')).toThrow(/device namespace/i);
        await expect(validateTtsOutputPathPreFlight(devPath)).rejects.toThrow(/device namespace/i);
      }

      const uncPath = '\\\\attacker.example\\share\\secret.txt';
      await expect(readLocalFileWithLimit(uncPath, 64, 'file_path')).rejects.toThrow(/UNC paths/i);
      await expect(
        readLocalFileWithLimit(uncPath, 64, 'file_path', { allowedLocalDirs: [dir] }),
      ).rejects.toThrow(/UNC paths/i);
      expect(() => resolveTtsOutputPath(uncPath, dir, 'wav')).toThrow(/UNC paths/i);
      await expect(
        validateTtsOutputPathPreFlight(uncPath, { allowedLocalDirs: [dir] }),
      ).rejects.toThrow(/UNC paths/i);
    }
  });

  it('enforces exactly one source, forwards AbortSignal to remoteFileFetcher, and requires filename for base64', async () => {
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

    const controller = new AbortController();
    const fetcher = vi.fn().mockResolvedValue({
      data: Buffer.from('remote-bytes'),
      filename: 'remote.wav',
      finalUrl: 'https://example.com/remote.wav',
    });
    await resolveBinaryInput({
      fileUrl: 'https://example.com/remote.wav',
      maxBytes: 100,
      label: 'ASR',
      signal: controller.signal,
      remoteFileFetcher: fetcher,
    });
    expect(fetcher).toHaveBeenCalledWith(expect.objectContaining({ signal: controller.signal }));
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

    // 0-byte local file is rejected
    const emptyFile = path.join(dir, 'zero.png');
    await writeFile(emptyFile, '');
    await expect(
      resolveBinaryBlobInput({
        filePath: emptyFile,
        maxBytes: 64,
        label: 'upload',
      }),
    ).rejects.toThrow(/empty \(0 bytes\)/);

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

describe('TTS output path validation and atomic stream writes', () => {
  it('supports file:// URIs in resolveTtsOutputPath and validates pre-flight directory/overwrite/Windows constraints', async () => {
    const dir = await makeTempDir();
    const targetFile = path.join(dir, 'speech.wav');
    expect(resolveTtsOutputPath(pathToFileURL(targetFile).href, dir, 'wav')).toBe(targetFile);

    // Rejects existing directory
    await expect(validateTtsOutputPathPreFlight(dir)).rejects.toThrow(/is a directory/i);

    // Rejects symlink/junction to directory
    const subDir = path.join(dir, 'subdir');
    await mkdir(subDir);
    const linkToDir = path.join(dir, 'dir-link');
    await symlink(subDir, linkToDir, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(validateTtsOutputPathPreFlight(linkToDir)).rejects.toThrow(/directory/i);

    // Rejects existing file when allowOverwrite === false
    await writeFile(targetFile, 'existing');
    await expect(
      validateTtsOutputPathPreFlight(targetFile, { allowOverwrite: false }),
    ).rejects.toThrow(/already exists/i);
    await expect(
      validateTtsOutputPathPreFlight(targetFile, { allowOverwrite: true }),
    ).resolves.toBeUndefined();

    // Rejects control characters on all platforms
    await expect(
      validateTtsOutputPathPreFlight(path.join(dir, 'bad\nname.wav')),
    ).rejects.toThrow(/control characters/i);

    // Rejects paths outside allowedLocalDirs (including via symlink/junction ancestor)
    const outsideDir = await makeTempDir();
    const escapeLink = path.join(dir, 'escape-out');
    await symlink(outsideDir, escapeLink, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(
      validateTtsOutputPathPreFlight(path.join(escapeLink, 'new.wav'), {
        allowedLocalDirs: [dir],
      }),
    ).rejects.toThrow(/outside the allowed local directories/i);

    // Windows-specific invalid chars and reserved device names
    if (process.platform === 'win32') {
      await expect(
        validateTtsOutputPathPreFlight(path.join(dir, 'bad<name>.wav')),
      ).rejects.toThrow(/invalid Windows characters/i);
      await expect(
        validateTtsOutputPathPreFlight(path.join(dir, 'bad:name.wav')),
      ).rejects.toThrow(/invalid Windows characters/i);
      await expect(
        validateTtsOutputPathPreFlight(path.join(dir, 'CON')),
      ).rejects.toThrow(/reserved Windows device name/i);
      await expect(
        validateTtsOutputPathPreFlight(path.join(dir, 'nul.wav')),
      ).rejects.toThrow(/reserved Windows device name/i);
      await expect(
        validateTtsOutputPathPreFlight(path.join(dir, 'COM1.pcm')),
      ).rejects.toThrow(/reserved Windows device name/i);
      await expect(
        validateTtsOutputPathPreFlight(path.join(dir, 'lpt9.wav')),
      ).rejects.toThrow(/reserved Windows device name/i);
      await expect(
        validateTtsOutputPathPreFlight(path.join(dir, 'CONIN$')),
      ).rejects.toThrow(/reserved Windows device name/i);
      await expect(
        validateTtsOutputPathPreFlight(path.join(dir, 'CONOUT$')),
      ).rejects.toThrow(/reserved Windows device name/i);
      await expect(
        validateTtsOutputPathPreFlight(path.join(dir, 'conin$.wav')),
      ).rejects.toThrow(/reserved Windows device name/i);
      await expect(
        validateTtsOutputPathPreFlight(path.join(dir, 'trailing-space. ')),
      ).rejects.toThrow(/space or dot/i);
      await expect(
        validateTtsOutputPathPreFlight(path.join(dir, 'trailing-dot.')),
      ).rejects.toThrow(/space or dot/i);
    }
  });

  it('writes atomically, enforces maxBytes and AbortSignal, and cleans up temp files on failure', async () => {
    const dir = await makeTempDir();
    const okPath = path.join(dir, 'nested', 'ok.wav');

    const okStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(Buffer.from('RIFF')));
        controller.enqueue(new Uint8Array(Buffer.from('WAVE')));
        controller.close();
      },
    });

    const written = await writeStreamToFileAtomic(okStream, okPath, {
      maxBytes: 16,
      allowedLocalDirs: [dir],
    });
    expect(written).toBe(8);
    expect((await readFile(okPath)).toString('utf8')).toBe('RIFFWAVE');

    // Enforce allowOverwrite: false
    const overwriteStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(Buffer.from('NEW')));
        controller.close();
      },
    });
    await expect(
      writeStreamToFileAtomic(overwriteStream, okPath, { allowOverwrite: false }),
    ).rejects.toThrow(/already exists/i);
    expect((await readFile(okPath)).toString('utf8')).toBe('RIFFWAVE');

    // Enforce maxBytes and verify no leftover temp files
    const overLimitPath = path.join(dir, 'nested', 'too-big.wav');
    const bigStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(Buffer.alloc(10, 1)));
        controller.enqueue(new Uint8Array(Buffer.alloc(10, 2)));
        controller.close();
      },
    });
    await expect(
      writeStreamToFileAtomic(bigStream, overLimitPath, { maxBytes: 15 }),
    ).rejects.toThrow(/exceeds maximum allowed \(15 bytes\)/i);

    const remainingEntries = await readdir(path.join(dir, 'nested'));
    expect(remainingEntries).toEqual(['ok.wav']);

    // Enforce AbortSignal and clean up temp file
    const abortPath = path.join(dir, 'nested', 'aborted.wav');
    const controller = new AbortController();
    const slowStream = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        ctrl.enqueue(new Uint8Array(Buffer.from('chunk')));
        return new Promise((resolve) => setTimeout(resolve, 100));
      },
    });
    setTimeout(() => controller.abort(new Error('tts-aborted')), 20);
    await expect(
      writeStreamToFileAtomic(slowStream, abortPath, { signal: controller.signal }),
    ).rejects.toThrow();

    const afterAbortEntries = await readdir(path.join(dir, 'nested'));
    expect(afterAbortEntries).toEqual(['ok.wav']);

    // Concurrent allowOverwrite: false writes are atomic (exactly one succeeds)
    const racePath = path.join(dir, 'nested', 'race.wav');
    const makeStream = (label: string) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(Buffer.from(label)));
          controller.close();
        },
      });
    const raceResults = await Promise.allSettled([
      writeStreamToFileAtomic(makeStream('winner-A'), racePath, { allowOverwrite: false }),
      writeStreamToFileAtomic(makeStream('winner-B'), racePath, { allowOverwrite: false }),
    ]);
    const fulfilled = raceResults.filter((r) => r.status === 'fulfilled');
    const rejected = raceResults.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(String((rejected[0] as PromiseRejectedResult).reason)).toMatch(/already exists/i);
    const raceContents = (await readFile(racePath)).toString('utf8');
    expect(['winner-A', 'winner-B']).toContain(raceContents);

    // Rejects intermediate symlink directory inside os.tmpdir() before creating target subdirs
    const outsideTarget = await makeTempDir();
    const tmpLink = path.join(dir, 'sym-intermediate');
    await symlink(outsideTarget, tmpLink, process.platform === 'win32' ? 'junction' : 'dir');
    const escapedOutput = path.join(tmpLink, 'should-not-create', 'out.wav');
    await expect(writeStreamToFileAtomic(makeStream('x'), escapedOutput)).rejects.toThrow(
      /must not be a symlink/i,
    );
    expect(await readdir(outsideTarget)).toEqual([]);

    // On POSIX, rejects group/world-writable directories inside os.tmpdir()
    if (process.platform !== 'win32') {
      const { chmod } = await import('node:fs/promises');
      const writableDir = path.join(dir, 'world-writable');
      await mkdir(writableDir, { mode: 0o700 });
      await chmod(writableDir, 0o777);
      await expect(
        writeStreamToFileAtomic(makeStream('x'), path.join(writableDir, 'out.wav')),
      ).rejects.toThrow(/group- or world-writable/i);
    }
  });

  it('handles EEXIST, COPYFILE_EXCL fallback codes, and win32 link retries in moveFileWithoutOverwrite', async () => {
    const dir = await makeTempDir();
    const makeStream = (label: string) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(Buffer.from(label)));
          controller.close();
        },
      });
    const makeErrno = (code: string) => {
      const err = new Error(`mock ${code}`) as NodeJS.ErrnoException;
      err.code = code;
      return err;
    };

    // 1. EEXIST from link() maps directly to ValidationError without calling copyFile.
    fsSpies.link.mockRejectedValueOnce(makeErrno('EEXIST'));
    fsSpies.copyFile.mockClear();
    const existTarget = path.join(dir, 'exists-link.wav');
    await expect(
      writeStreamToFileAtomic(makeStream('data'), existTarget, { allowOverwrite: false }),
    ).rejects.toThrow(/file already exists/i);
    expect(fsSpies.copyFile).not.toHaveBeenCalled();

    // 2. Non-hardlink error codes fall back to copyFile(..., COPYFILE_EXCL) and clean up temp files.
    const fallbackCodes = ['EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'EINVAL', 'EPERM', 'EMLINK'] as const;
    for (const code of fallbackCodes) {
      const target = path.join(dir, `fallback-${code}.wav`);
      fsSpies.link.mockClear();
      fsSpies.copyFile.mockClear();
      fsSpies.link.mockRejectedValueOnce(makeErrno(code));

      const written = await writeStreamToFileAtomic(makeStream(`ok-${code}`), target, {
        allowOverwrite: false,
      });
      expect(written).toBe(`ok-${code}`.length);
      expect(fsSpies.link).toHaveBeenCalledTimes(1);
      expect(fsSpies.copyFile).toHaveBeenCalledWith(
        expect.any(String),
        target,
        fsConstants.COPYFILE_EXCL,
      );
      expect((await readFile(target)).toString('utf8')).toBe(`ok-${code}`);
    }

    // 3. EEXIST from copyFile(..., COPYFILE_EXCL) fallback maps to ValidationError.
    const raceFallbackTarget = path.join(dir, 'race-fallback.wav');
    fsSpies.link.mockRejectedValueOnce(makeErrno('EINVAL'));
    fsSpies.copyFile.mockRejectedValueOnce(makeErrno('EEXIST'));
    await expect(
      writeStreamToFileAtomic(makeStream('new'), raceFallbackTarget, { allowOverwrite: false }),
    ).rejects.toThrow(/file already exists/i);

    // 4. Unrelated error code (ENOSPC) rethrows without falling back to copyFile.
    fsSpies.copyFile.mockClear();
    fsSpies.link.mockRejectedValueOnce(makeErrno('ENOSPC'));
    await expect(
      writeStreamToFileAtomic(makeStream('fail'), path.join(dir, 'enospc.wav'), {
        allowOverwrite: false,
      }),
    ).rejects.toThrow(/ENOSPC/);
    expect(fsSpies.copyFile).not.toHaveBeenCalled();

    // 5. On win32, transient EBUSY / EACCES on link() retries without falling back to copyFile.
    if (process.platform === 'win32') {
      const retryTarget = path.join(dir, 'retry-win32.wav');
      fsSpies.link.mockClear();
      fsSpies.copyFile.mockClear();
      fsSpies.link
        .mockRejectedValueOnce(makeErrno('EBUSY'))
        .mockRejectedValueOnce(makeErrno('EACCES'))
        .mockImplementationOnce(actualFsPromises.link!);

      const written = await writeStreamToFileAtomic(makeStream('retried'), retryTarget, {
        allowOverwrite: false,
      });
      expect(written).toBe('retried'.length);
      expect(fsSpies.link).toHaveBeenCalledTimes(3);
      expect(fsSpies.copyFile).not.toHaveBeenCalled();
      expect((await readFile(retryTarget)).toString('utf8')).toBe('retried');
    }

    // Ensure no leftover .tmp files remain in dir.
    const entries = await readdir(dir);
    expect(entries.filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });
});

describe('validateUtf8MaxBytes', () => {
  it('measures UTF-8 byte length rather than UTF-16 code units', () => {
    expect(validateUtf8MaxBytes('abc', 3, 'field')).toBe('abc');
    expect(() => validateUtf8MaxBytes('中', 2, 'field')).toThrow(/exceeds maximum of 2 bytes/);
    expect(validateUtf8MaxBytes('中', 3, 'field')).toBe('中');
  });
});

describe('validateFunctionName', () => {
  it('accepts valid identifiers and rejects empty, long, or invalid characters', () => {
    expect(validateFunctionName('get_weather-v2')).toBe('get_weather-v2');
    expect(() => validateFunctionName('')).toThrow(/empty/);
    expect(() => validateFunctionName('a'.repeat(129))).toThrow(/128/);
    expect(() => validateFunctionName('bad name')).toThrow(/must match/);
    expect(() => validateFunctionName('bad.name')).toThrow(/must match/);
  });
});

describe('validateStopSequences', () => {
  it('accepts 1-16 non-empty sequences <= 512 UTF-8 bytes and rejects violations', () => {
    expect(validateStopSequences('END')).toBe('END');
    expect(validateStopSequences(['STOP', '\n\n'])).toEqual(['STOP', '\n\n']);
    expect(() => validateStopSequences('')).toThrow(/empty/);
    expect(() => validateStopSequences([])).toThrow(/at least 1/);
    expect(() => validateStopSequences(Array.from({ length: 17 }, (_, i) => `s${i}`))).toThrow(/16/);
    expect(() => validateStopSequences(['x'.repeat(513)])).toThrow(/512 bytes/);
  });
});

describe('validateImageUrlOrDataUrl', () => {
  it('accepts HTTP/HTTPS URLs and valid base64 image data URLs', () => {
    expect(validateImageUrlOrDataUrl('https://example.com/a.png')).toBe('https://example.com/a.png');
    expect(validateImageUrlOrDataUrl('data:image/jpeg;base64,/9j/4AAQ')).toBe('data:image/jpeg;base64,/9j/4AAQ');
    expect(validateImageUrlOrDataUrl('data:image/webp;base64,UklGRg==')).toBe('data:image/webp;base64,UklGRg==');
    expect(() => validateImageUrlOrDataUrl('')).toThrow(/empty/);
    expect(() => validateImageUrlOrDataUrl('https://user:pass@example.com/a.png')).toThrow(/username or password/);
    expect(() => validateImageUrlOrDataUrl('data:text/plain;base64,YQ==')).toThrow(/JPEG, PNG, GIF, or WebP/);
    expect(() => validateImageUrlOrDataUrl('data:image/svg+xml;base64,PHN2Zz4=')).toThrow(/JPEG, PNG, GIF, or WebP/);
    expect(() => validateImageUrlOrDataUrl('data:image/png;base64,abc')).toThrow(/JPEG, PNG, GIF, or WebP/);
    expect(() => validateImageUrlOrDataUrl('data:image/png;base64,====')).toThrow(/JPEG, PNG, GIF, or WebP/);
    expect(() => validateImageUrlOrDataUrl('data:image/png;base64,A===')).toThrow(/JPEG, PNG, GIF, or WebP/);
  });
});
