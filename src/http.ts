/**
 * Optional Streamable HTTP transport (MCP SDK 1.32.2 server transport) with
 * mandatory Bearer authentication for remote clients.
 *
 * stdio stays the default and the primary transport. HTTP is opt-in via
 * EMAIL_MCP_TRANSPORT=http and only ever exposed behind a static bearer
 * token from the environment: no OAuth, no TLS termination (put it behind a
 * reverse proxy). The token is never logged and never echoed in a response.
 *
 * Sessions: a stateful session exists only after a legacy `initialize` POST
 * (the SDK creates the session id there). Because a 2026-era client probes
 * `server/discover` and never sends `initialize`, every session-less POST
 * that is not an initialize is served by a fresh one-shot stateless
 * transport instead (the SDK forbids reusing one across requests).
 */

import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { ConfigError } from './config.js';
import type { EventsOptions } from './events.js';
import { combineSignals, MODERN_PROTOCOL_VERSION, ModernProtocolTransport } from './modern-protocol.js';
import { createServer, SERVER_NAME, SERVER_VERSION, type ServerMailService } from './server.js';

export type TransportMode = 'stdio' | 'http';

export const DEFAULT_HTTP_HOST = '127.0.0.1';
export const DEFAULT_HTTP_PATH = '/mcp';
export const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
/** Larger than an SMTP upload: attachments travel base64 (~4/3 of their size). */
export const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024;
/** Node clamps larger setTimeout delays to 1 ms, so reject them instead. */
const MAX_TIMER_MS = 2_147_483_647;
const HEALTH_PATH = '/healthz';

/** Transport selection from EMAIL_MCP_TRANSPORT (unset/empty => stdio). */
export function resolveTransportMode(env: NodeJS.ProcessEnv = process.env): TransportMode {
  const raw = env.EMAIL_MCP_TRANSPORT;
  if (raw === undefined || raw === '') return 'stdio';
  if (raw === 'stdio') return 'stdio';
  if (raw === 'http') return 'http';
  throw new ConfigError(
    `Invalid EMAIL_MCP_TRANSPORT value "${raw}": expected "stdio" (default) or "http".`,
  );
}

export interface HttpConfig {
  host: string;
  port: number;
  path: string;
  token: string;
  sessionIdleTimeoutMs: number;
  maxBodyBytes: number;
}

function parsePositiveInt(name: string, raw: string, max?: number): number {
  if (!/^\d+$/.test(raw)) {
    throw new ConfigError(`Invalid ${name}: expected a positive integer.`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0 || (max !== undefined && value > max)) {
    throw new ConfigError(
      `Invalid ${name}: expected a positive integer${max !== undefined ? ` up to ${max}` : ''}.`,
    );
  }
  return value;
}

/**
 * Reject tokens that could never match the presented `Bearer <token>` form
 * (whitespace/control characters). The value itself is never echoed.
 */
function assertUsableToken(token: string | undefined): asserts token is string {
  if (token === undefined || token.length === 0) {
    throw new ConfigError(
      'Missing environment variable EMAIL_MCP_HTTP_TOKEN for the HTTP transport. ' +
        'Inject the bearer token from your secret store; never put it in the config file.',
    );
  }
  if (/[\s\u0000-\u001f\u007f]/.test(token)) {
    throw new ConfigError(
      'Invalid EMAIL_MCP_HTTP_TOKEN: must not contain whitespace or control characters ' +
        '(the value is never echoed).',
    );
  }
}

/** HTTP settings from the process environment only (never from the config file). */
export function loadHttpConfig(env: NodeJS.ProcessEnv = process.env): HttpConfig {
  const host = env.EMAIL_MCP_HTTP_HOST ? env.EMAIL_MCP_HTTP_HOST : DEFAULT_HTTP_HOST;

  const rawPort = env.EMAIL_MCP_HTTP_PORT;
  if (rawPort === undefined || rawPort === '') {
    throw new ConfigError(
      'Missing environment variable EMAIL_MCP_HTTP_PORT for the HTTP transport (1-65535).',
    );
  }
  const port = parsePositiveInt('EMAIL_MCP_HTTP_PORT', rawPort, 65535);

  const path = env.EMAIL_MCP_HTTP_PATH ? env.EMAIL_MCP_HTTP_PATH : DEFAULT_HTTP_PATH;
  if (!path.startsWith('/')) {
    throw new ConfigError('Invalid EMAIL_MCP_HTTP_PATH: must start with "/".');
  }
  if (path.includes('?') || path.includes('#')) {
    throw new ConfigError('Invalid EMAIL_MCP_HTTP_PATH: must not contain a query or fragment.');
  }
  if (/[\s\u0000-\u001f\u007f]/.test(path)) {
    throw new ConfigError('Invalid EMAIL_MCP_HTTP_PATH: must not contain whitespace or control characters.');
  }
  if (path === HEALTH_PATH) {
    throw new ConfigError(`Invalid EMAIL_MCP_HTTP_PATH: ${HEALTH_PATH} is reserved for the health check.`);
  }

  const token = env.EMAIL_MCP_HTTP_TOKEN;
  assertUsableToken(token);

  const rawTimeout = env.EMAIL_MCP_HTTP_SESSION_TIMEOUT_MS;
  const sessionIdleTimeoutMs =
    rawTimeout === undefined || rawTimeout === ''
      ? DEFAULT_SESSION_IDLE_TIMEOUT_MS
      : parsePositiveInt('EMAIL_MCP_HTTP_SESSION_TIMEOUT_MS', rawTimeout, MAX_TIMER_MS);

  const rawMaxBody = env.EMAIL_MCP_HTTP_MAX_BODY_BYTES;
  const maxBodyBytes =
    rawMaxBody === undefined || rawMaxBody === ''
      ? DEFAULT_MAX_BODY_BYTES
      : parsePositiveInt('EMAIL_MCP_HTTP_MAX_BODY_BYTES', rawMaxBody);

  return { host, port, path, token, sessionIdleTimeoutMs, maxBodyBytes };
}

/**
 * Constant-time Bearer check. Both sides are hashed with SHA-256 first so
 * equality is compared over fixed-length digests (timingSafeEqual requires
 * equal lengths). Only the `Bearer <token>` scheme is accepted; a missing
 * header, another scheme or an empty token is rejected.
 */
export function tokenMatches(presented: string | undefined, expected: string): boolean {
  if (typeof presented !== 'string') return false;
  const match = /^Bearer[ \t]+(\S+)$/i.exec(presented.trim());
  if (!match) return false;
  const token = match[1];
  if (token.length === 0) return false;
  const presentedHash = createHash('sha256').update(token, 'utf8').digest();
  const expectedHash = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(presentedHash, expectedHash);
}

export interface HttpServerOptions {
  service: ServerMailService;
  token: string;
  host?: string;
  port?: number;
  path?: string;
  sessionIdleTimeoutMs?: number;
  events?: EventsOptions;
  debug?: boolean;
  maxBodyBytes?: number;
}

export interface HttpServerHandle {
  /** Client URL, e.g. http://127.0.0.1:1234/mcp (0.0.0.0 mapped to loopback, IPv6 bracketed). */
  url: string;
  port: number;
  sessionCount(): number;
  close(): Promise<void>;
}

interface Session {
  id?: string;
  server: McpServer;
  transport: StreamableHTTPServerTransport;
  controller: AbortController;
  inFlight: number;
  idleTimer?: NodeJS.Timeout;
  closing: boolean;
  cleanup?: Promise<void>;
}

function formatHost(host: string): string {
  if (host === '0.0.0.0') return '127.0.0.1';
  if (host.includes(':') && !host.startsWith('[')) return `[${host}]`;
  return host;
}

function sessionIdOf(req: IncomingMessage): string | undefined {
  const raw = req.headers['mcp-session-id'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function containsInitializeRequest(body: unknown): boolean {
  if (Array.isArray(body)) return body.some((message) => isInitializeRequest(message));
  return isInitializeRequest(body);
}

function firstLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return (message.split(/\r?\n/, 1)[0] ?? 'Unknown error').slice(0, 300);
}

export async function startHttpServer(options: HttpServerOptions): Promise<HttpServerHandle> {
  const host =
    options.host !== undefined && options.host.length > 0 ? options.host : DEFAULT_HTTP_HOST;
  const port = options.port ?? 0;
  const path = options.path ?? DEFAULT_HTTP_PATH;
  const token = options.token;
  assertUsableToken(token);
  if (
    options.sessionIdleTimeoutMs !== undefined &&
    (!Number.isSafeInteger(options.sessionIdleTimeoutMs) ||
      options.sessionIdleTimeoutMs <= 0 ||
      options.sessionIdleTimeoutMs > MAX_TIMER_MS)
  ) {
    throw new ConfigError(
      `Invalid sessionIdleTimeoutMs: expected a positive integer up to ${MAX_TIMER_MS}.`,
    );
  }
  const idleTimeoutMs = options.sessionIdleTimeoutMs ?? DEFAULT_SESSION_IDLE_TIMEOUT_MS;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const debug = options.debug === true;

  // Never let a token end up in a log line, even if an error message happened
  // to embed a header value.
  const redact = (text: string): string => text.split(token).join('[redacted]');
  const log = (message: string): void => {
    if (!debug) return;
    process.stderr.write(`${SERVER_NAME}: ${redact(message)}\n`);
  };

  const sessions = new Map<string, Session>();
  const ephemeral = new Set<() => void>();
  let closing = false;
  let closePromise: Promise<void> | undefined;

  const cleanupSession = (session: Session): Promise<void> => {
    if (session.cleanup) return session.cleanup;
    session.closing = true;
    if (session.idleTimer !== undefined) {
      clearTimeout(session.idleTimer);
      session.idleTimer = undefined;
    }
    if (session.id !== undefined && sessions.get(session.id) === session) {
      sessions.delete(session.id);
    }
    // Ends events/stream handlers, so events.ts releases its watcher refcounts.
    session.controller.abort();
    session.cleanup = (async () => {
      try {
        await session.server.close();
      } catch {
        // Shutdown must not fail on an already-broken session.
      }
      try {
        await session.transport.close();
      } catch {
        // Idempotent; the SDK transport may already be closed.
      }
    })();
    return session.cleanup;
  };

  const armIdleTimer = (session: Session): void => {
    if (session.closing || session.inFlight > 0) return;
    if (session.idleTimer !== undefined) clearTimeout(session.idleTimer);
    const timer = setTimeout(() => {
      session.idleTimer = undefined;
      if (!session.closing && session.inFlight === 0) {
        log('closing idle HTTP session');
        void cleanupSession(session);
      }
    }, idleTimeoutMs);
    timer.unref();
    session.idleTimer = timer;
  };

  const beginRequest = (session: Session): void => {
    session.inFlight++;
    if (session.idleTimer !== undefined) {
      clearTimeout(session.idleTimer);
      session.idleTimer = undefined;
    }
  };

  const endRequest = (session: Session): void => {
    session.inFlight = Math.max(0, session.inFlight - 1);
    if (session.inFlight === 0) armIdleTimer(session);
  };

  const newSessionParts = (controller: AbortController, transport: StreamableHTTPServerTransport) => {
    // A caller-provided events signal (shutdown) must not be discarded: it is
    // combined with this session's controller so either one ends the streams.
    // combineSignals instead of AbortSignal.any: the latter only exists since
    // Node 20.3 while package.json allows any Node >=20.
    const signal = options.events?.signal
      ? combineSignals(controller.signal, options.events.signal)
      : controller.signal;
    const { server } = createServer({
      service: options.service,
      signal,
      events: { ...options.events, signal },
    });
    const modern = new ModernProtocolTransport(transport, {
      name: SERVER_NAME,
      version: SERVER_VERSION,
    });
    return { server, modern };
  };

  const readJsonBody = (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<{ ok: true; body: unknown } | { ok: false }> => {
    const declared = req.headers['content-length'];
    if (declared !== undefined) {
      const length = Number(declared);
      if (Number.isFinite(length) && length > maxBodyBytes) {
        res.writeHead(413, { connection: 'close' });
        res.end();
        req.resume();
        return Promise.resolve({ ok: false });
      }
    }
    return new Promise((resolve) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let settled = false;
      const cleanup = (): void => {
        req.off('data', onData);
        req.off('end', onEnd);
        req.off('error', onError);
      };
      const finish = (result: { ok: true; body: unknown } | { ok: false }, status?: number): void => {
        if (settled) return;
        settled = true;
        cleanup();
        if (status !== undefined) {
          res.writeHead(status, status === 413 ? { connection: 'close' } : undefined);
          res.end();
          if (status === 413) {
            res.once('finish', () => req.destroy());
          }
        }
        resolve(result);
      };
      const onData = (chunk: Buffer): void => {
        size += chunk.length;
        if (size > maxBodyBytes) {
          req.pause();
          finish({ ok: false }, 413);
          return;
        }
        chunks.push(chunk);
      };
      const onEnd = (): void => {
        try {
          const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          finish({ ok: true, body: parsed });
        } catch {
          finish({ ok: false }, 400);
        }
      };
      const onError = (): void => finish({ ok: false }, 400);
      req.on('data', onData);
      req.on('end', onEnd);
      req.on('error', onError);
    });
  };

  const handleStatefulPost = async (
    req: IncomingMessage,
    res: ServerResponse,
    session: Session,
    parsedBody: unknown,
  ): Promise<void> => {
    beginRequest(session);
    res.once('close', () => endRequest(session));
    await session.transport.handleRequest(req, res, parsedBody);
  };

  const startStatefulSession = async (
    req: IncomingMessage,
    res: ServerResponse,
    parsedBody: unknown,
  ): Promise<void> => {
    const controller = new AbortController();
    let session: Session;
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sessionId) => {
        session.id = sessionId;
        sessions.set(sessionId, session);
        // close() may have started while this request was in flight: do not
        // leave a session mapped after the shutdown sweep already ran.
        if (closing) {
          void cleanupSession(session);
          return;
        }
        armIdleTimer(session);
      },
      onsessionclosed: (sessionId) => {
        const closed = sessions.get(sessionId);
        if (closed) void cleanupSession(closed);
      },
    });
    const { server, modern } = newSessionParts(controller, transport);
    session = {
      server,
      transport,
      controller,
      inFlight: 0,
      closing: false,
    };
    // Set before connect(): ModernProtocolTransport.start() chains this as
    // the inner transport's previous onclose, so the SDK's own close handler
    // keeps working.
    transport.onclose = () => {
      void cleanupSession(session);
    };
    try {
      await server.connect(modern);
    } catch (error) {
      await cleanupSession(session);
      throw error;
    }
    try {
      await handleStatefulPost(req, res, session, parsedBody);
    } finally {
      if (session.id === undefined) {
        await cleanupSession(session);
      }
    }
  };

  const handleStatelessPost = async (
    req: IncomingMessage,
    res: ServerResponse,
    parsedBody: unknown,
  ): Promise<void> => {
    const controller = new AbortController();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    const { server, modern } = newSessionParts(controller, transport);
    await server.connect(modern);

    let disposed = false;
    const dispose = (): void => {
      if (disposed) return;
      disposed = true;
      ephemeral.delete(dispose);
      // Ends an open events/stream handler so its watcher refcount drains.
      controller.abort();
      void server
        .close()
        .catch(() => undefined)
        .then(() => transport.close().catch(() => undefined));
    };
    ephemeral.add(dispose);
    res.once('close', dispose);
    try {
      await transport.handleRequest(req, res, parsedBody);
    } finally {
      if (res.writableEnded || res.destroyed) dispose();
    }
  };

  const handleMcpRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // The pinned SDK's HTTP transport rejects any mcp-protocol-version it does
    // not know with 400 before the message reaches the server. A 2026-07-28
    // peer sends that header derived from its _meta envelope; only the modern
    // shim understands the revision, so drop exactly that value and let the
    // transport fall back to its negotiated default. Legacy versions are
    // untouched. @hono/node-server builds the Web Request from rawHeaders, so
    // both views have to be adjusted.
    const protocolHeader = req.headers['mcp-protocol-version'];
    const protocolValue = Array.isArray(protocolHeader) ? protocolHeader[0] : protocolHeader;
    if (protocolValue === MODERN_PROTOCOL_VERSION) {
      delete req.headers['mcp-protocol-version'];
      for (let i = req.rawHeaders.length - 2; i >= 0; i -= 2) {
        if (
          req.rawHeaders[i].toLowerCase() === 'mcp-protocol-version' &&
          req.rawHeaders[i + 1] === MODERN_PROTOCOL_VERSION
        ) {
          req.rawHeaders.splice(i, 2);
        }
      }
    }
    const method = req.method ?? 'GET';
    if (method === 'POST') {
      const read = await readJsonBody(req, res);
      if (!read.ok) return;
      const sessionId = sessionIdOf(req);
      if (sessionId !== undefined) {
        const session = sessions.get(sessionId);
        if (!session) {
          res.writeHead(404);
          res.end();
          return;
        }
        await handleStatefulPost(req, res, session, read.body);
        return;
      }
      if (containsInitializeRequest(read.body)) {
        await startStatefulSession(req, res, read.body);
        return;
      }
      await handleStatelessPost(req, res, read.body);
      return;
    }
    if (method === 'GET' || method === 'DELETE') {
      const sessionId = sessionIdOf(req);
      if (sessionId === undefined) {
        res.writeHead(400);
        res.end();
        return;
      }
      const session = sessions.get(sessionId);
      if (!session) {
        res.writeHead(404);
        res.end();
        return;
      }
      beginRequest(session);
      res.once('close', () => endRequest(session));
      await session.transport.handleRequest(req, res);
      return;
    }
    res.writeHead(405, { allow: 'POST, GET, DELETE' });
    res.end();
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (closing) {
      res.writeHead(503, { connection: 'close' });
      res.end();
      return;
    }
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname;
    if (pathname === HEALTH_PATH) {
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"status":"ok"}');
      } else {
        res.writeHead(405, { allow: 'GET' });
        res.end();
      }
      return;
    }
    if (pathname !== path) {
      res.writeHead(404);
      res.end();
      return;
    }
    // Authentication comes before any body read or session creation.
    if (!tokenMatches(req.headers.authorization, token)) {
      res.writeHead(401);
      res.end();
      return;
    }
    await handleMcpRequest(req, res);
  };

  const httpServer = createHttpServer((req, res) => {
    handleRequest(req, res).catch((error: unknown) => {
      log(`HTTP request failed: ${firstLine(error)}`);
      if (!res.headersSent) {
        res.writeHead(500);
        res.end();
      } else {
        res.destroy();
      }
    });
  });
  httpServer.on('clientError', (_error, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    else socket.destroy();
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      httpServer.off('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
      httpServer.off('error', onError);
      resolve();
    };
    httpServer.once('error', onError);
    httpServer.once('listening', onListening);
    httpServer.listen(port, host);
  });

  const address = httpServer.address() as AddressInfo | string | null;
  const actualPort = address !== null && typeof address === 'object' ? address.port : port;

  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closing = true;
    closePromise = (async () => {
      const serverClosed = new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
      });
      httpServer.closeIdleConnections?.();
      for (const dispose of [...ephemeral]) dispose();
      await Promise.allSettled([...sessions.values()].map((session) => cleanupSession(session)));
      // Open SSE responses would otherwise keep the server from closing.
      httpServer.closeAllConnections?.();
      await serverClosed;
    })();
    return closePromise;
  };

  return {
    url: `http://${formatHost(host)}:${actualPort}${path}`,
    port: actualPort,
    sessionCount: () => sessions.size,
    close,
  };
}
