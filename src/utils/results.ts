// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import { DeepSeekApiError } from '../client.js';
import { redactSecrets } from '../logger.js';
import { ValidationError } from './validation.js';

export interface ToolTextContent {
  type: 'text';
  text: string;
}

export interface ToolAudioContent {
  type: 'audio';
  data: string;
  mimeType: string;
}

export type ToolContentBlock = ToolTextContent | ToolAudioContent;

export function formatJsonResult<T extends Record<string, unknown>>(data: T) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
  };
}

function extractNonErrorMessage(error: unknown): string {
  if (typeof error === 'string') {
    const trimmed = error.trim();
    return trimmed.length > 0 ? trimmed : 'Unexpected error.';
  }
  if (typeof error === 'object' && error !== null) {
    if ('message' in error && typeof (error as { message?: unknown }).message === 'string') {
      const msg = (error as { message: string }).message.trim();
      if (msg.length > 0) {
        return msg;
      }
    }
    try {
      const serialized = JSON.stringify(error);
      if (serialized && serialized !== '{}') {
        return serialized.slice(0, 500);
      }
    } catch {
      // Fall through to generic message
    }
    return 'Unexpected error.';
  }
  return String(error);
}

export function formatErrorResult(
  error: unknown,
  secrets?: ReadonlyArray<string | undefined>,
) {
  let message: string;

  if (error instanceof DeepSeekApiError) {
    message = error.message;
  } else if (error instanceof ValidationError) {
    message = error.message;
  } else if (error instanceof Error) {
    const detail = error.message.trim();
    if (error.name === 'TimeoutError') {
      message = /^request timed out/i.test(detail)
        ? detail
        : `Request timed out: ${detail || 'operation timed out.'}`;
    } else if (error.name === 'AbortError') {
      message = /^request (was )?aborted/i.test(detail)
        ? detail
        : `Request was aborted: ${detail || 'operation aborted.'}`;
    } else {
      message = detail || error.name || 'Unexpected error.';
    }
  } else {
    message = extractNonErrorMessage(error);
  }

  const sanitized = redactSecrets(message, [
    ...(secrets ?? []),
    process.env.DEEPSEEK_API_KEY,
    process.env.MCP_HTTP_AUTH_TOKEN,
    process.env.MCP_HTTP_METRICS_AUTH_TOKEN,
    process.env.MCP_HTTP_ARTIFACT_HMAC_SECRET,
    process.env.MCP_HTTP_ARTIFACT_HMAC_SECRET_PREVIOUS,
    process.env.MCP_HTTP_REDIS_URL,
    process.env.MCP_HTTP_PG_URL,
  ]);

  return {
    isError: true,
    content: [{ type: 'text' as const, text: sanitized }],
  };
}
