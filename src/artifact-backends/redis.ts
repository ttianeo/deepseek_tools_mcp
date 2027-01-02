// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import {
  DEFAULT_HTTP_ARTIFACT_CHUNK_BYTES,
  DEFAULT_HTTP_REDIS_KEY_PREFIX,
  MAX_TIMEOUT_MS,
} from '../config.js';
import { sanitizeFilename } from '../utils/validation.js';
import {
  ArtifactBackendError,
  computeMaxOwnerBytes,
  generateArtifactId,
  isValidArtifactId,
  matchesAnyOwnerHash,
  normalizeArtifactMimeType,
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
const MAX_EXPIRED_PURGE_BATCH = 200;

/**
 * Minimal subset of ioredis used by RedisArtifactBackend (simplifies mocking in unit tests).
 */
export interface RedisPipelineLike {
  set(key: string, value: Buffer, pxToken: 'PX', ttlMs: number): unknown;
  getBuffer(key: string): unknown;
  unlink(...keys: string[]): unknown;
  exec(): Promise<Array<[Error | null, unknown]> | null>;
}

export interface RedisClientLike {
  status?: string;
  pipeline(): RedisPipelineLike;
  hgetall(key: string): Promise<Record<string, string>>;
  get(key: string): Promise<string | null>;
  zcard(key: string): Promise<number>;
  eval(script: string, numkeys: number, ...args: Array<string | number>): Promise<unknown>;
  unlink(...keys: string[]): Promise<number>;
  ping(): Promise<string>;
  quit(): Promise<unknown>;
  disconnect?(): void;
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface RedisArtifactBackendOptions {
  redisUrl?: string;
  client?: RedisClientLike;
  keyPrefix?: string;
  maxTotalBytes: number;
  maxItemBytes: number;
  maxOwnerBytes?: number;
  ttlMs: number;
  chunkBytes?: number;
  pingTimeoutMs?: number;
  now?: () => number;
  onError?: (error: Error) => void;
}

/**
 * Atomic Lua script to:
 *   1. Purge expired entries from exp ZSET (bounded batch) and reclaim counters.
 *   2. Enforce per-owner byte cap (FIFO evict owner's oldest via UNLINK).
 *   3. Enforce global byte cap (prefer owner's oldest, then global oldest via UNLINK).
 *   4. Store metadata hash, refresh chunk TTLs, update ZSET indexes & byte counters.
 *
 * KEYS:
 *   1 = idx:global (ZSET, score = createdAtMs, member = id|bytes|ownerHash)
 *   2 = idx:exp    (ZSET, score = expiresAtMs, member = id|bytes|ownerHash)
 *   3 = bytes:total
 *   4 = idx:owner:{ownerHash} (ZSET, score = createdAtMs, member = id|bytes)
 *   5 = bytes:owner:{ownerHash}
 *   6 = meta:{id}
 *
 * ARGV:
 *   1 = prefix (with hash tag, e.g. "{deepseek-mcp:art:}")
 *   2 = id
 *   3 = ownerHash
 *   4 = filename
 *   5 = mimeType
 *   6 = byteLength
 *   7 = chunkCount
 *   8 = createdAtMs
 *   9 = expiresAtMs
 *   10 = ttlMs
 *   11 = nowMs
 *   12 = maxOwnerBytes
 *   13 = maxTotalBytes
 *   14 = maxPurgeBatch
 */
const PUT_LUA_SCRIPT = `
local prefix = ARGV[1]
local id = ARGV[2]
local ownerHash = ARGV[3]
local filename = ARGV[4]
local mimeType = ARGV[5]
local byteLength = tonumber(ARGV[6])
local chunkCount = tonumber(ARGV[7])
local createdAtMs = tonumber(ARGV[8])
local expiresAtMs = tonumber(ARGV[9])
local ttlMs = tonumber(ARGV[10])
local nowMs = tonumber(ARGV[11])
local maxOwnerBytes = tonumber(ARGV[12])
local maxTotalBytes = tonumber(ARGV[13])
local maxPurgeBatch = tonumber(ARGV[14])

local idxGlobal = KEYS[1]
local idxExp = KEYS[2]
local bytesTotalKey = KEYS[3]
local idxOwner = KEYS[4]
local bytesOwnerKey = KEYS[5]
local metaKey = KEYS[6]

local function parseGlobalMember(member)
  local p1 = string.find(member, '|', 1, true)
  if not p1 then return nil, nil, nil end
  local p2 = string.find(member, '|', p1 + 1, true)
  if not p2 then return nil, nil, nil end
  local mid = string.sub(member, 1, p1 - 1)
  local mbytes = tonumber(string.sub(member, p1 + 1, p2 - 1)) or 0
  local mowner = string.sub(member, p2 + 1)
  return mid, mbytes, mowner
end

local function parseOwnerMember(member)
  local p1 = string.find(member, '|', 1, true)
  if not p1 then return nil, nil end
  local mid = string.sub(member, 1, p1 - 1)
  local mbytes = tonumber(string.sub(member, p1 + 1)) or 0
  return mid, mbytes
end

local function unlinkArtifact(targetId, targetChunkCount)
  redis.call('UNLINK', prefix .. 'meta:' .. targetId)
  if targetChunkCount and targetChunkCount > 0 then
    for i = 0, targetChunkCount - 1 do
      redis.call('UNLINK', prefix .. 'chunk:' .. targetId .. ':' .. tostring(i))
    end
  end
end

local function adjustBytes(key, delta)
  local cur = tonumber(redis.call('GET', key)) or 0
  local nextVal = cur + delta
  if nextVal <= 0 then
    redis.call('DEL', key)
    return 0
  end
  redis.call('SET', key, tostring(nextVal))
  return nextVal
end

local function removeMember(mid, mbytes, mowner, mchunks)
  local globalMember = mid .. '|' .. tostring(mbytes) .. '|' .. mowner
  local ownerMember = mid .. '|' .. tostring(mbytes)
  local removed = redis.call('ZREM', idxGlobal, globalMember)
  redis.call('ZREM', idxExp, globalMember)
  redis.call('ZREM', prefix .. 'idx:owner:' .. mowner, ownerMember)
  if removed > 0 then
    adjustBytes(bytesTotalKey, -mbytes)
    adjustBytes(prefix .. 'bytes:owner:' .. mowner, -mbytes)
  end
  unlinkArtifact(mid, mchunks)
end

-- 1. Purge expired entries in bounded batch
local expired = redis.call('ZRANGEBYSCORE', idxExp, '-inf', nowMs, 'LIMIT', 0, maxPurgeBatch)
for _, member in ipairs(expired) do
  local mid, mbytes, mowner = parseGlobalMember(member)
  if mid and mowner then
    local mchunks = tonumber(redis.call('HGET', prefix .. 'meta:' .. mid, 'chunk_count')) or 0
    removeMember(mid, mbytes, mowner, mchunks)
  else
    redis.call('ZREM', idxExp, member)
  end
end

-- 2. Replace existing metadata if id already existed (e.g. hybrid backfill).
-- Do NOT unlink metaKey (about to be overwritten) or chunks 0..chunkCount-1
-- (just uploaded in the staging pipeline); unlink only stale trailing chunks.
local existingOwner = redis.call('HGET', metaKey, 'owner_hash')
if existingOwner then
  local existingBytes = tonumber(redis.call('HGET', metaKey, 'byte_length')) or 0
  local existingChunks = tonumber(redis.call('HGET', metaKey, 'chunk_count')) or 0
  local existingGlobalMember = id .. '|' .. tostring(existingBytes) .. '|' .. existingOwner
  local existingOwnerMember = id .. '|' .. tostring(existingBytes)
  local removedExisting = redis.call('ZREM', idxGlobal, existingGlobalMember)
  redis.call('ZREM', idxExp, existingGlobalMember)
  redis.call('ZREM', prefix .. 'idx:owner:' .. existingOwner, existingOwnerMember)
  if removedExisting > 0 then
    adjustBytes(bytesTotalKey, -existingBytes)
    adjustBytes(prefix .. 'bytes:owner:' .. existingOwner, -existingBytes)
  end
  if existingChunks > chunkCount then
    for i = chunkCount, existingChunks - 1 do
      redis.call('UNLINK', prefix .. 'chunk:' .. id .. ':' .. tostring(i))
    end
  end
end

-- 3. Enforce per-owner byte cap (evict owner's oldest first)
local function evictOldestOwner()
  local items = redis.call('ZRANGE', idxOwner, 0, 0)
  if #items == 0 then return false end
  local mid, mbytes = parseOwnerMember(items[1])
  if not mid then
    redis.call('ZREM', idxOwner, items[1])
    return true
  end
  local mchunks = tonumber(redis.call('HGET', prefix .. 'meta:' .. mid, 'chunk_count')) or 0
  removeMember(mid, mbytes, ownerHash, mchunks)
  return true
end

local function evictOldestGlobal()
  local items = redis.call('ZRANGE', idxGlobal, 0, 0)
  if #items == 0 then return false end
  local mid, mbytes, mowner = parseGlobalMember(items[1])
  if not mid or not mowner then
    redis.call('ZREM', idxGlobal, items[1])
    return true
  end
  local mchunks = tonumber(redis.call('HGET', prefix .. 'meta:' .. mid, 'chunk_count')) or 0
  removeMember(mid, mbytes, mowner, mchunks)
  return true
end

while (tonumber(redis.call('GET', bytesOwnerKey)) or 0) + byteLength > maxOwnerBytes do
  if not evictOldestOwner() then break end
end

-- 4. Enforce global byte cap (prefer owner's oldest before global oldest)
while (tonumber(redis.call('GET', bytesTotalKey)) or 0) + byteLength > maxTotalBytes do
  if not evictOldestOwner() then
    if not evictOldestGlobal() then break end
  end
end

-- 5. Store metadata and update chunk TTLs + indexes + counters
redis.call('HSET', metaKey,
  'filename', filename,
  'mime_type', mimeType,
  'byte_length', tostring(byteLength),
  'chunk_count', tostring(chunkCount),
  'owner_hash', ownerHash,
  'created_at_ms', tostring(createdAtMs),
  'expires_at_ms', tostring(expiresAtMs)
)
redis.call('PEXPIRE', metaKey, ttlMs)
for i = 0, chunkCount - 1 do
  redis.call('PEXPIRE', prefix .. 'chunk:' .. id .. ':' .. tostring(i), ttlMs)
end

local gMember = id .. '|' .. tostring(byteLength) .. '|' .. ownerHash
local oMember = id .. '|' .. tostring(byteLength)
redis.call('ZADD', idxGlobal, createdAtMs, gMember)
redis.call('ZADD', idxExp, expiresAtMs, gMember)
redis.call('ZADD', idxOwner, createdAtMs, oMember)
adjustBytes(bytesTotalKey, byteLength)
adjustBytes(bytesOwnerKey, byteLength)
return 1
`;

/**
 * Atomic Lua script to delete an artifact only if its stored owner_hash matches
 * one of the caller's candidate hashes.
 *
 * KEYS:
 *   1 = idx:global
 *   2 = idx:exp
 *   3 = bytes:total
 *   4 = meta:{id}
 *
 * ARGV:
 *   1 = prefix (with hash tag)
 *   2 = id
 *   3..N = candidate owner hashes
 */
const DELETE_LUA_SCRIPT = `
local prefix = ARGV[1]
local id = ARGV[2]
local idxGlobal = KEYS[1]
local idxExp = KEYS[2]
local bytesTotalKey = KEYS[3]
local metaKey = KEYS[4]

local storedOwner = redis.call('HGET', metaKey, 'owner_hash')
if not storedOwner then
  return 0
end

local matched = false
for i = 3, #ARGV do
  if ARGV[i] == storedOwner then
    matched = true
    break
  end
end
if not matched then
  return 0
end

local mbytes = tonumber(redis.call('HGET', metaKey, 'byte_length')) or 0
local mchunks = tonumber(redis.call('HGET', metaKey, 'chunk_count')) or 0

local globalMember = id .. '|' .. tostring(mbytes) .. '|' .. storedOwner
local ownerMember = id .. '|' .. tostring(mbytes)
local removed = redis.call('ZREM', idxGlobal, globalMember)
redis.call('ZREM', idxExp, globalMember)
redis.call('ZREM', prefix .. 'idx:owner:' .. storedOwner, ownerMember)

if removed > 0 then
  local totalCur = tonumber(redis.call('GET', bytesTotalKey)) or 0
  local totalNext = totalCur - mbytes
  if totalNext <= 0 then
    redis.call('DEL', bytesTotalKey)
  else
    redis.call('SET', bytesTotalKey, tostring(totalNext))
  end

  local ownerKey = prefix .. 'bytes:owner:' .. storedOwner
  local ownerCur = tonumber(redis.call('GET', ownerKey)) or 0
  local ownerNext = ownerCur - mbytes
  if ownerNext <= 0 then
    redis.call('DEL', ownerKey)
  else
    redis.call('SET', ownerKey, tostring(ownerNext))
  end
end

redis.call('UNLINK', metaKey)
for i = 0, mchunks - 1 do
  redis.call('UNLINK', prefix .. 'chunk:' .. id .. ':' .. tostring(i))
end
return 1
`;

function buildHashTaggedPrefix(rawPrefix: string): string {
  const cleaned = rawPrefix.trim() || DEFAULT_HTTP_REDIS_KEY_PREFIX;
  const openIdx = cleaned.indexOf('{');
  if (openIdx >= 0) {
    const closeIdx = cleaned.indexOf('}', openIdx + 1);
    if (closeIdx > openIdx + 1) {
      return cleaned;
    }
  }
  const stripped = cleaned.replace(/[{}]/g, '') || DEFAULT_HTTP_REDIS_KEY_PREFIX;
  return `{${stripped}}`;
}

async function createDefaultRedisClient(
  redisUrl: string,
  onError?: (error: Error) => void,
): Promise<RedisClientLike> {
  let RedisCtor: new (url: string, options: Record<string, unknown>) => RedisClientLike;
  try {
    const mod = (await import('ioredis')) as unknown as {
      default?: new (url: string, options: Record<string, unknown>) => RedisClientLike;
      Redis?: new (url: string, options: Record<string, unknown>) => RedisClientLike;
    };
    const resolved = mod.default ?? mod.Redis;
    if (!resolved) {
      throw new Error('ioredis export not found');
    }
    RedisCtor = resolved;
  } catch (error) {
    throw new Error(
      'Optional dependency "ioredis" is not installed. Run "npm install ioredis" to use MCP_HTTP_ARTIFACT_STORE="redis" or "hybrid".',
      { cause: error },
    );
  }

  const client = new RedisCtor(redisUrl, {
    lazyConnect: false,
    maxRetriesPerRequest: 2,
    enableReadyCheck: true,
    enableOfflineQueue: false,
  });
  client.on?.('error', (err) => {
    const errorObj = err instanceof Error ? err : new Error(String(err));
    onError?.(errorObj);
  });
  return client;
}

/**
 * Redis-backed distributed artifact store with binary chunking, native TTL,
 * hash-tagged Redis Cluster compatibility, and atomic Lua quota/eviction.
 */
export class RedisArtifactBackend implements ArtifactBackend {
  readonly kind = 'redis' as const;
  private readonly redisUrl?: string;
  private client?: RedisClientLike;
  private readonly ownsClient: boolean;
  private readonly prefix: string;
  private readonly maxTotalBytes: number;
  private readonly maxItemBytes: number;
  private readonly maxOwnerBytes: number;
  private readonly ttlMs: number;
  private readonly chunkBytes: number;
  private readonly pingTimeoutMs: number;
  private readonly now: () => number;
  private readonly onError?: (error: Error) => void;
  private closed = false;

  constructor(options: RedisArtifactBackendOptions) {
    validateCommonBackendOptions(options);
    if (!options.client && !options.redisUrl) {
      throw new Error('RedisArtifactBackend requires either redisUrl or client.');
    }
    this.redisUrl = options.redisUrl;
    this.client = options.client;
    this.ownsClient = options.client === undefined;
    this.prefix = buildHashTaggedPrefix(options.keyPrefix ?? DEFAULT_HTTP_REDIS_KEY_PREFIX);
    this.maxTotalBytes = options.maxTotalBytes;
    this.maxItemBytes = options.maxItemBytes;
    this.maxOwnerBytes = computeMaxOwnerBytes(
      options.maxTotalBytes,
      options.maxItemBytes,
      options.maxOwnerBytes,
    );
    this.ttlMs = options.ttlMs;
    this.chunkBytes = options.chunkBytes ?? DEFAULT_HTTP_ARTIFACT_CHUNK_BYTES;
    this.pingTimeoutMs = options.pingTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
    this.onError = options.onError;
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

  private get idxGlobalKey(): string {
    return `${this.prefix}idx:global`;
  }

  private get idxExpKey(): string {
    return `${this.prefix}idx:exp`;
  }

  private get bytesTotalKey(): string {
    return `${this.prefix}bytes:total`;
  }

  private idxOwnerKey(ownerHash: string): string {
    return `${this.prefix}idx:owner:${ownerHash}`;
  }

  private bytesOwnerKey(ownerHash: string): string {
    return `${this.prefix}bytes:owner:${ownerHash}`;
  }

  private metaKey(id: string): string {
    return `${this.prefix}meta:${id}`;
  }

  private chunkKey(id: string, index: number): string {
    return `${this.prefix}chunk:${id}:${index}`;
  }

  private async ensureClient(): Promise<RedisClientLike> {
    if (this.closed) {
      throw new ArtifactBackendError('redis', 'connect', 'RedisArtifactBackend is closed.');
    }
    if (!this.client) {
      this.client = await createDefaultRedisClient(this.redisUrl!, this.onError);
    }
    return this.client;
  }

  async init(): Promise<void> {
    const client = await this.ensureClient();
    await withTimeout(client.ping(), this.pingTimeoutMs, 'Redis ping');
  }

  async put(input: PutArtifactInput): Promise<ArtifactMetadata> {
    validatePutPayload(input, this.getMaxItemBytes());
    const safeFilename = sanitizeFilename(input.filename, 'filename');
    const mimeType = normalizeArtifactMimeType(input.mimeType);
    const nowMs = this.now();
    const createdAtMs = input.createdAtMs ?? nowMs;
    const expiresAtMs = input.expiresAtMs ?? createdAtMs + this.ttlMs;
    const effectiveTtlMs = Math.min(MAX_TIMEOUT_MS, Math.max(1, Math.floor(expiresAtMs - nowMs)));
    const id = input.id ?? generateArtifactId();
    const chunks = splitBufferIntoChunks(input.data, this.chunkBytes);
    const chunkKeys = chunks.map((_, i) => this.chunkKey(id, i));

    try {
      const client = await this.ensureClient();

      // Upload chunks with temporary independent TTL before committing metadata atomically.
      const stagingTtlMs = Math.min(MAX_TIMEOUT_MS, Math.max(effectiveTtlMs, 30_000));
      const pipeline = client.pipeline();
      for (let i = 0; i < chunks.length; i += 1) {
        pipeline.set(chunkKeys[i]!, chunks[i]!, 'PX', stagingTtlMs);
      }
      const results = await pipeline.exec();
      if (!results) {
        throw new Error('Redis pipeline execution returned null.');
      }
      for (const [err] of results) {
        if (err) {
          throw err;
        }
      }

      try {
        await client.eval(
          PUT_LUA_SCRIPT,
          6,
          this.idxGlobalKey,
          this.idxExpKey,
          this.bytesTotalKey,
          this.idxOwnerKey(input.ownerKeyHash),
          this.bytesOwnerKey(input.ownerKeyHash),
          this.metaKey(id),
          this.prefix,
          id,
          input.ownerKeyHash,
          safeFilename,
          mimeType,
          input.data.byteLength,
          chunks.length,
          createdAtMs,
          expiresAtMs,
          effectiveTtlMs,
          nowMs,
          this.maxOwnerBytes,
          this.maxTotalBytes,
          MAX_EXPIRED_PURGE_BATCH,
        );
      } catch (commitError) {
        // Best-effort cleanup of orphan chunks if atomic commit failed.
        await client.unlink(...chunkKeys).catch(() => {});
        throw commitError;
      }

      return {
        artifact_id: id,
        filename: safeFilename,
        mime_type: mimeType,
        byte_length: input.data.byteLength,
        created_at: Math.floor(createdAtMs / 1000),
        expires_at: Math.floor(expiresAtMs / 1000),
      };
    } catch (error) {
      if (error instanceof ArtifactBackendError) {
        throw error;
      }
      throw new ArtifactBackendError(
        'redis',
        'put',
        error instanceof Error ? error.message : String(error),
        error,
      );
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
      const client = await this.ensureClient();
      const meta = await client.hgetall(this.metaKey(trimmed));
      if (!meta || !meta.owner_hash) {
        return undefined;
      }

      const expiresAt = Number(meta.expires_at_ms);
      if (!Number.isFinite(expiresAt) || expiresAt <= this.now()) {
        return undefined;
      }

      if (!matchesAnyOwnerHash(meta.owner_hash, ownerKeyHashes)) {
        return undefined;
      }

      const chunkCount = Number(meta.chunk_count);
      const expectedBytes = Number(meta.byte_length);
      if (
        !Number.isSafeInteger(chunkCount) ||
        chunkCount < 1 ||
        !Number.isSafeInteger(expectedBytes) ||
        expectedBytes < 1 ||
        chunkCount > expectedBytes
      ) {
        return undefined;
      }

      const pipeline = client.pipeline();
      for (let i = 0; i < chunkCount; i += 1) {
        pipeline.getBuffer(this.chunkKey(trimmed, i));
      }
      const results = await pipeline.exec();
      if (!results || results.length !== chunkCount) {
        return undefined;
      }

      const buffers: Buffer[] = [];
      let total = 0;
      for (const [err, value] of results) {
        if (err) {
          throw err;
        }
        if (value === null || value === undefined) {
          return undefined;
        }
        const buf = Buffer.isBuffer(value) ? value : Buffer.from(value as Uint8Array);
        buffers.push(buf);
        total += buf.byteLength;
      }
      if (total !== expectedBytes) {
        return undefined;
      }

      const data = buffers.length === 1 ? buffers[0]! : Buffer.concat(buffers, total);
      return {
        id: trimmed,
        data,
        filename: meta.filename || 'download.bin',
        mimeType: meta.mime_type || 'application/octet-stream',
        ownerKeyHash: meta.owner_hash,
        createdAt: Number(meta.created_at_ms) || 0,
        expiresAt,
      };
    } catch (error) {
      if (error instanceof ArtifactBackendError) {
        throw error;
      }
      throw new ArtifactBackendError(
        'redis',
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
    const candidates = typeof ownerKeyHashes === 'string' ? [ownerKeyHashes] : [...ownerKeyHashes];
    const nonEmpty = candidates.filter((c) => c.length > 0);
    if (nonEmpty.length === 0) {
      return false;
    }

    try {
      const client = await this.ensureClient();
      const deleted = await client.eval(
        DELETE_LUA_SCRIPT,
        4,
        this.idxGlobalKey,
        this.idxExpKey,
        this.bytesTotalKey,
        this.metaKey(trimmed),
        this.prefix,
        trimmed,
        ...nonEmpty,
      );
      return Number(deleted) > 0;
    } catch (error) {
      if (error instanceof ArtifactBackendError) {
        throw error;
      }
      throw new ArtifactBackendError(
        'redis',
        'delete',
        error instanceof Error ? error.message : String(error),
        error,
      );
    }
  }

  async stats(): Promise<ArtifactStats> {
    try {
      const client = await this.ensureClient();
      const [count, rawBytes] = await Promise.all([
        client.zcard(this.idxGlobalKey),
        client.get(this.bytesTotalKey),
      ]);
      const parsedBytes = rawBytes ? Number(rawBytes) : 0;
      return {
        count: Number.isFinite(count) ? count : 0,
        totalBytes: Number.isFinite(parsedBytes) && parsedBytes > 0 ? parsedBytes : 0,
        maxTotalBytes: this.maxTotalBytes,
      };
    } catch (error) {
      if (error instanceof ArtifactBackendError) {
        throw error;
      }
      throw new ArtifactBackendError(
        'redis',
        'stats',
        error instanceof Error ? error.message : String(error),
        error,
      );
    }
  }

  async ping(): Promise<void> {
    try {
      const client = await this.ensureClient();
      const res = await withTimeout(client.ping(), this.pingTimeoutMs, 'Redis ping');
      if (String(res).toUpperCase() !== 'PONG') {
        throw new Error(`Unexpected Redis PING response: ${String(res)}`);
      }
    } catch (error) {
      if (error instanceof ArtifactBackendError) {
        throw error;
      }
      throw new ArtifactBackendError(
        'redis',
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
    const client = this.client;
    if (!client || !this.ownsClient) {
      return;
    }
    try {
      await withTimeout(client.quit(), 3_000, 'Redis quit');
    } catch {
      client.disconnect?.();
    }
  }
}
