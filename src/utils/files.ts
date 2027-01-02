// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import { randomBytes, randomUUID } from 'node:crypto';
import {
  constants as fsConstants,
  createWriteStream,
  lstatSync,
  openAsBlob,
  readlinkSync,
  realpathSync,
} from 'node:fs';
import {
  copyFile,
  link,
  lstat,
  mkdir,
  open,
  readlink,
  realpath,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import type { ArtifactBackend } from '../artifacts.js';
import type { TtsFormat } from '../types.js';
import { fetchRemoteFile, type RemoteFileFetcher } from './remote-fetch.js';
import { ValidationError, sanitizeFilename } from './validation.js';

const STANDARD_BASE64_REGEX = /^[A-Za-z0-9+/]*={0,2}$/;
const IMAGE_MAGIC_HEADER_BYTES = 12;
const PATH_CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/;
const WINDOWS_INVALID_FILENAME_CHARS = /[<>:"|?*]/;
const WINDOWS_RESERVED_DEVICE_NAME = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9]|LPT[1-9])(?:\..*)?$/i;
const WINDOWS_DEVICE_NAMESPACE_REGEX = /^(?:\\\\[.?]\\|\/\/[.?]\/)/;
const WINDOWS_UNC_PATH_REGEX = /^\\\\[^\\]/;
const OPEN_READ_FLAGS =
  fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
const WIN32_RENAME_RETRY_DELAYS_MS = [50, 100, 200] as const;
const WIN32_RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const WIN32_RETRYABLE_LINK_CODES = new Set(['EBUSY', 'EACCES']);
const LINK_FALLBACK_COPY_CODES = new Set([
  'EXDEV',
  'ENOTSUP',
  'EOPNOTSUPP',
  'EINVAL',
  'EPERM',
  'EMLINK',
]);

function createLocalAbortError(label: string, signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) {
    return reason;
  }
  const err = new Error(`Operation for ${label} was aborted.`);
  err.name = 'AbortError';
  return err;
}

interface NormalizeLocalFilePathOptions {
  allowedLocalDirs?: readonly string[];
  allowUncForAllowlistEntry?: boolean;
}

function isWindowsDeviceNamespacePath(p: string): boolean {
  return WINDOWS_DEVICE_NAMESPACE_REGEX.test(p);
}

function isWindowsUncPath(p: string): boolean {
  return WINDOWS_UNC_PATH_REGEX.test(p) && !isWindowsDeviceNamespacePath(p);
}

function isUncPathLexicallyAllowed(
  uncPath: string,
  allowedLocalDirs: readonly string[] | undefined,
): boolean {
  if (!allowedLocalDirs || allowedLocalDirs.length === 0) {
    return false;
  }
  for (const dir of allowedLocalDirs) {
    const trimmed = dir.trim();
    if (trimmed.length === 0 || /^file:\/\//i.test(trimmed)) {
      continue;
    }
    const resolvedDir = path.resolve(trimmed);
    if (!isWindowsUncPath(resolvedDir)) {
      continue;
    }
    if (isPathInsideDir(uncPath, resolvedDir)) {
      return true;
    }
  }
  return false;
}

/**
 * Resolve a local path string (supporting `file://` URIs via `fileURLToPath`) into an absolute path.
 * Rejects remote `file://` hosts on all platforms, and on Windows rejects device namespace paths
 * and UNC paths unless lexically matched by `allowedLocalDirs`.
 */
function normalizeLocalFilePath(
  rawPath: string,
  label: string,
  options?: NormalizeLocalFilePathOptions,
): string {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    throw new ValidationError(`Invalid ${label}: file path must not be empty.`);
  }

  let resolved: string;
  if (/^file:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch (error) {
      throw new ValidationError(
        `Invalid ${label}: malformed file:// URI "${trimmed}": ${(error as Error).message}`,
      );
    }
    if (parsed.hostname !== '' && parsed.hostname.toLowerCase() !== 'localhost') {
      throw new ValidationError(
        `Invalid ${label}: remote file:// host "${parsed.hostname}" is not allowed.`,
      );
    }
    try {
      resolved = path.resolve(fileURLToPath(parsed));
    } catch (error) {
      throw new ValidationError(
        `Invalid ${label}: malformed file:// URI "${trimmed}": ${(error as Error).message}`,
      );
    }
  } else {
    resolved = path.resolve(trimmed);
  }

  if (process.platform === 'win32') {
    if (isWindowsDeviceNamespacePath(trimmed) || isWindowsDeviceNamespacePath(resolved)) {
      throw new ValidationError(
        `Invalid ${label}: Windows device namespace paths are not allowed.`,
      );
    }
    if (
      !options?.allowUncForAllowlistEntry &&
      isWindowsUncPath(resolved) &&
      !isUncPathLexicallyAllowed(resolved, options?.allowedLocalDirs)
    ) {
      throw new ValidationError(
        `Invalid ${label}: Windows UNC paths are not allowed unless explicitly permitted in DEEPSEEK_ALLOWED_LOCAL_DIRS.`,
      );
    }
  }

  return resolved;
}

function isPathInsideDir(canonicalTarget: string, canonicalDir: string): boolean {
  const normalizedTarget =
    process.platform === 'win32' ? canonicalTarget.toLowerCase() : canonicalTarget;
  const normalizedDir =
    process.platform === 'win32' ? canonicalDir.toLowerCase() : canonicalDir;
  const rel = path.relative(normalizedDir, normalizedTarget);
  if (rel === '') {
    return true;
  }
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return false;
  }
  return true;
}

const MAX_SYMLINK_DEPTH = 40;

async function resolveCanonicalPathWithAncestor(
  resolvedPath: string,
  visited = new Set<string>(),
): Promise<string> {
  try {
    return await realpath(resolvedPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      throw error;
    }
  }

  // Handle a dangling symlink at resolvedPath itself by following its link target.
  try {
    const linkStats = await lstat(resolvedPath);
    if (linkStats.isSymbolicLink()) {
      const linkTarget = await readlink(resolvedPath);
      const resolvedLinkTarget = path.resolve(path.dirname(resolvedPath), linkTarget);
      if (
        resolvedLinkTarget !== resolvedPath &&
        !visited.has(resolvedLinkTarget) &&
        visited.size < MAX_SYMLINK_DEPTH
      ) {
        visited.add(resolvedPath);
        return await resolveCanonicalPathWithAncestor(resolvedLinkTarget, visited);
      }
      const err = new Error(`ELOOP: too many levels of symbolic links, lstat '${resolvedPath}'`) as NodeJS.ErrnoException;
      err.code = 'ELOOP';
      throw err;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
      throw error;
    }
    // Not a symlink; proceed with nearest existing ancestor.
  }

  const trailingSegments: string[] = [];
  let cursor = resolvedPath;
  while (true) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return resolvedPath;
    }
    trailingSegments.push(path.basename(cursor));
    cursor = parent;
    try {
      const canonicalAncestor = await realpath(cursor);
      return path.join(canonicalAncestor, ...trailingSegments.reverse());
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw error;
      }
    }
  }
}

function resolveCanonicalPathWithAncestorSync(
  resolvedPath: string,
  visited = new Set<string>(),
): string {
  try {
    return realpathSync(resolvedPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      throw error;
    }
  }

  try {
    const linkStats = lstatSync(resolvedPath);
    if (linkStats.isSymbolicLink()) {
      const linkTarget = readlinkSync(resolvedPath);
      const resolvedLinkTarget = path.resolve(path.dirname(resolvedPath), linkTarget);
      if (
        resolvedLinkTarget !== resolvedPath &&
        !visited.has(resolvedLinkTarget) &&
        visited.size < MAX_SYMLINK_DEPTH
      ) {
        visited.add(resolvedPath);
        return resolveCanonicalPathWithAncestorSync(resolvedLinkTarget, visited);
      }
      const err = new Error(`ELOOP: too many levels of symbolic links, lstat '${resolvedPath}'`) as NodeJS.ErrnoException;
      err.code = 'ELOOP';
      throw err;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
      throw error;
    }
    // Not a symlink; proceed with nearest existing ancestor.
  }

  const trailingSegments: string[] = [];
  let cursor = resolvedPath;
  while (true) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return resolvedPath;
    }
    trailingSegments.push(path.basename(cursor));
    cursor = parent;
    try {
      const canonicalAncestor = realpathSync(cursor);
      return path.join(canonicalAncestor, ...trailingSegments.reverse());
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw error;
      }
    }
  }
}

async function assertPathWithinAllowedDirs(
  resolvedPath: string,
  allowedLocalDirs: readonly string[] | undefined,
  label: string,
): Promise<void> {
  if (!allowedLocalDirs || allowedLocalDirs.length === 0) {
    return;
  }

  const canonicalTarget = await resolveCanonicalPathWithAncestor(resolvedPath);
  const canonicalAllowedDirs: string[] = [];
  for (const dir of allowedLocalDirs) {
    const trimmed = dir.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const resolvedDir = normalizeLocalFilePath(trimmed, 'allowedLocalDirs', {
      allowUncForAllowlistEntry: true,
    });
    canonicalAllowedDirs.push(await resolveCanonicalPathWithAncestor(resolvedDir));
  }

  if (canonicalAllowedDirs.length === 0) {
    return;
  }

  const allowed = canonicalAllowedDirs.some((allowedDir) =>
    isPathInsideDir(canonicalTarget, allowedDir),
  );
  if (!allowed) {
    throw new ValidationError(
      `Invalid ${label}: path "${resolvedPath}" is outside the allowed local directories.`,
    );
  }
}

function assertPathWithinAllowedDirsSync(
  resolvedPath: string,
  allowedLocalDirs: readonly string[] | undefined,
  label: string,
): void {
  if (!allowedLocalDirs || allowedLocalDirs.length === 0) {
    return;
  }

  const canonicalTarget = resolveCanonicalPathWithAncestorSync(resolvedPath);
  const canonicalAllowedDirs: string[] = [];
  for (const dir of allowedLocalDirs) {
    const trimmed = dir.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const resolvedDir = normalizeLocalFilePath(trimmed, 'allowedLocalDirs', {
      allowUncForAllowlistEntry: true,
    });
    canonicalAllowedDirs.push(resolveCanonicalPathWithAncestorSync(resolvedDir));
  }

  if (canonicalAllowedDirs.length === 0) {
    return;
  }

  const allowed = canonicalAllowedDirs.some((allowedDir) =>
    isPathInsideDir(canonicalTarget, allowedDir),
  );
  if (!allowed) {
    throw new ValidationError(
      `Invalid ${label}: path "${resolvedPath}" is outside the allowed local directories.`,
    );
  }
}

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

/**
 * Validate standard Base64 input (rejecting data: URIs, URL-safe alphabet, and oversized
 * payloads) and return the whitespace-stripped Base64 string and expected decoded byte count
 * without decoding the full buffer.
 */
export function validateAndCleanBase64(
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

export interface LocalFileAccessOptions {
  allowedLocalDirs?: readonly string[];
  signal?: AbortSignal;
  validateSize?: (byteLength: number, readHeader: () => Promise<Uint8Array>) => Promise<void>;
}

async function openRegularFileReadOnly(
  resolvedPath: string,
  label: string,
): Promise<Awaited<ReturnType<typeof open>>> {
  try {
    return await open(resolvedPath, OPEN_READ_FLAGS);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new ValidationError(`Invalid ${label}: file not found at "${resolvedPath}".`);
    }
    if (code === 'ELOOP') {
      throw new ValidationError(`Invalid ${label}: "${resolvedPath}" must not be a symlink.`);
    }
    if (code === 'ENXIO' || code === 'EWOULDBLOCK' || code === 'EAGAIN') {
      throw new ValidationError(`Invalid ${label}: "${resolvedPath}" is not a regular file.`);
    }
    if (code === 'EISDIR' || (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES'))) {
      try {
        const s = await stat(resolvedPath);
        if (!s.isFile()) {
          throw new ValidationError(`Invalid ${label}: "${resolvedPath}" is not a regular file.`);
        }
      } catch (statError) {
        if (statError instanceof ValidationError) {
          throw statError;
        }
      }
    }
    throw new ValidationError(
      `Invalid ${label}: unable to access "${resolvedPath}": ${(error as Error).message}`,
    );
  }
}

async function statRegularFileWithLimit(
  filePath: string,
  maxBytes: number,
  label: string,
  options?: LocalFileAccessOptions,
): Promise<{ size: number; filename: string; resolvedPath: string }> {
  if (options?.signal?.aborted) {
    throw createLocalAbortError(label, options.signal);
  }

  const resolvedPath = normalizeLocalFilePath(filePath, label, {
    allowedLocalDirs: options?.allowedLocalDirs,
  });
  await assertPathWithinAllowedDirs(resolvedPath, options?.allowedLocalDirs, label);

  const handle = await openRegularFileReadOnly(resolvedPath, label);
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new ValidationError(`Invalid ${label}: "${resolvedPath}" is not a regular file.`);
    }
    if (stats.size === 0) {
      throw new ValidationError(`Invalid ${label}: file "${resolvedPath}" is empty (0 bytes).`);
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
  } finally {
    await handle.close();
  }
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
 * Read a local regular file using a single open file descriptor to prevent
 * stat-then-read TOCTOU races, enforcing non-empty contents, strict bounded reads
 * (maxBytes), optional allowedLocalDirs canonical containment, and file:// URIs.
 */
export async function readLocalFileWithLimit(
  filePath: string,
  maxBytes: number,
  label: string,
  options?: LocalFileAccessOptions,
): Promise<{ data: Buffer; filename: string; resolvedPath: string }> {
  if (options?.signal?.aborted) {
    throw createLocalAbortError(label, options.signal);
  }

  const resolvedPath = normalizeLocalFilePath(filePath, label, {
    allowedLocalDirs: options?.allowedLocalDirs,
  });
  await assertPathWithinAllowedDirs(resolvedPath, options?.allowedLocalDirs, label);

  const handle = await openRegularFileReadOnly(resolvedPath, label);

  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new ValidationError(`Invalid ${label}: "${resolvedPath}" is not a regular file.`);
    }
    if (stats.size === 0) {
      throw new ValidationError(`Invalid ${label}: file "${resolvedPath}" is empty (0 bytes).`);
    }
    if (stats.size > maxBytes) {
      throw new ValidationError(
        `Invalid ${label}: file size (${stats.size} bytes) exceeds maximum allowed (${maxBytes} bytes).`,
      );
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;

    if (options?.validateSize) {
      let cachedHeader: Uint8Array | undefined;
      const readHeader = async (): Promise<Uint8Array> => {
        if (cachedHeader) {
          return cachedHeader;
        }
        const headerCap = Math.min(IMAGE_MAGIC_HEADER_BYTES, stats.size);
        const headerBuf = Buffer.allocUnsafe(headerCap);
        const { bytesRead } = await handle.read(headerBuf, 0, headerCap, 0);
        const sliced = bytesRead === headerBuf.byteLength ? headerBuf : headerBuf.subarray(0, bytesRead);
        if (bytesRead > 0) {
          chunks.push(sliced);
          totalBytes = bytesRead;
        }
        cachedHeader = new Uint8Array(sliced.buffer, sliced.byteOffset, sliced.byteLength);
        return cachedHeader;
      };
      await options.validateSize(stats.size, readHeader);
    }

    const limitPlusOne = maxBytes + 1;

    while (totalBytes < limitPlusOne) {
      if (options?.signal?.aborted) {
        throw createLocalAbortError(label, options.signal);
      }
      const remaining = limitPlusOne - totalBytes;
      const desired = Math.max(1, stats.size - totalBytes + 1);
      const chunkSize = Math.min(65_536, remaining, desired);
      const buf = Buffer.allocUnsafe(chunkSize);
      const { bytesRead } = await handle.read(buf, 0, chunkSize, totalBytes);
      if (bytesRead === 0) {
        break;
      }
      totalBytes += bytesRead;
      if (totalBytes > maxBytes) {
        throw new ValidationError(
          `Invalid ${label}: file size exceeds maximum allowed (${maxBytes} bytes).`,
        );
      }
      chunks.push(bytesRead === buf.byteLength ? buf : buf.subarray(0, bytesRead));
    }

    if (totalBytes === 0) {
      throw new ValidationError(`Invalid ${label}: file "${resolvedPath}" is empty (0 bytes).`);
    }

    const data = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalBytes);
    return {
      data,
      filename: path.basename(resolvedPath),
      resolvedPath,
    };
  } finally {
    await handle.close();
  }
}

export interface BinaryInputOptions {
  filePath?: string;
  fileBase64?: string;
  fileUrl?: string;
  artifactId?: string;
  filename?: string;
  maxBytes: number;
  label: string;
  allowLocalFiles?: boolean;
  allowRemoteFileUrls?: boolean;
  allowedLocalDirs?: readonly string[];
  signal?: AbortSignal;
  remoteFileFetcher?: RemoteFileFetcher;
  remoteFetchTimeoutMs?: number;
  artifactStore?: ArtifactBackend;
  ownerKeyHash?: string;
  ownerKeyHashes?: readonly string[];
}

export interface BinaryBlobInputOptions extends BinaryInputOptions {
  /**
   * Optional format-aware size validator called before buffering/decoding the full payload.
   * readHeader lazily returns up to the first 12 bytes of the input.
   */
  validateSize?: (byteLength: number, readHeader: () => Promise<Uint8Array>) => Promise<void>;
}

export type ResolveBinaryInputOptions = BinaryInputOptions;
export type ResolveBinaryBlobInputOptions = BinaryBlobInputOptions;

export interface ResolveTtsOutputPathOptions {
  allowedLocalDirs?: readonly string[];
  signal?: AbortSignal;
}

async function resolveArtifactBuffer(
  options: BinaryInputOptions,
): Promise<{ data: Buffer; filename: string }> {
  if (!options.artifactStore) {
    throw new ValidationError(
      `artifact_id is not available for ${options.label} because HTTP artifact storage is disabled.`,
    );
  }
  const ownerHashes =
    options.ownerKeyHashes && options.ownerKeyHashes.length > 0
      ? options.ownerKeyHashes
      : options.ownerKeyHash
        ? [options.ownerKeyHash]
        : [];
  if (ownerHashes.length === 0) {
    throw new ValidationError(
      `artifact_id requires client API key authentication for ${options.label}.`,
    );
  }
  const entry = await options.artifactStore.get(options.artifactId!, ownerHashes);
  if (!entry) {
    throw new ValidationError(
      `Invalid artifact_id for ${options.label}: artifact not found, expired, or not owned by this API key.`,
    );
  }
  if (entry.data.byteLength > options.maxBytes) {
    throw new ValidationError(
      `Invalid ${options.label}: artifact size (${entry.data.byteLength} bytes) exceeds maximum allowed (${options.maxBytes} bytes).`,
    );
  }
  const finalName =
    options.filename !== undefined ? sanitizeFilename(options.filename) : entry.filename;
  return { data: entry.data, filename: finalName };
}

function describeAllowedSources(options: BinaryInputOptions): string {
  const sources: string[] = [];
  if (options.allowLocalFiles ?? true) {
    sources.push('file_path');
  }
  sources.push('file_base64');
  if (options.allowRemoteFileUrls ?? true) {
    sources.push('file_url');
  }
  if (options.artifactStore) {
    sources.push('artifact_id');
  }
  return sources.join(', ');
}

function validateExclusiveBinarySource(options: BinaryInputOptions): 'path' | 'base64' | 'url' | 'artifact' {
  const allowLocalFiles = options.allowLocalFiles ?? true;
  const allowRemoteFileUrls = options.allowRemoteFileUrls ?? true;

  if (!allowLocalFiles && options.filePath !== undefined) {
    throw new ValidationError(
      `file_path is disabled in remote HTTP mode for ${options.label}; provide one of ${describeAllowedSources(options)} instead.`,
    );
  }
  if (!allowRemoteFileUrls && options.fileUrl !== undefined) {
    throw new ValidationError(
      `file_url is disabled by server configuration for ${options.label}; provide one of ${describeAllowedSources(options)} instead.`,
    );
  }
  if (!options.artifactStore && options.artifactId !== undefined) {
    throw new ValidationError(
      `artifact_id is not available for ${options.label}; provide one of ${describeAllowedSources(options)} instead.`,
    );
  }

  const active: Array<'path' | 'base64' | 'url' | 'artifact'> = [];
  if (options.filePath !== undefined) active.push('path');
  if (options.fileBase64 !== undefined) active.push('base64');
  if (options.fileUrl !== undefined) active.push('url');
  if (options.artifactId !== undefined) active.push('artifact');

  if (active.length !== 1) {
    throw new ValidationError(
      `Provide exactly one of ${describeAllowedSources(options)} for ${options.label}.`,
    );
  }
  return active[0]!;
}

/**
 * Resolve a binary file input from a local path, pure Base64 data, remote HTTP/HTTPS URL,
 * or ephemeral in-memory artifact_id.
 */
export async function resolveBinaryInput(
  options: BinaryInputOptions,
): Promise<{ data: Buffer; filename: string }> {
  const source = validateExclusiveBinarySource(options);

  if (source === 'path') {
    const file = await readLocalFileWithLimit(options.filePath!, options.maxBytes, 'file_path', {
      allowedLocalDirs: options.allowedLocalDirs,
      signal: options.signal,
    });
    const finalName = options.filename !== undefined ? sanitizeFilename(options.filename) : file.filename;
    return { data: file.data, filename: finalName };
  }

  if (source === 'url') {
    const fetcher = options.remoteFileFetcher ?? fetchRemoteFile;
    const remote = await fetcher({
      url: options.fileUrl!,
      maxBytes: options.maxBytes,
      label: options.label,
      timeoutMs: options.remoteFetchTimeoutMs,
      filenameOverride: options.filename,
      signal: options.signal,
    });
    return { data: remote.data, filename: remote.filename };
  }

  if (source === 'artifact') {
    return await resolveArtifactBuffer(options);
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
 * and without an intermediate Uint8Array copy for Base64/URL/artifact inputs.
 */
export async function resolveBinaryBlobInput(
  options: BinaryBlobInputOptions,
): Promise<{ blob: Blob; filename: string }> {
  const source = validateExclusiveBinarySource(options);

  if (source === 'path') {
    if (options.allowedLocalDirs && options.allowedLocalDirs.length > 0) {
      // Read through a single O_NOFOLLOW | O_NONBLOCK file descriptor when allowedLocalDirs
      // is configured to eliminate the stat -> openAsBlob TOCTOU window.
      const file = await readLocalFileWithLimit(options.filePath!, options.maxBytes, 'file_path', {
        allowedLocalDirs: options.allowedLocalDirs,
        signal: options.signal,
        validateSize: options.validateSize,
      });
      const finalName = options.filename !== undefined ? sanitizeFilename(options.filename) : file.filename;
      const view = new Uint8Array(
        file.data.buffer as ArrayBuffer,
        file.data.byteOffset,
        file.data.byteLength,
      );
      return { blob: new Blob([view]), filename: finalName };
    }

    const info = await statRegularFileWithLimit(options.filePath!, options.maxBytes, 'file_path', {
      allowedLocalDirs: options.allowedLocalDirs,
      signal: options.signal,
    });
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

  if (source === 'url') {
    const fetcher = options.remoteFileFetcher ?? fetchRemoteFile;
    const remote = await fetcher({
      url: options.fileUrl!,
      maxBytes: options.maxBytes,
      label: options.label,
      timeoutMs: options.remoteFetchTimeoutMs,
      filenameOverride: options.filename,
      validateSize: options.validateSize,
      signal: options.signal,
    });
    const view = new Uint8Array(
      remote.data.buffer as ArrayBuffer,
      remote.data.byteOffset,
      remote.data.byteLength,
    );
    return { blob: new Blob([view]), filename: remote.filename };
  }

  if (source === 'artifact') {
    const entry = await resolveArtifactBuffer(options);
    if (options.validateSize) {
      await options.validateSize(entry.data.byteLength, async () =>
        new Uint8Array(
          entry.data.buffer as ArrayBuffer,
          entry.data.byteOffset,
          Math.min(entry.data.byteLength, IMAGE_MAGIC_HEADER_BYTES),
        ),
      );
    }
    const view = new Uint8Array(
      entry.data.buffer as ArrayBuffer,
      entry.data.byteOffset,
      entry.data.byteLength,
    );
    return { blob: new Blob([view]), filename: entry.filename };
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
 * Determine the target file path for synthesized TTS audio (supporting `file://` URIs
 * and optional `allowedLocalDirs` containment checks).
 */
export function resolveTtsOutputPath(
  outputPath: string | undefined,
  outputDir: string,
  format: TtsFormat,
  options?: ResolveTtsOutputPathOptions,
): string {
  if (options?.signal?.aborted) {
    throw createLocalAbortError('output_path', options.signal);
  }
  let target: string;
  if (outputPath !== undefined && outputPath.trim() !== '') {
    target = normalizeLocalFilePath(outputPath, 'output_path', {
      allowedLocalDirs: options?.allowedLocalDirs,
    });
  } else {
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const fileName = `tts-${timestamp}-${randomUUID().slice(0, 8)}.${format}`;
    target = path.resolve(outputDir, fileName);
  }

  if (options?.allowedLocalDirs && options.allowedLocalDirs.length > 0) {
    assertPathWithinAllowedDirsSync(target, options.allowedLocalDirs, 'output_path');
  }
  return target;
}

export interface ValidateTtsOutputPathOptions {
  allowOverwrite?: boolean;
  allowedLocalDirs?: readonly string[];
}

/**
 * Pre-flight validation for a local TTS output path before calling the billed DeepSeek TTS API:
 * - Rejects control characters on all OSes and invalid Windows filename chars / reserved device names on win32.
 * - Verifies canonical containment inside `allowedLocalDirs` (when provided) via nearest existing ancestor `realpath`.
 * - Rejects existing directories (or symlinks to directories), and rejects existing files when `allowOverwrite === false`.
 */
export async function validateTtsOutputPathPreFlight(
  targetPath: string,
  options?: ValidateTtsOutputPathOptions,
): Promise<void> {
  if (PATH_CONTROL_CHAR_REGEX.test(targetPath)) {
    throw new ValidationError('Invalid output_path: path must not contain ASCII control characters.');
  }

  const resolvedPath = normalizeLocalFilePath(targetPath, 'output_path', {
    allowedLocalDirs: options?.allowedLocalDirs,
  });
  if (PATH_CONTROL_CHAR_REGEX.test(resolvedPath)) {
    throw new ValidationError('Invalid output_path: path must not contain ASCII control characters.');
  }

  const baseName = path.basename(resolvedPath);
  if (!baseName || baseName === '.' || baseName === '..') {
    throw new ValidationError(`Invalid output_path: "${resolvedPath}" does not specify a valid filename.`);
  }

  if (process.platform === 'win32') {
    if (WINDOWS_INVALID_FILENAME_CHARS.test(baseName)) {
      throw new ValidationError(
        `Invalid output_path: filename "${baseName}" contains invalid Windows characters (<>:"|?*).`,
      );
    }
    if (/[ .]$/.test(baseName)) {
      throw new ValidationError(
        `Invalid output_path: filename "${baseName}" must not end with a space or dot on Windows.`,
      );
    }
    const normalizedWinName = baseName.trimEnd().replace(/\.+$/, '');
    if (WINDOWS_RESERVED_DEVICE_NAME.test(normalizedWinName)) {
      throw new ValidationError(
        `Invalid output_path: filename "${baseName}" is a reserved Windows device name.`,
      );
    }
  }

  await assertPathWithinAllowedDirs(resolvedPath, options?.allowedLocalDirs, 'output_path');

  let existingLstat;
  try {
    existingLstat = await lstat(resolvedPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return;
    }
    if (code === 'ENOTDIR') {
      throw new ValidationError(
        `Invalid output_path: a parent component of "${resolvedPath}" is not a directory.`,
      );
    }
    throw new ValidationError(
      `Invalid output_path: unable to inspect "${resolvedPath}": ${(error as Error).message}`,
    );
  }

  if (existingLstat.isDirectory()) {
    throw new ValidationError(`Invalid output_path: "${resolvedPath}" is a directory.`);
  }

  if (existingLstat.isSymbolicLink()) {
    try {
      const targetStat = await stat(resolvedPath);
      if (targetStat.isDirectory()) {
        throw new ValidationError(
          `Invalid output_path: "${resolvedPath}" is a symlink to a directory.`,
        );
      }
    } catch (error) {
      if (error instanceof ValidationError) {
        throw error;
      }
      // Dangling symlink still counts as an existing entry when overwrite is disallowed.
    }
  }

  if (options?.allowOverwrite === false) {
    throw new ValidationError(
      `Invalid output_path: file already exists at "${resolvedPath}" and overwrite is disabled.`,
    );
  }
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

export interface WriteStreamToFileAtomicOptions {
  maxBytes?: number;
  signal?: AbortSignal;
  dirMode?: number;
  fileMode?: number;
  allowOverwrite?: boolean;
  allowedLocalDirs?: readonly string[];
}

async function verifyParentDirSafeInTmp(parentDir: string): Promise<void> {
  const tmpRaw = path.resolve(os.tmpdir());
  let tmpCanonical: string;
  try {
    tmpCanonical = await realpath(tmpRaw);
  } catch {
    tmpCanonical = tmpRaw;
  }

  const resolvedParent = path.resolve(parentDir);

  let matchedTmpRoot: string | undefined;
  for (const candidateRoot of tmpRaw === tmpCanonical ? [tmpCanonical] : [tmpRaw, tmpCanonical]) {
    const rel = path.relative(
      process.platform === 'win32' ? candidateRoot.toLowerCase() : candidateRoot,
      process.platform === 'win32' ? resolvedParent.toLowerCase() : resolvedParent,
    );
    if (rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
      matchedTmpRoot = candidateRoot;
      break;
    }
  }

  if (!matchedTmpRoot) {
    return;
  }

  const relPath = path.relative(matchedTmpRoot, resolvedParent);
  const segments = relPath.split(path.sep).filter((seg) => seg.length > 0 && seg !== '.');

  let current = matchedTmpRoot;
  for (const segment of segments) {
    current = path.join(current, segment);
    let stats;
    try {
      stats = await lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        break;
      }
      throw error;
    }

    if (stats.isSymbolicLink()) {
      throw new ValidationError(
        `Invalid output_path: output directory "${current}" inside temp directory must not be a symlink.`,
      );
    }
    if (!stats.isDirectory()) {
      throw new ValidationError(
        `Invalid output_path: path component "${current}" inside temp directory is not a directory.`,
      );
    }
    if (process.platform !== 'win32') {
      if (typeof process.getuid === 'function' && stats.uid !== process.getuid()) {
        throw new ValidationError(
          `Invalid output_path: output directory "${current}" is owned by another user.`,
        );
      }
      if ((stats.mode & 0o022) !== 0) {
        throw new ValidationError(
          `Invalid output_path: output directory "${current}" inside temp directory must not be group- or world-writable.`,
        );
      }
    }
  }
}

async function rmBestEffortWithWindowsRetry(tempPath: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rm(tempPath, { force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const delayMs = WIN32_RENAME_RETRY_DELAYS_MS[attempt];
      if (
        process.platform === 'win32' &&
        code !== undefined &&
        WIN32_RETRYABLE_RENAME_CODES.has(code) &&
        delayMs !== undefined
      ) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
      // Best-effort cleanup: target is already durably in place.
      return;
    }
  }
}

async function moveFileWithoutOverwrite(tempPath: string, resolvedTargetPath: string): Promise<void> {
  const alreadyExistsError = () =>
    new ValidationError(
      `Invalid output_path: file already exists at "${resolvedTargetPath}" and overwrite is disabled.`,
    );

  for (let attempt = 0; ; attempt += 1) {
    try {
      await link(tempPath, resolvedTargetPath);
      await rmBestEffortWithWindowsRetry(tempPath);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') {
        throw alreadyExistsError();
      }
      const delayMs = WIN32_RENAME_RETRY_DELAYS_MS[attempt];
      if (
        process.platform === 'win32' &&
        code !== undefined &&
        WIN32_RETRYABLE_LINK_CODES.has(code) &&
        delayMs !== undefined
      ) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
      if (code !== undefined && LINK_FALLBACK_COPY_CODES.has(code)) {
        break;
      }
      throw error;
    }
  }

  try {
    await copyFile(tempPath, resolvedTargetPath, fsConstants.COPYFILE_EXCL);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw alreadyExistsError();
    }
    throw error;
  }
  await rmBestEffortWithWindowsRetry(tempPath);
}

async function renameWithWindowsRetry(src: string, dest: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(src, dest);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const delayMs = WIN32_RENAME_RETRY_DELAYS_MS[attempt];
      if (
        process.platform === 'win32' &&
        code !== undefined &&
        WIN32_RETRYABLE_RENAME_CODES.has(code) &&
        delayMs !== undefined
      ) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
      throw error;
    }
  }
}

/**
 * Stream an HTTP response body to a temporary sibling file and atomically rename
 * it into place once completed. Removes the temporary file if the stream fails,
 * exceeds maxBytes, is aborted, or yields zero bytes.
 */
export async function writeStreamToFileAtomic(
  body: ReadableStream<Uint8Array> | null,
  targetPath: string,
  options?: WriteStreamToFileAtomicOptions,
): Promise<number> {
  if (!body) {
    throw new Error('DeepSeek TTS returned an empty response body.');
  }
  if (options?.signal?.aborted) {
    await body.cancel().catch(() => {});
    throw createLocalAbortError('output_path', options.signal);
  }

  const resolvedTargetPath = normalizeLocalFilePath(targetPath, 'output_path', {
    allowedLocalDirs: options?.allowedLocalDirs,
  });
  await validateTtsOutputPathPreFlight(resolvedTargetPath, {
    allowOverwrite: options?.allowOverwrite,
    allowedLocalDirs: options?.allowedLocalDirs,
  });

  const parentDir = path.dirname(resolvedTargetPath);
  const dirMode = options?.dirMode ?? 0o700;
  const fileMode = options?.fileMode ?? 0o600;

  await verifyParentDirSafeInTmp(parentDir);
  await mkdir(parentDir, { recursive: true, mode: dirMode });
  await verifyParentDirSafeInTmp(parentDir);

  const tempPath = path.join(
    parentDir,
    `.${path.basename(resolvedTargetPath)}.${randomBytes(8).toString('hex')}.tmp`,
  );
  let totalBytes = 0;

  try {
    const nodeStream = Readable.fromWeb(body as import('node:stream/web').ReadableStream<Uint8Array>);
    const limiter = new Transform({
      transform(chunk: Buffer | Uint8Array, _encoding, callback) {
        totalBytes += chunk.byteLength;
        if (options?.maxBytes !== undefined && totalBytes > options.maxBytes) {
          callback(
            new ValidationError(
              `DeepSeek TTS audio response size exceeds maximum allowed (${options.maxBytes} bytes).`,
            ),
          );
          return;
        }
        callback(null, chunk);
      },
    });

    const writeStream = createWriteStream(tempPath, { flags: 'wx', mode: fileMode });
    if (options?.signal) {
      await pipeline(nodeStream, limiter, writeStream, { signal: options.signal });
    } else {
      await pipeline(nodeStream, limiter, writeStream);
    }

    if (totalBytes === 0) {
      throw new Error('DeepSeek TTS stream ended with 0 bytes.');
    }

    if (options?.allowOverwrite === false) {
      await moveFileWithoutOverwrite(tempPath, resolvedTargetPath);
      return totalBytes;
    }

    await renameWithWindowsRetry(tempPath, resolvedTargetPath);
    return totalBytes;
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {
      // Best-effort cleanup of incomplete temp file.
    });
    throw error;
  }
}
