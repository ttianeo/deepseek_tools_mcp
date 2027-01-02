// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/server';
import type { SkillsExtension } from '@modelcontextprotocol/server/ext/skills';
import type { ArtifactBackend } from './artifacts.js';
import { DeepSeekClient } from './client.js';
import { loadConfig, type DeepSeekConfig } from './config.js';
import type { RemoteFileFetcher } from './utils/remote-fetch.js';
import { registerAsrTool } from './tools/asr.js';
import { registerCreateChatCompletionTool } from './tools/create-chat-completion.js';
import { registerCreateCompletionTool } from './tools/create-completion.js';
import { registerCreateFileTool } from './tools/create-file.js';
import { registerCreateMessageTool } from './tools/create-message.js';
import { registerCreateResponseTool } from './tools/create-response.js';
import { registerDeleteFileTool } from './tools/delete-file.js';
import { registerFetchTool } from './tools/fetch.js';
import { registerGetBalanceTool } from './tools/get-balance.js';
import { registerListFilesTool } from './tools/list-files.js';
import { registerListModelsTool } from './tools/list-models.js';
import { registerOcrTool } from './tools/ocr.js';
import { registerRetrieveFileTool } from './tools/retrieve-file.js';
import { registerSearchTool } from './tools/search.js';
import { registerTtsTool } from './tools/tts.js';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_JSON = JSON.parse(
  readFileSync(path.resolve(MODULE_DIR, '..', 'package.json'), 'utf8'),
) as { version?: unknown };

export const SERVER_NAME = 'deepseek-tools-mcp';
export const SERVER_VERSION =
  typeof PACKAGE_JSON.version === 'string' && PACKAGE_JSON.version.length > 0
    ? PACKAGE_JSON.version
    : '0.0.0';

export interface ToolCallEvent {
  toolName: string;
  durationMs: number;
  outcome: 'ok' | 'error';
  errorMessage?: string;
}

export interface CreateServerOptions {
  config?: DeepSeekConfig;
  client?: DeepSeekClient;
  skills?: SkillsExtension;
  /** Whether tools may read from or write to local filesystem paths (defaults to true; false in HTTP mode). */
  allowLocalFiles?: boolean;
  /** Whether file_url inputs may fetch public HTTP/HTTPS URLs (defaults to true). */
  allowRemoteFileUrls?: boolean;
  /** Optional custom remote file fetcher (defaults to SSRF-protected fetchRemoteFile). */
  remoteFileFetcher?: RemoteFileFetcher;
  /** Maximum HTTP JSON-RPC POST body size in bytes (used to report accurate Base64 budgets in HTTP mode). */
  maxBodyBytes?: number;
  /** Maximum upstream TTS audio bytes buffered in memory when allowLocalFiles is false. */
  maxTtsBytes?: number;
  /** Optional ephemeral artifact store backend (HTTP mode: memory, redis, postgres, or hybrid). */
  artifactStore?: ArtifactBackend;
  /** Keyed HMAC-SHA256 hash of the calling client's API key for per-caller artifact isolation. */
  artifactOwnerKeyHash?: string;
  /** Candidate HMAC hashes (e.g. primary + previous secret during key rotation). */
  artifactOwnerKeyHashes?: readonly string[];
  /** Relative pathname prefix for HTTP artifact downloads (e.g. "/mcp/artifacts"). */
  artifactBasePath?: string;
  /** Optional public base URL for artifact downloads (e.g. "https://mcp.example.com/deepseek-tools/artifacts"). */
  artifactPublicBaseUrl?: string;
  /** Whether HTTP artifact endpoints also require the server's Authorization Bearer token. */
  artifactRequiresAuthToken?: boolean;
  onToolCallStart?: (toolName: string) => void;
  onToolCall?: (event: ToolCallEvent) => void;
}

const MAX_TOOL_ERROR_SUMMARY_LENGTH = 500;

function truncateErrorSummary(message: string): string {
  const trimmed = message.trim();
  if (trimmed.length <= MAX_TOOL_ERROR_SUMMARY_LENGTH) {
    return trimmed;
  }
  return `${trimmed.slice(0, MAX_TOOL_ERROR_SUMMARY_LENGTH)}...`;
}

function extractToolErrorMessage(result: unknown): string | undefined {
  if (typeof result !== 'object' || result === null || !('content' in result)) {
    return undefined;
  }
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) {
    return undefined;
  }
  for (const item of content) {
    if (
      typeof item === 'object' &&
      item !== null &&
      (item as { type?: unknown }).type === 'text' &&
      typeof (item as { text?: unknown }).text === 'string'
    ) {
      const summary = truncateErrorSummary((item as { text: string }).text);
      if (summary.length > 0) {
        return summary;
      }
    }
  }
  return undefined;
}

function emitToolCallStartSafely(
  onToolCallStart: (toolName: string) => void,
  toolName: string,
): void {
  try {
    onToolCallStart(toolName);
  } catch {
    // Never allow observability observers to break tool execution.
  }
}

function emitToolCallSafely(
  onToolCall: (event: ToolCallEvent) => void,
  event: ToolCallEvent,
): void {
  try {
    onToolCall(event);
  } catch {
    // Never allow observability observers to break tool execution.
  }
}

export function createServer(options: CreateServerOptions = {}): McpServer {
  const config = options.config ?? loadConfig();
  const client = options.client ?? new DeepSeekClient(config);

  const server = new McpServer(
    {
      name: SERVER_NAME,
      version: SERVER_VERSION,
    },
    options.skills ? { extensions: [options.skills] } : undefined,
  );

  const onToolCallStart = options.onToolCallStart;
  const onToolCall = options.onToolCall;
  const shouldWrapTools = onToolCallStart !== undefined || onToolCall !== undefined;
  const originalRegisterTool = server.registerTool.bind(server);
  const originalSetRequestHandler = server.server.setRequestHandler.bind(server.server);
  const registeredToolNames = new Set<string>();

  if (shouldWrapTools) {
    const wrappedRegisterTool = (name: string, toolConfig: unknown, cb: unknown): unknown => {
      registeredToolNames.add(name);
      return (originalRegisterTool as (...args: unknown[]) => unknown)(name, toolConfig, cb);
    };

    const wrappedSetRequestHandler = (schemaOrMethod: unknown, handler: unknown): unknown => {
      if (schemaOrMethod !== 'tools/call' || typeof handler !== 'function') {
        return (originalSetRequestHandler as (...args: unknown[]) => unknown)(
          schemaOrMethod,
          handler,
        );
      }

      const wrappedToolsCallHandler = async (request: unknown, ctx: unknown): Promise<unknown> => {
        const params =
          typeof request === 'object' && request !== null && 'params' in request
            ? (request as { params?: unknown }).params
            : undefined;
        const rawName =
          typeof params === 'object' && params !== null && 'name' in params
            ? (params as { name?: unknown }).name
            : undefined;
        if (typeof rawName !== 'string' || !registeredToolNames.has(rawName)) {
          return (handler as (req: unknown, context: unknown) => Promise<unknown>)(request, ctx);
        }

        const toolName = rawName;
        if (onToolCallStart) {
          emitToolCallStartSafely(onToolCallStart, toolName);
        }
        const startedAt = performance.now();
        let outcome: 'ok' | 'error' = 'ok';
        let errorMessage: string | undefined;
        try {
          const result = await (handler as (req: unknown, context: unknown) => Promise<unknown>)(
            request,
            ctx,
          );
          const isError =
            typeof result === 'object' &&
            result !== null &&
            (result as { isError?: unknown }).isError === true;
          if (isError) {
            outcome = 'error';
            errorMessage = extractToolErrorMessage(result);
          }
          return result;
        } catch (error) {
          outcome = 'error';
          const rawMessage = error instanceof Error ? error.message : String(error);
          errorMessage = truncateErrorSummary(rawMessage);
          throw error;
        } finally {
          if (onToolCall) {
            const durationMs = performance.now() - startedAt;
            emitToolCallSafely(onToolCall, {
              toolName,
              durationMs,
              outcome,
              ...(errorMessage !== undefined ? { errorMessage } : {}),
            });
          }
        }
      };

      return (originalSetRequestHandler as (...args: unknown[]) => unknown)(
        schemaOrMethod,
        wrappedToolsCallHandler,
      );
    };

    server.registerTool = wrappedRegisterTool as typeof server.registerTool;
    server.server.setRequestHandler = wrappedSetRequestHandler as typeof server.server.setRequestHandler;
  }

  const allowLocalFiles = options.allowLocalFiles ?? true;
  const allowRemoteFileUrls = options.allowRemoteFileUrls ?? true;
  const remoteFileFetcher = options.remoteFileFetcher;
  const maxBodyBytes = options.maxBodyBytes;
  const maxTtsBytes = options.maxTtsBytes;
  const artifactStore = options.artifactStore;
  const artifactOwnerKeyHash = options.artifactOwnerKeyHash;
  const artifactOwnerKeyHashes = options.artifactOwnerKeyHashes;
  const artifactBasePath = options.artifactBasePath;
  const artifactPublicBaseUrl = options.artifactPublicBaseUrl;
  const artifactRequiresAuthToken = options.artifactRequiresAuthToken;

  try {
    registerCreateChatCompletionTool(server, client);
    registerCreateResponseTool(server, client);
    registerCreateMessageTool(server, client);
    registerCreateCompletionTool(server, client);
    registerListModelsTool(server, client);
    registerGetBalanceTool(server, client);
    registerCreateFileTool(server, client, {
      allowLocalFiles,
      allowRemoteFileUrls,
      remoteFileFetcher,
      maxBodyBytes,
      artifactStore,
      artifactOwnerKeyHash,
      artifactOwnerKeyHashes,
      artifactBasePath,
    });
    registerListFilesTool(server, client);
    registerRetrieveFileTool(server, client);
    registerDeleteFileTool(server, client);
    registerSearchTool(server, client, {
      allowLocalFiles,
      maxBodyBytes,
      artifactStore,
      artifactOwnerKeyHash,
      artifactOwnerKeyHashes,
      artifactBasePath,
    });
    registerFetchTool(server, client);
    registerOcrTool(server, client, {
      allowLocalFiles,
      allowRemoteFileUrls,
      remoteFileFetcher,
      maxBodyBytes,
      artifactStore,
      artifactOwnerKeyHash,
      artifactOwnerKeyHashes,
      artifactBasePath,
    });
    registerTtsTool(server, client, {
      allowLocalFiles,
      maxTtsBytes,
      artifactStore,
      artifactOwnerKeyHash,
      artifactBasePath,
      artifactPublicBaseUrl,
      artifactRequiresAuthToken,
    });
    registerAsrTool(server, client, {
      allowLocalFiles,
      allowRemoteFileUrls,
      remoteFileFetcher,
      maxBodyBytes,
      artifactStore,
      artifactOwnerKeyHash,
      artifactOwnerKeyHashes,
      artifactBasePath,
    });
  } finally {
    if (shouldWrapTools) {
      server.registerTool = originalRegisterTool;
      server.server.setRequestHandler = originalSetRequestHandler;
    }
  }

  return server;
}
