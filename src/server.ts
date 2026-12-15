/**
 * Server composition: McpServer + tools + the 2026-07-28/modern-protocol
 * shim (server/discover, modern initialize) + MCP Events push.
 *
 * createServer is the exact production registration wiring: index.ts
 * calls it with the real MailService, and tests call it with a fake cast
 * to the same structural type. The ModernProtocolTransport wrap is NOT
 * part of the factory — it lives in index.ts (and test harnesses replicate
 * that one line when they need transport-level stamping).
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerTools, type ToolMailService } from './tools.js';
import { registerModernProtocol } from './modern-protocol.js';
import { registerEvents, type EventMailSource, type EventsHandle, type EventsOptions } from './events.js';

export const SERVER_NAME = 'email-mcp';
export const SERVER_VERSION = '0.2.2';

/**
 * Structural service surface the factory needs (tools + events). The real
 * MailService satisfies this at the index.ts call site, so production
 * typing is checked structurally without forcing tests to fake all of
 * MailService's unrelated surface.
 */
export type ServerMailService = ToolMailService & EventMailSource;

export interface CreateServerOptions {
  service: ServerMailService;
  name?: string;
  version?: string;
  events?: EventsOptions;
  /** Aborted on server shutdown; ends open event/listen streams. */
  signal?: AbortSignal;
}

export interface CreatedServer {
  server: McpServer;
  events: EventsHandle;
}

export function createServer(options: CreateServerOptions): CreatedServer {
  const name = options.name ?? SERVER_NAME;
  const version = options.version ?? SERVER_VERSION;
  const server = new McpServer({ name, version });
  registerTools(server, options.service);
  registerModernProtocol(server, { serverInfo: { name, version }, signal: options.signal });
  const events = registerEvents(server, options.service, {
    ...options.events,
    signal: options.events?.signal ?? options.signal,
  });
  return { server, events };
}
