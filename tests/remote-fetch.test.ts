import { execFile } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  _remoteFetchInternals,
  extractFilenameFromContentDisposition,
  fetchRemoteFile,
  getRemoteFetchInFlightBytes,
  isPrivateOrReservedIp,
  performPinnedGet,
} from '../src/utils/remote-fetch.js';

const execFileAsync = promisify(execFile);

const activeServers: http.Server[] = [];

async function startLocalHttpServer(
  handler: http.RequestListener,
  host = '127.0.0.1',
): Promise<{ server: http.Server; port: number; url: string }> {
  const server = http.createServer(handler);
  activeServers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => resolve());
  });
  const addr = server.address() as AddressInfo;
  const formattedHost = host.includes(':') ? `[${host}]` : host;
  return { server, port: addr.port, url: `http://${formattedHost}:${addr.port}` };
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (activeServers.length > 0) {
    const server = activeServers.pop()!;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe('SSRF IP validation (isPrivateOrReservedIp)', () => {
  it('blocks private, loopback, link-local, metadata, 6to4 relay, multicast, and reserved IPv4 addresses', () => {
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
      '192.88.99.1',
      '192.88.99.254',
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
    const allowed = [
      '1.1.1.1',
      '8.8.8.8',
      '93.184.216.34',
      '100.63.255.255',
      '172.32.0.1',
      '192.88.98.1',
      '192.88.100.1',
      '192.169.1.1',
    ];
    for (const ip of allowed) {
      expect(isPrivateOrReservedIp(ip), `expected ${ip} to be allowed`).toBe(false);
    }
  });

  it('blocks private, loopback, link-local, mapped-private, translated, NAT64, ORCHID, benchmarking, doc, ULA, and invalid IPv6 addresses', () => {
    const blocked = [
      '::',
      '::1',
      '::127.0.0.1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:169.254.169.254',
      '::ffff:10.0.0.1',
      '::ffff:192.168.0.1',
      '::ffff:0:127.0.0.1',
      '::ffff:0:8.8.8.8',
      '::ffff:0:0:0',
      '64:ff9b::1.1.1.1',
      '100::1',
      '2001::1',
      '2001:2::1',
      '2001:2:0:ffff::1',
      '2001:10::1',
      '2001:1f:ffff::1',
      '2001:20::1',
      '2001:2f:ffff::1',
      '2001:db8::1',
      '2002:0a00:0001::1',
      '3fff::1',
      '3fff:0fff::1',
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
    const allowed = [
      '2606:4700:4700::1111',
      '2001:4860:4860::8888',
      '2001:2:1::1',
      '2001:30::1',
      '3fff:1000::1',
      '::ffff:8.8.8.8',
    ];
    for (const ip of allowed) {
      expect(isPrivateOrReservedIp(ip), `expected ${ip} to be allowed`).toBe(false);
    }
  });
});

describe('fetchRemoteFile SSRF pre-flight, ports, trailing dots, and DNS oracle prevention', () => {
  it('blocks localhost, .internal, trailing-dot FQDNs, cloud metadata IPs, and DNS resolving to private IPs', async () => {
    await expect(
      fetchRemoteFile({
        url: 'http://localhost:3000/secret.txt',
        maxBytes: 1024,
        label: 'test',
      }),
    ).rejects.toThrow(/SSRF/i);

    await expect(
      fetchRemoteFile({
        url: 'http://localhost./secret.txt',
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
        url: 'http://metadata.google.internal./computeMetadata/v1/',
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

  it('uses identical generic error message for DNS failure, empty DNS, and private IP block (no DNS oracle)', async () => {
    const captureMessage = async (resolveHost: () => Promise<{ address: string; family: 4 | 6 }[]>) => {
      try {
        await fetchRemoteFile({
          url: 'https://probe.example/file.bin',
          maxBytes: 1024,
          label: 'test',
          resolveHost,
        });
      } catch (err) {
        return (err as Error).message;
      }
      throw new Error('expected rejection');
    };

    const dnsFailMsg = await captureMessage(async () => {
      throw new Error('ENOTFOUND probe.example');
    });
    const emptyMsg = await captureMessage(async () => []);
    const privateIpMsg = await captureMessage(async () => [{ address: '10.0.0.42', family: 4 }]);

    expect(dnsFailMsg).toBe(privateIpMsg);
    expect(emptyMsg).toBe(privateIpMsg);
    expect(dnsFailMsg).not.toContain('ENOTFOUND');
  });

  it('restricts destination ports to allowedPorts (default 80 and 443)', async () => {
    await expect(
      fetchRemoteFile({
        url: 'https://example.com:8443/file.pdf',
        maxBytes: 1024,
        label: 'test',
        resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      }),
    ).rejects.toThrow(/port 8443 is not allowed/i);

    await expect(
      fetchRemoteFile({
        url: 'http://example.com:8080/file.pdf',
        maxBytes: 1024,
        label: 'test',
        resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      }),
    ).rejects.toThrow(/port 8080 is not allowed/i);
  });

  it('aborts immediately on pre-aborted signal or signal fired during DNS resolution', async () => {
    const preAborted = new AbortController();
    preAborted.abort(new Error('cancelled-early'));

    await expect(
      fetchRemoteFile({
        url: 'https://example.com/file.pdf',
        maxBytes: 1024,
        label: 'test',
        signal: preAborted.signal,
      }),
    ).rejects.toThrow(/cancelled-early/);

    const duringDns = new AbortController();
    const pending = fetchRemoteFile({
      url: 'https://example.com/file.pdf',
      maxBytes: 1024,
      label: 'test',
      signal: duringDns.signal,
      resolveHost: () => new Promise(() => {}),
    });

    setTimeout(() => duringDns.abort(new Error('dns-aborted')), 25);
    await expect(pending).rejects.toThrow(/dns-aborted/);
  });
});

describe('extractFilenameFromContentDisposition (cross-platform)', () => {
  it('strips both POSIX and Windows separators identically across platforms', () => {
    expect(
      extractFilenameFromContentDisposition('attachment; filename="C:\\tmp\\dir\\report.pdf"'),
    ).toBe('report.pdf');
    expect(
      extractFilenameFromContentDisposition('attachment; filename="../../../etc/passwd"'),
    ).toBe('passwd');
    expect(
      extractFilenameFromContentDisposition(
        "attachment; filename*=UTF-8''C%3A%5Cusers%5Ctest%5C%E6%96%87%E6%A1%A3.pdf",
      ),
    ).toBe('文档.pdf');
    expect(extractFilenameFromContentDisposition('attachment; filename=".."')).toBeUndefined();
  });
});

describe('performPinnedGet and fetchRemoteFile real local HTTP server tests', () => {
  it('downloads files, sends Accept-Encoding: identity, and follows multi-hop redirects while enforcing SSRF on every hop', async () => {
    let seenAcceptEncoding: string | undefined;
    const { port } = await startLocalHttpServer((req, res) => {
      if (req.url === '/hop1') {
        res.writeHead(302, { Location: '/hop2' });
        res.end();
        return;
      }
      if (req.url === '/hop2') {
        seenAcceptEncoding = req.headers['accept-encoding'];
        res.writeHead(200, {
          'Content-Type': 'application/pdf',
          'Content-Disposition': 'attachment; filename="C:\\temp\\invoice.pdf"',
        });
        res.end('%PDF-1.7-hello');
        return;
      }
      if (req.url === '/loop') {
        res.writeHead(307, { Location: '/loop' });
        res.end();
        return;
      }
      if (req.url === '/to-private') {
        res.writeHead(302, { Location: `http://127.0.0.1:${port}/hop2` });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    const realPerform = _remoteFetchInternals.performPinnedGet;
    vi.spyOn(_remoteFetchInternals, 'performPinnedGet').mockImplementation((params) =>
      realPerform({
        ...params,
        verified: [{ address: '127.0.0.1', family: 4 }],
      }),
    );

    const resolveHost = async () => [{ address: '93.184.216.34', family: 4 as const }];

    const result = await fetchRemoteFile({
      url: `http://public.example:${port}/hop1`,
      maxBytes: 1024,
      label: 'doc',
      allowedPorts: [port],
      resolveHost,
    });
    expect(result.data.toString('utf8')).toBe('%PDF-1.7-hello');
    expect(result.filename).toBe('invoice.pdf');
    expect(result.finalUrl).toBe(`http://public.example:${port}/hop2`);
    expect(seenAcceptEncoding).toBe('identity');

    // Exceeds MAX_REDIRECTS (5)
    await expect(
      fetchRemoteFile({
        url: `http://public.example:${port}/loop`,
        maxBytes: 1024,
        label: 'doc',
        allowedPorts: [port],
        resolveHost,
      }),
    ).rejects.toThrow(/exceeded maximum redirect limit/i);

    // Redirect to private loopback IP is blocked before second hop
    await expect(
      fetchRemoteFile({
        url: `http://public.example:${port}/to-private`,
        maxBytes: 1024,
        label: 'doc',
        allowedPorts: [port],
        resolveHost,
      }),
    ).rejects.toThrow(/SSRF/i);
  });

  it('enforces hard wall-clock deadline against slow-drip responses', async () => {
    const timers: ReturnType<typeof setInterval>[] = [];
    const { port } = await startLocalHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.write('a');
      const interval = setInterval(() => {
        if (!res.destroyed && !res.writableEnded) {
          res.write('b');
        }
      }, 35);
      timers.push(interval);
      res.on('close', () => clearInterval(interval));
    });

    try {
      const start = Date.now();
      await expect(
        performPinnedGet({
          url: new URL(`http://slow.example:${port}/drip`),
          verified: [{ address: '127.0.0.1', family: 4 }],
          timeoutMs: 140,
          maxBytes: 10_000,
          label: 'slow-test',
        }),
      ).rejects.toThrow(/timed out/i);
      const elapsed = Date.now() - start;
      expect(elapsed).toBeLessThan(1_500);
      expect(getRemoteFetchInFlightBytes()).toBe(0);
    } finally {
      for (const t of timers) {
        clearInterval(t);
      }
    }
  });

  it('destroys socket immediately on 3xx and 500 without draining unbounded bodies', async () => {
    let chunksSentOn302 = 0;
    let chunksSentOn500 = 0;
    let closed302 = false;
    let closed500 = false;

    const { port } = await startLocalHttpServer((req, res) => {
      if (req.url === '/redirect-huge') {
        res.writeHead(302, { Location: '/target' });
        const timer = setInterval(() => {
          if (res.destroyed || chunksSentOn302 >= 200) {
            clearInterval(timer);
            return;
          }
          chunksSentOn302 += 1;
          res.write(Buffer.alloc(16_384, 65));
        }, 5);
        res.on('close', () => {
          closed302 = true;
          clearInterval(timer);
        });
        return;
      }

      res.writeHead(500, { 'Content-Type': 'text/plain' });
      const timer = setInterval(() => {
        if (res.destroyed || chunksSentOn500 >= 200) {
          clearInterval(timer);
          return;
        }
        chunksSentOn500 += 1;
        res.write(Buffer.alloc(16_384, 66));
      }, 5);
      res.on('close', () => {
        closed500 = true;
        clearInterval(timer);
      });
    });

    const redirectResult = await performPinnedGet({
      url: new URL(`http://public.example:${port}/redirect-huge`),
      verified: [{ address: '127.0.0.1', family: 4 }],
      timeoutMs: 2_000,
      maxBytes: 1024,
      label: 'redirect-test',
    });
    expect(redirectResult).toEqual({ kind: 'redirect', location: '/target' });

    await expect(
      performPinnedGet({
        url: new URL(`http://public.example:${port}/error-huge`),
        verified: [{ address: '127.0.0.1', family: 4 }],
        timeoutMs: 2_000,
        maxBytes: 1024,
        label: 'error-test',
      }),
    ).rejects.toThrow(/HTTP 500/);

    await new Promise((r) => setTimeout(r, 80));
    expect(closed302).toBe(true);
    expect(closed500).toBe(true);
    expect(chunksSentOn302).toBeLessThan(20);
    expect(chunksSentOn500).toBeLessThan(20);
  });

  it('rejects prematurely truncated responses (res.complete === false)', async () => {
    const { port } = await startLocalHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Length': '500', 'Content-Type': 'application/octet-stream' });
      res.write('only-a-few-bytes');
      setTimeout(() => {
        res.socket?.destroy();
      }, 20);
    });

    await expect(
      performPinnedGet({
        url: new URL(`http://public.example:${port}/truncated`),
        verified: [{ address: '127.0.0.1', family: 4 }],
        timeoutMs: 2_000,
        maxBytes: 1024,
        label: 'trunc-test',
      }),
    ).rejects.toThrow(/truncated|prematurely|closed|socket hang up/i);
    expect(getRemoteFetchInFlightBytes()).toBe(0);
  });

  it('aborts active download immediately on AbortSignal and releases in-flight budget', async () => {
    let serverClosed = false;
    const { port } = await startLocalHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.write(Buffer.alloc(64, 1));
      res.on('close', () => {
        serverClosed = true;
      });
    });

    const controller = new AbortController();
    const promise = performPinnedGet({
      url: new URL(`http://public.example:${port}/hang`),
      verified: [{ address: '127.0.0.1', family: 4 }],
      timeoutMs: 5_000,
      maxBytes: 1024,
      label: 'abort-test',
      signal: controller.signal,
    });

    setTimeout(() => controller.abort(new Error('user-cancelled')), 40);
    await expect(promise).rejects.toThrow(/user-cancelled/);
    await new Promise((r) => setTimeout(r, 40));
    expect(serverClosed).toBe(true);
    expect(getRemoteFetchInFlightBytes()).toBe(0);
  });

  it('runs validateSize as soon as first 12 header bytes arrive and aborts oversized non-images early', async () => {
    let bytesWrittenByServer = 0;
    const { port } = await startLocalHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Length': '1048576', 'Content-Type': 'text/plain' });
      const firstChunk = Buffer.from('plain text header > 12 bytes');
      bytesWrittenByServer += firstChunk.byteLength;
      res.write(firstChunk);
      const timer = setInterval(() => {
        if (res.destroyed) {
          clearInterval(timer);
          return;
        }
        const chunk = Buffer.alloc(16_384, 65);
        bytesWrittenByServer += chunk.byteLength;
        res.write(chunk);
      }, 30);
      res.on('close', () => clearInterval(timer));
    });

    let validateCalls = 0;
    await expect(
      performPinnedGet({
        url: new URL(`http://public.example:${port}/big.txt`),
        verified: [{ address: '127.0.0.1', family: 4 }],
        timeoutMs: 2_000,
        maxBytes: 2 * 1024 * 1024,
        label: 'early-validate',
        validateSize: async (byteLength, readHeader) => {
          validateCalls += 1;
          const header = await readHeader();
          if (byteLength > 100_000 && header[0] !== 0x89) {
            throw new Error('non-image exceeds 100KB');
          }
        },
      }),
    ).rejects.toThrow(/non-image exceeds 100KB/);

    expect(validateCalls).toBe(1);
    expect(bytesWrittenByServer).toBeLessThan(100_000);
    expect(getRemoteFetchInFlightBytes()).toBe(0);
  });

  it('throttles validateSize on chunked responses (no Content-Length) instead of firing on every chunk', async () => {
    const chunkCount = 20;
    const chunkSize = 1024;
    const { port } = await startLocalHttpServer((_req, res) => {
      // Omit Content-Length to force Transfer-Encoding: chunked
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      for (let i = 0; i < chunkCount; i += 1) {
        res.write(Buffer.alloc(chunkSize, i));
      }
      res.end();
    });

    const seenByteLengths: number[] = [];
    const result = await performPinnedGet({
      url: new URL(`http://public.example:${port}/chunked.bin`),
      verified: [{ address: '127.0.0.1', family: 4 }],
      timeoutMs: 2_000,
      maxBytes: 20 * 1024, // chunked threshold = 10 KiB
      label: 'chunked-validate',
      validateSize: async (byteLength) => {
        seenByteLengths.push(byteLength);
      },
    });

    expect(result.kind).toBe('ok');
    // At most one threshold check (>= 10 KiB) plus the final check on end (20 KiB),
    // never one call per chunk.
    expect(seenByteLengths.length).toBeLessThanOrEqual(2);
    expect(seenByteLengths[seenByteLengths.length - 1]).toBe(chunkCount * chunkSize);
    expect(getRemoteFetchInFlightBytes()).toBe(0);
  });

  it('enforces global maxTotalInFlightBytes across concurrent downloads and releases budget in finally', async () => {
    let releaseFirstResponse!: () => void;
    const firstChunkSent = new Promise<void>((resolve) => {
      releaseFirstResponse = resolve;
    });
    let finishFirst!: () => void;
    const waitToFinishFirst = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });

    const { port } = await startLocalHttpServer((req, res) => {
      if (req.url === '/first') {
        res.writeHead(200, { 'Content-Length': '100' });
        res.write(Buffer.alloc(50, 1));
        releaseFirstResponse();
        void waitToFinishFirst.then(() => {
          if (!res.destroyed) {
            res.end(Buffer.alloc(50, 2));
          }
        });
        return;
      }
      res.writeHead(200, { 'Content-Length': '100' });
      res.end(Buffer.alloc(100, 3));
    });

    const firstPromise = performPinnedGet({
      url: new URL(`http://public.example:${port}/first`),
      verified: [{ address: '127.0.0.1', family: 4 }],
      timeoutMs: 3_000,
      maxBytes: 200,
      maxTotalInFlightBytes: 150,
      label: 'budget-1',
    });

    await firstChunkSent;
    await new Promise((r) => setTimeout(r, 20));
    expect(getRemoteFetchInFlightBytes()).toBe(100);

    await expect(
      performPinnedGet({
        url: new URL(`http://public.example:${port}/second`),
        verified: [{ address: '127.0.0.1', family: 4 }],
        timeoutMs: 3_000,
        maxBytes: 200,
        maxTotalInFlightBytes: 150,
        label: 'budget-2',
      }),
    ).rejects.toThrow(/global in-flight memory budget/i);

    finishFirst();
    const firstResult = await firstPromise;
    expect(firstResult.kind).toBe('ok');
    expect(getRemoteFetchInFlightBytes()).toBe(0);

    // Budget is released so a subsequent download succeeds.
    const thirdResult = await performPinnedGet({
      url: new URL(`http://public.example:${port}/second`),
      verified: [{ address: '127.0.0.1', family: 4 }],
      timeoutMs: 3_000,
      maxBytes: 200,
      maxTotalInFlightBytes: 150,
      label: 'budget-3',
    });
    expect(thirdResult.kind).toBe('ok');
    expect(getRemoteFetchInFlightBytes()).toBe(0);
  });

  it('supports dual-stack Happy Eyeballs multi-IP pinning (falls back from unreachable ::1 to reachable 127.0.0.1)', async () => {
    const { port } = await startLocalHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('dual-stack-ok');
    }, '127.0.0.1');

    const result = await performPinnedGet({
      url: new URL(`http://dualstack.example:${port}/hello.txt`),
      verified: [
        { address: '::1', family: 6 },
        { address: '127.0.0.1', family: 4 },
      ],
      timeoutMs: 3_000,
      maxBytes: 1024,
      label: 'dual-stack',
    });

    expect(result.kind).toBe('ok');
    if (result.kind === 'ok') {
      expect(result.data.toString('utf8')).toBe('dual-stack-ok');
    }
  });

  it('omits TLS SNI servername for IPv4/IPv6 literals and sets it only for domain hostnames', async () => {
    const { EventEmitter } = await import('node:events');
    const captured: https.RequestOptions[] = [];
    vi.spyOn(https, 'request').mockImplementation(((options: https.RequestOptions) => {
      captured.push(options);
      const stub = Object.assign(new EventEmitter(), {
        setTimeout: () => stub,
        destroy: () => stub,
        end: () => {
          queueMicrotask(() => stub.emit('error', new Error('stub-abort')));
          return stub;
        },
      });
      return stub as unknown as http.ClientRequest;
    }) as unknown as typeof https.request);

    await expect(
      performPinnedGet({
        url: new URL('https://93.184.216.34/file.bin'),
        verified: [{ address: '93.184.216.34', family: 4 }],
        timeoutMs: 1_000,
        maxBytes: 1024,
        label: 'ip-v4-sni',
      }),
    ).rejects.toThrow(/stub-abort/);

    await expect(
      performPinnedGet({
        url: new URL('https://[2606:4700:4700::1111]/file.bin'),
        verified: [{ address: '2606:4700:4700::1111', family: 6 }],
        timeoutMs: 1_000,
        maxBytes: 1024,
        label: 'ip-v6-sni',
      }),
    ).rejects.toThrow(/stub-abort/);

    await expect(
      performPinnedGet({
        url: new URL('https://cdn.example.com/file.bin'),
        verified: [{ address: '93.184.216.34', family: 4 }],
        timeoutMs: 1_000,
        maxBytes: 1024,
        label: 'domain-sni',
      }),
    ).rejects.toThrow(/stub-abort/);

    expect(captured).toHaveLength(3);
    expect('servername' in captured[0]!).toBe(false);
    expect('servername' in captured[1]!).toBe(false);
    expect(captured[2]!.servername).toBe('cdn.example.com');
  });

  it('ignores HTTP_PROXY even when NODE_USE_ENV_PROXY=1 is enabled in the Node process', async () => {
    const { port } = await startLocalHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('direct-bypass-proof');
    });

    // Spawn a fresh Node process with NODE_USE_ENV_PROXY=1 and a dead proxy URL to verify
    // that the env proxy is active for default agents while both plain custom agents and
    // proxyEnv: {} agents bypass HTTP_PROXY/HTTPS_PROXY completely.
    const script = `
      const http = require('node:http');
      const lookup = (_h, opts, cb) => {
        const fn = typeof opts === 'function' ? opts : cb;
        if (typeof opts === 'object' && opts && opts.all) {
          fn(null, [{ address: '127.0.0.1', family: 4 }]);
        } else {
          fn(null, '127.0.0.1', 4);
        }
      };
      const run = (agentOpts) => new Promise((resolve, reject) => {
        const agent = agentOpts ? new http.Agent(agentOpts) : undefined;
        const req = http.request({
          hostname: 'public.example',
          port: ${port},
          path: '/file.txt',
          ...(agent ? { agent } : {}),
          autoSelectFamily: true,
          lookup,
        }, (res) => {
          let body = '';
          res.on('data', (c) => (body += c));
          res.on('end', () => {
            agent?.destroy();
            resolve({ ok: true, body });
          });
        });
        req.on('error', (err) => {
          agent?.destroy();
          resolve({ ok: false, error: err.message });
        });
        req.end();
      });
      Promise.all([
        run(null),
        run({ keepAlive: false }),
        run({ keepAlive: false, proxyEnv: {} }),
      ]).then((results) => process.stdout.write(JSON.stringify(results)));
    `;

    const { stdout } = await execFileAsync(process.execPath, ['-e', script], {
      env: {
        ...process.env,
        NODE_USE_ENV_PROXY: '1',
        HTTP_PROXY: 'http://127.0.0.1:1',
        HTTPS_PROXY: 'http://127.0.0.1:1',
      },
      timeout: 5_000,
    });
    const [defaultRes, plainAgentRes, proxyEnvRes] = JSON.parse(stdout) as Array<{
      ok: boolean;
      body?: string;
      error?: string;
    }>;
    // Default agent proves NODE_USE_ENV_PROXY=1 is active; custom agents bypass it.
    expect(defaultRes?.ok).toBe(false);
    expect(defaultRes?.error).toMatch(/127\.0\.0\.1:1|ECONNREFUSED/);
    expect(plainAgentRes).toEqual({ ok: true, body: 'direct-bypass-proof' });
    expect(proxyEnvRes).toEqual({ ok: true, body: 'direct-bypass-proof' });
  });
});
