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
