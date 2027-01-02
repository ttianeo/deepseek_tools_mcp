// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { DeepSeekClient } from '../client.js';
import { MAX_TOP_LOGPROBS, MAX_USER_ID_BYTES } from '../config.js';
import type { ResponseApiResponse } from '../types.js';
import { formatErrorResult, formatJsonResult } from '../utils/results.js';
import {
  ValidationError,
  validateFileId,
  validateFunctionName,
  validateImageUrlOrDataUrl,
  validateUtf8MaxBytes,
} from '../utils/validation.js';

const responseInputItemSchema = z.looseObject({
  type: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Input item type (e.g. message, function_call, function_call_output, custom_tool_call, custom_tool_call_output, reasoning, web_search_call, tool_search_call, tool_search_output, or any server-returned item type). May be omitted for message items when role is set.',
    ),
  role: z
    .enum(['user', 'assistant', 'system', 'developer'])
    .optional()
    .describe('Message author role (for message items).'),
  content: z
    .union([z.string(), z.array(z.looseObject({ type: z.string() }))])
    .optional()
    .describe('Message content (string or content blocks: input_text, output_text, input_image, input_file, reasoning_text).'),
  call_id: z.string().optional().describe('Pairing ID for tool call / output items.'),
  name: z.string().optional().describe('Function or custom tool name.'),
  arguments: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
  output: z
    .union([z.string(), z.array(z.looseObject({ type: z.string() }))])
    .optional()
    .describe('Output for function_call_output or custom_tool_call_output items.'),
  execution: z.literal('client').optional(),
  tools: z.array(z.looseObject({ type: z.string() })).optional(),
});

const responseToolSchema = z.looseObject({
  type: z
    .enum([
      'function',
      'custom',
      'web_search',
      'tool_search',
      'deepseek_web_search',
      'deepseek_read_url',
    ])
    .describe('Tool type. Note: for Responses API function tools, name/description/parameters are top-level fields.'),
  name: z.string().optional().describe('Tool name (required for function and custom tools; custom only supports "apply_patch").'),
  description: z.string().optional().describe('Tool description.'),
  parameters: z.record(z.string(), z.unknown()).optional().describe('JSON Schema for function parameters.'),
  execution: z.literal('client').optional().describe('Must be "client" for tool_search.'),
});

const responseToolChoiceSchema = z.union([
  z.enum(['none', 'auto', 'required']),
  z.object({
    type: z.literal('function'),
    name: z.string().min(1).describe('Name of the function to force.'),
  }),
]);

const responseTextFormatSchema = z
  .object({
    type: z.enum(['text', 'json_object', 'json_schema']).describe('Output format type.'),
    name: z.string().min(1).optional().describe('Schema name (required when type is "json_schema").'),
    schema: z
      .record(z.string(), z.unknown())
      .optional()
      .describe('JSON Schema object (required when type is "json_schema").'),
  })
  .superRefine((format, ctx) => {
    if (format.type === 'json_schema') {
      if (!format.name) {
        ctx.addIssue({
          code: 'custom',
          path: ['name'],
          message: 'text.format.name is required when type is "json_schema".',
        });
      }
      if (!format.schema) {
        ctx.addIssue({
          code: 'custom',
          path: ['schema'],
          message: 'text.format.schema is required when type is "json_schema".',
        });
      }
    }
  });

export const createResponseInputSchema = z
  .object({
    model: z
      .string()
      .min(1)
      .describe('Model ID to use, e.g. "deepseek-flash" or "deepseek-v4-pro".'),
    input: z
      .union([z.string(), z.array(responseInputItemSchema)])
      .nullable()
      .optional()
      .describe('Model input as a string (treated as one user message) or array of Responses API input items. At least one of input or instructions is required.'),
    instructions: z
      .string()
      .nullable()
      .optional()
      .describe('System-level instructions prepended as the first system message. At least one of input or instructions is required.'),
    reasoning: z
      .object({
        effort: z
          .enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
          .optional()
          .describe('Thinking mode toggle and effort level ("none" disables; "low"/"high"/"max" enable; "minimal"->"low", "medium"/"xhigh"->"high").'),
      })
      .nullable()
      .optional()
      .describe('Reasoning configuration.'),
    max_output_tokens: z
      .number()
      .int()
      .min(1)
      .nullable()
      .optional()
      .describe('Maximum output tokens (including visible output and reasoning tokens). When reasoning or web tools are enabled, budget enough tokens (e.g. >= 1,024) to avoid incomplete responses with empty output text.'),
    temperature: z
      .number()
      .min(0)
      .max(2)
      .nullable()
      .optional()
      .describe('Sampling temperature in [0, 2] (default 1). Ignored in thinking mode.'),
    top_p: z
      .number()
      .gt(0)
      .max(1)
      .nullable()
      .optional()
      .describe('Nucleus sampling probability in (0, 1]. Effective value depends on model and thinking mode.'),
    text: z
      .object({
        format: responseTextFormatSchema.optional(),
      })
      .nullable()
      .optional()
      .describe('Text output format configuration (text, json_object, or json_schema).'),
    tools: z
      .array(responseToolSchema)
      .nullable()
      .optional()
      .describe('Tools available to the model (function, custom apply_patch, web_search, client tool_search, deepseek_web_search, deepseek_read_url).'),
    tool_choice: responseToolChoiceSchema
      .nullable()
      .optional()
      .describe('Tool calling behavior: "none", "auto", "required", or { type: "function", name }. Forced choices ("required" or named function) are rejected when deepseek_web_search or deepseek_read_url is declared (use "auto" or "none").'),
    top_logprobs: z
      .number()
      .int()
      .min(0)
      .max(MAX_TOP_LOGPROBS)
      .nullable()
      .optional()
      .describe('Number of top candidate tokens (0-20) to return with log probabilities at each output position.'),
    user: z
      .string()
      .nullable()
      .optional()
      .describe('Optional end-user identifier (<= 512 UTF-8 bytes) for safety, KV cache isolation, and scheduling isolation.'),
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
    const hasInput = input.input !== undefined && input.input !== null;
    const hasInstructions = input.instructions !== undefined && input.instructions !== null;
    if (!hasInput && !hasInstructions) {
      ctx.addIssue({
        code: 'custom',
        message: 'At least one of input or instructions must be provided.',
      });
    }

    let hasDeepSeekWebTools = false;
    if (input.tools) {
      const seenNames = new Set<string>();
      let hasWebSearch = false;
      let hasToolSearch = false;

      for (let i = 0; i < input.tools.length; i += 1) {
        const tool = input.tools[i]!;
        if (tool.type === 'function') {
          if (!tool.name) {
            ctx.addIssue({
              code: 'custom',
              path: ['tools', i, 'name'],
              message: 'function tool requires a name.',
            });
          } else {
            try {
              validateFunctionName(tool.name, `tools[${i}].name`);
            } catch (error) {
              ctx.addIssue({
                code: 'custom',
                path: ['tools', i, 'name'],
                message: (error as Error).message,
              });
            }
            if (seenNames.has(tool.name)) {
              ctx.addIssue({
                code: 'custom',
                path: ['tools', i, 'name'],
                message: `Duplicate tool name "${tool.name}".`,
              });
            }
            seenNames.add(tool.name);
          }
        } else if (tool.type === 'custom') {
          if (tool.name !== 'apply_patch') {
            ctx.addIssue({
              code: 'custom',
              path: ['tools', i, 'name'],
              message: 'custom tool only supports name "apply_patch".',
            });
          }
        } else if (tool.type === 'tool_search') {
          hasToolSearch = true;
          if (tool.execution !== 'client') {
            ctx.addIssue({
              code: 'custom',
              path: ['tools', i, 'execution'],
              message: 'tool_search tool requires execution: "client".',
            });
          }
        } else if (tool.type === 'web_search') {
          hasWebSearch = true;
        } else if (tool.type === 'deepseek_web_search' || tool.type === 'deepseek_read_url') {
          hasDeepSeekWebTools = true;
        }
      }

      if (hasWebSearch && hasDeepSeekWebTools) {
        ctx.addIssue({
          code: 'custom',
          path: ['tools'],
          message: 'web_search cannot be declared together with deepseek_web_search or deepseek_read_url.',
        });
      }
      if (hasToolSearch && hasDeepSeekWebTools) {
        ctx.addIssue({
          code: 'custom',
          path: ['tools'],
          message: 'tool_search cannot be declared together with deepseek_web_search or deepseek_read_url.',
        });
      }
    }

    if (
      hasDeepSeekWebTools &&
      input.tool_choice !== undefined &&
      input.tool_choice !== null &&
      (input.tool_choice === 'required' || typeof input.tool_choice === 'object')
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['tool_choice'],
        message:
          'Forced tool_choice ("required" or named function) is not supported with deepseek_web_search or deepseek_read_url. Use tool_choice: "auto" or "none" instead.',
      });
    }
  });

export const createResponseOutputSchema = z.looseObject({
  id: z.string(),
  object: z.string(),
  created_at: z.number(),
  status: z.string(),
  error: z.looseObject({}).nullish(),
  incomplete_details: z.looseObject({}).nullish(),
  model: z.string(),
  output: z.array(z.looseObject({})),
  title: z.string().nullish(),
  usage: z.looseObject({}).nullish(),
});

export type CreateResponseInput = z.infer<typeof createResponseInputSchema>;

function validateResponseContentBlocks(
  blocks: Array<Record<string, unknown>>,
  pathLabel: string,
  disallowImages: boolean,
): Array<Record<string, unknown>> {
  return blocks.map((block, index) => {
    const label = `${pathLabel}[${index}]`;
    const type = block.type;
    if (type === 'input_image') {
      if (disallowImages) {
        throw new ValidationError(`Invalid ${label}: input_image is not allowed in assistant messages.`);
      }
      const hasUrl = block.image_url !== undefined && block.image_url !== null;
      const hasFileId = block.file_id !== undefined && block.file_id !== null;
      if (!hasUrl && !hasFileId) {
        throw new ValidationError(`Invalid ${label}: input_image must have image_url or file_id.`);
      }
      if (hasUrl && hasFileId) {
        throw new ValidationError(`Invalid ${label}: input_image cannot have both image_url and file_id.`);
      }
      if (hasUrl) {
        if (typeof block.image_url !== 'string') {
          throw new ValidationError(`Invalid ${label}.image_url: must be a string.`);
        }
        return {
          ...block,
          image_url: validateImageUrlOrDataUrl(block.image_url, `${label}.image_url`),
        };
      }
      if (typeof block.file_id !== 'string') {
        throw new ValidationError(`Invalid ${label}.file_id: must be a string.`);
      }
      return {
        ...block,
        file_id: validateFileId(block.file_id),
      };
    }

    if (type === 'input_file') {
      if (typeof block.file_id !== 'string') {
        throw new ValidationError(`Invalid ${label}.file_id: input_file requires a string file_id.`);
      }
      return {
        ...block,
        file_id: validateFileId(block.file_id),
      };
    }

    return block;
  });
}

function buildResponsePayload(input: CreateResponseInput): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: input.model,
    stream: false,
  };

  if (input.input !== undefined) {
    if (Array.isArray(input.input)) {
      body.input = input.input.map((item, i) => {
        const isAssistantMessage =
          (item.type === 'message' || (item.type === undefined && item.role !== undefined)) &&
          item.role === 'assistant';
        let normalized: Record<string, unknown> = item;
        if (Array.isArray(item.content)) {
          normalized = {
            ...normalized,
            content: validateResponseContentBlocks(
              item.content,
              `input[${i}].content`,
              isAssistantMessage,
            ),
          };
        }
        if (Array.isArray(item.output)) {
          normalized = {
            ...normalized,
            output: validateResponseContentBlocks(item.output, `input[${i}].output`, false),
          };
        }
        return normalized;
      });
    } else {
      body.input = input.input;
    }
  }

  if (input.instructions !== undefined) body.instructions = input.instructions;
  if (input.reasoning !== undefined) body.reasoning = input.reasoning;
  if (input.max_output_tokens !== undefined) body.max_output_tokens = input.max_output_tokens;
  if (input.temperature !== undefined) body.temperature = input.temperature;
  if (input.top_p !== undefined) body.top_p = input.top_p;
  if (input.text !== undefined) body.text = input.text;
  if (input.tools !== undefined) body.tools = input.tools;
  if (input.tool_choice !== undefined) body.tool_choice = input.tool_choice;
  if (input.top_logprobs !== undefined) body.top_logprobs = input.top_logprobs;
  if (input.user !== undefined) {
    body.user =
      input.user === null
        ? null
        : validateUtf8MaxBytes(input.user, MAX_USER_ID_BYTES, 'user');
  }
  if (input.safety_check !== undefined) body.safety_check = input.safety_check;
  if (input.title !== undefined) body.title = input.title;

  return body;
}

export function registerCreateResponseTool(server: McpServer, client: DeepSeekClient): void {
  server.registerTool(
    'deepseek_create_response',
    {
      title: 'DeepSeek Responses API',
      description:
        'Create a stateless model response via DeepSeek Responses API (POST /responses, OpenAI Responses format). Supports text/item-list input, instructions, reasoning effort, structured outputs (json_object/json_schema), function/custom (apply_patch)/web_search/client tool_search/deepseek_web_search/deepseek_read_url tools, input_image/input_file blocks, safety_check, and title generation. Always runs non-streaming (stream: false) because MCP tool calls are single request/response invocations.',
      inputSchema: createResponseInputSchema,
      outputSchema: createResponseOutputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (input, ctx) => {
      try {
        const signal = ctx?.mcpReq?.signal;
        const body = buildResponsePayload(input);
        const result = await client.requestJson<ResponseApiResponse>('/responses', {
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
