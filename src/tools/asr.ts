// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { DeepSeekClient } from '../client.js';
import { MAX_ASR_FILE_BYTES } from '../config.js';
import type { AsrResponse } from '../types.js';
import { resolveBinaryInput } from '../utils/files.js';
import { formatErrorResult, formatJsonResult } from '../utils/results.js';

export const asrInputSchema = z
  .object({
    file_path: z
      .string()
      .optional()
      .describe('Local path to the audio file (16-bit PCM WAV or Ogg Opus; max 8 MiB, max 120 seconds).'),
    file_base64: z
      .string()
      .optional()
      .describe('Standard Base64 audio contents without a "data:" prefix (decoded max 8 MiB). Requires filename.'),
    filename: z
      .string()
      .optional()
      .describe('Filename sent with the multipart upload. Required when using file_base64; optional override when using file_path.'),
  })
  .superRefine((input, ctx) => {
    const hasPath = input.file_path !== undefined;
    const hasBase64 = input.file_base64 !== undefined;
    if (hasPath === hasBase64) {
      ctx.addIssue({
        code: 'custom',
        message: 'Provide exactly one of file_path or file_base64.',
      });
    }
    if (hasBase64 && (!input.filename || input.filename.trim() === '')) {
      ctx.addIssue({
        code: 'custom',
        path: ['filename'],
        message: 'filename is required when providing file_base64.',
      });
    }
  });

export const asrOutputSchema = z.looseObject({
  request_id: z.string(),
  text: z.string(),
  duration_ms: z.number(),
});

export const asrRemoteInputSchema = z.strictObject({
  file_base64: z
    .string()
    .min(1)
    .describe('Standard Base64 audio contents without a "data:" prefix (16-bit PCM WAV or Ogg Opus; max 8 MiB, max 120 seconds). Local file_path is disabled in HTTP mode.'),
  filename: z
    .string()
    .min(1)
    .describe('Filename sent with the multipart upload (bare filename, no path separators).'),
});

export interface RegisterAsrToolOptions {
  allowLocalFiles?: boolean;
}

export function registerAsrTool(
  server: McpServer,
  client: DeepSeekClient,
  options: RegisterAsrToolOptions = {},
): void {
  const allowLocalFiles = options.allowLocalFiles ?? true;
  const inputSchema = allowLocalFiles ? asrInputSchema : asrRemoteInputSchema;
  const description = allowLocalFiles
    ? 'Transcribe an audio file into text using the DeepSeek ASR API. Accepts a local file_path or pure Base64 file_base64 (with filename). Supported formats: 16-bit PCM WAV (8/16/22.05/24/32/44.1/48 kHz) or Ogg Opus, mono or stereo (left channel recognized for stereo). Limits: 8 MiB, 120 seconds, 50 concurrent requests per account. Language is detected automatically.'
    : 'Transcribe an audio file into text using the DeepSeek ASR API. Accepts pure Base64 file_base64 with filename (local file_path is disabled in HTTP mode). Supported formats: 16-bit PCM WAV (8/16/22.05/24/32/44.1/48 kHz) or Ogg Opus, mono or stereo (left channel recognized for stereo). Limits: 8 MiB, 120 seconds, 50 concurrent requests per account. Language is detected automatically.';

  server.registerTool(
    'deepseek_asr',
    {
      title: 'DeepSeek Speech to Text',
      description,
      inputSchema,
      outputSchema: asrOutputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (input: z.infer<typeof asrInputSchema>) => {
      try {
        const binary = await resolveBinaryInput({
          filePath: allowLocalFiles ? input.file_path : undefined,
          fileBase64: input.file_base64,
          filename: input.filename,
          allowLocalFiles,
          maxBytes: MAX_ASR_FILE_BYTES,
          label: 'ASR',
        });

        const formData = new FormData();
        formData.append('file', new Blob([new Uint8Array(binary.data)]), binary.filename);

        const result = await client.requestMultipartJson<AsrResponse>(
          '/v1/tools/asr',
          formData,
          client.getConfig().asrTimeoutMs,
        );
        return formatJsonResult(result);
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );
}
