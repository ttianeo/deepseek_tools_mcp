import { describe, expect, it } from 'vitest';
import { fetchRemoteFile, isPrivateOrReservedIp } from '../src/utils/remote-fetch.js';

describe('SSRF IP validation (isPrivateOrReservedIp)', () => {
  it('blocks private, loopback, link-local, metadata, multicast, and reserved IPv4 addresses', () => {
    const blocked = [
      '0.0.0.0',
      '0.1.2.3',
      '10.0.0.1',
      '10.255.255.255',
      '100.64.0.1',
      '100.127.255.254',
      '127.0.0.1',
      '127.255.255.254',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.255',
      '192.0.0.1',
      '192.0.2.1',
      '192.168.1.1',
      '198.18.0.1',
      '198.51.100.1',
      '203.0.113.1',
      '224.0.0.1',
      '240.0.0.1',
      '255.255.255.255',
    ];
    for (const ip of blocked) {
      expect(isPrivateOrReservedIp(ip), `expected ${ip} to be blocked`).toBe(true);
    }
  });

  it('allows public IPv4 addresses', () => {
    const allowed = ['1.1.1.1', '8.8.8.8', '93.184.216.34', '100.63.255.255', '172.32.0.1', '192.169.1.1'];
    for (const ip of allowed) {
      expect(isPrivateOrReservedIp(ip), `expected ${ip} to be allowed`).toBe(false);
    }
  });

  it('blocks private, loopback, link-local, mapped-private, NAT64, ULA, and invalid IPv6 addresses', () => {
    const blocked = [
      '::',
      '::1',
      '::127.0.0.1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:10.0.0.1',
      '::ffff:192.168.0.1',
      '64:ff9b::1.1.1.1',
      '100::1',
      '2001::1',
      '2001:db8::1',
      '2002:0a00:0001::1',
      'fc00::1',
      'fd12:3456:789a::1',
      'fe80::1',
      'fe80::1%eth0',
      'ff02::1',
      'not-an-ip',
    ];
    for (const ip of blocked) {
      expect(isPrivateOrReservedIp(ip), `expected ${ip} to be blocked`).toBe(true);
    }
  });

  it('allows public IPv6 addresses including IPv4-mapped public addresses', () => {
    const allowed = ['2606:4700:4700::1111', '2001:4860:4860::8888', '::ffff:8.8.8.8'];
    for (const ip of allowed) {
      expect(isPrivateOrReservedIp(ip), `expected ${ip} to be allowed`).toBe(false);
    }
  });
});

describe('fetchRemoteFile SSRF pre-flight checks', () => {
  it('blocks localhost, .internal, cloud metadata IPs, and DNS resolving to private IPs', async () => {
    await expect(
      fetchRemoteFile({
        url: 'http://localhost:3000/secret.txt',
        maxBytes: 1024,
        label: 'test',
      }),
    ).rejects.toThrow(/SSRF/i);

    await expect(
      fetchRemoteFile({
        url: 'http://metadata.google.internal/computeMetadata/v1/',
        maxBytes: 1024,
        label: 'test',
      }),
    ).rejects.toThrow(/SSRF/i);

    await expect(
      fetchRemoteFile({
        url: 'http://169.254.169.254/latest/meta-data/',
        maxBytes: 1024,
        label: 'test',
      }),
    ).rejects.toThrow(/SSRF/i);

    await expect(
      fetchRemoteFile({
        url: 'https://evil-rebind.example/doc.pdf',
        maxBytes: 1024,
        label: 'test',
        resolveHost: async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '10.0.0.5', family: 4 },
        ],
      }),
    ).rejects.toThrow(/SSRF/i);

    await expect(
      fetchRemoteFile({
        url: 'https://user:pass@example.com/file.pdf',
        maxBytes: 1024,
        label: 'test',
      }),
    ).rejects.toThrow(/username or password/i);

    await expect(
      fetchRemoteFile({
        url: 'file:///etc/passwd',
        maxBytes: 1024,
        label: 'test',
      }),
    ).rejects.toThrow(/only http and https/i);
  });
});
