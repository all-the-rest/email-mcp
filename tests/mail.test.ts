import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { getEventListeners } from 'node:events';
import { createServer as createTcpServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { gen, property } from '@anomaly/tear/pbt';
import { propTest } from '@anomaly/tear/pbt/vitest';
import type { Config } from '../src/config';
import { loadConfig } from '../src/config';
import {
  DEFAULT_METADATA_HEADERS,
  IMAP_SOCKET_TIMEOUT_MS,
  MAX_METADATA_HEADERS,
  MAX_METADATA_HEADER_VALUES,
  MAX_METADATA_HEADER_VALUE_LENGTH,
  MAX_RETURN_BYTES,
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

describe('MailService connection lifecycle', () => {
  it('reconnects command IMAP clients after close without evicting their replacement', async () => {
    const clients = [makeImap(), makeImap()];
    const handlers = clients.map(() => new Map<string, () => void>());
    const factory = vi.fn(() => {
      const i = factory.mock.calls.length - 1;
      const client = clients[i]!;
      return Object.assign(client, {
        on: (name: string, callback: () => void) => handlers[i]!.set(name, callback),
      }) as unknown as ImapClient;
    });
    const service = new MailService({
      config: makeConfig(), env: { WORK_IMAP_PASSWORD: 'synthetic-test-password' },
      imapFactory: factory,
    });
    try {
      expect(await service.listFolders('work')).toEqual([]);
      handlers[0]!.get('close')!();
      await Promise.all([service.listFolders('work'), service.listFolders('work')]);
      expect(factory).toHaveBeenCalledTimes(2);
      handlers[0]!.get('error')!();
      handlers[0]!.get('close')!();
      await service.listFolders('work');
      expect(factory).toHaveBeenCalledTimes(2);
      expect(clients[1]!.list).toHaveBeenCalledTimes(3);
    } finally {
      await service.close();
    }
  });

  it('resolves renewable SMTP OAuth on every send, retaining valid cached tokens', async () => {
    const config = makeConfig();
    config.accounts.work!.smtp.auth = {
      method: 'oauth2', user: 'identity@example.com', clientId: 'fixture-client',
      refreshTokenEnv: 'FIXTURE_REFRESH', tokenUrl: 'https://oauth.example.invalid/token',
    };
    const tokens: Array<string | undefined> = [];
    const transports: ReturnType<typeof makeMailer>[] = [];
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const refresh = vi.fn(async () => new Response(JSON.stringify({
      access_token: `synthetic-token-${refresh.mock.calls.length}`, expires_in: 3600,
    }), { status: 200 }));
    const service = new MailService({
      config,
      env: { FIXTURE_REFRESH: 'synthetic-refresh' },
      fetchImpl: refresh,
      smtpFactory: (_account, _config, auth) => {
        tokens.push(auth.accessToken);
        const transport = makeMailer();
        transports.push(transport);
        return transport as unknown as Mailer;
      },
      imapFactory: () => { throw Error('unexpected IMAP use'); },
      auditLog: () => undefined,
    });
    try {
      await service.sendMessage('work', { mode: 'new', ...message });
      await service.sendMessage('work', { mode: 'new', ...message });
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(tokens).toEqual(['synthetic-token-1', 'synthetic-token-1']);
      now.mockReturnValue(3_602_000);
      await service.sendMessage('work', { mode: 'new', ...message });
      expect(refresh).toHaveBeenCalledTimes(2);
      expect(tokens).toEqual(['synthetic-token-1', 'synthetic-token-1', 'synthetic-token-2']);
      expect(transports).toHaveLength(3);
      for (const transport of transports) {
        expect(transport.sendMail).toHaveBeenCalledTimes(1);
        expect(transport.close).toHaveBeenCalledTimes(1);
      }
    } finally {
      now.mockRestore();
      await service.close();
    }
  });
});

describe('MailService.sendMessage', () => {
  it('never contacts SMTP or IMAP when the recipient policy denies the message', async () => {
    const { service, imapFactory, smtpFactory, mailer } = makeService(makeConfig({ allow: [] }));
    await expect(service.sendMessage('work', { mode: 'new', ...message })).rejects.toThrow(/Send denied by recipient policy/);
    expect(smtpFactory).not.toHaveBeenCalled();
    expect(imapFactory).not.toHaveBeenCalled();
    expect(mailer.sendMail).not.toHaveBeenCalled();
    expect(auditLines.join('\n')).toContain('"decision":"deny"');
  });

  it('returns only a policy preview for dryRun and opens no connection', async () => {
    const { service, imapFactory, smtpFactory, mailer } = makeService(makeConfig());
    const result = await service.sendMessage('work', { mode: 'new', ...message }, true);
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
    await service.sendMessage('work', { mode: 'new', ...forged });
    expect(mailer.sendMail).toHaveBeenCalledTimes(1);
    const options = mailer.sendMail.mock.calls[0]?.[0] as { from: string };
    expect(options.from).toBe('identity@example.com');
    expect(JSON.stringify(options)).not.toContain('attacker@evil.com');
  });

  it('does not send for a denied dryRun either', async () => {
    const { service, smtpFactory, mailer } = makeService(makeConfig({ allow: [] }));
    const result = await service.sendMessage('work', { mode: 'new', ...message }, true);
    expect(result.allowed).toBe(false);
    expect(result.dryRun).toBe(true);
    expect(smtpFactory).not.toHaveBeenCalled();
    expect(mailer.sendMail).not.toHaveBeenCalled();
  });

  it('allows a dryRun to the account own address with empty allow when allowSelf is set', async () => {
    const { service, imapFactory, smtpFactory, mailer } = makeService(makeConfig({ allow: [], allowSelf: true }));
    const result = await service.sendMessage(
      'work',
      { mode: 'new', to: ['Identity@Example.COM'], subject: 'Self', text: 'Body' },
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
      { mode: 'new', to: ['identity@example.com'], subject: 'Not self', text: 'Body' },
      true,
    );
    expect(result).toMatchObject({ dryRun: true, allowed: false, from: 'other@example.com' });
    expect(result.decisions[0]).toMatchObject({ allowed: false, reason: 'deny-by-default: no allow rules configured' });
    expect(mailer.sendMail).not.toHaveBeenCalled();
  });

  it('appends a copy to the Sent folder after a successful send', async () => {
    const { service, imap } = makeService(makeConfig());
    const result = await service.sendMessage('work', { mode: 'new', ...message });
    expect(result.sentCopy).toMatchObject({ folder: 'Sent', uid: 42, ok: true });
    expect(imap.append).toHaveBeenCalledWith('Sent', expect.any(Buffer), ['\\Seen']);
  });

  it('sends a reply with threading headers resolved from the original over PEEK', async () => {
    const { service, imap, mailer, smtpFactory } = makeService(makeConfig({ allow: ['alice@example.org'] }));
    imap.fetchOne.mockResolvedValue({
      uid: 7,
      envelope: {
        subject: 'Report',
        from: [{ name: 'Alice', address: 'alice@example.org' }],
        messageId: '<m1@example.org>',
        references: '<m0@example.org>',
        date: new Date('2026-01-02T12:00:00Z'),
      },
      source: Buffer.from(
        'From: alice@example.org\r\nSubject: Report\r\nMessage-ID: <m1@example.org>\r\nReferences: <m0@example.org>\r\n\r\nBody\r\n',
      ),
      flags: [],
      internalDate: new Date('2026-01-02T12:00:00Z'),
    });
    const result = await service.sendMessage('work', {
      mode: 'reply',
      original: { mailbox: 'INBOX', uid: 7 },
      text: 'Thanks!',
    });
    expect(imap.fetchOne).toHaveBeenCalledWith(
      7,
      expect.objectContaining({ envelope: true, source: true }),
      { uid: true },
    );
    expect(result).toMatchObject({
      inReplyTo: '<m1@example.org>',
      references: ['<m0@example.org>', '<m1@example.org>'],
    });
    const options = mailer.sendMail.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(options.to).toEqual(['alice@example.org']);
    expect(options.subject).toBe('Re: Report');
    expect(options.inReplyTo).toBe('<m1@example.org>');
    expect(options.references).toEqual(['<m0@example.org>', '<m1@example.org>']);
    expect(smtpFactory).toHaveBeenCalledTimes(1);
  });

  it('applies the recipient policy to resolved reply recipients and rejects originals without Message-ID', async () => {
    const denied = makeService(makeConfig({ allow: [] }));
    denied.imap.fetchOne.mockResolvedValue({
      uid: 7,
      envelope: { subject: 'Report', from: [{ address: 'alice@example.org' }], messageId: '<m1@example.org>' },
      source: Buffer.from('From: alice@example.org\r\nMessage-ID: <m1@example.org>\r\n\r\nBody\r\n'),
      flags: [],
    });
    await expect(
      denied.service.sendMessage('work', { mode: 'reply', original: { mailbox: 'INBOX', uid: 7 }, text: 'x' }),
    ).rejects.toThrow(/Send denied by recipient policy/);
    expect(denied.mailer.sendMail).not.toHaveBeenCalled();
    expect(denied.smtpFactory).not.toHaveBeenCalled();

    const noId = makeService(makeConfig({ allow: ['alice@example.org'] }));
    noId.imap.fetchOne.mockResolvedValue({
      uid: 7,
      envelope: { subject: 'Report', from: [{ address: 'alice@example.org' }] },
      source: Buffer.from('From: alice@example.org\r\nSubject: Report\r\n\r\nBody\r\n'),
      flags: [],
    });
    await expect(
      noId.service.sendMessage('work', { mode: 'reply', original: { mailbox: 'INBOX', uid: 7 }, text: 'x' }),
    ).rejects.toThrow(/no usable Message-ID/);
    expect(noId.mailer.sendMail).not.toHaveBeenCalled();
  });

  it('requires mode and enforces new/reply argument compatibility', async () => {
    const { service, imap, smtpFactory, mailer } = makeService(makeConfig());
    await expect(service.sendMessage('work', { ...message })).rejects.toThrow(/requires mode/);
    await expect(
      service.sendMessage('work', { mode: 'new', original: { mailbox: 'INBOX', uid: 1 }, ...message }),
    ).rejects.toThrow(/does not accept original/);
    await expect(service.sendMessage('work', { mode: 'new', subject: 'S', text: 'T' })).rejects.toThrow(
      /at least one to recipient/,
    );
    await expect(service.sendMessage('work', { mode: 'reply', text: 'T' })).rejects.toThrow(/requires original/);
    expect(imap.fetchOne).not.toHaveBeenCalled();
    expect(smtpFactory).not.toHaveBeenCalled();
    expect(mailer.sendMail).not.toHaveBeenCalled();
  });

  it('reply-mode dryRun previews threading without SMTP or appending', async () => {
    const { service, imap, mailer, smtpFactory } = makeService(makeConfig({ allow: ['alice@example.org'] }));
    imap.fetchOne.mockResolvedValue({
      uid: 7,
      envelope: { subject: 'Report', from: [{ address: 'alice@example.org' }], messageId: '<m1@example.org>' },
      source: Buffer.from('From: alice@example.org\r\nMessage-ID: <m1@example.org>\r\n\r\nBody\r\n'),
      flags: [],
    });
    const result = await service.sendMessage(
      'work',
      { mode: 'reply', original: { mailbox: 'INBOX', uid: 7 }, text: 'x' },
      true,
    );
    expect(result).toMatchObject({
      dryRun: true,
      allowed: true,
      inReplyTo: '<m1@example.org>',
      references: ['<m1@example.org>'],
    });
    expect(result.to).toEqual(['alice@example.org']);
    expect(imap.fetchOne).toHaveBeenCalledTimes(1);
    expect(imap.append).not.toHaveBeenCalled();
    expect(mailer.sendMail).not.toHaveBeenCalled();
    expect(smtpFactory).not.toHaveBeenCalled();
  });

  it('does not expand a sender-controlled list reference on the SMTP reply path', async () => {
    const { service, imap, mailer } = makeService(
      makeConfig({ allow: ['alice@example.org'], recipientLists: { team: ['alice@example.org'] } }),
    );
    imap.fetchOne.mockResolvedValue({
      uid: 7,
      envelope: { subject: 'Report', from: [{ address: '@team' }], messageId: '<m1@example.org>' },
      source: Buffer.from('From: @team\r\nMessage-ID: <m1@example.org>\r\n\r\nBody\r\n'),
      flags: [],
    });
    await expect(
      service.sendMessage('work', { mode: 'reply', original: { mailbox: 'INBOX', uid: 7 }, text: 'x' }),
    ).rejects.toThrow(/no usable From address/);
    expect(mailer.sendMail).not.toHaveBeenCalled();
  });

  it('applies the policy to Bcc/Cc recipients resolved in reply mode', async () => {
    const original = {
      uid: 7,
      envelope: { subject: 'Report', from: [{ address: 'alice@example.org' }], messageId: '<m1@example.org>' },
      source: Buffer.from('From: alice@example.org\r\nMessage-ID: <m1@example.org>\r\n\r\nBody\r\n'),
      flags: [],
    };
    const denied = makeService(makeConfig({ allow: ['alice@example.org'] }));
    denied.imap.fetchOne.mockResolvedValue(original);
    await expect(
      denied.service.sendMessage('work', {
        mode: 'reply',
        original: { mailbox: 'INBOX', uid: 7 },
        text: 'x',
        bcc: ['denied@evil.example'],
      }),
    ).rejects.toThrow(/Send denied by recipient policy/);
    expect(denied.mailer.sendMail).not.toHaveBeenCalled();

    const allowed = makeService(makeConfig({ allow: ['alice@example.org', 'carol@example.org'] }));
    allowed.imap.fetchOne.mockResolvedValue(original);
    const result = await allowed.service.sendMessage(
      'work',
      { mode: 'reply', original: { mailbox: 'INBOX', uid: 7 }, text: 'x', bcc: ['carol@example.org'] },
      true,
    );
    expect(result.bcc).toEqual(['carol@example.org']);
    expect(result.decisions.map((decision) => decision.address)).toEqual(
      expect.arrayContaining(['alice@example.org', 'carol@example.org']),
    );
  });

  it('rejects raw malformed Message-IDs that mailparser would normalize on the SMTP path', async () => {
    for (const bad of ['<m1@x', '<m(a)b@x>']) {
      const { service, imap, mailer } = makeService(makeConfig({ allow: ['alice@example.org'] }));
      imap.fetchOne.mockResolvedValue({
        uid: 7,
        envelope: { subject: 'Report', from: [{ address: 'alice@example.org' }] },
        source: Buffer.from(`From: alice@example.org\r\nMessage-ID: ${bad}\r\nSubject: Report\r\n\r\nBody\r\n`),
        flags: [],
      });
      await expect(
        service.sendMessage('work', { mode: 'reply', original: { mailbox: 'INBOX', uid: 7 }, text: 'x' }),
      ).rejects.toThrow(/no usable Message-ID/);
      expect(mailer.sendMail).not.toHaveBeenCalled();
    }
  });

  it('ignores ids inside References comments in the SMTP reply options', async () => {
    const { service, imap, mailer } = makeService(makeConfig({ allow: ['alice@example.org'] }));
    imap.fetchOne.mockResolvedValue({
      uid: 7,
      envelope: { subject: 'Report', from: [{ address: 'alice@example.org' }], messageId: '<m1@example.org>' },
      source: Buffer.from(
        'From: alice@example.org\r\nMessage-ID: <m1@example.org>\r\nReferences: (prior <comment@x> thread) <real@x>\r\n\r\nBody\r\n',
      ),
      flags: [],
    });
    await service.sendMessage('work', { mode: 'reply', original: { mailbox: 'INBOX', uid: 7 }, text: 'x' });
    const options = mailer.sendMail.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(options.references).toEqual(['<real@x>', '<m1@example.org>']);
    expect(JSON.stringify(options)).not.toContain('comment@x');
  });

  it('requires a To recipient after recipient-list expansion in both modes', async () => {
    const recipientLists = { empty: [] as string[], team: ['allowed@example.com'] };

    const newMode = makeService(makeConfig({ recipientLists }));
    await expect(
      newMode.service.sendMessage('work', {
        mode: 'new',
        to: ['@empty'],
        cc: ['allowed@example.com'],
        subject: 'S',
        text: 'T',
      }),
    ).rejects.toThrow(/At least one To recipient/);
    expect(newMode.mailer.sendMail).not.toHaveBeenCalled();

    const replyMode = makeService(makeConfig({ allow: ['alice@example.org'], recipientLists }));
    replyMode.imap.fetchOne.mockResolvedValue({
      uid: 7,
      envelope: { subject: 'Report', from: [{ address: 'alice@example.org' }], messageId: '<m1@example.org>' },
      source: Buffer.from('From: alice@example.org\r\nMessage-ID: <m1@example.org>\r\n\r\nBody\r\n'),
      flags: [],
    });
    await expect(
      replyMode.service.sendMessage('work', {
        mode: 'reply',
        original: { mailbox: 'INBOX', uid: 7 },
        to: ['@empty'],
        cc: ['alice@example.org'],
        text: 'T',
      }),
    ).rejects.toThrow(/At least one To recipient/);
    expect(replyMode.mailer.sendMail).not.toHaveBeenCalled();

    const resolved = makeService(makeConfig({ recipientLists }));
    await resolved.service.sendMessage('work', {
      mode: 'new',
      to: ['@team'],
      subject: 'S',
      text: 'T',
    });
    expect(resolved.mailer.sendMail).toHaveBeenCalledTimes(1);
    const options = resolved.mailer.sendMail.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(options.to).toEqual(['allowed@example.com']);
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

  it('keeps attachments in the draft MIME', async () => {
    const { service, imap } = makeService(makeConfig());
    const result = await service.createDraft('work', {
      mode: 'new',
      to: ['allowed@example.com'],
      subject: 'With file',
      text: 'See attached',
      attachments: [
        { filename: 'note.txt', contentBase64: Buffer.from('hello').toString('base64'), contentType: 'text/plain' },
      ],
    });
    expect(result.uid).toBe(42);
    const mime = Buffer.from(imap.append.mock.calls[0]?.[1] as Buffer).toString('utf8');
    expect(mime).toContain('note.txt');
    expect(mime).toContain(Buffer.from('hello').toString('base64'));
  });

  it('keeps an allowed Bcc in the draft and never silently drops a denied one', async () => {
    const denied = makeService(makeConfig({ allow: ['allowed@example.com'] }));
    await expect(
      denied.service.createDraft('work', {
        mode: 'new',
        to: ['allowed@example.com'],
        bcc: ['denied@evil.example'],
        subject: 'S',
        text: 'T',
      }),
    ).rejects.toThrow(/Draft denied by recipient policy/);
    expect(denied.imap.append).not.toHaveBeenCalled();

    const allowed = makeService(makeConfig({ allow: ['allowed@example.com', 'carol@example.com'] }));
    const result = await allowed.service.createDraft('work', {
      mode: 'new',
      to: ['allowed@example.com'],
      bcc: ['carol@example.com'],
      subject: 'S',
      text: 'T',
    });
    expect(result.preview.bcc).toEqual(['carol@example.com']);
    const mime = Buffer.from(allowed.imap.append.mock.calls[0]?.[1] as Buffer).toString('utf8');
    expect(mime).toContain('Bcc: carol@example.com');
  });
});

describe('MailService.createDraft (reply mode)', () => {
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
      // Bare (unbracketed) on purpose: the reply must bracket-normalize it.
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

  function reply(service: ReturnType<typeof setupReply>['service'], extra: Record<string, unknown> = {}) {
    return service.createDraft('work', {
      mode: 'reply',
      mailbox: 'INBOX',
      uid: 7,
      text: 'Thanks!',
      ...extra,
    } as Parameters<typeof service.createDraft>[1]);
  }

  function appendedMime(imap: ReturnType<typeof setupReply>['imap']): string {
    const mime = imap.append.mock.calls[0]?.[1];
    expect(Buffer.isBuffer(mime)).toBe(true);
    return Buffer.from(mime as Buffer).toString('utf8');
  }

  /** Unfolded References header value of the appended draft ('' when absent). */
  function referencesHeaderValue(imap: ReturnType<typeof setupReply>['imap']): string {
    const unfolded = appendedMime(imap).replace(/\r?\n[ \t]+/g, ' ');
    return unfolded.match(/^References:[ \t]*(.*)$/m)?.[1]?.trim() ?? '';
  }

  it('creates a threaded reply draft in Drafts with quoted original, never touching SMTP', async () => {
    const { service, imap, mailer, smtpFactory } = setupReply({ allow: ['alice@example.org'] });
    const result = await reply(service);

    expect(result).toMatchObject({
      account: 'work',
      folder: 'Drafts',
      uid: 42,
      dryRun: false,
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
    const { service } = setupReply(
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
    const result = await reply(service, { text: 'Hi both' });
    expect(result.preview.to).toEqual(['alice@example.org', 'bob@example.org']);
  });

  it('keeps an existing Re: subject unchanged and honours a subject override', async () => {
    const already = setupReply({ allow: ['alice@example.org'] }, { envelope: { subject: 'Re: Report' } });
    const kept = await reply(already.service, { text: 'Again' });
    expect(kept.preview.subject).toBe('Re: Report');
    expect(appendedMime(already.imap)).not.toContain('Re: Re:');

    const overridden = setupReply({ allow: ['alice@example.org'] });
    const result = await reply(overridden.service, { text: 'Custom', subject: 'Custom subject' });
    expect(result.preview.subject).toBe('Custom subject');
    expect(appendedMime(overridden.imap)).toContain('Subject: Custom subject');
  });

  it('omits Cc by default and preserves it minus own address and sender when includeCc is set', async () => {
    const without = setupReply({ allow: ['alice@example.org'] });
    const plain = await reply(without.service, { text: 'No cc' });
    expect(plain.preview.cc).toEqual([]);
    expect(appendedMime(without.imap)).not.toContain('\nCc:');

    const withCc = setupReply({ allow: ['alice@example.org', 'carol@example.org'] });
    const copied = await reply(withCc.service, { text: 'With cc', includeCc: true });
    expect(copied.preview.cc).toEqual(['carol@example.org']);
    const mime = appendedMime(withCc.imap);
    expect(mime).toContain('Cc: carol@example.org');
    // Own address is excluded from Cc (it still appears as the draft's From header).
    expect(mime).not.toContain('Cc: identity@example.com');
  });

  it('skips the quote block with quote:false or when the original has no text', async () => {
    const noQuote = setupReply({ allow: ['alice@example.org'] });
    await reply(noQuote.service, { text: 'Bare reply', quote: false });
    expect(appendedMime(noQuote.imap)).not.toContain('Original message');
    expect(appendedMime(noQuote.imap)).not.toContain('> Hello Alice');

    const noText = setupReply(
      { allow: ['alice@example.org'] },
      { source: Buffer.from('From: alice@example.org\r\nSubject: Report\r\nMessage-ID: <m1@example.org>\r\n\r\n') },
    );
    const result = await reply(noText.service, { text: 'Still a draft' });
    expect(result.folder).toBe('Drafts');
    expect(noText.imap.append).toHaveBeenCalledTimes(1);
    expect(appendedMime(noText.imap)).not.toContain('Original message');
  });

  it('rejects a reply when the original has no usable Message-ID instead of creating an unrelated draft', async () => {
    const { service, imap } = setupReply(
      { allow: ['alice@example.org'] },
      {
        envelope: { messageId: undefined, references: undefined },
        source: Buffer.from('From: alice@example.org\r\nSubject: Report\r\n\r\nBody text\r\n'),
      },
    );
    await expect(reply(service, { text: 'Plain reply' })).rejects.toThrow(/no usable Message-ID/);
    expect(imap.append).not.toHaveBeenCalled();
  });

  it('rejects malformed short Message-IDs on both the draft and send reply paths', async () => {
    const noIdSource = Buffer.from('From: alice@example.org\r\nSubject: Report\r\n\r\nBody text\r\n');
    for (const bad of ['not a message id', '<>', 'a@', '@b', 'a b@c']) {
      const draft = setupReply(
        { allow: ['alice@example.org'] },
        { envelope: { messageId: bad, references: undefined }, source: noIdSource },
      );
      await expect(reply(draft.service, { text: 'Reply' })).rejects.toThrow(/no usable Message-ID/);
      expect(draft.imap.append).not.toHaveBeenCalled();

      const send = makeService(makeConfig({ allow: ['alice@example.org'] }));
      send.imap.fetchOne.mockResolvedValue({
        uid: 7,
        envelope: { subject: 'Report', from: [{ address: 'alice@example.org' }], messageId: bad },
        source: noIdSource,
        flags: [],
      });
      await expect(
        send.service.sendMessage('work', { mode: 'reply', original: { mailbox: 'INBOX', uid: 7 }, text: 'x' }),
      ).rejects.toThrow(/no usable Message-ID/);
      expect(send.mailer.sendMail).not.toHaveBeenCalled();
    }
  });

  it('rejects raw malformed Message-IDs that mailparser would normalize', async () => {
    for (const bad of ['<m1@x', '<m(a)b@x>']) {
      const { service, imap } = setupReply(
        { allow: ['alice@example.org'] },
        {
          envelope: { messageId: undefined, references: undefined },
          source: Buffer.from(`From: alice@example.org\r\nMessage-ID: ${bad}\r\nSubject: Report\r\n\r\nBody\r\n`),
        },
      );
      await expect(reply(service, { text: 'R' })).rejects.toThrow(/no usable Message-ID/);
      expect(imap.append).not.toHaveBeenCalled();
    }
  });

  it('rejects a Message-ID that exists only inside a comment', async () => {
    const { service, imap } = setupReply(
      { allow: ['alice@example.org'] },
      {
        envelope: { messageId: undefined, references: undefined },
        source: Buffer.from(
          'From: alice@example.org\r\nMessage-ID: (generated <only@x>)\r\nSubject: Report\r\n\r\nBody\r\n',
        ),
      },
    );
    await expect(reply(service, { text: 'R' })).rejects.toThrow(/no usable Message-ID/);
    expect(imap.append).not.toHaveBeenCalled();
  });

  it('ignores ids inside References comments and keeps only real ones', async () => {
    const { service, imap } = setupReply(
      { allow: ['alice@example.org'] },
      {
        envelope: { references: undefined },
        source: Buffer.from(
          [
            'From: alice@example.org',
            'Subject: Report',
            'Message-ID: <m1@example.org>',
            'References: (prior <comment@x> thread) <real@x>',
            '',
            'Body',
          ].join('\r\n') + '\r\n',
        ),
      },
    );
    const result = await reply(service, { text: 'R' });
    expect(result.references).toEqual(['<real@x>', '<m1@example.org>']);
    const mime = appendedMime(imap);
    expect(mime).toContain('References: <real@x> <m1@example.org>');
    expect(mime).not.toContain('comment@x');
  });

  it('extracts only valid ids from a References value with a comment', async () => {
    const { service } = setupReply(
      { allow: ['alice@example.org'] },
      { envelope: { references: '(prior thread) <m0@example.org> junk (x)' } },
    );
    const result = await reply(service, { text: 'Reply' });
    expect(result.references).toEqual(['<m0@example.org>', '<m1@example.org>']);
    expect(result.inReplyTo).toBe('<m1@example.org>');
  });

  it('rejects a reply whose policy-denied Bcc/Cc recipients are dropped from the draft header', async () => {
    const bcc = setupReply({ allow: ['alice@example.org'] });
    await expect(reply(bcc.service, { text: 'x', bcc: ['denied@evil.example'] })).rejects.toThrow(
      /Reply draft denied by recipient policy/,
    );
    expect(bcc.imap.append).not.toHaveBeenCalled();

    const cc = setupReply(
      { allow: ['alice@example.org'] },
      { envelope: { cc: [{ address: 'denied@evil.example' }] } },
    );
    await expect(reply(cc.service, { text: 'x', includeCc: true })).rejects.toThrow(
      /Reply draft denied by recipient policy/,
    );
    expect(cc.imap.append).not.toHaveBeenCalled();
  });

  it('keeps an allowed Bcc in the reply draft and validates it like every other recipient', async () => {
    const { service, imap } = setupReply({ allow: ['alice@example.org', 'carol@example.org'] });
    const result = await reply(service, { text: 'x', bcc: ['carol@example.org'] });
    expect(result.preview.bcc).toEqual(['carol@example.org']);
    expect(result.preview.decisions.map((decision) => decision.address)).toEqual(
      expect.arrayContaining(['alice@example.org', 'carol@example.org']),
    );
    expect(appendedMime(imap)).toContain('Bcc: carol@example.org');
  });

  it('denies an external sender under the recipient policy without appending', async () => {
    const { service, imap, mailer, smtpFactory } = setupReply({ allow: [] });
    await expect(reply(service, { text: 'Nope' })).rejects.toThrow(/Reply draft denied by recipient policy/);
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
    const viaWildcard = await reply(wildcard.service, { text: 'Internal' });
    expect(viaWildcard.preview.to).toEqual(['alice@mail.example.org']);
    expect(viaWildcard.preview.decisions[0]).toMatchObject({ allowed: true, reason: 'allow:domain' });
    expect(wildcard.imap.append).toHaveBeenCalledTimes(1);

    const self = setupReply(
      { allow: [], allowSelf: true },
      { envelope: { from: [{ name: 'Me', address: 'identity@example.com' }] } },
    );
    const viaSelf = await reply(self.service, { text: 'Note to self' });
    expect(viaSelf.preview.to).toEqual(['identity@example.com']);
    expect(viaSelf.preview.decisions[0]).toMatchObject({ allowed: true, reason: 'allow:self' });
    expect(self.imap.append).toHaveBeenCalledTimes(1);
  });

  it('allows an external sender when applyToDrafts is disabled', async () => {
    const { service, imap } = setupReply({ allow: [], applyToDrafts: false });
    const result = await reply(service, { text: 'Policy off' });
    expect(result.folder).toBe('Drafts');
    expect(result.preview.decisions[0]).toMatchObject({ reason: 'recipient-policy-skipped' });
    expect(imap.append).toHaveBeenCalledTimes(1);
  });

  it('errors without appending when the message is missing or has no usable From', async () => {
    const missing = setupReply({ allow: ['alice@example.org'] });
    missing.imap.fetchOne.mockResolvedValue(false);
    await expect(reply(missing.service, { text: 'Gone' })).rejects.toThrow(/was not found in mailbox "INBOX"/);
    expect(missing.imap.append).not.toHaveBeenCalled();

    const noFrom = setupReply({ allow: ['alice@example.org'] }, { envelope: { from: [] } });
    await expect(reply(noFrom.service, { text: 'No sender' })).rejects.toThrow(/no usable From address/);
    expect(noFrom.imap.append).not.toHaveBeenCalled();
  });

  it('rejects unknown accounts, invalid mailboxes and invalid UIDs as elsewhere', async () => {
    const { service, imap } = setupReply({ allow: ['alice@example.org'] });
    await expect(service.createDraft('nope', { mode: 'reply', mailbox: 'INBOX', uid: 7, text: 'X' })).rejects.toThrow(
      /Unknown account/,
    );
    await expect(service.createDraft('work', { mode: 'reply', mailbox: '', uid: 7, text: 'X' })).rejects.toThrow(
      /Invalid mailbox/,
    );
    await expect(service.createDraft('work', { mode: 'reply', mailbox: 'INBOX', uid: 0, text: 'X' })).rejects.toThrow(
      /Invalid UID/,
    );
    await expect(service.createDraft('work', { mode: 'reply', mailbox: 'INBOX', uid: 1.5, text: 'X' })).rejects.toThrow(
      /Invalid UID/,
    );
    await expect(service.createDraft('work', { mode: 'reply', mailbox: 'INBOX', text: 'X' })).rejects.toThrow(
      /requires mailbox and uid/,
    );
    expect(imap.fetchOne).not.toHaveBeenCalled();
    expect(imap.append).not.toHaveBeenCalled();
  });

  it('rejects to/cc in reply mode (they are derived from the original)', async () => {
    const { service, imap } = setupReply({ allow: ['alice@example.org'] });
    await expect(reply(service, { to: ['alice@example.org'] })).rejects.toThrow(/derives to\/cc/);
    await expect(reply(service, { cc: ['carol@example.org'] })).rejects.toThrow(/derives to\/cc/);
    expect(imap.fetchOne).not.toHaveBeenCalled();
    expect(imap.append).not.toHaveBeenCalled();
  });

  it('dryRun returns the policy-checked preview and threading without appending', async () => {
    const { service, imap, mailer, smtpFactory } = setupReply({ allow: ['alice@example.org'] });
    const result = await reply(service, { dryRun: true });
    expect(result).toMatchObject({
      dryRun: true,
      uid: null,
      inReplyTo: '<m1@example.org>',
      references: ['<m0@example.org>', '<m1@example.org>'],
    });
    expect(result.preview.to).toEqual(['alice@example.org']);
    expect(result.preview.subject).toBe('Re: Report');
    expect(result.preview.from).toBe('identity@example.com');
    expect(result.preview.decisions[0]).toMatchObject({ allowed: true });
    // Reply preview still reads the original, but nothing is appended or sent.
    expect(imap.fetchOne).toHaveBeenCalledTimes(1);
    expect(imap.append).not.toHaveBeenCalled();
    expect(mailer.sendMail).not.toHaveBeenCalled();
    expect(smtpFactory).not.toHaveBeenCalled();
  });

  it('uses exactly "Re:" as the subject when the original subject is empty', async () => {
    const { service, imap } = setupReply(
      { allow: ['alice@example.org'] },
      {
        envelope: { subject: '' },
        source: Buffer.from('From: alice@example.org\r\nMessage-ID: <m1@example.org>\r\n\r\nBody text\r\n'),
      },
    );
    const result = await reply(service, { text: 'Reply' });
    expect(result.preview.subject).toBe('Re:');
    const mime = appendedMime(imap);
    expect(mime).toContain('Subject: Re:');
    expect(mime).not.toContain('Subject: Re: ');
  });

  it('merges References from the parsed source when the envelope has none', async () => {
    const { service } = setupReply(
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
    const result = await reply(service, { text: 'Reply' });
    expect(result.inReplyTo).toBe('<m2@x>');
    expect(result.references).toEqual(['<m0@x>', '<m1@x>', '<m2@x>']);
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
    const result = await reply(service, { text: 'Reply' });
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
    const result = await reply(service, { text: 'Reply' });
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

  it('rejects a reply when the original Message-ID is oversized', async () => {
    const oversized = `<${'a'.repeat(5000)}@x>`;
    const { service, imap } = setupReply(
      { allow: ['alice@example.org'] },
      {
        envelope: { messageId: oversized, references: undefined },
        source: Buffer.from('From: alice@example.org\r\nSubject: Report\r\n\r\nBody text\r\n'),
      },
    );
    await expect(reply(service, { text: 'Reply' })).rejects.toThrow(/no usable Message-ID/);
    expect(imap.append).not.toHaveBeenCalled();
  });

  it('does not expand a leading-@ envelope From as a recipient list', async () => {
    const { service, imap } = setupReply(
      { allow: ['alice@example.org'], recipientLists: { team: ['alice@example.org'] } },
      { envelope: { from: [{ address: '@team' }] } },
    );
    await expect(reply(service, { text: 'Nope' })).rejects.toThrow(/no usable From address/);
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
    const result = await reply(service, { text: 'With cc', includeCc: true });
    expect(result.preview.cc).toEqual(['carol@example.org']);
    const mime = appendedMime(imap);
    expect(mime).toContain('Cc: carol@example.org');
    expect(mime).not.toContain('bob@example.org');
  });
});

describe('MailService.readMessage', () => {
  function fakeDownload(source: string | Buffer) {
    return {
      content: (async function* () {
        yield Buffer.isBuffer(source) ? source : Buffer.from(source);
      })(),
    };
  }

  function bothPartsSource(text = 'plain text', html = '<p>html text</p>'): Buffer {
    return Buffer.from(
      [
        'From: alice@example.org',
        'Subject: Both parts',
        'MIME-Version: 1.0',
        'Content-Type: multipart/alternative; boundary="alt"',
        '',
        '--alt',
        'Content-Type: text/plain; charset=utf-8',
        '',
        text,
        '--alt',
        'Content-Type: text/html; charset=utf-8',
        '',
        html,
        '--alt--',
        '',
      ].join('\r\n'),
    );
  }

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

  it('returns only the requested representations (text by default)', async () => {
    const { service, imap } = makeService(makeConfig());
    imap.download.mockImplementation(async () => fakeDownload(bothPartsSource()));

    const textOnly = await service.readMessage('work', 'INBOX', 7);
    expect(textOnly.text).toBe('plain text');
    expect(textOnly).not.toHaveProperty('html');
    expect(textOnly).not.toHaveProperty('htmlTruncated');

    const htmlOnly = await service.readMessage('work', 'INBOX', 7, { format: 'html' });
    expect(htmlOnly.html).toBe('<p>html text</p>');
    expect(htmlOnly).not.toHaveProperty('text');

    const both = await service.readMessage('work', 'INBOX', 7, { format: 'both' });
    expect(both.text).toBe('plain text');
    expect(both.html).toBe('<p>html text</p>');
  });

  it('exposes availableFormats so an HTML-only message is recognizable in default text mode', async () => {
    const { service, imap } = makeService(makeConfig());
    imap.download.mockImplementation(async () =>
      fakeDownload(
        [
          'From: alice@example.org',
          'Subject: Html only',
          'MIME-Version: 1.0',
          'Content-Type: text/html; charset=utf-8',
          '',
          '<div><br></div>',
        ].join('\r\n'),
      ),
    );
    const result = await service.readMessage('work', 'INBOX', 7);
    expect(result.availableFormats).toEqual(['html']);
    expect(result).not.toHaveProperty('text');
    expect(result).not.toHaveProperty('html');
    const html = await service.readMessage('work', 'INBOX', 7, { format: 'html' });
    expect(html.html).toBe('<div><br></div>');
  });

  it('does not report a synthesized text part as available for HTML-only <p>Hello</p>', async () => {
    const { service, imap } = makeService(makeConfig());
    imap.download.mockImplementation(async () =>
      fakeDownload(
        [
          'From: alice@example.org',
          'Subject: Html only',
          'MIME-Version: 1.0',
          'Content-Type: text/html; charset=utf-8',
          '',
          '<p>Hello</p>',
        ].join('\r\n'),
      ),
    );
    const result = await service.readMessage('work', 'INBOX', 7);
    // mailparser synthesizes text "Hello" from the html part.
    expect(result.availableFormats).toEqual(['html']);
  });

  it.each([
    {
      name: 'nested multipart closing boundary and outer sibling',
      source: ['MIME-Version: 1.0', 'Content-Type: multipart/alternative;',
        ' boundary="OUTER"', '', '--OUTER', 'Content-Type: multipart/related; boundary="INNER"',
        '', '--INNER', 'Content-Type: text/plain', '', 'plain', '--INNER--',
        '--OUTER', 'Content-Type: text/html', '', '<p>html</p>', '--OUTER--', ''].join('\r\n'),
      expected: ['text', 'html'],
    },
    {
      name: 'plain text signature and header-like body text',
      source: ['Content-Type: text/plain', '', 'Hi', '-- ', 'Content-Type: text/html', '', 'Bye'].join('\r\n'),
      expected: ['text'],
    },
    {
      name: 'non-matching delimiter and attachment',
      source: ['MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="BOUND"', '', '--BOUND',
        'Content-Type: text/plain', '', 'plain', '--BOUNDEXTRA', 'Content-Type: text/html', '',
        'not a MIME part', '--BOUND', 'Content-Type: text/html',
        'Content-Disposition: attachment; filename="page.html"', '', '<p>attachment</p>', '--BOUND--', ''].join('\r\n'),
      expected: ['text'],
    },
  ])('reports only real message body formats: $name', async ({ source, expected }) => {
    const { service, imap } = makeService(makeConfig());
    imap.download.mockImplementation(async () => fakeDownload(source));
    const result = await service.readMessage('work', 'INBOX', 7);
    expect(result.availableFormats).toEqual(expected);
  });

  it('truncates each representation at maxBytes and flags it', async () => {
    const { service, imap } = makeService(makeConfig());
    imap.download.mockImplementation(async () => fakeDownload(bothPartsSource('äää', '<b>äää</b>')));
    const result = await service.readMessage('work', 'INBOX', 7, { format: 'both', maxBytes: 3 });
    // 'ä' is 2 UTF-8 bytes: a 3-byte cap keeps one complete code point, never a split one.
    expect(result.text).toBe('ä');
    expect(Buffer.byteLength(result.text ?? '', 'utf8')).toBeLessThanOrEqual(3);
    expect(result.textTruncated).toBe(true);
    expect(result.html).toBe('<b>');
    expect(result.htmlTruncated).toBe(true);
    expect(result.text).not.toContain('\uFFFD');
  });

  propTest(
    'returns the longest complete Unicode prefix for each requested representation',
    { maxRuns: 100 },
    property(
      gen.array(gen.constantFrom('a', 'ä', '中', '🙂', 'e\u0301'), { minLength: 1, maxLength: 12 }),
      gen.int({ min: 1, max: 40 }),
      async (characters, maxBytes) => {
        const body = characters.join('');
        const { service, imap } = makeService(makeConfig());
        imap.download.mockImplementation(async () => fakeDownload(bothPartsSource(body, `<p>${body}</p>`)));
        const full = await service.readMessage('work', 'INBOX', 7, { format: 'both' });
        const limited = await service.readMessage('work', 'INBOX', 7, { format: 'both', maxBytes });
        for (const [original, prefix, truncated] of [
          [full.text, limited.text, limited.textTruncated],
          [full.html, limited.html, limited.htmlTruncated],
        ] as const) {
          expect(original).toBeDefined();
          expect(prefix).toBeDefined();
          expect(original!.startsWith(prefix!), 'prefix').toBe(true);
          expect(prefix, 'no-split-code-point').not.toContain('\uFFFD');
          expect(Buffer.byteLength(prefix!), 'byte-cap').toBeLessThanOrEqual(maxBytes);
          expect(truncated, 'truncation-flag').toBe(Buffer.byteLength(original!) > maxBytes);
          const next = Array.from(original!.slice(prefix!.length))[0];
          if (next !== undefined) {
            expect(Buffer.byteLength(prefix! + next), 'maximal-complete-prefix').toBeGreaterThan(maxBytes);
          }
        }
      },
    ),
  );

  propTest(
    'classifies generated nested MIME body representations independently of attachments',
    { maxRuns: 100 },
    property(
      gen.constantFrom('text', 'html', 'both'),
      gen.constantFrom('text/plain', 'text/html'),
      gen.bool(),
      gen.int({ min: 1, max: 999 }),
      async (bodyKind, attachmentType, attachmentFirst, suffix) => {
        const outer = `outer-${suffix}`;
        const inner = `inner-${suffix}`;
        const text = bodyKind !== 'html' ? [`--${inner}`, 'Content-Type: text/plain', '', 'Text body'] : [];
        const html = bodyKind !== 'text' ? [`--${inner}`, 'Content-Type: text/html', '', '<p>HTML body</p>'] : [];
        const body = [`--${outer}`, `Content-Type: multipart/alternative; boundary="${inner}"`, '', ...text, ...html, `--${inner}--`];
        const attachment = [`--${outer}`, `Content-Type: ${attachmentType}`, 'Content-Disposition: attachment; filename="notes.txt"', '', 'Separate attachment'];
        const source = ['MIME-Version: 1.0', `Content-Type: multipart/mixed; boundary="${outer}"`, '',
          ...(attachmentFirst ? [...attachment, ...body] : [...body, ...attachment]), `--${outer}--`, ''].join('\r\n');
        const { service, imap } = makeService(makeConfig());
        imap.download.mockImplementation(async () => fakeDownload(source));
        const result = await service.readMessage('work', 'INBOX', 7, { format: 'both' });
        expect(result.availableFormats, 'actual-body-representations').toEqual(bodyKind === 'both' ? ['text', 'html'] : [bodyKind]);
        expect(result.attachments, 'attachment-retained').toHaveLength(1);
      },
    ),
  );

  it('reports no truncation when content fits maxBytes', async () => {
    const { service, imap } = makeService(makeConfig());
    imap.download.mockImplementation(async () => fakeDownload(bothPartsSource('short')));
    const result = await service.readMessage('work', 'INBOX', 7);
    expect(result.text).toBe('short');
    expect(result.textTruncated).toBe(false);
  });

  it('lists attachment metadata with stable indexes but no content, headers or raw fields', async () => {
    const { service, imap } = makeService(makeConfig());
    imap.download.mockImplementation(async () => fakeDownload(bothPartsSource()));
    const result = await service.readMessage('work', 'INBOX', 7);
    expect(result).not.toHaveProperty('headers');
    expect(result).not.toHaveProperty('raw');
    expect(result).not.toHaveProperty('parseError');
    expect(result.attachments).toEqual([]);
  });

  it('rejects an invalid format or maxBytes before any download', async () => {
    const { service, imap } = makeService(makeConfig());
    await expect(
      service.readMessage('work', 'INBOX', 7, { format: 'xml' as unknown as 'text' }),
    ).rejects.toThrow(/Invalid format/);
    for (const bad of [0, -1, 1.5, MAX_RETURN_BYTES + 1, Number.NaN]) {
      await expect(service.readMessage('work', 'INBOX', 7, { maxBytes: bad })).rejects.toThrow(/maxBytes/);
    }
    await expect(service.readMessage('work', '', 7)).rejects.toThrow(/Invalid mailbox/);
    await expect(service.readMessage('work', 'INBOX', 0)).rejects.toThrow(/Invalid UID/);
    expect(imap.download).not.toHaveBeenCalled();
  });
});

describe('MailService.getMessageSource', () => {
  function fakeDownload(source: string | Buffer) {
    return {
      content: (async function* () {
        yield Buffer.isBuffer(source) ? source : Buffer.from(source);
      })(),
    };
  }

  it('returns the PEEK source as UTF-8 capped at maxBytes with size/truncation', async () => {
    const { service, imap } = makeService(makeConfig());
    const source = 'Subject: hi\r\n\r\nbody';
    imap.download.mockImplementation(async () => fakeDownload(source));
    const result = await service.getMessageSource('work', 'INBOX', 7, { maxBytes: 10 });
    expect(result).toMatchObject({
      account: 'work',
      mailbox: 'INBOX',
      uid: 7,
      encoding: 'utf8',
      size: Buffer.byteLength(source),
      returnedBytes: 10,
      truncated: true,
      content: source.slice(0, 10),
    });
    expect(imap.download).toHaveBeenCalledWith(7, undefined, { uid: true });
    expect(imap.fetchOne).not.toHaveBeenCalled();
    expect(imap.messageFlagsAdd).not.toHaveBeenCalled();
  });

  it('returns lossless base64 when requested', async () => {
    const { service, imap } = makeService(makeConfig());
    const source = Buffer.from([0x00, 0xff, 0x10, 0x80, 0x41]);
    imap.download.mockImplementation(async () => fakeDownload(source));
    const result = await service.getMessageSource('work', 'INBOX', 7, { encoding: 'base64', maxBytes: 3 });
    expect(result.content).toBe(source.subarray(0, 3).toString('base64'));
    expect(result.returnedBytes).toBe(3);
    expect(result.truncated).toBe(true);
    expect(Buffer.from(result.content, 'base64')).toEqual(source.subarray(0, 3));
  });

  it('works when MIME parsing would fail (no parsing involved)', async () => {
    const { service, imap } = makeService(makeConfig());
    const broken = Buffer.concat([
      Buffer.from('Subject: broken\r\nX-Huge: '),
      Buffer.alloc(1_100_000, 0x61),
      Buffer.from('\r\n\r\nbody'),
    ]);
    imap.download.mockImplementation(async () => fakeDownload(broken));
    await expect(service.readMessage('work', 'INBOX', 7)).rejects.toThrow(/header/i);
    const result = await service.getMessageSource('work', 'INBOX', 7, { maxBytes: 50 });
    expect(result.content.startsWith('Subject: broken')).toBe(true);
    expect(result.returnedBytes).toBe(50);
    expect(result.size).toBe(broken.length);
    expect(result.truncated).toBe(true);
  });

  it('rejects invalid encoding/maxBytes/mailbox/UID before any download', async () => {
    const { service, imap } = makeService(makeConfig());
    await expect(
      service.getMessageSource('work', 'INBOX', 7, { encoding: 'hex' as unknown as 'utf8' }),
    ).rejects.toThrow(/Invalid encoding/);
    for (const bad of [0, -1, 1.5, MAX_RETURN_BYTES + 1]) {
      await expect(service.getMessageSource('work', 'INBOX', 7, { maxBytes: bad })).rejects.toThrow(/maxBytes/);
    }
    await expect(service.getMessageSource('work', '', 7)).rejects.toThrow(/Invalid mailbox/);
    await expect(service.getMessageSource('work', 'INBOX', 0)).rejects.toThrow(/Invalid UID/);
    expect(imap.download).not.toHaveBeenCalled();
  });
});

describe('MailService.getMessageMetadata', () => {
  function metadataMessage(overrides: Record<string, unknown> = {}) {
    return {
      uid: 9,
      envelope: {
        subject: 'Suspicious',
        from: [{ name: 'Sender', address: 'sender@example.org' }],
        sender: [{ address: 'bounce@example.org' }],
        replyTo: [{ address: 'reply@example.org' }],
        to: [{ address: 'identity@example.com' }],
        cc: [{ address: 'cc@example.org' }],
        bcc: [{ address: 'bcc@example.org' }],
        date: new Date('2026-01-02T03:04:05Z'),
        messageId: '<m9@example.org>',
        inReplyTo: '<m8@example.org>',
      },
      flags: new Set(['\\Seen', '\\Flagged']),
      internalDate: new Date('2026-01-02T04:05:06Z'),
      size: 4242,
      headers: Buffer.from('Received: one\r\nReceived: two\r\nSubject: hi\r\n'),
      ...overrides,
    };
  }

  it('maps envelope addresses, dates, ids, size, flags and uid', async () => {
    const { service, imap } = makeService(makeConfig());
    imap.fetchOne.mockResolvedValue(metadataMessage());
    const result = await service.getMessageMetadata('work', 'INBOX', 9, ['header:received']);
    expect(result).toEqual({
      uid: 9,
      subject: 'Suspicious',
      from: ['sender@example.org'],
      sender: ['bounce@example.org'],
      replyTo: ['reply@example.org'],
      to: ['identity@example.com'],
      cc: ['cc@example.org'],
      bcc: ['bcc@example.org'],
      date: '2026-01-02T03:04:05.000Z',
      internalDate: '2026-01-02T04:05:06.000Z',
      messageId: '<m9@example.org>',
      inReplyTo: '<m8@example.org>',
      size: 4242,
      flags: ['\\Seen', '\\Flagged'],
      headers: { received: ['one', 'two'] },
      headersTruncated: [],
      headersMissing: [],
    });
  });

  it('returns nulls and empties when envelope data is missing', async () => {
    const { service, imap } = makeService(makeConfig());
    imap.fetchOne.mockResolvedValue({ uid: 3 });
    const result = await service.getMessageMetadata('work', 'INBOX', 3, ['header:received']);
    expect(result).toMatchObject({
      uid: 3,
      subject: '',
      from: [],
      sender: [],
      replyTo: [],
      to: [],
      cc: [],
      bcc: [],
      date: null,
      internalDate: null,
      messageId: null,
      inReplyTo: null,
      size: null,
      flags: [],
      headersMissing: ['received'],
    });
    expect(result.headers).toEqual({});
  });

  it('sends the default header set and never requests the full source', async () => {
    const { service, imap } = makeService(makeConfig());
    imap.fetchOne.mockResolvedValue(metadataMessage());
    const result = await service.getMessageMetadata('work', 'INBOX', 9);
    const [uidArg, query, options] = imap.fetchOne.mock.calls[0] ?? [];
    expect(uidArg).toBe(9);
    expect(options).toEqual({ uid: true });
    expect(query).toMatchObject({ uid: true, envelope: true, flags: true, internalDate: true, size: true });
    expect(query.headers).toEqual([...DEFAULT_METADATA_HEADERS]);
    expect(query).not.toHaveProperty('source');
    expect(query).not.toHaveProperty('bodyParts');
    expect(result.headersMissing).toContain('authentication-results');
    expect(result.headersMissing).not.toContain('received');
    // Nothing marks the message as seen.
    expect(imap.messageFlagsAdd).not.toHaveBeenCalled();
    expect(imap.messageFlagsRemove).not.toHaveBeenCalled();
  });

  it('fetches header selectors exactly (lower-cased) and header:* alone as headers: true', async () => {
    const { service, imap } = makeService(makeConfig());
    imap.fetchOne.mockResolvedValue(metadataMessage());
    await service.getMessageMetadata('work', 'INBOX', 9, ['header:X-Custom', 'header:Received']);
    expect(imap.fetchOne.mock.calls[0]?.[1]).toMatchObject({ headers: ['x-custom', 'received'] });
    const all = await service.getMessageMetadata('work', 'INBOX', 9, ['header:*']);
    expect(imap.fetchOne.mock.calls[1]?.[1]).toMatchObject({ headers: true });
    expect(all.headersMissing).toEqual([]);
  });

  it('fetches no headers for named-only keys', async () => {
    const { service, imap } = makeService(makeConfig());
    imap.fetchOne.mockResolvedValue(metadataMessage());
    const result = await service.getMessageMetadata('work', 'INBOX', 9, ['subject', 'size', 'flags']);
    const query = imap.fetchOne.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(query).not.toHaveProperty('headers');
    expect(result.headers).toEqual({});
    expect(result.headersMissing).toEqual([]);
  });

  it('reports requested header names absent from the message (missing vs truncated)', async () => {
    const { service, imap } = makeService(makeConfig());
    imap.fetchOne.mockResolvedValue(metadataMessage());
    const result = await service.getMessageMetadata('work', 'INBOX', 9, [
      'header:received',
      'header:x-absent',
      'header:subject',
    ]);
    expect(result.headersMissing).toEqual(['x-absent']);
    expect(result.headersTruncated).toEqual([]);
  });

  it('returns References values for the named references key', async () => {
    const { service, imap } = makeService(makeConfig());
    imap.fetchOne.mockResolvedValue(
      metadataMessage({ headers: Buffer.from('References: <m0@x> <m1@x>\r\nReferences: <m2@x>\r\n') }),
    );
    const result = await service.getMessageMetadata('work', 'INBOX', 9, ['references']);
    expect(imap.fetchOne.mock.calls[0]?.[1]).toMatchObject({ headers: ['references'] });
    expect(result.references).toEqual(['<m0@x> <m1@x>', '<m2@x>']);

    const viaDefault = await service.getMessageMetadata('work', 'INBOX', 9);
    expect(viaDefault.references).toEqual(['<m0@x> <m1@x>', '<m2@x>']);

    const namedOnly = await service.getMessageMetadata('work', 'INBOX', 9, ['subject']);
    expect(namedOnly).not.toHaveProperty('references');
  });

  it('parses header blocks: duplicates in order, folded continuations unfolded, lower-case keys', async () => {
    const { service, imap } = makeService(makeConfig());
    imap.fetchOne.mockResolvedValue(
      metadataMessage({
        headers: Buffer.from(
          [
            'Received: first',
            '\tcontinued first',
            'RECEIVED: second',
            'DKIM-Signature: v=1; a=rsa-sha256;',
            ' d=example.org; s=sel;',
            'X-Empty:',
            '',
            'Received: body-after-blank-is-not-a-header',
          ].join('\r\n'),
        ),
      }),
    );
    const result = await service.getMessageMetadata('work', 'INBOX', 9, [
      'header:received',
      'header:dkim-signature',
      'header:x-empty',
    ]);
    expect(result.headers.received).toEqual(['first continued first', 'second']);
    expect(result.headers['dkim-signature']).toEqual(['v=1; a=rsa-sha256; d=example.org; s=sel;']);
    expect(result.headers['x-empty']).toEqual(['']);
    expect(Object.keys(result.headers).every((name) => name === name.toLowerCase())).toBe(true);
  });

  it('truncates oversized values and caps values per header name while keeping order', async () => {
    const { service, imap } = makeService(makeConfig());
    const long = 'a'.repeat(MAX_METADATA_HEADER_VALUE_LENGTH + 500);
    const lines = [`X-Long: ${long}`];
    for (let i = 0; i < MAX_METADATA_HEADER_VALUES + 5; i++) {
      lines.push(`Received: r${i}`);
    }
    lines.push(' folded-of-dropped-value');
    imap.fetchOne.mockResolvedValue(metadataMessage({ headers: Buffer.from(lines.join('\r\n')) }));
    const result = await service.getMessageMetadata('work', 'INBOX', 9, ['header:x-long', 'header:received']);
    expect(result.headers['x-long']?.[0]).toBe('a'.repeat(MAX_METADATA_HEADER_VALUE_LENGTH));
    expect(result.headers.received).toHaveLength(MAX_METADATA_HEADER_VALUES);
    expect(result.headers.received?.[0]).toBe('r0');
    expect(result.headers.received?.at(-1)).toBe(`r${MAX_METADATA_HEADER_VALUES - 1}`);
  });

  it('reports header names whose values were truncated or dropped', async () => {
    const { service, imap } = makeService(makeConfig());
    const lines = [`X-Long: ${'b'.repeat(MAX_METADATA_HEADER_VALUE_LENGTH + 1)}`];
    for (let i = 0; i <= MAX_METADATA_HEADER_VALUES; i++) {
      lines.push(`Received: r${i}`);
    }
    lines.push('X-Folded: short', `\t${'c'.repeat(MAX_METADATA_HEADER_VALUE_LENGTH)}`);
    lines.push('X-Ok: fine');
    imap.fetchOne.mockResolvedValue(metadataMessage({ headers: Buffer.from(lines.join('\r\n')) }));
    const result = await service.getMessageMetadata('work', 'INBOX', 9, [
      'header:x-long',
      'header:received',
      'header:x-folded',
      'header:x-ok',
    ]);
    expect(result.headersTruncated).toEqual(['x-long', 'received', 'x-folded']);
    expect(result.headersMissing).toEqual([]);
    expect(result.headers['x-long']?.[0]).toHaveLength(MAX_METADATA_HEADER_VALUE_LENGTH);
    expect(result.headers.received).toHaveLength(MAX_METADATA_HEADER_VALUES);
  });

  it('keeps a hostile __proto__ header isolated (null prototype, no pollution)', async () => {
    const { service, imap } = makeService(makeConfig());
    imap.fetchOne.mockResolvedValue(
      metadataMessage({ headers: Buffer.from('__proto__: polluted\r\nconstructor: also-not\r\nX-Ok: yes\r\n') }),
    );
    const result = await service.getMessageMetadata('work', 'INBOX', 9, [
      'header:__proto__',
      'header:constructor',
      'header:x-ok',
    ]);
    expect(Object.getPrototypeOf(result.headers)).toBeNull();
    expect(result.headers['__proto__']).toEqual(['polluted']);
    expect(result.headers['constructor']).toEqual(['also-not']);
    expect(result.headers['x-ok']).toEqual(['yes']);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.prototype).not.toHaveProperty('polluted');
    expect(({} as { constructor?: unknown }).constructor).toBe(Object);
  });

  it('rejects invalid keys, empty/oversized lists and mixed header:* before any fetch', async () => {
    const { service, imap } = makeService(makeConfig());
    await expect(service.getMessageMetadata('work', 'INBOX', 9, [])).rejects.toThrow(/Invalid keys/);
    await expect(service.getMessageMetadata('work', 'INBOX', 9, ['nope'])).rejects.toThrow(
      /Unsupported metadata key/,
    );
    for (const name of ['header:', 'header:Bad Header', 'header:Bad:Header', 'header:Bad\u0001Name', `header:${'a'.repeat(101)}`]) {
      await expect(service.getMessageMetadata('work', 'INBOX', 9, [name])).rejects.toThrow(/Invalid header/);
    }
    await expect(
      service.getMessageMetadata(
        'work',
        'INBOX',
        9,
        Array.from({ length: MAX_METADATA_HEADERS + 1 }, (_, i) => `header:X-${i}`),
      ),
    ).rejects.toThrow(/Too many keys/);
    await expect(service.getMessageMetadata('work', 'INBOX', 9, ['header:*', 'received'])).rejects.toThrow(
      /sole key/,
    );
    expect(imap.fetchOne).not.toHaveBeenCalled();
  });

  it('rejects invalid account/mailbox/UID and reports a missing message, releasing the lock', async () => {
    const { service, imap } = makeService(makeConfig());
    await expect(service.getMessageMetadata('nope', 'INBOX', 9)).rejects.toThrow(/Unknown account/);
    await expect(service.getMessageMetadata('work', '', 9)).rejects.toThrow(/Invalid mailbox/);
    await expect(service.getMessageMetadata('work', 'INBOX', 0)).rejects.toThrow(/Invalid UID/);
    await expect(service.getMessageMetadata('work', 'INBOX', 1.5)).rejects.toThrow(/Invalid UID/);
    expect(imap.fetchOne).not.toHaveBeenCalled();

    const lock = { path: 'INBOX', release: vi.fn() };
    imap.getMailboxLock.mockResolvedValue(lock);
    imap.fetchOne.mockResolvedValue(false);
    await expect(service.getMessageMetadata('work', 'INBOX', 99)).rejects.toThrow(
      'Message 99 was not found in mailbox "INBOX"',
    );
    expect(lock.release).toHaveBeenCalledTimes(1);
  });

  it('the default header set is spam/auth relevant, unique, lower-case and within the cap', () => {
    expect(DEFAULT_METADATA_HEADERS.length).toBeLessThanOrEqual(MAX_METADATA_HEADERS);
    expect(new Set(DEFAULT_METADATA_HEADERS).size).toBe(DEFAULT_METADATA_HEADERS.length);
    for (const name of DEFAULT_METADATA_HEADERS) {
      expect(name).toBe(name.toLowerCase());
      expect(name).toMatch(/^[!-9;-~]+$/);
    }
    for (const expected of [
      'authentication-results',
      'received',
      'received-spf',
      'arc-authentication-results',
      'dkim-signature',
      'domainkey-signature',
      'arc-seal',
      'arc-message-signature',
      'return-path',
      'reply-to',
      'message-id',
      'in-reply-to',
      'references',
      'list-unsubscribe',
      'list-unsubscribe-post',
      'x-spam-status',
      'x-spam-score',
      'x-spam-flag',
      'x-spam-report',
      'x-spam-level',
      'x-spamd-result',
      'content-type',
      'user-agent',
      'x-mailer',
    ]) {
      expect(DEFAULT_METADATA_HEADERS).toContain(expected);
    }
  });
});

describe('MailService.getAttachments', () => {
  const firstBytes = Buffer.from([0, 1, 2, 3, 4]);
  const secondText = 'a,b\r\n1,2\r\n';
  const mime = Buffer.from(
    [
      'From: alice@example.org',
      'To: identity@example.com',
      'Subject: Files',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="b1"',
      '',
      '--b1',
      'Content-Type: text/plain',
      '',
      'Hello body',
      '--b1',
      'Content-Type: application/octet-stream',
      'Content-Disposition: attachment; filename="first.bin"',
      'Content-Transfer-Encoding: base64',
      '',
      firstBytes.toString('base64'),
      '--b1',
      'Content-Type: text/csv',
      'Content-Disposition: attachment; filename="second.csv"',
      '',
      secondText,
      '--b1--',
      '',
    ].join('\r\n'),
  );

  function setup() {
    const { service, imap } = makeService(makeConfig());
    imap.download.mockImplementation(async () => ({
      content: (async function* () {
        yield mime;
      })(),
    }));
    return { service, imap };
  }

  it('lists every attachment with a stable 0-based index', async () => {
    const { service } = setup();
    const first = await service.readMessage('work', 'INBOX', 7);
    const second = await service.readMessage('work', 'INBOX', 7);
    expect(first.attachments.map((attachment) => attachment.index)).toEqual([0, 1]);
    expect(first.attachments.map((attachment) => attachment.filename)).toEqual(['first.bin', 'second.csv']);
    expect(second.attachments.map((attachment) => [attachment.index, attachment.filename])).toEqual(
      first.attachments.map((attachment) => [attachment.index, attachment.filename]),
    );
    expect(first.attachments.map((attachment) => attachment.size)).toEqual([
      firstBytes.length,
      Buffer.byteLength(secondText),
    ]);
  });

  it('returns all attachments by default within the aggregate budget, via one PEEK download', async () => {
    const { service, imap } = setup();
    const result = await service.getAttachments('work', 'INBOX', 7);
    expect(result.attachments.map((entry) => entry.index)).toEqual([0, 1]);
    expect(Buffer.from(result.attachments[0]?.contentBase64 ?? '', 'base64')).toEqual(firstBytes);
    expect(Buffer.from(result.attachments[1]?.contentBase64 ?? '', 'base64')).toEqual(Buffer.from(secondText));
    expect(result.attachments.every((entry) => entry.truncated === false)).toBe(true);
    expect(result.nextIndex).toBeNull();
    expect(result.returnedBytes).toBe(firstBytes.length + Buffer.byteLength(secondText));
    expect(imap.download).toHaveBeenCalledTimes(1);
    expect(imap.download).toHaveBeenCalledWith(7, undefined, { uid: true });
    expect(imap.messageFlagsAdd).not.toHaveBeenCalled();
    expect(imap.messageFlagsRemove).not.toHaveBeenCalled();
  });

  it('caps the response at the aggregate maxBytes and reports nextIndex for a follow-up', async () => {
    const { service } = setup();
    const budget = firstBytes.length + 2;
    const capped = await service.getAttachments('work', 'INBOX', 7, { maxBytes: budget });
    expect(capped.attachments.map((entry) => entry.index)).toEqual([0, 1]);
    expect(capped.attachments[0]?.truncated).toBe(false);
    expect(capped.attachments[1]?.truncated).toBe(true);
    expect(Buffer.from(capped.attachments[1]?.contentBase64 ?? '', 'base64')).toEqual(Buffer.from(secondText).subarray(0, 2));
    expect(capped.returnedBytes).toBe(budget);
    expect(capped.nextIndex).toBe(1);

    const followUp = await service.getAttachments('work', 'INBOX', 7, { ids: [capped.nextIndex as number] });
    expect(followUp.attachments).toHaveLength(1);
    expect(followUp.attachments[0]?.truncated).toBe(false);
    expect(Buffer.from(followUp.attachments[0]?.contentBase64 ?? '', 'base64')).toEqual(Buffer.from(secondText));
    expect(followUp.nextIndex).toBeNull();
  });

  it('sets nextIndex when the budget is exhausted before the next attachment', async () => {
    const { service } = setup();
    const result = await service.getAttachments('work', 'INBOX', 7, { maxBytes: firstBytes.length });
    expect(result.attachments.map((entry) => entry.index)).toEqual([0]);
    expect(result.nextIndex).toBe(1);
    expect(result.returnedBytes).toBe(firstBytes.length);
  });

  it('fetches explicit ids in index order and de-duplicates them', async () => {
    const { service } = setup();
    const result = await service.getAttachments('work', 'INBOX', 7, { ids: [1, 0, 1] });
    expect(result.attachments.map((entry) => entry.index)).toEqual([0, 1]);
    expect(result.nextIndex).toBeNull();
  });

  it('rejects invalid ids/maxBytes/mailbox/UID before network where possible', async () => {
    const { service, imap } = setup();
    await expect(service.getAttachments('work', 'INBOX', 7, { ids: [] })).rejects.toThrow(/Invalid ids/);
    await expect(service.getAttachments('work', 'INBOX', 7, { ids: [-1] })).rejects.toThrow(/Invalid attachment id/);
    await expect(service.getAttachments('work', 'INBOX', 7, { ids: [1.5] })).rejects.toThrow(/Invalid attachment id/);
    await expect(service.getAttachments('work', 'INBOX', 7, { ids: ['*', 0] })).rejects.toThrow(/sole id entry/);
    for (const bad of [0, -5, 1.5, MAX_RETURN_BYTES + 1]) {
      await expect(service.getAttachments('work', 'INBOX', 7, { maxBytes: bad })).rejects.toThrow(/maxBytes/);
    }
    await expect(service.getAttachments('work', '', 7)).rejects.toThrow(/Invalid mailbox/);
    await expect(service.getAttachments('work', 'INBOX', 0)).rejects.toThrow(/Invalid UID/);
    expect(imap.download).not.toHaveBeenCalled();
  });

  it('reports a clear error for a missing attachment id', async () => {
    const { service } = setup();
    await expect(service.getAttachments('work', 'INBOX', 7, { ids: [5] })).rejects.toThrow(
      /Attachment index 5 was not found in message 7 of mailbox "INBOX"/,
    );
  });

  it('keeps cid: image links instead of inlining attachment bytes as data: URLs', async () => {
    const { service, imap } = makeService(makeConfig());
    const imageBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const relatedMime = Buffer.from(
      [
        'From: alice@example.org',
        'To: identity@example.com',
        'Subject: Inline image',
        'MIME-Version: 1.0',
        'Content-Type: multipart/related; boundary="r1"',
        '',
        '--r1',
        'Content-Type: text/html; charset=utf-8',
        '',
        '<html><body><p>hi</p><img src="cid:img1@example.org"></body></html>',
        '--r1',
        'Content-Type: image/png',
        'Content-ID: <img1@example.org>',
        'Content-Disposition: inline; filename="pixel.png"',
        'Content-Transfer-Encoding: base64',
        '',
        imageBytes.toString('base64'),
        '--r1--',
        '',
      ].join('\r\n'),
    );
    imap.download.mockImplementation(async () => ({
      content: (async function* () {
        yield relatedMime;
      })(),
    }));

    const result = await service.readMessage('work', 'INBOX', 7, { format: 'html' });
    expect(result.html).toContain('cid:img1@example.org');
    expect(result.html).not.toContain('data:');
    expect(result.html).not.toContain(imageBytes.toString('base64'));
    expect(result.attachments).toHaveLength(1);
    expect(result.attachments[0]).toMatchObject({
      index: 0,
      filename: 'pixel.png',
      contentType: 'image/png',
    });

    const attachments = await service.getAttachments('work', 'INBOX', 7, { ids: [0] });
    expect(Buffer.from(attachments.attachments[0]?.contentBase64 ?? '', 'base64')).toEqual(imageBytes);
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
