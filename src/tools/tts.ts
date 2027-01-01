// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import { readFile } from 'node:fs/promises';
import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { DeepSeekApiError, type DeepSeekClient } from '../client.js';
import {
  DEFAULT_HTTP_MAX_TTS_BYTES,
  MAX_TTS_BILLED_CHARS,
  MAX_TTS_BODY_BYTES,
} from '../config.js';
import type { TtsResultMetadata } from '../types.js';
import {
  assertContentLengthWithinLimit,
  readStreamToBufferWithLimit,
  resolveTtsOutputPath,
  writeStreamToFileAtomic,
} from '../utils/files.js';
import { formatErrorResult, type ToolContentBlock } from '../utils/results.js';
import { ValidationError, countTtsBilledChars, isNonWhitespace } from '../utils/validation.js';

export const ttsInputSchema = z.object({
  text: z
    .string()
    .min(1)
    .refine(isNonWhitespace, 'text must not be empty or whitespace-only.')
    .describe(
      'Text to synthesize into speech (auto-detected language; max 10,000 billed chars where Chinese characters count as 2 and others as 1; request body max 64 KiB).',
    ),
  voice_id: z
    .enum(['stella', 'tide'])
    .default('stella')
    .describe('Voice ID: "stella" (female, default) or "tide" (male).'),
  format: z
    .enum(['wav', 'pcm'])
    .default('wav')
    .describe('Audio format: "wav" (audio/wav, default) or "pcm" (raw 24 kHz 16-bit signed mono PCM, audio/pcm).'),
  filter_markdown: z
    .boolean()
    .default(true)
    .describe('Whether to strip Markdown formatting before synthesizing speech. Defaults to true.'),
  output_path: z
    .string()
    .optional()
    .describe('Optional local file path to save the audio. If omitted, a unique file is created under DEEPSEEK_TTS_OUTPUT_DIR (defaults to system temp directory).'),
  return_audio: z
    .enum(['auto', 'always', 'never'])
    .default('auto')
    .describe(
      'Whether to include an inline Base64 MCP audio block: "auto" (default, included when size <= DEEPSEEK_TTS_MAX_INLINE_BYTES, default 1 MiB), "always" (warning: long audio produces very large Base64), or "never" (return file path and metadata only).',
    ),
});

export const ttsRemoteInputSchema = z.strictObject({
  text: z
    .string()
    .min(1)
    .refine(isNonWhitespace, 'text must not be empty or whitespace-only.')
    .describe(
      'Text to synthesize into speech (auto-detected language; max 10,000 billed chars where Chinese characters count as 2 and others as 1; request body max 64 KiB).',
    ),
  voice_id: z
    .enum(['stella', 'tide'])
    .default('stella')
    .describe('Voice ID: "stella" (female, default) or "tide" (male).'),
  format: z
    .enum(['wav', 'pcm'])
    .default('wav')
    .describe('Audio format: "wav" (audio/wav, default) or "pcm" (raw 24 kHz 16-bit signed mono PCM, audio/pcm).'),
  filter_markdown: z
    .boolean()
    .default(true)
    .describe('Whether to strip Markdown formatting before synthesizing speech. Defaults to true.'),
  return_audio: z
    .enum(['auto', 'always'])
    .default('auto')
    .describe(
      'In HTTP mode, audio is never written to disk and is always forwarded inline as a Base64 MCP audio block (subject to MCP_HTTP_MAX_TTS_BYTES).',
    ),
});

export const ttsOutputSchema = z.looseObject({
  output_path: z.string(),
  format: z.enum(['wav', 'pcm']),
  mime_type: z.enum(['audio/wav', 'audio/pcm']),
  voice_id: z.enum(['stella', 'tide']),
  filter_markdown: z.boolean(),
  byte_length: z.number(),
  audio_included: z.boolean(),
  billed_char_estimate: z.number(),
  note: z.string().optional(),
});

export const ttsRemoteOutputSchema = z.looseObject({
  format: z.enum(['wav', 'pcm']),
  mime_type: z.enum(['audio/wav', 'audio/pcm']),
  voice_id: z.enum(['stella', 'tide']),
  filter_markdown: z.boolean(),
  byte_length: z.number(),
  audio_included: z.boolean(),
  billed_char_estimate: z.number(),
  note: z.string().optional(),
});

export interface RegisterTtsToolOptions {
  allowLocalFiles?: boolean;
  maxTtsBytes?: number;
}

export function registerTtsTool(
  server: McpServer,
  client: DeepSeekClient,
  options: RegisterTtsToolOptions = {},
): void {
  const allowLocalFiles = options.allowLocalFiles ?? true;
  const maxTtsBytes = options.maxTtsBytes ?? DEFAULT_HTTP_MAX_TTS_BYTES;
  const inputSchema = allowLocalFiles ? ttsInputSchema : ttsRemoteInputSchema;
  const outputSchema = allowLocalFiles ? ttsOutputSchema : ttsRemoteOutputSchema;
  const description = allowLocalFiles
    ? 'Convert text to natural speech via POST /v1/tools/tts (HTTP streaming mode; WebSocket streaming is not included). Saves audio atomically to output_path (or an auto-generated file in DEEPSEEK_TTS_OUTPUT_DIR) and optionally returns an inline Base64 MCP audio block. Supports up to 30 minutes of audio.'
    : 'Convert text to natural speech via POST /v1/tools/tts (HTTP streaming mode; WebSocket streaming is not included). In HTTP mode, nothing is written to disk and output_path is disabled: the upstream audio response is forwarded directly as an inline Base64 MCP audio block (capped by MCP_HTTP_MAX_TTS_BYTES).';

  server.registerTool(
    'deepseek_tts',
    {
      title: 'DeepSeek Text to Speech',
      description,
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: !allowLocalFiles,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (input: z.infer<typeof ttsInputSchema>) => {
      try {
        const billedChars = countTtsBilledChars(input.text);
        if (billedChars > MAX_TTS_BILLED_CHARS) {
          throw new ValidationError(
            `TTS text exceeds the 10,000 billed-character limit (estimated ${billedChars}; Chinese characters count as 2, others as 1).`,
          );
        }

        const requestBody = {
          text: input.text,
          voice_id: input.voice_id,
          format: input.format,
          filter_markdown: input.filter_markdown,
        };
        const bodyBytes = Buffer.byteLength(JSON.stringify(requestBody), 'utf8');
        if (bodyBytes > MAX_TTS_BODY_BYTES) {
          throw new ValidationError(
            `TTS request body size (${bodyBytes} bytes) exceeds maximum allowed (${MAX_TTS_BODY_BYTES} bytes / 64 KiB).`,
          );
        }

        const config = client.getConfig();
        const mimeType: 'audio/wav' | 'audio/pcm' = input.format === 'wav' ? 'audio/wav' : 'audio/pcm';

        const response = await client.requestStream('/v1/tools/tts', requestBody, config.ttsTimeoutMs);

        const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
        if (contentType.includes('application/json')) {
          const errorText = await response.text().catch(() => '');
          throw new DeepSeekApiError({
            message: `DeepSeek TTS returned an unexpected JSON response: ${errorText || 'empty body'}`,
            status: response.status,
            retryable: false,
          });
        }

        if (!allowLocalFiles) {
          await assertContentLengthWithinLimit(response, maxTtsBytes, 'DeepSeek TTS audio response');
          const audioBuffer = await readStreamToBufferWithLimit(
            response.body,
            maxTtsBytes,
            'DeepSeek TTS audio response',
          );
          const metadata: TtsResultMetadata = {
            format: input.format,
            mime_type: mimeType,
            voice_id: input.voice_id,
            filter_markdown: input.filter_markdown,
            byte_length: audioBuffer.byteLength,
            audio_included: true,
            billed_char_estimate: billedChars,
          };
          const content: ToolContentBlock[] = [
            { type: 'text', text: JSON.stringify(metadata, null, 2) },
            {
              type: 'audio',
              data: audioBuffer.toString('base64'),
              mimeType,
            },
          ];
          return {
            content,
            structuredContent: metadata as unknown as Record<string, unknown>,
          };
        }

        const targetPath = resolveTtsOutputPath(input.output_path, config.ttsOutputDir, input.format);
        const byteLength = await writeStreamToFileAtomic(response.body, targetPath);

        const includeInlineAudio =
          input.return_audio === 'always' ||
          (input.return_audio === 'auto' && byteLength <= config.ttsMaxInlineBytes);

        const metadata: TtsResultMetadata = {
          output_path: targetPath,
          format: input.format,
          mime_type: mimeType,
          voice_id: input.voice_id,
          filter_markdown: input.filter_markdown,
          byte_length: byteLength,
          audio_included: includeInlineAudio,
          billed_char_estimate: billedChars,
        };

        if (!includeInlineAudio && input.return_audio === 'auto') {
          metadata.note = `Inline audio omitted because size (${byteLength} bytes) exceeds DEEPSEEK_TTS_MAX_INLINE_BYTES (${config.ttsMaxInlineBytes} bytes). Read the file from output_path or call with return_audio: "always".`;
        }

        const content: ToolContentBlock[] = [
          { type: 'text', text: JSON.stringify(metadata, null, 2) },
        ];

        if (includeInlineAudio) {
          const audioBuffer = await readFile(targetPath);
          content.push({
            type: 'audio',
            data: audioBuffer.toString('base64'),
            mimeType,
          });
        }

        return {
          content,
          structuredContent: metadata as unknown as Record<string, unknown>,
        };
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );
}
