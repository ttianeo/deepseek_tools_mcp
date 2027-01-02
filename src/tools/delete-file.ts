// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { DeepSeekClient } from '../client.js';
import type { FileDeleteResponse } from '../types.js';
import { formatErrorResult, formatJsonResult } from '../utils/results.js';
import { validateFileId } from '../utils/validation.js';

export const deleteFileInputSchema = z.object({
  file_id: z
    .string()
    .min(1)
    .describe('The file identifier to delete (e.g., file-api-...).'),
});

export const deleteFileOutputSchema = z.looseObject({
  id: z.string(),
  object: z.string(),
  deleted: z.boolean(),
});

export function registerDeleteFileTool(server: McpServer, client: DeepSeekClient): void {
  server.registerTool(
    'deepseek_delete_file',
    {
      title: 'Delete DeepSeek File',
      description:
        'Permanently delete a file from the DeepSeek Files API (DELETE /files/:file_id). Returns the deleted file ID and a boolean deleted status.',
      inputSchema: deleteFileInputSchema,
      outputSchema: deleteFileOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ file_id }, ctx) => {
      try {
        const signal = ctx?.mcpReq?.signal;
        const validatedId = validateFileId(file_id);
        const result = await client.requestJson<FileDeleteResponse>(
          `/files/${encodeURIComponent(validatedId)}`,
          { method: 'DELETE', signal },
        );
        return formatJsonResult(result);
      } catch (error) {
        return formatErrorResult(error, [client.getConfig().apiKey]);
      }
    },
  );
}
