// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { ValidationError, sanitizeFilename, validateHttpUrl } from './validation.js';

const MAX_REDIRECTS = 5;
const HEADER_SNIFF_BYTES = 12;
const DEFAULT_REMOTE_FETCH_TIMEOUT_MS = 30_000;

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type HostResolver = (hostname: string) => Promise<ResolvedAddress[]>;

export interface FetchRemoteFileOptions {
  url: string;
  maxBytes: number;
  label: string;
  timeoutMs?: number;
  filenameOverride?: string;
  validateSize?: (byteLength: number, readHeader: () => Promise<Uint8Array>) => Promise<void>;
  resolveHost?: HostResolver;
}

export interface RemoteFileResult {
  data: Buffer;
  filename: string;
  contentType?: string;
  finalUrl: string;
}

export type RemoteFileFetcher = (options: FetchRemoteFileOptions) => Promise<RemoteFileResult>;

function parseIpv4Bytes(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) {
    return null;
  }
  const bytes: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const num = Number.parseInt(part, 10);
    if (num < 0 || num > 255) {
      return null;
    }
    bytes.push(num);
  }
  return [bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!];
}

function isPrivateOrReservedIpv4Bytes(a: number, b: number, c: number, _d: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved + broadcast
  return false;
}

function parseIpv6Bytes(rawIp: string): Uint8Array | null {
  // Strip optional zone ID (e.g., %eth0)
  const zoneIndex = rawIp.indexOf('%');
  const ip = zoneIndex >= 0 ? rawIp.slice(0, zoneIndex) : rawIp;

  const doubleColonParts = ip.split('::');
  if (doubleColonParts.length > 2) {
    return null;
  }

  const expandSegmentGroup = (group: string): number[] | null => {
    if (group === '') {
      return [];
    }
    const tokens = group.split(':');
    const words: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]!;
      if (token.includes('.')) {
        if (i !== tokens.length - 1) {
          return null;
        }
        const ipv4 = parseIpv4Bytes(token);
        if (!ipv4) {
          return null;
        }
        words.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(token)) {
          return null;
        }
        words.push(Number.parseInt(token, 16));
      }
    }
    return words;
  };

  let words: number[];
  if (doubleColonParts.length === 2) {
    const left = expandSegmentGroup(doubleColonParts[0]!);
    const right = expandSegmentGroup(doubleColonParts[1]!);
    if (!left || !right) {
      return null;
    }
    const missing = 8 - (left.length + right.length);
    if (missing < 1) {
      return null;
    }
    words = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    const expanded = expandSegmentGroup(ip);
    if (!expanded || expanded.length !== 8) {
      return null;
    }
    words = expanded;
  }

  const out = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    out[i * 2] = (words[i]! >> 8) & 0xff;
    out[i * 2 + 1] = words[i]! & 0xff;
  }
  return out;
}

/**
 * Determine whether an IPv4 or IPv6 literal belongs to a private, loopback,
 * link-local, metadata, multicast, or otherwise non-public address range.
 * Returns true (blocked) for unparseable values as a fail-closed safeguard.
 */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const normalized = rawIp.trim().replace(/^\[|\]$/g, '');
  const zoneIndex = normalized.indexOf('%');
  const ip = zoneIndex >= 0 ? normalized.slice(0, zoneIndex) : normalized;
  const family = net.isIP(ip);

  if (family === 4) {
    const bytes = parseIpv4Bytes(ip);
    if (!bytes) {
      return true;
    }
    return isPrivateOrReservedIpv4Bytes(bytes[0], bytes[1], bytes[2], bytes[3]);
  }

  if (family === 6) {
    const bytes = parseIpv6Bytes(ip);
    if (!bytes) {
      return true;
    }

    // ::/96 (unspecified ::, loopback ::1, and deprecated IPv4-compatible IPv6)
    let allZeroPrefix12 = true;
    for (let i = 0; i < 12; i += 1) {
      if (bytes[i] !== 0) {
        allZeroPrefix12 = false;
        break;
      }
    }
    if (allZeroPrefix12) {
      return true;
    }

    // ::ffff:0:0/96 (IPv4-mapped IPv6) and ::ffff:0:0:0/96 (IPv4-translated)
    let mappedPrefixZero = true;
    for (let i = 0; i < 10; i += 1) {
      if (bytes[i] !== 0) {
        mappedPrefixZero = false;
        break;
      }
    }
    if (mappedPrefixZero && bytes[10] === 0xff && bytes[11] === 0xff) {
      return isPrivateOrReservedIpv4Bytes(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
    }

    // 64:ff9b::/96 and 64:ff9b:1::/48 (NAT64)
    if (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b) {
      return true;
    }

    // 100::/64 (discard-only)
    if (bytes[0] === 0x01 && bytes[1] === 0x00 && bytes[2] === 0x00 && bytes[3] === 0x00) {
      return true;
    }

    // 2001::/32 (Teredo) and 2001:db8::/32 (documentation)
    if (bytes[0] === 0x20 && bytes[1] === 0x01) {
      if (bytes[2] === 0x00 && bytes[3] === 0x00) {
        return true;
      }
      if (bytes[2] === 0x0d && bytes[3] === 0xb8) {
        return true;
      }
    }

    // 2002::/16 (6to4 tunneling)
    if (bytes[0] === 0x20 && bytes[1] === 0x02) {
      return true;
    }

    // fc00::/7 (unique local addresses)
    if ((bytes[0]! & 0xfe) === 0xfc) {
      return true;
    }

    // fe80::/10 (link-local) and fec0::/10 (deprecated site-local)
    if (bytes[0] === 0xfe && (bytes[1]! & 0xc0) === 0x80) {
      return true;
    }
    if (bytes[0] === 0xfe && (bytes[1]! & 0xc0) === 0xc0) {
      return true;
    }

    // ff00::/8 (multicast)
    if (bytes[0] === 0xff) {
      return true;
    }

    return false;
  }

  return true;
}

const MIME_TO_EXTENSION: Record<string, string> = {
  'application/pdf': '.pdf',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
  'image/tiff': '.tiff',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/wave': '.wav',
  'audio/ogg': '.ogg',
  'audio/opus': '.opus',
  'text/plain': '.txt',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.ms-powerpoint': '.ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/epub+zip': '.epub',
};

function extractFilenameFromContentDisposition(headerValue: string | undefined): string | undefined {
  if (!headerValue) {
    return undefined;
  }
  const extMatch = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/i.exec(headerValue);
  if (extMatch?.[1]) {
    try {
      const decoded = decodeURIComponent(extMatch[1].trim().replace(/^"|"$/g, ''));
      const base = path.basename(decoded);
      if (base && base !== '.' && base !== '..') {
        return base;
      }
    } catch {
      // Ignore malformed percent-encoding and fall back.
    }
  }
  const basicMatch = /filename\s*=\s*"?([^";\r\n]+)"?/i.exec(headerValue);
  if (basicMatch?.[1]) {
    const base = path.basename(basicMatch[1].trim());
    if (base && base !== '.' && base !== '..') {
      return base;
    }
  }
  return undefined;
}

function deriveFilenameFromUrlAndHeaders(
  finalUrl: string,
  contentDisposition: string | undefined,
  contentType: string | undefined,
): string {
  const fromDisposition = extractFilenameFromContentDisposition(contentDisposition);
  if (fromDisposition) {
    try {
      return sanitizeFilename(fromDisposition, 'filename');
    } catch {
      // Fall through to URL pathname.
    }
  }

  try {
    const parsed = new URL(finalUrl);
    const segments = parsed.pathname.split('/').filter((s) => s.length > 0);
    const lastSegment = segments.at(-1);
    if (lastSegment) {
      const decoded = decodeURIComponent(lastSegment);
      return sanitizeFilename(decoded, 'filename');
    }
  } catch {
    // Fall through to content-type fallback.
  }

  const normalizedMime = contentType?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  const ext = MIME_TO_EXTENSION[normalizedMime] ?? '.bin';
  return `download${ext}`;
}

async function defaultResolveHost(hostname: string): Promise<ResolvedAddress[]> {
  const cleanHost = hostname.replace(/^\[|\]$/g, '');
  const literalFamily = net.isIP(cleanHost);
  if (literalFamily === 4 || literalFamily === 6) {
    return [{ address: cleanHost, family: literalFamily }];
  }
  const records = await dns.lookup(cleanHost, { all: true, verbatim: true });
  return records
    .filter((r): r is { address: string; family: 4 | 6 } => r.family === 4 || r.family === 6)
    .map((r) => ({ address: r.address, family: r.family }));
}

async function resolveAndVerifyPublicAddress(
  hostname: string,
  label: string,
  resolveHost: HostResolver,
): Promise<ResolvedAddress> {
  const cleanHost = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (
    cleanHost === 'localhost' ||
    cleanHost.endsWith('.localhost') ||
    cleanHost.endsWith('.local') ||
    cleanHost.endsWith('.internal')
  ) {
    throw new ValidationError(
      `Invalid ${label}: host "${hostname}" is not publicly reachable and is blocked for SSRF protection.`,
    );
  }

  let addresses: ResolvedAddress[];
  try {
    addresses = await resolveHost(cleanHost);
  } catch (error) {
    throw new ValidationError(
      `Invalid ${label}: failed to resolve host "${hostname}": ${(error as Error).message}`,
    );
  }

  if (addresses.length === 0) {
    throw new ValidationError(`Invalid ${label}: host "${hostname}" resolved to no IP addresses.`);
  }

  for (const addr of addresses) {
    if (isPrivateOrReservedIp(addr.address)) {
      throw new ValidationError(
        `Invalid ${label}: host "${hostname}" resolved to a private or reserved IP address and is blocked for SSRF protection.`,
      );
    }
  }

  return addresses[0]!;
}

/**
 * Download a remote HTTP/HTTPS file with strict SSRF protection:
 * - Validates http/https scheme, no credentials, max URL length.
 * - Resolves DNS and blocks all private, loopback, link-local, metadata, and reserved IPs.
 * - Pins the verified IP via a custom socket lookup callback to prevent DNS-rebinding TOCTOU
 *   while preserving Host headers and TLS SNI certificate verification.
 * - Manually follows up to 5 redirects, re-verifying every hop.
 * - Enforces timeout, Content-Length pre-check, streaming byte limit, and optional header validation.
 */
export async function fetchRemoteFile(options: FetchRemoteFileOptions): Promise<RemoteFileResult> {
  const resolveHost = options.resolveHost ?? defaultResolveHost;
  const timeoutMs = options.timeoutMs ?? DEFAULT_REMOTE_FETCH_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;

  if (options.filenameOverride !== undefined) {
    sanitizeFilename(options.filenameOverride, 'filename');
  }

  let currentUrl = validateHttpUrl(options.url, 'file_url');

  for (let redirectCount = 0; redirectCount <= MAX_REDIRECTS; redirectCount += 1) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new ValidationError(
        `Failed to download ${options.label} from file_url: request timed out after ${timeoutMs}ms.`,
      );
    }

    const parsed = new URL(currentUrl);
    const verified = await resolveAndVerifyPublicAddress(parsed.hostname, 'file_url', resolveHost);

    const hopResult = await performPinnedGet({
      url: parsed,
      verified,
      timeoutMs: remainingMs,
      maxBytes: options.maxBytes,
      label: options.label,
      validateSize: options.validateSize,
    });

    if (hopResult.kind === 'redirect') {
      if (redirectCount === MAX_REDIRECTS) {
        throw new ValidationError(
          `Invalid file_url: exceeded maximum redirect limit (${MAX_REDIRECTS}).`,
        );
      }
      let nextUrl: string;
      try {
        nextUrl = new URL(hopResult.location, currentUrl).toString();
      } catch {
        throw new ValidationError(`Invalid file_url: redirect location "${hopResult.location}" is not a valid URL.`);
      }
      currentUrl = validateHttpUrl(nextUrl, 'file_url');
      continue;
    }

    const finalFilename =
      options.filenameOverride !== undefined
        ? sanitizeFilename(options.filenameOverride, 'filename')
        : deriveFilenameFromUrlAndHeaders(
            currentUrl,
            hopResult.contentDisposition,
            hopResult.contentType,
          );

    return {
      data: hopResult.data,
      filename: finalFilename,
      contentType: hopResult.contentType,
      finalUrl: currentUrl,
    };
  }

  throw new ValidationError(`Invalid file_url: exceeded maximum redirect limit (${MAX_REDIRECTS}).`);
}

type PinnedGetResult =
  | { kind: 'redirect'; location: string }
  | { kind: 'ok'; data: Buffer; contentType?: string; contentDisposition?: string };

function performPinnedGet(params: {
  url: URL;
  verified: ResolvedAddress;
  timeoutMs: number;
  maxBytes: number;
  label: string;
  validateSize?: (byteLength: number, readHeader: () => Promise<Uint8Array>) => Promise<void>;
}): Promise<PinnedGetResult> {
  return new Promise<PinnedGetResult>((resolve, reject) => {
    const isHttps = params.url.protocol === 'https:';
    const transport = isHttps ? https : http;
    let settled = false;

    const finishResolve = (value: PinnedGetResult): void => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };
    const finishReject = (err: Error): void => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    };

    const pinnedLookup: http.ClientRequestArgs['lookup'] = (
      _hostname,
      lookupOptions,
      callback,
    ) => {
      const cb = typeof lookupOptions === 'function' ? lookupOptions : callback;
      const wantsAll =
        typeof lookupOptions === 'object' && lookupOptions !== null && lookupOptions.all === true;
      if (wantsAll) {
        (cb as (err: NodeJS.ErrnoException | null, addresses: ResolvedAddress[]) => void)(null, [
          { address: params.verified.address, family: params.verified.family },
        ]);
      } else {
        (cb as (err: NodeJS.ErrnoException | null, address: string, family: number) => void)(
          null,
          params.verified.address,
          params.verified.family,
        );
      }
    };

    const req = transport.request(
      {
        protocol: params.url.protocol,
        hostname: params.url.hostname,
        port: params.url.port || (isHttps ? 443 : 80),
        path: `${params.url.pathname}${params.url.search}`,
        method: 'GET',
        headers: {
          Accept: '*/*',
          'User-Agent': 'deepseek-tools-mcp/remote-file-fetcher',
        },
        lookup: pinnedLookup,
        ...(isHttps ? { servername: params.url.hostname.replace(/^\[|\]$/g, '') } : {}),
      },
      (res) => {
        const status = res.statusCode ?? 0;

        if (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) {
          const location = res.headers.location;
          res.resume();
          if (!location) {
            finishReject(
              new ValidationError(`Failed to download ${params.label} from file_url: redirect response missing Location header.`),
            );
            return;
          }
          finishResolve({ kind: 'redirect', location });
          return;
        }

        if (status < 200 || status >= 300) {
          res.resume();
          finishReject(
            new ValidationError(
              `Failed to download ${params.label} from file_url: remote server returned HTTP ${status}.`,
            ),
          );
          return;
        }

        const rawContentLength = res.headers['content-length'];
        const contentLengthStr = Array.isArray(rawContentLength) ? rawContentLength[0] : rawContentLength;
        if (contentLengthStr && /^\d+$/.test(contentLengthStr.trim())) {
          const declaredBytes = Number.parseInt(contentLengthStr.trim(), 10);
          if (Number.isSafeInteger(declaredBytes) && declaredBytes > params.maxBytes) {
            res.destroy();
            req.destroy();
            finishReject(
              new ValidationError(
                `Invalid ${params.label}: remote file declared size (${declaredBytes} bytes) exceeds maximum allowed (${params.maxBytes} bytes).`,
              ),
            );
            return;
          }
        }

        const chunks: Buffer[] = [];
        let totalBytes = 0;

        res.on('data', (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (buf.byteLength === 0) {
            return;
          }
          totalBytes += buf.byteLength;
          if (totalBytes > params.maxBytes) {
            res.destroy();
            req.destroy();
            finishReject(
              new ValidationError(
                `Invalid ${params.label}: remote file size exceeds maximum allowed (${params.maxBytes} bytes).`,
              ),
            );
            return;
          }
          chunks.push(buf);
        });

        res.on('end', () => {
          if (settled) {
            return;
          }
          if (totalBytes === 0) {
            finishReject(
              new ValidationError(`Invalid ${params.label}: remote file at file_url is empty (0 bytes).`),
            );
            return;
          }
          const data = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalBytes);
          const contentTypeHeader = res.headers['content-type'];
          const contentType = Array.isArray(contentTypeHeader) ? contentTypeHeader[0] : contentTypeHeader;
          const contentDispHeader = res.headers['content-disposition'];
          const contentDisposition = Array.isArray(contentDispHeader)
            ? contentDispHeader[0]
            : contentDispHeader;

          if (params.validateSize) {
            void params
              .validateSize(data.byteLength, async () =>
                new Uint8Array(data.buffer, data.byteOffset, Math.min(data.byteLength, HEADER_SNIFF_BYTES)),
              )
              .then(() => {
                finishResolve({ kind: 'ok', data, contentType, contentDisposition });
              })
              .catch((err: unknown) => {
                finishReject(err instanceof Error ? err : new Error(String(err)));
              });
            return;
          }

          finishResolve({ kind: 'ok', data, contentType, contentDisposition });
        });

        res.on('error', (err) => {
          finishReject(
            new ValidationError(`Failed to download ${params.label} from file_url: ${err.message}`),
          );
        });
      },
    );

    req.setTimeout(params.timeoutMs, () => {
      req.destroy();
      finishReject(
        new ValidationError(
          `Failed to download ${params.label} from file_url: request timed out after ${params.timeoutMs}ms.`,
        ),
      );
    });

    req.on('error', (err) => {
      finishReject(
        new ValidationError(`Failed to download ${params.label} from file_url: ${err.message}`),
      );
    });

    req.end();
  });
}
