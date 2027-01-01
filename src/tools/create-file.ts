// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { DeepSeekClient } from '../client.js';
import {
  MAX_FILENAME_BYTES,
  MAX_FILE_DOCUMENT_BYTES,
  MAX_FILE_USER_DATA_IMAGE_BYTES,
  MAX_FILE_USER_DATA_OTHER_BYTES,
} from '../config.js';
import type { FileObject } from '../types.js';
import { isSupportedImageMagic, resolveBinaryBlobInput } from '../utils/files.js';
import { formatErrorResult, formatJsonResult } from '../utils/results.js';
import { ValidationError } from '../utils/validation.js';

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
  expires_at: z.number().optional(),
});

export const createFileInputSchema = z
  .object({
    purpose: filePurposeSchema.describe(
      'File purpose: "user_data" (images JPEG/PNG/GIF/WebP up to 64 MiB; plain text, spreadsheets XLSX/XLS, and ebooks EPUB/MOBI up to 32 MiB), "text_recognition" (PDF/Word/PowerPoint/images up to 100 MiB, text-only parsing), or "rich_layout_recognition" (same formats up to 100 MiB, text and figures).',
    ),
    file_path: z
      .string()
      .optional()
      .describe('Local path to the file to upload. Provide exactly one of file_path or file_base64.'),
    file_base64: z
      .string()
      .optional()
      .describe('Pure standard Base64 file contents without a "data:" prefix. Requires filename.'),
    filename: z
      .string()
      .optional()
      .describe('Bare filename (no path separators, max 512 UTF-8 bytes). Required when using file_base64; optional override when using file_path.'),
    expires_after_seconds: z
      .number()
      .int()
      .min(3_600)
      .max(2_592_000)
      .optional()
      .describe(
        'Optional file lifetime in seconds (3,600 to 2,592,000; 1 hour to 30 days). Automatically sends expires_after[anchor]=created_at. Omit to keep the file permanently.',
      ),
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

export const createFileRemoteInputSchema = z.strictObject({
  purpose: filePurposeSchema.describe(
    'File purpose: "user_data" (images JPEG/PNG/GIF/WebP up to 64 MiB; plain text, spreadsheets XLSX/XLS, and ebooks EPUB/MOBI up to 32 MiB), "text_recognition" (PDF/Word/PowerPoint/images up to 100 MiB, text-only parsing), or "rich_layout_recognition" (same formats up to 100 MiB, text and figures).',
  ),
  file_base64: z
    .string()
    .min(1)
    .describe('Pure standard Base64 file contents without a "data:" prefix. Local file_path is disabled in HTTP mode.'),
  filename: z
    .string()
    .min(1)
    .describe('Bare filename (no path separators, max 512 UTF-8 bytes).'),
  expires_after_seconds: z
    .number()
    .int()
    .min(3_600)
    .max(2_592_000)
    .optional()
    .describe(
      'Optional file lifetime in seconds (3,600 to 2,592,000; 1 hour to 30 days). Automatically sends expires_after[anchor]=created_at. Omit to keep the file permanently.',
    ),
});

export interface RegisterCreateFileToolOptions {
  allowLocalFiles?: boolean;
}

export function registerCreateFileTool(
  server: McpServer,
  client: DeepSeekClient,
  options: RegisterCreateFileToolOptions = {},
): void {
  const allowLocalFiles = options.allowLocalFiles ?? true;
  const inputSchema = allowLocalFiles ? createFileInputSchema : createFileRemoteInputSchema;
  const description = allowLocalFiles
    ? 'Upload an image or document to the DeepSeek Files API (POST /files) and receive a file_id (e.g., file-api-...) for reuse in chat requests. Always sends purpose before file as required for documents. Limits: 64 MiB for images, 100 MiB for PDF/Word/PowerPoint documents, 32 MiB for plain text/spreadsheets/ebooks; filename max 512 bytes; account quotas of 25 GiB and 10,000 files. Note: for document parsing purposes, disconnecting does not cancel server-side parsing and stored files are still billed if parsing completes.'
    : 'Upload an image or document to the DeepSeek Files API (POST /files) and receive a file_id (e.g., file-api-...) for reuse in chat requests. Accepts pure standard Base64 file_base64 with filename (local file_path is disabled in HTTP mode). Always sends purpose before file as required for documents. Limits: 64 MiB for images, 100 MiB for PDF/Word/PowerPoint documents, 32 MiB for plain text/spreadsheets/ebooks; filename max 512 bytes; account quotas of 25 GiB and 10,000 files. Note: for document parsing purposes, disconnecting does not cancel server-side parsing and stored files are still billed if parsing completes.';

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
    async (input: z.infer<typeof createFileInputSchema>) => {
      try {
        const isUserData = input.purpose === 'user_data';
        const binary = await resolveBinaryBlobInput({
          filePath: allowLocalFiles ? input.file_path : undefined,
          fileBase64: input.file_base64,
          filename: input.filename,
          allowLocalFiles,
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

        const filenameBytes = Buffer.byteLength(binary.filename, 'utf8');
        if (filenameBytes > MAX_FILENAME_BYTES) {
          throw new ValidationError(
            `Invalid filename: UTF-8 byte length (${filenameBytes}) exceeds maximum of ${MAX_FILENAME_BYTES} bytes.`,
          );
        }

        // DeepSeek requires "purpose" before "file" when uploading documents.
        const formData = new FormData();
        formData.append('purpose', input.purpose);
        if (input.expires_after_seconds !== undefined) {
          formData.append('expires_after[anchor]', 'created_at');
          formData.append('expires_after[seconds]', String(input.expires_after_seconds));
        }
        formData.append('file', binary.blob, binary.filename);

        const result = await client.requestMultipartJson<FileObject>(
          '/files',
          formData,
          client.getConfig().filesTimeoutMs,
        );
        return formatJsonResult(result);
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );
}
