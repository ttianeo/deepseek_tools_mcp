// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { ArtifactBackend } from '../artifacts.js';
import type { DeepSeekClient } from '../client.js';
import {
  DEFAULT_HTTP_MAX_BODY_BYTES,
  MAX_FILENAME_BYTES,
  MAX_OCR_FILE_BYTES,
} from '../config.js';
import type { OcrResponse } from '../types.js';
import { resolveBinaryBlobInput } from '../utils/files.js';
import type { RemoteFileFetcher } from '../utils/remote-fetch.js';
import { formatErrorResult, formatJsonResult } from '../utils/results.js';
import { sanitizeFilename } from '../utils/validation.js';

const OCR_OPEN_TAGS = ['<｜ref｜>', '<|ref|>', '<｜box｜>', '<|box|>'] as const;
const OCR_CLOSE_TAGS = ['<｜/ref｜>', '<|/ref|>', '<｜/box｜>', '<|/box|>'] as const;

/**
 * Strip DeepSeek OCR `<｜ref｜>...<｜/ref｜>` and `<｜box｜>...<｜/box｜>` layout tokens
 * from recognized page text in linear O(n) time (avoiding ReDoS on unclosed tags)
 * while preserving indentation of Markdown lists, YAML, and code blocks.
 */
export function stripOcrLayoutTokens(text: string): string {
  let out = '';
  let i = 0;
  let noMoreRefClose = false;
  let noMoreBoxClose = false;

  while (i < text.length) {
    const nextLt = text.indexOf('<', i);
    if (nextLt < 0) {
      out += text.slice(i);
      break;
    }
    if (nextLt > i) {
      out += text.slice(i, nextLt);
    }

    let matchedCloseTagEnd = -1;
    for (let t = 0; t < OCR_OPEN_TAGS.length; t += 1) {
      const openTag = OCR_OPEN_TAGS[t]!;
      if (text.startsWith(openTag, nextLt)) {
        const isRef = t < 2;
        if ((isRef && noMoreRefClose) || (!isRef && noMoreBoxClose)) {
          break;
        }
        const contentStart = nextLt + openTag.length;
        const closeA = isRef ? OCR_CLOSE_TAGS[0] : OCR_CLOSE_TAGS[2];
        const closeB = isRef ? OCR_CLOSE_TAGS[1] : OCR_CLOSE_TAGS[3];
        const idxA = text.indexOf(closeA, contentStart);
        const idxB = text.indexOf(closeB, contentStart);
        let closeIdx = -1;
        let closeLen = 0;
        if (idxA >= 0 && (idxB < 0 || idxA <= idxB)) {
          closeIdx = idxA;
          closeLen = closeA.length;
        } else if (idxB >= 0) {
          closeIdx = idxB;
          closeLen = closeB.length;
        }
        if (closeIdx >= 0) {
          matchedCloseTagEnd = closeIdx + closeLen;
          while (
            matchedCloseTagEnd < text.length &&
            (text[matchedCloseTagEnd] === ' ' || text[matchedCloseTagEnd] === '\t')
          ) {
            matchedCloseTagEnd += 1;
          }
        } else if (isRef) {
          noMoreRefClose = true;
        } else {
          noMoreBoxClose = true;
        }
        break;
      }
    }

    if (matchedCloseTagEnd >= 0) {
      i = matchedCloseTagEnd;
    } else {
      out += '<';
      i = nextLt + 1;
    }
  }

  return out
    .replace(/^(?:[ \t]*\r?\n)+/, '')
    .replace(/\s+$/, '');
}

function formatApproxInlineBudget(maxBodyBytes: number): string {
  const approxRawBytes = Math.max(1, Math.floor((maxBodyBytes * 3) / 4));
  if (approxRawBytes >= 1024 * 1024) {
    const mib = Math.round((approxRawBytes / (1024 * 1024)) * 10) / 10;
    return `~${mib} MiB`;
  }
  const kib = Math.max(1, Math.round(approxRawBytes / 1024));
  return `~${kib} KiB`;
}

export interface OcrLocalSchemaOptions {
  allowRemoteFileUrls?: boolean;
}

export function buildOcrLocalInputSchema(options: OcrLocalSchemaOptions = {}) {
  const allowRemoteFileUrls = options.allowRemoteFileUrls ?? true;
  const allowedText = allowRemoteFileUrls
    ? 'file_path, file_base64, or file_url'
    : 'file_path or file_base64';

  const shape: Record<string, z.ZodType> = {
    purpose: z
      .enum(['text_recognition', 'rich_layout_recognition'])
      .describe(
        '"text_recognition" extracts text directly from Word/PPT files without images and runs page-by-page OCR on other files. "rich_layout_recognition" runs page-by-page layout OCR on all files.',
      ),
    file_path: z
      .string()
      .optional()
      .describe(
        `Local path to the document or image (PDF, DOC/DOCX, PPT/PPTX, PNG, JPEG, WebP, GIF, BMP, TIFF; max 100 MiB, max 1,000 pages). Provide exactly one of ${allowedText}.`,
      ),
    file_base64: z
      .string()
      .optional()
      .describe('Standard Base64 file contents without a "data:" prefix (decoded max 100 MiB). Requires filename.'),
  };

  if (allowRemoteFileUrls) {
    shape.file_url = z
      .string()
      .max(8_192)
      .optional()
      .describe(
        'Public HTTP/HTTPS URL to fetch server-side (SSRF-protected, no credentials, max 8,192 chars) for OCR up to 100 MiB without Base64 overhead.',
      );
  }

  shape.filename = z
    .string()
    .optional()
    .describe(
      `Filename sent with the multipart upload. Required when using file_base64; optional override when using ${allowRemoteFileUrls ? 'file_path or file_url' : 'file_path'}.`,
    );

  shape.strip_layout_tokens = z
    .boolean()
    .default(false)
    .describe(
      'When true, strips DeepSeek <｜ref｜>/<｜box｜> layout tokens from pages[].text for cleaner plain text. Defaults to false (raw model output preserved unmodified).',
    );

  return z.object(shape).superRefine((raw, ctx) => {
    const input = raw as {
      file_path?: string;
      file_base64?: string;
      file_url?: string;
      filename?: string;
    };
    const sources = [
      input.file_path !== undefined,
      input.file_base64 !== undefined,
      allowRemoteFileUrls && input.file_url !== undefined,
    ].filter(Boolean).length;
    if (sources !== 1) {
      ctx.addIssue({
        code: 'custom',
        message: `Provide exactly one of ${allowedText}.`,
      });
    }
    if (input.file_base64 !== undefined && (!input.filename || input.filename.trim() === '')) {
      ctx.addIssue({
        code: 'custom',
        path: ['filename'],
        message: 'filename is required when providing file_base64.',
      });
    }
  });
}

export const ocrInputSchema = buildOcrLocalInputSchema();

export const ocrOutputSchema = z.looseObject({
  id: z.string(),
  object: z.string(),
  created: z.number(),
  purpose: z.string(),
  page_count: z.number(),
  pages: z.array(
    z.looseObject({
      index: z.number(),
      text: z.string(),
      finish_reason: z.string().nullish(),
    }),
  ),
  usage: z
    .looseObject({
      input_tokens: z.number(),
      output_tokens: z.number(),
      total_tokens: z.number(),
    })
    .nullish(),
});

export interface OcrRemoteSchemaOptions {
  allowRemoteFileUrls?: boolean;
  allowArtifacts?: boolean;
  maxBodyBytes?: number;
  artifactBasePath?: string;
}

export function buildOcrRemoteInputSchema(options: OcrRemoteSchemaOptions = {}) {
  const allowRemoteFileUrls = options.allowRemoteFileUrls ?? true;
  const allowArtifacts = options.allowArtifacts ?? true;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_HTTP_MAX_BODY_BYTES;
  const inlineBudget = formatApproxInlineBudget(maxBodyBytes);
  const artifactPath = options.artifactBasePath ?? '/mcp/artifacts';

  const allowedList: string[] = ['file_base64'];
  if (allowRemoteFileUrls) allowedList.push('file_url');
  if (allowArtifacts) allowedList.push('artifact_id');
  const allowedText = allowedList.join(', ');

  const shape: Record<string, z.ZodType> = {
    purpose: z
      .enum(['text_recognition', 'rich_layout_recognition'])
      .describe(
        '"text_recognition" extracts text directly from Word/PPT files without images and runs page-by-page OCR on other files. "rich_layout_recognition" runs page-by-page layout OCR on all files.',
      ),
    file_base64: z
      .string()
      .min(1)
      .optional()
      .describe(
        `Standard Base64 file contents without a "data:" prefix (requires filename). Practical inline limit is ${inlineBudget} raw bytes due to the HTTP JSON body cap; use ${allowRemoteFileUrls && allowArtifacts ? 'file_url or artifact_id' : allowRemoteFileUrls ? 'file_url' : allowArtifacts ? 'artifact_id' : 'a higher MCP_HTTP_MAX_BODY_BYTES'} for larger documents up to 100 MiB. Local file_path is disabled in HTTP mode.`,
      ),
  };

  if (allowRemoteFileUrls) {
    shape.file_url = z
      .string()
      .min(1)
      .max(8_192)
      .optional()
      .describe(
        'Public HTTP/HTTPS URL to fetch server-side (SSRF-protected, no credentials, max 8,192 chars) for OCR up to 100 MiB without Base64 overhead.',
      );
  }

  if (allowArtifacts) {
    shape.artifact_id = z
      .string()
      .min(1)
      .optional()
      .describe(
        `Ephemeral in-memory artifact_id previously uploaded via POST ${artifactPath}. Bypasses JSON/Base64 limits up to 100 MiB.`,
      );
  }

  shape.filename = z
    .string()
    .min(1)
    .optional()
    .describe(
      'Filename sent with the multipart upload (bare filename, no path separators). Required when using file_base64; optional override when using file_url or artifact_id.',
    );

  shape.strip_layout_tokens = z
    .boolean()
    .default(false)
    .describe(
      'When true, strips DeepSeek <｜ref｜>/<｜box｜> layout tokens from pages[].text for cleaner plain text. Defaults to false (raw model output preserved unmodified).',
    );

  return z
    .strictObject(shape, {
      error: (issue) =>
        issue.code === 'unrecognized_keys'
          ? `Unsupported parameter(s) in HTTP mode: ${(issue as { keys?: string[] }).keys?.join(', ') ?? 'unknown'}. Local file_path is disabled in HTTP mode; refresh your MCP client tool schemas and provide one of ${allowedText}.`
          : undefined,
    })
    .superRefine((raw, ctx) => {
      const input = raw as {
        file_base64?: string;
        file_url?: string;
        artifact_id?: string;
        filename?: string;
      };
      const sources = [
        input.file_base64 !== undefined,
        allowRemoteFileUrls && input.file_url !== undefined,
        allowArtifacts && input.artifact_id !== undefined,
      ].filter(Boolean).length;
      if (sources !== 1) {
        ctx.addIssue({
          code: 'custom',
          message: `Provide exactly one of ${allowedText}.`,
        });
      }
      if (input.file_base64 !== undefined && (!input.filename || input.filename.trim() === '')) {
        ctx.addIssue({
          code: 'custom',
          path: ['filename'],
          message: 'filename is required when providing file_base64.',
        });
      }
    });
}

export const ocrRemoteInputSchema = buildOcrRemoteInputSchema();

export interface RegisterOcrToolOptions {
  allowLocalFiles?: boolean;
  allowRemoteFileUrls?: boolean;
  remoteFileFetcher?: RemoteFileFetcher;
  maxBodyBytes?: number;
  artifactStore?: ArtifactBackend;
  artifactOwnerKeyHash?: string;
  artifactOwnerKeyHashes?: readonly string[];
  artifactBasePath?: string;
}

interface OcrToolArgs {
  purpose: 'text_recognition' | 'rich_layout_recognition';
  file_path?: string;
  file_base64?: string;
  file_url?: string;
  artifact_id?: string;
  filename?: string;
  strip_layout_tokens?: boolean;
}

export function registerOcrTool(
  server: McpServer,
  client: DeepSeekClient,
  options: RegisterOcrToolOptions = {},
): void {
  const allowLocalFiles = options.allowLocalFiles ?? true;
  const allowRemoteFileUrls = options.allowRemoteFileUrls ?? true;
  const allowArtifacts = options.artifactStore !== undefined;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_HTTP_MAX_BODY_BYTES;
  const artifactBasePath = options.artifactBasePath ?? '/mcp/artifacts';

  const inputSchema = allowLocalFiles
    ? buildOcrLocalInputSchema({ allowRemoteFileUrls })
    : buildOcrRemoteInputSchema({
        allowRemoteFileUrls,
        allowArtifacts,
        maxBodyBytes,
        artifactBasePath,
      });

  const remoteTransferNote = [
    allowRemoteFileUrls ? 'file_url (public HTTP/HTTPS URL)' : null,
    allowArtifacts ? `artifact_id (staged via POST ${artifactBasePath})` : null,
    `or pure Base64 file_base64 + filename (inline Base64 practical cap ${formatApproxInlineBudget(maxBodyBytes)} under HTTP JSON body limit)`,
  ]
    .filter((part): part is string => part !== null)
    .join(', ');

  const localSourcesNote = allowRemoteFileUrls
    ? 'a local file_path, public file_url, or pure Base64 file_base64 (with filename)'
    : 'a local file_path or pure Base64 file_base64 (with filename)';

  const description = allowLocalFiles
    ? `Recognize text in PDF, Word (DOC/DOCX), PowerPoint (PPT/PPTX), or image files page by page using the DeepSeek OCR API. Accepts ${localSourcesNote}. Limits: 100 MiB, 1,000 pages, 180s total recognition window, 15 concurrent recognitions per account. Raw model output (including special layout/box tokens with normalized 0-1000 coordinates) is preserved unmodified unless strip_layout_tokens is set to true. Note: disconnecting does not cancel an in-progress recognition job.`
    : `Recognize text in PDF, Word (DOC/DOCX), PowerPoint (PPT/PPTX), or image files page by page using the DeepSeek OCR API. Local file_path is disabled in HTTP mode; provide ${remoteTransferNote}. Upstream limits: 100 MiB, 1,000 pages, 180s total recognition window, 15 concurrent recognitions per account. Raw model output (including special layout/box tokens with normalized 0-1000 coordinates) is preserved unmodified unless strip_layout_tokens is set to true. Note: disconnecting does not cancel an in-progress recognition job.`;

  server.registerTool(
    'deepseek_ocr',
    {
      title: 'DeepSeek Document & Image OCR',
      description,
      inputSchema,
      outputSchema: ocrOutputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (rawInput: unknown, ctx?: ServerContext) => {
      const input = rawInput as OcrToolArgs;
      try {
        const signal = ctx?.mcpReq?.signal;
        // Require a DeepSeek API key before fetching remote file_url or reading local files.
        client.requireApiKey();

        const config = client.getConfig();
        const binary = await resolveBinaryBlobInput({
          filePath: allowLocalFiles ? input.file_path : undefined,
          fileBase64: input.file_base64,
          fileUrl: allowRemoteFileUrls ? input.file_url : undefined,
          artifactId: allowArtifacts ? input.artifact_id : undefined,
          filename: input.filename,
          allowLocalFiles,
          allowRemoteFileUrls,
          allowedLocalDirs: config.allowedLocalDirs,
          signal,
          remoteFileFetcher: options.remoteFileFetcher,
          remoteFetchTimeoutMs: config.timeoutMs,
          artifactStore: options.artifactStore,
          ownerKeyHash: options.artifactOwnerKeyHash,
          ownerKeyHashes: options.artifactOwnerKeyHashes,
          maxBytes: MAX_OCR_FILE_BYTES,
          label: 'OCR',
        });

        const safeFilename = sanitizeFilename(binary.filename, MAX_FILENAME_BYTES);

        // DeepSeek OCR rejects any multipart field other than "purpose" and "file".
        const formData = new FormData();
        formData.append('purpose', input.purpose);
        formData.append('file', binary.blob, safeFilename);

        const result = await client.requestMultipartJson<OcrResponse>(
          '/v1/tools/ocr',
          formData,
          config.ocrTimeoutMs,
          { checkEmbeddedError: 'ocr', signal },
        );

        if (input.strip_layout_tokens) {
          const cleaned: OcrResponse = {
            ...result,
            pages: result.pages.map((page) => ({
              ...page,
              text: stripOcrLayoutTokens(page.text),
            })),
          };
          return formatJsonResult(cleaned);
        }

        return formatJsonResult(result);
      } catch (error) {
        return formatErrorResult(error, [client.getConfig().apiKey]);
      }
    },
  );
}
