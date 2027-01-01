// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import crypto from 'node:crypto';
import {
  ARTIFACT_ID_PREFIX,
  ArtifactBackendError,
  computeMaxOwnerBytes,
  generateArtifactId,
  isArtifactBackendError,
  isValidArtifactId,
  matchesAnyOwnerHash,
  normalizeArtifactMimeType,
  validateCommonBackendOptions,
  validatePutPayload,
  type ArtifactBackend,
  type ArtifactEntry,
  type ArtifactMetadata,
  type ArtifactOwnerHasher,
  type ArtifactStats,
  type PutArtifactInput,
} from './artifact-backends/types.js';
import { sanitizeFilename } from './utils/validation.js';

export {
  ARTIFACT_ID_PREFIX,
  ArtifactBackendError,
  isArtifactBackendError,
  isValidArtifactId,
  type ArtifactBackend,
  type ArtifactEntry,
  type ArtifactMetadata,
  type ArtifactOwnerHasher,
  type ArtifactStats,
  type PutArtifactInput,
};

// Per-process random 32-byte fallback key used ONLY in single-process memory mode
// when no shared MCP_HTTP_ARTIFACT_HMAC_SECRET is configured.
const PROCESS_OWNER_HMAC_KEY = crypto.randomBytes(32);

/**
 * Compute a keyed HMAC-SHA256 digest of a client API key using either an
 * explicit shared secret or the per-process fallback key.
 */
export function hashOwnerApiKey(apiKey: string, secret?: string | Buffer): string {
  const key = secret ?? PROCESS_OWNER_HMAC_KEY;
  return crypto.createHmac('sha256', key).update(apiKey, 'utf8').digest('hex');
}

export interface CreateOwnerHasherOptions {
  secret?: string;
  previousSecret?: string;
}

/**
 * Build an owner API key hasher supporting shared secrets across replicas
 * and zero-downtime key rotation via an optional previous secret.
 */
export function createOwnerHasher(options: CreateOwnerHasherOptions = {}): ArtifactOwnerHasher {
  const primaryKey =
    options.secret && options.secret.length > 0
      ? Buffer.from(options.secret, 'utf8')
      : PROCESS_OWNER_HMAC_KEY;
  const previousKey =
    options.previousSecret && options.previousSecret.length > 0
      ? Buffer.from(options.previousSecret, 'utf8')
      : undefined;

  return {
    hashPrimary(apiKey: string): string {
      return crypto.createHmac('sha256', primaryKey).update(apiKey, 'utf8').digest('hex');
    },
    hashCandidates(apiKey: string): string[] {
      const primary = crypto.createHmac('sha256', primaryKey).update(apiKey, 'utf8').digest('hex');
      if (!previousKey) {
        return [primary];
      }
      const prev = crypto.createHmac('sha256', previousKey).update(apiKey, 'utf8').digest('hex');
      return prev === primary ? [primary] : [primary, prev];
    },
  };
}

export interface ArtifactStoreOptions {
  maxTotalBytes: number;
  maxItemBytes: number;
  maxOwnerBytes?: number;
  ttlMs: number;
  sweepIntervalMs?: number;
  now?: () => number;
}

/**
 * Bounded, zero-disk in-memory store for short-lived binary artifacts in
 * single-instance Streamable HTTP mode.
 */
export class ArtifactStore implements ArtifactBackend {
  readonly kind = 'memory' as const;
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
    validateCommonBackendOptions(options);

    this.maxTotalBytes = options.maxTotalBytes;
    this.maxItemBytes = options.maxItemBytes;
    this.maxOwnerBytes = computeMaxOwnerBytes(
      options.maxTotalBytes,
      options.maxItemBytes,
      options.maxOwnerBytes,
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
      if (matchesAnyOwnerHash(entry.ownerKeyHash, ownerKeyHash)) {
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

  async put(input: PutArtifactInput): Promise<ArtifactMetadata> {
    if (this.closed) {
      throw new Error('ArtifactStore is closed.');
    }
    validatePutPayload(input, this.getMaxItemBytes());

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

    const createdAtMs = input.createdAtMs ?? this.now();
    const expiresAtMs = input.expiresAtMs ?? createdAtMs + this.ttlMs;
    const id = input.id ?? generateArtifactId();

    const existing = this.entries.get(id);
    if (existing) {
      this.removeEntry(id, existing);
    }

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

  async get(
    id: string,
    ownerKeyHashes: string | readonly string[],
  ): Promise<ArtifactEntry | undefined> {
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
    if (!matchesAnyOwnerHash(entry.ownerKeyHash, ownerKeyHashes)) {
      return undefined;
    }
    return entry;
  }

  async delete(id: string, ownerKeyHashes: string | readonly string[]): Promise<boolean> {
    const entry = await this.get(id, ownerKeyHashes);
    if (!entry) {
      return false;
    }
    this.removeEntry(entry.id, entry);
    return true;
  }

  async stats(): Promise<ArtifactStats> {
    this.purgeExpired();
    return {
      count: this.entries.size,
      totalBytes: this.totalBytes,
      maxTotalBytes: this.maxTotalBytes,
    };
  }

  async ping(): Promise<void> {
    if (this.closed) {
      throw new ArtifactBackendError('memory', 'ping', 'ArtifactStore is closed.');
    }
  }

  async close(): Promise<void> {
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
