import crypto from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ArtifactStore,
  createOwnerHasher,
  hashOwnerApiKey,
  isValidArtifactId,
} from '../src/artifacts.js';

const openStores: ArtifactStore[] = [];

function trackStore(store: ArtifactStore): ArtifactStore {
  openStores.push(store);
  return store;
}

afterEach(async () => {
  while (openStores.length > 0) {
    await openStores.pop()?.close();
  }
});

describe('createOwnerHasher', () => {
  it('produces identical hashes across instances with the same shared secret and supports key rotation', () => {
    const secretV1 = 'v1-shared-secret-must-be-at-least-32-bytes-long!!';
    const secretV2 = 'v2-shared-secret-must-be-at-least-32-bytes-long!!';

    const replicaA = createOwnerHasher({ secret: secretV1 });
    const replicaB = createOwnerHasher({ secret: secretV1 });
    expect(replicaA.hashPrimary('sk-tenant-x')).toBe(replicaB.hashPrimary('sk-tenant-x'));
    expect(replicaA.hashCandidates('sk-tenant-x')).toHaveLength(1);

    const rotated = createOwnerHasher({ secret: secretV2, previousSecret: secretV1 });
    expect(rotated.hashPrimary('sk-tenant-x')).not.toBe(replicaA.hashPrimary('sk-tenant-x'));
    expect(rotated.hashCandidates('sk-tenant-x')).toEqual([
      rotated.hashPrimary('sk-tenant-x'),
      replicaA.hashPrimary('sk-tenant-x'),
    ]);
  });
});

describe('ArtifactStore', () => {
  it('uses deterministic per-process keyed HMAC-SHA256 for owner hashing', () => {
    const rawKey = 'sk-user-a';
    const hash1 = hashOwnerApiKey(rawKey);
    const hash2 = hashOwnerApiKey(rawKey);
    const unsaltedSha256 = crypto.createHash('sha256').update(rawKey, 'utf8').digest('hex');

    expect(hash1).toBe(hash2);
    expect(hash1).toMatch(/^[0-9a-f]{64}$/);
    expect(hash1).not.toBe(unsaltedSha256);
  });

  it('stores, isolates by owner key hash, and deletes artifacts in memory', async () => {
    const ownerA = hashOwnerApiKey('sk-user-a');
    const ownerB = hashOwnerApiKey('sk-user-b');
    expect(ownerA).not.toBe(ownerB);
    expect(ownerA).toMatch(/^[0-9a-f]{64}$/);

    const store = trackStore(
      new ArtifactStore({
        maxTotalBytes: 1024,
        maxItemBytes: 512,
        ttlMs: 60_000,
        sweepIntervalMs: 0,
      }),
    );

    const payload = Buffer.from('hello-wav-bytes');
    const meta = await store.put({
      data: payload,
      filename: 'clip.wav',
      mimeType: 'audio/wav',
      ownerKeyHash: ownerA,
    });

    expect(isValidArtifactId(meta.artifact_id)).toBe(true);
    expect(meta.filename).toBe('clip.wav');
    expect(meta.mime_type).toBe('audio/wav');
    expect(meta.byte_length).toBe(payload.byteLength);
    expect(meta.expires_at).toBeGreaterThan(meta.created_at);

    // Owner A can read it; Owner B gets undefined (never leaks existence).
    const readA = await store.get(meta.artifact_id, ownerA);
    expect(readA?.data.equals(payload)).toBe(true);
    expect(await store.get(meta.artifact_id, ownerB)).toBeUndefined();
    expect(await store.get('not-a-valid-id', ownerA)).toBeUndefined();

    // Candidate array matching (rotation window) works.
    expect((await store.get(meta.artifact_id, [ownerB, ownerA]))?.data.equals(payload)).toBe(true);

    // Owner B cannot delete Owner A's artifact; Owner A can.
    expect(await store.delete(meta.artifact_id, ownerB)).toBe(false);
    expect(await store.delete(meta.artifact_id, ownerA)).toBe(true);
    expect(await store.get(meta.artifact_id, ownerA)).toBeUndefined();
    expect((await store.stats()).totalBytes).toBe(0);
  });

  it('enforces TTL expiration and FIFO eviction under maxTotalBytes', async () => {
    let nowMs = 1_000_000;
    const owner = hashOwnerApiKey('sk-owner');
    const store = trackStore(
      new ArtifactStore({
        maxTotalBytes: 100,
        maxItemBytes: 60,
        maxOwnerBytes: 100,
        ttlMs: 10_000,
        sweepIntervalMs: 0,
        now: () => nowMs,
      }),
    );

    const a = await store.put({
      data: Buffer.alloc(50, 1),
      filename: 'a.bin',
      mimeType: 'application/octet-stream',
      ownerKeyHash: owner,
    });
    const b = await store.put({
      data: Buffer.alloc(50, 2),
      filename: 'b.bin',
      mimeType: 'application/octet-stream',
      ownerKeyHash: owner,
    });
    expect(await store.stats()).toEqual({ count: 2, totalBytes: 100, maxTotalBytes: 100 });

    // Adding c (40 bytes) must evict oldest entry a.
    const c = await store.put({
      data: Buffer.alloc(40, 3),
      filename: 'c.bin',
      mimeType: 'application/octet-stream',
      ownerKeyHash: owner,
    });
    expect(await store.get(a.artifact_id, owner)).toBeUndefined();
    expect(await store.get(b.artifact_id, owner)).toBeDefined();
    expect(await store.get(c.artifact_id, owner)).toBeDefined();
    expect((await store.stats()).totalBytes).toBe(90);

    // Advance past TTL -> entries expire lazily and via purgeExpired.
    nowMs += 10_001;
    expect(await store.get(b.artifact_id, owner)).toBeUndefined();
    expect(store.purgeExpired()).toBe(1);
    expect(await store.stats()).toEqual({ count: 0, totalBytes: 0, maxTotalBytes: 100 });
  });

  it('prefers evicting the requesting owner own entries before other owners and enforces maxOwnerBytes', async () => {
    const ownerA = hashOwnerApiKey('sk-tenant-a');
    const ownerB = hashOwnerApiKey('sk-tenant-b');

    // Case 1: Explicit maxOwnerBytes (= maxTotalBytes), owner-first eviction protects Tenant A
    const sharedStore = trackStore(
      new ArtifactStore({
        maxTotalBytes: 100,
        maxItemBytes: 60,
        maxOwnerBytes: 100,
        ttlMs: 60_000,
        sweepIntervalMs: 0,
      }),
    );

    const a1 = await sharedStore.put({
      data: Buffer.alloc(50, 1),
      filename: 'a1.bin',
      mimeType: 'application/octet-stream',
      ownerKeyHash: ownerA,
    });
    const b1 = await sharedStore.put({
      data: Buffer.alloc(40, 2),
      filename: 'b1.bin',
      mimeType: 'application/octet-stream',
      ownerKeyHash: ownerB,
    });
    // Tenant B adds 30 bytes (total would be 120 > 100). B's own b1 must be evicted before A's older a1!
    const b2 = await sharedStore.put({
      data: Buffer.alloc(30, 3),
      filename: 'b2.bin',
      mimeType: 'application/octet-stream',
      ownerKeyHash: ownerB,
    });
    expect(await sharedStore.get(a1.artifact_id, ownerA)).toBeDefined();
    expect(await sharedStore.get(b1.artifact_id, ownerB)).toBeUndefined();
    expect(await sharedStore.get(b2.artifact_id, ownerB)).toBeDefined();
    expect((await sharedStore.stats()).totalBytes).toBe(80);

    // Case 2: Explicit per-owner quota (maxOwnerBytes < maxTotalBytes)
    const quotaStore = trackStore(
      new ArtifactStore({
        maxTotalBytes: 200,
        maxItemBytes: 100,
        maxOwnerBytes: 60,
        ttlMs: 60_000,
        sweepIntervalMs: 0,
      }),
    );
    expect(quotaStore.getMaxOwnerBytes()).toBe(60);
    expect(quotaStore.getMaxItemBytes()).toBe(60);

    const qa1 = await quotaStore.put({
      data: Buffer.alloc(50, 1),
      filename: 'qa1.bin',
      mimeType: 'application/octet-stream',
      ownerKeyHash: ownerA,
    });
    const qb1 = await quotaStore.put({
      data: Buffer.alloc(40, 2),
      filename: 'qb1.bin',
      mimeType: 'application/octet-stream',
      ownerKeyHash: ownerB,
    });
    // Owner B adding 30 bytes exceeds owner quota (40+30=70 > 60), evicting qb1 even though global total (120) < 200.
    const qb2 = await quotaStore.put({
      data: Buffer.alloc(30, 3),
      filename: 'qb2.bin',
      mimeType: 'application/octet-stream',
      ownerKeyHash: ownerB,
    });
    expect(await quotaStore.get(qa1.artifact_id, ownerA)).toBeDefined();
    expect(await quotaStore.get(qb1.artifact_id, ownerB)).toBeUndefined();
    expect(await quotaStore.get(qb2.artifact_id, ownerB)).toBeDefined();
    expect((await quotaStore.stats()).totalBytes).toBe(80);

    // Single item exceeding maxOwnerBytes is rejected
    await expect(
      quotaStore.put({
        data: Buffer.alloc(61, 4),
        filename: 'too-big-for-owner.bin',
        mimeType: 'application/octet-stream',
        ownerKeyHash: ownerB,
      }),
    ).rejects.toThrow(/exceeds maximum allowed \(60 bytes\)/i);

    // Case 3: Default maxOwnerBytes caps a single tenant at max(maxItemBytes, floor(maxTotalBytes / 2))
    const defaultQuotaStore = trackStore(
      new ArtifactStore({
        maxTotalBytes: 200,
        maxItemBytes: 40,
        ttlMs: 60_000,
        sweepIntervalMs: 0,
      }),
    );
    expect(defaultQuotaStore.getMaxOwnerBytes()).toBe(100);
    const da1 = await defaultQuotaStore.put({
      data: Buffer.alloc(40, 1),
      filename: 'da1.bin',
      mimeType: 'application/octet-stream',
      ownerKeyHash: ownerA,
    });
    const da2 = await defaultQuotaStore.put({
      data: Buffer.alloc(40, 2),
      filename: 'da2.bin',
      mimeType: 'application/octet-stream',
      ownerKeyHash: ownerA,
    });
    const db1 = await defaultQuotaStore.put({
      data: Buffer.alloc(40, 3),
      filename: 'db1.bin',
      mimeType: 'application/octet-stream',
      ownerKeyHash: ownerB,
    });
    const db2 = await defaultQuotaStore.put({
      data: Buffer.alloc(40, 4),
      filename: 'db2.bin',
      mimeType: 'application/octet-stream',
      ownerKeyHash: ownerB,
    });
    const db3 = await defaultQuotaStore.put({
      data: Buffer.alloc(40, 5),
      filename: 'db3.bin',
      mimeType: 'application/octet-stream',
      ownerKeyHash: ownerB,
    });
    // Owner B is capped at 100 bytes (evicting db1), so Owner A's artifacts remain intact!
    expect(await defaultQuotaStore.get(da1.artifact_id, ownerA)).toBeDefined();
    expect(await defaultQuotaStore.get(da2.artifact_id, ownerA)).toBeDefined();
    expect(await defaultQuotaStore.get(db1.artifact_id, ownerB)).toBeUndefined();
    expect(await defaultQuotaStore.get(db2.artifact_id, ownerB)).toBeDefined();
    expect(await defaultQuotaStore.get(db3.artifact_id, ownerB)).toBeDefined();

    // Still permits a single maxItemBytes upload when maxItemBytes > floor(maxTotalBytes / 2)
    const largeItemDefaultStore = trackStore(
      new ArtifactStore({
        maxTotalBytes: 100,
        maxItemBytes: 80,
        ttlMs: 60_000,
        sweepIntervalMs: 0,
      }),
    );
    expect(largeItemDefaultStore.getMaxOwnerBytes()).toBe(80);
    expect(largeItemDefaultStore.getMaxItemBytes()).toBe(80);
  });

  it('normalizes valid mimeType essences to lowercase and falls back to application/octet-stream on invalid values', async () => {
    const owner = hashOwnerApiKey('sk-mime');
    const store = trackStore(
      new ArtifactStore({
        maxTotalBytes: 1024,
        maxItemBytes: 256,
        ttlMs: 60_000,
        sweepIntervalMs: 0,
      }),
    );

    const upperWithParams = await store.put({
      data: Buffer.from('abc'),
      filename: 'a.png',
      mimeType: '  IMAGE/PNG; charset=utf-8 ',
      ownerKeyHash: owner,
    });
    expect(upperWithParams.mime_type).toBe('image/png');

    const crlfInjected = await store.put({
      data: Buffer.from('abc'),
      filename: 'b.bin',
      mimeType: 'text/plain\r\nX-Injected: evil',
      ownerKeyHash: owner,
    });
    expect(crlfInjected.mime_type).toBe('application/octet-stream');

    const malformed = await store.put({
      data: Buffer.from('abc'),
      filename: 'c.bin',
      mimeType: 'not a valid mime type',
      ownerKeyHash: owner,
    });
    expect(malformed.mime_type).toBe('application/octet-stream');

    const empty = await store.put({
      data: Buffer.from('abc'),
      filename: 'd.bin',
      mimeType: '   ',
      ownerKeyHash: owner,
    });
    expect(empty.mime_type).toBe('application/octet-stream');
  });

  it('rejects empty, oversized, and invalid-filename uploads', async () => {
    const owner = hashOwnerApiKey('sk-owner');
    const store = trackStore(
      new ArtifactStore({
        maxTotalBytes: 100,
        maxItemBytes: 50,
        ttlMs: 10_000,
        sweepIntervalMs: 0,
      }),
    );

    await expect(
      store.put({
        data: Buffer.alloc(0),
        filename: 'empty.bin',
        mimeType: 'application/octet-stream',
        ownerKeyHash: owner,
      }),
    ).rejects.toThrow(/empty/i);

    await expect(
      store.put({
        data: Buffer.alloc(51),
        filename: 'big.bin',
        mimeType: 'application/octet-stream',
        ownerKeyHash: owner,
      }),
    ).rejects.toThrow(/exceeds maximum allowed/i);

    await expect(
      store.put({
        data: Buffer.from('ok'),
        filename: '../escape.bin',
        mimeType: 'application/octet-stream',
        ownerKeyHash: owner,
      }),
    ).rejects.toThrow(/path separators/i);
  });
});
