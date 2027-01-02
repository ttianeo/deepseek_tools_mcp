// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { MAX_TIMEOUT_MS } from '../config.js';
import { ValidationError, sanitizeFilename, validateHttpUrl } from './validation.js';

const MAX_REDIRECTS = 5;
const HEADER_SNIFF_BYTES = 12;
const CHUNKED_EARLY_VALIDATION_MAX_THRESHOLD_BYTES = 32 * 1024 * 1024; // 32 MiB
const DEFAULT_REMOTE_FETCH_TIMEOUT_MS = 30_000;
export const DEFAULT_ALLOWED_REMOTE_PORTS: readonly number[] = [80, 443];
export const DEFAULT_MAX_TOTAL_IN_FLIGHT_BYTES = 256 * 1024 * 1024; // 256 MiB

let globalInFlightBytes = 0;

export function getRemoteFetchInFlightBytes(): number {
  return globalInFlightBytes;
}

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
  signal?: AbortSignal;
  allowedPorts?: readonly number[];
  maxTotalInFlightBytes?: number;
}

export interface RemoteFileResult {
  data: Buffer;
  filename: string;
  contentType?: string;
  finalUrl: string;
}

export type RemoteFileFetcher = (options: FetchRemoteFileOptions) => Promise<RemoteFileResult>;

function createAbortError(label: string, signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) {
    return reason;
  }
  const err = new Error(`Failed to download ${label} from file_url: request aborted.`);
  err.name = 'AbortError';
  return err;
}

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
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 (6to4 relay anycast)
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
    let allZeroPrefix8 = true;
    for (let i = 0; i < 8; i += 1) {
      if (bytes[i] !== 0) {
        allZeroPrefix8 = false;
        break;
      }
    }
    if (allZeroPrefix8) {
      // ::/96
      if (bytes[8] === 0 && bytes[9] === 0 && bytes[10] === 0 && bytes[11] === 0) {
        return true;
      }
      // ::ffff:0:0/96 (IPv4-mapped IPv6)
      if (bytes[8] === 0 && bytes[9] === 0 && bytes[10] === 0xff && bytes[11] === 0xff) {
        return isPrivateOrReservedIpv4Bytes(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
      }
      // ::ffff:0:0:0/96 (IPv4-translated IPv6, RFC 2765)
      if (bytes[8] === 0xff && bytes[9] === 0xff && bytes[10] === 0 && bytes[11] === 0) {
        return true;
      }
    }

    // 64:ff9b::/96 and 64:ff9b:1::/48 (NAT64)
    if (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b) {
      return true;
    }

    // 100::/64 (discard-only)
    if (bytes[0] === 0x01 && bytes[1] === 0x00 && bytes[2] === 0x00 && bytes[3] === 0x00) {
      return true;
    }

    // 2001::/32 (Teredo), 2001:2::/48 (benchmarking), 2001:10::/28 (ORCHID),
    // 2001:20::/28 (ORCHIDv2), and 2001:db8::/32 (documentation)
    if (bytes[0] === 0x20 && bytes[1] === 0x01) {
      if (bytes[2] === 0x00 && bytes[3] === 0x00) {
        return true;
      }
      if (bytes[2] === 0x00 && bytes[3] === 0x02 && bytes[4] === 0x00 && bytes[5] === 0x00) {
        return true;
      }
      if (bytes[2] === 0x00 && (bytes[3]! & 0xf0) === 0x10) {
        return true;
      }
      if (bytes[2] === 0x00 && (bytes[3]! & 0xf0) === 0x20) {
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

    // 3fff::/20 (documentation, RFC 9637)
    if (bytes[0] === 0x3f && bytes[1] === 0xff && (bytes[2]! & 0xf0) === 0x00) {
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

function crossPlatformBaseName(raw: string): string {
  const segments = raw.split(/[\\/]/);
  return segments[segments.length - 1] ?? '';
}

export function extractFilenameFromContentDisposition(headerValue: string | undefined): string | undefined {
  if (!headerValue) {
    return undefined;
  }
  const extMatch = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/i.exec(headerValue);
  if (extMatch?.[1]) {
    try {
      const decoded = decodeURIComponent(extMatch[1].trim().replace(/^"|"$/g, ''));
      const base = crossPlatformBaseName(decoded);
      if (base && base !== '.' && base !== '..') {
        return base;
      }
    } catch {
      // Ignore malformed percent-encoding and fall back.
    }
  }
  const basicMatch = /filename\s*=\s*"?([^";\r\n]+)"?/i.exec(headerValue);
  if (basicMatch?.[1]) {
    const base = crossPlatformBaseName(basicMatch[1].trim());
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
  const cleanHost = hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  const literalFamily = net.isIP(cleanHost);
  if (literalFamily === 4 || literalFamily === 6) {
    return [{ address: cleanHost, family: literalFamily }];
  }
  const records = await dns.lookup(cleanHost, { all: true, verbatim: true });
  return records
    .filter((r): r is { address: string; family: 4 | 6 } => r.family === 4 || r.family === 6)
    .map((r) => ({ address: r.address, family: r.family }));
}

async function raceWithAbortAndTimeout<T>(
  promise: Promise<T>,
  remainingMs: number,
  totalTimeoutMs: number,
  label: string,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    throw createAbortError(label, signal);
  }
  if (remainingMs <= 0) {
    throw new ValidationError(
      `Failed to download ${label} from file_url: request timed out after ${totalTimeoutMs}ms.`,
    );
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;

  const effectiveRemainingMs = Math.min(MAX_TIMEOUT_MS, remainingMs);

  try {
    return await new Promise<T>((resolve, reject) => {
      timer = setTimeout(() => {
        reject(
          new ValidationError(
            `Failed to download ${label} from file_url: request timed out after ${totalTimeoutMs}ms.`,
          ),
        );
      }, effectiveRemainingMs);
      timer.unref?.();

      if (signal) {
        onAbort = () => reject(createAbortError(label, signal));
        signal.addEventListener('abort', onAbort, { once: true });
      }

      promise.then(resolve, reject);
    });
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

async function resolveAndVerifyPublicAddress(
  hostname: string,
  label: string,
  resolveHost: HostResolver,
  remainingMs: number,
  totalTimeoutMs: number,
  signal?: AbortSignal,
): Promise<ResolvedAddress[]> {
  if (signal?.aborted) {
    throw createAbortError(label, signal);
  }

  const cleanHost = hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '');
  const genericUnreachableError = (): ValidationError =>
    new ValidationError(
      `Invalid ${label}: host "${hostname}" is not publicly reachable and is blocked for SSRF protection.`,
    );

  if (
    cleanHost.length === 0 ||
    cleanHost === 'localhost' ||
    cleanHost.endsWith('.localhost') ||
    cleanHost.endsWith('.local') ||
    cleanHost.endsWith('.internal')
  ) {
    throw genericUnreachableError();
  }

  // Validate IP literals directly before invoking resolveHost so a custom resolver
  // can never override a private/reserved IP literal.
  const literalFamily = net.isIP(cleanHost);
  if (literalFamily === 4 || literalFamily === 6) {
    if (isPrivateOrReservedIp(cleanHost)) {
      throw genericUnreachableError();
    }
    return [{ address: cleanHost, family: literalFamily }];
  }

  let addresses: ResolvedAddress[];
  try {
    addresses = await raceWithAbortAndTimeout(
      resolveHost(cleanHost),
      remainingMs,
      totalTimeoutMs,
      label,
      signal,
    );
  } catch (error) {
    if (signal?.aborted) {
      throw createAbortError(label, signal);
    }
    if (error instanceof ValidationError) {
      throw error;
    }
    // Use the exact same generic error message as private-IP blocks to avoid an internal DNS oracle.
    throw genericUnreachableError();
  }

  if (addresses.length === 0) {
    throw genericUnreachableError();
  }

  const seen = new Set<string>();
  const verified: ResolvedAddress[] = [];
  for (const addr of addresses) {
    if (isPrivateOrReservedIp(addr.address)) {
      throw genericUnreachableError();
    }
    const key = `${addr.family}:${addr.address}`;
    if (!seen.has(key)) {
      seen.add(key);
      verified.push({ address: addr.address, family: addr.family });
    }
  }

  return verified;
}

/**
 * Download a remote HTTP/HTTPS file with strict SSRF protection:
 * - Validates http/https scheme, allowed ports, no credentials, max URL length.
 * - Resolves DNS and blocks all private, loopback, link-local, metadata, and reserved IPs.
 * - Pins all verified public IPs via a custom socket lookup callback with Happy Eyeballs
 *   (autoSelectFamily) while isolating from NODE_USE_ENV_PROXY proxy bypass.
 * - Manually follows up to 5 redirects, re-verifying every hop.
 * - Enforces hard wall-clock deadline, AbortSignal cancellation, global in-flight byte budget,
 *   Content-Length pre-check, early header validation, streaming byte limit, and truncation detection.
 */
export async function fetchRemoteFile(options: FetchRemoteFileOptions): Promise<RemoteFileResult> {
  if (options.signal?.aborted) {
    throw createAbortError(options.label, options.signal);
  }

  const resolveHost = options.resolveHost ?? defaultResolveHost;
  const timeoutMs = options.timeoutMs ?? DEFAULT_REMOTE_FETCH_TIMEOUT_MS;
  const allowedPorts = options.allowedPorts ?? DEFAULT_ALLOWED_REMOTE_PORTS;
  const maxTotalInFlightBytes =
    options.maxTotalInFlightBytes ?? DEFAULT_MAX_TOTAL_IN_FLIGHT_BYTES;
  const deadline = Date.now() + timeoutMs;

  if (options.filenameOverride !== undefined) {
    sanitizeFilename(options.filenameOverride, 'filename');
  }

  let currentUrl = validateHttpUrl(options.url, 'file_url');

  for (let redirectCount = 0; redirectCount <= MAX_REDIRECTS; redirectCount += 1) {
    if (options.signal?.aborted) {
      throw createAbortError(options.label, options.signal);
    }

    const remainingBeforeDns = deadline - Date.now();
    if (remainingBeforeDns <= 0) {
      throw new ValidationError(
        `Failed to download ${options.label} from file_url: request timed out after ${timeoutMs}ms.`,
      );
    }

    const parsed = new URL(currentUrl);
    const effectivePort = parsed.port
      ? Number.parseInt(parsed.port, 10)
      : parsed.protocol === 'https:'
        ? 443
        : 80;
    if (!allowedPorts.includes(effectivePort)) {
      throw new ValidationError(
        `Invalid file_url: destination port ${effectivePort} is not allowed for SSRF protection (allowed ports: ${allowedPorts.join(', ')}).`,
      );
    }

    const verified = await resolveAndVerifyPublicAddress(
      parsed.hostname,
      'file_url',
      resolveHost,
      remainingBeforeDns,
      timeoutMs,
      options.signal,
    );

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new ValidationError(
        `Failed to download ${options.label} from file_url: request timed out after ${timeoutMs}ms.`,
      );
    }

    const hopResult = await _remoteFetchInternals.performPinnedGet({
      url: parsed,
      verified,
      timeoutMs: remainingMs,
      totalTimeoutMs: timeoutMs,
      deadline,
      maxBytes: options.maxBytes,
      maxTotalInFlightBytes,
      label: options.label,
      validateSize: options.validateSize,
      signal: options.signal,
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
        throw new ValidationError(
          `Invalid file_url: redirect location "${hopResult.location}" is not a valid URL.`,
        );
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

export type PinnedGetResult =
  | { kind: 'redirect'; location: string }
  | { kind: 'ok'; data: Buffer; contentType?: string; contentDisposition?: string };

export interface PinnedGetParams {
  url: URL;
  verified: readonly ResolvedAddress[];
  timeoutMs: number;
  totalTimeoutMs?: number;
  deadline?: number;
  maxBytes: number;
  maxTotalInFlightBytes?: number;
  label: string;
  validateSize?: (byteLength: number, readHeader: () => Promise<Uint8Array>) => Promise<void>;
  signal?: AbortSignal;
}

export function performPinnedGet(params: PinnedGetParams): Promise<PinnedGetResult> {
  return new Promise<PinnedGetResult>((resolve, reject) => {
    const totalTimeoutMs = params.totalTimeoutMs ?? params.timeoutMs;
    const deadline = params.deadline ?? Date.now() + params.timeoutMs;
    const maxTotalInFlightBytes =
      params.maxTotalInFlightBytes ?? DEFAULT_MAX_TOTAL_IN_FLIGHT_BYTES;

    if (params.signal?.aborted) {
      reject(createAbortError(params.label, params.signal));
      return;
    }
    if (params.verified.length === 0) {
      reject(new ValidationError(`Invalid ${params.label}: no verified IP addresses provided.`));
      return;
    }

    const initialRemainingMs = Math.min(MAX_TIMEOUT_MS, deadline - Date.now());
    if (initialRemainingMs <= 0) {
      reject(
        new ValidationError(
          `Failed to download ${params.label} from file_url: request timed out after ${totalTimeoutMs}ms.`,
        ),
      );
      return;
    }

    const isHttps = params.url.protocol === 'https:';
    const transport = isHttps ? https : http;
    // Dedicated non-pooled agent bypasses NODE_USE_ENV_PROXY=1 on both Node 22 and Node 24.
    // `proxyEnv: {}` is untyped in @types/node@22 (added in Node 22.21+/24+) and kept as
    // defense-in-depth so HTTP_PROXY/HTTPS_PROXY can never route around our pinned DNS lookup.
    const agentOptions = { keepAlive: false, proxyEnv: {} } as http.AgentOptions;
    const agent = isHttps ? new https.Agent(agentOptions) : new http.Agent(agentOptions);

    let settled = false;
    let reservedInFlightBytes = 0;
    let activeRes: http.IncomingMessage | undefined;
    let wallClockTimer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;

    const releaseBudget = (): void => {
      if (reservedInFlightBytes > 0) {
        globalInFlightBytes = Math.max(0, globalInFlightBytes - reservedInFlightBytes);
        reservedInFlightBytes = 0;
      }
    };

    const cleanup = (): void => {
      if (wallClockTimer !== undefined) {
        clearTimeout(wallClockTimer);
        wallClockTimer = undefined;
      }
      if (params.signal && onAbort) {
        params.signal.removeEventListener('abort', onAbort);
        onAbort = undefined;
      }
      releaseBudget();
      agent.destroy();
    };

    const finishResolve = (value: PinnedGetResult): void => {
      if (!settled) {
        settled = true;
        cleanup();
        resolve(value);
      }
    };
    const finishReject = (err: Error): void => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(err);
      }
    };

    const reserveBytes = (additionalBytes: number): boolean => {
      if (additionalBytes <= 0) {
        return true;
      }
      if (globalInFlightBytes + additionalBytes > maxTotalInFlightBytes) {
        return false;
      }
      globalInFlightBytes += additionalBytes;
      reservedInFlightBytes += additionalBytes;
      return true;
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
        (cb as (err: NodeJS.ErrnoException | null, addresses: ResolvedAddress[]) => void)(
          null,
          params.verified.map((addr) => ({ address: addr.address, family: addr.family })),
        );
      } else {
        const first = params.verified[0]!;
        (cb as (err: NodeJS.ErrnoException | null, address: string, family: number) => void)(
          null,
          first.address,
          first.family,
        );
      }
    };

    const cleanHost = params.url.hostname.replace(/^\[|\]$/g, '');
    const servername = isHttps && net.isIP(cleanHost) === 0 ? cleanHost : undefined;

    const reqOptions = {
      protocol: params.url.protocol,
      hostname: params.url.hostname,
      port: params.url.port || (isHttps ? 443 : 80),
      path: `${params.url.pathname}${params.url.search}`,
      method: 'GET',
      agent,
      autoSelectFamily: true,
      headers: {
        Accept: '*/*',
        'Accept-Encoding': 'identity',
        'User-Agent': 'deepseek-tools-mcp/remote-file-fetcher',
      },
      lookup: pinnedLookup,
      ...(servername !== undefined ? { servername } : {}),
    } as https.RequestOptions;

    const req = transport.request(reqOptions, (res) => {
      activeRes = res;
      const status = res.statusCode ?? 0;

      if (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) {
        const location = res.headers.location;
        if (!location) {
          finishReject(
            new ValidationError(
              `Failed to download ${params.label} from file_url: redirect response missing Location header.`,
            ),
          );
        } else {
          finishResolve({ kind: 'redirect', location });
        }
        res.destroy();
        req.destroy();
        return;
      }

      if (status < 200 || status >= 300) {
        finishReject(
          new ValidationError(
            `Failed to download ${params.label} from file_url: remote server returned HTTP ${status}.`,
          ),
        );
        res.destroy();
        req.destroy();
        return;
      }

      let declaredBytes: number | undefined;
      const rawContentLength = res.headers['content-length'];
      const contentLengthStr = Array.isArray(rawContentLength) ? rawContentLength[0] : rawContentLength;
      if (contentLengthStr && /^\d+$/.test(contentLengthStr.trim())) {
        const parsedLength = Number.parseInt(contentLengthStr.trim(), 10);
        if (Number.isSafeInteger(parsedLength)) {
          declaredBytes = parsedLength;
          if (declaredBytes > params.maxBytes) {
            finishReject(
              new ValidationError(
                `Invalid ${params.label}: remote file declared size (${declaredBytes} bytes) exceeds maximum allowed (${params.maxBytes} bytes).`,
              ),
            );
            res.destroy();
            req.destroy();
            return;
          }
          if (!reserveBytes(declaredBytes)) {
            finishReject(
              new ValidationError(
                `Failed to download ${params.label} from file_url: concurrent remote downloads exceed global in-flight memory budget (${maxTotalInFlightBytes} bytes).`,
              ),
            );
            res.destroy();
            req.destroy();
            return;
          }
        }
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let sniffedHeader: Uint8Array | undefined;
      let earlyValidationDoneForDeclared = false;
      let chunkedEarlyValidationDone = false;
      let earlyValidationInFlight: Promise<void> | undefined;
      const chunkedValidationThreshold = Math.min(
        CHUNKED_EARLY_VALIDATION_MAX_THRESHOLD_BYTES,
        Math.max(HEADER_SNIFF_BYTES, Math.floor(params.maxBytes / 2)),
      );

      const extractHeader = (): Uint8Array => {
        if (sniffedHeader) {
          return sniffedHeader;
        }
        const headerBuf = Buffer.allocUnsafe(Math.min(totalBytes, HEADER_SNIFF_BYTES));
        let offset = 0;
        for (const c of chunks) {
          if (offset >= headerBuf.byteLength) {
            break;
          }
          const copyLen = Math.min(c.byteLength, headerBuf.byteLength - offset);
          c.copy(headerBuf, offset, 0, copyLen);
          offset += copyLen;
        }
        const result = new Uint8Array(headerBuf.buffer, headerBuf.byteOffset, offset);
        if (offset >= HEADER_SNIFF_BYTES) {
          sniffedHeader = result;
        }
        return result;
      };

      const runEarlyValidation = (byteCount: number): void => {
        if (!params.validateSize || settled || earlyValidationInFlight) {
          return;
        }
        const header = extractHeader();
        res.pause();
        const check = Promise.resolve(params.validateSize(byteCount, async () => header))
          .then(() => {
            earlyValidationInFlight = undefined;
            if (!settled) {
              res.resume();
            }
          })
          .catch((err: unknown) => {
            earlyValidationInFlight = undefined;
            finishReject(err instanceof Error ? err : new Error(String(err)));
            res.destroy();
            req.destroy();
          });
        earlyValidationInFlight = check;
      };

      res.on('data', (chunk: Buffer | string) => {
        if (settled) {
          return;
        }
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (buf.byteLength === 0) {
          return;
        }

        const nextTotal = totalBytes + buf.byteLength;
        if (nextTotal > params.maxBytes) {
          finishReject(
            new ValidationError(
              `Invalid ${params.label}: remote file size exceeds maximum allowed (${params.maxBytes} bytes).`,
            ),
          );
          res.destroy();
          req.destroy();
          return;
        }

        if (nextTotal > reservedInFlightBytes) {
          const delta = nextTotal - reservedInFlightBytes;
          if (!reserveBytes(delta)) {
            finishReject(
              new ValidationError(
                `Failed to download ${params.label} from file_url: concurrent remote downloads exceed global in-flight memory budget (${maxTotalInFlightBytes} bytes).`,
              ),
            );
            res.destroy();
            req.destroy();
            return;
          }
        }

        totalBytes = nextTotal;
        chunks.push(buf);

        if (params.validateSize && totalBytes >= HEADER_SNIFF_BYTES) {
          if (declaredBytes !== undefined) {
            if (!earlyValidationDoneForDeclared) {
              earlyValidationDoneForDeclared = true;
              runEarlyValidation(Math.max(declaredBytes, totalBytes));
            }
          } else if (!chunkedEarlyValidationDone && totalBytes >= chunkedValidationThreshold) {
            chunkedEarlyValidationDone = true;
            runEarlyValidation(totalBytes);
          }
        }
      });

      res.on('aborted', () => {
        finishReject(
          new ValidationError(
            `Failed to download ${params.label} from file_url: remote response was truncated before completion.`,
          ),
        );
      });

      res.on('close', () => {
        if (!settled && !res.complete) {
          finishReject(
            new ValidationError(
              `Failed to download ${params.label} from file_url: connection closed prematurely before response completed.`,
            ),
          );
        }
      });

      res.on('end', () => {
        if (settled) {
          return;
        }
        if (!res.complete) {
          finishReject(
            new ValidationError(
              `Failed to download ${params.label} from file_url: remote response ended prematurely (truncated).`,
            ),
          );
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

        const finalize = async (): Promise<void> => {
          if (earlyValidationInFlight) {
            await earlyValidationInFlight;
          }
          if (settled) {
            return;
          }
          if (params.validateSize) {
            await params.validateSize(data.byteLength, async () =>
              new Uint8Array(data.buffer, data.byteOffset, Math.min(data.byteLength, HEADER_SNIFF_BYTES)),
            );
          }
          finishResolve({ kind: 'ok', data, contentType, contentDisposition });
        };

        void finalize().catch((err: unknown) => {
          finishReject(err instanceof Error ? err : new Error(String(err)));
        });
      });

      res.on('error', (err) => {
        finishReject(
          new ValidationError(`Failed to download ${params.label} from file_url: ${err.message}`),
        );
      });
    });

    wallClockTimer = setTimeout(() => {
      finishReject(
        new ValidationError(
          `Failed to download ${params.label} from file_url: request timed out after ${totalTimeoutMs}ms.`,
        ),
      );
      activeRes?.destroy();
      req.destroy();
    }, initialRemainingMs);
    wallClockTimer.unref?.();

    if (params.signal) {
      onAbort = () => {
        finishReject(createAbortError(params.label, params.signal));
        activeRes?.destroy();
        req.destroy();
      };
      params.signal.addEventListener('abort', onAbort, { once: true });
    }

    req.setTimeout(initialRemainingMs, () => {
      finishReject(
        new ValidationError(
          `Failed to download ${params.label} from file_url: request timed out after ${totalTimeoutMs}ms.`,
        ),
      );
      activeRes?.destroy();
      req.destroy();
    });

    req.on('error', (err) => {
      finishReject(
        new ValidationError(`Failed to download ${params.label} from file_url: ${err.message}`),
      );
    });

    req.end();
  });
}

export const _remoteFetchInternals = {
  performPinnedGet,
};
