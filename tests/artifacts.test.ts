import crypto from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { ArtifactStore, hashOwnerApiKey, isValidArtifactId } from '../src/artifacts.js';

const openStores: ArtifactStore[] = [];

function trackStore(store: ArtifactStore): ArtifactStore {
  openStores.push(store);
  return store;
}

afterEach(() => {
  while (openStores.length > 0) {
    openStores.pop()?.close();
  }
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

  it('stores, isolates by owner key hash, and deletes artifacts in memory', () => {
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
    const meta = store.put({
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
    const readA = store.get(meta.artifact_id, ownerA);
    expect(readA?.data.equals(payload)).toBe(true);
    expect(store.get(meta.artifact_id, ownerB)).toBeUndefined();
    expect(store.get('not-a-valid-id', ownerA)).toBeUndefined();

    // Owner B cannot delete Owner A's artifact; Owner A can.
    expect(store.delete(meta.artifact_id, ownerB)).toBe(false);
    expect(store.delete(meta.artifact_id, ownerA)).toBe(true);
    expect(store.get(meta.artifact_id, ownerA)).toBeUndefined();
    expect(store.stats().totalBytes).toBe(0);
  });

  it('enforces TTL expiration and FIFO eviction under maxTotalBytes', () => {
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

    const a = store.put({
      data: Buffer.alloc(50, 1),
      filename: 'a.bin',
      mimeType: 'application/octet-stream',
      ownerKeyHash: owner,
    });
    const b = store.put({
      data: Buffer.alloc(50, 2),
      filename: 'b.bin',
      mimeType: 'application/octet-stream',
      ownerKeyHash: owner,
    });
    expect(store.stats()).toEqual({ count: 2, totalBytes: 100, maxTotalBytes: 100 });

    // Adding c (40 bytes) must evict oldest entry a.
    const c = store.put({
      data: Buffer.alloc(40, 3),
      filename: 'c.bin',
      mimeType: 'application/octet-stream',
      ownerKeyHash: owner,
    });
    expect(store.get(a.artifact_id, owner)).toBeUndefined();
    expect(store.get(b.artifact_id, owner)).toBeDefined();
    expect(store.get(c.artifact_id, owner)).toBeDefined();
    expect(store.stats().totalBytes).toBe(90);

    // Advance past TTL -> entries expire lazily and via purgeExpired.
    nowMs += 10_001;
    expect(store.get(b.artifact_id, owner)).toBeUndefined();
    expect(store.purgeExpired()).toBe(1);
    expect(store.stats()).toEqual({ count: 0, totalBytes: 0, maxTotalBytes: 100 });
  });

  it('prefers evicting the requesting owner own entries before other owners and enforces maxOwnerBytes', () => {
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

    const a1 = sharedStore.put({
      data: Buffer.alloc(50, 1),
      filename: 'a1.bin',
      mimeType: 'application/octet-stream',
      ownerKeyHash: ownerA,
    });
    const b1 = sharedStore.put({
      data: Buffer.alloc(40, 2),
      filename: 'b1.bin',
      mimeType: 'application/octet-stream',
      ownerKeyHash: ownerB,
    });
    // Tenant B adds 30 bytes (total would be 120 > 100). B's own b1 must be evicted before A's older a1!
    const b2 = sharedStore.put({
      data: Buffer.alloc(30, 3),
      filename: 'b2.bin',
      mimeType: 'application/octet-stream',
      ownerKeyHash: ownerB,
    });
    expect(sharedStore.get(a1.artifact_id, ownerA)).toBeDefined();
    expect(sharedStore.get(b1.artifact_id, ownerB)).toBeUndefined();
    expect(sharedStore.get(b2.artifact_id, ownerB)).toBeDefined();
    expect(sharedStore.stats().totalBytes).toBe(80);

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

    const qa1 = quotaStore.put({
      data: Buffer.alloc(50, 1),
      filename: 'qa1.bin',
      mimeType: 'application/octet-stream',
      ownerKeyHash: ownerA,
    });
    const qb1 = quotaStore.put({
      data: Buffer.alloc(40, 2),
      filename: 'qb1.bin',
      mimeType: 'application/octet-stream',
      ownerKeyHash: ownerB,
    });
    // Owner B adding 30 bytes exceeds owner quota (40+30=70 > 60), evicting qb1 even though global total (120) < 200.
    const qb2 = quotaStore.put({
      data: Buffer.alloc(30, 3),
      filename: 'qb2.bin',
      mimeType: 'application/octet-stream',
      ownerKeyHash: ownerB,
    });
    expect(quotaStore.get(qa1.artifact_id, ownerA)).toBeDefined();
    expect(quotaStore.get(qb1.artifact_id, ownerB)).toBeUndefined();
    expect(quotaStore.get(qb2.artifact_id, ownerB)).toBeDefined();
    expect(quotaStore.stats().totalBytes).toBe(80);

    // Single item exceeding maxOwnerBytes is rejected
    expect(() =>
      quotaStore.put({
        data: Buffer.alloc(61, 4),
        filename: 'too-big-for-owner.bin',
        mimeType: 'application/octet-stream',
        ownerKeyHash: ownerB,
      }),
    ).toThrow(/exceeds maximum allowed \(60 bytes\)/i);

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
    const da1 = defaultQuotaStore.put({
      data: Buffer.alloc(40, 1),
      filename: 'da1.bin',
      mimeType: 'application/octet-stream',
      ownerKeyHash: ownerA,
    });
    const da2 = defaultQuotaStore.put({
      data: Buffer.alloc(40, 2),
      filename: 'da2.bin',
      mimeType: 'application/octet-stream',
      ownerKeyHash: ownerA,
    });
    const db1 = defaultQuotaStore.put({
      data: Buffer.alloc(40, 3),
      filename: 'db1.bin',
      mimeType: 'application/octet-stream',
      ownerKeyHash: ownerB,
    });
    const db2 = defaultQuotaStore.put({
      data: Buffer.alloc(40, 4),
      filename: 'db2.bin',
      mimeType: 'application/octet-stream',
      ownerKeyHash: ownerB,
    });
    const db3 = defaultQuotaStore.put({
      data: Buffer.alloc(40, 5),
      filename: 'db3.bin',
      mimeType: 'application/octet-stream',
      ownerKeyHash: ownerB,
    });
    // Owner B is capped at 100 bytes (evicting db1), so Owner A's artifacts remain intact!
    expect(defaultQuotaStore.get(da1.artifact_id, ownerA)).toBeDefined();
    expect(defaultQuotaStore.get(da2.artifact_id, ownerA)).toBeDefined();
    expect(defaultQuotaStore.get(db1.artifact_id, ownerB)).toBeUndefined();
    expect(defaultQuotaStore.get(db2.artifact_id, ownerB)).toBeDefined();
    expect(defaultQuotaStore.get(db3.artifact_id, ownerB)).toBeDefined();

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

  it('normalizes valid mimeType essences to lowercase and falls back to application/octet-stream on invalid values', () => {
    const owner = hashOwnerApiKey('sk-mime');
    const store = trackStore(
      new ArtifactStore({
        maxTotalBytes: 1024,
        maxItemBytes: 256,
        ttlMs: 60_000,
        sweepIntervalMs: 0,
      }),
    );

    const upperWithParams = store.put({
      data: Buffer.from('abc'),
      filename: 'a.png',
      mimeType: '  IMAGE/PNG; charset=utf-8 ',
      ownerKeyHash: owner,
    });
    expect(upperWithParams.mime_type).toBe('image/png');

    const crlfInjected = store.put({
      data: Buffer.from('abc'),
      filename: 'b.bin',
      mimeType: 'text/plain\r\nX-Injected: evil',
      ownerKeyHash: owner,
    });
    expect(crlfInjected.mime_type).toBe('application/octet-stream');

    const malformed = store.put({
      data: Buffer.from('abc'),
      filename: 'c.bin',
      mimeType: 'not a valid mime type',
      ownerKeyHash: owner,
    });
    expect(malformed.mime_type).toBe('application/octet-stream');

    const empty = store.put({
      data: Buffer.from('abc'),
      filename: 'd.bin',
      mimeType: '   ',
      ownerKeyHash: owner,
    });
    expect(empty.mime_type).toBe('application/octet-stream');
  });

  it('rejects empty, oversized, and invalid-filename uploads', () => {
    const owner = hashOwnerApiKey('sk-owner');
    const store = trackStore(
      new ArtifactStore({
        maxTotalBytes: 100,
        maxItemBytes: 50,
        ttlMs: 10_000,
        sweepIntervalMs: 0,
      }),
    );

    expect(() =>
      store.put({
        data: Buffer.alloc(0),
        filename: 'empty.bin',
        mimeType: 'application/octet-stream',
        ownerKeyHash: owner,
      }),
    ).toThrow(/empty/i);

    expect(() =>
      store.put({
        data: Buffer.alloc(51),
        filename: 'big.bin',
        mimeType: 'application/octet-stream',
        ownerKeyHash: owner,
      }),
    ).toThrow(/exceeds maximum allowed/i);

    expect(() =>
      store.put({
        data: Buffer.from('ok'),
        filename: '../escape.bin',
        mimeType: 'application/octet-stream',
        ownerKeyHash: owner,
      }),
    ).toThrow(/path separators/i);
  });
});
