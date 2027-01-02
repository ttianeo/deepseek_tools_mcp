import { describe, expect, it, vi } from 'vitest';
import {
  ArtifactBackendError,
  ArtifactStore,
  createOwnerHasher,
} from '../src/artifacts.js';
import {
  HybridArtifactBackend,
  PostgresArtifactBackend,
  RedisArtifactBackend,
  buildPostgresMigrationSql,
  type PgClientLike,
  type PgPoolLike,
  type PgQueryResult,
  type RedisClientLike,
  type RedisPipelineLike,
} from '../src/artifact-backends/index.js';
import { loadConfig, loadHttpConfig } from '../src/config.js';
import { startHttpServer } from '../src/http.js';

const SHARED_SECRET_V1 = 'shared-secret-v1-abcdefghijklmnopqrstuvwxyz-123456';
const SHARED_SECRET_V2 = 'shared-secret-v2-abcdefghijklmnopqrstuvwxyz-654321';

function createFakeRedisClient() {
  const strings = new Map<string, Buffer>();
  const hashes = new Map<string, Record<string, string>>();
  const zsets = new Map<string, Map<string, number>>();
  const unlinked: string[] = [];
  let failEval = false;
  let failPing = false;

  const client: RedisClientLike = {
    pipeline(): RedisPipelineLike {
      const ops: Array<() => [Error | null, unknown]> = [];
      const pipe: RedisPipelineLike = {
        set(key: string, value: Buffer) {
          ops.push(() => {
            strings.set(key, Buffer.from(value));
            return [null, 'OK'];
          });
          return pipe;
        },
        getBuffer(key: string) {
          ops.push(() => [null, strings.get(key) ?? null]);
          return pipe;
        },
        unlink(...keys: string[]) {
          ops.push(() => {
            let count = 0;
            for (const k of keys) {
              unlinked.push(k);
              if (strings.delete(k) || hashes.delete(k)) count += 1;
            }
            return [null, count];
          });
          return pipe;
        },
        async exec() {
          return ops.map((op) => op());
        },
      };
      return pipe;
    },
    async hgetall(key: string) {
      return hashes.get(key) ? { ...hashes.get(key)! } : {};
    },
    async get(key: string) {
      const val = strings.get(key);
      return val ? val.toString('utf8') : null;
    },
    async zcard(key: string) {
      return zsets.get(key)?.size ?? 0;
    },
    async eval(script: string, numkeys: number, ...args: Array<string | number>) {
      if (failEval) {
        throw new Error('READONLY You can not write against a read only replica');
      }
      const keys = args.slice(0, numkeys).map(String);
      const argv = args.slice(numkeys);

      if (script.includes('HSET')) {
        // PUT_LUA_SCRIPT
        const [idxGlobal, idxExp, bytesTotal, idxOwner, bytesOwner, metaKey] = keys;
        const [
          prefix,
          id,
          ownerHash,
          filename,
          mimeType,
          byteLength,
          chunkCount,
          createdAtMs,
          expiresAtMs,
        ] = argv.map(String);

        hashes.set(metaKey!, {
          filename: filename!,
          mime_type: mimeType!,
          byte_length: byteLength!,
          chunk_count: chunkCount!,
          owner_hash: ownerHash!,
          created_at_ms: createdAtMs!,
          expires_at_ms: expiresAtMs!,
        });
        const gMember = `${id}|${byteLength}|${ownerHash}`;
        const oMember = `${id}|${byteLength}`;
        if (!zsets.has(idxGlobal!)) zsets.set(idxGlobal!, new Map());
        if (!zsets.has(idxExp!)) zsets.set(idxExp!, new Map());
        if (!zsets.has(idxOwner!)) zsets.set(idxOwner!, new Map());
        zsets.get(idxGlobal!)!.set(gMember, Number(createdAtMs));
        zsets.get(idxExp!)!.set(gMember, Number(expiresAtMs));
        zsets.get(idxOwner!)!.set(oMember, Number(createdAtMs));

        const prevTotal = Number(strings.get(bytesTotal!)?.toString('utf8') ?? '0');
        strings.set(bytesTotal!, Buffer.from(String(prevTotal + Number(byteLength))));
        const prevOwner = Number(strings.get(bytesOwner!)?.toString('utf8') ?? '0');
        strings.set(bytesOwner!, Buffer.from(String(prevOwner + Number(byteLength))));
        // Ensure prefix is referenced
        void prefix;
        return 1;
      }

      // DELETE_LUA_SCRIPT
      const [idxGlobal, idxExp, bytesTotal, metaKey] = keys;
      const [prefix, id, ...candidates] = argv.map(String);
      const meta = hashes.get(metaKey!);
      if (!meta || !candidates.includes(meta.owner_hash!)) {
        return 0;
      }
      const mbytes = Number(meta.byte_length);
      const mchunks = Number(meta.chunk_count);
      const gMember = `${id}|${mbytes}|${meta.owner_hash}`;
      const oMember = `${id}|${mbytes}`;
      zsets.get(idxGlobal!)?.delete(gMember);
      zsets.get(idxExp!)?.delete(gMember);
      zsets.get(`${prefix}idx:owner:${meta.owner_hash}`)?.delete(oMember);
      hashes.delete(metaKey!);
      for (let i = 0; i < mchunks; i += 1) {
        const ck = `${prefix}chunk:${id}:${i}`;
        unlinked.push(ck);
        strings.delete(ck);
      }
      const prevTotal = Number(strings.get(bytesTotal!)?.toString('utf8') ?? '0');
      strings.set(bytesTotal!, Buffer.from(String(Math.max(0, prevTotal - mbytes))));
      return 1;
    },
    async unlink(...keys: string[]) {
      let count = 0;
      for (const k of keys) {
        unlinked.push(k);
        if (strings.delete(k) || hashes.delete(k)) count += 1;
      }
      return count;
    },
    async ping() {
      if (failPing) {
        throw new Error('ECONNREFUSED');
      }
      return 'PONG';
    },
    async quit() {
      return 'OK';
    },
  };

  return {
    client,
    strings,
    hashes,
    unlinked,
    setFailEval(v: boolean) {
      failEval = v;
    },
    setFailPing(v: boolean) {
      failPing = v;
    },
  };
}

function createFakePgPool() {
  const metas = new Map<
    string,
    {
      id: string;
      owner_hash: string;
      filename: string;
      mime_type: string;
      byte_length: number;
      chunk_count: number;
      created_at_ms: number;
      expires_at_ms: number;
    }
  >();
  const chunks = new Map<string, Buffer[]>();
  const queries: string[] = [];
  let failPing = false;

  const execQuery = async <R>(text: string, values: unknown[] = []): Promise<PgQueryResult<R>> => {
    queries.push(text.trim().split('\n')[0]!);
    if (text === 'SELECT 1') {
      if (failPing) throw new Error('pg unreachable');
      return { rows: [{ '?column?': 1 }] as R[], rowCount: 1 };
    }
    if (
      text === 'BEGIN' ||
      text === 'COMMIT' ||
      text === 'ROLLBACK' ||
      text.includes('pg_advisory_xact_lock') ||
      text.includes('pg_advisory_unlock') ||
      text.includes('CREATE ')
    ) {
      return { rows: [], rowCount: 0 };
    }
    if (text.includes('pg_try_advisory_lock')) {
      return { rows: [{ locked: true }] as R[], rowCount: 1 };
    }
    if (text.includes('WHERE expires_at_ms <=')) {
      const nowMs = Number(values[0]);
      let deleted = 0;
      for (const [id, m] of metas) {
        if (m.expires_at_ms <= nowMs) {
          metas.delete(id);
          chunks.delete(id);
          deleted += 1;
        }
      }
      return { rows: [], rowCount: deleted };
    }
    if (text.includes('COALESCE(SUM(byte_length), 0) AS sum') && text.includes('WHERE owner_hash = $1')) {
      const owner = String(values[0]);
      let sum = 0;
      for (const m of metas.values()) {
        if (m.owner_hash === owner) sum += m.byte_length;
      }
      return { rows: [{ sum: String(sum) }] as R[], rowCount: 1 };
    }
    if (text.includes('COALESCE(SUM(byte_length), 0) AS sum')) {
      let sum = 0;
      for (const m of metas.values()) sum += m.byte_length;
      return { rows: [{ sum: String(sum) }] as R[], rowCount: 1 };
    }
    if (text.includes('COUNT(*)::bigint AS count')) {
      const nowMs = Number(values[0]);
      let count = 0;
      let total = 0;
      for (const m of metas.values()) {
        if (m.expires_at_ms > nowMs) {
          count += 1;
          total += m.byte_length;
        }
      }
      return { rows: [{ count: String(count), total_bytes: String(total) }] as R[], rowCount: 1 };
    }
    if (text.includes('SELECT id, byte_length') && text.includes('WHERE owner_hash = $1')) {
      const owner = String(values[0]);
      const rows = Array.from(metas.values())
        .filter((m) => m.owner_hash === owner)
        .sort((a, b) => a.created_at_ms - b.created_at_ms);
      return { rows: rows as R[], rowCount: rows.length };
    }
    if (text.includes('SELECT id, byte_length')) {
      const rows = Array.from(metas.values()).sort((a, b) => a.created_at_ms - b.created_at_ms);
      return { rows: rows as R[], rowCount: rows.length };
    }
    if (text.includes('DELETE FROM') && text.includes('ANY($1::text[])')) {
      const ids = values[0] as string[];
      let count = 0;
      for (const id of ids) {
        if (metas.delete(id)) {
          chunks.delete(id);
          count += 1;
        }
      }
      return { rows: [], rowCount: count };
    }
    if (text.includes('DELETE FROM') && text.includes('owner_hash = ANY($2::text[])')) {
      const id = String(values[0]);
      const candidates = values[1] as string[];
      const meta = metas.get(id);
      if (meta && candidates.includes(meta.owner_hash)) {
        metas.delete(id);
        chunks.delete(id);
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
    if (text.includes('DELETE FROM') && text.includes('WHERE id = $1')) {
      const id = String(values[0]);
      const deleted = metas.delete(id);
      chunks.delete(id);
      return { rows: [], rowCount: deleted ? 1 : 0 };
    }
    if (text.includes('INSERT INTO') && text.includes('artifact_metadata')) {
      const [id, owner_hash, filename, mime_type, byte_length, chunk_count, created_at_ms, expires_at_ms] =
        values;
      metas.set(String(id), {
        id: String(id),
        owner_hash: String(owner_hash),
        filename: String(filename),
        mime_type: String(mime_type),
        byte_length: Number(byte_length),
        chunk_count: Number(chunk_count),
        created_at_ms: Number(created_at_ms),
        expires_at_ms: Number(expires_at_ms),
      });
      chunks.set(String(id), []);
      return { rows: [], rowCount: 1 };
    }
    if (text.includes('INSERT INTO') && text.includes('artifact_chunks')) {
      const [id, idx, data] = values;
      const list = chunks.get(String(id)) ?? [];
      list[Number(idx)] = Buffer.from(data as Buffer);
      chunks.set(String(id), list);
      return { rows: [], rowCount: 1 };
    }
    if (text.includes('SELECT id, owner_hash')) {
      const id = String(values[0]);
      const nowMs = Number(values[1]);
      const m = metas.get(id);
      if (!m || m.expires_at_ms <= nowMs) {
        return { rows: [], rowCount: 0 };
      }
      return { rows: [m] as R[], rowCount: 1 };
    }
    if (text.includes('SELECT chunk_index, data')) {
      const id = String(values[0]);
      const list = chunks.get(id) ?? [];
      const rows = list.map((data, chunk_index) => ({ chunk_index, data }));
      return { rows: rows as R[], rowCount: rows.length };
    }
    return { rows: [], rowCount: 0 };
  };

  const client: PgClientLike = {
    query: execQuery,
    release: () => {},
  };

  const pool: PgPoolLike = {
    query: execQuery,
    connect: async () => client,
    end: async () => {},
  };

  return {
    pool,
    metas,
    chunks,
    queries,
    setFailPing(v: boolean) {
      failPing = v;
    },
  };
}

describe('horizontal scaling config validation', () => {
  it('requires shared HMAC secret and backend URL for non-memory artifact stores', () => {
    expect(() => loadHttpConfig({ MCP_HTTP_ARTIFACT_STORE: 'redis' })).toThrow(
      /MCP_HTTP_ARTIFACT_HMAC_SECRET/,
    );
    expect(() =>
      loadHttpConfig({
        MCP_HTTP_ARTIFACT_STORE: 'redis',
        MCP_HTTP_ARTIFACT_HMAC_SECRET: 'too-short',
      }),
    ).toThrow(/MCP_HTTP_ARTIFACT_HMAC_SECRET/);
    expect(() =>
      loadHttpConfig({
        MCP_HTTP_ARTIFACT_STORE: 'redis',
        MCP_HTTP_ARTIFACT_HMAC_SECRET: SHARED_SECRET_V1,
      }),
    ).toThrow(/MCP_HTTP_REDIS_URL/);
    expect(() =>
      loadHttpConfig({
        MCP_HTTP_ARTIFACT_STORE: 'postgres',
        MCP_HTTP_ARTIFACT_HMAC_SECRET: SHARED_SECRET_V1,
      }),
    ).toThrow(/MCP_HTTP_PG_URL/);
    expect(() =>
      loadHttpConfig({
        MCP_HTTP_ARTIFACT_STORE: 'hybrid',
        MCP_HTTP_ARTIFACT_HMAC_SECRET: SHARED_SECRET_V1,
        MCP_HTTP_REDIS_URL: 'redis://127.0.0.1:6379',
      }),
    ).toThrow(/MCP_HTTP_PG_URL/);
    expect(() =>
      loadHttpConfig({
        MCP_HTTP_PG_SCHEMA: 'public; DROP TABLE x;',
      }),
    ).toThrow(/MCP_HTTP_PG_SCHEMA/);
    expect(() =>
      loadHttpConfig({
        MCP_HTTP_METRICS_PATH: '/ready',
      }),
    ).toThrow(/\/ready/);
  });

  it('generates safe UNLOGGED and LOGGED PostgreSQL DDL', () => {
    const unloggedSql = buildPostgresMigrationSql({
      schema: 'app_data',
      tablePrefix: 'mcp_',
      unlogged: true,
    });
    expect(unloggedSql).toContain('CREATE UNLOGGED TABLE IF NOT EXISTS "app_data"."mcp_artifact_metadata"');
    expect(unloggedSql).toContain('ON DELETE CASCADE');

    const loggedSql = buildPostgresMigrationSql({
      schema: 'public',
      tablePrefix: 'deepseek_',
      unlogged: false,
    });
    expect(loggedSql).not.toContain('UNLOGGED');
    expect(loggedSql).toContain('CREATE TABLE IF NOT EXISTS "public"."deepseek_artifact_chunks"');
  });
});

describe('RedisArtifactBackend', () => {
  it('chunks binary payloads, isolates owners, deletes cleanly, and unlinks orphan chunks on commit failure', async () => {
    const fake = createFakeRedisClient();
    const hasher = createOwnerHasher({ secret: SHARED_SECRET_V1 });
    const ownerA = hasher.hashPrimary('sk-a');
    const ownerB = hasher.hashPrimary('sk-b');

    const backend = new RedisArtifactBackend({
      client: fake.client,
      keyPrefix: 'test:art:',
      maxTotalBytes: 4096,
      maxItemBytes: 2048,
      ttlMs: 60_000,
      chunkBytes: 10,
    });
    await backend.init();

    const payload = Buffer.from('0123456789abcdefghijXYZ'); // 23 bytes -> 3 chunks
    const meta = await backend.put({
      data: payload,
      filename: 'chunked.bin',
      mimeType: 'application/octet-stream',
      ownerKeyHash: ownerA,
    });
    expect(fake.strings.has(`{test:art:}chunk:${meta.artifact_id}:0`)).toBe(true);
    expect(fake.strings.has(`{test:art:}chunk:${meta.artifact_id}:1`)).toBe(true);
    expect(fake.strings.has(`{test:art:}chunk:${meta.artifact_id}:2`)).toBe(true);

    const got = await backend.get(meta.artifact_id, ownerA);
    expect(got?.data.equals(payload)).toBe(true);
    expect(await backend.get(meta.artifact_id, ownerB)).toBeUndefined();
    expect(await backend.delete(meta.artifact_id, ownerB)).toBe(false);
    expect(await backend.delete(meta.artifact_id, ownerA)).toBe(true);
    expect((await backend.stats()).totalBytes).toBe(0);

    // Commit failure must unlink uploaded chunks and throw ArtifactBackendError.
    fake.setFailEval(true);
    const beforeUnlinks = fake.unlinked.length;
    await expect(
      backend.put({
        data: Buffer.from('fail-me-now-12345'),
        filename: 'fail.bin',
        mimeType: 'application/octet-stream',
        ownerKeyHash: ownerA,
      }),
    ).rejects.toBeInstanceOf(ArtifactBackendError);
    expect(fake.unlinked.length).toBeGreaterThan(beforeUnlinks);
    fake.setFailEval(false);

    fake.setFailPing(true);
    await expect(backend.ping()).rejects.toBeInstanceOf(ArtifactBackendError);
  });

  it('normalizes malformed/empty Redis hash tag prefixes and rejects corrupted chunk_count > byte_length', async () => {
    const fake = createFakeRedisClient();
    const owner = createOwnerHasher({ secret: SHARED_SECRET_V1 }).hashPrimary('sk-tag');

    // Empty `{}` prefix must fall back to a valid non-empty hash tag.
    const emptyTagBackend = new RedisArtifactBackend({
      client: fake.client,
      keyPrefix: '{}',
      maxTotalBytes: 4096,
      maxItemBytes: 2048,
      ttlMs: 60_000,
      chunkBytes: 10,
    });
    const meta = await emptyTagBackend.put({
      data: Buffer.from('hello'),
      filename: 'hi.bin',
      mimeType: 'application/octet-stream',
      ownerKeyHash: owner,
    });
    expect(fake.strings.has(`{deepseek-mcp:art:}chunk:${meta.artifact_id}:0`)).toBe(true);

    // Corrupted metadata where chunk_count > byte_length must fail closed without issuing chunk reads.
    const corruptedKey = `{deepseek-mcp:art:}meta:${meta.artifact_id}`;
    fake.hashes.get(corruptedKey)!.chunk_count = '999999';
    const pipelineSpy = vi.spyOn(fake.client, 'pipeline');
    expect(await emptyTagBackend.get(meta.artifact_id, owner)).toBeUndefined();
    expect(pipelineSpy).not.toHaveBeenCalled();

    // Closing-before-opening prefix `}bad{` must also be wrapped safely.
    const reversedTagBackend = new RedisArtifactBackend({
      client: fake.client,
      keyPrefix: '}bad{',
      maxTotalBytes: 4096,
      maxItemBytes: 2048,
      ttlMs: 60_000,
      chunkBytes: 10,
    });
    const meta2 = await reversedTagBackend.put({
      data: Buffer.from('world'),
      filename: 'w.bin',
      mimeType: 'application/octet-stream',
      ownerKeyHash: owner,
    });
    expect(fake.strings.has(`{bad}chunk:${meta2.artifact_id}:0`)).toBe(true);

    // Verify PUT_LUA_SCRIPT does NOT unlink newly staged chunks 0..chunkCount-1 when replacing an existing ID.
    const evalSpy = vi.spyOn(fake.client, 'eval');
    await reversedTagBackend.put({
      id: meta2.artifact_id,
      data: Buffer.from('replaced'),
      filename: 'w.bin',
      mimeType: 'application/octet-stream',
      ownerKeyHash: owner,
    });
    const putScript = String(evalSpy.mock.calls.at(-1)?.[0] ?? '');
    expect(putScript).toContain('if existingChunks > chunkCount then');
    expect(putScript).toContain('for i = chunkCount, existingChunks - 1 do');
    expect(putScript).not.toContain('removeMember(id, existingBytes, existingOwner, existingChunks)');
  });
});

describe('PostgresArtifactBackend', () => {
  it('stores chunks in transactions, enforces owner-first eviction, isolates owners, and runs advisory-locked sweeps', async () => {
    let nowMs = 10_000_000;
    const fake = createFakePgPool();
    const ownerA = createOwnerHasher({ secret: SHARED_SECRET_V1 }).hashPrimary('sk-a');
    const ownerB = createOwnerHasher({ secret: SHARED_SECRET_V1 }).hashPrimary('sk-b');

    const backend = new PostgresArtifactBackend({
      pool: fake.pool,
      maxTotalBytes: 100,
      maxItemBytes: 60,
      maxOwnerBytes: 100,
      ttlMs: 60_000,
      chunkBytes: 20,
      sweepIntervalMs: 0,
      now: () => nowMs,
    });
    await backend.init();
    expect(fake.queries.some((q) => q.includes('CREATE UNLOGGED TABLE'))).toBe(true);

    const a1 = await backend.put({
      data: Buffer.alloc(50, 1),
      filename: 'a1.bin',
      mimeType: 'application/octet-stream',
      ownerKeyHash: ownerA,
    });
    expect(fake.chunks.get(a1.artifact_id)?.length).toBe(3);

    const b1 = await backend.put({
      data: Buffer.alloc(40, 2),
      filename: 'b1.bin',
      mimeType: 'application/octet-stream',
      ownerKeyHash: ownerB,
    });
    // Tenant B adds 30 bytes (total 120 > 100): B's own b1 evicted, A's a1 survives.
    const b2 = await backend.put({
      data: Buffer.alloc(30, 3),
      filename: 'b2.bin',
      mimeType: 'application/octet-stream',
      ownerKeyHash: ownerB,
    });

    expect((await backend.get(a1.artifact_id, ownerA))?.data.byteLength).toBe(50);
    expect(await backend.get(b1.artifact_id, ownerB)).toBeUndefined();
    expect((await backend.get(b2.artifact_id, ownerB))?.data.byteLength).toBe(30);
    expect(await backend.get(a1.artifact_id, ownerB)).toBeUndefined();

    // Advance past TTL and run coordinated sweep.
    nowMs += 60_001;
    expect(await backend.purgeExpired()).toBe(2);
    expect((await backend.stats()).count).toBe(0);
  });

  it('resets sweeping flag when pool.connect fails and releases tainted clients with error=true', async () => {
    const releasedWith: Array<Error | boolean | undefined> = [];
    let failConnect = true;
    let failUnlock = false;
    let failRollback = false;

    const fakePool: PgPoolLike = {
      async query() {
        return { rows: [], rowCount: 0 };
      },
      async connect() {
        if (failConnect) {
          throw new Error('pg temporary outage');
        }
        return {
          async query(text: string) {
            if (text.includes('pg_try_advisory_lock')) {
              return { rows: [{ locked: true }], rowCount: 1 };
            }
            if (text.includes('pg_advisory_unlock') && failUnlock) {
              throw new Error('unlock failed');
            }
            if (text === 'ROLLBACK' && failRollback) {
              throw new Error('rollback failed');
            }
            if (text.includes('INSERT INTO') && text.includes('artifact_metadata')) {
              throw new Error('disk full');
            }
            if (text.includes('DELETE FROM')) {
              return { rows: [], rowCount: 0 };
            }
            return { rows: [{ sum: '0' }], rowCount: 1 };
          },
          release(err?: Error | boolean) {
            releasedWith.push(err);
          },
        };
      },
      async end() {},
    };

    const backend = new PostgresArtifactBackend({
      pool: fakePool,
      maxTotalBytes: 1024,
      maxItemBytes: 512,
      ttlMs: 60_000,
      sweepIntervalMs: 0,
    });

    // 1. Failed connect must reset `sweeping` so subsequent sweeps still run.
    await expect(backend.purgeExpired()).rejects.toThrow(/temporary outage/);
    failConnect = false;
    failUnlock = true;
    expect(await backend.purgeExpired()).toBe(0);
    // 2. Failed unlock must discard the tainted connection (release(true)).
    expect(releasedWith.at(-1)).toBe(true);

    // 3. Failed ROLLBACK in put() must discard the tainted connection (release(true)).
    failUnlock = false;
    failRollback = true;
    const owner = createOwnerHasher({ secret: SHARED_SECRET_V1 }).hashPrimary('sk-pg-err');
    await expect(
      backend.put({
        data: Buffer.from('abc'),
        filename: 'a.bin',
        mimeType: 'application/octet-stream',
        ownerKeyHash: owner,
      }),
    ).rejects.toBeInstanceOf(ArtifactBackendError);
    expect(releasedWith.at(-1)).toBe(true);
  });
});

describe('HybridArtifactBackend', () => {
  it('serves hot small items from cache, bypasses cache for large items, and degrades gracefully on cache failures', async () => {
    const primary = new ArtifactStore({ maxTotalBytes: 1024, maxItemBytes: 512, ttlMs: 60_000, sweepIntervalMs: 0 });
    const cache = new ArtifactStore({ maxTotalBytes: 1024, maxItemBytes: 128, ttlMs: 60_000, sweepIntervalMs: 0 });
    const warnSpy = vi.fn();
    const owner = createOwnerHasher({ secret: SHARED_SECRET_V1 }).hashPrimary('sk-hybrid');

    const hybrid = new HybridArtifactBackend({
      primary,
      cache,
      cacheMaxItemBytes: 100,
      onCacheWarning: warnSpy,
    });

    const small = await hybrid.put({
      data: Buffer.from('small-hot-audio'),
      filename: 'small.wav',
      mimeType: 'audio/wav',
      ownerKeyHash: owner,
    });
    expect(await cache.get(small.artifact_id, owner)).toBeDefined();

    const large = await hybrid.put({
      data: Buffer.alloc(200, 7),
      filename: 'large.pdf',
      mimeType: 'application/pdf',
      ownerKeyHash: owner,
    });
    expect(await cache.get(large.artifact_id, owner)).toBeUndefined();
    expect(await hybrid.get(large.artifact_id, owner)).toBeDefined();

    // Simulate cache outage during read/delete -> primary still succeeds!
    const failingCacheGet = vi.spyOn(cache, 'get').mockRejectedValueOnce(new Error('redis down'));
    expect((await hybrid.get(small.artifact_id, owner))?.data.toString()).toBe('small-hot-audio');
    expect(failingCacheGet).toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalled();

    expect(await hybrid.delete(small.artifact_id, owner)).toBe(true);
    expect(await cache.get(small.artifact_id, owner)).toBeUndefined();

    // Items exceeding cache.getMaxItemBytes() bypass cache without emitting warnings.
    warnSpy.mockClear();
    const largerThanCacheItemMax = new HybridArtifactBackend({
      primary: new ArtifactStore({ maxTotalBytes: 1024, maxItemBytes: 512, ttlMs: 60_000, sweepIntervalMs: 0 }),
      cache: new ArtifactStore({ maxTotalBytes: 64, maxItemBytes: 32, ttlMs: 60_000, sweepIntervalMs: 0 }),
      cacheMaxItemBytes: 256,
      onCacheWarning: warnSpy,
    });
    const med = await largerThanCacheItemMax.put({
      data: Buffer.alloc(64, 9),
      filename: 'med.bin',
      mimeType: 'application/octet-stream',
      ownerKeyHash: owner,
    });
    expect(await largerThanCacheItemMax.get(med.artifact_id, owner)).toBeDefined();
    expect(warnSpy).not.toHaveBeenCalled();

    await largerThanCacheItemMax.close();
    await hybrid.close();
  });
});

describe('multi-replica HTTP integration', () => {
  it('shares artifacts across two replicas with shared HMAC secret, supports key rotation, and exposes /ready vs /health', async () => {
    const sharedStore = new ArtifactStore({
      maxTotalBytes: 1024 * 1024,
      maxItemBytes: 512 * 1024,
      ttlMs: 60_000,
      sweepIntervalMs: 0,
    });

    const replicaA = await startHttpServer({
      config: loadConfig({}),
      httpConfig: loadHttpConfig({
        MCP_HTTP_PORT: '0',
        MCP_HTTP_ARTIFACT_HMAC_SECRET: SHARED_SECRET_V1,
      }),
      artifactStore: sharedStore,
    });
    const replicaB = await startHttpServer({
      config: loadConfig({}),
      httpConfig: loadHttpConfig({
        MCP_HTTP_PORT: '0',
        MCP_HTTP_ARTIFACT_HMAC_SECRET: SHARED_SECRET_V2,
        MCP_HTTP_ARTIFACT_HMAC_SECRET_PREVIOUS: SHARED_SECRET_V1,
      }),
      artifactStore: sharedStore,
    });

    try {
      // Upload on Replica A (secret V1)
      const uploadRes = await fetch(`${replicaA.url}/artifacts`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer sk-multi-user',
          'Content-Type': 'audio/wav',
          'X-Filename': 'hello.wav',
        },
        body: Buffer.from('RIFF-multi-replica-wav'),
      });
      expect(uploadRes.status).toBe(201);
      const uploaded = (await uploadRes.json()) as { artifact_id: string };

      // Download on Replica B (secret V2 + previous V1) succeeds!
      const downloadRes = await fetch(`${replicaB.url}/artifacts/${uploaded.artifact_id}`, {
        headers: { Authorization: 'Bearer sk-multi-user' },
      });
      expect(downloadRes.status).toBe(200);
      expect(Buffer.from(await downloadRes.arrayBuffer()).toString()).toBe('RIFF-multi-replica-wav');

      // Different API key on Replica B still gets 404.
      const forbiddenRes = await fetch(`${replicaB.url}/artifacts/${uploaded.artifact_id}`, {
        headers: { Authorization: 'Bearer sk-other-user' },
      });
      expect(forbiddenRes.status).toBe(404);

      // /health and /ready both return 200 when backend is healthy.
      expect((await fetch(`http://127.0.0.1:${replicaB.port}/health`)).status).toBe(200);
      const readyOk = await fetch(`http://127.0.0.1:${replicaB.port}/ready`);
      expect(readyOk.status).toBe(200);
      expect((await readyOk.json()).status).toBe('ready');

      // Simulate backend outage: /health stays 200, /ready returns 503, GET artifact returns 503 (never 404!).
      vi.spyOn(sharedStore, 'ping').mockRejectedValueOnce(
        new ArtifactBackendError('redis', 'ping', 'connection lost'),
      );
      vi.spyOn(sharedStore, 'get').mockRejectedValueOnce(
        new ArtifactBackendError('redis', 'get', 'connection lost'),
      );
      expect((await fetch(`http://127.0.0.1:${replicaB.port}/health`)).status).toBe(200);
      expect((await fetch(`http://127.0.0.1:${replicaB.port}/ready`)).status).toBe(503);
      const outageRes = await fetch(`${replicaB.url}/artifacts/${uploaded.artifact_id}`, {
        headers: { Authorization: 'Bearer sk-multi-user' },
      });
      expect(outageRes.status).toBe(503);
    } finally {
      await Promise.all([replicaA.close(), replicaB.close()]);
      await sharedStore.close();
    }
  });
});
