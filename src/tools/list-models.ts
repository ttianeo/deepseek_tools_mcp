// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { DeepSeekClient } from '../client.js';
import type { ModelsResponse } from '../types.js';
import { formatErrorResult, formatJsonResult } from '../utils/results.js';

export const listModelsInputSchema = z.object({});

export const listModelsOutputSchema = z.looseObject({
  object: z.string(),
  data: z.array(
    z.looseObject({
      id: z.string(),
      object: z.string(),
      owned_by: z.string(),
      name: z.string().optional(),
      context_window: z.number().optional(),
      max_output_tokens: z.number().optional(),
      input_modalities: z.array(z.string()).optional(),
      output_modalities: z.array(z.string()).optional(),
      effort: z
        .looseObject({
          supported_levels: z.array(z.string()),
          default_level: z.string().optional(),
        })
        .optional(),
      api_capabilities: z.record(z.string(), z.unknown()).optional(),
    }),
  ),
});

export function registerListModelsTool(server: McpServer, client: DeepSeekClient): void {
  server.registerTool(
    'deepseek_list_models',
    {
      title: 'List DeepSeek Models',
      description:
        'List currently available DeepSeek models along with capability metadata such as display name, context window, max output tokens, supported input/output modalities, reasoning effort levels, and API protocol capabilities.',
      inputSchema: listModelsInputSchema,
      outputSchema: listModelsOutputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async () => {
      try {
        const result = await client.requestJson<ModelsResponse>('/models', {
          method: 'GET',
        });
        return formatJsonResult(result);
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );
}
