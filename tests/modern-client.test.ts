/**
 * Integration test with the real modern client:
 * @modelcontextprotocol/client 2.4.0 (the version OpenCode patches) as a
 * devDependency, driving server/discover auto-probe, modern tools/list +
 * tools/call, events/list and a long-lived events/stream over an
 * in-memory transport pair against the production createServer() factory.
 */
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createServer, type ServerMailService } from '../src/server';
import { ModernProtocolTransport } from '../src/modern-protocol';
import type { WatchedMessageMeta } from '../src/mail';

interface ModernClientShape {
  connect(transport: unknown, options?: unknown): Promise<void>;
  close(): Promise<void>;
  getProtocolEra(): string;
  getNegotiatedProtocolVersion(): string;
  getDiscoverResult(): Record<string, unknown> | undefined;
  listTools(): Promise<{ tools: Array<{ name: string }> }>;
  callTool(args: { name: string; arguments?: Record<string, unknown> }): Promise<{
    isError?: boolean;
    content?: Array<{ type?: string; text?: string }>;
  }>;
  request(request: unknown, schema: unknown, options?: unknown): Promise<Record<string, unknown>>;
  setNotificationHandler(method: string, schema: unknown, handler: (params: Record<string, unknown>) => void): void;
}

const sleepMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

class StubMail {
  uidValidity = 4242;
  uidNext = 2;
  messages: WatchedMessageMeta[] = [
    { uid: 1, subject: 'seed', from: ['alice@example.com'], date: '2026-02-19T15:30:00.000Z', flags: [], messageId: '<seed@x>' },
  ];
  accounts(): string[] {
    return ['work'];
  }
  sanitize(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
  async watchSnapshot(): Promise<{ uidValidity: number; uidNext: number }> {
    return { uidValidity: this.uidValidity, uidNext: this.uidNext };
  }
  async listMailSince(_a: string, _m: string, afterUid: number, limit = 50) {
    const matched = this.messages.filter((m) => m.uid > afterUid).sort((x, y) => x.uid - y.uid);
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
}

describe('real @modelcontextprotocol/client 2.4.0 (modern era)', () => {
  it(
    'auto-probes server/discover, lists/calls tools, lists events and streams one event',
    async () => {
      const fake = new StubMail();
      const { server, events } = createServer({
        service: fake as unknown as ServerMailService,
        events: { pollIntervalMs: 10, heartbeatMs: 40, minHeartbeatMs: 10, maxHeartbeatMs: 60_000, maxBackoffMs: 100 },
      });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(
        new ModernProtocolTransport(serverTransport as unknown as Transport, { name: 'email-mcp', version: '0.1.0' }),
      );

      const seen: Array<[string, Record<string, unknown>]> = [];
      const record = (kind: string) => (params: Record<string, unknown>): void => {
        seen.push([kind, params]);
      };
      const client = new Client(
        { name: 'modern-client-probe', version: '1.0.0' },
        {
          capabilities: { extensions: { 'io.modelcontextprotocol/events': {} } },
          versionNegotiation: { mode: 'auto', probe: { timeoutMs: 5000 } },
        },
      ) as unknown as ModernClientShape;
      const sub = z.looseObject({ 'io.modelcontextprotocol/subscriptionId': z.union([z.string(), z.number()]) });
      // client 2.4 setNotificationHandler takes { params: schema } (probe shape).
      client.setNotificationHandler(
        'notifications/events/active',
        { params: z.looseObject({ cursor: z.union([z.string(), z.null()]).optional(), truncated: z.boolean().optional(), heartbeatMs: z.number(), _meta: sub }) },
        record('active'),
      );
      client.setNotificationHandler(
        'notifications/events/event',
        {
          params: z.looseObject({
            eventId: z.string(),
            name: z.string(),
            timestamp: z.string(),
            data: z.record(z.string(), z.unknown()),
            cursor: z.union([z.string(), z.null()]).optional(),
            _meta: sub,
          }),
        },
        record('event'),
      );
      client.setNotificationHandler(
        'notifications/events/heartbeat',
        { params: z.looseObject({ cursor: z.union([z.string(), z.null()]).optional(), _meta: sub }) },
        record('heartbeat'),
      );
      client.setNotificationHandler(
        'notifications/events/error',
        { params: z.looseObject({ error: z.looseObject({ code: z.number(), message: z.string() }), _meta: sub }) },
        record('error'),
      );

      const waitSeen = async (kind: string): Promise<Record<string, unknown>> => {
        const deadline = Date.now() + 8000;
        for (;;) {
          const hit = seen.find(([k]) => k === kind);
          if (hit) return hit[1];
          if (Date.now() > deadline) throw new Error(`timeout waiting for ${kind}; seen=${JSON.stringify(seen.map(([k]) => k))}`);
          await sleepMs(5);
        }
      };

      try {
        await client.connect(clientTransport, { timeout: 10000 });
        expect(client.getProtocolEra()).toBe('modern');
        expect(client.getNegotiatedProtocolVersion()).toBe('2026-07-28');
        const discover = client.getDiscoverResult() as Record<string, unknown>;
        expect(discover.supportedVersions).toEqual(['2026-07-28']);
        expect(discover.resultType).toBe('complete');

        const { tools } = await client.listTools();
        const names = tools.map((t) => t.name);
        expect(names).toContain('list_accounts');
        expect(names).toContain('search_messages');

        const call = await client.callTool({ name: 'list_accounts', arguments: {} });
        expect(call.isError).not.toBe(true);
        expect(JSON.stringify(call.content ?? [])).toContain('work');

        const eventsList = await client.request(
          { method: 'events/list', params: {} },
          z.looseObject({ events: z.array(z.looseObject({ name: z.string() })) }),
        );
        const listed = eventsList.events as Array<{ name: string }>;
        expect(listed.map((e) => e.name)).toEqual(['email.received']);

        // Invalid stream subscription fails immediately with -32602.
        const invalid = await client
          .request(
            { method: 'events/stream', params: { name: 'email.received', arguments: { account: 'nope' } } },
            z.looseObject({}),
          )
          .catch((e: unknown) => e);
        expect((invalid as { code?: unknown }).code).toBe(-32602);

        // Valid long-lived stream: active, one pushed event, abort ends it.
        const abort = new AbortController();
        const streamOutcome = client
          .request(
            {
              method: 'events/stream',
              params: { name: 'email.received', arguments: { account: 'work' }, cursor: null, heartbeatMs: 50 },
            },
            z.looseObject({ resultType: z.string().optional() }),
            { signal: abort.signal, timeout: 30000 },
          )
          .then(() => 'resolved')
          .catch((e: unknown) => `rejected:${(e as { code?: unknown; message?: unknown }).code ?? ''}:${(e as { message?: unknown }).message ?? e}`);
        const active = await waitSeen('active');
        expect(active.truncated).toBe(false);

        fake.add({
          uid: 2,
          subject: 'Modern fresh',
          from: ['carol@example.com'],
          date: '2026-02-19T16:00:00.000Z',
          flags: [],
          messageId: '<modern2@x>',
        });
        const event = await waitSeen('event');
        expect(event.eventId).toBe('email.received:work:INBOX:4242:2');
        expect(event.data).toMatchObject({ account: 'work', mailbox: 'INBOX', uid: 2, from: 'carol@example.com' });

        abort.abort();
        // The request settles (rejected with the abort) — bounded wait.
        await Promise.race([
          streamOutcome,
          sleepMs(5000).then(() => {
            throw new Error('stream did not settle after abort');
          }),
        ]);
        const deadline = Date.now() + 3000;
        while (events.activeStreamCount() !== 0 && Date.now() < deadline) await sleepMs(5);
        expect(events.activeStreamCount()).toBe(0);
      } finally {
        await client.close().catch(() => undefined);
        await server.close().catch(() => undefined);
      }
    },
    20_000,
  );
});
