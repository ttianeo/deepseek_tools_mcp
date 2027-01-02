// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { DeepSeekClient } from '../client.js';
import { MAX_USER_ID_BYTES } from '../config.js';
import type { AnthropicMessageResponse } from '../types.js';
import { formatErrorResult, formatJsonResult } from '../utils/results.js';
import {
  ValidationError,
  validateFileId,
  validateHttpUrl,
  validateStopSequences,
  validateUtf8MaxBytes,
} from '../utils/validation.js';

const FILES_API_BETA_HEADER = 'files-api-2025-04-14';
const DEEPSEEK_WEB_TOOLS = new Set(['deepseek_web_search', 'deepseek_read_url']);

const contentBlockSchema = z.looseObject({
  type: z.string().min(1).describe('Content block type (e.g. text, image, document, tool_result, thinking, tool_use, server_tool_use, web_search_tool_result, web_fetch_tool_result, tool_addition).'),
});

const anthropicMessageSchema = z.discriminatedUnion('role', [
  z.object({
    role: z.literal('user'),
    content: z
      .union([z.string().min(1), z.array(contentBlockSchema).min(1)])
      .describe('User message content (string or blocks: text, image, document, tool_result). When replying to tool calls, place all tool_result blocks before text or image blocks.'),
  }),
  z.object({
    role: z.literal('assistant'),
    content: z
      .union([z.string().min(1), z.array(contentBlockSchema).min(1)])
      .describe('Assistant message content (string or blocks: text, thinking, tool_use, server_tool_use, web_search_tool_result, web_fetch_tool_result). Preserve full blocks when replaying thinking/tool turns.'),
  }),
  z.object({
    role: z.literal('system'),
    content: z
      .union([z.string().min(1), z.array(contentBlockSchema).min(1)])
      .describe('Mid-conversation system message (text or tool_addition blocks). Cannot appear between assistant tool_use and its tool_result.'),
  }),
  z.object({
    role: z.literal('latest_reminder'),
    content: z
      .string()
      .min(1)
      .describe('DeepSeek extension formatted as "<date>,<weekday>,<location>,<platform>,<language>". Must appear immediately before its user message.'),
  }),
]);

const anthropicToolSchema = z.looseObject({
  type: z
    .string()
    .optional()
    .describe('Omit or set to "custom" for client-defined tools. Set for server tools (e.g. deepseek_web_search, deepseek_read_url, web_search_20250305).'),
  name: z.string().min(1).optional().describe('Tool name (unique across tools).'),
  description: z.string().optional().describe('Tool description.'),
  input_schema: z.record(z.string(), z.unknown()).optional().describe('JSON Schema for client tool inputs.'),
  defer_loading: z.boolean().optional().describe('When true, keeps the tool definition out of the prompt until loaded via tool_reference or tool_addition. At least one tool in tools must omit defer_loading (or set it to false); cannot be combined with deepseek_web_search or deepseek_read_url.'),
});

const anthropicToolChoiceSchema = z.looseObject({
  type: z.enum(['none', 'auto', 'any', 'tool']).describe('Tool choice mode.'),
  name: z.string().min(1).optional().describe('Client tool name (required when type is "tool"). Cannot name deepseek_web_search or deepseek_read_url.'),
  disable_parallel_tool_use: z.boolean().optional().describe('Accepted for compatibility; ignored by DeepSeek.'),
});

function isDefaultThinkingModel(model: string): boolean {
  const normalized = model.trim().toLowerCase();
  return (
    normalized === 'deepseek-reasoner' ||
    normalized.startsWith('deepseek-reasoner-') ||
    normalized === 'deepseek-v4' ||
    normalized.startsWith('deepseek-v4-') ||
    normalized.startsWith('deepseek-v4.') ||
    normalized === 'deepseek-flash' ||
    normalized.startsWith('deepseek-flash-')
  );
}

function isMessageThinkingEnabled(
  model: string,
  thinking: { type: 'enabled' | 'disabled' | 'adaptive' } | null | undefined,
  effort: string | null | undefined,
): boolean {
  if (thinking?.type === 'enabled' || thinking?.type === 'adaptive') {
    return true;
  }
  if (thinking?.type === 'disabled') {
    return false;
  }
  if (effort !== undefined && effort !== null) {
    return effort !== 'none';
  }
  return isDefaultThinkingModel(model);
}

export const createMessageInputSchema = z
  .object({
    model: z
      .string()
      .min(1)
      .describe('Model ID to use, e.g. "deepseek-flash", "deepseek-v4-pro", or Claude aliases ("claude-opus*" -> deepseek-v4-pro, other "claude*" -> deepseek-flash).'),
    messages: z
      .array(anthropicMessageSchema)
      .min(1)
      .describe('Stateless conversation history (at least 1 message).'),
    system: z
      .union([z.string(), z.array(contentBlockSchema)])
      .nullable()
      .optional()
      .describe('Top-level system prompt as a string or array of text blocks.'),
    max_tokens: z
      .number()
      .int()
      .min(1)
      .nullable()
      .optional()
      .describe('Maximum output tokens including thinking tokens. Optional in DeepSeek HTTP API. When thinking mode or web tools are enabled, budget enough tokens (e.g. >= 1,024) to avoid finish_reason: "max_tokens" with truncated visible output.'),
    thinking: z
      .object({
        type: z.enum(['enabled', 'disabled', 'adaptive']).describe('"enabled" or "adaptive" enable thinking; "disabled" disables it.'),
        budget_tokens: z.number().int().min(0).nullable().optional().describe('Compatibility field; ignored by DeepSeek.'),
      })
      .nullable()
      .optional()
      .describe('Thinking mode configuration. Explicit thinking.type overrides output_config.effort.'),
    output_config: z
      .object({
        effort: z
          .enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'ultra', 'max'])
          .nullable()
          .optional()
          .describe('Thinking mode and effort level ("none" disables; "low"/"high"/"max" enable, default "high"; aliases "minimal"->"low", "medium"/"xhigh"->"high", "ultra"->"max").'),
      })
      .nullable()
      .optional()
      .describe('Output configuration (only effort is supported).'),
    stop_sequences: z
      .array(z.string())
      .nullable()
      .optional()
      .describe('Up to 16 non-empty stop sequences (each <= 512 UTF-8 bytes).'),
    temperature: z
      .number()
      .min(0)
      .max(2)
      .nullable()
      .optional()
      .describe('Sampling temperature in [0, 2]. Takes effect in non-thinking mode; fixed at 1.0 in thinking mode.'),
    top_p: z
      .number()
      .gt(0)
      .max(1)
      .nullable()
      .optional()
      .describe('Nucleus sampling probability in (0, 1]. Effective value depends on model and thinking mode.'),
    tools: z
      .array(anthropicToolSchema)
      .nullable()
      .optional()
      .describe('Client-defined tools (omit type or set type: "custom") and server tools (deepseek_web_search, deepseek_read_url, web_search_*).'),
    tool_choice: anthropicToolChoiceSchema
      .nullable()
      .optional()
      .describe('Tool calling behavior: none, auto, any, or tool (with name). Forced choices ("any" or "tool") are rejected whenever deepseek_web_search or deepseek_read_url is declared (use "auto" or "none"). In thinking mode, "tool" is rejected and "any" requires a non-DeepSeek server tool.'),
    metadata: z
      .looseObject({
        user_id: z
          .string()
          .optional()
          .describe('End-user ID (<= 512 UTF-8 bytes) for rate-limiting, safety, and cache isolation. Other metadata fields are ignored.'),
      })
      .nullable()
      .optional()
      .describe('Request metadata (only user_id is supported).'),
    safety_check: z
      .object({
        level: z.enum(['low', 'high']).describe('Content moderation level: "low" (default) or "high" (stricter).'),
      })
      .nullable()
      .optional()
      .describe('DeepSeek extension for input/output content safety level.'),
    title: z
      .object({
        enabled: z.boolean().describe('When true, response includes a short conversation title.'),
      })
      .nullable()
      .optional()
      .describe('DeepSeek extension to generate a conversation title.'),
  })
  .superRefine((input, ctx) => {
    for (let i = 0; i < input.messages.length; i += 1) {
      const msg = input.messages[i]!;
      if (msg.role === 'latest_reminder' && input.messages[i + 1]?.role !== 'user') {
        ctx.addIssue({
          code: 'custom',
          path: ['messages', i],
          message: 'latest_reminder message must appear immediately before a user message.',
        });
      }

      if (msg.role === 'system' && i > 0) {
        const prev = input.messages[i - 1]!;
        if (
          prev.role === 'assistant' &&
          Array.isArray(prev.content) &&
          prev.content.some((block) => block.type === 'tool_use')
        ) {
          ctx.addIssue({
            code: 'custom',
            path: ['messages', i],
            message: 'system message cannot appear between an assistant tool_use block and its tool_result.',
          });
        }
      }

      if (msg.role === 'user' && Array.isArray(msg.content)) {
        let seenNonToolResult = false;
        for (let j = 0; j < msg.content.length; j += 1) {
          const block = msg.content[j]!;
          if (block.type === 'tool_result') {
            if (seenNonToolResult) {
              ctx.addIssue({
                code: 'custom',
                path: ['messages', i, 'content', j],
                message: 'All tool_result blocks in a user message must appear before text or image blocks.',
              });
            }
          } else {
            seenNonToolResult = true;
          }
        }
      }
    }

    let hasDeepSeekWebTool = false;
    let hasOtherServerTool = false;
    let hasDeferredTool = false;
    let hasNonDeferredTool = false;

    if (input.tools && input.tools.length > 0) {
      const seenNames = new Set<string>();
      for (let i = 0; i < input.tools.length; i += 1) {
        const tool = input.tools[i]!;
        if (tool.name) {
          if (seenNames.has(tool.name)) {
            ctx.addIssue({
              code: 'custom',
              path: ['tools', i, 'name'],
              message: `Duplicate tool name "${tool.name}".`,
            });
          }
          seenNames.add(tool.name);
        }
        if (tool.type !== undefined && tool.type !== 'custom') {
          if (DEEPSEEK_WEB_TOOLS.has(tool.type)) {
            hasDeepSeekWebTool = true;
          } else {
            hasOtherServerTool = true;
          }
        }
        if (tool.defer_loading === true) {
          hasDeferredTool = true;
        } else {
          hasNonDeferredTool = true;
        }
      }

      if (hasDeepSeekWebTool && hasOtherServerTool) {
        ctx.addIssue({
          code: 'custom',
          path: ['tools'],
          message: 'deepseek_web_search and deepseek_read_url cannot be combined with other server tools.',
        });
      }
      if (hasDeferredTool && !hasNonDeferredTool) {
        ctx.addIssue({
          code: 'custom',
          path: ['tools'],
          message: 'At least one tool must not set defer_loading: true.',
        });
      }
      if (hasDeferredTool && hasDeepSeekWebTool) {
        ctx.addIssue({
          code: 'custom',
          path: ['tools'],
          message: 'Deferred tool loading (defer_loading: true) cannot be combined with deepseek_web_search or deepseek_read_url.',
        });
      }
    }

    if (input.tool_choice !== undefined && input.tool_choice !== null) {
      const thinkingActive = isMessageThinkingEnabled(
        input.model,
        input.thinking,
        input.output_config?.effort,
      );
      if (input.tool_choice.type === 'tool') {
        if (!input.tool_choice.name) {
          ctx.addIssue({
            code: 'custom',
            path: ['tool_choice', 'name'],
            message: 'tool_choice.name is required when type is "tool".',
          });
        } else if (DEEPSEEK_WEB_TOOLS.has(input.tool_choice.name)) {
          ctx.addIssue({
            code: 'custom',
            path: ['tool_choice', 'name'],
            message: `tool_choice cannot name "${input.tool_choice.name}".`,
          });
        }
        if (hasDeepSeekWebTool) {
          ctx.addIssue({
            code: 'custom',
            path: ['tool_choice'],
            message:
              'Forced tool_choice ("any" or "tool") is not supported with deepseek_web_search or deepseek_read_url. Use tool_choice: { type: "auto" } or { type: "none" } instead.',
          });
        } else if (thinkingActive) {
          ctx.addIssue({
            code: 'custom',
            path: ['tool_choice'],
            message:
              'tool_choice type "tool" is not supported in thinking mode. Disable thinking (output_config.effort: "none") or use tool_choice: { type: "auto" }.',
          });
        }
      } else if (input.tool_choice.type === 'any') {
        if (hasDeepSeekWebTool) {
          ctx.addIssue({
            code: 'custom',
            path: ['tool_choice'],
            message:
              'Forced tool_choice ("any" or "tool") is not supported with deepseek_web_search or deepseek_read_url. Use tool_choice: { type: "auto" } or { type: "none" } instead.',
          });
        } else if (thinkingActive && !hasOtherServerTool) {
          ctx.addIssue({
            code: 'custom',
            path: ['tool_choice'],
            message:
              'tool_choice type "any" is not supported in thinking mode when only client tools are declared. Disable thinking (output_config.effort: "none") or use tool_choice: { type: "auto" }.',
          });
        }
      }
    }
  });

export const createMessageOutputSchema = z.looseObject({
  id: z.string(),
  type: z.string(),
  role: z.string(),
  model: z.string(),
  content: z.array(z.looseObject({})),
  stop_reason: z.string().nullish(),
  stop_sequence: z.string().nullish(),
  stop_details: z.looseObject({}).nullish(),
  title: z.string().nullish(),
  usage: z.looseObject({}).nullish(),
});

export type CreateMessageInput = z.infer<typeof createMessageInputSchema>;

function inspectAndNormalizeMessageBlocks(
  blocks: Array<Record<string, unknown>>,
  pathLabel: string,
): { blocks: Array<Record<string, unknown>>; usesFilesApi: boolean } {
  let usesFilesApi = false;

  const normalized = blocks.map((block, index) => {
    const label = `${pathLabel}[${index}]`;
    const type = block.type;

    if ((type === 'image' || type === 'document') && typeof block.source === 'object' && block.source !== null) {
      const source = block.source as Record<string, unknown>;
      if (source.type === 'file') {
        usesFilesApi = true;
        if (typeof source.file_id !== 'string') {
          throw new ValidationError(`Invalid ${label}.source.file_id: must be a string.`);
        }
        return {
          ...block,
          source: {
            ...source,
            file_id: validateFileId(source.file_id),
          },
        };
      }
      if (source.type === 'url' && typeof source.url === 'string') {
        return {
          ...block,
          source: {
            ...source,
            url: validateHttpUrl(source.url, `${label}.source.url`),
          },
        };
      }
    }

    if (type === 'tool_result' && Array.isArray(block.content)) {
      const nested = inspectAndNormalizeMessageBlocks(
        block.content as Array<Record<string, unknown>>,
        `${label}.content`,
      );
      if (nested.usesFilesApi) {
        usesFilesApi = true;
      }
      return {
        ...block,
        content: nested.blocks,
      };
    }

    return block;
  });

  return { blocks: normalized, usesFilesApi };
}

function buildMessagePayload(input: CreateMessageInput): {
  body: Record<string, unknown>;
  headers: Record<string, string>;
} {
  let usesFilesApi = false;

  const messages = input.messages.map((msg, i) => {
    if (Array.isArray(msg.content)) {
      const res = inspectAndNormalizeMessageBlocks(msg.content, `messages[${i}].content`);
      if (res.usesFilesApi) {
        usesFilesApi = true;
      }
      return { ...msg, content: res.blocks };
    }
    return msg;
  });

  const body: Record<string, unknown> = {
    model: input.model,
    messages,
    stream: false,
  };

  if (input.system !== undefined) body.system = input.system;
  if (input.max_tokens !== undefined) body.max_tokens = input.max_tokens;
  if (input.thinking !== undefined) body.thinking = input.thinking;
  if (input.output_config !== undefined) body.output_config = input.output_config;
  if (input.stop_sequences !== undefined) {
    body.stop_sequences =
      input.stop_sequences === null
        ? null
        : validateStopSequences(input.stop_sequences, 'stop_sequences');
  }
  if (input.temperature !== undefined) body.temperature = input.temperature;
  if (input.top_p !== undefined) body.top_p = input.top_p;
  if (input.tools !== undefined) body.tools = input.tools;
  if (input.tool_choice !== undefined) body.tool_choice = input.tool_choice;
  if (input.metadata !== undefined) {
    if (input.metadata !== null && input.metadata.user_id !== undefined) {
      validateUtf8MaxBytes(input.metadata.user_id, MAX_USER_ID_BYTES, 'metadata.user_id');
    }
    body.metadata = input.metadata;
  }
  if (input.safety_check !== undefined) body.safety_check = input.safety_check;
  if (input.title !== undefined) body.title = input.title;

  const headers: Record<string, string> = {};
  if (usesFilesApi) {
    headers['anthropic-beta'] = FILES_API_BETA_HEADER;
  }

  return { body, headers };
}

export function registerCreateMessageTool(server: McpServer, client: DeepSeekClient): void {
  server.registerTool(
    'deepseek_create_message',
    {
      title: 'DeepSeek Messages API (Anthropic Compatible)',
      description:
        'Create a model response in Anthropic Messages API format via POST /anthropic/v1/messages. Supports Claude model aliases, system prompts, thinking mode and effort levels, client/server tools (including deepseek_web_search and deepseek_read_url), deferred tool loading, image/document blocks (automatically adds anthropic-beta: files-api-2025-04-14 when source.type is "file"), safety_check, and title generation. Always runs non-streaming (stream: false) because MCP tool calls are single request/response invocations.',
      inputSchema: createMessageInputSchema,
      outputSchema: createMessageOutputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (input, ctx) => {
      try {
        const signal = ctx?.mcpReq?.signal;
        const { body, headers } = buildMessagePayload(input);
        const result = await client.requestJson<AnthropicMessageResponse>(
          '/anthropic/v1/messages',
          {
            method: 'POST',
            body,
            headers,
            timeoutMs: client.getConfig().inferenceTimeoutMs,
            signal,
          },
        );
        return formatJsonResult(result);
      } catch (error) {
        return formatErrorResult(error, [client.getConfig().apiKey]);
      }
    },
  );
}
