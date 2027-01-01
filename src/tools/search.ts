// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { DeepSeekClient } from '../client.js';
import { MAX_SEARCH_BODY_BYTES, MAX_SEARCH_IMAGE_BYTES } from '../config.js';
import type { SearchImageRegion, SearchRequest, SearchResponse } from '../types.js';
import { decodeBase64Strict, readLocalFileWithLimit } from '../utils/files.js';
import { formatErrorResult, formatJsonResult } from '../utils/results.js';
import { ValidationError, isNonWhitespace, validateHttpUrl } from '../utils/validation.js';

const imageRegionSchema = z
  .object({
    x_min: z.number().min(0).max(1).optional().describe('Left boundary in relative coordinates [0, 1]. Defaults to 0.'),
    y_min: z.number().min(0).max(1).optional().describe('Top boundary in relative coordinates [0, 1]. Defaults to 0.'),
    x_max: z.number().min(0).max(1).optional().describe('Right boundary in relative coordinates [0, 1]. Defaults to 1.'),
    y_max: z.number().min(0).max(1).optional().describe('Bottom boundary in relative coordinates [0, 1]. Defaults to 1.'),
  })
  .superRefine((region, ctx) => {
    const xMin = region.x_min ?? 0;
    const yMin = region.y_min ?? 0;
    const xMax = region.x_max ?? 1;
    const yMax = region.y_max ?? 1;
    if (xMax <= xMin) {
      ctx.addIssue({
        code: 'custom',
        message: 'image_region.x_max must be strictly greater than image_region.x_min.',
      });
    }
    if (yMax <= yMin) {
      ctx.addIssue({
        code: 'custom',
        message: 'image_region.y_max must be strictly greater than image_region.y_min.',
      });
    }
  });

export const searchInputSchema = z
  .object({
    type: z
      .enum(['text', 'text_to_image', 'image_to_image'])
      .default('text')
      .describe('Search mode: "text" for web search, "text_to_image" to search images by text, or "image_to_image" to search by image.'),
    query: z
      .string()
      .min(1)
      .max(10_000)
      .optional()
      .describe(
        'Search query (1-10,000 Unicode chars, non-whitespace). Required for "text" and "text_to_image"; optional auxiliary text for "image_to_image". Supports operators: site:, -site:, -, -"...", "...", lang:, after:, before:.',
      ),
    image_url: z
      .string()
      .max(8_192)
      .optional()
      .describe('Query image HTTP/HTTPS URL (no credentials, max 8,192 chars). Allowed only when type is "image_to_image".'),
    image_base64: z
      .string()
      .optional()
      .describe('Query image in standard Base64 without a "data:" prefix (decoded max 32 MiB). Allowed only when type is "image_to_image".'),
    image_path: z
      .string()
      .optional()
      .describe('Local path to a query image file (JPEG, PNG, GIF, or WebP; max 32 MiB). Allowed only when type is "image_to_image".'),
    image_region: imageRegionSchema
      .optional()
      .describe('Optional crop region [0, 1] relative coordinates for "image_to_image" search.'),
    count: z
      .number()
      .int()
      .min(1)
      .max(50)
      .default(10)
      .describe('Number of results to return (1-50). Defaults to 10.'),
    ori_question: z
      .string()
      .min(1)
      .max(10_000)
      .nullable()
      .optional()
      .describe("Optional original user question (1-10,000 chars) to improve search intent understanding."),
    localization: z
      .string()
      .optional()
      .describe('Optional IP address used to prioritize localized search results.'),
    need_content: z
      .boolean()
      .default(false)
      .describe('Whether to include page body content in results (string for text search, text/image segments array for image search). Defaults to false.'),
  })
  .superRefine((input, ctx) => {
    const imageSources = [
      input.image_url !== undefined ? 'image_url' : null,
      input.image_base64 !== undefined ? 'image_base64' : null,
      input.image_path !== undefined ? 'image_path' : null,
    ].filter((value): value is string => value !== null);

    if (input.query !== undefined && !isNonWhitespace(input.query)) {
      ctx.addIssue({
        code: 'custom',
        path: ['query'],
        message: 'query must not be empty or whitespace-only.',
      });
    }

    if (input.type === 'image_to_image') {
      if (imageSources.length !== 1) {
        ctx.addIssue({
          code: 'custom',
          message:
            'When type is "image_to_image", provide exactly one of image_url, image_base64, or image_path.',
        });
      }
    } else {
      if (input.query === undefined || !isNonWhitespace(input.query)) {
        ctx.addIssue({
          code: 'custom',
          path: ['query'],
          message: `query is required when type is "${input.type}".`,
        });
      }
      if (imageSources.length > 0 || input.image_region !== undefined) {
        ctx.addIssue({
          code: 'custom',
          message: `image_url, image_base64, image_path, and image_region are only allowed when type is "image_to_image".`,
        });
      }
    }
  });

export const searchRemoteInputSchema = z
  .strictObject({
    type: z
      .enum(['text', 'text_to_image', 'image_to_image'])
      .default('text')
      .describe('Search mode: "text" for web search, "text_to_image" to search images by text, or "image_to_image" to search by image.'),
    query: z
      .string()
      .min(1)
      .max(10_000)
      .optional()
      .describe(
        'Search query (1-10,000 Unicode chars, non-whitespace). Required for "text" and "text_to_image"; optional auxiliary text for "image_to_image". Supports operators: site:, -site:, -, -"...", "...", lang:, after:, before:.',
      ),
    image_url: z
      .string()
      .max(8_192)
      .optional()
      .describe('Query image HTTP/HTTPS URL (no credentials, max 8,192 chars). Allowed only when type is "image_to_image".'),
    image_base64: z
      .string()
      .optional()
      .describe('Query image in standard Base64 without a "data:" prefix (decoded max 32 MiB). Allowed only when type is "image_to_image". Local image_path is disabled in HTTP mode.'),
    image_region: imageRegionSchema
      .optional()
      .describe('Optional crop region [0, 1] relative coordinates for "image_to_image" search.'),
    count: z
      .number()
      .int()
      .min(1)
      .max(50)
      .default(10)
      .describe('Number of results to return (1-50). Defaults to 10.'),
    ori_question: z
      .string()
      .min(1)
      .max(10_000)
      .nullable()
      .optional()
      .describe("Optional original user question (1-10,000 chars) to improve search intent understanding."),
    localization: z
      .string()
      .optional()
      .describe('Optional IP address used to prioritize localized search results.'),
    need_content: z
      .boolean()
      .default(false)
      .describe('Whether to include page body content in results (string for text search, text/image segments array for image search). Defaults to false.'),
  })
  .superRefine((input, ctx) => {
    const imageSources = [
      input.image_url !== undefined ? 'image_url' : null,
      input.image_base64 !== undefined ? 'image_base64' : null,
    ].filter((value): value is string => value !== null);

    if (input.query !== undefined && !isNonWhitespace(input.query)) {
      ctx.addIssue({
        code: 'custom',
        path: ['query'],
        message: 'query must not be empty or whitespace-only.',
      });
    }

    if (input.type === 'image_to_image') {
      if (imageSources.length !== 1) {
        ctx.addIssue({
          code: 'custom',
          message:
            'When type is "image_to_image", provide exactly one of image_url or image_base64.',
        });
      }
    } else {
      if (input.query === undefined || !isNonWhitespace(input.query)) {
        ctx.addIssue({
          code: 'custom',
          path: ['query'],
          message: `query is required when type is "${input.type}".`,
        });
      }
      if (imageSources.length > 0 || input.image_region !== undefined) {
        ctx.addIssue({
          code: 'custom',
          message: `image_url, image_base64, and image_region are only allowed when type is "image_to_image".`,
        });
      }
    }
  });

const searchContentSegmentSchema = z.discriminatedUnion('type', [
  z.looseObject({ type: z.literal('text'), text: z.string() }),
  z.looseObject({ type: z.literal('image'), img_url: z.string(), img_alt: z.string() }),
]);

export const searchOutputSchema = z.looseObject({
  type: z.string(),
  results: z.array(
    z.looseObject({
      rerank_score: z.number(),
      title: z.string(),
      url: z.string(),
      snippet: z.string(),
      summary: z.string(),
      content: z.union([z.string(), z.array(searchContentSegmentSchema)]),
      site_name: z.string().nullable(),
      site_icon: z.string().nullable(),
      date: z.string().nullable(),
      authority: z.number(),
      image: z
        .looseObject({
          originurl: z.string().optional(),
          image_alt: z.string(),
          url: z.string().nullable(),
          thumbnail_url: z.string().nullable(),
        })
        .optional(),
    }),
  ),
});

export type SearchInput = z.infer<typeof searchInputSchema>;

async function buildSearchPayload(input: SearchInput, allowLocalFiles: boolean): Promise<SearchRequest> {
  const payload: SearchRequest = {
    type: input.type,
    count: input.count,
    need_content: input.need_content,
  };

  if (input.query !== undefined) {
    payload.query = input.query;
  }
  if (input.ori_question !== undefined) {
    payload.ori_question = input.ori_question;
  }
  if (input.localization !== undefined) {
    payload.localization = input.localization;
  }

  if (input.type === 'image_to_image') {
    const region: SearchImageRegion | undefined = input.image_region;
    if (input.image_url !== undefined) {
      payload.image = {
        url: validateHttpUrl(input.image_url, 'image_url'),
        ...(region ? { region } : {}),
      };
    } else if (input.image_base64 !== undefined) {
      const decoded = decodeBase64Strict(input.image_base64, MAX_SEARCH_IMAGE_BYTES, 'image_base64');
      payload.image = {
        base64: decoded.toString('base64'),
        ...(region ? { region } : {}),
      };
    } else if (input.image_path !== undefined) {
      if (!allowLocalFiles) {
        throw new ValidationError(
          'image_path is disabled in remote HTTP mode; provide image_url or image_base64 instead.',
        );
      }
      const file = await readLocalFileWithLimit(input.image_path, MAX_SEARCH_IMAGE_BYTES, 'image_path');
      payload.image = {
        base64: file.data.toString('base64'),
        ...(region ? { region } : {}),
      };
    }
  }

  const bodyBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  if (bodyBytes > MAX_SEARCH_BODY_BYTES) {
    throw new ValidationError(
      `Search request body size (${bodyBytes} bytes) exceeds maximum allowed (${MAX_SEARCH_BODY_BYTES} bytes).`,
    );
  }

  return payload;
}

export interface RegisterSearchToolOptions {
  allowLocalFiles?: boolean;
}

export function registerSearchTool(
  server: McpServer,
  client: DeepSeekClient,
  options: RegisterSearchToolOptions = {},
): void {
  const allowLocalFiles = options.allowLocalFiles ?? true;
  const inputSchema = allowLocalFiles ? searchInputSchema : searchRemoteInputSchema;
  const description = allowLocalFiles
    ? 'Search the web or find images using DeepSeek Search API. Supports "text" (web pages), "text_to_image" (search images by text), and "image_to_image" (search by image URL, Base64, or local file path, with optional crop region). Note: temporary image URLs and thumbnail URLs in image search responses expire after 7 days; originurl may be omitted or unreachable.'
    : 'Search the web or find images using DeepSeek Search API. Supports "text" (web pages), "text_to_image" (search images by text), and "image_to_image" (search by image URL or Base64 with optional crop region; local image_path is disabled in HTTP mode). Note: temporary image URLs and thumbnail URLs in image search responses expire after 7 days; originurl may be omitted or unreachable.';

  server.registerTool(
    'deepseek_search',
    {
      title: 'DeepSeek Web & Image Search',
      description,
      inputSchema,
      outputSchema: searchOutputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (input: SearchInput) => {
      try {
        const payload = await buildSearchPayload(input, allowLocalFiles);
        const result = await client.requestJson<SearchResponse>('/v1/tools/search', {
          method: 'POST',
          body: payload,
        });
        return formatJsonResult(result);
      } catch (error) {
        return formatErrorResult(error);
      }
    },
  );
}
