// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { DeepSeekClient } from '../client.js';
import {
  MAX_CHAT_MAX_TOKENS,
  MAX_FUNCTION_NAME_LENGTH,
  MAX_TOP_LOGPROBS,
  MAX_USER_ID_BYTES,
} from '../config.js';
import type { ChatCompletionResponse } from '../types.js';
import { formatErrorResult, formatJsonResult } from '../utils/results.js';
import {
  FUNCTION_NAME_REGEX,
  ValidationError,
  validateFileId,
  validateImageUrlOrDataUrl,
  validateStopSequences,
  validateUtf8MaxBytes,
} from '../utils/validation.js';

const textContentPartSchema = z.object({
  type: z.literal('text'),
  text: z.string().describe('Text content.'),
});

const imageUrlContentPartSchema = z.object({
  type: z.literal('image_url'),
  image_url: z.object({
    url: z
      .string()
      .min(1)
      .describe('HTTP/HTTPS image URL (max 8,192 chars, no credentials) or base64 data URL (data:image/jpeg;base64,...). Supported: JPEG, PNG, GIF, WebP.'),
    detail: z
      .enum(['low', 'high', 'original', 'auto'])
      .optional()
      .describe('Image detail level: "low" resizes to 512x512; "high", "original", and "auto" keep the original image.'),
  }),
});

const fileContentPartSchema = z
  .object({
    type: z.literal('file'),
    file_id: z
      .string()
      .min(1)
      .optional()
      .describe('Uploaded file ID from the Files API (e.g. file-api-...). Mutually exclusive with file_data.'),
    file_data: z
      .string()
      .min(1)
      .optional()
      .describe('Base64 data URL of an image (e.g. data:image/jpeg;base64,...). Mutually exclusive with file_id.'),
    filename: z
      .string()
      .optional()
      .describe('Optional filename, effective only when paired with file_data.'),
  })
  .superRefine((part, ctx) => {
    const hasId = part.file_id !== undefined;
    const hasData = part.file_data !== undefined;
    if (!hasId && !hasData) {
      ctx.addIssue({
        code: 'custom',
        message: 'file content part must have either file_id or file_data.',
      });
    } else if (hasId && hasData) {
      ctx.addIssue({
        code: 'custom',
        message: 'file content part cannot have both file_id and file_data.',
      });
    }
    if (hasId && part.filename !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['filename'],
        message: 'filename is only allowed with file_data, not file_id.',
      });
    }
  });

const richContentPartSchema = z.discriminatedUnion('type', [
  textContentPartSchema,
  imageUrlContentPartSchema,
  fileContentPartSchema,
]);

const systemMessageSchema = z.object({
  role: z.literal('system'),
  content: z.string().describe('System message content.'),
  name: z.string().optional().describe('Optional participant name.'),
});

const userMessageSchema = z.object({
  role: z.literal('user'),
  content: z
    .union([z.string().min(1), z.array(richContentPartSchema).min(1)])
    .describe('User message content as a string or array of text, image_url, or file parts.'),
  name: z.string().optional().describe('Optional participant name.'),
});

const assistantMessageSchema = z.object({
  role: z.literal('assistant'),
  content: z
    .string()
    .nullable()
    .optional()
    .describe('Assistant message content (may be null or omitted for tool calls).'),
  name: z.string().optional().describe('Optional participant name.'),
  prefix: z
    .boolean()
    .optional()
    .describe('(Beta) Force the model to start its reply with this assistant content prefix. Automatically routes to /beta/chat/completions. Cannot be used together with tools.'),
  reasoning_content: z
    .string()
    .nullable()
    .optional()
    .describe('Reasoning chain content for thinking mode prefix continuation (prefix: true) or multi-turn tool call replay.'),
  tool_calls: z
    .array(z.looseObject({ id: z.string(), type: z.string() }))
    .optional()
    .describe('Previously returned tool_calls to replay verbatim in multi-turn conversations.'),
  server_tool_calls: z
    .array(z.looseObject({}))
    .optional()
    .describe('DeepSeek extension: previously returned server_tool_calls to replay verbatim.'),
});

const toolMessageSchema = z.object({
  role: z.literal('tool'),
  content: z
    .union([z.string().min(1), z.array(richContentPartSchema).min(1)])
    .describe('Tool result content as a string or array of text, image_url, or file parts.'),
  tool_call_id: z.string().min(1).describe('ID of the tool call this message responds to.'),
});

const latestReminderMessageSchema = z.object({
  role: z.literal('latest_reminder'),
  content: z
    .string()
    .min(1)
    .describe('DeepSeek extension formatted as "<date>,<weekday>,<location>,<platform>,<language>". Must appear immediately before its user message.'),
});

const chatMessageSchema = z.discriminatedUnion('role', [
  systemMessageSchema,
  userMessageSchema,
  assistantMessageSchema,
  toolMessageSchema,
  latestReminderMessageSchema,
]);

const functionToolSchema = z.object({
  type: z.literal('function'),
  function: z.object({
    name: z
      .string()
      .min(1)
      .max(MAX_FUNCTION_NAME_LENGTH)
      .regex(FUNCTION_NAME_REGEX)
      .describe('Function name (1-128 chars, matching ^[a-zA-Z0-9_-]+$).'),
    description: z.string().optional().describe('Description of what the function does.'),
    parameters: z
      .record(z.string(), z.unknown())
      .optional()
      .describe('JSON Schema describing the function parameters.'),
    strict: z
      .boolean()
      .optional()
      .describe(
        '(Beta) Enable strict JSON Schema adherence for function arguments. Automatically routes to /beta/chat/completions.',
      ),
  }),
});

const chatToolSchema = z.discriminatedUnion('type', [
  functionToolSchema,
  z.object({ type: z.literal('deepseek_web_search') }),
  z.object({ type: z.literal('deepseek_read_url') }),
]);

const toolChoiceSchema = z.union([
  z.enum(['none', 'auto', 'required']),
  z.object({
    type: z.literal('function'),
    function: z.object({
      name: z.string().min(1).describe('Name of the function to force.'),
    }),
  }),
]);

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

function isChatThinkingEnabled(
  model: string,
  thinking: { type: 'enabled' | 'disabled' } | null | undefined,
  reasoningEffort: string | undefined,
): boolean {
  if (thinking?.type === 'enabled') {
    return true;
  }
  if (thinking?.type === 'disabled') {
    return false;
  }
  if (reasoningEffort !== undefined) {
    return reasoningEffort !== 'none';
  }
  return isDefaultThinkingModel(model);
}

export const createChatCompletionInputSchema = z
  .object({
    model: z
      .string()
      .min(1)
      .describe('Model ID to use, e.g. "deepseek-flash" or "deepseek-v4-pro".'),
    messages: z
      .array(chatMessageSchema)
      .min(1)
      .describe('Conversation history messages (at least 1).'),
    thinking: z
      .object({
        type: z.enum(['enabled', 'disabled']).describe('Enable or disable thinking mode. Overrides reasoning_effort when provided.'),
      })
      .nullable()
      .optional()
      .describe('Thinking mode configuration. Defaults to enabled unless disabled here or via reasoning_effort: "none".'),
    reasoning_effort: z
      .enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
      .optional()
      .describe('Thinking mode switch and effort level ("none" disables; "low"/"high"/"max" enable, default "high"; "minimal"->"low", "medium"/"xhigh"->"high").'),
    max_tokens: z
      .number()
      .int()
      .min(1)
      .max(MAX_CHAT_MAX_TOKENS)
      .nullable()
      .optional()
      .describe('Maximum completion tokens to generate (1 to 393,216). When thinking mode or web tools are enabled, budget enough tokens (e.g. >= 1,024) because reasoning tokens count against max_tokens and tight caps can return finish_reason: "length" with empty content.'),
    response_format: z
      .object({
        type: z.enum(['text', 'json_object']).describe('Output format: "text" (default) or "json_object" (remember to also instruct JSON output in messages).'),
      })
      .nullable()
      .optional()
      .describe('Response format configuration.'),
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
      .describe('Sampling temperature in [0, 2] (default 1). Ignored in thinking mode.'),
    top_p: z
      .number()
      .gt(0)
      .max(1)
      .nullable()
      .optional()
      .describe('Nucleus sampling probability in (0, 1]. Effective value depends on model and thinking mode.'),
    tools: z
      .array(chatToolSchema)
      .nullable()
      .optional()
      .describe('Tools available to the model: function tools, deepseek_web_search, and deepseek_read_url.'),
    tool_choice: toolChoiceSchema
      .nullable()
      .optional()
      .describe('Tool calling behavior: "none", "auto", "required", or named function object. Forced choices ("required" or named functions) are rejected in thinking mode and whenever deepseek_web_search or deepseek_read_url is declared (use "auto" or "none").'),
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
    logprobs: z
      .boolean()
      .nullable()
      .optional()
      .describe('Whether to return log probabilities of output tokens.'),
    top_logprobs: z
      .number()
      .int()
      .min(0)
      .max(MAX_TOP_LOGPROBS)
      .nullable()
      .optional()
      .describe('Number of most likely tokens to return at each position (0-20). Requires logprobs: true.'),
    user_id: z
      .string()
      .nullable()
      .optional()
      .describe('Optional end-user ID (<= 512 UTF-8 bytes) for safety, KV cache isolation, and scheduling isolation.'),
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
    }

    if (input.tools) {
      const seenNames = new Set<string>();
      for (let i = 0; i < input.tools.length; i += 1) {
        const tool = input.tools[i]!;
        if (tool.type === 'function') {
          if (seenNames.has(tool.function.name)) {
            ctx.addIssue({
              code: 'custom',
              path: ['tools', i, 'function', 'name'],
              message: `Duplicate function tool name "${tool.function.name}".`,
            });
          }
          seenNames.add(tool.function.name);
        }
      }
    }

    const hasWebTool = Boolean(
      input.tools?.some(
        (tool) => tool.type === 'deepseek_web_search' || tool.type === 'deepseek_read_url',
      ),
    );
    const thinkingActive = isChatThinkingEnabled(
      input.model,
      input.thinking,
      input.reasoning_effort,
    );
    if (input.tool_choice !== undefined && input.tool_choice !== null) {
      const isForcedToolChoice =
        typeof input.tool_choice === 'object' || input.tool_choice === 'required';
      if (isForcedToolChoice && hasWebTool) {
        ctx.addIssue({
          code: 'custom',
          path: ['tool_choice'],
          message:
            'Forced tool_choice ("required" or named function) is not supported with deepseek_web_search or deepseek_read_url. Use tool_choice: "auto" or "none" instead.',
        });
      } else if (thinkingActive) {
        if (typeof input.tool_choice === 'object') {
          ctx.addIssue({
            code: 'custom',
            path: ['tool_choice'],
            message:
              'Named function tool_choice is not supported in thinking mode. Disable thinking (reasoning_effort: "none") or use tool_choice: "auto".',
          });
        } else if (input.tool_choice === 'required') {
          ctx.addIssue({
            code: 'custom',
            path: ['tool_choice'],
            message:
              'tool_choice "required" is not supported in thinking mode. Disable thinking (reasoning_effort: "none") or use tool_choice: "auto".',
          });
        }
      }
    }

    const hasPrefixMessage = input.messages.some(
      (msg) => msg.role === 'assistant' && msg.prefix === true,
    );
    if (hasPrefixMessage && input.tools && input.tools.length > 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['tools'],
        message: 'prefix: true cannot be used together with tools (function calls or web tools). Remove either prefix: true or tools.',
      });
    }

    if (
      input.top_logprobs !== undefined &&
      input.top_logprobs !== null &&
      input.logprobs !== true
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['logprobs'],
        message: 'logprobs must be true when top_logprobs is specified.',
      });
    }
  });

export const createChatCompletionOutputSchema = z.looseObject({
  id: z.string(),
  object: z.string(),
  created: z.number(),
  model: z.string(),
  system_fingerprint: z.string().nullish(),
  choices: z.array(
    z.looseObject({
      index: z.number(),
      finish_reason: z.string().nullish(),
      message: z.looseObject({
        role: z.string(),
        content: z.string().nullish(),
        reasoning_content: z.string().nullish(),
        tool_calls: z.array(z.looseObject({ id: z.string(), type: z.string() })).nullish(),
        annotations: z.array(z.looseObject({})).nullish(),
        server_tool_calls: z.array(z.looseObject({})).nullish(),
        title: z.string().nullish(),
        refusal: z.string().nullish(),
      }),
      logprobs: z.looseObject({}).nullish(),
    }),
  ),
  usage: z.looseObject({}).nullish(),
});

export type CreateChatCompletionInput = z.infer<typeof createChatCompletionInputSchema>;

function validateAndNormalizeChatPayload(input: CreateChatCompletionInput): {
  pathname: '/chat/completions' | '/beta/chat/completions';
  body: Record<string, unknown>;
} {
  let usesBetaPrefix = false;

  const messages = input.messages.map((msg, msgIndex) => {
    if (msg.role === 'assistant' && msg.prefix === true) {
      usesBetaPrefix = true;
    }

    if ((msg.role === 'user' || msg.role === 'tool') && Array.isArray(msg.content)) {
      const content = msg.content.map((part, partIndex) => {
        if (part.type === 'image_url') {
          return {
            ...part,
            image_url: {
              ...part.image_url,
              url: validateImageUrlOrDataUrl(
                part.image_url.url,
                `messages[${msgIndex}].content[${partIndex}].image_url.url`,
              ),
            },
          };
        }
        if (part.type === 'file') {
          if (part.file_id !== undefined) {
            return {
              ...part,
              file_id: validateFileId(part.file_id),
            };
          }
          if (part.file_data !== undefined) {
            const trimmed = part.file_data.trim();
            const markerIdx = trimmed.indexOf(';base64,');
            if (!trimmed.startsWith('data:') || markerIdx < 0 || markerIdx + ';base64,'.length >= trimmed.length) {
              throw new ValidationError(
                `Invalid messages[${msgIndex}].content[${partIndex}].file_data: must be a non-empty base64 data URL (e.g. data:image/jpeg;base64,...).`,
              );
            }
            return {
              ...part,
              file_data: trimmed,
            };
          }
        }
        return part;
      });
      return { ...msg, content };
    }

    return msg;
  });

  const body: Record<string, unknown> = {
    model: input.model,
    messages,
    stream: false,
  };

  if (input.thinking !== undefined) body.thinking = input.thinking;
  if (input.reasoning_effort !== undefined) body.reasoning_effort = input.reasoning_effort;
  if (input.max_tokens !== undefined) body.max_tokens = input.max_tokens;
  if (input.response_format !== undefined) body.response_format = input.response_format;
  if (input.stop !== undefined) {
    body.stop = input.stop === null ? null : validateStopSequences(input.stop, 'stop');
  }
  if (input.temperature !== undefined) body.temperature = input.temperature;
  if (input.top_p !== undefined) body.top_p = input.top_p;
  if (input.tools !== undefined) body.tools = input.tools;
  if (input.tool_choice !== undefined) body.tool_choice = input.tool_choice;
  if (input.safety_check !== undefined) body.safety_check = input.safety_check;
  if (input.title !== undefined) body.title = input.title;
  if (input.logprobs !== undefined) body.logprobs = input.logprobs;
  if (input.top_logprobs !== undefined) body.top_logprobs = input.top_logprobs;
  if (input.user_id !== undefined) {
    body.user_id =
      input.user_id === null
        ? null
        : validateUtf8MaxBytes(input.user_id, MAX_USER_ID_BYTES, 'user_id');
  }

  const usesBetaStrict = Boolean(
    input.tools?.some((tool) => tool.type === 'function' && tool.function.strict === true),
  );
  const usesBeta = usesBetaPrefix || usesBetaStrict;

  return {
    pathname: usesBeta ? '/beta/chat/completions' : '/chat/completions',
    body,
  };
}

export function registerCreateChatCompletionTool(server: McpServer, client: DeepSeekClient): void {
  server.registerTool(
    'deepseek_create_chat_completion',
    {
      title: 'DeepSeek Chat Completion',
      description:
        'Create a chat completion via DeepSeek Chat Completions API (POST /chat/completions; automatically routes to /beta/chat/completions when any assistant message sets prefix: true or any function tool sets strict: true). Note: prefix: true cannot be combined with tools. Supports thinking mode, reasoning effort, tool calls, DeepSeek web tools (deepseek_web_search, deepseek_read_url), image/file inputs, JSON mode, logprobs, safety_check, and title generation. Always runs non-streaming (stream: false) because MCP tool calls are single request/response invocations.',
      inputSchema: createChatCompletionInputSchema,
      outputSchema: createChatCompletionOutputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (input, ctx) => {
      try {
        const signal = ctx?.mcpReq?.signal;
        const { pathname, body } = validateAndNormalizeChatPayload(input);
        const result = await client.requestJson<ChatCompletionResponse>(pathname, {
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
