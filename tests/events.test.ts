import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config';
import {
  clampHeartbeat,
  decodeCursor,
  encodeCursor,
  jitteredBackoff,
  matchesFilter,
  MAX_EVENT_STREAMS,
  registerEvents,
  EMAIL_RECEIVED_DESCRIPTOR,
  type EventMailSource,
} from '../src/events';
import { MailService, WATCHER_SOCKET_TIMEOUT_MS, type ImapClient, type WatchedMessageMeta } from '../src/mail';
import { ModernProtocolTransport } from '../src/modern-protocol';
import { createServer, SERVER_NAME, SERVER_VERSION, type ServerMailService } from '../src/server';

type JsonRpc = Record<string, unknown>;

function makeMeta(uid: number, overrides: Partial<WatchedMessageMeta> = {}): WatchedMessageMeta {
  return {
    uid,
    subject: `Hello ${uid}`,
    from: ['alice@example.com'],
    date: '2026-02-19T15:30:00.000Z',
    flags: [],
    messageId: `<m${uid}@example.com>`,
    ...overrides,
  };
}

class FakeMail implements EventMailSource {
  uidValidity = 4242;
  uidNext = 1;
  messages: WatchedMessageMeta[] = [];
  failNextList = false;
  /** Next listMailSince call throws this once (instead of failNextList). */
  nextListError: unknown = null;
  /** Number of upcoming watchSnapshot calls that fail transiently. */
  failSnapshots = 0;
  /** watchSnapshot/listMailSince fail permanently as mailbox-not-found. */
  missingMailbox = false;
  /** Total listMailSince calls (polls) so far, for wake/no-spin assertions. */
  pollCount = 0;
  /** Every watchMailbox subscription call, in order. */
  watchCalls: Array<{ account: string; mailbox: string }> = [];
  /** Every watcher unsubscribe invocation, in order. */
  unwatchCalls: Array<{ account: string; mailbox: string }> = [];
  private readonly watchers = new Map<string, Set<() => void>>();

  watchMailbox(account: string, mailbox: string, onWake: () => void): () => void {
    this.watchCalls.push({ account, mailbox });
    const key = JSON.stringify([account, mailbox]);
    const registered = this.watchers.get(key) ?? new Set<() => void>();
    registered.add(onWake);
    this.watchers.set(key, registered);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.unwatchCalls.push({ account, mailbox });
      registered.delete(onWake);
    };
  }

  /** Fire every wake callback registered for (account, mailbox), like an IDLE EXISTS would. */
  wake(account = 'work', mailbox = 'INBOX'): void {
    const registered = this.watchers.get(JSON.stringify([account, mailbox]));
    for (const onWake of [...(registered ?? [])]) onWake();
  }

  accounts(): string[] {
    return ['work'];
  }

  sanitize(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  async watchSnapshot(): Promise<{ uidValidity: number; uidNext: number }> {
    if (this.missingMailbox) {
      throw Object.assign(new Error("Mailbox doesn't exist: INBOX"), { code: 'NotFound' });
    }
    if (this.failSnapshots > 0) {
      this.failSnapshots--;
      throw new Error('imap temporarily down at open');
    }
    return { uidValidity: this.uidValidity, uidNext: this.uidNext };
  }

  async listMailSince(
    _account: string,
    _mailbox: string,
    afterUid: number,
    limit = 50,
  ): Promise<{ uidValidity: number; uidNext: number; messages: WatchedMessageMeta[]; hasMore: boolean; scannedThrough: number | null }> {
    this.pollCount++;
    if (this.nextListError !== null) {
      const error = this.nextListError;
      this.nextListError = null;
      throw error;
    }
    if (this.failNextList) {
      this.failNextList = false;
      throw new Error('imap temporarily down');
    }
    // Deliberately window-shaped producer: batches span a UID-space window
    // (afterUid, afterUid+limit], so a vanished UID inside the window makes
    // a short batch even though more messages exist beyond it. hasMore is
    // always truthful — the consumer must rely on it, never on batch length.
    // (The real MailService producer fills the cap with existing messages;
    // this fake is the tougher contract the consumer must survive.)
    // scannedThrough: the window fetch always exhausts (every existing
    // message in the window is returned), so it reports the window end —
    // capped at the current head, exactly like the real span producer.
    const sorted = [...this.messages].sort((a, b) => a.uid - b.uid);
    const inWindow = sorted.filter((meta) => meta.uid > afterUid && meta.uid <= afterUid + limit);
    const head = Math.max(0, this.uidNext - 1);
    return {
      uidValidity: this.uidValidity,
      uidNext: this.uidNext,
      messages: inWindow,
      hasMore: sorted.some((meta) => meta.uid > afterUid + limit),
      scannedThrough: Math.min(afterUid + limit, head),
    };
  }

  add(meta: WatchedMessageMeta): void {
    this.messages.push(meta);
    this.uidNext = Math.max(this.uidNext, meta.uid + 1);
  }
}

const sleepMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

class RawPeer {
  readonly messages: JsonRpc[] = [];
  private scanIndex = 0;

  constructor(transport: InMemoryTransport) {
    this.transport = transport;
    transport.onmessage = (message) => {
      this.messages.push(message as JsonRpc);
    };
  }

  private readonly transport: InMemoryTransport;

  async send(message: JsonRpc): Promise<void> {
    await this.transport.send(message as never);
  }

  async request(id: number, method: string, params?: JsonRpc): Promise<JsonRpc> {
    const response = this.waitFor((msg) => msg.id === id, `response to ${method} (#${id})`);
    await this.send({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) });
    return response;
  }

  async waitFor(predicate: (msg: JsonRpc) => boolean, label: string, timeoutMs = 4000): Promise<JsonRpc> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      for (let i = this.scanIndex; i < this.messages.length; i++) {
        if (predicate(this.messages[i] as JsonRpc)) {
          this.scanIndex = i + 1;
          return this.messages[i] as JsonRpc;
        }
      }
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for ${label}. Messages so far: ${JSON.stringify(this.messages).slice(0, 3000)}`);
      }
      await sleepMs(2);
    }
  }

  countWhere(predicate: (msg: JsonRpc) => boolean): number {
    return this.messages.filter(predicate).length;
  }
}

const ENVELOPE = {
  _meta: {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientInfo': { name: 'raw-probe', version: '1.0.0' },
    'io.modelcontextprotocol/clientCapabilities': {
      extensions: { 'io.modelcontextprotocol/events': {} },
    },
  },
};

interface Harness {
  peer: RawPeer;
  clientTransport: InMemoryTransport;
  server: McpServer;
  events: ReturnType<typeof registerEvents>;
  fake: FakeMail;
  close(): Promise<void>;
}

const harnesses: Harness[] = [];

async function makeHarness(
  fake: FakeMail,
  extraEventsOptions: Record<string, unknown> = {},
  createOptions: { signal?: AbortSignal } = {},
): Promise<Harness> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const peer = new RawPeer(clientTransport);
  // Route through the production factory (createServer) instead of hand-
  // duplicating its registration wiring; the ModernProtocolTransport wrap
  // is transport-level (index.ts) and replicated here as in production.
  const { server, events } = createServer({
    service: fake as unknown as ServerMailService,
    signal: createOptions.signal,
    events: {
      pollIntervalMs: 10,
      heartbeatMs: 40,
      minHeartbeatMs: 10,
      maxHeartbeatMs: 60_000,
      maxBackoffMs: 100,
      ...extraEventsOptions,
    },
  });
  const transport = new ModernProtocolTransport(serverTransport, { name: 'email-mcp', version: '0.1.0' });
  await server.connect(transport);
  await clientTransport.start();
  const harness: Harness = {
    peer,
    clientTransport,
    server,
    events,
    fake,
    async close() {
      await server.close().catch(() => undefined);
      await clientTransport.close().catch(() => undefined);
    },
  };
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  while (harnesses.length > 0) {
    await harnesses.pop()?.close();
  }
});

function notifications(peer: RawPeer, method: string, subscriptionId?: number): JsonRpc[] {
  return peer.messages.filter((msg) => {
    if (msg.method !== method) return false;
    if (subscriptionId === undefined) return true;
    const params = msg.params as JsonRpc | undefined;
    const meta = params?._meta as JsonRpc | undefined;
    return meta?.['io.modelcontextprotocol/subscriptionId'] === subscriptionId;
  });
}

async function waitForStreamCount(harness: Harness, expected: number): Promise<void> {
  const deadline = Date.now() + 3000;
  while (harness.events.activeStreamCount() !== expected) {
    if (Date.now() > deadline) {
      throw new Error(`activeStreamCount stuck at ${harness.events.activeStreamCount()}, expected ${expected}`);
    }
    await sleepMs(2);
  }
}

describe('cursor / filter helpers', () => {
  it('round-trips a cursor and rejects malformed values', () => {
    const cursor = encodeCursor({ account: 'work', mailbox: 'INBOX', uidValidity: 4242, uid: 17 });
    expect(decodeCursor(cursor)).toEqual({ account: 'work', mailbox: 'INBOX', uidValidity: 4242, uid: 17 });
    expect(decodeCursor('!!!not-a-cursor!!!')).toBeNull();
    expect(decodeCursor('')).toBeNull();
    expect(decodeCursor(42)).toBeNull();
    expect(decodeCursor(null)).toBeNull();
  });

  it('clamps heartbeat grants to the configured bounds', () => {
    const opts = { heartbeatMs: 15000, minHeartbeatMs: 1000, maxHeartbeatMs: 60000 };
    expect(clampHeartbeat(undefined, opts)).toBe(15000);
    expect(clampHeartbeat(5, opts)).toBe(1000);
    expect(clampHeartbeat(999_999, opts)).toBe(60000);
    expect(clampHeartbeat(50, { heartbeatMs: 40, minHeartbeatMs: 10, maxHeartbeatMs: 60000 })).toBe(50);
  });

  it('jitteredBackoff adds 0..50% on top of the (already capped) base backoff', () => {
    expect(jitteredBackoff(100, () => 0)).toBe(100);
    expect(jitteredBackoff(100, () => 0.5)).toBe(125);
    expect(jitteredBackoff(100, () => 1)).toBe(150);
    expect(jitteredBackoff(0, () => 1)).toBe(0);
    // Shared implementation guard: a NaN roll maps to 0, never to a NaN delay.
    expect(jitteredBackoff(100, () => Number.NaN)).toBe(100);
  });

  it('documents the concurrent-stream cap constant', () => {
    expect(MAX_EVENT_STREAMS).toBe(16);
  });

  it('matches from exactly (case-insensitive), subjectContains literally, unseen by flag', () => {
    const meta = makeMeta(1, { from: ['Alice@Example.com'], subject: 'Your INVOICE a.c', flags: [] });
    expect(matchesFilter(meta, { account: 'work', mailbox: 'INBOX', from: 'alice@example.com' })).toBe(true);
    // Exact, not substring/glob:
    expect(matchesFilter(meta, { account: 'work', mailbox: 'INBOX', from: 'example.com' })).toBe(false);
    expect(matchesFilter(meta, { account: 'work', mailbox: 'INBOX', from: 'alice@' })).toBe(false);
    expect(matchesFilter(meta, { account: 'work', mailbox: 'INBOX', subjectContains: 'invoice' })).toBe(true);
    // Literal dot, not regex any-char:
    expect(matchesFilter(meta, { account: 'work', mailbox: 'INBOX', subjectContains: 'a.c' })).toBe(true);
    expect(matchesFilter(makeMeta(2, { subject: 'abc' }), { account: 'work', mailbox: 'INBOX', subjectContains: 'a.c' })).toBe(false);
    expect(matchesFilter(meta, { account: 'work', mailbox: 'INBOX', unseenOnly: true })).toBe(true);
    expect(
      matchesFilter(makeMeta(3, { flags: ['\\Seen'] }), { account: 'work', mailbox: 'INBOX', unseenOnly: true }),
    ).toBe(false);
  });
});

describe('modern protocol negotiation (raw JSON-RPC, SDK 2.4 client shapes)', () => {
  it('server/discover returns the 2026 DiscoverResult the 2.4 codec validates', async () => {
    const harness = await makeHarness(new FakeMail());
    const response = await harness.peer.request(1, 'server/discover', ENVELOPE);
    const result = response.result as JsonRpc;
    expect(result.resultType).toBe('complete');
    expect(result.supportedVersions).toEqual(['2026-07-28']);
    expect(result.ttlMs).toBe(0);
    expect(result.cacheScope).toBe('private');
    const capabilities = result.capabilities as JsonRpc;
    expect((capabilities.extensions as JsonRpc)['io.modelcontextprotocol/events']).toEqual({});
    expect(capabilities.tools).toEqual({ listChanged: false });
    const meta = result._meta as JsonRpc;
    expect(meta['io.modelcontextprotocol/serverInfo']).toEqual({ name: SERVER_NAME, version: SERVER_VERSION });
  });

  it('modern tools/list, tools/call and ping carry resultType (and cache hints on tools/list)', async () => {
    const harness = await makeHarness(new FakeMail());
    await harness.peer.request(1, 'server/discover', ENVELOPE);
    const list = await harness.peer.request(2, 'tools/list', ENVELOPE);
    const listResult = list.result as JsonRpc;
    expect(listResult.resultType).toBe('complete');
    expect(listResult.ttlMs).toBe(0);
    expect(listResult.cacheScope).toBe('private');
    const toolNames = (listResult.tools as JsonRpc[]).map((tool) => tool.name);
    expect(toolNames).toContain('list_accounts');
    expect(toolNames).toContain('search_messages');
    expect(toolNames).toContain('send_message');
    expect(toolNames).toContain('create_reply_draft');

    const call = await harness.peer.request(3, 'tools/call', {
      ...ENVELOPE,
      name: 'list_accounts',
      arguments: {},
    });
    const callResult = call.result as JsonRpc;
    expect(callResult.resultType).toBe('complete');
    expect((callResult.content as JsonRpc[])[0]).toMatchObject({ type: 'text' });

    const ping = await harness.peer.request(4, 'ping', ENVELOPE);
    expect((ping.result as JsonRpc).resultType).toBe('complete');
  });

  it('modern initialize echoes 2026-07-28 with the events extension', async () => {
    const harness = await makeHarness(new FakeMail());
    const response = await harness.peer.request(1, 'initialize', {
      protocolVersion: '2026-07-28',
      capabilities: { extensions: { 'io.modelcontextprotocol/events': {} } },
      clientInfo: { name: 'raw-probe', version: '1.0.0' },
    });
    const result = response.result as JsonRpc;
    expect(result.protocolVersion).toBe('2026-07-28');
    expect(result.resultType).toBe('complete');
    const capabilities = result.capabilities as JsonRpc;
    expect((capabilities.extensions as JsonRpc)['io.modelcontextprotocol/events']).toEqual({});
  });

  it('a non-exact 2026-* initialize (2026-08-01) negotiates legacy-unstamped, never a stamped hybrid', async () => {
    const harness = await makeHarness(new FakeMail());
    const response = await harness.peer.request(1, 'initialize', {
      protocolVersion: '2026-08-01',
      capabilities: { extensions: { 'io.modelcontextprotocol/events': {} } },
      clientInfo: { name: 'raw-probe', version: '1.0.0' },
    });
    const result = response.result as JsonRpc;
    // Exact-match semantics: 2026-08-01 is not modern, so the SDK's legacy
    // negotiation answers and no modern fields are stamped on.
    expect(result.protocolVersion).toBe('2025-11-25');
    expect(result).not.toHaveProperty('resultType');
    const capabilities = result.capabilities as JsonRpc;
    expect(capabilities).not.toHaveProperty('extensions');

    // A per-request _meta naming a non-exact 2026 version must not flip the
    // connection modern either.
    const list = await harness.peer.request(2, 'tools/list', {
      _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-08-01' },
    });
    const listResult = list.result as JsonRpc;
    expect(listResult).not.toHaveProperty('resultType');
    expect(listResult).not.toHaveProperty('ttlMs');
  });

  it('subscriptions/listen is acknowledged and ends on cancellation', async () => {
    const harness = await makeHarness(new FakeMail());
    await harness.peer.request(1, 'server/discover', ENVELOPE);
    const opening = harness.peer.waitFor(
      (msg) => msg.method === 'notifications/subscriptions/acknowledged',
      'subscriptions/listen ack',
    );
    await harness.peer.send({
      jsonrpc: '2.0',
      id: 'listen:0',
      method: 'subscriptions/listen',
      params: { ...ENVELOPE, notifications: { toolsListChanged: true } },
    });
    const ack = await opening;
    const ackParams = ack.params as JsonRpc;
    expect((ackParams._meta as JsonRpc)['io.modelcontextprotocol/subscriptionId']).toBe('listen:0');
    expect(ackParams.notifications).toEqual({});
    await harness.peer.send({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 'listen:0' },
    });
    await sleepMs(60);
    // Cancelled requests get no JSON-RPC response from this SDK.
    expect(harness.peer.countWhere((msg) => msg.id === 'listen:0' && 'result' in msg)).toBe(0);
  });
});

describe('legacy compatibility', () => {
  it('raw legacy initialize 2025-11-25 returns an unchanged-shape result and unstamped tools/list', async () => {
    const harness = await makeHarness(new FakeMail());
    const init = await harness.peer.request(1, 'initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'legacy-probe', version: '1.0.0' },
    });
    const result = init.result as JsonRpc;
    expect(result.protocolVersion).toBe('2025-11-25');
    expect(result).not.toHaveProperty('resultType');
    const capabilities = result.capabilities as JsonRpc;
    expect(capabilities).not.toHaveProperty('extensions');
    expect(capabilities.tools).toEqual({ listChanged: true });

    const list = await harness.peer.request(2, 'tools/list', {});
    const listResult = list.result as JsonRpc;
    expect(listResult).not.toHaveProperty('resultType');
    expect(listResult).not.toHaveProperty('ttlMs');
    expect((listResult.tools as JsonRpc[]).map((tool) => tool.name)).toContain('list_accounts');
  });

  it('the SDK 1.32 legacy Client negotiates, lists and calls tools unchanged', async () => {
    const fake = new FakeMail();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const { server } = createServer({
      service: fake as unknown as ServerMailService,
      events: { pollIntervalMs: 10 },
    });
    await server.connect(new ModernProtocolTransport(serverTransport, { name: 'email-mcp', version: '0.1.0' }));
    const client = new Client({ name: 'legacy-sdk-client', version: '1.0.0' });
    try {
      await client.connect(clientTransport);
      expect(client.getServerVersion()).toMatchObject({ name: SERVER_NAME, version: SERVER_VERSION });
      const capabilities = client.getServerCapabilities() as unknown as JsonRpc;
      expect(capabilities).not.toHaveProperty('extensions');
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toContain('search_messages');
      const call = await client.callTool({ name: 'list_accounts', arguments: {} });
      expect(call.isError).not.toBe(true);
    } finally {
      await client.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }
  });
});

describe('events/list', () => {
  it('advertises email.received with push-only delivery and matching schemas', async () => {
    const harness = await makeHarness(new FakeMail());
    await harness.peer.request(1, 'server/discover', ENVELOPE);
    const response = await harness.peer.request(2, 'events/list', ENVELOPE);
    const result = response.result as JsonRpc;
    expect(result.resultType).toBe('complete');
    const events = result.events as JsonRpc[];
    expect(events).toHaveLength(1);
    const descriptor = events[0] as JsonRpc;
    expect(descriptor.name).toBe('email.received');
    expect(descriptor.delivery).toEqual(['push']);
    const inputSchema = descriptor.inputSchema as JsonRpc;
    expect(inputSchema.type).toBe('object');
    expect(inputSchema.required).toEqual(['account']);
    expect(Object.keys(inputSchema.properties as JsonRpc)).toEqual(
      expect.arrayContaining(['account', 'mailbox', 'from', 'subjectContains', 'unseenOnly']),
    );
    const payloadSchema = descriptor.payloadSchema as JsonRpc;
    expect(payloadSchema.required).toEqual(
      expect.arrayContaining(['account', 'mailbox', 'uid', 'from', 'subject', 'receivedAt']),
    );
    expect(EMAIL_RECEIVED_DESCRIPTOR.delivery).toEqual(['push']);
  });
});

describe('events/stream lifecycle', () => {
  it('active -> event -> heartbeat -> cancel; start-from-now delivers nothing historical', async () => {
    const fake = new FakeMail();
    fake.add(makeMeta(1));
    fake.add(makeMeta(2));
    fake.add(makeMeta(3));
    const harness = await makeHarness(fake);
    const { peer } = harness;

    await peer.send({
      jsonrpc: '2.0',
      id: 10,
      method: 'events/stream',
      params: { ...ENVELOPE, name: 'email.received', arguments: { account: 'work' }, cursor: null, heartbeatMs: 50 },
    });
    const active = await peer.waitFor(
      (msg) => msg.method === 'notifications/events/active',
      'events/active',
    );
    const activeParams = active.params as JsonRpc;
    expect((activeParams._meta as JsonRpc)['io.modelcontextprotocol/subscriptionId']).toBe(10);
    expect(activeParams.truncated).toBe(false);
    expect(activeParams.heartbeatMs).toBe(50);
    expect(decodeCursor(activeParams.cursor)).toMatchObject({ uidValidity: 4242, uid: 3 });

    await sleepMs(80);
    expect(notifications(peer, 'notifications/events/event', 10)).toHaveLength(0);

    fake.add(makeMeta(4, { subject: 'Fresh one', from: ['bob@example.com'], messageId: '<fresh@example.com>' }));
    const event = await peer.waitFor(
      (msg) => msg.method === 'notifications/events/event',
      'events/event for uid 4',
    );
    const eventParams = event.params as JsonRpc;
    expect((eventParams._meta as JsonRpc)['io.modelcontextprotocol/subscriptionId']).toBe(10);
    expect(eventParams.eventId).toBe('email.received:work:INBOX:4242:4');
    expect(eventParams.name).toBe('email.received');
    expect(eventParams.timestamp).toBe('2026-02-19T15:30:00.000Z');
    const data = eventParams.data as JsonRpc;
    expect(Object.keys(data).sort()).toEqual(['account', 'from', 'mailbox', 'messageId', 'receivedAt', 'subject', 'uid']);
    expect(data).toMatchObject({
      account: 'work',
      mailbox: 'INBOX',
      uid: 4,
      from: 'bob@example.com',
      subject: 'Fresh one',
      receivedAt: '2026-02-19T15:30:00.000Z',
      messageId: '<fresh@example.com>',
    });
    expect(JSON.stringify(data)).not.toMatch(/body|html|text|attachment/i);
    expect(decodeCursor(eventParams.cursor)).toMatchObject({ uid: 4 });

    const heartbeat = await peer.waitFor(
      (msg) => msg.method === 'notifications/events/heartbeat',
      'events/heartbeat',
    );
    expect(((heartbeat.params as JsonRpc)._meta as JsonRpc)['io.modelcontextprotocol/subscriptionId']).toBe(10);
    expect(decodeCursor((heartbeat.params as JsonRpc).cursor)).toMatchObject({ uid: 4 });

    await peer.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 10 } });
    await waitForStreamCount(harness, 0);
    // No final result after cancel (SDK suppresses it), and no more events.
    expect(peer.countWhere((msg) => msg.id === 10 && 'result' in msg)).toBe(0);
    fake.add(makeMeta(5));
    await sleepMs(90);
    expect(notifications(peer, 'notifications/events/event', 10)).toHaveLength(1);
  });

  it('rejects invalid subscriptions with InvalidParams and opens no stream', async () => {
    const harness = await makeHarness(new FakeMail());
    const { peer } = harness;

    const badAccount = await peer.request(20, 'events/stream', {
      ...ENVELOPE,
      name: 'email.received',
      arguments: { account: 'nope' },
    });
    expect((badAccount.error as JsonRpc).code).toBe(-32602);

    const badName = await peer.request(21, 'events/stream', {
      ...ENVELOPE,
      name: 'email.deleted',
      arguments: { account: 'work' },
    });
    expect((badName.error as JsonRpc).code).toBe(-32602);

    const badArg = await peer.request(22, 'events/stream', {
      ...ENVELOPE,
      name: 'email.received',
      arguments: { account: 'work', unseenOnly: 'yes' },
    });
    expect((badArg.error as JsonRpc).code).toBe(-32602);

    const unknownKey = await peer.request(23, 'events/stream', {
      ...ENVELOPE,
      name: 'email.received',
      arguments: { account: 'work', includeBody: true },
    });
    expect((unknownKey.error as JsonRpc).code).toBe(-32602);

    expect(harness.events.activeStreamCount()).toBe(0);
    expect(peer.countWhere((msg) => msg.method === 'notifications/events/active')).toBe(0);
  });

  it('applies from/subjectContains/unseenOnly filters and advances the watermark past non-matches', async () => {
    const fake = new FakeMail();
    fake.add(makeMeta(1));
    const harness = await makeHarness(fake);
    const { peer } = harness;
    await peer.send({
      jsonrpc: '2.0',
      id: 30,
      method: 'events/stream',
      params: {
        ...ENVELOPE,
        name: 'email.received',
        arguments: { account: 'work', from: 'Alice@Example.com', subjectContains: 'invoice', unseenOnly: true },
        cursor: null,
        heartbeatMs: 50,
      },
    });
    await peer.waitFor((msg) => msg.method === 'notifications/events/active', 'active');

    fake.add(makeMeta(2, { subject: 'Invoice 42' }));
    fake.add(makeMeta(3, { subject: 'Hello there' }));
    fake.add(makeMeta(4, { subject: 'Invoice', from: ['bob@example.com'] }));
    fake.add(makeMeta(5, { subject: 'your INVOICE', flags: ['\\Seen'] }));
    fake.add(makeMeta(6, { subject: 'Invoice urgent' }));

    await peer.waitFor(
      (msg) => msg.method === 'notifications/events/event' && (msg.params as JsonRpc).eventId === 'email.received:work:INBOX:4242:6',
      'event for uid 6',
    );
    const heartbeat = await peer.waitFor(
      (msg) => msg.method === 'notifications/events/heartbeat' && decodeCursor((msg.params as JsonRpc).cursor)?.uid === 6,
      'heartbeat cursor uid 6',
    );
    expect(heartbeat).toBeTruthy();
    await sleepMs(70);
    const eventIds = notifications(peer, 'notifications/events/event', 30).map(
      (msg) => (msg.params as JsonRpc).eventId,
    );
    expect(eventIds).toEqual(['email.received:work:INBOX:4242:2', 'email.received:work:INBOX:4242:6']);

    await peer.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 30 } });
    await waitForStreamCount(harness, 0);
  });

  it('resumes from a cursor without duplicates, then truncates on UIDVALIDITY change and malformed cursor', async () => {
    const fake = new FakeMail();
    fake.add(makeMeta(1));
    fake.add(makeMeta(2));
    fake.add(makeMeta(3));
    const harness = await makeHarness(fake);
    const { peer } = harness;

    await peer.send({
      jsonrpc: '2.0',
      id: 40,
      method: 'events/stream',
      params: { ...ENVELOPE, name: 'email.received', arguments: { account: 'work' }, cursor: null, heartbeatMs: 50 },
    });
    await peer.waitFor((msg) => msg.method === 'notifications/events/active' && (msg.params as JsonRpc)._meta !== undefined, 'stream1 active');
    fake.add(makeMeta(4));
    const first = await peer.waitFor((msg) => msg.method === 'notifications/events/event', 'stream1 event uid 4');
    const cursor4 = (first.params as JsonRpc).cursor as string;
    expect(decodeCursor(cursor4)).toMatchObject({ uid: 4 });
    await peer.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 40 } });
    await waitForStreamCount(harness, 0);

    fake.add(makeMeta(5));
    fake.add(makeMeta(6));
    await peer.send({
      jsonrpc: '2.0',
      id: 41,
      method: 'events/stream',
      params: { ...ENVELOPE, name: 'email.received', arguments: { account: 'work' }, cursor: cursor4, heartbeatMs: 50 },
    });
    const active2 = await peer.waitFor(
      (msg) =>
        msg.method === 'notifications/events/active' &&
        ((msg.params as JsonRpc)._meta as JsonRpc)['io.modelcontextprotocol/subscriptionId'] === 41,
      'stream2 active',
    );
    expect((active2.params as JsonRpc).truncated).toBe(false);
    await peer.waitFor(
      (msg) => msg.method === 'notifications/events/event' && (msg.params as JsonRpc).eventId === 'email.received:work:INBOX:4242:5',
      'stream2 event uid 5',
    );
    await peer.waitFor(
      (msg) => msg.method === 'notifications/events/event' && (msg.params as JsonRpc).eventId === 'email.received:work:INBOX:4242:6',
      'stream2 event uid 6',
    );
    await sleepMs(70);
    expect(
      notifications(peer, 'notifications/events/event', 41).map((msg) => (msg.params as JsonRpc).eventId),
    ).toEqual(['email.received:work:INBOX:4242:5', 'email.received:work:INBOX:4242:6']);
    await peer.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 41 } });
    await waitForStreamCount(harness, 0);

    // UIDVALIDITY change: fresh head, truncated:true, no historical flood.
    fake.uidValidity = 7777;
    fake.messages = [makeMeta(7), makeMeta(8)];
    fake.uidNext = 9;
    await peer.send({
      jsonrpc: '2.0',
      id: 42,
      method: 'events/stream',
      params: { ...ENVELOPE, name: 'email.received', arguments: { account: 'work' }, cursor: cursor4, heartbeatMs: 50 },
    });
    const active3 = await peer.waitFor(
      (msg) =>
        msg.method === 'notifications/events/active' &&
        ((msg.params as JsonRpc)._meta as JsonRpc)['io.modelcontextprotocol/subscriptionId'] === 42,
      'stream3 active',
    );
    expect((active3.params as JsonRpc).truncated).toBe(true);
    expect(decodeCursor((active3.params as JsonRpc).cursor)).toMatchObject({ uidValidity: 7777, uid: 8 });
    await sleepMs(90);
    expect(notifications(peer, 'notifications/events/event', 42)).toHaveLength(0);
    await peer.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 42 } });
    await waitForStreamCount(harness, 0);

    // Malformed cursor: same truncation behaviour.
    await peer.send({
      jsonrpc: '2.0',
      id: 43,
      method: 'events/stream',
      params: { ...ENVELOPE, name: 'email.received', arguments: { account: 'work' }, cursor: '!!!garbage!!!', heartbeatMs: 50 },
    });
    const active4 = await peer.waitFor(
      (msg) =>
        msg.method === 'notifications/events/active' &&
        ((msg.params as JsonRpc)._meta as JsonRpc)['io.modelcontextprotocol/subscriptionId'] === 43,
      'stream4 active',
    );
    expect((active4.params as JsonRpc).truncated).toBe(true);
    expect(decodeCursor((active4.params as JsonRpc).cursor)).toMatchObject({ uidValidity: 7777, uid: 8 });
    await peer.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 43 } });
    await waitForStreamCount(harness, 0);
  });

  it('keeps concurrent subscriptions independent', async () => {
    const fake = new FakeMail();
    fake.add(makeMeta(1));
    const harness = await makeHarness(fake);
    const { peer } = harness;
    for (const [id, from] of [
      [50, 'alice@example.com'],
      [51, 'bob@example.com'],
    ] as const) {
      await peer.send({
        jsonrpc: '2.0',
        id,
        method: 'events/stream',
        params: { ...ENVELOPE, name: 'email.received', arguments: { account: 'work', from }, cursor: null, heartbeatMs: 50 },
      });
    }
    await peer.waitFor(
      (msg) => msg.method === 'notifications/events/active' && ((msg.params as JsonRpc)._meta as JsonRpc)['io.modelcontextprotocol/subscriptionId'] === 51,
      'both actives',
    );
    await waitForStreamCount(harness, 2);

    fake.add(makeMeta(2, { from: ['alice@example.com'] }));
    await peer.waitFor(
      (msg) => msg.method === 'notifications/events/event' && ((msg.params as JsonRpc)._meta as JsonRpc)['io.modelcontextprotocol/subscriptionId'] === 50,
      'alice event on stream 50',
    );
    fake.add(makeMeta(3, { from: ['bob@example.com'] }));
    await peer.waitFor(
      (msg) => msg.method === 'notifications/events/event' && ((msg.params as JsonRpc)._meta as JsonRpc)['io.modelcontextprotocol/subscriptionId'] === 51,
      'bob event on stream 51',
    );
    await sleepMs(70);
    expect(notifications(peer, 'notifications/events/event', 50)).toHaveLength(1);
    expect(notifications(peer, 'notifications/events/event', 51)).toHaveLength(1);

    await peer.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 50 } });
    await waitForStreamCount(harness, 1);
    fake.add(makeMeta(4, { from: ['alice@example.com'] }));
    fake.add(makeMeta(5, { from: ['bob@example.com'] }));
    await peer.waitFor(
      (msg) => msg.method === 'notifications/events/event' && (msg.params as JsonRpc).eventId === 'email.received:work:INBOX:4242:5',
      'bob event after alice stream cancelled',
    );
    await sleepMs(70);
    expect(notifications(peer, 'notifications/events/event', 50)).toHaveLength(1);
    expect(notifications(peer, 'notifications/events/event', 51)).toHaveLength(2);

    await peer.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 51 } });
    await waitForStreamCount(harness, 0);
  });

  it('reports transient IMAP errors as events/error and then delivers', async () => {
    const fake = new FakeMail();
    fake.add(makeMeta(1));
    const harness = await makeHarness(fake);
    const { peer } = harness;
    await peer.send({
      jsonrpc: '2.0',
      id: 60,
      method: 'events/stream',
      params: { ...ENVELOPE, name: 'email.received', arguments: { account: 'work' }, cursor: null, heartbeatMs: 50 },
    });
    await peer.waitFor((msg) => msg.method === 'notifications/events/active', 'active');
    fake.failNextList = true;
    fake.add(makeMeta(2));
    const errorNotification = await peer.waitFor(
      (msg) => msg.method === 'notifications/events/error',
      'events/error',
    );
    const errorParams = errorNotification.params as JsonRpc;
    expect((errorParams._meta as JsonRpc)['io.modelcontextprotocol/subscriptionId']).toBe(60);
    expect(errorParams.error).toMatchObject({ code: -32603, message: 'UpstreamError' });
    expect(((errorParams.error as JsonRpc).data as JsonRpc).reason).toContain('imap temporarily down');
    await peer.waitFor(
      (msg) => msg.method === 'notifications/events/event' && (msg.params as JsonRpc).eventId === 'email.received:work:INBOX:4242:2',
      'event after transient error',
    );
    await sleepMs(70);
    expect(notifications(peer, 'notifications/events/error', 60)).toHaveLength(1);

    await peer.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 60 } });
    await waitForStreamCount(harness, 0);
  });

  it('HIGH-1 regression: >50 backlog with one vanished message delivers everything across batches, final cursor at head', async () => {
    const fake = new FakeMail();
    // 80 UIDs exist in UID space; UID 25 vanished (never yielded), uidNext=81.
    for (let uid = 1; uid <= 80; uid++) {
      if (uid !== 25) fake.add(makeMeta(uid));
    }
    const harness = await makeHarness(fake);
    const { peer } = harness;
    const cursor0 = encodeCursor({ account: 'work', mailbox: 'INBOX', uidValidity: 4242, uid: 0 });
    await peer.send({
      jsonrpc: '2.0',
      id: 61,
      method: 'events/stream',
      params: { ...ENVELOPE, name: 'email.received', arguments: { account: 'work' }, cursor: cursor0, heartbeatMs: 50 },
    });
    await peer.waitFor(
      (msg) => msg.method === 'notifications/events/event' && (msg.params as JsonRpc).eventId === 'email.received:work:INBOX:4242:80',
      'event for uid 80 (end of backlog)',
    );
    await peer.waitFor(
      (msg) =>
        msg.method === 'notifications/events/heartbeat' &&
        decodeCursor((msg.params as JsonRpc).cursor)?.uid === 80,
      'heartbeat cursor at head 80',
    );
    await sleepMs(70);
    const eventIds = notifications(peer, 'notifications/events/event', 61).map((msg) => (msg.params as JsonRpc).eventId);
    expect(eventIds).toHaveLength(79);
    expect(new Set(eventIds).size).toBe(79);
    expect(eventIds).not.toContain('email.received:work:INBOX:4242:25');
    expect(eventIds[eventIds.length - 1]).toBe('email.received:work:INBOX:4242:80');

    await peer.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 61 } });
    await waitForStreamCount(harness, 0);
  });

  it('maxAgeMs: replay-floor truncation is announced before the batch events, older replay skipped', async () => {
    const fake = new FakeMail();
    const recent = new Date().toISOString();
    fake.add(makeMeta(1, { date: '2020-01-01T00:00:00.000Z' }));
    fake.add(makeMeta(2, { date: '2020-01-02T00:00:00.000Z' }));
    fake.add(makeMeta(3, { date: recent }));
    fake.add(makeMeta(4, { date: recent }));
    const harness = await makeHarness(fake);
    const { peer } = harness;
    const cursor0 = encodeCursor({ account: 'work', mailbox: 'INBOX', uidValidity: 4242, uid: 0 });
    await peer.send({
      jsonrpc: '2.0',
      id: 62,
      method: 'events/stream',
      params: {
        ...ENVELOPE,
        name: 'email.received',
        arguments: { account: 'work' },
        cursor: cursor0,
        maxAgeMs: 60_000,
        heartbeatMs: 50,
      },
    });
    await peer.waitFor(
      (msg) => msg.method === 'notifications/events/event' && (msg.params as JsonRpc).eventId === 'email.received:work:INBOX:4242:4',
      'event for recent uid 4',
    );
    await sleepMs(70);
    const eventIds = notifications(peer, 'notifications/events/event', 62).map((msg) => (msg.params as JsonRpc).eventId);
    expect(eventIds).toEqual(['email.received:work:INBOX:4242:3', 'email.received:work:INBOX:4242:4']);

    const subActiveIndexes = peer.messages
      .map((msg, index) => ({ msg, index }))
      .filter(({ msg }) =>
        msg.method === 'notifications/events/active' &&
        (((msg.params as JsonRpc)._meta as JsonRpc)?.['io.modelcontextprotocol/subscriptionId'] === 62),
      )
      .map(({ index }) => index);
    const truncatedActive = peer.messages.find(
      (msg) =>
        msg.method === 'notifications/events/active' &&
        ((msg.params as JsonRpc)._meta as JsonRpc)?.['io.modelcontextprotocol/subscriptionId'] === 62 &&
        (msg.params as JsonRpc).truncated === true,
    );
    expect(truncatedActive).toBeTruthy();
    const truncatedIndex = peer.messages.indexOf(truncatedActive as JsonRpc);
    const firstEventIndex = peer.messages.findIndex(
      (msg) =>
        msg.method === 'notifications/events/event' &&
        ((msg.params as JsonRpc)._meta as JsonRpc)?.['io.modelcontextprotocol/subscriptionId'] === 62,
    );
    // Initial active first, then the truncation notice, then the first event.
    expect(subActiveIndexes[0]).toBeLessThan(truncatedIndex);
    expect(truncatedIndex).toBeLessThan(firstEventIndex);
    // Truncation notice carries the pre-batch cursor (uid 0), not a post-batch one.
    expect(decodeCursor((truncatedActive?.params as JsonRpc).cursor)).toMatchObject({ uid: 0 });

    await peer.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 62 } });
    await waitForStreamCount(harness, 0);
  });

  it('mid-stream UIDVALIDITY reset: truncated active at the new head, stream continues under the new validity', async () => {
    const fake = new FakeMail();
    fake.add(makeMeta(1));
    const harness = await makeHarness(fake);
    const { peer } = harness;
    await peer.send({
      jsonrpc: '2.0',
      id: 63,
      method: 'events/stream',
      params: { ...ENVELOPE, name: 'email.received', arguments: { account: 'work' }, cursor: null, heartbeatMs: 50 },
    });
    await peer.waitFor((msg) => msg.method === 'notifications/events/active', 'active');
    fake.add(makeMeta(2));
    await peer.waitFor(
      (msg) => msg.method === 'notifications/events/event' && (msg.params as JsonRpc).eventId === 'email.received:work:INBOX:4242:2',
      'event uid 2 under old validity',
    );

    // Mailbox recreated mid-stream: new UIDVALIDITY, new history at the head.
    fake.uidValidity = 7777;
    fake.messages = [makeMeta(100), makeMeta(101)];
    fake.uidNext = 102;
    const resetActive = await peer.waitFor(
      (msg) =>
        msg.method === 'notifications/events/active' &&
        (((msg.params as JsonRpc)._meta as JsonRpc)?.['io.modelcontextprotocol/subscriptionId'] === 63) &&
        (msg.params as JsonRpc).truncated === true &&
        decodeCursor((msg.params as JsonRpc).cursor)?.uidValidity === 7777,
      'truncated active after UIDVALIDITY reset',
    );
    expect(decodeCursor((resetActive.params as JsonRpc).cursor)).toMatchObject({ uidValidity: 7777, uid: 101 });
    await sleepMs(60);
    // None of the new-validity history (100/101) is replayed.
    const earlyIds = notifications(peer, 'notifications/events/event', 63).map((msg) => (msg.params as JsonRpc).eventId);
    expect(earlyIds).toEqual(['email.received:work:INBOX:4242:2']);

    fake.add(makeMeta(102));
    await peer.waitFor(
      (msg) => msg.method === 'notifications/events/event' && (msg.params as JsonRpc).eventId === 'email.received:work:INBOX:7777:102',
      'event uid 102 under new validity (stream continues)',
    );

    await peer.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 63 } });
    await waitForStreamCount(harness, 0);
  });

  it('scannedThrough advances the watermark past an empty sparse span: no phantom events, distant message delivered exactly once', async () => {
    const fake = new FakeMail();
    fake.add(makeMeta(5000));
    fake.uidNext = 10001; // head 10000: a huge empty UID span before uid 5000
    const harness = await makeHarness(fake);
    const { peer } = harness;
    const cursor0 = encodeCursor({ account: 'work', mailbox: 'INBOX', uidValidity: 4242, uid: 0 });
    await peer.send({
      jsonrpc: '2.0',
      id: 66,
      method: 'events/stream',
      params: { ...ENVELOPE, name: 'email.received', arguments: { account: 'work' }, cursor: cursor0, heartbeatMs: 50 },
    });
    await peer.waitFor((msg) => msg.method === 'notifications/events/active', 'active');

    // The window fake returns empty batches with hasMore=true while it
    // scans UIDs 1..4999; only scannedThrough progress can move the
    // watermark forward (before this, the consumer would spin in place).
    await peer.waitFor(
      (msg) => msg.method === 'notifications/events/event' && (msg.params as JsonRpc).eventId === 'email.received:work:INBOX:4242:5000',
      'event for distant uid 5000',
    );
    await peer.waitFor(
      (msg) =>
        msg.method === 'notifications/events/heartbeat' &&
        decodeCursor((msg.params as JsonRpc).cursor)?.uid === 10000,
      'heartbeat cursor at head 10000 (scan completed)',
    );
    await sleepMs(70);
    // Exactly one delivery: no phantoms for the empty span, no duplicate.
    expect(
      notifications(peer, 'notifications/events/event', 66).map((msg) => (msg.params as JsonRpc).eventId),
    ).toEqual(['email.received:work:INBOX:4242:5000']);
    await peer.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 66 } });
    await waitForStreamCount(harness, 0);
  });

  it('NEW-2 regression: mid-stream UIDVALIDITY reset clears the maxAgeMs replay floor', async () => {
    const fake = new FakeMail();
    fake.add(makeMeta(1, { date: '2020-01-01T00:00:00.000Z' }));
    const harness = await makeHarness(fake);
    const { peer } = harness;
    const cursor0 = encodeCursor({ account: 'work', mailbox: 'INBOX', uidValidity: 4242, uid: 0 });
    await peer.send({
      jsonrpc: '2.0',
      id: 67,
      method: 'events/stream',
      params: {
        ...ENVELOPE,
        name: 'email.received',
        arguments: { account: 'work' },
        cursor: cursor0,
        maxAgeMs: 60_000,
        heartbeatMs: 50,
      },
    });
    // Replay floor is active under the old validity: the 2020 message is
    // skipped and the truncation is announced.
    await peer.waitFor(
      (msg) =>
        msg.method === 'notifications/events/active' &&
        ((msg.params as JsonRpc)._meta as JsonRpc)?.['io.modelcontextprotocol/subscriptionId'] === 67 &&
        (msg.params as JsonRpc).truncated === true &&
        decodeCursor((msg.params as JsonRpc).cursor)?.uidValidity === 4242,
      'replay-floor truncation active under old validity',
    );

    // Mailbox recreated mid-stream under a new validity, empty at first.
    fake.uidValidity = 7777;
    fake.messages = [];
    fake.uidNext = 1;
    await peer.waitFor(
      (msg) =>
        msg.method === 'notifications/events/active' &&
        ((msg.params as JsonRpc)._meta as JsonRpc)?.['io.modelcontextprotocol/subscriptionId'] === 67 &&
        (msg.params as JsonRpc).truncated === true &&
        decodeCursor((msg.params as JsonRpc).cursor)?.uidValidity === 7777,
      'truncated active after UIDVALIDITY reset',
    );

    // A live message in the NEW validity with an old date and a UID that
    // lies below the stale replayUntilUid must NOT be skipped.
    fake.add(makeMeta(1, { date: '2020-01-05T00:00:00.000Z' }));
    await peer.waitFor(
      (msg) => msg.method === 'notifications/events/event' && (msg.params as JsonRpc).eventId === 'email.received:work:INBOX:7777:1',
      'live event uid 1 under new validity (stale floor cleared)',
    );
    await sleepMs(70);
    expect(
      notifications(peer, 'notifications/events/event', 67).map((msg) => (msg.params as JsonRpc).eventId),
    ).toEqual(['email.received:work:INBOX:7777:1']);
    await peer.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 67 } });
    await waitForStreamCount(harness, 0);
  });

  it('initial watchSnapshot transient failures are reported as events/error, then the stream opens', async () => {
    const fake = new FakeMail();
    fake.add(makeMeta(1));
    fake.failSnapshots = 2;
    const harness = await makeHarness(fake);
    const { peer } = harness;
    await peer.send({
      jsonrpc: '2.0',
      id: 64,
      method: 'events/stream',
      params: { ...ENVELOPE, name: 'email.received', arguments: { account: 'work' }, cursor: null, heartbeatMs: 50 },
    });
    await peer.waitFor(
      (msg) => msg.method === 'notifications/events/active' && ((msg.params as JsonRpc)._meta as JsonRpc)?.['io.modelcontextprotocol/subscriptionId'] === 64,
      'active after snapshot retries',
    );
    await sleepMs(30);
    const errors = notifications(peer, 'notifications/events/error', 64);
    expect(errors).toHaveLength(2);
    const firstErrorIndex = peer.messages.findIndex(
      (msg) => msg.method === 'notifications/events/error' && ((msg.params as JsonRpc)._meta as JsonRpc)?.['io.modelcontextprotocol/subscriptionId'] === 64,
    );
    const activeIndex = peer.messages.findIndex(
      (msg) => msg.method === 'notifications/events/active' && ((msg.params as JsonRpc)._meta as JsonRpc)?.['io.modelcontextprotocol/subscriptionId'] === 64,
    );
    expect(firstErrorIndex).toBeGreaterThanOrEqual(0);
    expect(firstErrorIndex).toBeLessThan(activeIndex);

    fake.add(makeMeta(2));
    await peer.waitFor(
      (msg) => msg.method === 'notifications/events/event' && (msg.params as JsonRpc).eventId === 'email.received:work:INBOX:4242:2',
      'event after snapshot recovery',
    );

    await peer.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 64 } });
    await waitForStreamCount(harness, 0);
  });

  it('shutdown AbortSignal aborts an open stream (no further notifications)', async () => {
    const fake = new FakeMail();
    fake.add(makeMeta(1));
    const shutdown = new AbortController();
    const harness = await makeHarness(fake, {}, { signal: shutdown.signal });
    const { peer } = harness;
    await peer.send({
      jsonrpc: '2.0',
      id: 65,
      method: 'events/stream',
      params: { ...ENVELOPE, name: 'email.received', arguments: { account: 'work' }, cursor: null, heartbeatMs: 40 },
    });
    await peer.waitFor(
      (msg) => msg.method === 'notifications/events/active' && ((msg.params as JsonRpc)._meta as JsonRpc)?.['io.modelcontextprotocol/subscriptionId'] === 65,
      'active before shutdown abort',
    );
    await waitForStreamCount(harness, 1);
    const countBefore = peer.messages.length;
    shutdown.abort();
    await waitForStreamCount(harness, 0);
    fake.add(makeMeta(2));
    await sleepMs(120);
    expect(notifications(peer, 'notifications/events/event', 65)).toHaveLength(0);
    expect(peer.messages.length).toBeGreaterThanOrEqual(countBefore);
  });

  it('rejects streams beyond the concurrent cap with InvalidParams and opens no partial stream', async () => {
    const fake = new FakeMail();
    fake.add(makeMeta(1));
    const harness = await makeHarness(fake, { maxStreams: 2 });
    const { peer } = harness;
    for (const id of [70, 71]) {
      await peer.send({
        jsonrpc: '2.0',
        id,
        method: 'events/stream',
        params: { ...ENVELOPE, name: 'email.received', arguments: { account: 'work' }, cursor: null, heartbeatMs: 50 },
      });
    }
    await waitForStreamCount(harness, 2);

    const rejected = await peer.request(72, 'events/stream', {
      ...ENVELOPE,
      name: 'email.received',
      arguments: { account: 'work' },
      cursor: null,
      heartbeatMs: 50,
    });
    expect((rejected.error as JsonRpc).code).toBe(-32602);
    expect((rejected.error as JsonRpc).message).toContain('Too many concurrent');
    await sleepMs(60);
    expect(harness.events.activeStreamCount()).toBe(2);
    expect(
      peer.countWhere(
        (msg) => msg.method === 'notifications/events/active' && ((msg.params as JsonRpc)._meta as JsonRpc)?.['io.modelcontextprotocol/subscriptionId'] === 72,
      ),
    ).toBe(0);

    for (const id of [70, 71]) {
      await peer.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } });
    }
    await waitForStreamCount(harness, 0);
  });

  it('forged cursors with mismatched account/mailbox truncate at head with zero historical delivery', async () => {
    const fake = new FakeMail();
    fake.add(makeMeta(1));
    fake.add(makeMeta(2));
    fake.add(makeMeta(3));
    const harness = await makeHarness(fake);
    const { peer } = harness;

    const mismatchedAccount = encodeCursor({ account: 'other', mailbox: 'INBOX', uidValidity: 4242, uid: 0 });
    await peer.send({
      jsonrpc: '2.0',
      id: 80,
      method: 'events/stream',
      params: { ...ENVELOPE, name: 'email.received', arguments: { account: 'work' }, cursor: mismatchedAccount, heartbeatMs: 50 },
    });
    const active1 = await peer.waitFor(
      (msg) => msg.method === 'notifications/events/active' && ((msg.params as JsonRpc)._meta as JsonRpc)?.['io.modelcontextprotocol/subscriptionId'] === 80,
      'mismatched-account active',
    );
    expect((active1.params as JsonRpc).truncated).toBe(true);
    expect(decodeCursor((active1.params as JsonRpc).cursor)).toMatchObject({ account: 'work', mailbox: 'INBOX', uidValidity: 4242, uid: 3 });
    await sleepMs(80);
    expect(notifications(peer, 'notifications/events/event', 80)).toHaveLength(0);
    await peer.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 80 } });
    await waitForStreamCount(harness, 0);

    const mismatchedMailbox = encodeCursor({ account: 'work', mailbox: 'Archive', uidValidity: 4242, uid: 0 });
    await peer.send({
      jsonrpc: '2.0',
      id: 81,
      method: 'events/stream',
      params: { ...ENVELOPE, name: 'email.received', arguments: { account: 'work' }, cursor: mismatchedMailbox, heartbeatMs: 50 },
    });
    const active2 = await peer.waitFor(
      (msg) => msg.method === 'notifications/events/active' && ((msg.params as JsonRpc)._meta as JsonRpc)?.['io.modelcontextprotocol/subscriptionId'] === 81,
      'mismatched-mailbox active',
    );
    expect((active2.params as JsonRpc).truncated).toBe(true);
    expect(decodeCursor((active2.params as JsonRpc).cursor)).toMatchObject({ account: 'work', mailbox: 'INBOX', uid: 3 });
    await sleepMs(80);
    expect(notifications(peer, 'notifications/events/event', 81)).toHaveLength(0);
    await peer.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 81 } });
    await waitForStreamCount(harness, 0);
  });

  it('forged uid:0 cursor with correct scope replays in-scope history (documented cursor semantics)', async () => {
    const fake = new FakeMail();
    fake.add(makeMeta(1));
    fake.add(makeMeta(2));
    fake.add(makeMeta(3));
    const harness = await makeHarness(fake);
    const { peer } = harness;
    const cursor0 = encodeCursor({ account: 'work', mailbox: 'INBOX', uidValidity: 4242, uid: 0 });
    await peer.send({
      jsonrpc: '2.0',
      id: 82,
      method: 'events/stream',
      params: { ...ENVELOPE, name: 'email.received', arguments: { account: 'work' }, cursor: cursor0, heartbeatMs: 50 },
    });
    const active = await peer.waitFor(
      (msg) => msg.method === 'notifications/events/active' && ((msg.params as JsonRpc)._meta as JsonRpc)?.['io.modelcontextprotocol/subscriptionId'] === 82,
      'uid0 active',
    );
    expect((active.params as JsonRpc).truncated).toBe(false);
    await peer.waitFor(
      (msg) => msg.method === 'notifications/events/event' && (msg.params as JsonRpc).eventId === 'email.received:work:INBOX:4242:3',
      'replayed event uid 3',
    );
    await sleepMs(60);
    expect(notifications(peer, 'notifications/events/event', 82).map((msg) => (msg.params as JsonRpc).eventId)).toEqual([
      'email.received:work:INBOX:4242:1',
      'email.received:work:INBOX:4242:2',
      'email.received:work:INBOX:4242:3',
    ]);
    await peer.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 82 } });
    await waitForStreamCount(harness, 0);
  });

  it('nonexistent mailbox fails immediately at stream open with InvalidParams; mid-stream it stays an events/error', async () => {
    const fake = new FakeMail();
    fake.add(makeMeta(1));
    fake.missingMailbox = true;
    const harness = await makeHarness(fake);
    const { peer } = harness;

    const rejected = await peer.request(83, 'events/stream', {
      ...ENVELOPE,
      name: 'email.received',
      arguments: { account: 'work', mailbox: 'INBOX' },
      cursor: null,
      heartbeatMs: 50,
    });
    expect((rejected.error as JsonRpc).code).toBe(-32602);
    expect((rejected.error as JsonRpc).message).toContain('Unknown mailbox');
    expect(harness.events.activeStreamCount()).toBe(0);
    expect(peer.countWhere((msg) => msg.method === 'notifications/events/error')).toBe(0);
    expect(peer.countWhere((msg) => msg.method === 'notifications/events/active')).toBe(0);

    // Mid-stream occurrence: error notification, stream stays open and recovers.
    fake.missingMailbox = false;
    await peer.send({
      jsonrpc: '2.0',
      id: 84,
      method: 'events/stream',
      params: { ...ENVELOPE, name: 'email.received', arguments: { account: 'work' }, cursor: null, heartbeatMs: 50 },
    });
    await peer.waitFor(
      (msg) => msg.method === 'notifications/events/active' && ((msg.params as JsonRpc)._meta as JsonRpc)?.['io.modelcontextprotocol/subscriptionId'] === 84,
      'active after mailbox exists again',
    );
    fake.nextListError = Object.assign(new Error("Mailbox doesn't exist: INBOX"), { code: 'NotFound' });
    fake.add(makeMeta(2));
    await peer.waitFor(
      (msg) => msg.method === 'notifications/events/error' && ((msg.params as JsonRpc)._meta as JsonRpc)?.['io.modelcontextprotocol/subscriptionId'] === 84,
      'mid-stream events/error',
    );
    await peer.waitFor(
      (msg) => msg.method === 'notifications/events/event' && (msg.params as JsonRpc).eventId === 'email.received:work:INBOX:4242:2',
      'event after mid-stream error (stream survived)',
    );
    await peer.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 84 } });
    await waitForStreamCount(harness, 0);
  });
});

describe('IDLE wake delivery', () => {
  async function waitForCondition(predicate: () => boolean, label: string): Promise<void> {
    const deadline = Date.now() + 3000;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
      await sleepMs(2);
    }
  }

  async function openStream(peer: RawPeer, id: number, mailbox = 'INBOX'): Promise<void> {
    await peer.send({
      jsonrpc: '2.0',
      id,
      method: 'events/stream',
      params: { ...ENVELOPE, name: 'email.received', arguments: { account: 'work', mailbox }, cursor: null, heartbeatMs: 10_000 },
    });
    await peer.waitFor(
      (msg) => msg.method === 'notifications/events/active' && ((msg.params as JsonRpc)._meta as JsonRpc)?.['io.modelcontextprotocol/subscriptionId'] === id,
      `active for stream ${id}`,
    );
  }

  it('a wake delivers promptly even with a huge poll interval (IDLE accelerates, polling is the safety net)', async () => {
    const fake = new FakeMail();
    fake.add(makeMeta(1));
    const harness = await makeHarness(fake, { pollIntervalMs: 60_000, heartbeatMs: 10_000 });
    const { peer } = harness;
    await openStream(peer, 90);
    await waitForCondition(() => fake.watchCalls.length === 1, 'watcher subscribed');
    await waitForCondition(() => fake.pollCount >= 1, 'first poll done');

    fake.add(makeMeta(2));
    const startedAt = Date.now();
    fake.wake();
    await peer.waitFor(
      (msg) => msg.method === 'notifications/events/event' && (msg.params as JsonRpc).eventId === 'email.received:work:INBOX:4242:2',
      'wake-delivered event for uid 2',
    );
    expect(Date.now() - startedAt).toBeLessThan(3_000);
    expect(fake.watchCalls).toEqual([{ account: 'work', mailbox: 'INBOX' }]);

    await peer.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 90 } });
    await waitForStreamCount(harness, 0);
    expect(fake.unwatchCalls).toEqual([{ account: 'work', mailbox: 'INBOX' }]);
  });

  it('wake registry: one watchMailbox per (account, mailbox), fanned out, unsubscribed at the last stream', async () => {
    const fake = new FakeMail();
    fake.add(makeMeta(1));
    const harness = await makeHarness(fake, { pollIntervalMs: 60_000, heartbeatMs: 10_000 });
    const { peer } = harness;
    await openStream(peer, 100, 'INBOX');
    await openStream(peer, 101, 'INBOX');
    await openStream(peer, 102, 'Archive');
    await waitForCondition(() => fake.watchCalls.length === 2, 'one watcher per mailbox key');
    expect(fake.watchCalls.filter((call) => call.mailbox === 'INBOX')).toHaveLength(1);
    expect(fake.watchCalls.filter((call) => call.mailbox === 'Archive')).toHaveLength(1);
    await waitForStreamCount(harness, 3);

    fake.add(makeMeta(2));
    fake.wake('work', 'INBOX');
    await peer.waitFor(
      (msg) => msg.method === 'notifications/events/event' && ((msg.params as JsonRpc)._meta as JsonRpc)?.['io.modelcontextprotocol/subscriptionId'] === 100,
      'event on first INBOX stream',
    );
    await peer.waitFor(
      (msg) => msg.method === 'notifications/events/event' && ((msg.params as JsonRpc)._meta as JsonRpc)?.['io.modelcontextprotocol/subscriptionId'] === 101,
      'event on second INBOX stream',
    );
    await sleepMs(80);
    expect(notifications(peer, 'notifications/events/event', 102)).toHaveLength(0);

    await peer.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 100 } });
    await waitForStreamCount(harness, 2);
    expect(fake.unwatchCalls).toHaveLength(0);

    await peer.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 101 } });
    await waitForStreamCount(harness, 1);
    await waitForCondition(() => fake.unwatchCalls.filter((call) => call.mailbox === 'INBOX').length === 1, 'INBOX watcher unsubscribed');

    await peer.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 102 } });
    await waitForStreamCount(harness, 0);
    expect(fake.unwatchCalls.filter((call) => call.mailbox === 'Archive')).toHaveLength(1);
  });

  it('a source without watchMailbox still delivers via polling', async () => {
    const fake = new FakeMail();
    fake.add(makeMeta(1));
    // Omit the optional watcher entirely (own property shadows the class method).
    (fake as unknown as { watchMailbox?: unknown }).watchMailbox = undefined;
    const harness = await makeHarness(fake);
    const { peer } = harness;
    await peer.send({
      jsonrpc: '2.0',
      id: 110,
      method: 'events/stream',
      params: { ...ENVELOPE, name: 'email.received', arguments: { account: 'work' }, cursor: null, heartbeatMs: 50 },
    });
    await peer.waitFor(
      (msg) => msg.method === 'notifications/events/active' && ((msg.params as JsonRpc)._meta as JsonRpc)?.['io.modelcontextprotocol/subscriptionId'] === 110,
      'active without watcher',
    );
    fake.add(makeMeta(2));
    await peer.waitFor(
      (msg) => msg.method === 'notifications/events/event' && (msg.params as JsonRpc).eventId === 'email.received:work:INBOX:4242:2',
      'polling-delivered event for uid 2',
    );
    expect(fake.watchCalls).toHaveLength(0);
    await peer.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 110 } });
    await waitForStreamCount(harness, 0);
  });

  it('wakes with no new mail cause no phantom events and no poll spin', async () => {
    const fake = new FakeMail();
    fake.add(makeMeta(1));
    const harness = await makeHarness(fake, { pollIntervalMs: 60_000, heartbeatMs: 10_000 });
    const { peer } = harness;
    await openStream(peer, 120);
    await waitForCondition(() => fake.watchCalls.length === 1, 'watcher subscribed');
    await waitForCondition(() => fake.pollCount >= 1, 'first poll done');
    await sleepMs(50);
    const baseline = fake.pollCount;

    fake.wake();
    fake.wake();
    fake.wake();
    await waitForCondition(() => fake.pollCount > baseline, 'wake-triggered poll');
    await sleepMs(150);
    expect(fake.pollCount - baseline).toBeLessThanOrEqual(2);
    expect(notifications(peer, 'notifications/events/event', 120)).toHaveLength(0);

    await peer.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 120 } });
    await waitForStreamCount(harness, 0);
    expect(fake.unwatchCalls).toHaveLength(1);
  });

  it('composed: real MailService watcher exists wake delivers without waiting for the poll interval', async () => {
    // One fake IMAP factory serves both client roles the real MailService
    // builds: the shared cached client (no 4th factory arg; used for
    // watchSnapshot/listMailSince) and the dedicated watcher client
    // ({disableAutoIdle, socketTimeout: WATCHER_SOCKET_TIMEOUT_MS}; used for connect/on/idle/
    // mailboxOpen). Both read the same mailbox state.
    const state = {
      uidValidity: 4242,
      uidNext: 1,
      messages: [] as Array<{
        uid: number;
        envelope: { subject: string; from: Array<{ address: string }>; date: Date; messageId: string };
        flags: string[];
        internalDate: Date;
      }>,
    };
    const factoryOptions: Array<{ disableAutoIdle?: boolean; socketTimeout?: number } | undefined> = [];
    const watcherClients: ComposedClient[] = [];
    function makeComposedClient() {
      const listeners = new Map<string, Array<(...args: Array<unknown>) => void>>();
      let idleResolve: ((value?: boolean | undefined) => void) | null = null;
      const settleIdle = (): void => {
        idleResolve?.(undefined);
        idleResolve = null;
      };
      const client = {
        connect: vi.fn().mockResolvedValue(undefined),
        logout: vi.fn().mockImplementation(async () => {
          settleIdle();
        }),
        close: vi.fn(() => {
          settleIdle();
        }),
        idle: vi.fn(
          () =>
            new Promise<boolean | undefined>((resolve) => {
              idleResolve = resolve;
            }),
        ),
        mailboxOpen: vi.fn().mockResolvedValue({ path: 'INBOX', exists: 0 }),
        on: vi.fn((event: string, callback: (...args: Array<unknown>) => void) => {
          const registered = listeners.get(event) ?? [];
          registered.push(callback);
          listeners.set(event, registered);
          return client;
        }),
        emit(event: string, ...args: Array<unknown>): void {
          for (const callback of [...(listeners.get(event) ?? [])]) callback(...args);
        },
        capabilities: new Map<string, boolean | number>([['IDLE', true]]),
        enabled: new Set<string>(),
        getMailboxLock: vi.fn().mockResolvedValue({ path: 'INBOX', release: vi.fn() }),
        status: vi
          .fn()
          .mockImplementation(async () => ({
            path: 'INBOX',
            messages: state.messages.length,
            uidNext: state.uidNext,
            uidValidity: BigInt(state.uidValidity),
          })),
        fetch: vi.fn(async function* (range: string) {
          const [from, to] = range.split(':').map(Number) as [number, number];
          for (const message of state.messages) {
            if (message.uid >= from && message.uid <= to) yield message;
          }
        }),
      };
      return client;
    }
    type ComposedClient = ReturnType<typeof makeComposedClient>;

    const directory = mkdtempSync(join(tmpdir(), 'email-mcp-composed-'));
    const configFile = join(directory, 'config.json');
    writeFileSync(
      configFile,
      JSON.stringify({
        accounts: {
          work: {
            imap: { host: 'imap.example.com', port: 993, secure: true, auth: { method: 'password', user: 'identity@example.com', passwordEnv: 'WORK_IMAP_PASSWORD' } },
            smtp: { host: 'smtp.example.com', port: 465, secure: true, auth: { method: 'password', user: 'identity@example.com', passwordEnv: 'WORK_SMTP_PASSWORD' } },
          },
        },
        security: { send: { allow: ['allowed@example.com'] } },
      }),
    );
    const env = { WORK_IMAP_PASSWORD: 'composed-imap-secret', WORK_SMTP_PASSWORD: 'composed-smtp-secret' };
    const service = new MailService({
      config: loadConfig({ configPath: configFile, env }),
      env,
      auditLog: () => undefined,
      imapFactory: (_account, _config, _auth, options) => {
        factoryOptions.push(options);
        const client = makeComposedClient();
        if (options?.disableAutoIdle) watcherClients.push(client);
        return client as unknown as ImapClient;
      },
      smtpFactory: () => ({ sendMail: vi.fn(), close: vi.fn() }) as never,
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const peer = new RawPeer(clientTransport);
    const { server, events } = createServer({
      service: service as unknown as ServerMailService,
      events: { pollIntervalMs: 60_000, heartbeatMs: 10_000, minHeartbeatMs: 10, maxHeartbeatMs: 60_000, maxBackoffMs: 100 },
    });
    await server.connect(new ModernProtocolTransport(serverTransport, { name: 'email-mcp', version: '0.1.0' }));
    await clientTransport.start();
    try {
      await peer.send({
        jsonrpc: '2.0',
        id: 130,
        method: 'events/stream',
        params: { ...ENVELOPE, name: 'email.received', arguments: { account: 'work' }, cursor: null, heartbeatMs: 10_000 },
      });
      await peer.waitFor(
        (msg) => msg.method === 'notifications/events/active' && ((msg.params as JsonRpc)._meta as JsonRpc)?.['io.modelcontextprotocol/subscriptionId'] === 130,
        'composed active',
      );
      await waitForCondition(() => (watcherClients[0]?.idle.mock.calls.length ?? 0) >= 1, 'composed watcher idle started');
      // Shared client built without watcher options; watcher client with both.
      expect(factoryOptions).toContain(undefined);
      expect(factoryOptions).toContainEqual({
        disableAutoIdle: true,
        socketTimeout: WATCHER_SOCKET_TIMEOUT_MS,
      });

      state.messages.push({
        uid: 1,
        envelope: {
          subject: 'Composed arrival',
          from: [{ address: 'alice@example.com' }],
          date: new Date('2026-02-19T15:30:00.000Z'),
          messageId: '<composed@example.com>',
        },
        flags: [],
        internalDate: new Date('2026-02-19T15:30:00.000Z'),
      });
      state.uidNext = 2;
      const startedAt = Date.now();
      watcherClients[0]?.emit('exists', { path: 'INBOX', count: 1, prevCount: 0 });
      const event = await peer.waitFor(
        (msg) => msg.method === 'notifications/events/event' && (msg.params as JsonRpc).eventId === 'email.received:work:INBOX:4242:1',
        'composed watcher-delivered event uid 1',
        3_000,
      );
      expect(Date.now() - startedAt).toBeLessThan(3_000);
      expect((event.params as JsonRpc).data).toMatchObject({ uid: 1, subject: 'Composed arrival', from: 'alice@example.com' });

      await peer.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 130 } });
      const deadline = Date.now() + 3_000;
      while (events.activeStreamCount() !== 0 && Date.now() < deadline) await sleepMs(2);
      expect(events.activeStreamCount()).toBe(0);
      await waitForCondition(() => (watcherClients[0]?.close.mock.calls.length ?? 0) === 1, 'composed watcher closed once');
    } finally {
      await server.close().catch(() => undefined);
      await clientTransport.close().catch(() => undefined);
      await service.close().catch(() => undefined);
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
