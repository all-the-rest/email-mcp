import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { getEventListeners } from 'node:events';
import { createServer as createTcpServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../src/config';
import { loadConfig } from '../src/config';
import {
  IMAP_SOCKET_TIMEOUT_MS,
  MailboxNotFoundError,
  MailService,
  WATCHER_SOCKET_TIMEOUT_MS,
  WATCH_IDLE_RESET_MS,
  WATCH_SPAN,
  hasIdleCapability,
  isMailboxNotFound,
  type ImapClient,
  type Mailer,
  type MailServiceOptions,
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
  allowSelf?: boolean;
  recipientLists?: Record<string, string[]>;
  user?: string;
  allowDelete?: boolean;
  imapHost?: string;
  imapPort?: number;
  imapSecure?: boolean;
} = {}): Config {
  const user = overrides.user ?? 'identity@example.com';
  const directory = mkdtempSync(join(tmpdir(), 'email-mcp-mail-'));
  directories.push(directory);
  const file = join(directory, 'config.json');
  writeFileSync(
    file,
    JSON.stringify({
      accounts: {
        work: {
          imap: {
            host: overrides.imapHost ?? 'imap.example.com',
            port: overrides.imapPort ?? 993,
            secure: overrides.imapSecure ?? true,
            auth: { method: 'password', user, passwordEnv: 'WORK_IMAP_PASSWORD' },
          },
          smtp: {
            host: 'smtp.example.com',
            port: 465,
            secure: true,
            auth: { method: 'password', user, passwordEnv: 'WORK_SMTP_PASSWORD' },
          },
          allowDelete: overrides.allowDelete ?? false,
        },
      },
      security: {
        send: {
          allow: overrides.allow ?? ['allowed@example.com'],
          applyToDrafts: overrides.applyToDrafts ?? true,
          allowSelf: overrides.allowSelf ?? false,
          ...(overrides.recipientLists ? { recipientLists: overrides.recipientLists } : {}),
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

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForCondition(predicate: () => boolean, label: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await delay(2);
  }
}

interface IdleDeferred {
  resolve: (value?: boolean | undefined) => void;
  reject: (error: unknown) => void;
  settled: boolean;
}

/** Controllable watcher-side ImapFlow fake: event listeners, deferred idle(), capability map, close/logout tracking. */
function makeWatchImap() {
  const listeners = new Map<string, Array<(...args: Array<unknown>) => void>>();
  const idleDeferreds: IdleDeferred[] = [];
  const settlePendingIdle = (value?: boolean | undefined): void => {
    for (const deferred of idleDeferreds) {
      if (!deferred.settled) {
        deferred.settled = true;
        deferred.resolve(value);
      }
    }
  };
  const fake = {
    connect: vi.fn().mockResolvedValue(undefined),
    logout: vi.fn(async () => {
      settlePendingIdle(undefined);
    }),
    close: vi.fn(() => {
      settlePendingIdle(undefined);
    }),
    idle: vi.fn(() => {
      let resolveDeferred: (value?: boolean | undefined) => void = () => undefined;
      let rejectDeferred: (error: unknown) => void = () => undefined;
      const promise = new Promise<boolean | undefined>((resolve, reject) => {
        resolveDeferred = resolve;
        rejectDeferred = reject;
      });
      idleDeferreds.push({
        settled: false,
        resolve: (value) => {
          resolveDeferred(value);
        },
        reject: (error) => {
          rejectDeferred(error);
        },
      });
      return promise;
    }),
    mailboxOpen: vi.fn().mockResolvedValue({ path: 'INBOX', exists: 0 }),
    on: vi.fn((event: string, callback: (...args: Array<unknown>) => void) => {
      const registered = listeners.get(event) ?? [];
      registered.push(callback);
      listeners.set(event, registered);
      return fake;
    }),
    emit(event: string, ...args: Array<unknown>): void {
      for (const callback of [...(listeners.get(event) ?? [])]) callback(...args);
    },
    capabilities: new Map<string, boolean | number>([
      ['UIDPLUS', true],
      ['IDLE', true],
    ]),
    enabled: new Set<string>(),
    getMailboxLock: vi.fn().mockResolvedValue({ path: 'INBOX', release: vi.fn() }),
    status: vi.fn().mockResolvedValue({ path: 'INBOX', messages: 0, uidNext: 1, uidValidity: 12345n }),
    idleDeferreds,
    resolveIdle(index: number, value?: boolean | undefined): void {
      const deferred = idleDeferreds[index];
      if (deferred && !deferred.settled) {
        deferred.settled = true;
        deferred.resolve(value);
      }
    },
    rejectIdle(index: number, error: unknown): void {
      const deferred = idleDeferreds[index];
      if (deferred && !deferred.settled) {
        deferred.settled = true;
        deferred.reject(error);
      }
    },
  };
  return fake;
}

type WatchFake = ReturnType<typeof makeWatchImap>;

function makeWatchService(
  options: {
    watchBackoffBaseMs?: number;
    watchBackoffMaxMs?: number;
    watchIdleResetMs?: number;
    customizeClient?: (client: WatchFake, index: number) => void;
  } = {},
) {
  const clients: WatchFake[] = [];
  const imapFactory = vi.fn((...args: Parameters<NonNullable<MailServiceOptions['imapFactory']>>) => {
    const client = makeWatchImap();
    options.customizeClient?.(client, clients.length);
    clients.push(client);
    void args;
    return client as unknown as ImapClient;
  });
  const service = new MailService({
    config: makeConfig(),
    env: {
      WORK_IMAP_PASSWORD: 'imap-secret-value-that-must-never-appear',
      WORK_SMTP_PASSWORD: 'smtp-secret-value-that-must-never-appear',
    },
    imapFactory: imapFactory as unknown as NonNullable<MailServiceOptions['imapFactory']>,
    smtpFactory: vi.fn(() => makeMailer() as unknown as Mailer),
    auditLog: (line) => auditLines.push(line),
    watchBackoffBaseMs: options.watchBackoffBaseMs ?? 5,
    watchBackoffMaxMs: options.watchBackoffMaxMs ?? 50,
    watchIdleResetMs: options.watchIdleResetMs ?? WATCH_IDLE_RESET_MS,
    watchRandom: () => 0,
  });
  return { service, clients, imapFactory };
}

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

  it('allows a dryRun to the account own address with empty allow when allowSelf is set', async () => {
    const { service, imapFactory, smtpFactory, mailer } = makeService(makeConfig({ allow: [], allowSelf: true }));
    const result = await service.sendMessage(
      'work',
      { to: ['Identity@Example.COM'], subject: 'Self', text: 'Body' },
      true,
    );
    expect(result).toMatchObject({ dryRun: true, allowed: true, from: 'identity@example.com' });
    expect(result.decisions[0]).toMatchObject({ allowed: true, reason: 'allow:self' });
    expect(smtpFactory).not.toHaveBeenCalled();
    expect(imapFactory).not.toHaveBeenCalled();
    expect(mailer.sendMail).not.toHaveBeenCalled();
  });

  it('denies a dryRun to another account address when allowSelf is set but it is not the own address', async () => {
    const { service, mailer } = makeService(
      makeConfig({ allow: [], allowSelf: true, user: 'other@example.com' }),
    );
    const result = await service.sendMessage(
      'work',
      { to: ['identity@example.com'], subject: 'Not self', text: 'Body' },
      true,
    );
    expect(result).toMatchObject({ dryRun: true, allowed: false, from: 'other@example.com' });
    expect(result.decisions[0]).toMatchObject({ allowed: false, reason: 'deny-by-default: no allow rules configured' });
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

  it('allows a draft to the own address with empty allow when allowSelf is set and applyToDrafts is on', async () => {
    const { service, imap } = makeService(makeConfig({ allow: [], allowSelf: true }));
    const result = await service.createDraft('work', {
      to: ['identity@example.com'],
      subject: 'Self draft',
      text: 'Body',
    });
    expect(result.folder).toBe('Drafts');
    expect(imap.append).toHaveBeenCalledTimes(1);
    expect(result.preview.decisions[0]).toMatchObject({ allowed: true, reason: 'allow:self' });
  });
});

describe('MailService.createReplyDraft', () => {
  function originalSource(body = 'Hello Alice\r\nSecond line'): Buffer {
    return Buffer.from(
      ['From: alice@example.org', 'Subject: Report', 'Message-ID: <m1@example.org>', '', body].join('\r\n') + '\r\n',
    );
  }

  function setupReply(
    configOverrides: Parameters<typeof makeConfig>[0],
    options: { envelope?: Record<string, unknown>; source?: Buffer } = {},
  ) {
    const { service, imap, mailer, smtpFactory } = makeService(makeConfig(configOverrides));
    const envelope = {
      subject: 'Report',
      from: [{ name: 'Alice', address: 'alice@example.org' }],
      cc: [{ address: 'identity@example.com' }, { address: 'carol@example.org' }, { address: 'alice@example.org' }],
      // Bare (unbracketed) on purpose: the reply draft must bracket-normalize it.
      messageId: 'm1@example.org',
      references: ['<m0@example.org>'],
      date: new Date('2026-01-02T12:00:00Z'),
      ...(options.envelope ?? {}),
    };
    imap.fetchOne.mockResolvedValue({
      uid: 7,
      envelope,
      source: options.source ?? originalSource(),
      flags: [],
      internalDate: new Date('2026-01-02T12:00:00Z'),
    });
    return { service, imap, mailer, smtpFactory };
  }

  function appendedMime(imap: ReturnType<typeof makeService>['imap']): string {
    const mime = imap.append.mock.calls[0]?.[1];
    expect(Buffer.isBuffer(mime)).toBe(true);
    return Buffer.from(mime as Buffer).toString('utf8');
  }

  /** Unfolded References header value of the appended draft ('' when absent). */
  function referencesHeaderValue(imap: ReturnType<typeof makeService>['imap']): string {
    const unfolded = appendedMime(imap).replace(/\r?\n[ \t]+/g, ' ');
    return unfolded.match(/^References:[ \t]*(.*)$/m)?.[1]?.trim() ?? '';
  }

  it('creates a threaded reply draft in Drafts with quoted original, never touching SMTP', async () => {
    const { service, imap, mailer, smtpFactory } = setupReply({ allow: ['alice@example.org'] });
    const result = await service.createReplyDraft('work', 'INBOX', 7, { text: 'Thanks!' });

    expect(result).toMatchObject({
      account: 'work',
      folder: 'Drafts',
      uid: 42,
      inReplyTo: '<m1@example.org>',
      references: ['<m0@example.org>', '<m1@example.org>'],
    });
    expect(result.preview.to).toEqual(['alice@example.org']);
    expect(result.preview.subject).toBe('Re: Report');
    expect(imap.fetchOne).toHaveBeenCalledTimes(1);
    expect(imap.fetchOne).toHaveBeenCalledWith(
      7,
      expect.objectContaining({ envelope: true, source: true, flags: true, internalDate: true }),
      { uid: true },
    );
    expect(imap.append).toHaveBeenCalledWith('Drafts', expect.any(Buffer), ['\\Draft', '\\Seen']);
    const mime = appendedMime(imap);
    expect(mime).toContain('To: alice@example.org');
    expect(mime).toContain('Subject: Re: Report');
    expect(mime).toContain('In-Reply-To: <m1@example.org>');
    expect(mime).toContain('References: <m0@example.org> <m1@example.org>');
    expect(mime).toContain('Thanks!');
    expect(mime).toContain('----- Original message -----');
    expect(mime).toContain('> Hello Alice');
    expect(mime).toContain('> Second line');
    expect(smtpFactory).not.toHaveBeenCalled();
    expect(mailer.sendMail).not.toHaveBeenCalled();
    expect(auditLines.join('\n')).toContain('"action":"draft"');
    expect(auditLines.join('\n')).toContain('"decision":"allow"');
  });

  it('replies to all usable envelope From addresses', async () => {
    const { service, imap } = setupReply(
      { allow: ['alice@example.org', 'bob@example.org'] },
      {
        envelope: {
          from: [
            { name: 'Alice', address: 'alice@example.org' },
            { name: 'Bob', address: 'bob@example.org' },
            { name: 'NoAddress' },
          ],
        },
      },
    );
    const result = await service.createReplyDraft('work', 'INBOX', 7, { text: 'Hi both' });
    expect(result.preview.to).toEqual(['alice@example.org', 'bob@example.org']);
    expect(appendedMime(imap)).toContain('alice@example.org');
    expect(appendedMime(imap)).toContain('bob@example.org');
  });

  it('keeps an existing Re: subject unchanged and honours a subject override', async () => {
    const already = setupReply(
      { allow: ['alice@example.org'] },
      { envelope: { subject: 'Re: Report' } },
    );
    const kept = await already.service.createReplyDraft('work', 'INBOX', 7, { text: 'Again' });
    expect(kept.preview.subject).toBe('Re: Report');
    expect(appendedMime(already.imap)).not.toContain('Re: Re:');

    const overridden = setupReply({ allow: ['alice@example.org'] });
    const result = await overridden.service.createReplyDraft('work', 'INBOX', 7, {
      text: 'Custom',
      subject: 'Custom subject',
    });
    expect(result.preview.subject).toBe('Custom subject');
    expect(appendedMime(overridden.imap)).toContain('Subject: Custom subject');
  });

  it('omits Cc by default and preserves it minus own address and sender when includeCc is set', async () => {
    const without = setupReply({ allow: ['alice@example.org'] });
    const plain = await without.service.createReplyDraft('work', 'INBOX', 7, { text: 'No cc' });
    expect(plain.preview.cc).toEqual([]);
    expect(appendedMime(without.imap)).not.toContain('\nCc:');

    const withCc = setupReply({ allow: ['alice@example.org', 'carol@example.org'] });
    const copied = await withCc.service.createReplyDraft('work', 'INBOX', 7, { text: 'With cc', includeCc: true });
    expect(copied.preview.cc).toEqual(['carol@example.org']);
    const mime = appendedMime(withCc.imap);
    expect(mime).toContain('Cc: carol@example.org');
    // Own address is excluded from Cc (it still appears as the draft's From header).
    expect(mime).not.toContain('Cc: identity@example.com');
  });

  it('skips the quote block with quote:false or when the original has no text', async () => {
    const noQuote = setupReply({ allow: ['alice@example.org'] });
    await noQuote.service.createReplyDraft('work', 'INBOX', 7, { text: 'Bare reply', quote: false });
    expect(appendedMime(noQuote.imap)).not.toContain('Original message');
    expect(appendedMime(noQuote.imap)).not.toContain('> Hello Alice');

    const noText = setupReply(
      { allow: ['alice@example.org'] },
      { source: Buffer.from('From: alice@example.org\r\nSubject: Report\r\nMessage-ID: <m1@example.org>\r\n\r\n') },
    );
    const result = await noText.service.createReplyDraft('work', 'INBOX', 7, { text: 'Still a draft' });
    expect(result.folder).toBe('Drafts');
    expect(noText.imap.append).toHaveBeenCalledTimes(1);
    expect(appendedMime(noText.imap)).not.toContain('Original message');
  });

  it('creates the draft without threading headers when the original has no Message-ID', async () => {
    const { service, imap } = setupReply(
      { allow: ['alice@example.org'] },
      {
        envelope: { messageId: undefined, references: undefined },
        source: Buffer.from('From: alice@example.org\r\nSubject: Report\r\n\r\nBody text\r\n'),
      },
    );
    const result = await service.createReplyDraft('work', 'INBOX', 7, { text: 'Plain reply' });
    expect(result.folder).toBe('Drafts');
    expect(result.inReplyTo).toBeUndefined();
    expect(result.references).toBeUndefined();
    const mime = appendedMime(imap);
    expect(mime).not.toContain('In-Reply-To:');
    expect(mime).not.toContain('\nReferences:');
  });

  it('denies an external sender under the recipient policy without appending', async () => {
    const { service, imap, mailer, smtpFactory } = setupReply({ allow: [] });
    await expect(service.createReplyDraft('work', 'INBOX', 7, { text: 'Nope' })).rejects.toThrow(
      /Reply draft denied by recipient policy/,
    );
    expect(imap.append).not.toHaveBeenCalled();
    expect(mailer.sendMail).not.toHaveBeenCalled();
    expect(smtpFactory).not.toHaveBeenCalled();
    expect(auditLines.join('\n')).toContain('"decision":"deny"');
  });

  it('allows a wildcard-domain sender and a self-reply via allowSelf', async () => {
    const wildcard = setupReply(
      { allow: [{ domain: '*.example.org' }] },
      { envelope: { from: [{ name: 'Alice', address: 'alice@mail.example.org' }] } },
    );
    const viaWildcard = await wildcard.service.createReplyDraft('work', 'INBOX', 7, { text: 'Internal' });
    expect(viaWildcard.preview.to).toEqual(['alice@mail.example.org']);
    expect(viaWildcard.preview.decisions[0]).toMatchObject({ allowed: true, reason: 'allow:domain' });
    expect(wildcard.imap.append).toHaveBeenCalledTimes(1);

    const self = setupReply(
      { allow: [], allowSelf: true },
      { envelope: { from: [{ name: 'Me', address: 'identity@example.com' }] } },
    );
    const viaSelf = await self.service.createReplyDraft('work', 'INBOX', 7, { text: 'Note to self' });
    expect(viaSelf.preview.to).toEqual(['identity@example.com']);
    expect(viaSelf.preview.decisions[0]).toMatchObject({ allowed: true, reason: 'allow:self' });
    expect(self.imap.append).toHaveBeenCalledTimes(1);
  });

  it('allows an external sender when applyToDrafts is disabled', async () => {
    const { service, imap } = setupReply({ allow: [], applyToDrafts: false });
    const result = await service.createReplyDraft('work', 'INBOX', 7, { text: 'Policy off' });
    expect(result.folder).toBe('Drafts');
    expect(result.preview.decisions[0]).toMatchObject({ reason: 'recipient-policy-skipped' });
    expect(imap.append).toHaveBeenCalledTimes(1);
  });

  it('errors without appending when the message is missing or has no usable From', async () => {
    const missing = setupReply({ allow: ['alice@example.org'] });
    missing.imap.fetchOne.mockResolvedValue(false);
    await expect(missing.service.createReplyDraft('work', 'INBOX', 7, { text: 'Gone' })).rejects.toThrow(
      /was not found in mailbox "INBOX"/,
    );
    expect(missing.imap.append).not.toHaveBeenCalled();

    const noFrom = setupReply({ allow: ['alice@example.org'] }, { envelope: { from: [] } });
    await expect(noFrom.service.createReplyDraft('work', 'INBOX', 7, { text: 'No sender' })).rejects.toThrow(
      /no usable From address/,
    );
    expect(noFrom.imap.append).not.toHaveBeenCalled();
  });

  it('rejects unknown accounts, invalid mailboxes and invalid UIDs as elsewhere', async () => {
    const { service, imap } = setupReply({ allow: ['alice@example.org'] });
    await expect(service.createReplyDraft('nope', 'INBOX', 7, { text: 'X' })).rejects.toThrow(/Unknown account/);
    await expect(service.createReplyDraft('work', '', 7, { text: 'X' })).rejects.toThrow(/Invalid mailbox/);
    await expect(service.createReplyDraft('work', 'INBOX', 0, { text: 'X' })).rejects.toThrow(/Invalid UID/);
    await expect(service.createReplyDraft('work', 'INBOX', 1.5, { text: 'X' })).rejects.toThrow(/Invalid UID/);
    expect(imap.fetchOne).not.toHaveBeenCalled();
    expect(imap.append).not.toHaveBeenCalled();
  });

  it('uses exactly "Re:" as the subject when the original subject is empty', async () => {
    const { service, imap } = setupReply(
      { allow: ['alice@example.org'] },
      {
        envelope: { subject: '' },
        source: Buffer.from('From: alice@example.org\r\nMessage-ID: <m1@example.org>\r\n\r\nBody text\r\n'),
      },
    );
    const result = await service.createReplyDraft('work', 'INBOX', 7, { text: 'Reply' });
    expect(result.preview.subject).toBe('Re:');
    const mime = appendedMime(imap);
    expect(mime).toContain('Subject: Re:');
    expect(mime).not.toContain('Subject: Re: ');
  });

  it('merges References from the parsed source when the envelope has none', async () => {
    const { service, imap } = setupReply(
      { allow: ['alice@example.org'] },
      {
        envelope: { messageId: undefined, references: undefined },
        source: Buffer.from(
          [
            'From: alice@example.org',
            'Subject: Report',
            'Message-ID: <m2@x>',
            'References: <m0@x> <m1@x>',
            '',
            'Body text',
          ].join('\r\n') + '\r\n',
        ),
      },
    );
    const result = await service.createReplyDraft('work', 'INBOX', 7, { text: 'Reply' });
    expect(result.inReplyTo).toBe('<m2@x>');
    expect(result.references).toEqual(['<m0@x>', '<m1@x>', '<m2@x>']);
    const mime = appendedMime(imap);
    expect(mime).toContain('In-Reply-To: <m2@x>');
    expect(mime).toContain('References: <m0@x> <m1@x> <m2@x>');
  });

  it('does not duplicate the Message-ID when References already ends with it', async () => {
    const { service, imap } = setupReply(
      { allow: ['alice@example.org'] },
      {
        envelope: { messageId: undefined, references: undefined },
        source: Buffer.from(
          [
            'From: alice@example.org',
            'Subject: Report',
            'Message-ID: <m2@x>',
            'References: <m0@x> <m2@x>',
            '',
            'Body text',
          ].join('\r\n') + '\r\n',
        ),
      },
    );
    const result = await service.createReplyDraft('work', 'INBOX', 7, { text: 'Reply' });
    expect(result.references).toEqual(['<m0@x>', '<m2@x>']);
    const header = referencesHeaderValue(imap);
    expect(header).toBe('<m0@x> <m2@x>');
    expect(header.split('<m2@x>')).toHaveLength(2);
  });

  it('drops invalid/oversized References tokens and caps the list at 100 with the Message-ID last', async () => {
    const many = Array.from({ length: 150 }, (_, i) => `<m${i}@x>`).join(' ');
    const oversized = `<${'a'.repeat(1000)}@x>`;
    const source = Buffer.from(
      [
        'From: alice@example.org',
        'Subject: Report',
        'Message-ID: <final@x>',
        `References: <bad"token@x> <bad\u0001ctl@x> <bäd@x> <bad:colon@x> <bad\\back@x> ${oversized} ${many}`,
        '',
        'Body text',
      ].join('\r\n') + '\r\n',
    );
    const { service, imap } = setupReply(
      { allow: ['alice@example.org'] },
      {
        // Envelope references carry the CRLF/quote-bearing token (a literal
        // CRLF cannot live inside a source header token); the rest of the
        // invalid/oversized/>100 tokens come from the source References header.
        envelope: { messageId: undefined, references: ['<bad\r\n"inject@x>'] },
        source,
      },
    );
    const result = await service.createReplyDraft('work', 'INBOX', 7, { text: 'Reply' });
    expect(result.inReplyTo).toBe('<final@x>');
    expect(result.references).toHaveLength(100);
    expect(result.references?.[0]).toBe('<m51@x>');
    expect(result.references?.[99]).toBe('<final@x>');

    const header = referencesHeaderValue(imap);
    const tokens = header.match(/<[^>\s]*>/g) ?? [];
    expect(tokens).toHaveLength(100);
    expect(tokens[0]).toBe('<m51@x>');
    expect(tokens.at(-1)).toBe('<final@x>');
    expect(header).not.toContain('"');
    expect(header).not.toContain('\u0001');
    expect(header).not.toContain('ä');
    expect(header).not.toContain('bad');
    expect(header).not.toContain('inject');
    expect(header).not.toContain('a'.repeat(100));
    expect(appendedMime(imap)).not.toContain('\u0001');
    expect(imap.append).toHaveBeenCalledTimes(1);
  });

  it('creates the draft without threading headers when the original Message-ID is oversized', async () => {
    const oversized = `<${'a'.repeat(5000)}@x>`;
    const { service, imap } = setupReply(
      { allow: ['alice@example.org'] },
      {
        // Giant-ID seam: the fake envelope messageId field (the source has no
        // Message-ID/reference headers to fall back to, so all sources drop it).
        envelope: { messageId: oversized, references: undefined },
        source: Buffer.from('From: alice@example.org\r\nSubject: Report\r\n\r\nBody text\r\n'),
      },
    );
    const result = await service.createReplyDraft('work', 'INBOX', 7, { text: 'Reply' });
    expect(result.folder).toBe('Drafts');
    expect(result.inReplyTo).toBeUndefined();
    expect(result.references).toBeUndefined();
    const mime = appendedMime(imap);
    expect(mime).not.toMatch(/^In-Reply-To:/m);
    expect(mime).not.toMatch(/^References:/m);
    expect(imap.append).toHaveBeenCalledTimes(1);
  });

  it('does not expand a leading-@ envelope From as a recipient list', async () => {
    const { service, imap } = setupReply(
      { allow: ['alice@example.org'], recipientLists: { team: ['alice@example.org'] } },
      { envelope: { from: [{ address: '@team' }] } },
    );
    await expect(service.createReplyDraft('work', 'INBOX', 7, { text: 'Nope' })).rejects.toThrow(
      /no usable From address/,
    );
    expect(imap.append).not.toHaveBeenCalled();
  });

  it('drops a leading-@ envelope Cc instead of expanding it, preserving valid Cc entries', async () => {
    const { service, imap } = setupReply(
      {
        allow: ['alice@example.org', 'carol@example.org', 'bob@example.org'],
        recipientLists: { team: ['bob@example.org'] },
      },
      { envelope: { cc: [{ address: '@team' }, { address: 'carol@example.org' }] } },
    );
    const result = await service.createReplyDraft('work', 'INBOX', 7, { text: 'With cc', includeCc: true });
    expect(result.preview.cc).toEqual(['carol@example.org']);
    const mime = appendedMime(imap);
    expect(mime).toContain('Cc: carol@example.org');
    expect(mime).not.toContain('bob@example.org');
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

describe('hasIdleCapability (imapflow dist semantics)', () => {
  // Matrix derived from the installed imapflow 2.12.2 dist (tools.js):
  // hasCapability(conn, 'IDLE') = capabilities.has('IDLE'), else IDLE is in
  // IMAP4REV2_FOLDED_CAPABILITIES so the result is isRev2Active(conn) =
  // enabled.has('IMAP4REV2') || (capabilities.has('IMAP4rev2') &&
  // !capabilities.has('IMAP4rev1')). Capability tokens reach the map
  // uppercased by the dist parser, with rev tokens stored as
  // 'IMAP4rev1'/'IMAP4rev2'.
  const caps = (...names: string[]) => new Map(names.map((name) => [name, true] as const));
  const enabledSet = (...names: string[]) => new Set(names);

  it('plain IDLE token', () => {
    expect(hasIdleCapability({ capabilities: caps('IDLE'), enabled: enabledSet() })).toBe(true);
  });

  it('no IDLE and no rev2 activity', () => {
    expect(hasIdleCapability({ capabilities: caps('UIDPLUS'), enabled: enabledSet() })).toBe(false);
    expect(hasIdleCapability({ capabilities: caps(), enabled: enabledSet() })).toBe(false);
  });

  it('enabled IMAP4REV2 folds IDLE in (no IDLE token needed)', () => {
    expect(hasIdleCapability({ capabilities: caps('UIDPLUS'), enabled: enabledSet('IMAP4REV2') })).toBe(true);
    // Enabled rev2 wins even when rev1 is also advertised.
    expect(hasIdleCapability({ capabilities: caps('IMAP4rev2', 'IMAP4rev1'), enabled: enabledSet('IMAP4REV2') })).toBe(true);
  });

  it('rev2-only server (IMAP4rev2 without IMAP4rev1) folds IDLE in', () => {
    expect(hasIdleCapability({ capabilities: caps('IMAP4rev2'), enabled: enabledSet() })).toBe(true);
  });

  it('IMAP4rev2 advertised alongside IMAP4rev1 is not rev2-active without ENABLE or a plain IDLE token', () => {
    expect(hasIdleCapability({ capabilities: caps('IMAP4rev2', 'IMAP4rev1'), enabled: enabledSet() })).toBe(false);
    expect(hasIdleCapability({ capabilities: caps('IMAP4rev1'), enabled: enabledSet() })).toBe(false);
    // ...but the plain token still qualifies that same session.
    expect(hasIdleCapability({ capabilities: caps('IDLE', 'IMAP4rev2', 'IMAP4rev1'), enabled: enabledSet() })).toBe(true);
  });

  it('tokens are exact (the dist parser uppercases them before storage)', () => {
    expect(hasIdleCapability({ capabilities: caps('idle'), enabled: enabledSet() })).toBe(false);
  });

  it('missing collections never throw and report no IDLE', () => {
    expect(hasIdleCapability({})).toBe(false);
    expect(hasIdleCapability({ capabilities: undefined, enabled: undefined })).toBe(false);
    expect(hasIdleCapability({ capabilities: caps('IDLE') })).toBe(true);
  });

  it('the default backoff-reset threshold is 30s', () => {
    expect(WATCH_IDLE_RESET_MS).toBe(30_000);
  });
});

describe('MailService.watchMailbox (IDLE watcher)', () => {
  it('wakes on the exists event via a dedicated read-only client', async () => {
    const { service, clients } = makeWatchService();
    const onWake = vi.fn();
    const unsubscribe = service.watchMailbox('work', 'INBOX', onWake);
    await waitForCondition(() => clients[0]?.idleDeferreds.length === 1, 'watcher idle started');
    expect(clients).toHaveLength(1);
    expect(clients[0]?.connect).toHaveBeenCalledTimes(1);
    expect(clients[0]?.mailboxOpen).toHaveBeenCalledWith('INBOX', { readOnly: true });
    clients[0]?.emit('exists', { path: 'INBOX', count: 2, prevCount: 1 });
    expect(onWake).toHaveBeenCalledTimes(1);
    unsubscribe();
    await waitForCondition(() => (clients[0]?.close.mock.calls.length ?? 0) === 1, 'watcher closed on unsubscribe');
    expect(clients[0]?.logout).toHaveBeenCalledTimes(1);
  });

  it('wakes when idle() settles and re-idles after the rapid-return backoff', async () => {
    const { service, clients } = makeWatchService();
    const onWake = vi.fn();
    const unsubscribe = service.watchMailbox('work', 'INBOX', onWake);
    await waitForCondition(() => clients[0]?.idleDeferreds.length === 1, 'first idle started');
    clients[0]?.resolveIdle(0, undefined);
    await waitForCondition(() => onWake.mock.calls.length === 1, 'wake on idle settle');
    await waitForCondition(() => (clients[0]?.idleDeferreds.length ?? 0) >= 2, 'second idle started');
    expect(onWake).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('shares one dedicated client per (account, mailbox) and closes it at the last unsubscribe', async () => {
    const { service, clients, imapFactory } = makeWatchService();
    const first = vi.fn();
    const second = vi.fn();
    const unsubscribeFirst = service.watchMailbox('work', 'INBOX', first);
    const unsubscribeSecond = service.watchMailbox('work', 'INBOX', second);
    await waitForCondition(() => clients[0]?.idleDeferreds.length === 1, 'shared watcher idle started');
    expect(clients).toHaveLength(1);
    expect(imapFactory).toHaveBeenCalledTimes(1);
    expect(imapFactory.mock.calls[0]?.[3]).toEqual({
      disableAutoIdle: true,
      socketTimeout: WATCHER_SOCKET_TIMEOUT_MS,
    });
    clients[0]?.emit('exists', { path: 'INBOX', count: 3, prevCount: 2 });
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);

    unsubscribeFirst();
    clients[0]?.emit('exists', { path: 'INBOX', count: 4, prevCount: 3 });
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(2);
    expect(clients[0]?.close).not.toHaveBeenCalled();

    unsubscribeSecond();
    unsubscribeSecond(); // idempotent
    await waitForCondition(() => (clients[0]?.close.mock.calls.length ?? 0) === 1, 'shared watcher closed');
    expect(clients[0]?.logout).toHaveBeenCalledTimes(1);
    expect(clients).toHaveLength(1);
  });

  it('missing IDLE capability stops quietly: no throw, no idle loop, polling path unaffected', async () => {
    const { service, clients } = makeWatchService({
      customizeClient: (client) => {
        client.capabilities = new Map<string, boolean | number>([['UIDPLUS', true]]);
      },
    });
    const onWake = vi.fn();
    let unsubscribe: (() => void) | undefined;
    expect(() => {
      unsubscribe = service.watchMailbox('work', 'INBOX', onWake);
    }).not.toThrow();
    await waitForCondition(() => (clients[0]?.close.mock.calls.length ?? 0) === 1, 'capability-missing watcher closed');
    expect(clients[0]?.mailboxOpen).not.toHaveBeenCalled();
    expect(clients[0]?.idle).not.toHaveBeenCalled();
    clients[0]?.emit('exists', { path: 'INBOX', count: 9, prevCount: 8 });
    expect(onWake).not.toHaveBeenCalled();
    // Polling path (shared connection) is unaffected by the dead watcher.
    await expect(service.watchSnapshot('work', 'INBOX')).resolves.toEqual({ uidValidity: 12345, uidNext: 1 });
    await delay(30);
    // The watcher itself made exactly one attempt and did not retry-loop.
    expect(clients[0]?.connect).toHaveBeenCalledTimes(1);
    expect(onWake).not.toHaveBeenCalled();
    unsubscribe?.();
    expect(clients[0]?.close).toHaveBeenCalledTimes(1);
  });

  it('mailbox-not-found on open stops the watcher quietly without retries', async () => {
    const { service, clients } = makeWatchService({
      customizeClient: (client) => {
        client.mailboxOpen.mockRejectedValue(Object.assign(new Error('no such mailbox'), { code: 'NotFound' }));
      },
    });
    const onWake = vi.fn();
    expect(() => service.watchMailbox('work', 'Missing', onWake)).not.toThrow();
    await waitForCondition(() => (clients[0]?.close.mock.calls.length ?? 0) === 1, 'missing-mailbox watcher closed');
    await delay(30);
    expect(clients).toHaveLength(1);
    expect(onWake).not.toHaveBeenCalled();
  });

  it('connect failure reconnects with a new client after backoff while subscribed', async () => {
    const { service, clients } = makeWatchService({
      customizeClient: (client, index) => {
        if (index === 0) client.connect.mockRejectedValue(new Error('connection refused'));
      },
    });
    const onWake = vi.fn();
    const unsubscribe = service.watchMailbox('work', 'INBOX', onWake);
    await waitForCondition(() => (clients[1]?.idleDeferreds.length ?? 0) === 1, 'reconnected watcher idle');
    expect(clients).toHaveLength(2);
    expect(clients[0]?.close).toHaveBeenCalledTimes(1);
    clients[1]?.emit('exists', { path: 'INBOX', count: 1, prevCount: 0 });
    expect(onWake).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('idle() rejection closes the client and reconnects a new one', async () => {
    const { service, clients } = makeWatchService();
    const onWake = vi.fn();
    const unsubscribe = service.watchMailbox('work', 'INBOX', onWake);
    await waitForCondition(() => clients[0]?.idleDeferreds.length === 1, 'first idle started');
    clients[0]?.rejectIdle(0, new Error('socket dropped'));
    await waitForCondition(() => (clients[1]?.idleDeferreds.length ?? 0) === 1, 'reconnected idle after rejection');
    expect(clients).toHaveLength(2);
    expect(clients[0]?.close).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('idle() returning false is treated as a failure and reconnects', async () => {
    const { service, clients } = makeWatchService();
    const onWake = vi.fn();
    const unsubscribe = service.watchMailbox('work', 'INBOX', onWake);
    await waitForCondition(() => clients[0]?.idleDeferreds.length === 1, 'first idle started');
    clients[0]?.resolveIdle(0, false);
    await waitForCondition(() => (clients[1]?.idleDeferreds.length ?? 0) === 1, 'reconnected idle after false');
    expect(clients).toHaveLength(2);
    unsubscribe();
  });

  it('an error event wakes once and reconnects on the following idle settle', async () => {
    const { service, clients } = makeWatchService();
    const onWake = vi.fn();
    const unsubscribe = service.watchMailbox('work', 'INBOX', onWake);
    await waitForCondition(() => clients[0]?.idleDeferreds.length === 1, 'first idle started');
    clients[0]?.emit('error', new Error('connection terminated'));
    expect(onWake).toHaveBeenCalledTimes(1);
    clients[0]?.resolveIdle(0, undefined);
    await waitForCondition(() => (clients[1]?.idleDeferreds.length ?? 0) === 1, 'reconnected idle after error event');
    expect(onWake).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('unsubscribe during reconnect backoff stops everything (no further clients)', async () => {
    const { service, clients } = makeWatchService({
      watchBackoffBaseMs: 80,
      watchBackoffMaxMs: 80,
      customizeClient: (client, index) => {
        if (index === 0) client.connect.mockRejectedValue(new Error('connection refused'));
      },
    });
    const onWake = vi.fn();
    const unsubscribe = service.watchMailbox('work', 'INBOX', onWake);
    await waitForCondition(() => (clients[0]?.connect.mock.calls.length ?? 0) === 1, 'first connect attempted');
    await waitForCondition(() => (clients[0]?.close.mock.calls.length ?? 0) === 1, 'failed client closed before backoff');
    unsubscribe();
    await delay(200);
    expect(clients).toHaveLength(1);
    expect(onWake).not.toHaveBeenCalled();
  });

  it('rapid idle() returns are backed off, not hot-looped', async () => {
    const { service, clients } = makeWatchService({
      watchBackoffBaseMs: 5,
      watchBackoffMaxMs: 20,
      customizeClient: (client) => {
        client.idle.mockResolvedValue(undefined);
      },
    });
    const onWake = vi.fn();
    const unsubscribe = service.watchMailbox('work', 'INBOX', onWake);
    await delay(120);
    const idleCalls = clients[0]?.idle.mock.calls.length ?? 0;
    expect(idleCalls).toBeGreaterThanOrEqual(2);
    expect(idleCalls).toBeLessThanOrEqual(25);
    unsubscribe();
  });

  it('an idle() settle at/above the reset threshold skips the backoff sleep', async () => {
    const { service, clients } = makeWatchService({
      // A huge backoff must NOT be slept after a qualifying settle.
      watchBackoffBaseMs: 5_000,
      watchBackoffMaxMs: 5_000,
      watchIdleResetMs: 10,
      customizeClient: (client) => {
        client.idle.mockImplementation(async () => {
          await delay(25);
        });
      },
    });
    const onWake = vi.fn();
    const unsubscribe = service.watchMailbox('work', 'INBOX', onWake);
    // Second idle starts promptly (~25 ms settle), not after a 5 s backoff.
    await waitForCondition(() => (clients[0]?.idle.mock.calls.length ?? 0) >= 2, 'second idle after long settle');
    unsubscribe();
  });

  it('many rapid idle/backoff cycles retain no abort listeners; unsubscribe closes exactly once', async () => {
    const { service, clients } = makeWatchService({
      watchBackoffBaseMs: 5,
      watchBackoffMaxMs: 20,
      customizeClient: (client) => {
        client.idle.mockResolvedValue(undefined);
      },
    });
    const onWake = vi.fn();
    const unsubscribe = service.watchMailbox('work', 'INBOX', onWake);
    await waitForCondition(() => (clients[0]?.idle.mock.calls.length ?? 0) >= 20, 'many rapid idle cycles');
    // Read the entry's signal through the private registry (test-only cast;
    // no production surface exposes it): each idle race / backoff sleep
    // registers exactly one abort listener and removes it on settle, so
    // the count must stay <= 1 across cycles instead of growing per cycle.
    const internal = service as unknown as { watchers: Map<string, { controller: AbortController }> };
    const entry = [...internal.watchers.values()][0];
    expect(entry).toBeTruthy();
    const signal = entry?.controller.signal as AbortSignal;
    for (let sample = 0; sample < 20; sample++) {
      expect(getEventListeners(signal, 'abort').length).toBeLessThanOrEqual(1);
      await delay(2);
    }
    unsubscribe();
    unsubscribe(); // idempotent
    await waitForCondition(() => (clients[0]?.close.mock.calls.length ?? 0) === 1, 'watcher closed on unsubscribe');
    await delay(60);
    const idleCallsAtClose = clients[0]?.idle.mock.calls.length ?? 0;
    const wakesAtClose = onWake.mock.calls.length;
    await delay(60);
    expect(clients[0]?.close).toHaveBeenCalledTimes(1);
    expect(clients[0]?.logout).toHaveBeenCalledTimes(1);
    expect(idleCallsAtClose).toBeGreaterThanOrEqual(20);
    // No further cycles or wakes after unsubscribe, and no listener remains.
    expect(clients[0]?.idle.mock.calls.length).toBe(idleCallsAtClose);
    expect(onWake.mock.calls.length).toBe(wakesAtClose);
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
  });

  it('MailService.close() closes watcher clients and stops reconnects', async () => {
    const { service, clients } = makeWatchService();
    const onWake = vi.fn();
    service.watchMailbox('work', 'INBOX', onWake);
    await waitForCondition(() => clients[0]?.idleDeferreds.length === 1, 'watcher idle started');
    await service.close();
    expect(clients[0]?.close).toHaveBeenCalledTimes(1);
    expect(clients[0]?.logout).toHaveBeenCalledTimes(1);
    await delay(30);
    expect(clients).toHaveLength(1);
    clients[0]?.emit('exists', { path: 'INBOX', count: 5, prevCount: 4 });
    expect(onWake).not.toHaveBeenCalled();
  });

  it('unknown account and invalid mailbox never throw and create no client', () => {
    const { service, clients } = makeWatchService();
    const onWake = vi.fn();
    expect(() => service.watchMailbox('nope', 'INBOX', onWake)).not.toThrow();
    expect(() => service.watchMailbox('work', '', onWake)).not.toThrow();
    expect(clients).toHaveLength(0);
    expect(onWake).not.toHaveBeenCalled();
  });

  it('the default factory builds the watcher client with disableAutoIdle and the large finite watcher socketTimeout', async () => {
    imapCtor.options.length = 0;
    const service = new MailService({
      config: makeConfig(),
      env: { WORK_IMAP_PASSWORD: 'imap-secret-value-that-must-never-appear' },
    });
    const unsubscribe = service.watchMailbox('work', 'INBOX', () => undefined);
    await waitForCondition(() => imapCtor.options.length === 1, 'watcher client constructed');
    expect(imapCtor.options[0]?.disableAutoIdle).toBe(true);
    // Watcher clients request WATCHER_SOCKET_TIMEOUT_MS (24 h) through the
    // constructor — never 0, which the dist normalizes to its 300 s default,
    // and never a post-construction property assignment, which would also
    // zero the IDLE continuation timer. The shared cached client keeps
    // IMAP_SOCKET_TIMEOUT_MS (asserted in the socketTimeout test above,
    // unchanged).
    expect(WATCHER_SOCKET_TIMEOUT_MS).toBe(86_400_000);
    expect(imapCtor.options[0]?.socketTimeout).toBe(WATCHER_SOCKET_TIMEOUT_MS);
    unsubscribe();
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

describe('MailService watcher against the real imapflow dist (localhost fake IMAP server)', () => {
  it('survives a delayed IDLE continuation, wakes on EXISTS without reconnecting, and closes cleanly', async () => {
    // This file mocks 'imapflow' for the other tests (constructor-arg capture
    // only — mock tests cannot see dist timer behaviour). Load a fresh
    // src/mail against the REAL dist so the default factory (buildImapClient,
    // no imapFactory override) drives a real ImapFlow client over loopback.
    // This describe is last in the file, so unmocking cannot disturb earlier
    // mock-based tests.
    vi.resetModules();
    vi.doUnmock('imapflow');
    const realMail = await import('../src/mail');

    const CAPS = 'IMAP4rev1 IDLE ENABLE NAMESPACE UIDPLUS UNSELECT';
    const state = {
      connections: 0,
      closedConnections: 0,
      idleCount: 0,
      doneCount: 0,
      plusSent: false,
      exists: 1,
      idling: false,
      idleTag: '',
    };
    const sockets = new Set<Socket>();
    let currentSocket: Socket | null = null;
    const writeLine = (socket: Socket, line: string): void => {
      if (!socket.destroyed) socket.write(`${line}\r\n`);
    };

    const server = createTcpServer((socket) => {
      state.connections += 1;
      sockets.add(socket);
      currentSocket = socket;
      let buffer = '';
      let plusTimer: ReturnType<typeof setTimeout> | null = null;
      socket.write('* OK fake IMAP ready\r\n');
      socket.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        let idx = buffer.indexOf('\r\n');
        while (idx >= 0) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          idx = buffer.indexOf('\r\n');
          if (!line) continue;
          if (/^DONE$/i.test(line.trim())) {
            state.doneCount += 1;
            state.idling = false;
            if (state.idleTag) writeLine(socket, `${state.idleTag} OK IDLE terminated`);
            state.idleTag = '';
            continue;
          }
          const parts = line.split(/\s+/);
          const tag = parts[0] ?? '';
          const cmd = (parts[1] ?? '').toUpperCase();
          switch (cmd) {
            case 'CAPABILITY':
              writeLine(socket, `* CAPABILITY ${CAPS}`);
              writeLine(socket, `${tag} OK CAPABILITY completed`);
              break;
            case 'LOGIN':
              writeLine(socket, `${tag} OK [CAPABILITY ${CAPS}] logged in`);
              break;
            case 'NAMESPACE':
              writeLine(socket, '* NAMESPACE (("" "/")) (NIL) (NIL)');
              writeLine(socket, `${tag} OK NAMESPACE completed`);
              break;
            case 'ENABLE': {
              const exts = parts.slice(2).join(' ');
              if (exts) writeLine(socket, `* ENABLED ${exts}`);
              writeLine(socket, `${tag} OK ENABLE completed`);
              break;
            }
            case 'LIST':
              writeLine(socket, '* LIST (\\HasNoChildren) "/" INBOX');
              writeLine(socket, `${tag} OK LIST completed`);
              break;
            case 'LSUB':
              writeLine(socket, '* LSUB (\\HasNoChildren) "/" INBOX');
              writeLine(socket, `${tag} OK LSUB completed`);
              break;
            case 'EXAMINE':
            case 'SELECT':
              writeLine(socket, '* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)');
              writeLine(
                socket,
                '* OK [PERMANENTFLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft \\*)] flags permitted',
              );
              writeLine(socket, `* ${state.exists} EXISTS`);
              writeLine(socket, '* 1 RECENT');
              writeLine(socket, '* OK [UIDVALIDITY 4242] UIDs valid');
              writeLine(socket, `* OK [UIDNEXT ${state.exists + 1}] predicted next UID`);
              writeLine(socket, '* OK [UNSEEN 1] first unseen');
              writeLine(socket, `${tag} OK ${cmd === 'EXAMINE' ? '[READ-ONLY]' : '[READ-WRITE]'} ${cmd} completed`);
              break;
            case 'STATUS':
              writeLine(
                socket,
                `* STATUS INBOX (MESSAGES ${state.exists} UIDNEXT ${state.exists + 1} UIDVALIDITY 4242 UNSEEN 1)`,
              );
              writeLine(socket, `${tag} OK STATUS completed`);
              break;
            case 'IDLE':
              state.idleCount += 1;
              state.idleTag = tag;
              state.idling = true;
              state.plusSent = false;
              // Deliberately delay the "+" continuation by ~80 ms: with the
              // old property-zeroing bug the real dist arms its continuation
              // timer with 0 and kills IDLE (ETIMEOUT/close) within a few ms,
              // long before this fires.
              plusTimer = setTimeout(() => {
                if (state.idling && !socket.destroyed) {
                  writeLine(socket, '+ idling');
                  state.plusSent = true;
                }
              }, 80);
              break;
            case 'LOGOUT':
              writeLine(socket, '* BYE fake logout');
              writeLine(socket, `${tag} OK LOGOUT completed`);
              setTimeout(() => socket.end(), 20);
              break;
            case 'NOOP':
              writeLine(socket, `${tag} OK NOOP completed`);
              break;
            case 'CLOSE':
            case 'UNSELECT':
              writeLine(socket, `${tag} OK ${cmd} completed`);
              break;
            default:
              writeLine(socket, `${tag} BAD unhandled command`);
          }
        }
      });
      socket.on('close', () => {
        state.closedConnections += 1;
        sockets.delete(socket);
        if (plusTimer) clearTimeout(plusTimer);
        if (currentSocket === socket) currentSocket = null;
        state.idling = false;
      });
      socket.on('error', () => undefined);
    });

    await new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(0, '127.0.0.1', () => resolveListen());
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('fake IMAP server has no TCP port');

    const service = new realMail.MailService({
      config: makeConfig({ imapHost: '127.0.0.1', imapPort: address.port, imapSecure: false }),
      env: {
        WORK_IMAP_PASSWORD: 'fake-real-imap-password',
        WORK_SMTP_PASSWORD: 'fake-real-smtp-password',
      },
      auditLog: () => undefined,
      // No imapFactory: the real default buildImapClient drives the watcher.
      watchBackoffBaseMs: 50,
      watchBackoffMaxMs: 50,
    });
    const onWake = vi.fn();
    let unsubscribe: (() => void) | undefined;
    try {
      unsubscribe = service.watchMailbox('work', 'INBOX', onWake);
      await waitForCondition(() => state.idleCount >= 1, 'real IDLE started', 4_000);
      await waitForCondition(() => state.plusSent, 'delayed IDLE + continuation sent', 4_000);
      await delay(30); // short settle for the client to process the "+"
      expect(state.connections).toBe(1);
      expect(state.closedConnections).toBe(0);
      expect(onWake).not.toHaveBeenCalled();

      if (!currentSocket) throw new Error('fake IMAP server lost the watcher socket');
      state.exists = 2;
      writeLine(currentSocket, '* 2 EXISTS');
      await waitForCondition(() => onWake.mock.calls.length >= 1, 'wake from EXISTS during IDLE', 4_000);
      await delay(50); // short settle: a spurious drop/reconnect would show here
      expect(state.connections).toBe(1);
      expect(state.idleCount).toBe(1);
      expect(state.closedConnections).toBe(0);

      unsubscribe();
      unsubscribe = undefined;
      await waitForCondition(() => state.closedConnections >= 1, 'server saw watcher connection close', 4_000);
    } finally {
      try {
        unsubscribe?.();
      } catch {
        // Teardown must not mask the test outcome.
      }
      await Promise.race([
        service.close().catch(() => undefined),
        delay(1_500),
      ]);
      for (const socket of sockets) socket.destroy();
      await Promise.race([
        new Promise<void>((resolveClose) => server.close(() => resolveClose())),
        delay(1_000),
      ]);
    }
  }, 15_000);
});
