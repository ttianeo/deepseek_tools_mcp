// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import { ArtifactStore } from '../artifacts.js';
import type { HttpServerConfig } from '../config.js';
import { HybridArtifactBackend } from './hybrid.js';
import { PostgresArtifactBackend } from './postgres.js';
import { RedisArtifactBackend } from './redis.js';
import type { ArtifactBackend } from './types.js';

export { HybridArtifactBackend } from './hybrid.js';
export { PostgresArtifactBackend, buildPostgresMigrationSql } from './postgres.js';
export { RedisArtifactBackend } from './redis.js';
export * from './types.js';

export interface CreateArtifactBackendOptions {
  onError?: (backend: string, error: Error) => void;
  now?: () => number;
}

/**
 * Instantiate the configured ArtifactBackend for Streamable HTTP mode.
 * External backends require calling `await backend.init?.()` before serving traffic.
 */
export function createArtifactBackend(
  httpConfig: HttpServerConfig,
  options: CreateArtifactBackendOptions = {},
): ArtifactBackend {
  const ttlMs = httpConfig.artifactTtlSeconds * 1000;
  const common = {
    maxTotalBytes: httpConfig.artifactMaxTotalBytes,
    maxItemBytes: httpConfig.artifactMaxItemBytes,
    maxOwnerBytes: httpConfig.artifactMaxOwnerBytes,
    ttlMs,
    now: options.now,
  };

  switch (httpConfig.artifactStore) {
    case 'memory':
      return new ArtifactStore({
        ...common,
        sweepIntervalMs: httpConfig.artifactSweepIntervalMs,
      });

    case 'redis':
      if (!httpConfig.redisUrl) {
        throw new Error('MCP_HTTP_REDIS_URL is required when MCP_HTTP_ARTIFACT_STORE="redis".');
      }
      return new RedisArtifactBackend({
        ...common,
        redisUrl: httpConfig.redisUrl,
        keyPrefix: httpConfig.redisKeyPrefix,
        chunkBytes: httpConfig.artifactChunkBytes,
        onError: (err) => options.onError?.('redis', err),
      });

    case 'postgres':
      if (!httpConfig.pgUrl) {
        throw new Error('MCP_HTTP_PG_URL is required when MCP_HTTP_ARTIFACT_STORE="postgres".');
      }
      return new PostgresArtifactBackend({
        ...common,
        pgUrl: httpConfig.pgUrl,
        schema: httpConfig.pgSchema,
        tablePrefix: httpConfig.pgTablePrefix,
        unlogged: httpConfig.pgUnlogged,
        autoMigrate: httpConfig.pgAutoMigrate,
        poolMax: httpConfig.pgPoolMax,
        chunkBytes: httpConfig.artifactChunkBytes,
        sweepIntervalMs: httpConfig.artifactSweepIntervalMs,
        onError: (err) => options.onError?.('postgres', err),
      });

    case 'hybrid': {
      if (!httpConfig.pgUrl) {
        throw new Error('MCP_HTTP_PG_URL is required when MCP_HTTP_ARTIFACT_STORE="hybrid".');
      }
      if (!httpConfig.redisUrl) {
        throw new Error('MCP_HTTP_REDIS_URL is required when MCP_HTTP_ARTIFACT_STORE="hybrid".');
      }
      const primary = new PostgresArtifactBackend({
        ...common,
        pgUrl: httpConfig.pgUrl,
        schema: httpConfig.pgSchema,
        tablePrefix: httpConfig.pgTablePrefix,
        unlogged: httpConfig.pgUnlogged,
        autoMigrate: httpConfig.pgAutoMigrate,
        poolMax: httpConfig.pgPoolMax,
        chunkBytes: httpConfig.artifactChunkBytes,
        sweepIntervalMs: httpConfig.artifactSweepIntervalMs,
        onError: (err) => options.onError?.('postgres', err),
      });
      const cache = new RedisArtifactBackend({
        ...common,
        redisUrl: httpConfig.redisUrl,
        keyPrefix: httpConfig.redisKeyPrefix,
        chunkBytes: httpConfig.artifactChunkBytes,
        maxItemBytes: Math.min(
          httpConfig.artifactMaxItemBytes,
          Math.max(1, httpConfig.artifactCacheMaxItemBytes),
        ),
        onError: (err) => options.onError?.('redis', err),
      });
      return new HybridArtifactBackend({
        primary,
        cache,
        cacheMaxItemBytes: httpConfig.artifactCacheMaxItemBytes,
        now: options.now,
        onCacheWarning: (op, err) =>
          options.onError?.('hybrid-cache', new Error(`[${op}] ${err.message}`, { cause: err })),
      });
    }
  }
}
