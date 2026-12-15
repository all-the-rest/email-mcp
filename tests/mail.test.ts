import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../src/config';
import { loadConfig } from '../src/config';
import {
  IMAP_SOCKET_TIMEOUT_MS,
  MailboxNotFoundError,
  MailService,
  WATCH_SPAN,
  isMailboxNotFound,
  type ImapClient,
  type Mailer,
} from '../src/mail';
import type { MessageInput } from '../src/security';

// Capture the options the real buildImapClient passes to ImapFlow (only the
// socketTimeout test exercises the default factory; every other test injects
// its own fake via imapFactory).
const imapCtor = vi.hoisted(() => ({ options: [] as Array<Record<string, unknown>> }));
vi.mock('imapflow', () => ({
  ImapFlow: class MockImapFlow {
    constructor(options: Record<string, unknown>) {
      imapCtor.options.push(options);
    }
    async connect(): Promise<void> {}
    async logout(): Promise<void> {}
    async getMailboxLock(): Promise<{ release: () => void }> {
      return { release: () => undefined };
    }
    async status(): Promise<{ path: string; messages: number; uidNext: number; uidValidity: bigint }> {
      return { path: 'INBOX', messages: 0, uidNext: 1, uidValidity: 1n };
    }
  },
}));

const directories: string[] = [];
const auditLines: string[] = [];

function makeConfig(overrides: {
  allow?: Config['security']['send']['allow'];
  applyToDrafts?: boolean;
  allowDelete?: boolean;
} = {}): Config {
  const directory = mkdtempSync(join(tmpdir(), 'email-mcp-mail-'));
  directories.push(directory);
  const file = join(directory, 'config.json');
  writeFileSync(
    file,
    JSON.stringify({
      accounts: {
        work: {
          imap: {
            host: 'imap.example.com',
            port: 993,
            secure: true,
            auth: { method: 'password', user: 'identity@example.com', passwordEnv: 'WORK_IMAP_PASSWORD' },
          },
          smtp: {
            host: 'smtp.example.com',
            port: 465,
            secure: true,
            auth: { method: 'password', user: 'identity@example.com', passwordEnv: 'WORK_SMTP_PASSWORD' },
          },
          allowDelete: overrides.allowDelete ?? false,
        },
      },
      security: {
        send: {
          allow: overrides.allow ?? ['allowed@example.com'],
          applyToDrafts: overrides.applyToDrafts ?? true,
        },
      },
    }),
  );
  return loadConfig({
    configPath: file,
    env: {
      WORK_IMAP_PASSWORD: 'imap-secret-value-that-must-never-appear',
      WORK_SMTP_PASSWORD: 'smtp-secret-value-that-must-never-appear',
    },
  });
}

function makeImap() {
  return {
    connect: vi.fn().mockResolvedValue(undefined),
    logout: vi.fn().mockResolvedValue(undefined),
    list: vi.fn().mockResolvedValue([]),
    status: vi.fn().mockResolvedValue({ path: 'INBOX', messages: 0, uidNext: 1, uidValidity: 12345n }),
    getMailboxLock: vi.fn().mockResolvedValue({ path: 'INBOX', release: vi.fn() }),
    search: vi.fn().mockResolvedValue([]),
    fetch: vi.fn(async function* () {
      // yields nothing by default; tests override with a ranged generator
    }),
    fetchOne: vi.fn().mockResolvedValue(false),
    append: vi.fn().mockResolvedValue({ uid: 42, destination: 'Drafts' }),
    messageMove: vi.fn().mockResolvedValue({ moved: true }),
    messageDelete: vi.fn().mockResolvedValue(true),
    messageFlagsAdd: vi.fn().mockResolvedValue(true),
    messageFlagsRemove: vi.fn().mockResolvedValue(true),
    download: vi.fn().mockResolvedValue({}),
    capabilities: new Map<string, boolean | number>([['UIDPLUS', true]]),
  };
}

function makeMailer() {
  return {
    sendMail: vi.fn().mockResolvedValue({ messageId: 'test-message-id', accepted: [], rejected: [] }),
    close: vi.fn(),
  };
}

function makeService(config: Config) {
  auditLines.length = 0;
  const imap = makeImap();
  const mailer = makeMailer();
  const imapFactory = vi.fn(() => imap as unknown as ImapClient);
  const smtpFactory = vi.fn(() => mailer as unknown as Mailer);
  const service = new MailService({
    config,
    env: {
      WORK_IMAP_PASSWORD: 'imap-secret-value-that-must-never-appear',
      WORK_SMTP_PASSWORD: 'smtp-secret-value-that-must-never-appear',
    },
    imapFactory,
    smtpFactory,
    auditLog: (line) => auditLines.push(line),
  });
  return { service, imap, mailer, imapFactory, smtpFactory };
}

const message: MessageInput = { to: ['allowed@example.com'], subject: 'Hello', text: 'Body\nline' };

afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory) {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

describe('MailService.sendMessage', () => {
  it('never contacts SMTP or IMAP when the recipient policy denies the message', async () => {
    const { service, imapFactory, smtpFactory, mailer } = makeService(makeConfig({ allow: [] }));
    await expect(service.sendMessage('work', message)).rejects.toThrow(/Send denied by recipient policy/);
    expect(smtpFactory).not.toHaveBeenCalled();
    expect(imapFactory).not.toHaveBeenCalled();
    expect(mailer.sendMail).not.toHaveBeenCalled();
    expect(auditLines.join('\n')).toContain('"decision":"deny"');
  });

  it('returns only a policy preview for dryRun and opens no connection', async () => {
    const { service, imapFactory, smtpFactory, mailer } = makeService(makeConfig());
    const result = await service.sendMessage('work', message, true);
    expect(result).toMatchObject({
      dryRun: true,
      allowed: true,
      account: 'work',
      from: 'identity@example.com',
      to: ['allowed@example.com'],
    });
    expect(result.decisions[0]).toMatchObject({ allowed: true, reason: 'allow:exact' });
    expect(smtpFactory).not.toHaveBeenCalled();
    expect(imapFactory).not.toHaveBeenCalled();
    expect(mailer.sendMail).not.toHaveBeenCalled();
  });

  it('uses the account identity as From even if a caller supplies a from field', async () => {
    const { service, mailer } = makeService(makeConfig());
    const forged = { ...message, from: 'attacker@evil.com' } as unknown as MessageInput;
    await service.sendMessage('work', forged);
    expect(mailer.sendMail).toHaveBeenCalledTimes(1);
    const options = mailer.sendMail.mock.calls[0]?.[0] as { from: string };
    expect(options.from).toBe('identity@example.com');
    expect(JSON.stringify(options)).not.toContain('attacker@evil.com');
  });

  it('does not send for a denied dryRun either', async () => {
    const { service, smtpFactory, mailer } = makeService(makeConfig({ allow: [] }));
    const result = await service.sendMessage('work', message, true);
    expect(result.allowed).toBe(false);
    expect(result.dryRun).toBe(true);
    expect(smtpFactory).not.toHaveBeenCalled();
    expect(mailer.sendMail).not.toHaveBeenCalled();
  });

  it('appends a copy to the Sent folder after a successful send', async () => {
    const { service, imap } = makeService(makeConfig());
    const result = await service.sendMessage('work', message);
    expect(result.sentCopy).toMatchObject({ folder: 'Sent', uid: 42, ok: true });
    expect(imap.append).toHaveBeenCalledWith('Sent', expect.any(Buffer), ['\\Seen']);
  });

  it('redacts configured secrets in error messages', () => {
    const { service } = makeService(makeConfig());
    expect(service.sanitize(new Error('auth failed for imap-secret-value-that-must-never-appear'))).toContain(
      '[REDACTED]',
    );
  });
});

describe('MailService.createDraft', () => {
  it('appends a MIME draft with the Draft and Seen flags without sending', async () => {
    const { service, imap, mailer, smtpFactory } = makeService(makeConfig());
    const result = await service.createDraft('work', message);
    expect(imap.append).toHaveBeenCalledTimes(1);
    const [folder, mime, flags] = imap.append.mock.calls[0] ?? [];
    expect(folder).toBe('Drafts');
    expect(Buffer.isBuffer(mime)).toBe(true);
    expect(flags).toEqual(['\\Draft', '\\Seen']);
    expect(result.preview.from).toBe('identity@example.com');
    expect(mailer.sendMail).not.toHaveBeenCalled();
    expect(smtpFactory).not.toHaveBeenCalled();
  });

  it('applies the recipient policy unless applyToDrafts is disabled', async () => {
    const denied = makeService(makeConfig({ allow: [] }));
    await expect(denied.service.createDraft('work', message)).rejects.toThrow(/Draft denied by recipient policy/);
    expect(denied.imap.append).not.toHaveBeenCalled();

    const allowed = makeService(makeConfig({ allow: [], applyToDrafts: false }));
    await expect(allowed.service.createDraft('work', message)).resolves.toMatchObject({ folder: 'Drafts' });
    expect(allowed.imap.append).toHaveBeenCalledTimes(1);
  });
});

describe('MailService.readMessage', () => {
  it('downloads by UID instead of sequence number', async () => {
    const { service, imap } = makeService(makeConfig());
    imap.download.mockResolvedValue({
      content: (async function* () {
        yield Buffer.from('Subject: Test\r\n\r\nBody');
      })(),
    });
    const result = await service.readMessage('work', 'INBOX', 12345);
    expect(imap.download).toHaveBeenCalledWith(12345, undefined, { uid: true });
    expect(result.uid).toBe(12345);
  });
});

describe('MailService.watchSnapshot / listMailSince', () => {
  function envelopeFor(uid: number) {
    return {
      uid,
      envelope: {
        subject: `Subject ${uid}`,
        from: [{ name: 'Alice', address: 'alice@example.com' }],
        date: new Date(`2026-01-0${(uid % 9) + 1}T12:00:00Z`),
        messageId: `<m${uid}@example.com>`,
      },
      flags: uid % 2 === 0 ? ['\\Seen'] : [],
      internalDate: new Date('2026-01-02T12:00:00Z'),
    };
  }

  /** Ranged FETCH fake: yields envelopes for existing UIDs in [a,b] of "a:b", ascending (IMAP sequence order). Missing UIDs model vanished messages. Optionally records every requested range. */
  function rangedFetch(existing: ReadonlySet<number>, ranges?: string[]) {
    return async function* (range: string) {
      ranges?.push(range);
      const [a, b] = range.split(':').map(Number);
      for (let uid = a as number; uid <= (b as number); uid++) {
        if (existing.has(uid)) yield envelopeFor(uid);
      }
    };
  }

  /** Parses "a:b" and asserts the span invariant (at most WATCH_SPAN UIDs per poll). */
  function spanOf(range: string): { a: number; b: number } {
    const [a, b] = range.split(':').map(Number) as [number, number];
    expect(b - a + 1).toBeLessThanOrEqual(WATCH_SPAN);
    return { a, b };
  }

  it('watchSnapshot returns numeric UIDVALIDITY/UIDNEXT (bigint converted) and releases the lock', async () => {
      const { service, imap } = makeService(makeConfig());
      const lock = { path: 'INBOX', release: vi.fn() };
      imap.getMailboxLock.mockResolvedValue(lock);
      const snapshot = await service.watchSnapshot('work', 'INBOX');
      expect(snapshot).toEqual({ uidValidity: 12345, uidNext: 1 });
      expect(imap.status).toHaveBeenCalledWith('INBOX', expect.objectContaining({ uidValidity: true, uidNext: true }));
      expect(lock.release).toHaveBeenCalledTimes(1);
  });

  it('listMailSince returns ascending minimal metas for UID > afterUid, capped, hasMore peeked, without fetching source', async () => {
    const { service, imap } = makeService(makeConfig());
    imap.status.mockResolvedValue({ path: 'INBOX', messages: 10, uidNext: 11, uidValidity: 999n });
    imap.fetch.mockImplementation(rangedFetch(new Set([5, 6, 7, 8, 9, 10])));
    const result = await service.listMailSince('work', 'INBOX', 4, 3);
    expect(result.uidValidity).toBe(999);
    expect(result.uidNext).toBe(11);
    expect(result.messages.map((m) => m.uid)).toEqual([5, 6, 7]);
    // Peeked one extra existing message (8) beyond the cap -> hasMore,
    // and the span was NOT fully scanned (peek break) -> scannedThrough null.
    expect(result.hasMore).toBe(true);
    expect(result.scannedThrough).toBeNull();
    expect(result.messages[0]).toMatchObject({
      subject: 'Subject 5',
      from: ['alice@example.com'],
      messageId: '<m5@example.com>',
      flags: [],
    });
    // One ranged envelope-only UID FETCH over (afterUid, head]; no SEARCH, no per-UID fetchOne.
    expect(imap.fetch).toHaveBeenCalledTimes(1);
    expect(imap.fetch).toHaveBeenCalledWith(
      '5:10',
      expect.objectContaining({ envelope: true, flags: true, internalDate: true }),
      { uid: true },
    );
    expect(imap.search).not.toHaveBeenCalled();
    expect(imap.fetchOne).not.toHaveBeenCalled();
    const fetchQuery = (imap.fetch.mock.calls[0]?.[1] ?? {}) as Record<string, unknown>;
    expect(fetchQuery).not.toHaveProperty('source');
    expect(fetchQuery).not.toHaveProperty('bodyParts');
  });

  it('listMailSince: a vanished message inside a full >cap backlog does not shrink the batch or lose the rest (peek hasMore)', async () => {
    const { service, imap } = makeService(makeConfig());
    imap.status.mockResolvedValue({ path: 'INBOX', messages: 79, uidNext: 81, uidValidity: 999n });
    const existing = new Set<number>(Array.from({ length: 80 }, (_, i) => i + 1));
    existing.delete(25); // vanished mid-backlog: never yielded by FETCH
    imap.fetch.mockImplementation(rangedFetch(existing));

    const first = await service.listMailSince('work', 'INBOX', 0);
    expect(first.messages).toHaveLength(50);
    expect(first.hasMore).toBe(true);
    expect(first.scannedThrough).toBeNull();
    expect(first.messages.map((m) => m.uid)).not.toContain(25);
    expect(first.messages[first.messages.length - 1]?.uid).toBe(51);

    const second = await service.listMailSince('work', 'INBOX', first.messages[first.messages.length - 1]?.uid as number);
    expect(second.hasMore).toBe(false);
    // Span exhausted at the head: every existing message <= head returned.
    expect(second.scannedThrough).toBe(80);
    const union = [...first.messages.map((m) => m.uid), ...second.messages.map((m) => m.uid)];
    expect(union).toEqual([...existing].sort((a, b) => a - b));
  });

  it('listMailSince skips vanished messages at the tail and reports hasMore=false', async () => {
    const { service, imap } = makeService(makeConfig());
    imap.status.mockResolvedValue({ path: 'INBOX', messages: 2, uidNext: 6, uidValidity: 999n });
    imap.fetch.mockImplementation(rangedFetch(new Set([3, 5]))); // 2 and 4 vanished
    const result = await service.listMailSince('work', 'INBOX', 1);
    expect(result.messages.map((m) => m.uid)).toEqual([3, 5]);
    expect(result.hasMore).toBe(false);
    expect(result.scannedThrough).toBe(5);
  });

  it('listMailSince idle poll (head <= afterUid) issues no FETCH/SEARCH and reports hasMore=false', async () => {
    const { service, imap } = makeService(makeConfig());
    imap.status.mockResolvedValue({ path: 'INBOX', messages: 10, uidNext: 11, uidValidity: 999n });
    const result = await service.listMailSince('work', 'INBOX', 10);
    expect(result.messages).toEqual([]);
    expect(result.hasMore).toBe(false);
    // Exhausted-with-no-fetch case: scannedThrough = head (uniform progress logic).
    expect(result.scannedThrough).toBe(10);
    expect(result.uidNext).toBe(11);
    expect(imap.fetch).not.toHaveBeenCalled();
    expect(imap.search).not.toHaveBeenCalled();
  });

  it('WATCH_SPAN is the documented small multiple of the batch cap', () => {
    expect(WATCH_SPAN).toBe(256);
  });

  it('listMailSince sparse mailbox: each poll scans one bounded span and advances scannedThrough to the distant message', async () => {
    const { service, imap } = makeService(makeConfig());
    imap.status.mockResolvedValue({ path: 'INBOX', messages: 1, uidNext: 10001, uidValidity: 999n });
    const ranges: string[] = [];
    imap.fetch.mockImplementation(rangedFetch(new Set([5000]), ranges));

    // First poll: exactly one span of wire work, nothing delivered, scan advances.
    const first = await service.listMailSince('work', 'INBOX', 0);
    expect(ranges).toEqual([`1:${WATCH_SPAN}`]);
    expect(first.messages).toEqual([]);
    expect(first.scannedThrough).toBe(WATCH_SPAN);
    expect(first.hasMore).toBe(true);

    // Repeated polls advance scannedThrough by one span each until the
    // distant message is reached and delivered exactly once.
    const delivered: number[] = [];
    let afterUid = first.scannedThrough as number;
    let result = first;
    let polls = 1;
    while (result.hasMore && polls < 100) {
      result = await service.listMailSince('work', 'INBOX', afterUid);
      polls++;
      delivered.push(...result.messages.map((m) => m.uid));
      // Progress guarantee: hasMore implies messages or a scan advance.
      if (result.hasMore) {
        expect(result.messages.length > 0 || (result.scannedThrough !== null && result.scannedThrough > afterUid)).toBe(true);
      }
      afterUid = Math.max(
        afterUid,
        result.messages[result.messages.length - 1]?.uid ?? 0,
        result.scannedThrough ?? 0,
      );
    }
    expect(result.hasMore).toBe(false);
    expect(delivered).toEqual([5000]);
    expect(polls).toBe(Math.ceil(10000 / WATCH_SPAN));
    // Every recorded range starts right after the previous scan position
    // and spans at most WATCH_SPAN UIDs.
    let expectedStart = 1;
    for (const range of ranges) {
      const { a, b } = spanOf(range);
      expect(a).toBe(expectedStart);
      expectedStart = b + 1;
    }
    expect(ranges).toHaveLength(polls);
  });

  it('listMailSince dense backlog (300 existing): drains completely, every fetch range spans <= WATCH_SPAN', async () => {
    const { service, imap } = makeService(makeConfig());
    imap.status.mockResolvedValue({ path: 'INBOX', messages: 300, uidNext: 301, uidValidity: 999n });
    const ranges: string[] = [];
    const existing = new Set<number>(Array.from({ length: 300 }, (_, i) => i + 1));
    imap.fetch.mockImplementation(rangedFetch(existing, ranges));

    const delivered: number[] = [];
    let afterUid = 0;
    let result = await service.listMailSince('work', 'INBOX', afterUid);
    let polls = 1;
    for (;;) {
      delivered.push(...result.messages.map((m) => m.uid));
      if (!result.hasMore) break;
      // Progress guarantee on every hasMore poll.
      expect(result.messages.length > 0 || (result.scannedThrough !== null && result.scannedThrough > afterUid)).toBe(true);
      afterUid = Math.max(
        afterUid,
        result.messages[result.messages.length - 1]?.uid ?? 0,
        result.scannedThrough ?? 0,
      );
      result = await service.listMailSince('work', 'INBOX', afterUid);
      polls++;
      if (polls > 20) throw new Error('dense drain did not terminate');
    }
    expect(delivered).toEqual([...existing]);
    expect(new Set(delivered).size).toBe(300);
    expect(ranges[0]).toBe(`1:${WATCH_SPAN}`);
    for (const range of ranges) spanOf(range);
    expect(ranges).toHaveLength(polls);
  });

  it('watcher path classifies a missing mailbox permanently (status NotFound and lock mailboxMissing)', async () => {
    const { service, imap } = makeService(makeConfig());
    const lock = { path: 'INBOX', release: vi.fn() };
    imap.getMailboxLock.mockResolvedValue(lock);
    imap.status.mockRejectedValue(Object.assign(new Error("Mailbox doesn't exist: INBOX"), { code: 'NotFound' }));
    const statusError = await service.watchSnapshot('work', 'INBOX').catch((e: unknown) => e);
    expect(statusError).toBeInstanceOf(MailboxNotFoundError);
    expect(isMailboxNotFound(statusError)).toBe(true);
    expect(lock.release).toHaveBeenCalledTimes(1);

    imap.getMailboxLock.mockRejectedValue(
      Object.assign(new Error('SELECT failed: no such mailbox'), { mailboxMissing: true }),
    );
    const lockError = await service.listMailSince('work', 'INBOX', 0).catch((e: unknown) => e);
    expect(lockError).toBeInstanceOf(MailboxNotFoundError);
    expect(isMailboxNotFound(lockError)).toBe(true);
    expect(isMailboxNotFound(new Error('plain failure'))).toBe(false);
    expect(isMailboxNotFound(Object.assign(new Error('x'), { code: 'NotFound' }))).toBe(true);
  });

  it('watcher methods reject unknown accounts and invalid mailboxes/UIDs', async () => {
    const { service } = makeService(makeConfig());
    await expect(service.watchSnapshot('nope', 'INBOX')).rejects.toThrow(/Unknown account/);
    await expect(service.watchSnapshot('work', '')).rejects.toThrow(/Invalid mailbox/);
    await expect(service.listMailSince('work', 'INBOX', -1)).rejects.toThrow(/afterUid/);
  });

  it('buildImapClient passes the explicit generous socket inactivity timeout', async () => {
    imapCtor.options.length = 0;
    const service = new MailService({
      config: makeConfig(),
      env: { WORK_IMAP_PASSWORD: 'imap-secret-value-that-must-never-appear' },
    });
    await service.watchSnapshot('work', 'INBOX');
    expect(imapCtor.options).toHaveLength(1);
    expect(imapCtor.options[0]?.socketTimeout).toBe(IMAP_SOCKET_TIMEOUT_MS);
    expect(IMAP_SOCKET_TIMEOUT_MS).toBe(300_000);
  });
});

describe('MailService.deleteMessage', () => {
  it('refuses deletion by default and allows it only when explicitly enabled', async () => {
    const disabled = makeService(makeConfig());
    await expect(disabled.service.deleteMessage('work', 'INBOX', 7)).rejects.toThrow(/allowDelete=false/);
    expect(disabled.imap.messageDelete).not.toHaveBeenCalled();

    const enabled = makeService(makeConfig({ allowDelete: true }));
    await expect(enabled.service.deleteMessage('work', 'INBOX', 7)).resolves.toEqual({ uid: 7, deleted: true });
    expect(enabled.imap.messageDelete).toHaveBeenCalledWith(7, { uid: true });
  });

  it('fails closed without UIDPLUS so a plain EXPUNGE cannot delete unrelated messages', async () => {
    const enabled = makeService(makeConfig({ allowDelete: true }));
    enabled.imap.capabilities = new Map<string, boolean | number>();
    await expect(enabled.service.deleteMessage('work', 'INBOX', 7)).rejects.toThrow(/UIDPLUS/);
    expect(enabled.imap.getMailboxLock).not.toHaveBeenCalled();
    expect(enabled.imap.messageDelete).not.toHaveBeenCalled();
  });
});
