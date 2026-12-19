/**
 * Tool-result budget regression tests: a real McpServer with the production
 * registerTools wiring is driven through an in-memory MCP client. A fake
 * service returns oversized values and the client must receive a small
 * isError result instead of the payload (the SDK's default read buffer is
 * 10 MiB, so an 8 MiB+ result could otherwise kill the connection).
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, describe, expect, it } from 'vitest';
import type { AttachmentsResult, ListFoldersResult, MessageSourceResult } from '../src/mail';
import { MAX_TOOL_RESULT_BYTES, registerTools, type ToolMailService } from '../src/tools';

const open: Array<{ client: Client; server: McpServer }> = [];

afterEach(async () => {
  for (const { client, server } of open.splice(0)) {
    await client.close().catch(() => undefined);
    await server.close().catch(() => undefined);
  }
});

const sanitize = (error: unknown): string => (error instanceof Error ? error.message : String(error));

async function connectTools(service: Partial<ToolMailService>): Promise<Client> {
  const server = new McpServer({ name: 'tools-test', version: '0.0.0' });
  registerTools(server, service as unknown as ToolMailService);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'tools-test-client', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  open.push({ client, server });
  return client;
}

function textOf(result: Awaited<ReturnType<Client['callTool']>>): string {
  const content = (result.content ?? []) as Array<{ type: string; text?: string }>;
  return content.map((entry) => entry.text ?? '').join('');
}

/**
 * Byte length of the JSON-RPC response the SDK actually writes for a tool
 * result, using a realistic UUID request id. content[].text is escaped a
 * second time there, so inner JSON sizes understate the wire size (the
 * regression this suite guards).
 */
function wireBytes(result: unknown): number {
  return Buffer.byteLength(
    JSON.stringify({ jsonrpc: '2.0', id: '00000000-0000-4000-8000-000000000000', result }),
    'utf8',
  );
}

describe('tool result budget', () => {
  it('turns an oversized list_mailboxes result into a small isError result and keeps the connection alive', async () => {
    const huge = 'x'.repeat(MAX_TOOL_RESULT_BYTES + 1024);
    const folders = [
      { path: 'INBOX', name: 'INBOX', delimiter: '/', flags: [], specialUse: null, padding: huge },
    ] as unknown as ListFoldersResult;
    const client = await connectTools({
      accounts: () => ['work'],
      sanitize,
      listFolders: async () => folders,
    });

    const result = await client.callTool({ name: 'list_mailboxes', arguments: { account: 'work' } });
    expect(result.isError).toBe(true);
    const text = textOf(result);
    expect(text).toContain('Result too large');
    expect(text).toContain(`limit ${MAX_TOOL_RESULT_BYTES}`);
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThan(1024);
    expect(text).not.toContain(huge.slice(0, 64));
    expect(wireBytes(result)).toBeLessThanOrEqual(MAX_TOOL_RESULT_BYTES);

    // The connection is still usable after the rejected payload.
    const accounts = await client.callTool({ name: 'list_accounts', arguments: {} });
    expect(accounts.isError).not.toBe(true);
    expect(textOf(accounts)).toContain('work');
  });

  it('bounds an oversized get_attachments result the same way', async () => {
    const oversized: AttachmentsResult = {
      account: 'work',
      mailbox: 'INBOX',
      uid: 7,
      attachments: [
        {
          index: 0,
          filename: 'big.bin',
          contentType: 'application/octet-stream',
          size: MAX_TOOL_RESULT_BYTES + 1024,
          contentId: null,
          contentBase64: 'A'.repeat(MAX_TOOL_RESULT_BYTES + 1024),
          truncated: false,
        },
      ],
      nextIndex: null,
      returnedBytes: MAX_TOOL_RESULT_BYTES + 1024,
    };
    const client = await connectTools({
      accounts: () => ['work'],
      sanitize,
      getAttachments: async () => oversized,
    });

    const result = await client.callTool({
      name: 'get_attachments',
      arguments: { account: 'work', mailbox: 'INBOX', uid: 7, ids: [0] },
    });
    expect(result.isError).toBe(true);
    const text = textOf(result);
    expect(text).toContain('Result too large');
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThan(1024);
    expect(text).not.toContain('AAAA');
    expect(wireBytes(result)).toBeLessThanOrEqual(MAX_TOOL_RESULT_BYTES);
  });

  it('measures the wire form: a backslash-heavy payload that fits the inner JSON is rejected', async () => {
    // '\\"' twice per unit: 4 wire/inner chars after one escaping pass, 8 after
    // the second. ~1.5M units => ~6 MiB inner JSON but ~12 MiB on the wire.
    const content = '\\"'.repeat(1_500_000);
    const source: MessageSourceResult = {
      account: 'work',
      mailbox: 'INBOX',
      uid: 7,
      encoding: 'utf8',
      size: content.length,
      returnedBytes: content.length,
      truncated: false,
      content,
    };
    const client = await connectTools({
      accounts: () => ['work'],
      sanitize,
      getMessageSource: async () => source,
    });

    const result = await client.callTool({
      name: 'get_message_source',
      arguments: { account: 'work', mailbox: 'INBOX', uid: 7 },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('Result too large');
    // The returned error result is itself small on the wire.
    expect(wireBytes(result)).toBeLessThanOrEqual(MAX_TOOL_RESULT_BYTES);

    // Prove the regression: the payload fits when only the inner JSON text is
    // measured, but not in the JSON-RPC wire shape the SDK sends.
    const inner = JSON.stringify(source, null, 2);
    expect(Buffer.byteLength(inner, 'utf8')).toBeLessThan(MAX_TOOL_RESULT_BYTES);
    expect(wireBytes({ content: [{ type: 'text', text: inner }] })).toBeGreaterThan(MAX_TOOL_RESULT_BYTES);
  });

  it('keeps schema-validation errors for oversized inputs small', async () => {
    const client = await connectTools({ accounts: () => ['work'], sanitize });
    const result = await client.callTool({
      name: 'mark_message',
      arguments: {
        account: 'work',
        mailbox: 'INBOX',
        uid: 1,
        add: Array.from({ length: 100_000 }, () => 'X'.repeat(200)),
      },
    });
    expect(result.isError).toBe(true);
    const text = textOf(result);
    expect(text).toMatch(/Too big|maximum/i);
    // The SDK echoes the zod issue messages, not the 20 MB input.
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThan(1024);
  });
});
