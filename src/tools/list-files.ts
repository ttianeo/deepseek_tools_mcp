// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { DeepSeekClient } from '../client.js';
import type { FileListResponse } from '../types.js';
import { formatErrorResult, formatJsonResult } from '../utils/results.js';
import { validateFileId } from '../utils/validation.js';
import { fileObjectSchema, filePurposeSchema } from './create-file.js';

export const listFilesInputSchema = z.object({
  after: z
    .string()
    .min(1)
    .optional()
    .describe('Pagination cursor (a file_id). Returns files listed after this identifier.'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(1_000)
    .default(1_000)
    .describe('Maximum number of files to return (1-1,000). Defaults to 1,000.'),
  order: z
    .enum(['asc', 'desc'])
    .default('asc')
    .describe('Sort order by creation time: "asc" (default) or "desc".'),
  purpose: filePurposeSchema
    .optional()
    .describe('Filter results to a specific file purpose: "user_data", "text_recognition", or "rich_layout_recognition".'),
});

export const listFilesOutputSchema = z.looseObject({
  object: z.string(),
  data: z.array(fileObjectSchema),
  first_id: z.string().nullish(),
  last_id: z.string().nullish(),
  has_more: z.boolean(),
});

export function registerListFilesTool(server: McpServer, client: DeepSeekClient): void {
  server.registerTool(
    'deepseek_list_files',
    {
      title: 'List DeepSeek Files',
      description:
        'List files uploaded to the DeepSeek Files API (GET /files) with cursor pagination and optional purpose filtering. Files uploaded for OCR/document parsing appear only after parsing succeeds.',
      inputSchema: listFilesInputSchema,
      outputSchema: listFilesOutputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (input, ctx) => {
      try {
        const signal = ctx?.mcpReq?.signal;
        const params = new URLSearchParams();
        if (input.after !== undefined) {
          params.set('after', validateFileId(input.after));
        }
        params.set('limit', String(input.limit));
        params.set('order', input.order);
        if (input.purpose !== undefined) {
          params.set('purpose', input.purpose);
        }

        const result = await client.requestJson<FileListResponse>(`/files?${params.toString()}`, {
          method: 'GET',
          signal,
        });
        return formatJsonResult(result);
      } catch (error) {
        return formatErrorResult(error, [client.getConfig().apiKey]);
      }
    },
  );
}
