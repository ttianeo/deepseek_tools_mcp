// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { ArtifactBackend } from '../artifacts.js';
import type { DeepSeekClient } from '../client.js';
import {
  DEFAULT_HTTP_MAX_BODY_BYTES,
  MAX_ASR_FILE_BYTES,
  MAX_FILENAME_BYTES,
} from '../config.js';
import type { AsrResponse } from '../types.js';
import { resolveBinaryBlobInput } from '../utils/files.js';
import type { RemoteFileFetcher } from '../utils/remote-fetch.js';
import { formatErrorResult, formatJsonResult } from '../utils/results.js';
import { sanitizeFilename } from '../utils/validation.js';

function formatApproxInlineBudget(maxBodyBytes: number): string {
  const approxRawBytes = Math.max(1, Math.floor((maxBodyBytes * 3) / 4));
  if (approxRawBytes >= 1024 * 1024) {
    const mib = Math.round((approxRawBytes / (1024 * 1024)) * 10) / 10;
    return `~${mib} MiB`;
  }
  const kib = Math.max(1, Math.round(approxRawBytes / 1024));
  return `~${kib} KiB`;
}

export interface AsrLocalSchemaOptions {
  allowRemoteFileUrls?: boolean;
}

export function buildAsrLocalInputSchema(options: AsrLocalSchemaOptions = {}) {
  const allowRemoteFileUrls = options.allowRemoteFileUrls ?? true;
  const allowedText = allowRemoteFileUrls
    ? 'file_path, file_base64, or file_url'
    : 'file_path or file_base64';

  const shape: Record<string, z.ZodType> = {
    file_path: z
      .string()
      .optional()
      .describe(
        `Local path to the audio file (16-bit PCM WAV or Ogg Opus; max 8 MiB, max 120 seconds). Provide exactly one of ${allowedText}.`,
      ),
    file_base64: z
      .string()
      .optional()
      .describe('Standard Base64 audio contents without a "data:" prefix (decoded max 8 MiB). Requires filename.'),
  };

  if (allowRemoteFileUrls) {
    shape.file_url = z
      .string()
      .max(8_192)
      .optional()
      .describe(
        'Public HTTP/HTTPS URL to fetch server-side (SSRF-protected, no credentials, max 8,192 chars) for ASR up to 8 MiB without Base64 overhead.',
      );
  }

  shape.filename = z
    .string()
    .optional()
    .describe(
      `Filename sent with the multipart upload. Required when using file_base64; optional override when using ${allowRemoteFileUrls ? 'file_path or file_url' : 'file_path'}.`,
    );

  return z.object(shape).superRefine((raw, ctx) => {
    const input = raw as {
      file_path?: string;
      file_base64?: string;
      file_url?: string;
      filename?: string;
    };
    const sources = [
      input.file_path !== undefined,
      input.file_base64 !== undefined,
      allowRemoteFileUrls && input.file_url !== undefined,
    ].filter(Boolean).length;
    if (sources !== 1) {
      ctx.addIssue({
        code: 'custom',
        message: `Provide exactly one of ${allowedText}.`,
      });
    }
    if (input.file_base64 !== undefined && (!input.filename || input.filename.trim() === '')) {
      ctx.addIssue({
        code: 'custom',
        path: ['filename'],
        message: 'filename is required when providing file_base64.',
      });
    }
  });
}

export const asrInputSchema = buildAsrLocalInputSchema();

export const asrOutputSchema = z.looseObject({
  request_id: z.string(),
  text: z.string(),
  duration_ms: z.number().nullish(),
});

export interface AsrRemoteSchemaOptions {
  allowRemoteFileUrls?: boolean;
  allowArtifacts?: boolean;
  maxBodyBytes?: number;
  artifactBasePath?: string;
}

export function buildAsrRemoteInputSchema(options: AsrRemoteSchemaOptions = {}) {
  const allowRemoteFileUrls = options.allowRemoteFileUrls ?? true;
  const allowArtifacts = options.allowArtifacts ?? true;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_HTTP_MAX_BODY_BYTES;
  const inlineBudget = formatApproxInlineBudget(maxBodyBytes);
  const artifactPath = options.artifactBasePath ?? '/mcp/artifacts';

  const allowedList: string[] = ['file_base64'];
  if (allowRemoteFileUrls) allowedList.push('file_url');
  if (allowArtifacts) allowedList.push('artifact_id');
  const allowedText = allowedList.join(', ');

  const shape: Record<string, z.ZodType> = {
    file_base64: z
      .string()
      .min(1)
      .optional()
      .describe(
        `Standard Base64 audio contents without a "data:" prefix (16-bit PCM WAV or Ogg Opus; requires filename). Practical inline limit is ${inlineBudget} raw bytes due to the HTTP JSON body cap; use ${allowRemoteFileUrls && allowArtifacts ? 'file_url or artifact_id' : allowRemoteFileUrls ? 'file_url' : allowArtifacts ? 'artifact_id' : 'a higher MCP_HTTP_MAX_BODY_BYTES'} for larger audio up to 8 MiB. Local file_path is disabled in HTTP mode.`,
      ),
  };

  if (allowRemoteFileUrls) {
    shape.file_url = z
      .string()
      .min(1)
      .max(8_192)
      .optional()
      .describe(
        'Public HTTP/HTTPS URL to fetch server-side (SSRF-protected, no credentials, max 8,192 chars) for ASR up to 8 MiB without Base64 overhead.',
      );
  }

  if (allowArtifacts) {
    shape.artifact_id = z
      .string()
      .min(1)
      .optional()
      .describe(
        `Ephemeral in-memory artifact_id returned by deepseek_tts (enabling direct TTS -> ASR round-trips with zero Base64) or uploaded via POST ${artifactPath}.`,
      );
  }

  shape.filename = z
    .string()
    .min(1)
    .optional()
    .describe(
      'Filename sent with the multipart upload (bare filename, no path separators). Required when using file_base64; optional override when using file_url or artifact_id.',
    );

  return z
    .strictObject(shape, {
      error: (issue) =>
        issue.code === 'unrecognized_keys'
          ? `Unsupported parameter(s) in HTTP mode: ${(issue as { keys?: string[] }).keys?.join(', ') ?? 'unknown'}. Local file_path is disabled in HTTP mode; refresh your MCP client tool schemas and provide one of ${allowedText}.`
          : undefined,
    })
    .superRefine((raw, ctx) => {
      const input = raw as {
        file_base64?: string;
        file_url?: string;
        artifact_id?: string;
        filename?: string;
      };
      const sources = [
        input.file_base64 !== undefined,
        allowRemoteFileUrls && input.file_url !== undefined,
        allowArtifacts && input.artifact_id !== undefined,
      ].filter(Boolean).length;
      if (sources !== 1) {
        ctx.addIssue({
          code: 'custom',
          message: `Provide exactly one of ${allowedText}.`,
        });
      }
      if (input.file_base64 !== undefined && (!input.filename || input.filename.trim() === '')) {
        ctx.addIssue({
          code: 'custom',
          path: ['filename'],
          message: 'filename is required when providing file_base64.',
        });
      }
    });
}

export const asrRemoteInputSchema = buildAsrRemoteInputSchema();

export interface RegisterAsrToolOptions {
  allowLocalFiles?: boolean;
  allowRemoteFileUrls?: boolean;
  remoteFileFetcher?: RemoteFileFetcher;
  maxBodyBytes?: number;
  artifactStore?: ArtifactBackend;
  artifactOwnerKeyHash?: string;
  artifactOwnerKeyHashes?: readonly string[];
  artifactBasePath?: string;
}

interface AsrToolArgs {
  file_path?: string;
  file_base64?: string;
  file_url?: string;
  artifact_id?: string;
  filename?: string;
}

export function registerAsrTool(
  server: McpServer,
  client: DeepSeekClient,
  options: RegisterAsrToolOptions = {},
): void {
  const allowLocalFiles = options.allowLocalFiles ?? true;
  const allowRemoteFileUrls = options.allowRemoteFileUrls ?? true;
  const allowArtifacts = options.artifactStore !== undefined;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_HTTP_MAX_BODY_BYTES;
  const artifactBasePath = options.artifactBasePath ?? '/mcp/artifacts';

  const inputSchema = allowLocalFiles
    ? buildAsrLocalInputSchema({ allowRemoteFileUrls })
    : buildAsrRemoteInputSchema({
        allowRemoteFileUrls,
        allowArtifacts,
        maxBodyBytes,
        artifactBasePath,
      });

  const remoteTransferNote = [
    allowArtifacts ? `artifact_id (from deepseek_tts or POST ${artifactBasePath})` : null,
    allowRemoteFileUrls ? 'file_url (public HTTP/HTTPS URL)' : null,
    `or pure Base64 file_base64 + filename (inline Base64 practical cap ${formatApproxInlineBudget(maxBodyBytes)} under HTTP JSON body limit)`,
  ]
    .filter((part): part is string => part !== null)
    .join(', ');

  const localSourcesNote = allowRemoteFileUrls
    ? 'a local file_path, public file_url, or pure Base64 file_base64 (with filename)'
    : 'a local file_path or pure Base64 file_base64 (with filename)';

  const description = allowLocalFiles
    ? `Transcribe an audio file into text using the DeepSeek ASR API. Accepts ${localSourcesNote}. Supported formats: 16-bit PCM WAV (8/16/22.05/24/32/44.1/48 kHz) or Ogg Opus, mono or stereo (left channel recognized for stereo). Limits: 8 MiB, 120 seconds, 50 concurrent requests per account. Language is detected automatically. If file_url fails due to transient network errors (e.g. ECONNRESET) or host restrictions/404, retry once or fall back to file_path or file_base64.`
    : `Transcribe an audio file into text using the DeepSeek ASR API. Local file_path is disabled in HTTP mode; provide ${remoteTransferNote}. Supported formats: 16-bit PCM WAV (8/16/22.05/24/32/44.1/48 kHz) or Ogg Opus, mono or stereo (left channel recognized for stereo). Upstream limits: 8 MiB, 120 seconds, 50 concurrent requests per account. Language is detected automatically. If file_url fails due to transient network errors (e.g. ECONNRESET) or host restrictions/404, retry once or fall back to ${allowArtifacts ? 'artifact_id or file_base64' : 'file_base64'}.`;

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
    async (rawInput: unknown, ctx?: ServerContext) => {
      const input = rawInput as AsrToolArgs;
      try {
        const signal = ctx?.mcpReq?.signal;
        // Require a DeepSeek API key before fetching remote file_url or reading local files.
        client.requireApiKey();

        const config = client.getConfig();
        const binary = await resolveBinaryBlobInput({
          filePath: allowLocalFiles ? input.file_path : undefined,
          fileBase64: input.file_base64,
          fileUrl: allowRemoteFileUrls ? input.file_url : undefined,
          artifactId: allowArtifacts ? input.artifact_id : undefined,
          filename: input.filename,
          allowLocalFiles,
          allowRemoteFileUrls,
          allowedLocalDirs: config.allowedLocalDirs,
          signal,
          remoteFileFetcher: options.remoteFileFetcher,
          remoteFetchTimeoutMs: config.timeoutMs,
          artifactStore: options.artifactStore,
          ownerKeyHash: options.artifactOwnerKeyHash,
          ownerKeyHashes: options.artifactOwnerKeyHashes,
          maxBytes: MAX_ASR_FILE_BYTES,
          label: 'ASR',
        });

        const safeFilename = sanitizeFilename(binary.filename, MAX_FILENAME_BYTES);

        const formData = new FormData();
        formData.append('file', binary.blob, safeFilename);

        const result = await client.requestMultipartJson<AsrResponse>(
          '/v1/tools/asr',
          formData,
          config.asrTimeoutMs,
          { signal },
        );
        return formatJsonResult(result);
      } catch (error) {
        return formatErrorResult(error, [client.getConfig().apiKey]);
      }
    },
  );
}
