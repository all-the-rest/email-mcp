/**
 * Compatibility shim for protocol revision 2026-07-28 on top of
 * @modelcontextprotocol/sdk 1.32.2 (latest: LATEST_PROTOCOL_VERSION
 * "2025-11-25", no Events schemas, no server/discover).
 *
 * Removal condition: remove this shim when @modelcontextprotocol/sdk
 * supports protocol 2026-07-28 / MCP Events natively.
 *
 * MCP Events is a Beta extension (io.modelcontextprotocol/events) defined
 * for 2026-07-28. OpenCode's client (@modelcontextprotocol/client 2.4.0,
 * patched in anomalyco/opencode) negotiates the modern era by probing
 * `server/discover` on a disposable stdio sibling process, then talking
 * tools/list, tools/call, events/list, events/stream directly WITHOUT a
 * legacy `initialize` handshake. Every modern result must carry
 * `resultType: "complete"` (the 2.4 codec rejects results without it) and
 * cacheable results such as tools/list must carry ttlMs/cacheScope.
 *
 * Strategy (least invasive that satisfies the 2.4 client):
 *  - Handler level, on the low-level Server behind McpServer: re-register
 *    `initialize` (2026-07-28 when requested, legacy behaviour otherwise,
 *    by delegating to the SDK's own _oninitialize so client
 *    capabilities/version are still stored exactly as before), and add
 *    `server/discover` + `subscriptions/listen` handlers.
 *  - Transport level: ModernProtocolTransport stamps the modern-only
 *    result fields onto responses of a connection that has shown modern
 *    evidence (server/discover, an initialize naming exactly 2026-07-28,
 *    or a per-request `_meta` envelope naming exactly 2026-07-28). A handler-level
 *    stamp for tools/call is not reachable without replacing McpServer's
 *    own handlers, and tools/list is owned by McpServer as well; the
 *    transport is the one place all outgoing results pass through.
 *    Legacy sessions (no modern evidence) are forwarded byte-identical.
 *
 * The Events extension capability is advertised ONLY in modern
 * discover/initialize results (see modernCapabilities). Legacy
 * initialize results keep the SDK's capabilities minus `extensions`, so
 * plain 2025-era clients see an unchanged shape.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Transport, TransportSendOptions } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  ErrorCode,
  InitializeRequestSchema,
  McpError,
  type Implementation,
  type JSONRPCMessage,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

export const MODERN_PROTOCOL_VERSION = '2026-07-28';
export const EVENTS_EXTENSION_ID = 'io.modelcontextprotocol/events';
export const SUBSCRIPTION_ID_META_KEY = 'io.modelcontextprotocol/subscriptionId';
export const SERVER_INFO_META_KEY = 'io.modelcontextprotocol/serverInfo';
export const PROTOCOL_VERSION_META_KEY = 'io.modelcontextprotocol/protocolVersion';

/** Cache hints the 2026-07-28 wire schemas require on cacheable results. */
export const MODERN_CACHE_TTL_MS = 0;
export const MODERN_CACHE_SCOPE = 'private';

/** Methods whose 2026 wire result schema requires ttlMs/cacheScope. */
const CACHEABLE_METHODS = new Set(['tools/list', 'prompts/list', 'resources/list', 'resources/templates/list', 'server/discover']);

/**
 * The one modern predicate used everywhere: a version is modern iff it is
 * exactly MODERN_PROTOCOL_VERSION ("2026-07-28"). A merely 2026-* version
 * (e.g. 2026-08-01) is NOT modern — it negotiates as legacy and must not
 * produce a hybrid stamped-legacy result.
 */
export function isModernProtocolVersion(version: unknown): boolean {
  return version === MODERN_PROTOCOL_VERSION;
}

/** Hard cap on concurrent subscriptions/listen streams per server process. */
export const MAX_LISTEN_STREAMS = 16;

/** Named startup failure when the pinned SDK's runtime-private surface has drifted. */
export class ModernProtocolShimError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModernProtocolShimError';
  }
}

/**
 * Capabilities for a modern (2026-07-28) session, derived from the
 * capabilities the underlying SDK server already holds.
 *
 * - `extensions[io.modelcontextprotocol/events]` is `{}`: the extension is
 *   offered with no settings member, i.e. `listChanged` defaults to false.
 *   This server never changes its event types at runtime, so it must NOT
 *   advertise listChanged:true for events (OpenCode would open a
 *   subscriptions/listen stream for events/list_changed).
 * - `tools.listChanged` is forced to false for the same reason: the tool
 *   list is static. Advertising true (the McpServer legacy default) would
 *   make a modern client open `subscriptions/listen` during connect and
 *   wait for an acknowledgement. The legacy capability is untouched.
 */
export function modernCapabilities(base: Record<string, unknown>): Record<string, unknown> {
  const { extensions: _ignored, tools: _ignoredTools, ...rest } = base;
  return {
    ...rest,
    tools: { listChanged: false },
    extensions: { [EVENTS_EXTENSION_ID]: {} },
  };
}

/** Legacy capabilities: the SDK's own, minus the (modern-only) extensions member. */
export function legacyCapabilities(base: Record<string, unknown>): Record<string, unknown> {
  const { extensions: _ignored, ...rest } = base;
  return rest;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Stamp the fields a 2026-07-28 client requires onto one result object.
 * Returns a shallow copy when anything was added, the input otherwise.
 * Pure and exported for tests.
 */
export function stampModernResult(
  method: string | undefined,
  result: Record<string, unknown>,
  serverInfo?: Implementation,
): Record<string, unknown> {
  let out = result;
  const ensure = (patch: Record<string, unknown>): void => {
    if (out === result) out = { ...result };
    Object.assign(out, patch);
  };
  if (result.resultType === undefined) {
    ensure({ resultType: 'complete' });
  }
  if (method !== undefined && CACHEABLE_METHODS.has(method)) {
    if (typeof result.ttlMs !== 'number') ensure({ ttlMs: MODERN_CACHE_TTL_MS });
    if (result.cacheScope !== 'public' && result.cacheScope !== 'private') ensure({ cacheScope: MODERN_CACHE_SCOPE });
  }
  if (serverInfo !== undefined) {
    const meta = isRecord(result._meta) ? result._meta : undefined;
    if (meta?.[SERVER_INFO_META_KEY] === undefined) {
      ensure({ _meta: { ...(meta ?? {}), [SERVER_INFO_META_KEY]: serverInfo } });
    }
  }
  return out;
}

/**
 * Transport wrapper that forwards everything to an inner transport and,
 * once the peer has shown modern evidence, stamps outgoing JSON-RPC
 * results with the 2026-07-28 fields (see file header). Incoming requests
 * are observed (method + id) so responses can be stamped by method;
 * notifications are never modified.
 */
export class ModernProtocolTransport implements Transport {
  onclose?: (() => void) | undefined;
  onerror?: ((error: Error) => void) | undefined;
  onmessage?: Transport['onmessage'];

  private readonly methodById = new Map<string | number, string>();
  private modern = false;

  constructor(
    private readonly inner: Transport,
    private readonly serverInfo?: Implementation,
  ) {}

  get sessionId(): string | undefined {
    return this.inner.sessionId;
  }

  set sessionId(value: string | undefined) {
    this.inner.sessionId = value;
  }

  setProtocolVersion(version: string): void {
    this.inner.setProtocolVersion?.(version);
    if (isModernProtocolVersion(version)) this.modern = true;
  }

  /** Whether this connection has shown 2026-07-28 evidence. Exported for tests/diagnostics. */
  isModern(): boolean {
    return this.modern;
  }

  private observe(message: JSONRPCMessage): void {
    if (!isRecord(message)) return;
    const record = message as Record<string, unknown>;
    const method = typeof record.method === 'string' ? record.method : undefined;
    const params = isRecord(record.params) ? record.params : undefined;
    const meta = params && isRecord(params._meta) ? params._meta : undefined;
    if (method === 'server/discover') {
      this.modern = true;
    }
    if (meta && isModernProtocolVersion(meta[PROTOCOL_VERSION_META_KEY])) {
      this.modern = true;
    }
    if (method === 'initialize' && params && isModernProtocolVersion(params.protocolVersion)) {
      this.modern = true;
    }
    if (method !== undefined && (typeof record.id === 'string' || typeof record.id === 'number')) {
      this.methodById.set(record.id, method);
    }
    if (method === 'notifications/cancelled' && params) {
      const requestId = params.requestId;
      if (typeof requestId === 'string' || typeof requestId === 'number') {
        this.methodById.delete(requestId);
      }
    }
  }

  async start(): Promise<void> {
    const previousOnmessage = this.inner.onmessage;
    const previousOnclose = this.inner.onclose;
    const previousOnerror = this.inner.onerror;
    this.inner.onmessage = (message, extra) => {
      this.observe(message);
      previousOnmessage?.(message, extra);
      this.onmessage?.(message, extra);
    };
    this.inner.onclose = () => {
      previousOnclose?.();
      this.onclose?.();
    };
    this.inner.onerror = (error) => {
      previousOnerror?.(error);
      this.onerror?.(error);
    };
    await this.inner.start();
  }

  async send(message: JSONRPCMessage, options?: TransportSendOptions): Promise<void> {
    let outgoing: JSONRPCMessage = message;
    if (this.modern && isRecord(message) && 'result' in message && 'id' in message && !('method' in message)) {
      const id = message.id;
      const method = typeof id === 'string' || typeof id === 'number' ? this.methodById.get(id) : undefined;
      if (typeof id === 'string' || typeof id === 'number') this.methodById.delete(id);
      if (isRecord(message.result)) {
        const stamped = stampModernResult(method, message.result, this.serverInfo);
        if (stamped !== message.result) {
          outgoing = { ...message, result: stamped };
        }
      }
    } else if (isRecord(message) && 'id' in message && 'error' in message) {
      const id = message.id;
      if (typeof id === 'string' || typeof id === 'number') this.methodById.delete(id);
    }
    await this.inner.send(outgoing, options);
  }

  async close(): Promise<void> {
    this.methodById.clear();
    await this.inner.close();
  }
}

// --- Handler-level shim -------------------------------------------------

const metaSchema = z.record(z.string(), z.unknown()).optional();

const discoverRequestSchema = z.object({
  method: z.literal('server/discover'),
  params: z.looseObject({ _meta: metaSchema }).optional(),
});

const subscriptionsListenRequestSchema = z.object({
  method: z.literal('subscriptions/listen'),
  params: z
    .looseObject({
      notifications: z.unknown().optional(),
      _meta: metaSchema,
    })
    .optional(),
});

export interface ModernProtocolOptions {
  serverInfo: Implementation;
  /** Aborted on server shutdown; ends any open subscriptions/listen stream. */
  signal?: AbortSignal;
  /** Cap on concurrent subscriptions/listen streams (default MAX_LISTEN_STREAMS). */
  maxListenStreams?: number;
}

/** Combine the request signal with an optional shutdown signal into one. */
export function combineSignals(requestSignal: AbortSignal, extra?: AbortSignal): AbortSignal {
  if (!extra) return requestSignal;
  if (extra.aborted) {
    const controller = new AbortController();
    controller.abort();
    return controller.signal;
  }
  if (requestSignal.aborted) return requestSignal;
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  requestSignal.addEventListener('abort', abort, { once: true });
  extra.addEventListener('abort', abort, { once: true });
  // Listeners are released when the combined signal fires or the request
  // ends; a leaked pair of listeners on a long-lived stream is bounded by
  // the stream lifetime, and both source signals are short-lived objects.
  requestSignal.addEventListener(
    'abort',
    () => {
      extra.removeEventListener('abort', abort);
    },
    { once: true },
  );
  return controller.signal;
}

/**
 * Install server/discover, a modern-aware initialize, and
 * subscriptions/listen on the low-level Server behind an McpServer.
 * Must be called before connect(). Tools registration is untouched.
 */
export function registerModernProtocol(server: McpServer, options: ModernProtocolOptions): void {
  const low = server.server;
  const serverInfo = options.serverInfo;
  // Startup guard: this shim depends on two runtime-private SDK members
  // (_oninitialize, getCapabilities). The SDK is pinned exactly (1.32.2);
  // if a drifted install lacks either member, fail at registration with a
  // named error instead of breaking on the first modern request.
  const lowInternals = low as unknown as {
    _oninitialize?: unknown;
    getCapabilities?: unknown;
  };
  if (typeof lowInternals._oninitialize !== 'function' || typeof lowInternals.getCapabilities !== 'function') {
    throw new ModernProtocolShimError(
      'Modern-protocol shim cannot start: @modelcontextprotocol/sdk runtime internals ' +
        '(_oninitialize/getCapabilities) are missing — incompatible SDK version (expected the pinned 1.32.2).',
    );
  }
  const sdkOninitialize = lowInternals._oninitialize as (req: unknown) => Promise<Record<string, unknown>>;
  // getCapabilities() is runtime-public but declared private in the SDK
  // types; read the merged capabilities through a structural cast.
  const currentCapabilities = (): Record<string, unknown> =>
    (lowInternals.getCapabilities as () => Record<string, unknown>).call(low);

  // server/discover — the shape validated by @modelcontextprotocol/client
  // 2.4's codec for "server/discover" (DiscoverResultSchema): resultType,
  // ttlMs/cacheScope (with .catch defaults, sent explicitly here),
  // supportedVersions, capabilities (ServerCapabilities2026), and the
  // server identity in _meta["io.modelcontextprotocol/serverInfo"].
  low.setRequestHandler(discoverRequestSchema, async () => {
    return {
      resultType: 'complete',
      ttlMs: MODERN_CACHE_TTL_MS,
      cacheScope: MODERN_CACHE_SCOPE,
      supportedVersions: [MODERN_PROTOCOL_VERSION],
      capabilities: modernCapabilities(currentCapabilities()),
      _meta: { [SERVER_INFO_META_KEY]: serverInfo },
    } as never;
  });

  // initialize — delegate to the SDK's own handler so _clientCapabilities /
  // _clientVersion are stored exactly as a plain McpServer would, then
  // adjust the result: echo 2026-07-28 when requested (the SDK 1.32
  // fallback would otherwise answer 2025-11-25), advertise modern
  // capabilities only in the modern era, and strip `extensions` from
  // legacy results so legacy clients see the pre-shim shape.
  low.setRequestHandler(InitializeRequestSchema, async (request) => {
    // Runtime-private SDK method (server/index.js `_oninitialize`), verified
    // present by the startup guard above.
    const base = await sdkOninitialize.call(low, request);
    const requested = request.params.protocolVersion;
    const baseCaps = currentCapabilities();
    if (requested === MODERN_PROTOCOL_VERSION) {
      return {
        ...base,
        protocolVersion: MODERN_PROTOCOL_VERSION,
        capabilities: modernCapabilities(baseCaps),
        resultType: 'complete',
        _meta: { [SERVER_INFO_META_KEY]: serverInfo },
      } as never;
    }
    return {
      ...base,
      capabilities: legacyCapabilities(baseCaps),
    } as never;
  });

  // subscriptions/listen (2026 core) — a modern client only opens this
  // when a capability it intersects advertises listChanged. We advertise
  // listChanged:false everywhere in the modern era, so well-behaved
  // clients never call it; answering with an acknowledgement and an empty
  // honored filter keeps any client that does ask from hanging on a
  // MethodNotFound/timeout during connect. No change notifications are
  // ever sent on this stream because nothing changes at runtime.
  const maxListenStreams = options.maxListenStreams ?? MAX_LISTEN_STREAMS;
  const openListenStreams = new Set<object>();
  low.setRequestHandler(subscriptionsListenRequestSchema, async (_request, extra) => {
    // Hard cap, checked before any acknowledgement is sent: beyond the cap
    // the request fails with InvalidParams and no stream is opened.
    if (openListenStreams.size >= maxListenStreams) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `Too many concurrent subscriptions/listen streams (max ${maxListenStreams})`,
      );
    }
    const listenToken = {};
    openListenStreams.add(listenToken);
    try {
      const subscriptionId = extra.requestId;
      await sendNotification(extra, {
        method: 'notifications/subscriptions/acknowledged',
        params: {
          notifications: {},
          _meta: { [SUBSCRIPTION_ID_META_KEY]: subscriptionId },
        },
      });
      const signal = combineSignals(extra.signal, options.signal);
      await waitForAbort(signal);
      return {
        resultType: 'complete',
        _meta: { [SUBSCRIPTION_ID_META_KEY]: subscriptionId },
      } as never;
    } finally {
      openListenStreams.delete(listenToken);
    }
  });
}

export async function sendNotification(
  extra: { sendNotification: (notification: never) => Promise<void> },
  notification: { method: string; params: Record<string, unknown> },
): Promise<void> {
  await extra.sendNotification(notification as never);
}

export function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
}
