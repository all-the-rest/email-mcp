/**
 * Tear pass-1 model test for MCP Events stream lifecycle.
 * Run: PATH=<bun-on-path> npx tear test tests/events.tear.ts --runs 50
 * (model tests need Bun on PATH even though this package runs on Node;
 * `npm run test:tear` assumes tear + bun are available).
 * Host wraps the real production factory (createServer: tools + modern
 * shim + events) over an in-memory transport; only the IMAP mailbox is a
 * stand-in (network boundary).
 * Invariants: no duplicate delivery, non-matching mail never delivered,
 * event payloads are metadata-only. Planted-bug proof (temporary removal
 * of the `from` filter, shrunk to 2 steps, then reverted):
 *   npx tear test tests/events.tear.ts --test events-stream-lifecycle \
 *     --replay tpbt1_VFBCVAEBsxiADk5zZUMCAAABAAAAAQACAAAAAwAAAAIBAgABAwCIVHKc
 */
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { assert, choice, expect, host, test, type Choice } from '@anomaly/tear/mbt';
import { decodeCursor, registerEvents, type EventMailSource } from '../src/events';
import type { WatchedMessageMeta } from '../src/mail';
import { ModernProtocolTransport } from '../src/modern-protocol';
import { createServer, type ServerMailService } from '../src/server';

type JsonRpc = Record<string, unknown>;

class FakeMail implements EventMailSource {
  uidValidity = 4242;
  uidNext = 2;
  messages: WatchedMessageMeta[] = [
    { uid: 1, subject: 'seed', from: ['alice@example.com'], date: '2026-02-19T15:30:00.000Z', flags: [], messageId: '<seed@x>' },
  ];
  accounts(): string[] { return ['work']; }
  sanitize(e: unknown): string { return e instanceof Error ? e.message : String(e); }
  async watchSnapshot() { return { uidValidity: this.uidValidity, uidNext: this.uidNext }; }
  async listMailSince(_a: string, _m: string, afterUid: number, limit = 50) {
    const matched = this.messages.filter((x) => x.uid > afterUid).sort((x, y) => x.uid - y.uid);
    const peeked = matched.length > limit;
    return {
      uidValidity: this.uidValidity,
      uidNext: this.uidNext,
      messages: matched.slice(0, limit),
      hasMore: peeked,
      // Fill-shaped producer (like real MailService): peek-break => the
      // rest was not scanned (null); exhausted => scanned to the head.
      scannedThrough: peeked ? null : Math.max(0, this.uidNext - 1),
    };
  }
  add(meta: WatchedMessageMeta): void {
    this.messages.push(meta);
    this.uidNext = Math.max(this.uidNext, meta.uid + 1);
  }
  private readonly watchers = new Set<() => void>();
  watchMailbox(_account: string, _mailbox: string, onWake: () => void): () => void {
    this.watchers.add(onWake);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.watchers.delete(onWake);
    };
  }
  wake(): void {
    for (const onWake of [...this.watchers]) onWake();
  }
}

interface App {
  fake: FakeMail;
  server: ReturnType<typeof createServer>['server'];
  events: ReturnType<typeof registerEvents>;
  clientTransport: InMemoryTransport;
  peer: JsonRpc[];
  streamIds: Set<number>;
  nextStreamId: number;
  nextUid: number;
  cancelled: boolean;
  /** Latest cursor seen on ANY notification (like a real client persists). */
  cursorValue: string | null;
}

type Act =
  | { op: 'open' }
  | { op: 'reopen' }
  | { op: 'addMatching' }
  | { op: 'addNonMatching' }
  | { op: 'wake' }
  | { op: 'cancel' };

type Reply =
  | { op: 'opened'; cursor: string | null; truncated: boolean }
  | { op: 'delivered'; intended: 'addMatching' | 'addNonMatching'; uid: number; eventId: string; dataKeys: string[] }
  | { op: 'skipped'; uid: number; processedUid: number }
  | { op: 'cancelled' }
  | { op: 'woke' }
  | { op: 'noop' };

interface Snap { delivered: string[]; openStreams: number }
interface State {
  open: boolean;
  cursor: string | null;
  deliveredIds: string[];
  skippedIds: string[];
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitFor(app: App, pred: (m: JsonRpc) => boolean, label: string, timeoutMs = 3000): Promise<JsonRpc> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = app.peer.find(pred);
    if (found) return found;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}: ${JSON.stringify(app.peer).slice(0, 800)}`);
    await sleep(2);
  }
}

function paramsOf(msg: JsonRpc): JsonRpc {
  return (msg.params as JsonRpc) ?? {};
}
function subIdOf(msg: JsonRpc): unknown {
  return ((paramsOf(msg)._meta as JsonRpc) ?? {})['io.modelcontextprotocol/subscriptionId'];
}
function eventIdForUid(uid: number): string {
  return `email.received:work:INBOX:4242:${uid}`;
}

const appHost = host<App, Act, Reply, Snap>({
  open: async () => {
    const fake = new FakeMail();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const peer: JsonRpc[] = [];
    let appRef: App | undefined;
    clientTransport.onmessage = (m) => {
      const msg = m as JsonRpc;
      peer.push(msg);
      if (msg.method === 'notifications/events/event' || msg.method === 'notifications/events/heartbeat') {
        const cursor = ((msg.params as JsonRpc) ?? {}).cursor;
        if (typeof cursor === 'string' && appRef) appRef.cursorValue = cursor;
      }
    };
    // Route through the production factory (same as events.test.ts); the
    // ModernProtocolTransport wrap below is the index.ts transport step.
    const { server, events } = createServer({
      service: fake as unknown as ServerMailService,
      events: { pollIntervalMs: 5, heartbeatMs: 30, minHeartbeatMs: 5, maxHeartbeatMs: 1000, maxBackoffMs: 50 },
    });
    await server.connect(new ModernProtocolTransport(serverTransport, { name: 'email-mcp', version: '0.1.0' }));
    await clientTransport.start();
    appRef = { fake, server, events, clientTransport, peer, streamIds: new Set(), nextStreamId: 100, nextUid: 1, cancelled: false, cursorValue: null };
    return appRef;
  },
  act: async (app, a) => {
    const send = (msg: JsonRpc): Promise<void> => app.clientTransport.send(msg as never);
    if (a.op === 'open' || a.op === 'reopen') {
      if (app.streamIds.size > 0) return { op: 'noop' };
      const id = ++app.nextStreamId;
      app.streamIds.add(id);
      app.cancelled = false;
      const cursor = a.op === 'reopen' ? app.cursorValue : null;
      await send({
        jsonrpc: '2.0', id, method: 'events/stream',
        params: { name: 'email.received', arguments: { account: 'work', from: 'alice@example.com' }, cursor, heartbeatMs: 30 },
      });
      const active = await waitFor(app, (m) => m.method === 'notifications/events/active' && subIdOf(m) === id, 'active');
      const p = paramsOf(active);
      return { op: 'opened', cursor: (p.cursor as string) ?? null, truncated: p.truncated === true };
    }
    if (a.op === 'addMatching' || a.op === 'addNonMatching') {
      if (app.streamIds.size === 0) return { op: 'noop' };
      const uid = ++app.nextUid;
      const from = a.op === 'addMatching' ? 'alice@example.com' : 'bob@example.com';
      app.fake.add({ uid, subject: `model ${uid}`, from: [from], date: '2026-02-19T15:30:00.000Z', flags: [], messageId: `<m${uid}@x>` });
      // IDLE-style wake right after the arrival: delivery may now come
      // from the wake-triggered poll instead of the timer poll.
      app.fake.wake();
      const deadline = Date.now() + 3000;
      for (;;) {
        const ev = app.peer.find((m) => m.method === 'notifications/events/event' && paramsOf(m).eventId === eventIdForUid(uid));
        if (ev) {
          const p = paramsOf(ev);
          return { op: 'delivered', intended: a.op, uid, eventId: p.eventId as string, dataKeys: Object.keys((p.data as JsonRpc) ?? {}) };
        }
        const hb = app.peer.find((m) => m.method === 'notifications/events/heartbeat' && (decodeCursor(paramsOf(m).cursor)?.uid ?? -1) >= uid);
        if (hb && a.op === 'addNonMatching') {
          return { op: 'skipped', uid, processedUid: decodeCursor(paramsOf(hb).cursor)?.uid ?? uid };
        }
        if (app.cancelled || app.streamIds.size === 0) return { op: 'noop' };
        if (Date.now() > deadline) throw new Error(`timeout waiting delivery/skip of uid ${uid}`);
        await sleep(2);
      }
    }
    if (a.op === 'wake') {
      if (app.streamIds.size === 0) return { op: 'noop' };
      // Wake with no arrival: the woken poll must change nothing
      // (no phantom/duplicate delivery — the check invariants cover it).
      app.fake.wake();
      await sleep(10);
      return { op: 'woke' };
    }
    // cancel
    if (app.streamIds.size === 0) return { op: 'noop' };
    app.cancelled = true;
    for (const id of [...app.streamIds]) {
      await send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } });
    }
    app.streamIds.clear();
    const deadline = Date.now() + 3000;
    while (app.events.activeStreamCount() !== 0 && Date.now() < deadline) await sleep(2);
    return { op: 'cancelled' };
  },
  observe: async (app) => ({
    delivered: app.peer
      .filter((m) => m.method === 'notifications/events/event')
      .map((m) => paramsOf(m).eventId as string),
    openStreams: app.events.activeStreamCount(),
  }),
  close: async (app) => {
    for (const id of app.streamIds) {
      await app.clientTransport.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } } as never).catch(() => undefined);
    }
    app.streamIds.clear();
    await app.server.close().catch(() => undefined);
    await app.clientTransport.close().catch(() => undefined);
  },
});

export default test<Act, State, { app: typeof appHost }>({
  id: 'events-stream-lifecycle',
  maxSteps: 10,
  concurrency: 2,
  hosts: { app: appHost },
  state: () => ({ open: false, cursor: null, deliveredIds: [], skippedIds: [] }),
  choices(w): Choice<Act>[] {
    if (!w.state.open) {
      return w.state.cursor ? [choice<Act>({ op: 'reopen' })] : [choice<Act>({ op: 'open' })];
    }
    return [
      choice<Act>({ op: 'addMatching' }, 2),
      choice<Act>({ op: 'addNonMatching' }, 2),
      choice<Act>({ op: 'wake' }),
      choice<Act>({ op: 'cancel' }),
    ];
  },
  act(w, a) {
    w.hosts.app.send(a);
  },
  reply(w, _sent, reply) {
    const r = reply as Reply;
    if (r.op === 'opened') {
      w.state.open = true;
      if (r.cursor) w.state.cursor = r.cursor;
      assert(r.truncated === false, 'open-not-truncated', 'fresh/resumed stream unexpectedly truncated');
    } else if (r.op === 'delivered') {
      assert(r.intended === 'addMatching', 'nonmatching-not-delivered', `${r.eventId} delivered for a non-matching message`);
      assert(!w.state.deliveredIds.includes(r.eventId), 'no-duplicate-delivery', `${r.eventId} delivered twice`);
      assert(!r.dataKeys.includes('body') && !r.dataKeys.includes('html') && !r.dataKeys.includes('text'), 'payload-metadata-only', `payload keys: ${r.dataKeys.join(',')}`);
      w.state.deliveredIds.push(r.eventId);
    } else if (r.op === 'skipped') {
      w.state.skippedIds.push(`email.received:work:INBOX:4242:${r.uid}`);
      assert(r.processedUid >= r.uid, 'watermark-advances-past-skip', `processed ${r.processedUid} < skipped ${r.uid}`);
    } else if (r.op === 'cancelled') {
      w.state.open = false;
    }
    // 'woke' / 'noop': no model state change by construction.
  },
  check(w) {
    const delivered = w.snapshots.app.delivered;
    expect(new Set(delivered).size, 'no-duplicate-delivery').toEqual(delivered.length);
    expect(delivered.every((id) => !w.state.skippedIds.includes(id)), 'nonmatching-not-delivered').toEqual(true);
    expect(w.snapshots.app.openStreams, 'stream-count-matches-state').toEqual(w.state.open ? 1 : 0);
  },
});
