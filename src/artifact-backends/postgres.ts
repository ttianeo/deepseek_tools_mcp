// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import {
  DEFAULT_HTTP_ARTIFACT_CHUNK_BYTES,
  DEFAULT_HTTP_ARTIFACT_SWEEP_INTERVAL_MS,
  DEFAULT_HTTP_PG_AUTO_MIGRATE,
  DEFAULT_HTTP_PG_POOL_MAX,
  DEFAULT_HTTP_PG_SCHEMA,
  DEFAULT_HTTP_PG_TABLE_PREFIX,
  DEFAULT_HTTP_PG_UNLOGGED,
} from '../config.js';
import { sanitizeFilename } from '../utils/validation.js';
import {
  ArtifactBackendError,
  computeMaxOwnerBytes,
  generateArtifactId,
  isValidArtifactId,
  matchesAnyOwnerHash,
  normalizeArtifactMimeType,
  normalizeOwnerHashCandidates,
  splitBufferIntoChunks,
  validateCommonBackendOptions,
  validatePutPayload,
  withTimeout,
  type ArtifactBackend,
  type ArtifactEntry,
  type ArtifactMetadata,
  type ArtifactStats,
  type PutArtifactInput,
} from './types.js';

const DEFAULT_PING_TIMEOUT_MS = 2_000;
const SQL_IDENTIFIER_PATTERN = /^[a-z_][a-z0-9_]*$/;
const SQL_PREFIX_PATTERN = /^[a-z_][a-z0-9_]*$/;
const EXPIRED_DELETE_BATCH_LIMIT = 500;

export interface PgQueryResult<R = Record<string, unknown>> {
  rows: R[];
  rowCount: number | null;
}

export interface PgClientLike {
  query<R = Record<string, unknown>>(text: string, values?: unknown[]): Promise<PgQueryResult<R>>;
  release(err?: Error | boolean): void;
}

export interface PgPoolLike {
  query<R = Record<string, unknown>>(text: string, values?: unknown[]): Promise<PgQueryResult<R>>;
  connect(): Promise<PgClientLike>;
  end(): Promise<void>;
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface PostgresArtifactBackendOptions {
  pgUrl?: string;
  pool?: PgPoolLike;
  schema?: string;
  tablePrefix?: string;
  unlogged?: boolean;
  autoMigrate?: boolean;
  poolMax?: number;
  maxTotalBytes: number;
  maxItemBytes: number;
  maxOwnerBytes?: number;
  ttlMs: number;
  chunkBytes?: number;
  sweepIntervalMs?: number;
  pingTimeoutMs?: number;
  now?: () => number;
  onError?: (error: Error) => void;
}

function assertSafeIdentifier(value: string, label: string, pattern: RegExp, maxLen: number): string {
  if (!pattern.test(value) || value.length > maxLen) {
    throw new Error(`Invalid PostgreSQL ${label}: "${value}".`);
  }
  return value;
}

async function createDefaultPgPool(
  pgUrl: string,
  poolMax: number,
  onError?: (error: Error) => void,
): Promise<PgPoolLike> {
  let PoolCtor: new (config: Record<string, unknown>) => PgPoolLike;
  try {
    const mod = (await import('pg')) as unknown as {
      Pool?: new (config: Record<string, unknown>) => PgPoolLike;
      default?: { Pool?: new (config: Record<string, unknown>) => PgPoolLike };
    };
    const resolved = mod.Pool ?? mod.default?.Pool;
    if (!resolved) {
      throw new Error('pg.Pool export not found');
    }
    PoolCtor = resolved;
  } catch (error) {
    throw new Error(
      'Optional dependency "pg" is not installed. Run "npm install pg" to use MCP_HTTP_ARTIFACT_STORE="postgres" or "hybrid".',
      { cause: error },
    );
  }

  const pool = new PoolCtor({
    connectionString: pgUrl,
    max: poolMax,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
  pool.on?.('error', (err) => {
    const errorObj = err instanceof Error ? err : new Error(String(err));
    onError?.(errorObj);
  });
  return pool;
}

export interface PostgresMigrationSqlOptions {
  schema?: string;
  tablePrefix?: string;
  unlogged?: boolean;
}

/**
 * Generate idempotent DDL for PostgreSQL artifact tables (also exposed for
 * manual migrations when MCP_HTTP_PG_AUTO_MIGRATE=false).
 */
export function buildPostgresMigrationSql(options: PostgresMigrationSqlOptions = {}): string {
  const schema = assertSafeIdentifier(
    options.schema ?? DEFAULT_HTTP_PG_SCHEMA,
    'schema',
    SQL_IDENTIFIER_PATTERN,
    63,
  );
  const prefix = assertSafeIdentifier(
    (options.tablePrefix ?? DEFAULT_HTTP_PG_TABLE_PREFIX).toLowerCase(),
    'tablePrefix',
    SQL_PREFIX_PATTERN,
    32,
  );
  const tableType = (options.unlogged ?? DEFAULT_HTTP_PG_UNLOGGED) ? 'UNLOGGED TABLE' : 'TABLE';
  const metaTable = `"${schema}"."${prefix}artifact_metadata"`;
  const chunkTable = `"${schema}"."${prefix}artifact_chunks"`;

  return `
CREATE ${tableType} IF NOT EXISTS ${metaTable} (
  id            TEXT PRIMARY KEY,
  owner_hash    TEXT NOT NULL,
  filename      TEXT NOT NULL,
  mime_type     TEXT NOT NULL,
  byte_length   INTEGER NOT NULL CHECK (byte_length > 0),
  chunk_count   INTEGER NOT NULL CHECK (chunk_count > 0),
  created_at_ms BIGINT NOT NULL,
  expires_at_ms BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS "${prefix}artifact_meta_owner_idx"
  ON ${metaTable} (owner_hash, created_at_ms);

CREATE INDEX IF NOT EXISTS "${prefix}artifact_meta_expires_idx"
  ON ${metaTable} (expires_at_ms);

CREATE ${tableType} IF NOT EXISTS ${chunkTable} (
  artifact_id   TEXT NOT NULL REFERENCES ${metaTable}(id) ON DELETE CASCADE,
  chunk_index   INTEGER NOT NULL,
  data          BYTEA NOT NULL,
  PRIMARY KEY (artifact_id, chunk_index)
);
`.trim();
}

interface MetaRow {
  id: string;
  owner_hash: string;
  filename: string;
  mime_type: string;
  byte_length: number | string;
  chunk_count: number | string;
  created_at_ms: number | string;
  expires_at_ms: number | string;
}

interface ChunkRow {
  chunk_index: number | string;
  data: Buffer | Uint8Array;
}

/**
 * PostgreSQL-backed distributed artifact store with BYTEA chunking,
 * transactional quota/eviction enforcement, and advisory-lock-coordinated
 * multi-replica expiry sweeps.
 */
export class PostgresArtifactBackend implements ArtifactBackend {
  readonly kind = 'postgres' as const;
  private readonly pgUrl?: string;
  private pool?: PgPoolLike;
  private readonly ownsPool: boolean;
  private readonly schema: string;
  private readonly tablePrefix: string;
  private readonly unlogged: boolean;
  private readonly autoMigrate: boolean;
  private readonly poolMax: number;
  private readonly maxTotalBytes: number;
  private readonly maxItemBytes: number;
  private readonly maxOwnerBytes: number;
  private readonly ttlMs: number;
  private readonly chunkBytes: number;
  private readonly sweepIntervalMs: number;
  private readonly pingTimeoutMs: number;
  private readonly now: () => number;
  private readonly onError?: (error: Error) => void;
  private sweepTimer?: ReturnType<typeof setInterval>;
  private sweeping = false;
  private closed = false;

  constructor(options: PostgresArtifactBackendOptions) {
    validateCommonBackendOptions(options);
    if (!options.pool && !options.pgUrl) {
      throw new Error('PostgresArtifactBackend requires either pgUrl or pool.');
    }
    this.pgUrl = options.pgUrl;
    this.pool = options.pool;
    this.ownsPool = options.pool === undefined;
    this.schema = assertSafeIdentifier(
      options.schema ?? DEFAULT_HTTP_PG_SCHEMA,
      'schema',
      SQL_IDENTIFIER_PATTERN,
      63,
    );
    this.tablePrefix = assertSafeIdentifier(
      (options.tablePrefix ?? DEFAULT_HTTP_PG_TABLE_PREFIX).toLowerCase(),
      'tablePrefix',
      SQL_PREFIX_PATTERN,
      32,
    );
    this.unlogged = options.unlogged ?? DEFAULT_HTTP_PG_UNLOGGED;
    this.autoMigrate = options.autoMigrate ?? DEFAULT_HTTP_PG_AUTO_MIGRATE;
    this.poolMax = options.poolMax ?? DEFAULT_HTTP_PG_POOL_MAX;
    this.maxTotalBytes = options.maxTotalBytes;
    this.maxItemBytes = options.maxItemBytes;
    this.maxOwnerBytes = computeMaxOwnerBytes(
      options.maxTotalBytes,
      options.maxItemBytes,
      options.maxOwnerBytes,
    );
    this.ttlMs = options.ttlMs;
    this.chunkBytes = options.chunkBytes ?? DEFAULT_HTTP_ARTIFACT_CHUNK_BYTES;
    this.sweepIntervalMs = options.sweepIntervalMs ?? DEFAULT_HTTP_ARTIFACT_SWEEP_INTERVAL_MS;
    this.pingTimeoutMs = options.pingTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
    this.onError = options.onError;
  }

  private get metaTable(): string {
    return `"${this.schema}"."${this.tablePrefix}artifact_metadata"`;
  }

  private get chunkTable(): string {
    return `"${this.schema}"."${this.tablePrefix}artifact_chunks"`;
  }

  private get quotaLockKey(): string {
    return `${this.schema}.${this.tablePrefix}artifact_quota`;
  }

  private get sweepLockKey(): string {
    return `${this.schema}.${this.tablePrefix}artifact_sweep`;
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

  private async ensurePool(): Promise<PgPoolLike> {
    if (this.closed) {
      throw new ArtifactBackendError('postgres', 'connect', 'PostgresArtifactBackend is closed.');
    }
    if (!this.pool) {
      this.pool = await createDefaultPgPool(this.pgUrl!, this.poolMax, this.onError);
    }
    return this.pool;
  }

  async init(): Promise<void> {
    const pool = await this.ensurePool();
    await withTimeout(pool.query('SELECT 1'), this.pingTimeoutMs, 'PostgreSQL ping');
    if (this.autoMigrate) {
      const ddl = buildPostgresMigrationSql({
        schema: this.schema,
        tablePrefix: this.tablePrefix,
        unlogged: this.unlogged,
      });
      await pool.query(ddl);
    }
    if (!this.closed && this.sweepIntervalMs > 0 && !this.sweepTimer) {
      this.sweepTimer = setInterval(() => {
        void this.purgeExpired().catch((err) => {
          const errorObj = err instanceof Error ? err : new Error(String(err));
          this.onError?.(errorObj);
        });
      }, this.sweepIntervalMs);
      this.sweepTimer.unref?.();
    }
  }

  async purgeExpired(): Promise<number> {
    if (this.closed || this.sweeping) {
      return 0;
    }
    this.sweeping = true;
    let client: PgClientLike | undefined;
    let lockAcquired = false;
    let releaseWithError = false;
    try {
      const pool = await this.ensurePool();
      client = await pool.connect();
      const lockRes = await client.query<{ locked: boolean }>(
        'SELECT pg_try_advisory_lock(hashtext($1)) AS locked',
        [this.sweepLockKey],
      );
      lockAcquired = Boolean(lockRes.rows[0]?.locked);
      if (!lockAcquired) {
        return 0;
      }
      const delRes = await client.query(
        `DELETE FROM ${this.metaTable}
         WHERE id IN (
           SELECT id FROM ${this.metaTable}
           WHERE expires_at_ms <= $1
           ORDER BY expires_at_ms ASC
           LIMIT $2
         )`,
        [this.now(), EXPIRED_DELETE_BATCH_LIMIT],
      );
      return delRes.rowCount ?? 0;
    } finally {
      if (client) {
        if (lockAcquired) {
          try {
            await client.query('SELECT pg_advisory_unlock(hashtext($1))', [this.sweepLockKey]);
          } catch {
            // Discard tainted session so a stale advisory lock cannot linger in the pool.
            releaseWithError = true;
          }
        }
        client.release(releaseWithError || undefined);
      }
      this.sweeping = false;
    }
  }

  async put(input: PutArtifactInput): Promise<ArtifactMetadata> {
    validatePutPayload(input, this.getMaxItemBytes());
    const safeFilename = sanitizeFilename(input.filename, 'filename');
    const mimeType = normalizeArtifactMimeType(input.mimeType);
    const nowMs = this.now();
    const createdAtMs = input.createdAtMs ?? nowMs;
    const expiresAtMs = input.expiresAtMs ?? createdAtMs + this.ttlMs;
    const id = input.id ?? generateArtifactId();
    const chunks = splitBufferIntoChunks(input.data, this.chunkBytes);

    let client: PgClientLike | undefined;
    let releaseWithError = false;
    try {
      const pool = await this.ensurePool();
      client = await pool.connect();
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [this.quotaLockKey]);

      // 1. Delete expired batch before measuring quotas.
      await client.query(
        `DELETE FROM ${this.metaTable}
         WHERE id IN (
           SELECT id FROM ${this.metaTable}
           WHERE expires_at_ms <= $1
           ORDER BY expires_at_ms ASC
           LIMIT $2
         )`,
        [nowMs, EXPIRED_DELETE_BATCH_LIMIT],
      );

      // 2. Replace existing metadata row if the same ID is re-written.
      if (input.id !== undefined) {
        await client.query(`DELETE FROM ${this.metaTable} WHERE id = $1`, [id]);
      }

      // 3. Enforce per-owner byte cap (FIFO evict owner's oldest first).
      const ownerSumRes = await client.query<{ sum: string | number }>(
        `SELECT COALESCE(SUM(byte_length), 0) AS sum FROM ${this.metaTable} WHERE owner_hash = $1`,
        [input.ownerKeyHash],
      );
      let ownerBytes = Number(ownerSumRes.rows[0]?.sum ?? 0);

      if (ownerBytes + input.data.byteLength > this.maxOwnerBytes) {
        const ownerRows = await client.query<{ id: string; byte_length: number | string }>(
          `SELECT id, byte_length FROM ${this.metaTable}
           WHERE owner_hash = $1
           ORDER BY created_at_ms ASC, id ASC`,
          [input.ownerKeyHash],
        );
        const toDelete: string[] = [];
        for (const row of ownerRows.rows) {
          if (ownerBytes + input.data.byteLength <= this.maxOwnerBytes) {
            break;
          }
          toDelete.push(row.id);
          ownerBytes = Math.max(0, ownerBytes - Number(row.byte_length));
        }
        if (toDelete.length > 0) {
          await client.query(`DELETE FROM ${this.metaTable} WHERE id = ANY($1::text[])`, [
            toDelete,
          ]);
        }
      }

      // 4. Enforce global byte cap (prefer owner's oldest before global oldest).
      const totalSumRes = await client.query<{ sum: string | number }>(
        `SELECT COALESCE(SUM(byte_length), 0) AS sum FROM ${this.metaTable}`,
      );
      let totalBytes = Number(totalSumRes.rows[0]?.sum ?? 0);

      if (totalBytes + input.data.byteLength > this.maxTotalBytes) {
        const toDelete: string[] = [];
        const ownerRows = await client.query<{ id: string; byte_length: number | string }>(
          `SELECT id, byte_length FROM ${this.metaTable}
           WHERE owner_hash = $1
           ORDER BY created_at_ms ASC, id ASC`,
          [input.ownerKeyHash],
        );
        const deletedSet = new Set<string>();
        for (const row of ownerRows.rows) {
          if (totalBytes + input.data.byteLength <= this.maxTotalBytes) {
            break;
          }
          toDelete.push(row.id);
          deletedSet.add(row.id);
          totalBytes = Math.max(0, totalBytes - Number(row.byte_length));
        }
        if (totalBytes + input.data.byteLength > this.maxTotalBytes) {
          const globalRows = await client.query<{ id: string; byte_length: number | string }>(
            `SELECT id, byte_length FROM ${this.metaTable}
             ORDER BY created_at_ms ASC, id ASC`,
          );
          for (const row of globalRows.rows) {
            if (totalBytes + input.data.byteLength <= this.maxTotalBytes) {
              break;
            }
            if (deletedSet.has(row.id)) {
              continue;
            }
            toDelete.push(row.id);
            totalBytes = Math.max(0, totalBytes - Number(row.byte_length));
          }
        }
        if (toDelete.length > 0) {
          await client.query(`DELETE FROM ${this.metaTable} WHERE id = ANY($1::text[])`, [
            toDelete,
          ]);
        }
      }

      // 5. Insert metadata + binary chunks.
      await client.query(
        `INSERT INTO ${this.metaTable}
           (id, owner_hash, filename, mime_type, byte_length, chunk_count, created_at_ms, expires_at_ms)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          id,
          input.ownerKeyHash,
          safeFilename,
          mimeType,
          input.data.byteLength,
          chunks.length,
          createdAtMs,
          expiresAtMs,
        ],
      );

      for (let i = 0; i < chunks.length; i += 1) {
        await client.query(
          `INSERT INTO ${this.chunkTable} (artifact_id, chunk_index, data)
           VALUES ($1, $2, $3)`,
          [id, i, chunks[i]!],
        );
      }

      await client.query('COMMIT');

      return {
        artifact_id: id,
        filename: safeFilename,
        mime_type: mimeType,
        byte_length: input.data.byteLength,
        created_at: Math.floor(createdAtMs / 1000),
        expires_at: Math.floor(expiresAtMs / 1000),
      };
    } catch (error) {
      if (client) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // Discard broken or in-transaction connection rather than returning it to the pool.
          releaseWithError = true;
        }
      }
      if (error instanceof ArtifactBackendError) {
        throw error;
      }
      throw new ArtifactBackendError(
        'postgres',
        'put',
        error instanceof Error ? error.message : String(error),
        error,
      );
    } finally {
      client?.release(releaseWithError || undefined);
    }
  }

  async get(
    id: string,
    ownerKeyHashes: string | readonly string[],
  ): Promise<ArtifactEntry | undefined> {
    const trimmed = id.trim();
    if (!isValidArtifactId(trimmed)) {
      return undefined;
    }

    try {
      const pool = await this.ensurePool();
      const metaRes = await pool.query<MetaRow>(
        `SELECT id, owner_hash, filename, mime_type, byte_length, chunk_count, created_at_ms, expires_at_ms
         FROM ${this.metaTable}
         WHERE id = $1 AND expires_at_ms > $2`,
        [trimmed, this.now()],
      );
      const meta = metaRes.rows[0];
      if (!meta) {
        return undefined;
      }

      if (!matchesAnyOwnerHash(meta.owner_hash, ownerKeyHashes)) {
        return undefined;
      }

      const chunkCount = Number(meta.chunk_count);
      const expectedBytes = Number(meta.byte_length);
      const chunksRes = await pool.query<ChunkRow>(
        `SELECT chunk_index, data FROM ${this.chunkTable}
         WHERE artifact_id = $1
         ORDER BY chunk_index ASC`,
        [trimmed],
      );
      if (chunksRes.rows.length !== chunkCount) {
        return undefined;
      }

      const buffers: Buffer[] = [];
      let total = 0;
      for (const row of chunksRes.rows) {
        const buf = Buffer.isBuffer(row.data) ? row.data : Buffer.from(row.data);
        buffers.push(buf);
        total += buf.byteLength;
      }
      if (total !== expectedBytes) {
        return undefined;
      }

      return {
        id: meta.id,
        data: buffers.length === 1 ? buffers[0]! : Buffer.concat(buffers, total),
        filename: meta.filename,
        mimeType: meta.mime_type,
        ownerKeyHash: meta.owner_hash,
        createdAt: Number(meta.created_at_ms),
        expiresAt: Number(meta.expires_at_ms),
      };
    } catch (error) {
      if (error instanceof ArtifactBackendError) {
        throw error;
      }
      throw new ArtifactBackendError(
        'postgres',
        'get',
        error instanceof Error ? error.message : String(error),
        error,
      );
    }
  }

  async delete(id: string, ownerKeyHashes: string | readonly string[]): Promise<boolean> {
    const trimmed = id.trim();
    if (!isValidArtifactId(trimmed)) {
      return false;
    }
    const candidates = normalizeOwnerHashCandidates(ownerKeyHashes);
    if (candidates.length === 0) {
      return false;
    }

    try {
      const pool = await this.ensurePool();
      const res = await pool.query(
        `DELETE FROM ${this.metaTable} WHERE id = $1 AND owner_hash = ANY($2::text[])`,
        [trimmed, candidates],
      );
      return (res.rowCount ?? 0) > 0;
    } catch (error) {
      if (error instanceof ArtifactBackendError) {
        throw error;
      }
      throw new ArtifactBackendError(
        'postgres',
        'delete',
        error instanceof Error ? error.message : String(error),
        error,
      );
    }
  }

  async stats(): Promise<ArtifactStats> {
    try {
      const pool = await this.ensurePool();
      const res = await pool.query<{ count: string | number; total_bytes: string | number }>(
        `SELECT COUNT(*)::bigint AS count, COALESCE(SUM(byte_length), 0)::bigint AS total_bytes
         FROM ${this.metaTable}
         WHERE expires_at_ms > $1`,
        [this.now()],
      );
      const row = res.rows[0];
      return {
        count: Number(row?.count ?? 0),
        totalBytes: Number(row?.total_bytes ?? 0),
        maxTotalBytes: this.maxTotalBytes,
      };
    } catch (error) {
      if (error instanceof ArtifactBackendError) {
        throw error;
      }
      throw new ArtifactBackendError(
        'postgres',
        'stats',
        error instanceof Error ? error.message : String(error),
        error,
      );
    }
  }

  async ping(): Promise<void> {
    try {
      const pool = await this.ensurePool();
      await withTimeout(pool.query('SELECT 1'), this.pingTimeoutMs, 'PostgreSQL ping');
    } catch (error) {
      if (error instanceof ArtifactBackendError) {
        throw error;
      }
      throw new ArtifactBackendError(
        'postgres',
        'ping',
        error instanceof Error ? error.message : String(error),
        error,
      );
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
    if (this.pool && this.ownsPool) {
      await this.pool.end().catch(() => {});
    }
  }
}
