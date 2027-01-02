// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { ArtifactBackend } from '../artifacts.js';
import type { DeepSeekClient } from '../client.js';
import {
  DEFAULT_HTTP_MAX_BODY_BYTES,
  MAX_FILENAME_BYTES,
  MAX_FILE_DOCUMENT_BYTES,
  MAX_FILE_USER_DATA_IMAGE_BYTES,
  MAX_FILE_USER_DATA_OTHER_BYTES,
} from '../config.js';
import type { FileObject } from '../types.js';
import { isSupportedImageMagic, resolveBinaryBlobInput } from '../utils/files.js';
import type { RemoteFileFetcher } from '../utils/remote-fetch.js';
import { formatErrorResult, formatJsonResult } from '../utils/results.js';
import { ValidationError, sanitizeFilename } from '../utils/validation.js';

export const filePurposeSchema = z.enum([
  'user_data',
  'text_recognition',
  'rich_layout_recognition',
]);

export const fileObjectSchema = z.looseObject({
  id: z.string(),
  object: z.string(),
  bytes: z.number(),
  created_at: z.number(),
  filename: z.string(),
  purpose: z.string(),
  expires_at: z.number().nullish(),
});

function formatApproxInlineBudget(maxBodyBytes: number): string {
  const approxRawBytes = Math.max(1, Math.floor((maxBodyBytes * 3) / 4));
  if (approxRawBytes >= 1024 * 1024) {
    const mib = Math.round((approxRawBytes / (1024 * 1024)) * 10) / 10;
    return `~${mib} MiB`;
  }
  const kib = Math.max(1, Math.round(approxRawBytes / 1024));
  return `~${kib} KiB`;
}

export interface CreateFileLocalSchemaOptions {
  allowRemoteFileUrls?: boolean;
}

export function buildCreateFileLocalInputSchema(options: CreateFileLocalSchemaOptions = {}) {
  const allowRemoteFileUrls = options.allowRemoteFileUrls ?? true;
  const allowedText = allowRemoteFileUrls
    ? 'file_path, file_base64, or file_url'
    : 'file_path or file_base64';

  const shape: Record<string, z.ZodType> = {
    purpose: filePurposeSchema.describe(
      'File purpose: "user_data" (images JPEG/PNG/GIF/WebP up to 64 MiB; plain text, spreadsheets XLSX/XLS, and ebooks EPUB/MOBI up to 32 MiB), "text_recognition" (PDF/Word/PowerPoint/images up to 100 MiB, text-only parsing), or "rich_layout_recognition" (same formats up to 100 MiB, text and figures).',
    ),
    file_path: z
      .string()
      .optional()
      .describe(`Local path to the file to upload. Provide exactly one of ${allowedText}.`),
    file_base64: z
      .string()
      .optional()
      .describe('Pure standard Base64 file contents without a "data:" prefix. Requires filename.'),
  };

  if (allowRemoteFileUrls) {
    shape.file_url = z
      .string()
      .max(8_192)
      .optional()
      .describe(
        'Public HTTP/HTTPS URL to download and upload (SSRF-protected, no credentials, max 8,192 chars). Ideal for large files without passing Base64.',
      );
  }

  shape.filename = z
    .string()
    .optional()
    .describe(
      `Bare filename (no path separators, max 512 UTF-8 bytes). Required when using file_base64; optional override when using ${allowRemoteFileUrls ? 'file_path or file_url' : 'file_path'}.`,
    );

  shape.expires_after_seconds = z
    .number()
    .int()
    .min(3_600)
    .max(2_592_000)
    .optional()
    .describe(
      'Optional file lifetime in seconds (3,600 to 2,592,000; 1 hour to 30 days). Automatically sends expires_after[anchor]=created_at. Omit to keep the file permanently.',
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

export const createFileInputSchema = buildCreateFileLocalInputSchema();

export interface CreateFileRemoteSchemaOptions {
  allowRemoteFileUrls?: boolean;
  allowArtifacts?: boolean;
  maxBodyBytes?: number;
  artifactBasePath?: string;
}

export function buildCreateFileRemoteInputSchema(options: CreateFileRemoteSchemaOptions = {}) {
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
    purpose: filePurposeSchema.describe(
      'File purpose: "user_data" (images JPEG/PNG/GIF/WebP up to 64 MiB; plain text, spreadsheets XLSX/XLS, and ebooks EPUB/MOBI up to 32 MiB), "text_recognition" (PDF/Word/PowerPoint/images up to 100 MiB, text-only parsing), or "rich_layout_recognition" (same formats up to 100 MiB, text and figures).',
    ),
    file_base64: z
      .string()
      .min(1)
      .optional()
      .describe(
        `Pure standard Base64 file contents without a "data:" prefix (requires filename). Practical inline limit is ${inlineBudget} raw bytes due to the HTTP JSON body cap; use ${allowRemoteFileUrls && allowArtifacts ? 'file_url or artifact_id' : allowRemoteFileUrls ? 'file_url' : allowArtifacts ? 'artifact_id' : 'a higher MCP_HTTP_MAX_BODY_BYTES'} for larger files. Local file_path is disabled in HTTP mode.`,
      ),
  };

  if (allowRemoteFileUrls) {
    shape.file_url = z
      .string()
      .min(1)
      .max(8_192)
      .optional()
      .describe(
        'Public HTTP/HTTPS URL to fetch server-side (SSRF-protected, no credentials, max 8,192 chars) and upload to DeepSeek up to full upstream limits (32/64/100 MiB) without Base64 overhead.',
      );
  }

  if (allowArtifacts) {
    shape.artifact_id = z
      .string()
      .min(1)
      .optional()
      .describe(
        `Ephemeral in-memory artifact_id previously staged via POST ${artifactPath} (or produced by deepseek_tts). Bypasses JSON/Base64 limits up to full upstream file limits.`,
      );
  }

  shape.filename = z
    .string()
    .min(1)
    .optional()
    .describe(
      'Bare filename (no path separators, max 512 UTF-8 bytes). Required when using file_base64; optional override when using file_url or artifact_id.',
    );

  shape.expires_after_seconds = z
    .number()
    .int()
    .min(3_600)
    .max(2_592_000)
    .optional()
    .describe(
      'Optional file lifetime in seconds (3,600 to 2,592,000; 1 hour to 30 days). Automatically sends expires_after[anchor]=created_at. Omit to keep the file permanently.',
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

export const createFileRemoteInputSchema = buildCreateFileRemoteInputSchema();

export interface RegisterCreateFileToolOptions {
  allowLocalFiles?: boolean;
  allowRemoteFileUrls?: boolean;
  remoteFileFetcher?: RemoteFileFetcher;
  maxBodyBytes?: number;
  artifactStore?: ArtifactBackend;
  artifactOwnerKeyHash?: string;
  artifactOwnerKeyHashes?: readonly string[];
  artifactBasePath?: string;
}

interface CreateFileToolArgs {
  purpose: z.infer<typeof filePurposeSchema>;
  file_path?: string;
  file_base64?: string;
  file_url?: string;
  artifact_id?: string;
  filename?: string;
  expires_after_seconds?: number;
}

export function registerCreateFileTool(
  server: McpServer,
  client: DeepSeekClient,
  options: RegisterCreateFileToolOptions = {},
): void {
  const allowLocalFiles = options.allowLocalFiles ?? true;
  const allowRemoteFileUrls = options.allowRemoteFileUrls ?? true;
  const allowArtifacts = options.artifactStore !== undefined;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_HTTP_MAX_BODY_BYTES;
  const artifactBasePath = options.artifactBasePath ?? '/mcp/artifacts';

  const inputSchema = allowLocalFiles
    ? buildCreateFileLocalInputSchema({ allowRemoteFileUrls })
    : buildCreateFileRemoteInputSchema({
        allowRemoteFileUrls,
        allowArtifacts,
        maxBodyBytes,
        artifactBasePath,
      });

  const remoteTransferNote = [
    allowRemoteFileUrls ? 'file_url (public HTTP/HTTPS URL)' : null,
    allowArtifacts ? `artifact_id (staged via POST ${artifactBasePath})` : null,
    `or pure Base64 file_base64 + filename (inline Base64 practical cap ${formatApproxInlineBudget(maxBodyBytes)} under HTTP JSON body limit)`,
  ]
    .filter((part): part is string => part !== null)
    .join(', ');

  const localSourcesNote = allowRemoteFileUrls
    ? 'a local file_path, public file_url, or pure Base64 file_base64 (with filename)'
    : 'a local file_path or pure Base64 file_base64 (with filename)';

  const description = allowLocalFiles
    ? `Upload an image or document to the DeepSeek Files API (POST /files) and receive a file_id (e.g., file-api-...) for reuse in chat requests. Accepts ${localSourcesNote}. Always sends purpose before file as required for documents. Limits: 64 MiB for images, 100 MiB for PDF/Word/PowerPoint documents, 32 MiB for plain text/spreadsheets/ebooks; filename max 512 bytes; account quotas of 25 GiB and 10,000 files. Note: for document parsing purposes, disconnecting does not cancel server-side parsing and stored files are still billed if parsing completes.`
    : `Upload an image or document to the DeepSeek Files API (POST /files) and receive a file_id (e.g., file-api-...) for reuse in chat requests. Local file_path is disabled in HTTP mode; provide ${remoteTransferNote}. Always sends purpose before file as required for documents. Upstream limits: 64 MiB for images, 100 MiB for PDF/Word/PowerPoint documents, 32 MiB for plain text/spreadsheets/ebooks; filename max 512 bytes; account quotas of 25 GiB and 10,000 files. Note: for document parsing purposes, disconnecting does not cancel server-side parsing and stored files are still billed if parsing completes.`;

  server.registerTool(
    'deepseek_create_file',
    {
      title: 'Upload File to DeepSeek',
      description,
      inputSchema,
      outputSchema: fileObjectSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (rawInput: unknown, ctx?: ServerContext) => {
      const input = rawInput as CreateFileToolArgs;
      try {
        const signal = ctx?.mcpReq?.signal;
        // Require a DeepSeek API key before fetching remote file_url or reading local files.
        client.requireApiKey();

        const config = client.getConfig();
        const isUserData = input.purpose === 'user_data';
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
          maxBytes: isUserData ? MAX_FILE_USER_DATA_IMAGE_BYTES : MAX_FILE_DOCUMENT_BYTES,
          validateSize: isUserData
            ? async (byteLength, readHeader) => {
                if (byteLength <= MAX_FILE_USER_DATA_OTHER_BYTES) {
                  return;
                }
                const header = await readHeader();
                if (!isSupportedImageMagic(header)) {
                  throw new ValidationError(
                    `Invalid file upload: non-image user_data file size (${byteLength} bytes) exceeds maximum allowed (${MAX_FILE_USER_DATA_OTHER_BYTES} bytes / 32 MiB). Only JPEG, PNG, GIF, and WebP images may be up to ${MAX_FILE_USER_DATA_IMAGE_BYTES} bytes (64 MiB).`,
                  );
                }
              }
            : undefined,
          label: 'file upload',
        });

        const safeFilename = sanitizeFilename(binary.filename, MAX_FILENAME_BYTES);

        // DeepSeek requires "purpose" before "file" when uploading documents.
        const formData = new FormData();
        formData.append('purpose', input.purpose);
        if (input.expires_after_seconds !== undefined) {
          formData.append('expires_after[anchor]', 'created_at');
          formData.append('expires_after[seconds]', String(input.expires_after_seconds));
        }
        formData.append('file', binary.blob, safeFilename);

        const result = await client.requestMultipartJson<FileObject>(
          '/files',
          formData,
          config.filesTimeoutMs,
          { signal },
        );
        return formatJsonResult(result);
      } catch (error) {
        return formatErrorResult(error, [client.getConfig().apiKey]);
      }
    },
  );
}
