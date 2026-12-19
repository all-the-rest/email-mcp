/**
 * HTTP transport tests: the real @modelcontextprotocol/client 2.4.0 over
 * Streamable HTTP against startHttpServer on an ephemeral port, a fake mail
 * service, and raw fetch for the auth/health/routing edges.
 */
import { PassThrough } from 'node:stream';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ConfigError } from '../src/config';
import {
  DEFAULT_MAX_BODY_BYTES,
  loadHttpConfig,
  resolveTransportMode,
  startHttpServer,
  tokenMatches,
  type HttpServerHandle,
  type HttpServerOptions,
} from '../src/http';
import type { WatchedMessageMeta } from '../src/mail';
import { ModernProtocolTransport } from '../src/modern-protocol';
import { createServer, SERVER_NAME, SERVER_VERSION, type ServerMailService } from '../src/server';

const TOKEN = 'test-token-0123456789abcdef';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, what = 'condition', timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${what}`);
    await sleep(5);
  }
}

class FakeMail {
  uidValidity = 4242;
  uidNext = 1;
  messages: WatchedMessageMeta[] = [];
  watchCalls: Array<{ account: string; mailbox: string }> = [];
  unwatchCalls: Array<{ account: string; mailbox: string }> = [];
  private readonly watchers = new Map<string, Set<() => void>>();

  accounts(): string[] {
    return ['work'];
  }

  sanitize(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  async listFolders(account: string): Promise<Array<{ path: string; name: string; delimiter: string; flags: string[]; specialUse: string | null }>> {
    if (account !== 'work') throw new Error(`unknown account ${account}`);
    return [
      { path: 'INBOX', name: 'INBOX', delimiter: '/', flags: [], specialUse: null },
      { path: 'Sent', name: 'Sent', delimiter: '/', flags: [], specialUse: '\\Sent' },
    ];
  }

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

  async watchSnapshot(): Promise<{ uidValidity: number; uidNext: number }> {
    return { uidValidity: this.uidValidity, uidNext: this.uidNext };
  }

  async listMailSince(
    _account: string,
    _mailbox: string,
    afterUid: number,
    limit = 50,
  ): Promise<{ uidValidity: number; uidNext: number; messages: WatchedMessageMeta[]; hasMore: boolean; scannedThrough: number | null }> {
    const matched = this.messages.filter((meta) => meta.uid > afterUid).sort((a, b) => a.uid - b.uid);
    const peeked = matched.length > limit;
    return {
      uidValidity: this.uidValidity,
      uidNext: this.uidNext,
      messages: matched.slice(0, limit),
      hasMore: peeked,
      scannedThrough: peeked ? null : Math.max(0, this.uidNext - 1),
    };
  }

  add(meta: WatchedMessageMeta): void {
    this.messages.push(meta);
    this.uidNext = Math.max(this.uidNext, meta.uid + 1);
  }
}

const handles: HttpServerHandle[] = [];
const clients: Client[] = [];

async function startTestServer(overrides: Partial<HttpServerOptions> = {}): Promise<{ fake: FakeMail; handle: HttpServerHandle }> {
  const fake = new FakeMail();
  const handle = await startHttpServer({
    service: fake as unknown as ServerMailService,
    token: TOKEN,
    host: '127.0.0.1',
    port: 0,
    sessionIdleTimeoutMs: 60_000,
    events: { pollIntervalMs: 10, heartbeatMs: 30, minHeartbeatMs: 10, maxHeartbeatMs: 1000, maxBackoffMs: 100 },
    ...overrides,
  });
  handles.push(handle);
  return { fake, handle };
}

async function connectClient(url: string): Promise<{ client: Client; transport: StreamableHTTPClientTransport }> {
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    authProvider: { token: async () => TOKEN },
  });
  const client = new Client({ name: 'email-mcp-http-test', version: '1.0.0' });
  clients.push(client);
  await client.connect(transport, { timeout: 10_000 });
  return { client, transport };
}

const initializeBody = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'raw-http', version: '1.0.0' },
  },
};

const jsonHeaders = (authorization?: string): Record<string, string> => ({
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
  ...(authorization === undefined ? {} : { authorization }),
});

afterEach(async () => {
  for (const client of clients.splice(0)) {
    await client.close().catch(() => undefined);
  }
  for (const handle of handles.splice(0)) {
    await handle.close().catch(() => undefined);
  }
});

describe('HTTP transport', () => {
  it('initializes a stateful session and serves tools/list + tools/call', async () => {
    const { handle } = await startTestServer();
    const { client } = await connectClient(handle.url);

    expect(handle.sessionCount()).toBe(1);

    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name);
    expect(names).toContain('list_accounts');
    expect(names).toContain('list_mailboxes');
    expect(names).toContain('get_message_metadata');
    expect(names).toContain('get_attachments');

    const accounts = await client.callTool({ name: 'list_accounts', arguments: {} });
    expect(accounts.isError).not.toBe(true);
    expect(JSON.stringify(accounts.content ?? [])).toContain('work');

    const folders = await client.callTool({ name: 'list_mailboxes', arguments: { account: 'work' } });
    expect(folders.isError).not.toBe(true);
    expect(JSON.stringify(folders.content ?? [])).toContain('INBOX');
  });

  it('serves a modern-era client without creating a session (stateless one-shot path)', async () => {
    const { handle } = await startTestServer();
    const transport = new StreamableHTTPClientTransport(new URL(handle.url), {
      authProvider: { token: async () => TOKEN },
    });
    const client = new Client(
      { name: 'email-mcp-http-modern', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto', probe: { timeoutMs: 5000 } } },
    );
    clients.push(client);
    await client.connect(transport, { timeout: 10_000 });

    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toContain('list_accounts');
    const call = await client.callTool({ name: 'list_accounts', arguments: {} });
    expect(JSON.stringify(call.content ?? [])).toContain('work');
    // The modern era never sends initialize, so no stateful session exists.
    expect(handle.sessionCount()).toBe(0);
  });

  it('streams events for a modern-era client without a session and releases the watcher on abort', async () => {
    const { fake, handle } = await startTestServer();
    const transport = new StreamableHTTPClientTransport(new URL(handle.url), {
      authProvider: { token: async () => TOKEN },
    });
    const client = new Client(
      { name: 'email-mcp-http-modern-events', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto', probe: { timeoutMs: 5000 } } },
    );
    clients.push(client);
    await client.connect(transport, { timeout: 10_000 });

    const seen: Array<[string, Record<string, unknown>]> = [];
    client.setNotificationHandler(
      'notifications/events/active',
      { params: z.looseObject({ heartbeatMs: z.number().optional(), _meta: z.record(z.string(), z.unknown()).optional() }) },
      (params) => seen.push(['active', params]),
    );
    client.setNotificationHandler(
      'notifications/events/event',
      { params: z.looseObject({ data: z.record(z.string(), z.unknown()) }) },
      (params) => seen.push(['event', params]),
    );

    const abort = new AbortController();
    const outcome = client
      .request(
        { method: 'events/stream', params: { name: 'email.received', arguments: { account: 'work' }, cursor: null } },
        z.looseObject({}),
        { signal: abort.signal, timeout: 30_000 },
      )
      .then(() => 'resolved')
      .catch(() => 'aborted');

    try {
      await waitFor(() => seen.some(([kind]) => kind === 'active'), 'active notification');
      await waitFor(() => fake.watchCalls.length === 1, 'watcher acquisition');
      fake.add({
        uid: 2,
        subject: 'Modern event',
        from: ['dana@example.com'],
        date: '2026-02-19T17:00:00.000Z',
        flags: [],
        messageId: '<modern-event@x>',
      });
      await waitFor(() => seen.some(([kind]) => kind === 'event'), 'event notification');
      const event = seen.find(([kind]) => kind === 'event')?.[1];
      expect(event?.data).toMatchObject({ account: 'work', uid: 2, from: 'dana@example.com' });
      expect(handle.sessionCount()).toBe(0);

      abort.abort();
      await waitFor(() => fake.unwatchCalls.length > 0, 'watcher release after abort');
      await Promise.race([
        outcome,
        sleep(5000).then(() => {
          throw new Error('events/stream did not settle after abort');
        }),
      ]);
    } finally {
      abort.abort();
    }
  }, 20_000);

  it('rejects missing/incorrect bearer credentials with an empty 401', async () => {
    const { handle } = await startTestServer();
    const cases: Array<string | undefined> = [
      undefined,
      'Bearer wrong-token',
      `Basic ${Buffer.from('user:pass').toString('base64')}`,
      `Bearer ${'x'.repeat(TOKEN.length)}`,
    ];
    for (const authorization of cases) {
      const response = await fetch(handle.url, {
        method: 'POST',
        headers: jsonHeaders(authorization),
        body: JSON.stringify(initializeBody),
      });
      expect(response.status, `authorization: ${String(authorization)}`).toBe(401);
      expect(await response.text()).toBe('');
      expect(response.headers.get('www-authenticate')).toBeNull();
      for (const [name, value] of response.headers) {
        expect(value, `header ${name}`).not.toContain(TOKEN);
      }
    }
    expect(handle.sessionCount()).toBe(0);
  });

  it('serves GET /healthz without auth, 405 for other methods, and 404 elsewhere', async () => {
    const { handle } = await startTestServer();
    const health = await fetch(new URL('/healthz', handle.url));
    expect(health.status).toBe(200);
    expect(health.headers.get('content-type')).toContain('application/json');
    expect(await health.text()).toBe('{"status":"ok"}');
    for (const [name, value] of health.headers) {
      expect(value, `header ${name}`).not.toContain(TOKEN);
    }

    const post = await fetch(new URL('/healthz', handle.url), { method: 'POST' });
    expect(post.status).toBe(405);

    const unknown = await fetch(new URL('/not-the-mcp-path', handle.url));
    expect(unknown.status).toBe(404);
    expect(await unknown.text()).toBe('');
  });

  it('rejects invalid JSON with 400 and oversized bodies with 413', async () => {
    const { handle } = await startTestServer({ maxBodyBytes: 64 });
    const headers = jsonHeaders(`Bearer ${TOKEN}`);

    const invalid = await fetch(handle.url, { method: 'POST', headers, body: '{not json' });
    expect(invalid.status).toBe(400);

    const oversized = await fetch(handle.url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...initializeBody, padding: 'x'.repeat(200) }),
    });
    expect(oversized.status).toBe(413);
  });

  it('answers unknown session ids with 404 and session-less GET/DELETE with 400', async () => {
    const { handle } = await startTestServer();

    const unknownSession = await fetch(handle.url, {
      method: 'POST',
      headers: { ...jsonHeaders(`Bearer ${TOKEN}`), 'mcp-session-id': 'does-not-exist' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list' }),
    });
    expect(unknownSession.status).toBe(404);

    const get = await fetch(handle.url, { headers: { authorization: `Bearer ${TOKEN}`, accept: 'text/event-stream' } });
    expect(get.status).toBe(400);

    const del = await fetch(handle.url, { method: 'DELETE', headers: { authorization: `Bearer ${TOKEN}` } });
    expect(del.status).toBe(400);
  });

  it('streams events over an HTTP session and releases the watcher on abort', async () => {
    const { fake, handle } = await startTestServer();
    const { client } = await connectClient(handle.url);

    const seen: Array<[string, Record<string, unknown>]> = [];
    const record = (kind: string) => (params: Record<string, unknown>): void => {
      seen.push([kind, params]);
    };
    const sub = z.looseObject({ 'io.modelcontextprotocol/subscriptionId': z.union([z.string(), z.number()]) });
    client.setNotificationHandler(
      'notifications/events/active',
      {
        params: z.looseObject({
          cursor: z.union([z.string(), z.null()]).optional(),
          truncated: z.boolean().optional(),
          heartbeatMs: z.number(),
          _meta: sub,
        }),
      },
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

    const waitSeen = async (kind: string): Promise<Record<string, unknown>> => {
      const deadline = Date.now() + 8000;
      for (;;) {
        const hit = seen.find(([seenKind]) => seenKind === kind);
        if (hit) return hit[1];
        if (Date.now() > deadline) {
          throw new Error(`timeout waiting for ${kind}; seen=${JSON.stringify(seen.map(([k]) => k))}`);
        }
        await sleep(5);
      }
    };

    const abort = new AbortController();
    const outcome = client
      .request(
        {
          method: 'events/stream',
          params: { name: 'email.received', arguments: { account: 'work' }, cursor: null, heartbeatMs: 50 },
        },
        z.looseObject({ resultType: z.string().optional() }),
        { signal: abort.signal, timeout: 30_000 },
      )
      .then(() => 'resolved')
      .catch(() => 'aborted');

    try {
      const active = await waitSeen('active');
      expect(active.truncated).toBe(false);
      await waitFor(() => fake.watchCalls.length === 1, 'watcher acquisition');
      expect(fake.watchCalls).toEqual([{ account: 'work', mailbox: 'INBOX' }]);

      fake.add({
        uid: 2,
        subject: 'Fresh mail',
        from: ['carol@example.com'],
        date: '2026-02-19T16:00:00.000Z',
        flags: [],
        messageId: '<fresh@x>',
      });
      const event = await waitSeen('event');
      expect(event.eventId).toBe('email.received:work:INBOX:4242:2');
      expect(event.data).toMatchObject({
        account: 'work',
        mailbox: 'INBOX',
        uid: 2,
        from: 'carol@example.com',
        subject: 'Fresh mail',
        receivedAt: '2026-02-19T16:00:00.000Z',
      });

      await waitSeen('heartbeat');

      abort.abort();
      await Promise.race([
        outcome,
        sleep(5000).then(() => {
          throw new Error('events/stream did not settle after abort');
        }),
      ]);
      await waitFor(() => fake.unwatchCalls.length > 0, 'watcher release after abort');
    } finally {
      abort.abort();
    }
  }, 20_000);

  it('terminates a session on DELETE and releases event watchers', async () => {
    const { fake, handle } = await startTestServer();
    const { client, transport } = await connectClient(handle.url);

    const active = new Promise<void>((resolve) => {
      client.setNotificationHandler(
        'notifications/events/active',
        { params: z.looseObject({ heartbeatMs: z.number().optional(), _meta: z.record(z.string(), z.unknown()).optional() }) },
        () => resolve(),
      );
    });
    const abort = new AbortController();
    const outcome = client
      .request(
        { method: 'events/stream', params: { name: 'email.received', arguments: { account: 'work' }, cursor: null } },
        z.looseObject({ resultType: z.string().optional() }),
        { signal: abort.signal, timeout: 30_000 },
      )
      .catch(() => 'aborted');

    try {
      await active;
      await waitFor(() => fake.watchCalls.length === 1, 'watcher acquisition');
      expect(handle.sessionCount()).toBe(1);

      await transport.terminateSession();
      await waitFor(() => handle.sessionCount() === 0, 'session removal');
      await waitFor(() => fake.unwatchCalls.length > 0, 'watcher release');
    } finally {
      abort.abort();
      await outcome;
    }
  }, 20_000);

  it('close() tears down an open events/stream session and releases the watcher', async () => {
    const { fake, handle } = await startTestServer();
    const { client } = await connectClient(handle.url);

    const active = new Promise<void>((resolve) => {
      client.setNotificationHandler(
        'notifications/events/active',
        { params: z.looseObject({ heartbeatMs: z.number().optional(), _meta: z.record(z.string(), z.unknown()).optional() }) },
        () => resolve(),
      );
    });
    const abort = new AbortController();
    const outcome = client
      .request(
        { method: 'events/stream', params: { name: 'email.received', arguments: { account: 'work' }, cursor: null } },
        z.looseObject({ resultType: z.string().optional() }),
        { signal: abort.signal, timeout: 30_000 },
      )
      .catch(() => 'aborted');

    try {
      await active;
      await waitFor(() => fake.watchCalls.length === 1, 'watcher acquisition');
      expect(handle.sessionCount()).toBe(1);

      await handle.close();
      expect(handle.sessionCount()).toBe(0);
      await waitFor(() => fake.unwatchCalls.length > 0, 'watcher release after close');
    } finally {
      abort.abort();
      await outcome;
    }
  }, 20_000);

  it('cleans up a session after the idle timeout', async () => {
    const { handle } = await startTestServer({ sessionIdleTimeoutMs: 150 });
    const response = await fetch(handle.url, {
      method: 'POST',
      headers: jsonHeaders(`Bearer ${TOKEN}`),
      body: JSON.stringify(initializeBody),
    });
    expect(response.status).toBe(200);
    await response.text();
    await waitFor(() => handle.sessionCount() === 1, 'session creation');
    await waitFor(() => handle.sessionCount() === 0, 'idle session removal', 5000);
  });

  it('never writes the bearer token to stderr', async () => {
    const written: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(((...args: Parameters<typeof original>) => {
      written.push(String(args[0]));
      return original(...args);
    }) as typeof process.stderr.write);
    try {
      const { handle } = await startTestServer({ debug: true });
      await fetch(handle.url, {
        method: 'POST',
        headers: jsonHeaders('Bearer wrong-token'),
        body: JSON.stringify(initializeBody),
      });
      await fetch(handle.url, {
        method: 'POST',
        headers: jsonHeaders(`Bearer ${TOKEN}`),
        body: JSON.stringify(initializeBody),
      });
      const health = await fetch(new URL('/healthz', handle.url));
      await health.text();
    } finally {
      spy.mockRestore();
    }
    expect(written.join('')).not.toContain(TOKEN);
  });
});

describe('transport mode and HTTP config', () => {
  it('defaults to stdio and rejects unknown transport values', () => {
    expect(resolveTransportMode({})).toBe('stdio');
    expect(resolveTransportMode({ EMAIL_MCP_TRANSPORT: '' })).toBe('stdio');
    expect(resolveTransportMode({ EMAIL_MCP_TRANSPORT: 'stdio' })).toBe('stdio');
    expect(resolveTransportMode({ EMAIL_MCP_TRANSPORT: 'http' })).toBe('http');
    expect(() => resolveTransportMode({ EMAIL_MCP_TRANSPORT: 'carrier-pigeon' })).toThrow(ConfigError);
    expect(() => resolveTransportMode({ EMAIL_MCP_TRANSPORT: 'carrier-pigeon' })).toThrow(/EMAIL_MCP_TRANSPORT/);
  });

  it('loads HTTP settings from the environment with defaults and validation', () => {
    const base = { EMAIL_MCP_HTTP_PORT: '8080', EMAIL_MCP_HTTP_TOKEN: 'secret-token' };
    expect(loadHttpConfig(base)).toEqual({
      host: '127.0.0.1',
      port: 8080,
      path: '/mcp',
      token: 'secret-token',
      sessionIdleTimeoutMs: 1_800_000,
      maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
    });
    expect(DEFAULT_MAX_BODY_BYTES).toBe(16 * 1024 * 1024);
    expect(
      loadHttpConfig({
        ...base,
        EMAIL_MCP_HTTP_HOST: '0.0.0.0',
        EMAIL_MCP_HTTP_PATH: '/rpc',
        EMAIL_MCP_HTTP_SESSION_TIMEOUT_MS: '5000',
        EMAIL_MCP_HTTP_MAX_BODY_BYTES: '1048576',
      }),
    ).toMatchObject({ host: '0.0.0.0', path: '/rpc', sessionIdleTimeoutMs: 5000, maxBodyBytes: 1_048_576 });

    expect(() => loadHttpConfig({ EMAIL_MCP_HTTP_TOKEN: 'x' })).toThrow(/EMAIL_MCP_HTTP_PORT/);
    expect(() => loadHttpConfig({ EMAIL_MCP_HTTP_PORT: '8080' })).toThrow(/EMAIL_MCP_HTTP_TOKEN/);
    expect(() => loadHttpConfig({ ...base, EMAIL_MCP_HTTP_PORT: '0' })).toThrow(/EMAIL_MCP_HTTP_PORT/);
    expect(() => loadHttpConfig({ ...base, EMAIL_MCP_HTTP_PORT: '70000' })).toThrow(/EMAIL_MCP_HTTP_PORT/);
    expect(() => loadHttpConfig({ ...base, EMAIL_MCP_HTTP_PORT: '12.5' })).toThrow(/EMAIL_MCP_HTTP_PORT/);
    expect(() => loadHttpConfig({ ...base, EMAIL_MCP_HTTP_PATH: 'mcp' })).toThrow(/EMAIL_MCP_HTTP_PATH/);
    expect(() => loadHttpConfig({ ...base, EMAIL_MCP_HTTP_PATH: '/mcp?x=1' })).toThrow(/EMAIL_MCP_HTTP_PATH/);
    expect(() => loadHttpConfig({ ...base, EMAIL_MCP_HTTP_PATH: '/mcp#frag' })).toThrow(/EMAIL_MCP_HTTP_PATH/);
    expect(() => loadHttpConfig({ ...base, EMAIL_MCP_HTTP_PATH: '/mcp path' })).toThrow(/EMAIL_MCP_HTTP_PATH/);
    expect(() => loadHttpConfig({ ...base, EMAIL_MCP_HTTP_PATH: '/mcp\n/x' })).toThrow(/EMAIL_MCP_HTTP_PATH/);
    expect(() => loadHttpConfig({ ...base, EMAIL_MCP_HTTP_PATH: '/healthz' })).toThrow(/EMAIL_MCP_HTTP_PATH/);

    expect(() => loadHttpConfig({ ...base, EMAIL_MCP_HTTP_SESSION_TIMEOUT_MS: '0' })).toThrow(
      /EMAIL_MCP_HTTP_SESSION_TIMEOUT_MS/,
    );
    expect(() => loadHttpConfig({ ...base, EMAIL_MCP_HTTP_SESSION_TIMEOUT_MS: 'abc' })).toThrow(
      /EMAIL_MCP_HTTP_SESSION_TIMEOUT_MS/,
    );
    // Node's setTimeout limit is the upper bound.
    expect(loadHttpConfig({ ...base, EMAIL_MCP_HTTP_SESSION_TIMEOUT_MS: '2147483647' }).sessionIdleTimeoutMs).toBe(
      2_147_483_647,
    );
    expect(() =>
      loadHttpConfig({ ...base, EMAIL_MCP_HTTP_SESSION_TIMEOUT_MS: '2147483648' }),
    ).toThrow(/EMAIL_MCP_HTTP_SESSION_TIMEOUT_MS/);

    expect(() => loadHttpConfig({ ...base, EMAIL_MCP_HTTP_MAX_BODY_BYTES: '0' })).toThrow(
      /EMAIL_MCP_HTTP_MAX_BODY_BYTES/,
    );
    expect(() => loadHttpConfig({ ...base, EMAIL_MCP_HTTP_MAX_BODY_BYTES: 'nope' })).toThrow(
      /EMAIL_MCP_HTTP_MAX_BODY_BYTES/,
    );

    // A token with whitespace/control characters could never match the
    // presented Bearer form; it is rejected without echoing the value.
    for (const badToken of [' secret', 'secret ', 'sec ret', 'sec\tret', 'sec\nret']) {
      expect(() => loadHttpConfig({ ...base, EMAIL_MCP_HTTP_TOKEN: badToken })).toThrow(
        /EMAIL_MCP_HTTP_TOKEN/,
      );
      try {
        loadHttpConfig({ ...base, EMAIL_MCP_HTTP_TOKEN: badToken });
      } catch (error) {
        expect(String(error)).not.toContain('secret');
      }
    }

    // Error messages name the variable but never echo the token.
    try {
      loadHttpConfig({ EMAIL_MCP_HTTP_PORT: '8080', EMAIL_MCP_HTTP_TOKEN: 'super-secret' , EMAIL_MCP_HTTP_SESSION_TIMEOUT_MS: 'nope' });
    } catch (error) {
      expect(String(error)).not.toContain('super-secret');
    }
  });

  it('rejects an invalid programmatic sessionIdleTimeoutMs instead of disabling the timer', async () => {
    const fake = new FakeMail();
    for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 3_000_000_000]) {
      await expect(
        startHttpServer({
          service: fake as unknown as ServerMailService,
          token: TOKEN,
          port: 0,
          sessionIdleTimeoutMs: invalid,
        }),
      ).rejects.toThrow(/sessionIdleTimeoutMs/);
    }
  });

  it('matches only Bearer tokens, case-insensitively on the scheme, in constant time', () => {
    expect(tokenMatches(`Bearer ${TOKEN}`, TOKEN)).toBe(true);
    expect(tokenMatches(`bearer ${TOKEN}`, TOKEN)).toBe(true);
    expect(tokenMatches(`BEARER   ${TOKEN}`, TOKEN)).toBe(true);
    expect(tokenMatches(undefined, TOKEN)).toBe(false);
    expect(tokenMatches('', TOKEN)).toBe(false);
    expect(tokenMatches(TOKEN, TOKEN)).toBe(false);
    expect(tokenMatches(`Basic ${TOKEN}`, TOKEN)).toBe(false);
    expect(tokenMatches('Bearer ', TOKEN)).toBe(false);
    expect(tokenMatches('Bearer wrong', TOKEN)).toBe(false);
    expect(tokenMatches(`Bearer ${'x'.repeat(TOKEN.length)}`, TOKEN)).toBe(false);
  });
});

describe('stdio transport regression', () => {
  it('still speaks MCP over stdio streams', async () => {
    const fake = new FakeMail();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const { server } = createServer({ service: fake as unknown as ServerMailService });
    await server.connect(
      new ModernProtocolTransport(new StdioServerTransport(stdin, stdout), {
        name: SERVER_NAME,
        version: SERVER_VERSION,
      }),
    );

    const received: Array<Record<string, unknown>> = [];
    let buffer = '';
    stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line.length > 0) received.push(JSON.parse(line) as Record<string, unknown>);
        newline = buffer.indexOf('\n');
      }
    });
    const nextMessage = async (id: number): Promise<Record<string, unknown>> => {
      const deadline = Date.now() + 5000;
      for (;;) {
        const hit = received.find((message) => message.id === id);
        if (hit) return hit;
        if (Date.now() > deadline) throw new Error(`timeout waiting for stdio response id ${id}`);
        await sleep(5);
      }
    };

    const write = (message: Record<string, unknown>): void => {
      stdin.write(`${JSON.stringify(message)}\n`);
    };

    try {
      write({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'stdio-test', version: '1.0.0' } },
      });
      const init = await nextMessage(1);
      const initResult = init.result as Record<string, unknown>;
      expect((initResult.serverInfo as Record<string, unknown>).name).toBe(SERVER_NAME);
      expect(initResult.protocolVersion).toBe('2025-11-25');

      write({ jsonrpc: '2.0', method: 'notifications/initialized' });
      write({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
      const list = await nextMessage(2);
      const tools = (list.result as { tools: Array<{ name: string }> }).tools;
      expect(tools.map((tool) => tool.name)).toContain('list_accounts');
    } finally {
      await server.close().catch(() => undefined);
    }
  }, 15_000);
});
