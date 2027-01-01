// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import { randomUUID } from 'node:crypto';
import { createWriteStream, openAsBlob } from 'node:fs';
import { mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { TtsFormat } from '../types.js';
import { ValidationError, sanitizeFilename } from './validation.js';

const STANDARD_BASE64_REGEX = /^[A-Za-z0-9+/]*={0,2}$/;
const IMAGE_MAGIC_HEADER_BYTES = 12;

/**
 * Detect whether raw leading bytes match a supported image format (JPEG, PNG, GIF, WebP).
 * Matches DeepSeek's content-based format detection for user_data uploads.
 */
export function isSupportedImageMagic(header: Uint8Array): boolean {
  // JPEG: FF D8 FF
  if (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
    return true;
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    header.length >= 8 &&
    header[0] === 0x89 &&
    header[1] === 0x50 &&
    header[2] === 0x4e &&
    header[3] === 0x47 &&
    header[4] === 0x0d &&
    header[5] === 0x0a &&
    header[6] === 0x1a &&
    header[7] === 0x0a
  ) {
    return true;
  }
  // GIF: GIF87a or GIF89a
  if (
    header.length >= 6 &&
    header[0] === 0x47 &&
    header[1] === 0x49 &&
    header[2] === 0x46 &&
    header[3] === 0x38 &&
    (header[4] === 0x37 || header[4] === 0x39) &&
    header[5] === 0x61
  ) {
    return true;
  }
  // WebP: RIFF????WEBP
  if (
    header.length >= 12 &&
    header[0] === 0x52 &&
    header[1] === 0x49 &&
    header[2] === 0x46 &&
    header[3] === 0x46 &&
    header[8] === 0x57 &&
    header[9] === 0x45 &&
    header[10] === 0x42 &&
    header[11] === 0x50
  ) {
    return true;
  }
  return false;
}

function validateAndCleanBase64(
  raw: string,
  maxBytes: number,
  label: string,
): { cleaned: string; expectedBytes: number } {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new ValidationError(`Invalid ${label}: base64 data must not be empty.`);
  }
  if (/^data:/i.test(trimmed)) {
    throw new ValidationError(`Invalid ${label}: base64 data must not include a "data:" URI prefix.`);
  }

  // Allow optional CR/LF line wrapping commonly produced by base64 CLI tools.
  const cleaned = trimmed.replace(/[\r\n]+/g, '');
  if (cleaned.length === 0 || cleaned.length % 4 !== 0 || !STANDARD_BASE64_REGEX.test(cleaned)) {
    throw new ValidationError(`Invalid ${label}: value is not valid standard Base64.`);
  }

  const padding = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0;
  const expectedBytes = (cleaned.length / 4) * 3 - padding;
  if (expectedBytes > maxBytes) {
    throw new ValidationError(
      `Invalid ${label}: decoded size (${expectedBytes} bytes) exceeds maximum allowed (${maxBytes} bytes).`,
    );
  }
  return { cleaned, expectedBytes };
}

function decodeCleanedBase64(cleaned: string, expectedBytes: number, label: string): Buffer {
  const decoded = Buffer.from(cleaned, 'base64');
  if (decoded.length !== expectedBytes) {
    throw new ValidationError(`Invalid ${label}: Base64 data could not be decoded cleanly.`);
  }
  return decoded;
}

function peekBase64Header(cleaned: string, maxHeaderBytes: number): Uint8Array {
  const charsNeeded = Math.ceil(maxHeaderBytes / 3) * 4;
  const prefix = cleaned.slice(0, Math.min(cleaned.length, charsNeeded));
  return Buffer.from(prefix, 'base64').subarray(0, maxHeaderBytes);
}

async function statRegularFileWithLimit(
  filePath: string,
  maxBytes: number,
  label: string,
): Promise<{ size: number; filename: string; resolvedPath: string }> {
  const trimmed = filePath.trim();
  if (trimmed.length === 0) {
    throw new ValidationError(`Invalid ${label}: file path must not be empty.`);
  }

  const resolvedPath = path.resolve(trimmed);
  let stats;
  try {
    stats = await stat(resolvedPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new ValidationError(`Invalid ${label}: file not found at "${resolvedPath}".`);
    }
    throw new ValidationError(
      `Invalid ${label}: unable to access "${resolvedPath}": ${(error as Error).message}`,
    );
  }

  if (!stats.isFile()) {
    throw new ValidationError(`Invalid ${label}: "${resolvedPath}" is not a regular file.`);
  }
  if (stats.size > maxBytes) {
    throw new ValidationError(
      `Invalid ${label}: file size (${stats.size} bytes) exceeds maximum allowed (${maxBytes} bytes).`,
    );
  }

  return {
    size: stats.size,
    filename: path.basename(resolvedPath),
    resolvedPath,
  };
}

/**
 * Strictly decode standard Base64 data (no data: URL prefix, no URL-safe alphabet)
 * while checking the decoded byte length against maxBytes before allocating.
 */
export function decodeBase64Strict(raw: string, maxBytes: number, label: string): Buffer {
  const { cleaned, expectedBytes } = validateAndCleanBase64(raw, maxBytes, label);
  return decodeCleanedBase64(cleaned, expectedBytes, label);
}

/**
 * Read a local regular file after verifying existence and checking its size against maxBytes.
 */
export async function readLocalFileWithLimit(
  filePath: string,
  maxBytes: number,
  label: string,
): Promise<{ data: Buffer; filename: string; resolvedPath: string }> {
  const info = await statRegularFileWithLimit(filePath, maxBytes, label);
  const data = await readFile(info.resolvedPath);
  return {
    data,
    filename: info.filename,
    resolvedPath: info.resolvedPath,
  };
}

export interface BinaryInputOptions {
  filePath?: string;
  fileBase64?: string;
  filename?: string;
  maxBytes: number;
  label: string;
  allowLocalFiles?: boolean;
}

export interface BinaryBlobInputOptions extends BinaryInputOptions {
  /**
   * Optional format-aware size validator called before buffering/decoding the full payload.
   * readHeader lazily returns up to the first 12 bytes of the input.
   */
  validateSize?: (byteLength: number, readHeader: () => Promise<Uint8Array>) => Promise<void>;
}

/**
 * Resolve a binary file input from either a local path or pure Base64 data.
 */
export async function resolveBinaryInput(
  options: BinaryInputOptions,
): Promise<{ data: Buffer; filename: string }> {
  const allowLocalFiles = options.allowLocalFiles ?? true;
  const hasPath = options.filePath !== undefined;
  const hasBase64 = options.fileBase64 !== undefined;

  if (!allowLocalFiles) {
    if (hasPath) {
      throw new ValidationError(
        `file_path is disabled in remote HTTP mode for ${options.label}; provide file_base64 and filename instead.`,
      );
    }
    if (!hasBase64) {
      throw new ValidationError(`file_base64 is required for ${options.label}.`);
    }
  } else if (hasPath === hasBase64) {
    throw new ValidationError(`Provide exactly one of file_path or file_base64 for ${options.label}.`);
  }

  if (hasPath) {
    const file = await readLocalFileWithLimit(options.filePath!, options.maxBytes, 'file_path');
    const finalName = options.filename !== undefined ? sanitizeFilename(options.filename) : file.filename;
    return { data: file.data, filename: finalName };
  }

  if (options.filename === undefined) {
    throw new ValidationError(`filename is required when providing file_base64 for ${options.label}.`);
  }

  const safeName = sanitizeFilename(options.filename);
  const data = decodeBase64Strict(options.fileBase64!, options.maxBytes, 'file_base64');
  return { data, filename: safeName };
}

/**
 * Resolve a binary upload as a Blob without buffering local files into memory
 * and without an intermediate Uint8Array copy for Base64 inputs.
 */
export async function resolveBinaryBlobInput(
  options: BinaryBlobInputOptions,
): Promise<{ blob: Blob; filename: string }> {
  const allowLocalFiles = options.allowLocalFiles ?? true;
  const hasPath = options.filePath !== undefined;
  const hasBase64 = options.fileBase64 !== undefined;

  if (!allowLocalFiles) {
    if (hasPath) {
      throw new ValidationError(
        `file_path is disabled in remote HTTP mode for ${options.label}; provide file_base64 and filename instead.`,
      );
    }
    if (!hasBase64) {
      throw new ValidationError(`file_base64 is required for ${options.label}.`);
    }
  } else if (hasPath === hasBase64) {
    throw new ValidationError(`Provide exactly one of file_path or file_base64 for ${options.label}.`);
  }

  if (hasPath) {
    const info = await statRegularFileWithLimit(options.filePath!, options.maxBytes, 'file_path');
    const finalName = options.filename !== undefined ? sanitizeFilename(options.filename) : info.filename;
    const blob = await openAsBlob(info.resolvedPath);
    if (blob.size !== info.size) {
      throw new ValidationError(
        `Invalid file_path: file size changed during validation (expected ${info.size} bytes, got ${blob.size} bytes).`,
      );
    }
    if (options.validateSize) {
      await options.validateSize(blob.size, async () => {
        const headerBuffer = await blob.slice(0, IMAGE_MAGIC_HEADER_BYTES).arrayBuffer();
        return new Uint8Array(headerBuffer);
      });
    }
    return { blob, filename: finalName };
  }

  if (options.filename === undefined) {
    throw new ValidationError(`filename is required when providing file_base64 for ${options.label}.`);
  }

  const safeName = sanitizeFilename(options.filename);
  const { cleaned, expectedBytes } = validateAndCleanBase64(options.fileBase64!, options.maxBytes, 'file_base64');
  if (options.validateSize) {
    await options.validateSize(expectedBytes, async () => peekBase64Header(cleaned, IMAGE_MAGIC_HEADER_BYTES));
  }
  const decoded = decodeCleanedBase64(cleaned, expectedBytes, 'file_base64');
  // Zero-copy view avoids duplicating decoded bytes before wrapping in a Blob.
  const view = new Uint8Array(decoded.buffer as ArrayBuffer, decoded.byteOffset, decoded.byteLength);
  return { blob: new Blob([view]), filename: safeName };
}

/**
 * Determine the target file path for synthesized TTS audio.
 */
export function resolveTtsOutputPath(
  outputPath: string | undefined,
  outputDir: string,
  format: TtsFormat,
): string {
  if (outputPath !== undefined && outputPath.trim() !== '') {
    return path.resolve(outputPath.trim());
  }
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const fileName = `tts-${timestamp}-${randomUUID().slice(0, 8)}.${format}`;
  return path.resolve(outputDir, fileName);
}

/**
 * Reject an HTTP response early if its Content-Length header exceeds maxBytes.
 */
export async function assertContentLengthWithinLimit(
  response: Response,
  maxBytes: number,
  label: string,
): Promise<void> {
  const raw = response.headers.get('content-length')?.trim();
  if (!raw || !/^\d+$/.test(raw)) {
    return;
  }
  const declaredBytes = Number.parseInt(raw, 10);
  if (Number.isSafeInteger(declaredBytes) && declaredBytes > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new ValidationError(
      `${label} declared size (${declaredBytes} bytes) exceeds maximum allowed (${maxBytes} bytes).`,
    );
  }
}

/**
 * Read an HTTP response body stream into memory without exceeding maxBytes.
 * Cancels the stream immediately if the limit is exceeded or throws if empty.
 */
export async function readStreamToBufferWithLimit(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  label: string,
): Promise<Buffer> {
  if (!body) {
    throw new Error(`${label} returned an empty response body.`);
  }

  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new ValidationError(
          `${label} size exceeds maximum allowed (${maxBytes} bytes).`,
        );
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }

  if (totalBytes === 0) {
    throw new Error(`${label} stream ended with 0 bytes.`);
  }

  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalBytes);
}

/**
 * Stream an HTTP response body to a temporary sibling file and atomically rename
 * it into place once completed. Removes the temporary file if the stream fails
 * or yields zero bytes.
 */
export async function writeStreamToFileAtomic(
  body: ReadableStream<Uint8Array> | null,
  targetPath: string,
): Promise<number> {
  if (!body) {
    throw new Error('DeepSeek TTS returned an empty response body.');
  }

  const parentDir = path.dirname(targetPath);
  await mkdir(parentDir, { recursive: true });

  const tempPath = path.join(parentDir, `.${path.basename(targetPath)}.${randomUUID()}.tmp`);
  let totalBytes = 0;

  try {
    const nodeStream = Readable.fromWeb(body as import('node:stream/web').ReadableStream<Uint8Array>);
    nodeStream.on('data', (chunk: Buffer | Uint8Array) => {
      totalBytes += chunk.byteLength;
    });

    await pipeline(nodeStream, createWriteStream(tempPath, { flags: 'wx' }));

    if (totalBytes === 0) {
      throw new Error('DeepSeek TTS stream ended with 0 bytes.');
    }

    await rename(tempPath, targetPath);
    return totalBytes;
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {
      // Best-effort cleanup of incomplete temp file.
    });
    throw error;
  }
}
