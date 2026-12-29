// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import { DeepSeekApiError } from '../client.js';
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

export function formatErrorResult(error: unknown) {
  let message: string;

  if (error instanceof DeepSeekApiError) {
    message = error.message;
  } else if (error instanceof ValidationError) {
    message = error.message;
  } else if (error instanceof Error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') {
      message = `Request timed out or was aborted: ${error.message}`;
    } else {
      message = error.message;
    }
  } else {
    message = String(error);
  }

  return {
    isError: true,
    content: [{ type: 'text' as const, text: message }],
  };
}
