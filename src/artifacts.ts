// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import crypto from 'node:crypto';
import { ValidationError, sanitizeFilename } from './utils/validation.js';

export const ARTIFACT_ID_PREFIX = 'art_';
const ARTIFACT_ID_PATTERN = /^art_[A-Za-z0-9_-]{16,128}$/;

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
 * Compute a one-way SHA-256 digest of a client API key so in-memory artifacts
 * are isolated per caller without ever retaining the raw secret in memory.
 */
export function hashOwnerApiKey(apiKey: string): string {
  return crypto.createHash('sha256').update(apiKey, 'utf8').digest('hex');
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

/**
 * Bounded, zero-disk in-memory store for short-lived binary artifacts in
 * Streamable HTTP mode (TTS downloads, TTS -> ASR pipelines, and large binary
 * uploads staged via POST <mcp-path>/artifacts).
 */
export class ArtifactStore {
  private readonly entries = new Map<string, ArtifactEntry>();
  private readonly maxTotalBytes: number;
  private readonly maxItemBytes: number;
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
    if (!Number.isSafeInteger(options.ttlMs) || options.ttlMs < 1) {
      throw new Error('ArtifactStore ttlMs must be a positive integer.');
    }

    this.maxTotalBytes = options.maxTotalBytes;
    this.maxItemBytes = options.maxItemBytes;
    this.ttlMs = options.ttlMs;
    this.now = options.now ?? (() => Date.now());

    const sweepIntervalMs = options.sweepIntervalMs ?? Math.min(60_000, Math.max(1_000, Math.floor(options.ttlMs / 2)));
    if (sweepIntervalMs > 0) {
      this.sweepTimer = setInterval(() => {
        this.purgeExpired();
      }, sweepIntervalMs);
      this.sweepTimer.unref?.();
    }
  }

  getMaxItemBytes(): number {
    return Math.min(this.maxItemBytes, this.maxTotalBytes);
  }

  getMaxTotalBytes(): number {
    return this.maxTotalBytes;
  }

  getTtlMs(): number {
    return this.ttlMs;
  }

  purgeExpired(): number {
    const current = this.now();
    let removed = 0;
    for (const [id, entry] of this.entries) {
      if (entry.expiresAt <= current) {
        this.entries.delete(id);
        this.totalBytes -= entry.data.byteLength;
        removed += 1;
      }
    }
    if (this.totalBytes < 0) {
      this.totalBytes = 0;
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
    const mimeType = input.mimeType.trim() || 'application/octet-stream';

    this.purgeExpired();

    // Evict oldest entries (Map insertion order) until the new item fits.
    while (this.totalBytes + input.data.byteLength > this.maxTotalBytes && this.entries.size > 0) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) {
        this.totalBytes -= oldest.data.byteLength;
      }
    }
    if (this.totalBytes < 0) {
      this.totalBytes = 0;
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
      this.entries.delete(trimmed);
      this.totalBytes = Math.max(0, this.totalBytes - entry.data.byteLength);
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
    this.entries.delete(entry.id);
    this.totalBytes = Math.max(0, this.totalBytes - entry.data.byteLength);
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
    this.totalBytes = 0;
  }
}
