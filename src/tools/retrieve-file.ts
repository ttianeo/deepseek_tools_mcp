// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { DeepSeekClient } from '../client.js';
import type { FileObject } from '../types.js';
import { formatErrorResult, formatJsonResult } from '../utils/results.js';
import { validateFileId } from '../utils/validation.js';
import { fileObjectSchema } from './create-file.js';

export const retrieveFileInputSchema = z.object({
  file_id: z
    .string()
    .min(1)
    .describe('The file identifier to retrieve (e.g., file-api-...).'),
});

export function registerRetrieveFileTool(server: McpServer, client: DeepSeekClient): void {
  server.registerTool(
    'deepseek_retrieve_file',
    {
      title: 'Retrieve DeepSeek File Info',
      description:
        'Retrieve metadata for a specific file uploaded to the DeepSeek Files API (GET /files/:file_id), including byte size, creation timestamp, filename, purpose, and optional expiration timestamp.',
      inputSchema: retrieveFileInputSchema,
      outputSchema: fileObjectSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ file_id }, ctx) => {
      try {
        const signal = ctx?.mcpReq?.signal;
        const validatedId = validateFileId(file_id);
        const result = await client.requestJson<FileObject>(
          `/files/${encodeURIComponent(validatedId)}`,
          { method: 'GET', signal },
        );
        return formatJsonResult(result);
      } catch (error) {
        return formatErrorResult(error, [client.getConfig().apiKey]);
      }
    },
  );
}
