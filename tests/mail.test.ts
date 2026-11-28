import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../src/config';
import { loadConfig } from '../src/config';
import { MailService, type ImapClient, type Mailer } from '../src/mail';
import type { MessageInput } from '../src/security';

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
    getMailboxLock: vi.fn().mockResolvedValue({ path: 'INBOX', release: vi.fn() }),
    search: vi.fn().mockResolvedValue([]),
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
