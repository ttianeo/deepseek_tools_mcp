// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import crypto from 'node:crypto';
import type { ArtifactStoreMode } from '../config.js';
import { ValidationError } from '../utils/validation.js';

export const ARTIFACT_ID_PREFIX = 'art_';
const ARTIFACT_ID_PATTERN = /^art_[A-Za-z0-9_-]{16,128}$/;
const MIME_ESSENCE_REGEX = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;
const MAX_MIME_LENGTH = 128;

export interface ArtifactEntry {
  readonly id: string;
  readonly data: Buffer;
  readonly filename: string;
  readonly mimeType: string;
  readonly ownerKeyHash: string;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface ArtifactMetadata {
  artifact_id: string;
  filename: string;
  mime_type: string;
  byte_length: number;
  created_at: number;
  expires_at: number;
}

export interface ArtifactStats {
  count: number;
  totalBytes: number;
  maxTotalBytes: number;
}

export interface PutArtifactInput {
  data: Buffer;
  filename: string;
  mimeType: string;
  ownerKeyHash: string;
  /** Optional pre-assigned artifact ID (used internally by hybrid cache replication). */
  id?: string;
  /** Optional creation timestamp in ms (used internally by hybrid cache replication). */
  createdAtMs?: number;
  /** Optional expiration timestamp in ms (used internally by hybrid cache replication). */
  expiresAtMs?: number;
}

export interface ArtifactOwnerHasher {
  hashPrimary(apiKey: string): string;
  hashCandidates(apiKey: string): string[];
}

export interface ArtifactBackend {
  readonly kind: ArtifactStoreMode;
  getMaxItemBytes(): number;
  getMaxTotalBytes(): number;
  getMaxOwnerBytes(): number;
  getTtlMs(): number;
  put(input: PutArtifactInput): Promise<ArtifactMetadata>;
  get(id: string, ownerKeyHashes: string | readonly string[]): Promise<ArtifactEntry | undefined>;
  delete(id: string, ownerKeyHashes: string | readonly string[]): Promise<boolean>;
  stats(): Promise<ArtifactStats>;
  ping(): Promise<void>;
  init?(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Error thrown when an external artifact store backend (Redis / PostgreSQL)
 * is unreachable, times out, or fails unexpectedly. Mapped to HTTP 503 so
 * backend outages are never disguised as HTTP 404 "not found".
 */
export class ArtifactBackendError extends Error {
  readonly backend: ArtifactStoreMode;
  readonly operation: string;

  constructor(backend: ArtifactStoreMode, operation: string, message: string, cause?: unknown) {
    super(`Artifact backend "${backend}" failed during ${operation}: ${message}`, {
      ...(cause !== undefined ? { cause } : {}),
    });
    this.name = 'ArtifactBackendError';
    this.backend = backend;
    this.operation = operation;
  }
}

export function isArtifactBackendError(error: unknown): error is ArtifactBackendError {
  return error instanceof ArtifactBackendError;
}

export function isValidArtifactId(id: string): boolean {
  return ARTIFACT_ID_PATTERN.test(id);
}

export function generateArtifactId(): string {
  return `${ARTIFACT_ID_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
}

export function normalizeArtifactMimeType(rawMimeType: string): string {
  const essence = rawMimeType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (essence.length > 0 && essence.length <= MAX_MIME_LENGTH && MIME_ESSENCE_REGEX.test(essence)) {
    return essence;
  }
  return 'application/octet-stream';
}

export function constantTimeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

export function normalizeOwnerHashCandidates(ownerKeyHashes: string | readonly string[]): string[] {
  if (typeof ownerKeyHashes === 'string') {
    return ownerKeyHashes.length > 0 ? [ownerKeyHashes] : [];
  }
  return ownerKeyHashes.filter((h) => h.length > 0);
}

export function matchesAnyOwnerHash(
  storedHash: string,
  candidates: string | readonly string[],
): boolean {
  const list = normalizeOwnerHashCandidates(candidates);
  let matched = false;
  for (const candidate of list) {
    if (constantTimeHexEqual(storedHash, candidate)) {
      matched = true;
    }
  }
  return matched;
}

export function computeMaxOwnerBytes(
  maxTotalBytes: number,
  maxItemBytes: number,
  maxOwnerBytes?: number,
): number {
  if (maxOwnerBytes !== undefined) {
    return Math.min(maxOwnerBytes, maxTotalBytes);
  }
  return Math.min(maxTotalBytes, Math.max(maxItemBytes, Math.floor(maxTotalBytes / 2)));
}

export function validateCommonBackendOptions(options: {
  maxTotalBytes: number;
  maxItemBytes: number;
  maxOwnerBytes?: number;
  ttlMs: number;
  chunkBytes?: number;
}): void {
  if (!Number.isSafeInteger(options.maxTotalBytes) || options.maxTotalBytes < 1) {
    throw new Error('ArtifactStore maxTotalBytes must be a positive integer.');
  }
  if (!Number.isSafeInteger(options.maxItemBytes) || options.maxItemBytes < 1) {
    throw new Error('ArtifactStore maxItemBytes must be a positive integer.');
  }
  if (
    options.maxOwnerBytes !== undefined &&
    (!Number.isSafeInteger(options.maxOwnerBytes) || options.maxOwnerBytes < 1)
  ) {
    throw new Error('ArtifactStore maxOwnerBytes must be a positive integer.');
  }
  if (!Number.isSafeInteger(options.ttlMs) || options.ttlMs < 1) {
    throw new Error('ArtifactStore ttlMs must be a positive integer.');
  }
  if (
    options.chunkBytes !== undefined &&
    (!Number.isSafeInteger(options.chunkBytes) || options.chunkBytes < 1)
  ) {
    throw new Error('ArtifactStore chunkBytes must be a positive integer.');
  }
}

export function splitBufferIntoChunks(data: Buffer, chunkBytes: number): Buffer[] {
  if (data.byteLength <= chunkBytes) {
    return [data];
  }
  const chunks: Buffer[] = [];
  for (let offset = 0; offset < data.byteLength; offset += chunkBytes) {
    const end = Math.min(offset + chunkBytes, data.byteLength);
    chunks.push(data.subarray(offset, end));
  }
  return chunks;
}

export function validatePutPayload(input: PutArtifactInput, maxItemBytes: number): void {
  if (input.data.byteLength === 0) {
    throw new ValidationError('Invalid artifact: payload must not be empty.');
  }
  if (input.data.byteLength > maxItemBytes) {
    throw new ValidationError(
      `Invalid artifact: size (${input.data.byteLength} bytes) exceeds maximum allowed (${maxItemBytes} bytes).`,
    );
  }
  if (input.id !== undefined && !isValidArtifactId(input.id)) {
    throw new ValidationError('Invalid artifact: malformed artifact_id.');
  }
}

export function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms.`));
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}
