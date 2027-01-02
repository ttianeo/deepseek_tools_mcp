// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import { DEFAULT_HTTP_ARTIFACT_CACHE_MAX_ITEM_BYTES } from '../config.js';
import type {
  ArtifactBackend,
  ArtifactEntry,
  ArtifactMetadata,
  ArtifactStats,
  PutArtifactInput,
} from './types.js';

export interface HybridArtifactBackendOptions {
  primary: ArtifactBackend;
  cache: ArtifactBackend;
  cacheMaxItemBytes?: number;
  now?: () => number;
  onCacheWarning?: (operation: string, error: Error) => void;
}

const MIN_CACHE_REMAINING_TTL_MS = 1_000;

/**
 * Hybrid artifact backend: PostgreSQL (primary) owns persistence, quota
 * accounting, and authoritative deletes; Redis (cache) accelerates hot reads
 * for artifacts up to cacheMaxItemBytes. Cache failures degrade gracefully
 * without failing the primary path.
 */
export class HybridArtifactBackend implements ArtifactBackend {
  readonly kind = 'hybrid' as const;
  private readonly primary: ArtifactBackend;
  private readonly cache: ArtifactBackend;
  private readonly cacheMaxItemBytes: number;
  private readonly now: () => number;
  private readonly onCacheWarning?: (operation: string, error: Error) => void;

  constructor(options: HybridArtifactBackendOptions) {
    this.primary = options.primary;
    this.cache = options.cache;
    this.cacheMaxItemBytes =
      options.cacheMaxItemBytes ?? DEFAULT_HTTP_ARTIFACT_CACHE_MAX_ITEM_BYTES;
    this.now = options.now ?? (() => Date.now());
    this.onCacheWarning = options.onCacheWarning;
  }

  getMaxItemBytes(): number {
    return this.primary.getMaxItemBytes();
  }

  getMaxTotalBytes(): number {
    return this.primary.getMaxTotalBytes();
  }

  getMaxOwnerBytes(): number {
    return this.primary.getMaxOwnerBytes();
  }

  getTtlMs(): number {
    return this.primary.getTtlMs();
  }

  private warnCache(operation: string, error: unknown): void {
    const err = error instanceof Error ? error : new Error(String(error));
    this.onCacheWarning?.(operation, err);
  }

  async init(): Promise<void> {
    await this.primary.init?.();
    if (this.cache.init) {
      try {
        await this.cache.init();
      } catch (error) {
        this.warnCache('init', error);
      }
    }
  }

  async put(input: PutArtifactInput): Promise<ArtifactMetadata> {
    const meta = await this.primary.put(input);
    const effectiveCacheLimit = Math.min(this.cacheMaxItemBytes, this.cache.getMaxItemBytes());
    if (effectiveCacheLimit > 0 && input.data.byteLength <= effectiveCacheLimit) {
      try {
        await this.cache.put({
          ...input,
          id: meta.artifact_id,
          createdAtMs: input.createdAtMs ?? meta.created_at * 1000,
          expiresAtMs: input.expiresAtMs ?? meta.expires_at * 1000,
        });
      } catch (error) {
        this.warnCache('put', error);
      }
    }
    return meta;
  }

  async get(
    id: string,
    ownerKeyHashes: string | readonly string[],
  ): Promise<ArtifactEntry | undefined> {
    try {
      const cached = await this.cache.get(id, ownerKeyHashes);
      if (cached) {
        return cached;
      }
    } catch (error) {
      this.warnCache('get', error);
    }

    const entry = await this.primary.get(id, ownerKeyHashes);
    if (!entry) {
      return undefined;
    }

    const effectiveCacheLimit = Math.min(this.cacheMaxItemBytes, this.cache.getMaxItemBytes());
    if (
      effectiveCacheLimit > 0 &&
      entry.data.byteLength <= effectiveCacheLimit &&
      entry.expiresAt - this.now() >= MIN_CACHE_REMAINING_TTL_MS
    ) {
      try {
        await this.cache.put({
          data: entry.data,
          filename: entry.filename,
          mimeType: entry.mimeType,
          ownerKeyHash: entry.ownerKeyHash,
          id: entry.id,
          createdAtMs: entry.createdAt,
          expiresAtMs: entry.expiresAt,
        });
      } catch (error) {
        this.warnCache('backfill', error);
      }
    }

    return entry;
  }

  async delete(id: string, ownerKeyHashes: string | readonly string[]): Promise<boolean> {
    const deleted = await this.primary.delete(id, ownerKeyHashes);
    try {
      await this.cache.delete(id, ownerKeyHashes);
    } catch (error) {
      this.warnCache('delete', error);
    }
    return deleted;
  }

  async stats(): Promise<ArtifactStats> {
    return this.primary.stats();
  }

  async ping(): Promise<void> {
    await this.primary.ping();
    try {
      await this.cache.ping();
    } catch (error) {
      this.warnCache('ping', error);
    }
  }

  async close(): Promise<void> {
    await Promise.allSettled([this.primary.close(), this.cache.close()]);
  }
}
