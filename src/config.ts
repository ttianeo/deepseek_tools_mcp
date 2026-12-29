// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import os from 'node:os';
import path from 'node:path';

export const DEFAULT_BASE_URL = 'https://api.deepseek.com';
export const DEFAULT_TIMEOUT_MS = 60_000;
export const DEFAULT_OCR_TIMEOUT_MS = 210_000;
export const DEFAULT_TTS_TIMEOUT_MS = 180_000;
export const DEFAULT_ASR_TIMEOUT_MS = 180_000;
export const DEFAULT_FILES_TIMEOUT_MS = 210_000;
export const DEFAULT_INFERENCE_TIMEOUT_MS = 300_000;
export const DEFAULT_TTS_MAX_INLINE_BYTES = 1_048_576; // 1 MiB
export const DEFAULT_TTS_OUTPUT_DIR = path.join(os.tmpdir(), 'deepseek-tools-mcp-tts');

export const MAX_URL_LENGTH = 8_192;
export const MAX_SEARCH_IMAGE_BYTES = 32 * 1024 * 1024; // 32 MiB
export const MAX_SEARCH_BODY_BYTES = 48 * 1024 * 1024; // 48 MiB
export const MAX_OCR_FILE_BYTES = 100 * 1024 * 1024; // 100 MiB
export const MAX_ASR_FILE_BYTES = 8 * 1024 * 1024; // 8 MiB
export const MAX_FILE_USER_DATA_IMAGE_BYTES = 64 * 1024 * 1024; // 64 MiB (JPEG, PNG, GIF, WebP)
export const MAX_FILE_USER_DATA_OTHER_BYTES = 32 * 1024 * 1024; // 32 MiB (plain text, spreadsheets, ebooks)
export const MAX_FILE_DOCUMENT_BYTES = 100 * 1024 * 1024; // 100 MiB
export const MAX_FILENAME_BYTES = 512;
export const MAX_TTS_BODY_BYTES = 64 * 1024; // 64 KiB
export const MAX_TTS_BILLED_CHARS = 10_000;
export const MAX_STOP_SEQUENCES = 16;
export const MAX_STOP_SEQUENCE_BYTES = 512;
export const MAX_USER_ID_BYTES = 512;
export const MAX_FUNCTION_NAME_LENGTH = 128;
export const MAX_CHAT_MAX_TOKENS = 393_216;
export const MAX_TOP_LOGPROBS = 20;

export interface DeepSeekConfig {
  apiKey?: string;
  baseUrl: string;
  timeoutMs: number;
  ocrTimeoutMs: number;
  ttsTimeoutMs: number;
  asrTimeoutMs: number;
  filesTimeoutMs: number;
  inferenceTimeoutMs: number;
  ttsOutputDir: string;
  ttsMaxInlineBytes: number;
}

function parseIntegerEnv(
  raw: string | undefined,
  name: string,
  fallback: number,
  min: number,
): number {
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid environment variable ${name}: expected an integer >= ${min}, received "${raw}".`);
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min) {
    throw new Error(`Invalid environment variable ${name}: expected an integer >= ${min}, received "${raw}".`);
  }
  return parsed;
}

function normalizeBaseUrl(raw: string | undefined): string {
  const value = (raw ?? DEFAULT_BASE_URL).trim();
  if (value === '') {
    return DEFAULT_BASE_URL;
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`Invalid environment variable DEEPSEEK_BASE_URL: "${value}" is not a valid URL.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid environment variable DEEPSEEK_BASE_URL: must use http or https protocol.`);
  }
  return value.replace(/\/+$/, '');
}

/**
 * Load runtime configuration from environment variables.
 * DEEPSEEK_API_KEY is validated lazily on tool invocation so MCP clients can
 * inspect tools/list before credentials are configured.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): DeepSeekConfig {
  const apiKey = env.DEEPSEEK_API_KEY?.trim();
  const ttsOutputDir = env.DEEPSEEK_TTS_OUTPUT_DIR?.trim() || DEFAULT_TTS_OUTPUT_DIR;

  return {
    apiKey: apiKey && apiKey.length > 0 ? apiKey : undefined,
    baseUrl: normalizeBaseUrl(env.DEEPSEEK_BASE_URL),
    timeoutMs: parseIntegerEnv(env.DEEPSEEK_TIMEOUT_MS, 'DEEPSEEK_TIMEOUT_MS', DEFAULT_TIMEOUT_MS, 1),
    ocrTimeoutMs: parseIntegerEnv(env.DEEPSEEK_OCR_TIMEOUT_MS, 'DEEPSEEK_OCR_TIMEOUT_MS', DEFAULT_OCR_TIMEOUT_MS, 1),
    ttsTimeoutMs: parseIntegerEnv(env.DEEPSEEK_TTS_TIMEOUT_MS, 'DEEPSEEK_TTS_TIMEOUT_MS', DEFAULT_TTS_TIMEOUT_MS, 1),
    asrTimeoutMs: parseIntegerEnv(env.DEEPSEEK_ASR_TIMEOUT_MS, 'DEEPSEEK_ASR_TIMEOUT_MS', DEFAULT_ASR_TIMEOUT_MS, 1),
    filesTimeoutMs: parseIntegerEnv(
      env.DEEPSEEK_FILES_TIMEOUT_MS,
      'DEEPSEEK_FILES_TIMEOUT_MS',
      DEFAULT_FILES_TIMEOUT_MS,
      1,
    ),
    inferenceTimeoutMs: parseIntegerEnv(
      env.DEEPSEEK_INFERENCE_TIMEOUT_MS,
      'DEEPSEEK_INFERENCE_TIMEOUT_MS',
      DEFAULT_INFERENCE_TIMEOUT_MS,
      1,
    ),
    ttsOutputDir,
    ttsMaxInlineBytes: parseIntegerEnv(
      env.DEEPSEEK_TTS_MAX_INLINE_BYTES,
      'DEEPSEEK_TTS_MAX_INLINE_BYTES',
      DEFAULT_TTS_MAX_INLINE_BYTES,
      0,
    ),
  };
}
