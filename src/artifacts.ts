// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import crypto from 'node:crypto';
import { ValidationError, sanitizeFilename } from './utils/validation.js';

export const ARTIFACT_ID_PREFIX = 'art_';
const ARTIFACT_ID_PATTERN = /^art_[A-Za-z0-9_-]{16,128}$/;
const MIME_ESSENCE_REGEX = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;
const MAX_MIME_LENGTH = 128;

// Per-process random 32-byte key for keyed HMAC-SHA256 owner hashing.
const PROCESS_OWNER_HMAC_KEY = crypto.randomBytes(32);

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

export interface ArtifactStoreOptions {
  maxTotalBytes: number;
  maxItemBytes: number;
  maxOwnerBytes?: number;
  ttlMs: number;
  sweepIntervalMs?: number;
  now?: () => number;
}

export interface PutArtifactInput {
  data: Buffer;
  filename: string;
  mimeType: string;
  ownerKeyHash: string;
}

/**
 * Compute a keyed HMAC-SHA256 digest of a client API key using a per-process
 * random 32-byte secret so in-memory artifacts are isolated per caller without
 * retaining raw credentials or exposing unsalted hashes.
 */
export function hashOwnerApiKey(apiKey: string): string {
  return crypto.createHmac('sha256', PROCESS_OWNER_HMAC_KEY).update(apiKey, 'utf8').digest('hex');
}

export function isValidArtifactId(id: string): boolean {
  return ARTIFACT_ID_PATTERN.test(id);
}

function constantTimeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function normalizeArtifactMimeType(rawMimeType: string): string {
  const essence = rawMimeType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (essence.length > 0 && essence.length <= MAX_MIME_LENGTH && MIME_ESSENCE_REGEX.test(essence)) {
    return essence;
  }
  return 'application/octet-stream';
}

/**
 * Bounded, zero-disk in-memory store for short-lived binary artifacts in
 * Streamable HTTP mode (TTS downloads, TTS -> ASR pipelines, and large binary
 * uploads staged via POST <mcp-path>/artifacts).
 */
export class ArtifactStore {
  private readonly entries = new Map<string, ArtifactEntry>();
  private readonly ownerBytes = new Map<string, number>();
  private readonly maxTotalBytes: number;
  private readonly maxItemBytes: number;
  private readonly maxOwnerBytes: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private totalBytes = 0;
  private sweepTimer?: ReturnType<typeof setInterval>;
  private closed = false;

  constructor(options: ArtifactStoreOptions) {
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

    this.maxTotalBytes = options.maxTotalBytes;
    this.maxItemBytes = options.maxItemBytes;
    this.maxOwnerBytes =
      options.maxOwnerBytes !== undefined
        ? Math.min(options.maxOwnerBytes, options.maxTotalBytes)
        : Math.min(
            this.maxTotalBytes,
            Math.max(this.maxItemBytes, Math.floor(this.maxTotalBytes / 2)),
          );
    this.ttlMs = options.ttlMs;
    this.now = options.now ?? (() => Date.now());

    const sweepIntervalMs =
      options.sweepIntervalMs ?? Math.min(60_000, Math.max(1_000, Math.floor(options.ttlMs / 2)));
    if (sweepIntervalMs > 0) {
      this.sweepTimer = setInterval(() => {
        this.purgeExpired();
      }, sweepIntervalMs);
      this.sweepTimer.unref?.();
    }
  }

  getMaxItemBytes(): number {
    return Math.min(this.maxItemBytes, this.maxTotalBytes, this.maxOwnerBytes);
  }

  getMaxTotalBytes(): number {
    return this.maxTotalBytes;
  }

  getMaxOwnerBytes(): number {
    return this.maxOwnerBytes;
  }

  getTtlMs(): number {
    return this.ttlMs;
  }

  private removeEntry(id: string, entry: ArtifactEntry): void {
    this.entries.delete(id);
    this.totalBytes = Math.max(0, this.totalBytes - entry.data.byteLength);
    const prevOwnerBytes = this.ownerBytes.get(entry.ownerKeyHash) ?? 0;
    const nextOwnerBytes = prevOwnerBytes - entry.data.byteLength;
    if (nextOwnerBytes <= 0) {
      this.ownerBytes.delete(entry.ownerKeyHash);
    } else {
      this.ownerBytes.set(entry.ownerKeyHash, nextOwnerBytes);
    }
  }

  private evictOldestForOwner(ownerKeyHash: string): boolean {
    for (const [id, entry] of this.entries) {
      if (constantTimeHexEqual(entry.ownerKeyHash, ownerKeyHash)) {
        this.removeEntry(id, entry);
        return true;
      }
    }
    return false;
  }

  private evictOldestGlobal(): boolean {
    const oldestKey = this.entries.keys().next().value;
    if (oldestKey === undefined) {
      return false;
    }
    const oldest = this.entries.get(oldestKey);
    if (oldest) {
      this.removeEntry(oldestKey, oldest);
    } else {
      this.entries.delete(oldestKey);
    }
    return true;
  }

  purgeExpired(): number {
    const current = this.now();
    let removed = 0;
    for (const [id, entry] of this.entries) {
      if (entry.expiresAt <= current) {
        this.removeEntry(id, entry);
        removed += 1;
      }
    }
    return removed;
  }

  put(input: PutArtifactInput): ArtifactMetadata {
    if (this.closed) {
      throw new Error('ArtifactStore is closed.');
    }
    if (input.data.byteLength === 0) {
      throw new ValidationError('Invalid artifact: payload must not be empty.');
    }
    const effectiveLimit = this.getMaxItemBytes();
    if (input.data.byteLength > effectiveLimit) {
      throw new ValidationError(
        `Invalid artifact: size (${input.data.byteLength} bytes) exceeds maximum allowed (${effectiveLimit} bytes).`,
      );
    }

    const safeFilename = sanitizeFilename(input.filename, 'filename');
    const mimeType = normalizeArtifactMimeType(input.mimeType);

    this.purgeExpired();

    // 1. Enforce per-owner byte cap by evicting the requesting owner's oldest entries first.
    while (
      (this.ownerBytes.get(input.ownerKeyHash) ?? 0) + input.data.byteLength > this.maxOwnerBytes
    ) {
      if (!this.evictOldestForOwner(input.ownerKeyHash)) {
        break;
      }
    }

    // 2. Enforce global byte cap: prefer evicting the requesting owner's own oldest entries
    // before falling back to globally oldest entries from other owners.
    while (this.totalBytes + input.data.byteLength > this.maxTotalBytes && this.entries.size > 0) {
      if (this.evictOldestForOwner(input.ownerKeyHash)) {
        continue;
      }
      if (!this.evictOldestGlobal()) {
        break;
      }
    }

    const createdAtMs = this.now();
    const expiresAtMs = createdAtMs + this.ttlMs;
    const id = `${ARTIFACT_ID_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;

    const entry: ArtifactEntry = {
      id,
      data: input.data,
      filename: safeFilename,
      mimeType,
      ownerKeyHash: input.ownerKeyHash,
      createdAt: createdAtMs,
      expiresAt: expiresAtMs,
    };

    this.entries.set(id, entry);
    this.totalBytes += input.data.byteLength;
    this.ownerBytes.set(
      input.ownerKeyHash,
      (this.ownerBytes.get(input.ownerKeyHash) ?? 0) + input.data.byteLength,
    );

    return {
      artifact_id: id,
      filename: safeFilename,
      mime_type: mimeType,
      byte_length: input.data.byteLength,
      created_at: Math.floor(createdAtMs / 1000),
      expires_at: Math.floor(expiresAtMs / 1000),
    };
  }

  get(id: string, ownerKeyHash: string): ArtifactEntry | undefined {
    const trimmed = id.trim();
    if (!isValidArtifactId(trimmed)) {
      return undefined;
    }
    const entry = this.entries.get(trimmed);
    if (!entry) {
      return undefined;
    }
    if (entry.expiresAt <= this.now()) {
      this.removeEntry(trimmed, entry);
      return undefined;
    }
    if (!constantTimeHexEqual(entry.ownerKeyHash, ownerKeyHash)) {
      return undefined;
    }
    return entry;
  }

  delete(id: string, ownerKeyHash: string): boolean {
    const entry = this.get(id, ownerKeyHash);
    if (!entry) {
      return false;
    }
    this.removeEntry(entry.id, entry);
    return true;
  }

  stats(): { count: number; totalBytes: number; maxTotalBytes: number } {
    this.purgeExpired();
    return {
      count: this.entries.size,
      totalBytes: this.totalBytes,
      maxTotalBytes: this.maxTotalBytes,
    };
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    this.entries.clear();
    this.ownerBytes.clear();
    this.totalBytes = 0;
  }
}
