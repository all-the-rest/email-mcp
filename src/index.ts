#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ConfigError, loadConfig } from './config.js';
import { MailService } from './mail.js';
import { registerTools } from './tools.js';

const SERVER_NAME = 'email-mcp';
const SERVER_VERSION = '0.1.0';

function toStderr(error: unknown): string {
  if (error instanceof ConfigError || error instanceof Error) {
    return error.message;
  }
  return String(error);
}

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    process.stderr.write(`${SERVER_NAME}: ${toStderr(error)}\n`);
    process.exitCode = 1;
    return;
  }

  const service = new MailService({ config });
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  registerTools(server, service);

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    process.stderr.write(`${SERVER_NAME}: received ${signal}, shutting down\n`);
    try {
      await service.close();
      await server.close();
    } catch (error) {
      process.stderr.write(`${SERVER_NAME}: shutdown error: ${service.sanitize(error)}\n`);
    }
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  if (config.debug) {
    process.stderr.write(`${SERVER_NAME}: started with ${config.accounts && Object.keys(config.accounts).length} account(s)\n`);
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${SERVER_NAME}: startup failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
