import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer, type McpServer as McpServerType } from '@modelcontextprotocol/sdk/server/mcp.js';
import { describe, expect, it } from 'vitest';
import {
  combineSignals,
  isModernProtocolVersion,
  legacyCapabilities,
  MAX_LISTEN_STREAMS,
  MODERN_PROTOCOL_VERSION,
  ModernProtocolShimError,
  ModernProtocolTransport,
  modernCapabilities,
  registerModernProtocol,
  stampModernResult,
} from '../src/modern-protocol';

type JsonRpc = Record<string, unknown>;

describe('modern predicate (exact match, one predicate everywhere)', () => {
  it('is modern iff the version is exactly 2026-07-28', () => {
    expect(MODERN_PROTOCOL_VERSION).toBe('2026-07-28');
    expect(isModernProtocolVersion('2026-07-28')).toBe(true);
    expect(isModernProtocolVersion('2026-08-01')).toBe(false);
    expect(isModernProtocolVersion('2026-07-28 ')).toBe(false);
    expect(isModernProtocolVersion('2025-11-25')).toBe(false);
    expect(isModernProtocolVersion('')).toBe(false);
    expect(isModernProtocolVersion(undefined)).toBe(false);
    expect(isModernProtocolVersion(null)).toBe(false);
    expect(isModernProtocolVersion(20260728)).toBe(false);
  });
});

describe('stampModernResult / capabilities', () => {
  it('stamps resultType, cache hints and serverInfo only where missing', () => {
    const stamped = stampModernResult('tools/list', { tools: [] }, { name: 'email-mcp', version: '0.1.0' });
    expect(stamped).toMatchObject({
      resultType: 'complete',
      ttlMs: 0,
      cacheScope: 'private',
      _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'email-mcp', version: '0.1.0' } },
    });

    const already = { resultType: 'complete', ttlMs: 5, cacheScope: 'public' };
    expect(stampModernResult('tools/list', already)).toBe(already);

    const nonCacheable = stampModernResult('tools/call', { content: [] });
    expect(nonCacheable).toEqual({ content: [], resultType: 'complete' });
    expect(nonCacheable).not.toHaveProperty('ttlMs');
  });

  it('modernCapabilities offers events with listChanged false and drops legacy handlers', () => {
    const caps = modernCapabilities({
      tools: { listChanged: true },
      extensions: { 'some/old': { setting: 1 } },
      prompts: { listChanged: false },
    });
    expect(caps.tools).toEqual({ listChanged: false });
    expect(caps.extensions).toEqual({ 'io.modelcontextprotocol/events': {} });
    expect(caps.prompts).toEqual({ listChanged: false });
  });

  it('legacyCapabilities strips only the extensions member', () => {
    const caps = legacyCapabilities({ tools: { listChanged: true }, extensions: { x: {} }, logging: {} });
    expect(caps).not.toHaveProperty('extensions');
    expect(caps.tools).toEqual({ listChanged: true });
    expect(caps.logging).toEqual({});
  });
});

describe('combineSignals', () => {
  it('propagates aborts from either source and honours pre-aborted signals', () => {
    const request = new AbortController();
    const extra = new AbortController();
    const combined = combineSignals(request.signal, extra.signal);
    expect(combined.aborted).toBe(false);
    extra.abort();
    expect(combined.aborted).toBe(true);

    const request2 = new AbortController();
    const extra2 = new AbortController();
    const combined2 = combineSignals(request2.signal, extra2.signal);
    request2.abort();
    expect(combined2.aborted).toBe(true);

    const preAborted = new AbortController();
    preAborted.abort();
    expect(combineSignals(new AbortController().signal, preAborted.signal).aborted).toBe(true);
    const preAbortedRequest = new AbortController();
    preAbortedRequest.abort();
    expect(combineSignals(preAbortedRequest.signal, new AbortController().signal).aborted).toBe(true);
  });
});

describe('startup guard', () => {
  it('throws a named ModernProtocolShimError at registration when SDK internals are absent', () => {
    const fakeServer = { server: { setRequestHandler: () => undefined } } as unknown as McpServerType;
    let caught: unknown;
    try {
      registerModernProtocol(fakeServer, { serverInfo: { name: 'email-mcp', version: '0.1.0' } });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ModernProtocolShimError);
    expect((caught as Error).name).toBe('ModernProtocolShimError');
    expect((caught as Error).message).toContain('1.32.2');
  });
});

describe('subscriptions/listen cap', () => {
  it('documents the default cap and rejects beyond it before acknowledging', async () => {
    expect(MAX_LISTEN_STREAMS).toBe(16);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const received: JsonRpc[] = [];
    clientTransport.onmessage = (message) => {
      received.push(message as JsonRpc);
    };
    const server = new McpServer({ name: 'email-mcp', version: '0.1.0' });
    registerModernProtocol(server, {
      serverInfo: { name: 'email-mcp', version: '0.1.0' },
      maxListenStreams: 1,
    });
    await server.connect(new ModernProtocolTransport(serverTransport, { name: 'email-mcp', version: '0.1.0' }));
    await clientTransport.start();
    const sleepMs = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
    const waitFor = async (pred: (m: JsonRpc) => boolean, label: string): Promise<JsonRpc> => {
      const deadline = Date.now() + 4000;
      for (;;) {
        const hit = received.find(pred);
        if (hit) return hit;
        if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
        await sleepMs(2);
      }
    };
    try {
      const ackPromise = waitFor((m) => m.method === 'notifications/subscriptions/acknowledged', 'listen ack');
      await clientTransport.send({
        jsonrpc: '2.0',
        id: 'listen:0',
        method: 'subscriptions/listen',
        params: { notifications: { toolsListChanged: true } },
      } as never);
      await ackPromise;

      const rejectedPromise = waitFor((m) => m.id === 'listen:1' && 'error' in m, 'second listen error');
      await clientTransport.send({
        jsonrpc: '2.0',
        id: 'listen:1',
        method: 'subscriptions/listen',
        params: { notifications: { toolsListChanged: true } },
      } as never);
      const rejected = await rejectedPromise;
      expect((rejected.error as JsonRpc).code).toBe(-32602);
      expect((rejected.error as JsonRpc).message).toContain('Too many concurrent subscriptions/listen');
      // Only the first listen was ever acknowledged.
      expect(received.filter((m) => m.method === 'notifications/subscriptions/acknowledged')).toHaveLength(1);
    } finally {
      await clientTransport
        .send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'listen:0' } } as never)
        .catch(() => undefined);
      await server.close().catch(() => undefined);
      await clientTransport.close().catch(() => undefined);
    }
  });
});
