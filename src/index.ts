#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ConfigError, loadConfig, type Config } from './config.js';
import {
  loadHttpConfig,
  resolveTransportMode,
  startHttpServer,
  type HttpServerHandle,
  type TransportMode,
} from './http.js';
import { MailService } from './mail.js';
import { ModernProtocolTransport } from './modern-protocol.js';
import { createServer, SERVER_NAME, SERVER_VERSION } from './server.js';

function toStderr(error: unknown): string {
  if (error instanceof ConfigError || error instanceof Error) {
    return error.message;
  }
  return String(error);
}

async function main(): Promise<void> {
  let config: Config;
  let mode: TransportMode;
  try {
    config = loadConfig();
    mode = resolveTransportMode();
  } catch (error) {
    process.stderr.write(`${SERVER_NAME}: ${toStderr(error)}\n`);
    process.exitCode = 1;
    return;
  }

  if (mode === 'http') {
    let httpConfig;
    try {
      httpConfig = loadHttpConfig();
    } catch (error) {
      process.stderr.write(`${SERVER_NAME}: ${toStderr(error)}\n`);
      process.exitCode = 1;
      return;
    }

    const service = new MailService({ config });
    let handle: HttpServerHandle;
    try {
      handle = await startHttpServer({
        service,
        token: httpConfig.token,
        host: httpConfig.host,
        port: httpConfig.port,
        path: httpConfig.path,
        sessionIdleTimeoutMs: httpConfig.sessionIdleTimeoutMs,
        maxBodyBytes: httpConfig.maxBodyBytes,
        debug: config.debug,
      });
    } catch (error) {
      await service.close().catch(() => undefined);
      throw error;
    }

    process.stderr.write(`${SERVER_NAME}: HTTP transport listening on ${handle.url}\n`);

    let shuttingDown = false;
    const shutdown = async (signal: string): Promise<void> => {
      if (shuttingDown) {
        return;
      }
      shuttingDown = true;
      process.stderr.write(`${SERVER_NAME}: received ${signal}, shutting down\n`);
      try {
        await handle.close();
        await service.close();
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
    return;
  }

  const service = new MailService({ config });
  // Aborted on shutdown to signal open MCP Events/listen streams to end.
  // The handlers are NOT awaited here: closing the IMAP connections and
  // the process.exit(0) in shutdown() bound the wait, so a stream may be
  // cut off mid-notification during exit.
  const shutdownController = new AbortController();
  const { server } = createServer({ service, signal: shutdownController.signal });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    process.stderr.write(`${SERVER_NAME}: received ${signal}, shutting down\n`);
    try {
      shutdownController.abort();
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

  const transport = new ModernProtocolTransport(new StdioServerTransport(), {
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });
  await server.connect(transport);
  if (config.debug) {
    process.stderr.write(`${SERVER_NAME}: started with ${config.accounts && Object.keys(config.accounts).length} account(s)\n`);
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${SERVER_NAME}: startup failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
