// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { DeepSeekClient } from '../client.js';
import type { UserBalanceResponse } from '../types.js';
import { formatErrorResult, formatJsonResult } from '../utils/results.js';

export const getBalanceInputSchema = z.object({});

export const getBalanceOutputSchema = z.looseObject({
  is_available: z.boolean(),
  balance_infos: z.array(
    z.looseObject({
      currency: z.string(),
      total_balance: z.string(),
      granted_balance: z.string(),
      topped_up_balance: z.string(),
    }),
  ),
});

export function registerGetBalanceTool(server: McpServer, client: DeepSeekClient): void {
  server.registerTool(
    'deepseek_get_user_balance',
    {
      title: 'Get DeepSeek User Balance',
      description:
        'Check whether the DeepSeek account has available balance for API calls and retrieve total, granted, and topped-up balance breakdowns per currency (CNY/USD).',
      inputSchema: getBalanceInputSchema,
      outputSchema: getBalanceOutputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (_input, ctx) => {
      try {
        const signal = ctx?.mcpReq?.signal;
        const result = await client.requestJson<UserBalanceResponse>('/user/balance', {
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
