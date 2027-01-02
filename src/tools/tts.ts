// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { isArtifactBackendError, type ArtifactBackend } from '../artifacts.js';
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
  validateTtsOutputPathPreFlight,
  writeStreamToFileAtomic,
} from '../utils/files.js';
import { formatErrorResult, type ToolContentBlock } from '../utils/results.js';
import {
  ValidationError,
  countTtsBilledChars,
  isNonWhitespace,
  stripMarkdownForTtsEstimate,
} from '../utils/validation.js';

const MAX_TTS_JSON_ERROR_READ_BYTES = 4096;
const MAX_TTS_JSON_ERROR_CHARS = 500;

async function readBoundedErrorText(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<string> {
  const body = response.body;
  if (!body) {
    return '';
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (totalBytes < maxBytes) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      const remaining = maxBytes - totalBytes;
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(slice);
      totalBytes += slice.byteLength;
      if (totalBytes >= maxBytes) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
  } catch (error) {
    if (
      signal?.aborted ||
      (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'))
    ) {
      throw error;
    }
    // Best-effort read of unexpected JSON body.
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, totalBytes).toString('utf8');
}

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
  overwrite: z
    .boolean()
    .optional()
    .describe('Allow overwriting an existing file at output_path. Default: false.'),
  return_audio: z
    .enum(['auto', 'always', 'never', 'text_base64'])
    .default('auto')
    .describe(
      'Controls inline audio delivery: "auto" (default, attaches an MCP audio block when size <= DEEPSEEK_TTS_MAX_INLINE_BYTES, default 1 MiB), "always" (always attaches MCP audio block), "text_base64" (embeds audio_base64 inside JSON text for clients that drop binary audio blocks), or "never" (return file path and metadata only).',
    ),
});

export interface TtsRemoteSchemaOptions {
  allowArtifacts?: boolean;
  artifactBasePath?: string;
}

export function buildTtsRemoteInputSchema(options: TtsRemoteSchemaOptions = {}) {
  const allowArtifacts = options.allowArtifacts ?? true;
  const artifactPath = options.artifactBasePath ?? '/mcp/artifacts';

  const returnAudioSchema = allowArtifacts
    ? z
        .enum(['auto', 'always', 'text_base64', 'artifact_only'])
        .default('auto')
        .describe(
          `Controls audio delivery in HTTP mode (nothing is written to disk): "auto" / "always" attaches an MCP binary audio block AND stores an ephemeral in-memory artifact (returning artifact_id and download_path/download_url under ${artifactPath}/:id); "text_base64" embeds audio_base64 directly inside the JSON text response (works in MCP clients that drop binary audio blocks); "artifact_only" omits inline audio and returns only metadata + artifact_id/download_path (ideal for large audio or direct TTS -> deepseek_asr pipelines).`,
        )
    : z
        .enum(['auto', 'always', 'text_base64'])
        .default('auto')
        .describe(
          'Controls audio delivery in HTTP mode (nothing is written to disk): "auto" / "always" attaches an MCP binary audio block; "text_base64" embeds audio_base64 directly inside the JSON text response for MCP clients that drop binary audio blocks.',
        );

  return z.strictObject(
    {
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
      return_audio: returnAudioSchema,
    },
    {
      error: (issue) =>
        issue.code === 'unrecognized_keys'
          ? `Unsupported parameter(s) in HTTP mode: ${(issue as { keys?: string[] }).keys?.join(', ') ?? 'unknown'}. Local output_path is disabled in HTTP mode; refresh your MCP client tool schemas and use return_audio ("auto", "text_base64"${allowArtifacts ? ', or "artifact_only"' : ''}) instead.`
          : undefined,
    },
  );
}

export const ttsRemoteInputSchema = buildTtsRemoteInputSchema();

export const ttsOutputSchema = z.looseObject({
  output_path: z.string(),
  format: z.enum(['wav', 'pcm']),
  mime_type: z.enum(['audio/wav', 'audio/pcm']),
  voice_id: z.enum(['stella', 'tide']),
  filter_markdown: z.boolean(),
  byte_length: z.number(),
  audio_included: z.boolean(),
  audio_base64: z.string().optional(),
  billed_char_estimate: z.number(),
  note: z.string().optional(),
});

export const ttsRemoteOutputSchema = z.looseObject({
  artifact_id: z.string().optional(),
  download_path: z.string().optional(),
  download_url: z.string().optional(),
  expires_at: z.number().optional(),
  audio_base64: z.string().optional(),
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
  artifactStore?: ArtifactBackend;
  artifactOwnerKeyHash?: string;
  artifactBasePath?: string;
  artifactPublicBaseUrl?: string;
  artifactRequiresAuthToken?: boolean;
}

interface TtsToolArgs {
  text: string;
  voice_id: 'stella' | 'tide';
  format: 'wav' | 'pcm';
  filter_markdown: boolean;
  output_path?: string;
  overwrite?: boolean;
  return_audio: 'auto' | 'always' | 'never' | 'text_base64' | 'artifact_only';
}

function buildGeneratedAudioFilename(format: 'wav' | 'pcm'): string {
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  return `tts-${timestamp}-${randomUUID().slice(0, 8)}.${format}`;
}

export function registerTtsTool(
  server: McpServer,
  client: DeepSeekClient,
  options: RegisterTtsToolOptions = {},
): void {
  const allowLocalFiles = options.allowLocalFiles ?? true;
  const maxTtsBytes = options.maxTtsBytes ?? DEFAULT_HTTP_MAX_TTS_BYTES;
  const allowArtifacts = !allowLocalFiles && options.artifactStore !== undefined;
  const artifactBasePath = options.artifactBasePath ?? '/mcp/artifacts';
  const artifactAuthHint = options.artifactRequiresAuthToken
    ? 'your Authorization and X-DeepSeek-API-Key headers'
    : 'your API key header (X-DeepSeek-API-Key or Authorization)';

  const inputSchema = allowLocalFiles
    ? ttsInputSchema
    : buildTtsRemoteInputSchema({ allowArtifacts, artifactBasePath });
  const outputSchema = allowLocalFiles ? ttsOutputSchema : ttsRemoteOutputSchema;

  const description = allowLocalFiles
    ? 'Convert text to natural speech via POST /v1/tools/tts (HTTP streaming mode; WebSocket streaming is not included). Saves audio atomically to output_path (or an auto-generated file in DEEPSEEK_TTS_OUTPUT_DIR) and optionally returns an inline Base64 MCP audio block or JSON audio_base64. Supports up to 30 minutes of audio.'
    : allowArtifacts
      ? `Convert text to natural speech via POST /v1/tools/tts (HTTP streaming mode; WebSocket streaming is not included). In HTTP mode, nothing is written to disk and output_path is disabled (capped by MCP_HTTP_MAX_TTS_BYTES). Synthesized audio is stored in an ephemeral in-memory artifact (returning artifact_id usable directly in deepseek_asr and downloadable via GET ${artifactBasePath}/:id with ${artifactAuthHint}) and delivered per return_audio: "auto"/"always" (MCP audio block + artifact), "text_base64" (audio_base64 inside JSON text for clients that drop binary audio blocks), or "artifact_only" (metadata + artifact reference only).`
      : 'Convert text to natural speech via POST /v1/tools/tts (HTTP streaming mode; WebSocket streaming is not included). In HTTP mode, nothing is written to disk and output_path is disabled: the upstream audio response is forwarded in memory (capped by MCP_HTTP_MAX_TTS_BYTES) as an MCP binary audio block ("auto"/"always") or embedded as audio_base64 inside JSON text ("text_base64" for clients that drop binary audio blocks).';

  server.registerTool(
    'deepseek_tts',
    {
      title: 'DeepSeek Text to Speech',
      description,
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: !allowLocalFiles,
        destructiveHint: allowLocalFiles,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (rawInput: unknown, ctx?: ServerContext) => {
      const input = rawInput as TtsToolArgs;
      try {
        const signal = ctx?.mcpReq?.signal;
        const textForBilling = input.filter_markdown
          ? stripMarkdownForTtsEstimate(input.text)
          : input.text;
        const billedChars = countTtsBilledChars(textForBilling);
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
        const allowOverwrite = Boolean(input.overwrite);

        // Require a DeepSeek API key before probing local output paths or creating artifacts.
        client.requireApiKey();

        if (!allowLocalFiles && input.return_audio === 'artifact_only') {
          if (!options.artifactStore || !options.artifactOwnerKeyHash) {
            throw new ValidationError(
              'Unable to store TTS audio as an ephemeral artifact: artifact storage is unavailable for this request. Retry with return_audio: "auto" or "text_base64".',
            );
          }
        }

        let targetPath: string | undefined;
        if (allowLocalFiles) {
          targetPath = resolveTtsOutputPath(input.output_path, config.ttsOutputDir, input.format, {
            allowedLocalDirs: config.allowedLocalDirs,
            signal,
          });
          await validateTtsOutputPathPreFlight(targetPath, {
            allowOverwrite,
            allowedLocalDirs: config.allowedLocalDirs,
          });
        }

        return await client.requestStreamWithConsumer(
          '/v1/tools/tts',
          requestBody,
          config.ttsTimeoutMs,
          async (response) => {
            const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
            if (contentType.includes('application/json')) {
              const rawErrorText = await readBoundedErrorText(
                response,
                MAX_TTS_JSON_ERROR_READ_BYTES,
                signal,
              );
              const redacted = client.redactErrorText(rawErrorText).trim();
              const truncated =
                redacted.length > MAX_TTS_JSON_ERROR_CHARS
                  ? `${redacted.slice(0, MAX_TTS_JSON_ERROR_CHARS)}...`
                  : redacted;
              throw new DeepSeekApiError({
                message: `DeepSeek TTS returned an unexpected JSON response: ${truncated || 'empty body'}`,
                status: response.status,
                retryable: false,
              });
            }

            if (!allowLocalFiles) {
              const effectiveMaxTtsBytes =
                input.return_audio === 'artifact_only' && options.artifactStore
                  ? Math.min(maxTtsBytes, options.artifactStore.getMaxItemBytes())
                  : maxTtsBytes;

              await assertContentLengthWithinLimit(
                response,
                effectiveMaxTtsBytes,
                'DeepSeek TTS audio response',
              );
              const audioBuffer = await readStreamToBufferWithLimit(
                response.body,
                effectiveMaxTtsBytes,
                'DeepSeek TTS audio response',
              );

              let artifactId: string | undefined;
              let downloadPath: string | undefined;
              let downloadUrl: string | undefined;
              let expiresAt: number | undefined;
              let artifactStoreFailure: string | undefined;

              if (options.artifactStore && options.artifactOwnerKeyHash) {
                try {
                  const stored = await options.artifactStore.put({
                    data: audioBuffer,
                    filename: buildGeneratedAudioFilename(input.format),
                    mimeType,
                    ownerKeyHash: options.artifactOwnerKeyHash,
                  });
                  artifactId = stored.artifact_id;
                  expiresAt = stored.expires_at;
                  downloadPath = `${artifactBasePath}/${stored.artifact_id}`;
                  if (options.artifactPublicBaseUrl) {
                    downloadUrl = `${options.artifactPublicBaseUrl}/${stored.artifact_id}`;
                  }
                } catch (err) {
                  if (isArtifactBackendError(err)) {
                    artifactStoreFailure = 'artifact store temporarily unavailable.';
                  } else if (err instanceof ValidationError) {
                    artifactStoreFailure = err.message;
                  } else {
                    artifactStoreFailure = 'artifact store temporarily unavailable.';
                  }
                }
              }

              if (input.return_audio === 'artifact_only') {
                if (!artifactId) {
                  throw new ValidationError(
                    `Unable to store TTS audio as an ephemeral artifact${artifactStoreFailure ? `: ${artifactStoreFailure}` : '.'} Retry with return_audio: "auto" or "text_base64".`,
                  );
                }
                const downloadTarget =
                  downloadUrl ?? downloadPath ?? `${artifactBasePath}/${artifactId}`;
                const metadata: TtsResultMetadata = {
                  artifact_id: artifactId,
                  ...(downloadPath ? { download_path: downloadPath } : {}),
                  ...(downloadUrl ? { download_url: downloadUrl } : {}),
                  ...(expiresAt !== undefined ? { expires_at: expiresAt } : {}),
                  format: input.format,
                  mime_type: mimeType,
                  voice_id: input.voice_id,
                  filter_markdown: input.filter_markdown,
                  byte_length: audioBuffer.byteLength,
                  audio_included: false,
                  billed_char_estimate: billedChars,
                  note: `Inline audio omitted (return_audio: "artifact_only"). Download raw ${input.format.toUpperCase()} via GET ${downloadTarget} with ${artifactAuthHint}, or pass artifact_id directly to deepseek_asr.`,
                };
                return {
                  content: [{ type: 'text' as const, text: JSON.stringify(metadata, null, 2) }],
                  structuredContent: metadata as unknown as Record<string, unknown>,
                };
              }

              if (input.return_audio === 'text_base64') {
                const metadata: TtsResultMetadata = {
                  ...(artifactId ? { artifact_id: artifactId } : {}),
                  ...(downloadPath ? { download_path: downloadPath } : {}),
                  ...(downloadUrl ? { download_url: downloadUrl } : {}),
                  ...(expiresAt !== undefined ? { expires_at: expiresAt } : {}),
                  format: input.format,
                  mime_type: mimeType,
                  voice_id: input.voice_id,
                  filter_markdown: input.filter_markdown,
                  byte_length: audioBuffer.byteLength,
                  audio_included: true,
                  audio_base64: audioBuffer.toString('base64'),
                  billed_char_estimate: billedChars,
                };
                return {
                  content: [{ type: 'text' as const, text: JSON.stringify(metadata, null, 2) }],
                  structuredContent: metadata as unknown as Record<string, unknown>,
                };
              }

              const downloadTarget = downloadUrl ?? downloadPath;
              const noteParts: string[] = [];
              if (artifactId && downloadTarget) {
                noteParts.push(
                  `If your MCP client drops binary audio blocks, download raw ${input.format.toUpperCase()} via GET ${downloadTarget} (with ${artifactAuthHint}), pass artifact_id directly to deepseek_asr, or call with return_audio: "text_base64".`,
                );
              } else {
                noteParts.push(
                  'If your MCP client drops binary audio blocks, retry with return_audio: "text_base64" to embed audio_base64 in the JSON text response.',
                );
                if (artifactStoreFailure) {
                  noteParts.push(`Ephemeral artifact storage skipped: ${artifactStoreFailure}`);
                }
              }

              const metadata: TtsResultMetadata = {
                ...(artifactId ? { artifact_id: artifactId } : {}),
                ...(downloadPath ? { download_path: downloadPath } : {}),
                ...(downloadUrl ? { download_url: downloadUrl } : {}),
                ...(expiresAt !== undefined ? { expires_at: expiresAt } : {}),
                format: input.format,
                mime_type: mimeType,
                voice_id: input.voice_id,
                filter_markdown: input.filter_markdown,
                byte_length: audioBuffer.byteLength,
                audio_included: true,
                billed_char_estimate: billedChars,
                note: noteParts.join(' '),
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

            if (config.ttsMaxBytes !== undefined) {
              await assertContentLengthWithinLimit(
                response,
                config.ttsMaxBytes,
                'DeepSeek TTS audio response',
              );
            }

            const byteLength = await writeStreamToFileAtomic(response.body, targetPath!, {
              maxBytes: config.ttsMaxBytes,
              signal,
              allowOverwrite,
              allowedLocalDirs: config.allowedLocalDirs,
            });

            const includeTextBase64 = input.return_audio === 'text_base64';
            const includeInlineAudio =
              input.return_audio === 'always' ||
              (input.return_audio === 'auto' && byteLength <= config.ttsMaxInlineBytes);

            const metadata: TtsResultMetadata = {
              output_path: targetPath!,
              format: input.format,
              mime_type: mimeType,
              voice_id: input.voice_id,
              filter_markdown: input.filter_markdown,
              byte_length: byteLength,
              audio_included: includeInlineAudio || includeTextBase64,
              billed_char_estimate: billedChars,
            };

            if (includeTextBase64) {
              const audioBuffer = await readFile(targetPath!);
              metadata.audio_base64 = audioBuffer.toString('base64');
            } else if (!includeInlineAudio && input.return_audio === 'auto') {
              metadata.note = `Inline audio omitted because size (${byteLength} bytes) exceeds DEEPSEEK_TTS_MAX_INLINE_BYTES (${config.ttsMaxInlineBytes} bytes). Read the file from output_path or call with return_audio: "always" or "text_base64".`;
            }

            const content: ToolContentBlock[] = [
              { type: 'text', text: JSON.stringify(metadata, null, 2) },
            ];

            if (includeInlineAudio) {
              const audioBuffer = await readFile(targetPath!);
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
          },
          { signal },
        );
      } catch (error) {
        return formatErrorResult(error, [client.getConfig().apiKey]);
      }
    },
  );
}
