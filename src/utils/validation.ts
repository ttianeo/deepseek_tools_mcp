// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import { MAX_URL_LENGTH } from '../config.js';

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

/**
 * Validate a bare filename (no directory traversal or path separators) for multipart uploads.
 */
export function sanitizeFilename(rawFilename: string, label = 'filename'): string {
  const trimmed = rawFilename.trim();
  if (trimmed.length === 0) {
    throw new ValidationError(`Invalid ${label}: filename must not be empty.`);
  }
  if (trimmed === '.' || trimmed === '..') {
    throw new ValidationError(`Invalid ${label}: filename cannot be "." or "..".`);
  }
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('\0')) {
    throw new ValidationError(`Invalid ${label}: filename must not contain path separators or null bytes.`);
  }
  return trimmed;
}

const HAN_CHAR_REGEX = /\p{Script=Han}/u;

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
