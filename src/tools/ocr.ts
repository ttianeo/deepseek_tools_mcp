// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { DeepSeekClient } from '../client.js';
import { MAX_OCR_FILE_BYTES } from '../config.js';
import type { OcrResponse } from '../types.js';
import { resolveBinaryInput } from '../utils/files.js';
import { formatErrorResult, formatJsonResult } from '../utils/results.js';

export const ocrInputSchema = z
  .object({
    purpose: z
      .enum(['text_recognition', 'rich_layout_recognition'])
      .describe(
        '"text_recognition" extracts text directly from Word/PPT files without images and runs page-by-page OCR on other files. "rich_layout_recognition" runs page-by-page layout OCR on all files.',
      ),
    file_path: z
      .string()
      .optional()
      .describe('Local path to the document or image (PDF, DOC/DOCX, PPT/PPTX, PNG, JPEG, WebP, GIF, BMP, TIFF; max 100 MiB, max 1,000 pages).'),
    file_base64: z
      .string()
      .optional()
      .describe('Standard Base64 file contents without a "data:" prefix (decoded max 100 MiB). Requires filename.'),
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

export const ocrOutputSchema = z.looseObject({
  id: z.string(),
  object: z.string(),
  created: z.number(),
  purpose: z.string(),
  page_count: z.number(),
  pages: z.array(
    z.looseObject({
      index: z.number(),
      text: z.string(),
      finish_reason: z.string(),
    }),
  ),
  usage: z.looseObject({
    input_tokens: z.number(),
    output_tokens: z.number(),
    total_tokens: z.number(),
  }),
});

export const ocrRemoteInputSchema = z.strictObject({
  purpose: z
    .enum(['text_recognition', 'rich_layout_recognition'])
    .describe(
      '"text_recognition" extracts text directly from Word/PPT files without images and runs page-by-page OCR on other files. "rich_layout_recognition" runs page-by-page layout OCR on all files.',
    ),
  file_base64: z
    .string()
    .min(1)
    .describe('Standard Base64 file contents without a "data:" prefix (decoded max 100 MiB). Local file_path is disabled in HTTP mode.'),
  filename: z
    .string()
    .min(1)
    .describe('Filename sent with the multipart upload (bare filename, no path separators).'),
});

export interface RegisterOcrToolOptions {
  allowLocalFiles?: boolean;
}

export function registerOcrTool(
  server: McpServer,
  client: DeepSeekClient,
  options: RegisterOcrToolOptions = {},
): void {
  const allowLocalFiles = options.allowLocalFiles ?? true;
  const inputSchema = allowLocalFiles ? ocrInputSchema : ocrRemoteInputSchema;
  const description = allowLocalFiles
    ? 'Recognize text in PDF, Word (DOC/DOCX), PowerPoint (PPT/PPTX), or image files page by page using the DeepSeek OCR API. Accepts a local file_path or pure Base64 file_base64 (with filename). Limits: 100 MiB, 1,000 pages, 180s total recognition window, 15 concurrent recognitions per account. Raw model output (including special layout/box tokens with normalized 0-1000 coordinates) is preserved unmodified. Note: disconnecting does not cancel an in-progress recognition job.'
    : 'Recognize text in PDF, Word (DOC/DOCX), PowerPoint (PPT/PPTX), or image files page by page using the DeepSeek OCR API. Accepts pure Base64 file_base64 with filename (local file_path is disabled in HTTP mode). Limits: 100 MiB, 1,000 pages, 180s total recognition window, 15 concurrent recognitions per account. Raw model output (including special layout/box tokens with normalized 0-1000 coordinates) is preserved unmodified. Note: disconnecting does not cancel an in-progress recognition job.';

  server.registerTool(
    'deepseek_ocr',
    {
      title: 'DeepSeek Document & Image OCR',
      description,
      inputSchema,
      outputSchema: ocrOutputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (input: z.infer<typeof ocrInputSchema>) => {
      try {
        const binary = await resolveBinaryInput({
          filePath: allowLocalFiles ? input.file_path : undefined,
          fileBase64: input.file_base64,
          filename: input.filename,
          allowLocalFiles,
          maxBytes: MAX_OCR_FILE_BYTES,
          label: 'OCR',
        });

        // DeepSeek OCR rejects any multipart field other than "purpose" and "file".
        const formData = new FormData();
        formData.append('purpose', input.purpose);
        formData.append('file', new Blob([new Uint8Array(binary.data)]), binary.filename);

        const result = await client.requestMultipartJson<OcrResponse>(
          '/v1/tools/ocr',
          formData,
          client.getConfig().ocrTimeoutMs,
          { checkEmbeddedError: 'ocr' },
        );
        return formatJsonResult(result);
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );
}
