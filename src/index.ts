#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-MITNC-1.1
// Rights-Reserved: TDM reserved under EU 2019/790 Art. 4(3), subject to LICENSE
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { loadConfig } from './config.js';
import { createServer } from './server.js';

function main(): void {
  const config = loadConfig();
  void serveStdio(() => createServer({ config }));
  console.error('deepseek-tools-mcp server running on stdio');
}

try {
  main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Failed to start deepseek-tools-mcp: ${message}`);
  process.exit(1);
}
