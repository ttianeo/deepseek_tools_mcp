// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import {
  MAX_FILENAME_BYTES,
  MAX_FUNCTION_NAME_LENGTH,
  MAX_STOP_SEQUENCES,
  MAX_STOP_SEQUENCE_BYTES,
  MAX_URL_LENGTH,
} from '../config.js';

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

/**
 * Validate that a string is an HTTP/HTTPS URL with a host, without credentials,
 * and within the maximum length permitted by DeepSeek APIs.
 */
export function validateHttpUrl(rawUrl: string, label = 'url'): string {
  const url = rawUrl.trim();
  if (url.length === 0) {
    throw new ValidationError(`Invalid ${label}: URL must not be empty.`);
  }
  if (url.length > MAX_URL_LENGTH) {
    throw new ValidationError(
      `Invalid ${label}: URL length (${url.length}) exceeds maximum of ${MAX_URL_LENGTH} characters.`,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ValidationError(`Invalid ${label}: "${url}" is not a valid URL.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ValidationError(`Invalid ${label}: only http and https URLs are supported.`);
  }
  if (!parsed.hostname) {
    throw new ValidationError(`Invalid ${label}: URL must include a host.`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new ValidationError(`Invalid ${label}: URL must not include a username or password.`);
  }
  return url;
}

const FILENAME_CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/;

/**
 * Validate a bare filename (no directory traversal, path separators, control chars,
 * or Windows drive colons) for multipart uploads and artifact storage.
 */
export function sanitizeFilename(
  rawFilename: string,
  labelOrMaxBytes: string | number = 'filename',
  maxBytes: number = MAX_FILENAME_BYTES,
): string {
  const label = typeof labelOrMaxBytes === 'string' ? labelOrMaxBytes : 'filename';
  const effectiveMaxBytes = typeof labelOrMaxBytes === 'number' ? labelOrMaxBytes : maxBytes;

  if (rawFilename.includes('/') || rawFilename.includes('\\') || rawFilename.includes('\0')) {
    throw new ValidationError(`Invalid ${label}: filename must not contain path separators or null bytes.`);
  }
  if (FILENAME_CONTROL_CHAR_REGEX.test(rawFilename)) {
    throw new ValidationError(`Invalid ${label}: filename must not contain ASCII control characters.`);
  }

  const trimmed = rawFilename.trim();
  if (trimmed.length === 0) {
    throw new ValidationError(`Invalid ${label}: filename must not be empty.`);
  }
  if (trimmed === '.' || trimmed === '..') {
    throw new ValidationError(`Invalid ${label}: filename cannot be "." or "..".`);
  }
  if (trimmed.includes(':')) {
    throw new ValidationError(`Invalid ${label}: filename must not contain ":" (drive-prefix or reserved separator).`);
  }
  const byteLength = Buffer.byteLength(trimmed, 'utf8');
  if (byteLength > effectiveMaxBytes) {
    throw new ValidationError(
      `Invalid ${label}: filename UTF-8 byte length (${byteLength}) exceeds maximum of ${effectiveMaxBytes} bytes.`,
    );
  }
  return trimmed;
}

const HAN_CHAR_REGEX = /\p{Script=Han}/u;

/**
 * Strip common Markdown syntax delimiters for a closer pre-flight estimate of
 * DeepSeek TTS billed characters when `filter_markdown: true`.
 */
export function stripMarkdownForTtsEstimate(text: string): string {
  const lines = text.split(/\r?\n/).map((line) => {
    const trimmed = line.trim();
    // Drop fenced code block delimiter lines (e.g. ```ts, ```, ~~~).
    if (/^(?:`{3,}|~{3,})[^`~]*$/.test(trimmed)) {
      return '';
    }
    // Drop horizontal rules (---, ***, ___).
    if (/^(?:[-*_]\s*){3,}$/.test(trimmed)) {
      return '';
    }
    // Strip ATX heading markers, blockquote markers, and list bullets/numbers.
    return line
      .replace(/^\s*#{1,6}\s+/, '')
      .replace(/^\s*(?:>\s?)+/, '')
      .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '');
  });

  return lines
    .join('\n')
    // Images ![alt](url) -> alt, links [text](url) -> text.
    .replace(/!\[([^\]]*)\]\([^)\r\n]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)\r\n]*\)/g, '$1')
    // Inline code backticks `code` -> code.
    .replace(/`([^`\r\n]+)`/g, '$1')
    // Bold/italic/strikethrough delimiters (avoid touching math like `2 * 3 * 4` or `foo_bar`).
    .replace(/\*\*\*(\S(?:[^*\r\n]*\S)?)\*\*\*/g, '$1')
    .replace(/\*\*(\S(?:[^*\r\n]*\S)?)\*\*/g, '$1')
    .replace(/(^|[^\w*])\*(\S(?:[^*\r\n]*\S)?)\*(?![\w*])/g, '$1$2')
    .replace(/___(\S(?:[^_\r\n]*\S)?)___/g, '$1')
    .replace(/__(\S(?:[^_\r\n]*\S)?)__/g, '$1')
    .replace(/(^|[^\w_])_(\S(?:[^_\r\n]*\S)?)_(?![\w_])/g, '$1$2')
    .replace(/~~(\S(?:[^~\r\n]*\S)?)~~/g, '$1');
}

/**
 * Estimate billed character count according to DeepSeek TTS billing rules:
 * each Chinese (Han) character counts as 2 characters; every other Unicode
 * character counts as 1.
 */
export function countTtsBilledChars(text: string): number {
  let count = 0;
  for (const ch of text) {
    count += HAN_CHAR_REGEX.test(ch) ? 2 : 1;
  }
  return count;
}

/**
 * Validate a DeepSeek file identifier before interpolating it into a URL path.
 */
export function validateFileId(rawFileId: string): string {
  const trimmed = rawFileId.trim();
  if (trimmed.length === 0) {
    throw new ValidationError('Invalid file_id: must not be empty.');
  }
  if (trimmed === '.' || trimmed === '..') {
    throw new ValidationError('Invalid file_id: cannot be "." or "..".');
  }
  if (/[\/\\\0?#\s]/.test(trimmed)) {
    throw new ValidationError(
      'Invalid file_id: must not contain whitespace, path separators, or URL delimiters.',
    );
  }
  return trimmed;
}

export function isNonWhitespace(value: string): boolean {
  return value.trim().length > 0;
}

export const FUNCTION_NAME_REGEX = /^[a-zA-Z0-9_-]+$/;

/**
 * Validate that a string does not exceed a UTF-8 byte length limit.
 */
export function validateUtf8MaxBytes(value: string, maxBytes: number, label: string): string {
  const bytes = Buffer.byteLength(value, 'utf8');
  if (bytes > maxBytes) {
    throw new ValidationError(
      `Invalid ${label}: UTF-8 byte length (${bytes}) exceeds maximum of ${maxBytes} bytes.`,
    );
  }
  return value;
}

/**
 * Validate a function/tool name against DeepSeek's identifier rules.
 */
export function validateFunctionName(name: string, label = 'name'): string {
  if (name.length === 0) {
    throw new ValidationError(`Invalid ${label}: must not be empty.`);
  }
  if (name.length > MAX_FUNCTION_NAME_LENGTH) {
    throw new ValidationError(
      `Invalid ${label}: length (${name.length}) exceeds maximum of ${MAX_FUNCTION_NAME_LENGTH} characters.`,
    );
  }
  if (!FUNCTION_NAME_REGEX.test(name)) {
    throw new ValidationError(
      `Invalid ${label}: must match ${FUNCTION_NAME_REGEX.source}.`,
    );
  }
  return name;
}

/**
 * Validate stop / stop_sequences values (1-16 non-empty strings, each <= 512 UTF-8 bytes).
 */
export function validateStopSequences(
  stop: string | string[],
  label = 'stop',
): string | string[] {
  const items = Array.isArray(stop) ? stop : [stop];
  if (items.length === 0) {
    throw new ValidationError(`Invalid ${label}: must contain at least 1 stop sequence.`);
  }
  if (items.length > MAX_STOP_SEQUENCES) {
    throw new ValidationError(
      `Invalid ${label}: count (${items.length}) exceeds maximum of ${MAX_STOP_SEQUENCES} sequences.`,
    );
  }
  for (let i = 0; i < items.length; i += 1) {
    const seq = items[i]!;
    if (seq.length === 0) {
      throw new ValidationError(`Invalid ${label}[${i}]: stop sequence must not be empty.`);
    }
    validateUtf8MaxBytes(seq, MAX_STOP_SEQUENCE_BYTES, `${label}[${i}]`);
  }
  return stop;
}

const IMAGE_DATA_URL_REGEX = /^data:image\/(jpeg|png|gif|webp);base64,([A-Za-z0-9+/]+={0,2})$/;

/**
 * Validate an image reference that may be either an HTTP/HTTPS URL (max 8,192 chars, no credentials)
 * or a base64-encoded image data URL (JPEG, PNG, GIF, WebP).
 */
export function validateImageUrlOrDataUrl(rawUrl: string, label = 'image_url'): string {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    throw new ValidationError(`Invalid ${label}: must not be empty.`);
  }
  if (trimmed.startsWith('data:')) {
    const match = IMAGE_DATA_URL_REGEX.exec(trimmed);
    const payload = match?.[2];
    if (!payload || payload.length % 4 !== 0 || payload === '====' || payload.endsWith('===')) {
      throw new ValidationError(
        `Invalid ${label}: data URL must be base64-encoded JPEG, PNG, GIF, or WebP (e.g. data:image/jpeg;base64,...).`,
      );
    }
    return trimmed;
  }
  return validateHttpUrl(trimmed, label);
}
