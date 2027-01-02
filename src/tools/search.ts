// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { ArtifactBackend } from '../artifacts.js';
import type { DeepSeekClient } from '../client.js';
import {
  DEFAULT_HTTP_MAX_BODY_BYTES,
  MAX_SEARCH_BODY_BYTES,
  MAX_SEARCH_IMAGE_BYTES,
} from '../config.js';
import type { SearchImageRegion, SearchRequest, SearchResponse } from '../types.js';
import { readLocalFileWithLimit, validateAndCleanBase64 } from '../utils/files.js';
import { formatErrorResult, formatJsonResult } from '../utils/results.js';
import { ValidationError, isNonWhitespace, validateHttpUrl } from '../utils/validation.js';

function formatApproxInlineBudget(maxBodyBytes: number): string {
  const approxRawBytes = Math.max(1, Math.floor((maxBodyBytes * 3) / 4));
  if (approxRawBytes >= 1024 * 1024) {
    const mib = Math.round((approxRawBytes / (1024 * 1024)) * 10) / 10;
    return `~${mib} MiB`;
  }
  const kib = Math.max(1, Math.round(approxRawBytes / 1024));
  return `~${kib} KiB`;
}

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
      .describe('Query image HTTP/HTTPS URL (no credentials, max 8,192 chars). Allowed only when type is "image_to_image". Prefer originurl or direct image URLs over temporary search-image.deepseeksvc.com proxy URLs returned by text_to_image (which may fail with unsupported image format). Third-party hosts may also block upstream fetches with anti-hotlink/bot protection (HTTP 400 "unable to fetch image from \'image.url\'"); fall back to image_base64 or image_path if that happens.'),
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
      .describe('Optional original user question (1-10,000 chars) to improve search intent understanding.'),
    localization: z
      .string()
      .optional()
      .describe('Optional IP address used to prioritize localized search results.'),
    need_content: z
      .boolean()
      .default(false)
      .describe('Whether to include page body content in results (string for text search, text/image segments array for image search). Defaults to false.'),
    max_summary_chars: z
      .number()
      .int()
      .min(0)
      .max(10_000)
      .optional()
      .describe(
        'Optional character cap applied to each result summary to keep response payloads compact (0 omits summary text). Omit to return upstream summaries unmodified.',
      ),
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

export interface SearchRemoteSchemaOptions {
  allowArtifacts?: boolean;
  maxBodyBytes?: number;
  artifactBasePath?: string;
}

export function buildSearchRemoteInputSchema(options: SearchRemoteSchemaOptions = {}) {
  const allowArtifacts = options.allowArtifacts ?? true;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_HTTP_MAX_BODY_BYTES;
  const inlineBudget = formatApproxInlineBudget(maxBodyBytes);
  const artifactPath = options.artifactBasePath ?? '/mcp/artifacts';

  const allowedSources = allowArtifacts
    ? 'image_url, image_base64, or artifact_id'
    : 'image_url or image_base64';

  const shape: Record<string, z.ZodType> = {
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
      .describe(
        `Query image HTTP/HTTPS URL (no credentials, max 8,192 chars). Allowed only when type is "image_to_image". Preferred for large images; prefer originurl over temporary search-image.deepseeksvc.com proxy URLs from text_to_image (which may fail with unsupported image format). Third-party hosts may also block upstream fetches with anti-hotlink/bot protection (HTTP 400 "unable to fetch image from 'image.url'"); fall back to ${allowArtifacts ? 'image_base64 or artifact_id' : 'image_base64'} if that happens.`,
      ),
    image_base64: z
      .string()
      .optional()
      .describe(
        `Query image in standard Base64 without a "data:" prefix (practical inline limit ${inlineBudget} raw bytes due to HTTP JSON body cap; use ${allowArtifacts ? 'image_url or artifact_id' : 'image_url'} for larger images up to 32 MiB). Allowed only when type is "image_to_image". Local image_path is disabled in HTTP mode.`,
      ),
  };

  if (allowArtifacts) {
    shape.artifact_id = z
      .string()
      .min(1)
      .optional()
      .describe(
        `Ephemeral in-memory artifact_id previously uploaded via POST ${artifactPath} (max 32 MiB). Allowed only when type is "image_to_image".`,
      );
  }

  shape.image_region = imageRegionSchema
    .optional()
    .describe('Optional crop region [0, 1] relative coordinates for "image_to_image" search.');
  shape.count = z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(10)
    .describe('Number of results to return (1-50). Defaults to 10.');
  shape.ori_question = z
    .string()
    .min(1)
    .max(10_000)
    .nullable()
    .optional()
    .describe('Optional original user question (1-10,000 chars) to improve search intent understanding.');
  shape.localization = z
    .string()
    .optional()
    .describe('Optional IP address used to prioritize localized search results.');
  shape.need_content = z
    .boolean()
    .default(false)
    .describe('Whether to include page body content in results (string for text search, text/image segments array for image search). Defaults to false.');
  shape.max_summary_chars = z
    .number()
    .int()
    .min(0)
    .max(10_000)
    .optional()
    .describe(
      'Optional character cap applied to each result summary to keep response payloads compact (0 omits summary text). Omit to return upstream summaries unmodified.',
    );

  return z
    .strictObject(shape, {
      error: (issue) =>
        issue.code === 'unrecognized_keys'
          ? `Unsupported parameter(s) in HTTP mode: ${(issue as { keys?: string[] }).keys?.join(', ') ?? 'unknown'}. Local image_path is disabled in HTTP mode; refresh your MCP client tool schemas and use ${allowedSources}.`
          : undefined,
    })
    .superRefine((raw, ctx) => {
      const input = raw as {
        type: 'text' | 'text_to_image' | 'image_to_image';
        query?: string;
        image_url?: string;
        image_base64?: string;
        artifact_id?: string;
        image_region?: SearchImageRegion;
      };
      const imageSources = [
        input.image_url !== undefined ? 'image_url' : null,
        input.image_base64 !== undefined ? 'image_base64' : null,
        allowArtifacts && input.artifact_id !== undefined ? 'artifact_id' : null,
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
            message: `When type is "image_to_image", provide exactly one of ${allowedSources}.`,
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
            message: `${allowedSources}, and image_region are only allowed when type is "image_to_image".`,
          });
        }
      }
    });
}

export const searchRemoteInputSchema = buildSearchRemoteInputSchema();

const searchContentSegmentSchema = z.discriminatedUnion('type', [
  z.looseObject({ type: z.literal('text'), text: z.string() }),
  z.looseObject({ type: z.literal('image'), img_url: z.string(), img_alt: z.string().nullish() }),
]);

export const searchOutputSchema = z.looseObject({
  type: z.string(),
  results: z.array(
    z.looseObject({
      rerank_score: z.number().nullish(),
      title: z.string().nullish(),
      url: z.string(),
      snippet: z.string().nullish(),
      summary: z.string().nullish(),
      content: z.union([z.string(), z.array(searchContentSegmentSchema)]).nullish(),
      site_name: z.string().nullish(),
      site_icon: z.string().nullish(),
      date: z.string().nullish(),
      authority: z.number().nullish(),
      image: z
        .looseObject({
          originurl: z.string().nullish(),
          image_alt: z.string().nullish(),
          url: z.string().nullish(),
          thumbnail_url: z.string().nullish(),
        })
        .nullish(),
    }),
  ),
});

export type SearchInput = z.infer<typeof searchInputSchema> & { artifact_id?: string };

interface BuildSearchPayloadContext {
  allowLocalFiles: boolean;
  allowedLocalDirs?: readonly string[];
  signal?: AbortSignal;
  artifactStore?: ArtifactBackend;
  artifactOwnerKeyHash?: string;
  artifactOwnerKeyHashes?: readonly string[];
}

async function buildSearchPayloadRawBody(
  input: SearchInput,
  ctx: BuildSearchPayloadContext,
): Promise<string> {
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
      const { cleaned } = validateAndCleanBase64(
        input.image_base64,
        MAX_SEARCH_IMAGE_BYTES,
        'image_base64',
      );
      payload.image = {
        base64: cleaned,
        ...(region ? { region } : {}),
      };
    } else if (input.artifact_id !== undefined) {
      if (!ctx.artifactStore) {
        throw new ValidationError(
          'artifact_id is not available because HTTP artifact storage is disabled.',
        );
      }
      const ownerHashes =
        ctx.artifactOwnerKeyHashes && ctx.artifactOwnerKeyHashes.length > 0
          ? ctx.artifactOwnerKeyHashes
          : ctx.artifactOwnerKeyHash
            ? [ctx.artifactOwnerKeyHash]
            : [];
      if (ownerHashes.length === 0) {
        throw new ValidationError('artifact_id requires client API key authentication.');
      }
      const entry = await ctx.artifactStore.get(input.artifact_id, ownerHashes);
      if (!entry) {
        throw new ValidationError(
          'Invalid artifact_id for image search: artifact not found, expired, or not owned by this API key.',
        );
      }
      if (entry.data.byteLength > MAX_SEARCH_IMAGE_BYTES) {
        throw new ValidationError(
          `Invalid image search artifact: size (${entry.data.byteLength} bytes) exceeds maximum allowed (${MAX_SEARCH_IMAGE_BYTES} bytes).`,
        );
      }
      payload.image = {
        base64: entry.data.toString('base64'),
        ...(region ? { region } : {}),
      };
    } else if (input.image_path !== undefined) {
      if (!ctx.allowLocalFiles) {
        throw new ValidationError(
          'image_path is disabled in remote HTTP mode; provide image_url, image_base64, or artifact_id instead.',
        );
      }
      const file = await readLocalFileWithLimit(
        input.image_path,
        MAX_SEARCH_IMAGE_BYTES,
        'image_path',
        {
          allowedLocalDirs: ctx.allowedLocalDirs,
          signal: ctx.signal,
        },
      );
      payload.image = {
        base64: file.data.toString('base64'),
        ...(region ? { region } : {}),
      };
    }
  }

  const rawBody = JSON.stringify(payload);
  const bodyBytes = Buffer.byteLength(rawBody, 'utf8');
  if (bodyBytes > MAX_SEARCH_BODY_BYTES) {
    throw new ValidationError(
      `Search request body size (${bodyBytes} bytes) exceeds maximum allowed (${MAX_SEARCH_BODY_BYTES} bytes).`,
    );
  }

  return rawBody;
}

function applyMaxSummaryChars(result: SearchResponse, maxSummaryChars: number): SearchResponse {
  if (!Array.isArray(result.results)) {
    return result;
  }
  return {
    ...result,
    results: result.results.map((item) => {
      if (item === null || typeof item !== 'object' || typeof item.summary !== 'string') {
        return item;
      }
      const codePoints = Array.from(item.summary);
      if (codePoints.length <= maxSummaryChars) {
        return item;
      }
      if (maxSummaryChars === 0) {
        return { ...item, summary: '' };
      }
      if (maxSummaryChars === 1) {
        return { ...item, summary: '…' };
      }
      return {
        ...item,
        summary: `${codePoints.slice(0, maxSummaryChars - 1).join('')}…`,
      };
    }),
  };
}

export interface RegisterSearchToolOptions {
  allowLocalFiles?: boolean;
  maxBodyBytes?: number;
  artifactStore?: ArtifactBackend;
  artifactOwnerKeyHash?: string;
  artifactOwnerKeyHashes?: readonly string[];
  artifactBasePath?: string;
}

export function registerSearchTool(
  server: McpServer,
  client: DeepSeekClient,
  options: RegisterSearchToolOptions = {},
): void {
  const allowLocalFiles = options.allowLocalFiles ?? true;
  const allowArtifacts = options.artifactStore !== undefined;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_HTTP_MAX_BODY_BYTES;
  const artifactBasePath = options.artifactBasePath ?? '/mcp/artifacts';

  const inputSchema = allowLocalFiles
    ? searchInputSchema
    : buildSearchRemoteInputSchema({
        allowArtifacts,
        maxBodyBytes,
        artifactBasePath,
      });

  const description = allowLocalFiles
    ? 'Search the web or find images using DeepSeek Search API. Supports "text" (web pages), "text_to_image" (search images by text), and "image_to_image" (search by image URL, Base64, or local file path, with optional crop region). Use max_summary_chars to keep responses compact when needed. Note: temporary image URLs and thumbnail URLs in image search responses expire after 7 days and may fail if passed directly back into image_to_image (prefer originurl, image_base64, or image_path); originurl may be omitted, signed with short expiry, blocked by anti-hotlink/bot protection, or unreachable—fall back to image_base64 or image_path if fetching image_url fails.'
    : `Search the web or find images using DeepSeek Search API. Supports "text" (web pages), "text_to_image" (search images by text), and "image_to_image" (search by image_url, ${allowArtifacts ? `artifact_id staged via POST ${artifactBasePath}, ` : ''}or image_base64 with inline practical cap ${formatApproxInlineBudget(maxBodyBytes)}; local image_path is disabled in HTTP mode). Use max_summary_chars to keep responses compact when needed. Note: temporary image URLs and thumbnail URLs in image search responses expire after 7 days and may fail if passed directly back into image_to_image (prefer originurl, image_base64${allowArtifacts ? ', or artifact_id' : ''}); originurl may be omitted, signed with short expiry, blocked by anti-hotlink/bot protection, or unreachable—fall back to image_base64${allowArtifacts ? ' or artifact_id' : ''} if fetching image_url fails.`;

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
    async (rawInput: unknown, ctx?: ServerContext) => {
      const input = rawInput as SearchInput;
      try {
        const signal = ctx?.mcpReq?.signal;
        // Require a DeepSeek API key before reading local image files or large inputs.
        client.requireApiKey();

        const rawBody = await buildSearchPayloadRawBody(input, {
          allowLocalFiles,
          allowedLocalDirs: client.getConfig().allowedLocalDirs,
          signal,
          artifactStore: options.artifactStore,
          artifactOwnerKeyHash: options.artifactOwnerKeyHash,
          artifactOwnerKeyHashes: options.artifactOwnerKeyHashes,
        });
        const rawResult = await client.requestJson<SearchResponse>('/v1/tools/search', {
          method: 'POST',
          rawBody,
          signal,
        });
        const result =
          input.max_summary_chars !== undefined
            ? applyMaxSummaryChars(rawResult, input.max_summary_chars)
            : rawResult;
        return formatJsonResult(result);
      } catch (error) {
        return formatErrorResult(error, [client.getConfig().apiKey]);
      }
    },
  );
}
