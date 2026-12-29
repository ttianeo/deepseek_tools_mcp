// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE

import { McpServer } from '@modelcontextprotocol/server';
import { DeepSeekClient } from './client.js';
import { loadConfig, type DeepSeekConfig } from './config.js';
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

export const SERVER_NAME = 'deepseek-tools-mcp';
export const SERVER_VERSION = '0.1.0';

export interface CreateServerOptions {
  config?: DeepSeekConfig;
  client?: DeepSeekClient;
}

export function createServer(options: CreateServerOptions = {}): McpServer {
  const config = options.config ?? loadConfig();
  const client = options.client ?? new DeepSeekClient(config);

  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  registerCreateChatCompletionTool(server, client);
  registerCreateResponseTool(server, client);
  registerCreateMessageTool(server, client);
  registerCreateCompletionTool(server, client);
  registerListModelsTool(server, client);
  registerGetBalanceTool(server, client);
  registerCreateFileTool(server, client);
  registerListFilesTool(server, client);
  registerRetrieveFileTool(server, client);
  registerDeleteFileTool(server, client);
  registerSearchTool(server, client);
  registerFetchTool(server, client);
  registerOcrTool(server, client);
  registerTtsTool(server, client);
  registerAsrTool(server, client);

  return server;
}
