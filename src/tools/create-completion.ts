// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { DeepSeekClient } from '../client.js';
import { MAX_TOP_LOGPROBS } from '../config.js';
import type { FimCompletionResponse } from '../types.js';
import { formatErrorResult, formatJsonResult } from '../utils/results.js';
import { validateStopSequences } from '../utils/validation.js';

export const createCompletionInputSchema = z
  .object({
    model: z
      .string()
      .min(1)
      .describe('Model ID to use, e.g. "deepseek-flash" or "deepseek-v4-pro".'),
    prompt: z
      .string()
      .describe('The prompt text to complete from (prefix before the gap in FIM mode).'),
    suffix: z
      .string()
      .nullable()
      .optional()
      .describe('Optional suffix that comes after the generated completion (Fill-In-the-Middle). Cannot be used with echo: true.'),
    echo: z
      .boolean()
      .nullable()
      .optional()
      .describe('Echo back the prompt in addition to the completion. Cannot be used with suffix or logprobs.'),
    logprobs: z
      .number()
      .int()
      .min(0)
      .max(MAX_TOP_LOGPROBS)
      .nullable()
      .optional()
      .describe('Include log probabilities of the most likely tokens (0-20). Cannot be used with echo: true. Note: upstream /beta/completions on some models (e.g. deepseek-flash) may return placeholder 0/-9999 logprobs or degraded text when logprobs is requested.'),
    max_tokens: z
      .number()
      .int()
      .min(0)
      .nullable()
      .optional()
      .describe('Maximum number of tokens to generate (>= 0).'),
    stop: z
      .union([z.string(), z.array(z.string())])
      .nullable()
      .optional()
      .describe('Stop sequence string or array of up to 16 non-empty strings (each <= 512 UTF-8 bytes).'),
    temperature: z
      .number()
      .min(0)
      .max(2)
      .nullable()
      .optional()
      .describe('Sampling temperature in [0, 2] (default 1).'),
    top_p: z
      .number()
      .gt(0)
      .max(1)
      .nullable()
      .optional()
      .describe('Nucleus sampling probability in (0, 1] (default 1).'),
  })
  .superRefine((input, ctx) => {
    if (input.echo === true) {
      if (input.suffix !== undefined && input.suffix !== null) {
        ctx.addIssue({
          code: 'custom',
          path: ['echo'],
          message: 'echo cannot be true when suffix is specified.',
        });
      }
      if (input.logprobs !== undefined && input.logprobs !== null) {
        ctx.addIssue({
          code: 'custom',
          path: ['echo'],
          message: 'echo cannot be true when logprobs is specified.',
        });
      }
    }
  });

export const createCompletionOutputSchema = z.looseObject({
  id: z.string(),
  object: z.string(),
  created: z.number(),
  model: z.string(),
  system_fingerprint: z.string().nullish(),
  choices: z.array(
    z.looseObject({
      text: z.string(),
      index: z.number(),
      logprobs: z.looseObject({}).nullish(),
      finish_reason: z.string().nullish(),
    }),
  ),
  usage: z.looseObject({}).nullish(),
});

export type CreateCompletionInput = z.infer<typeof createCompletionInputSchema>;

function buildCompletionPayload(input: CreateCompletionInput): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: input.model,
    prompt: input.prompt,
    stream: false,
  };

  if (input.suffix !== undefined) body.suffix = input.suffix;
  if (input.echo !== undefined) body.echo = input.echo;
  if (input.logprobs !== undefined) body.logprobs = input.logprobs;
  if (input.max_tokens !== undefined) body.max_tokens = input.max_tokens;
  if (input.stop !== undefined) {
    body.stop = input.stop === null ? null : validateStopSequences(input.stop, 'stop');
  }
  if (input.temperature !== undefined) body.temperature = input.temperature;
  if (input.top_p !== undefined) body.top_p = input.top_p;

  return body;
}

export function registerCreateCompletionTool(server: McpServer, client: DeepSeekClient): void {
  server.registerTool(
    'deepseek_create_completion',
    {
      title: 'DeepSeek FIM Completion (Beta)',
      description:
        'Generate Fill-In-the-Middle (FIM) text/code completions via DeepSeek Beta Completions API (POST /beta/completions). Supports prompt, suffix, echo (mutually exclusive with suffix and logprobs), logprobs, max_tokens, stop, temperature, and top_p. Always runs non-streaming (stream: false) because MCP tool calls are single request/response invocations.',
      inputSchema: createCompletionInputSchema,
      outputSchema: createCompletionOutputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (input, ctx) => {
      try {
        const signal = ctx?.mcpReq?.signal;
        const body = buildCompletionPayload(input);
        const result = await client.requestJson<FimCompletionResponse>('/beta/completions', {
          method: 'POST',
          body,
          timeoutMs: client.getConfig().inferenceTimeoutMs,
          signal,
        });
        return formatJsonResult(result);
      } catch (error) {
        return formatErrorResult(error, [client.getConfig().apiKey]);
      }
    },
  );
}
