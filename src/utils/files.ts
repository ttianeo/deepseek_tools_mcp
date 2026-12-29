// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { TtsFormat } from '../types.js';
import { ValidationError, sanitizeFilename } from './validation.js';

const STANDARD_BASE64_REGEX = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * Strictly decode standard Base64 data (no data: URL prefix, no URL-safe alphabet)
 * while checking the decoded byte length against maxBytes before allocating.
 */
export function decodeBase64Strict(raw: string, maxBytes: number, label: string): Buffer {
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

  const decoded = Buffer.from(cleaned, 'base64');
  if (decoded.length !== expectedBytes) {
    throw new ValidationError(`Invalid ${label}: Base64 data could not be decoded cleanly.`);
  }
  return decoded;
}

/**
 * Read a local regular file after verifying existence and checking its size against maxBytes.
 */
export async function readLocalFileWithLimit(
  filePath: string,
  maxBytes: number,
  label: string,
): Promise<{ data: Buffer; filename: string; resolvedPath: string }> {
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

  const data = await readFile(resolvedPath);
  return {
    data,
    filename: path.basename(resolvedPath),
    resolvedPath,
  };
}

export interface BinaryInputOptions {
  filePath?: string;
  fileBase64?: string;
  filename?: string;
  maxBytes: number;
  label: string;
}

/**
 * Resolve a binary file input from either a local path or pure Base64 data.
 */
export async function resolveBinaryInput(
  options: BinaryInputOptions,
): Promise<{ data: Buffer; filename: string }> {
  const hasPath = options.filePath !== undefined;
  const hasBase64 = options.fileBase64 !== undefined;

  if (hasPath === hasBase64) {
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
