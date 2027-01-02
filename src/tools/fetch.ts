// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { DeepSeekClient } from '../client.js';
import type { FetchResponse } from '../types.js';
import { formatErrorResult, formatJsonResult } from '../utils/results.js';
import { validateHttpUrl } from '../utils/validation.js';

export const fetchInputSchema = z.object({
  url: z
    .string()
    .min(1)
    .max(8_192)
    .describe('HTTP or HTTPS URL to fetch (must include a host, no username/password, max 8,192 characters).'),
});

export const fetchOutputSchema = z.looseObject({
  title: z.string().nullish(),
  content: z.string().nullish(),
});

export function registerFetchTool(server: McpServer, client: DeepSeekClient): void {
  server.registerTool(
    'deepseek_fetch',
    {
      title: 'DeepSeek Web Fetch',
      description:
        'Fetch a single web page via the DeepSeek Fetch API and return its title and extracted Markdown content. Subject to target site availability, access policies, and account/per-domain QPS limits.',
      inputSchema: fetchInputSchema,
      outputSchema: fetchOutputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ url }, ctx) => {
      try {
        const signal = ctx?.mcpReq?.signal;
        const validatedUrl = validateHttpUrl(url, 'url');
        const result = await client.requestJson<FetchResponse>('/v1/tools/fetch', {
          method: 'POST',
          body: { url: validatedUrl },
          signal,
        });
        return formatJsonResult(result);
      } catch (error) {
        return formatErrorResult(error, [client.getConfig().apiKey]);
      }
    },
  );
}
