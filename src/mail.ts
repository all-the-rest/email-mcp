import { randomUUID } from 'node:crypto';
import { ImapFlow, type SearchObject } from 'imapflow';
import { simpleParser } from 'mailparser';
import nodemailer, { type Transporter } from 'nodemailer';
import type {
  AccountConfig,
  AuthConfig,
  Config,
} from './config.js';
import {
  auditEvent,
  validateMessage,
  type AuditEventInput,
  type MessageInput,
  type ValidatedMessage,
} from './security.js';

export class MailError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MailError';
  }
}

/**
 * Permanent "mailbox does not exist" failure from the watcher path.
 * ImapFlow surfaces this as `code: 'NotFound'` from status() (verified by
 * LIST probe, see imapflow commands/status.js) and as `mailboxMissing: true`
 * from mailboxOpen()/getMailboxLock() on a NO SELECT (imap-flow.js). Both
 * shapes are classified by isMailboxNotFound below — no message-text matching.
 */
export class MailboxNotFoundError extends MailError {
  readonly mailboxMissing = true;
  readonly code = 'NotFound';
  constructor(message: string) {
    super(message);
    this.name = 'MailboxNotFoundError';
  }
}

export function isMailboxNotFound(error: unknown): boolean {
  if (error instanceof MailboxNotFoundError) return true;
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as { code?: unknown; mailboxMissing?: unknown };
  return candidate.mailboxMissing === true || candidate.code === 'NotFound';
}

export type ImapClient = Pick<
  ImapFlow,
  | 'connect'
  | 'logout'
  | 'list'
  | 'status'
  | 'getMailboxLock'
  | 'search'
  | 'fetch'
  | 'fetchOne'
  | 'append'
  | 'messageMove'
  | 'messageDelete'
  | 'messageFlagsAdd'
  | 'messageFlagsRemove'
  | 'download'
  | 'capabilities'
>;

export type Mailer = Pick<Transporter, 'sendMail' | 'close'>;

export interface ResolvedAuth {
  method: 'password' | 'oauth2';
  user: string;
  password?: string;
  accessToken?: string;
  clientId?: string;
  clientSecret?: string;
  refreshToken?: string;
  tokenUrl?: string;
  scope?: string;
}

export interface MailServiceOptions {
  config: Config;
  env?: NodeJS.ProcessEnv;
  imapFactory?: (account: string, config: AccountConfig, auth: ResolvedAuth) => ImapClient;
  smtpFactory?: (account: string, config: AccountConfig, auth: ResolvedAuth) => Mailer;
  auditLog?: (line: string) => void;
  fetchImpl?: typeof fetch;
}

export interface SearchOptions {
  mailbox?: string;
  from?: string;
  to?: string;
  subject?: string;
  since?: string;
  unseen?: boolean;
  limit?: number;
}

export interface MessageMeta {
  uid: number;
  subject: string;
  from: string[];
  to: string[];
  date: string | null;
  flags: string[];
}

/** Identity + head of a mailbox for MCP Events subscriptions (see src/events.ts). */
export interface WatchSnapshot {
  uidValidity: number;
  /** UID the next arriving message will receive; the current head is uidNext - 1. */
  uidNext: number;
}

/** Minimal envelope metadata for one watched message. Never contains body, HTML or attachments. */
export interface WatchedMessageMeta {
  uid: number;
  subject: string;
  /** Sender address strings (envelope `from`, falling back to `sender`); addresses when present. */
  from: string[];
  /** Envelope/InternalDate as ISO string, or null when neither is available. */
  date: string | null;
  flags: string[];
  messageId: string | null;
}

export interface MailSinceResult {
  uidValidity: number;
  uidNext: number;
  /** Messages with UID > the requested afterUid, ascending by UID, capped at the requested limit. */
  messages: WatchedMessageMeta[];
  /**
   * True when more work remains beyond this batch: either the cap+1 peek
   * found another existing message, or the bounded UID span was exhausted
   * before reaching the STATUS head (spanEnd < uidNext-1). Never inferred
   * from the returned length — vanished UIDs must not look like "caught up".
   * Callers may only advance to uidNext-1 when this is false.
   *
   * Progress guarantee: hasMore === true implies progress was made, i.e.
   * messages is non-empty OR scannedThrough > afterUid — a caller that
   * advances its watermark by both may repoll immediately without spinning.
   */
  hasMore: boolean;
  /**
   * Highest UID this poll has provably scanned, or null. Set ONLY when the
   * ranged FETCH exhausted without the cap+1 peek breaking early: then
   * every existing message with UID <= scannedThrough was returned, and
   * any gaps in between are nonexistent (vanished/never-assigned) UIDs
   * that never appear in a FETCH, so no message can be skipped by
   * advancing a watermark to scannedThrough (same UIDVALIDITY only).
   * Null when the peek broke early (the rest of the span was not scanned).
   * In the idle no-FETCH case (head <= afterUid) scannedThrough = head.
   */
  scannedThrough: number | null;
}

/** Hard cap for one watcher poll batch so a backlog cannot turn into an unbounded fetch. */
export const MAX_WATCH_BATCH = 50;

/**
 * UID span of one watcher poll's ranged FETCH: at most this many UIDs of
 * wire work per poll. A small multiple of MAX_WATCH_BATCH (256 ≈ 5×50):
 * worst-case discarded envelopes per poll <= span, and draining a dense
 * backlog of B messages costs ~(SPAN/cap)·B of wire work in total
 * instead of ~B²/100 for an unbounded range re-fetched (and discarded
 * past the peek) on every poll.
 */
export const WATCH_SPAN = 256;

export interface ReadMessageResult {
  uid: number;
  subject: string;
  text?: string;
  html?: string;
  headers: Record<string, string>;
  attachments: Array<{ filename: string | null; contentType: string; size: number; contentId: string | null }>;
}

export interface SendPreview {
  account: string;
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  decisions: ValidatedMessage['decisions'];
  reasons: string[];
}

export interface SendResult extends SendPreview {
  dryRun: boolean;
  allowed: boolean;
  messageId?: string;
  sentCopy?: { folder: string; uid: number | null; ok: boolean; error?: string };
}

export type ListFoldersResult = Array<{
  path: string;
  name: string;
  delimiter: string;
  flags: string[];
  specialUse: string | null;
}>;

export interface CreateDraftResult {
  account: string;
  folder: string;
  uid: number | null;
  preview: SendPreview;
}

export interface MarkFlagsResult {
  uid: number;
  flags: { added: string[]; removed: string[] };
}

export interface MoveResult {
  uid: number;
  destination: string;
  moved: boolean;
}

export interface DeleteResult {
  uid: number;
  deleted: boolean;
}

const ENV_KEY_FIELDS = ['passwordEnv', 'accessTokenEnv', 'refreshTokenEnv', 'clientSecretEnv'] as const;
const ALLOWED_FLAGS = new Set(['\\Seen', '\\Flagged', '\\Answered']);

function safeMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function assertMailbox(mailbox: string): void {
  if (typeof mailbox !== 'string' || mailbox.length === 0 || mailbox.length > 255 || /[\u0000-\u001F\u007F]/.test(mailbox)) {
    throw new MailError('Invalid mailbox name');
  }
}

type EnvelopeAddressLike = { name?: string | null; address?: string | null };

function addressStrings(addresses: Array<EnvelopeAddressLike> | undefined | null): string[] {
  if (!addresses) {
    return [];
  }
  return addresses.map((entry) => entry.address ?? entry.name ?? '').filter((value) => value.length > 0);
}

/** ISO date for an envelope/internal date, or null when absent/invalid. Shared pure helper. */
function isoDateString(raw: Date | string | null | undefined): string | null {
  if (!raw) return null;
  const parsed = raw instanceof Date ? raw : new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

/** Minimal structural shape of one fetched message needed for watcher/search metadata. */
interface EnvelopeFetchLike {
  uid: number;
  envelope?: {
    subject?: string | null;
    from?: EnvelopeAddressLike[] | null;
    sender?: EnvelopeAddressLike[] | null;
    to?: EnvelopeAddressLike[] | null;
    date?: Date | string | null;
    messageId?: string | null;
  } | null;
  flags?: Iterable<string> | null;
  internalDate?: Date | string | null;
}

/** Envelope -> watcher metadata mapping, shared by the watcher methods. Never touches source/body. */
function toWatchedMeta(message: EnvelopeFetchLike): WatchedMessageMeta {
  return {
    uid: message.uid,
    subject: message.envelope?.subject ?? '',
    from: addressStrings(message.envelope?.from ?? message.envelope?.sender),
    date: isoDateString(message.envelope?.date ?? message.internalDate),
    flags: [...(message.flags ?? [])],
    messageId: message.envelope?.messageId ?? null,
  };
}

function headerRecord(headerLines: ReadonlyArray<{ key: string; line: string }>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const header of headerLines) {
    result[header.key] = header.line.length > 1000 ? `${header.line.slice(0, 1000)}…` : header.line;
  }
  return result;
}

function domainOf(address: string): string {
  const at = address.lastIndexOf('@');
  return at >= 0 && at < address.length - 1 ? address.slice(at + 1).toLowerCase() : 'localhost';
}

/**
 * Explicit IMAP socket inactivity timeout (5 minutes, the ImapFlow default,
 * pinned here so library default drift cannot silently change it).
 * ImapFlow's socketTimeout arms `socket.setTimeout` (inactivity, not a
 * per-command budget): the timeout handler re-arms while a fetch response
 * is being processed, NOOP-probes when a lock/download is merely quiet,
 * and only errors when an in-flight command is truly stuck. A long
 * `read_message` download that keeps delivering (or draining) data is
 * therefore not truncated by this value.
 */
export const IMAP_SOCKET_TIMEOUT_MS = 5 * 60 * 1000;

function buildImapClient(_account: string, config: AccountConfig, auth: ResolvedAuth): ImapClient {
  const imapAuth =
    auth.method === 'password'
      ? { user: auth.user, pass: auth.password ?? '' }
      : { user: auth.user, accessToken: auth.accessToken ?? '' };
  return new ImapFlow({
    host: config.imap.host,
    port: config.imap.port,
    secure: config.imap.secure,
    auth: imapAuth,
    logger: false,
    socketTimeout: IMAP_SOCKET_TIMEOUT_MS,
  });
}

function buildSmtpTransport(_account: string, config: AccountConfig, auth: ResolvedAuth): Mailer {
  const smtpAuth =
    auth.method === 'password'
      ? { type: 'login' as const, user: auth.user, pass: auth.password ?? '' }
      : { type: 'OAuth2' as const, user: auth.user, accessToken: auth.accessToken ?? '' };
  return nodemailer.createTransport({
    host: config.smtp.host,
    port: config.smtp.port,
    secure: config.smtp.secure,
    auth: smtpAuth,
  });
}

export class MailService {
  private readonly config: Config;
  private readonly env: NodeJS.ProcessEnv;
  private readonly imapFactory: NonNullable<MailServiceOptions['imapFactory']>;
  private readonly smtpFactory: NonNullable<MailServiceOptions['smtpFactory']>;
  private readonly auditLog: NonNullable<MailServiceOptions['auditLog']>;
  private readonly fetchImpl: typeof fetch;
  private readonly secrets: string[];

  private readonly imapClients = new Map<string, Promise<ImapClient>>();
  private readonly mailers = new Map<string, Mailer>();
  private readonly tokenCache = new Map<string, { token: string; expiresAt: number }>();

  constructor(options: MailServiceOptions) {
    this.config = options.config;
    this.env = options.env ?? process.env;
    this.imapFactory = options.imapFactory ?? buildImapClient;
    this.smtpFactory = options.smtpFactory ?? buildSmtpTransport;
    this.auditLog =
      options.auditLog ??
      ((line: string) => {
        process.stderr.write(`${line}\n`);
      });
    this.fetchImpl = options.fetchImpl ?? ((...args) => globalThis.fetch(...args));

    const values = new Set<string>();
    for (const account of Object.values(this.config.accounts)) {
      for (const server of [account.imap, account.smtp]) {
        for (const key of ENV_KEY_FIELDS) {
          const name = server.auth[key];
          const value = name ? this.env[name] : undefined;
          if (value) {
            values.add(value);
          }
        }
      }
    }
    this.secrets = [...values];
  }

  /** Account names only; never exposes secrets. */
  accounts(): string[] {
    return Object.keys(this.config.accounts);
  }

  private account(name: string): AccountConfig {
    const config = this.config.accounts[name];
    if (!config) {
      throw new MailError(`Unknown account "${name}". Available accounts: ${Object.keys(this.config.accounts).join(', ')}`);
    }
    return config;
  }

  /** Redacts configured secret values and strips stack traces before any message reaches a client or a log. */
  sanitize(error: unknown): string {
    let message = safeMessage(error).split(/\r?\n/, 1)[0] ?? 'Unknown error';
    for (const secret of this.secrets) {
      if (secret) {
        message = message.split(secret).join('[REDACTED]');
      }
    }
    message = message.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
    return message.slice(0, 500);
  }

  private fail(context: string, error: unknown): never {
    throw new MailError(`${context}: ${this.sanitize(error)}`);
  }

  private audit(input: AuditEventInput): void {
    if (this.config.audit.stderr) {
      this.auditLog(auditEvent(input));
    }
  }

  private requireSecret(name: string | undefined, context: string): string {
    if (!name) {
      throw new MailError(`${context}: environment variable name is not configured`);
    }
    const value = this.env[name];
    if (!value) {
      throw new MailError(`${context}: environment variable ${name} is not set`);
    }
    return value;
  }

  private async getAccessToken(account: string, auth: AuthConfig, force = false): Promise<string> {
    const key = `${account}:${auth.user}`;
    const cached = this.tokenCache.get(key);
    if (!force && cached && cached.expiresAt > Date.now() + 30_000) {
      return cached.token;
    }
    if (!auth.tokenUrl) {
      this.fail(`OAuth2 refresh for account "${account}"`, new MailError('tokenUrl is not configured'));
    }

    const params = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: this.requireSecret(auth.refreshTokenEnv, `OAuth2 refresh for account "${account}"`),
      client_id: auth.clientId ?? '',
    });
    if (auth.clientSecretEnv) {
      params.set('client_secret', this.requireSecret(auth.clientSecretEnv, `OAuth2 refresh for account "${account}"`));
    }
    if (auth.scope) {
      params.set('scope', auth.scope);
    }

    let response: Response;
    try {
      response = await this.fetchImpl(auth.tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: params.toString(),
      });
    } catch {
      throw new MailError(`OAuth2 token refresh failed for account "${account}": network error`);
    }
    if (!response.ok) {
      throw new MailError(`OAuth2 token refresh failed for account "${account}" (HTTP ${response.status})`);
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new MailError(`OAuth2 token refresh failed for account "${account}": invalid response`);
    }
    const record = payload as { access_token?: unknown; expires_in?: unknown } | null;
    if (!record || typeof record.access_token !== 'string' || record.access_token.length === 0) {
      throw new MailError(`OAuth2 token refresh failed for account "${account}": no access token in response`);
    }
    const expiresIn =
      typeof record.expires_in === 'number' && Number.isFinite(record.expires_in) ? record.expires_in : 3600;
    if (!this.secrets.includes(record.access_token)) {
      this.secrets.push(record.access_token);
    }
    this.tokenCache.set(key, {
      token: record.access_token,
      expiresAt: Date.now() + Math.max(30, expiresIn) * 1000,
    });
    return record.access_token;
  }

  private async resolveAuth(account: string, auth: AuthConfig): Promise<ResolvedAuth> {
    if (auth.method === 'password') {
      return {
        method: 'password',
        user: auth.user,
        password: this.requireSecret(auth.passwordEnv, `Password auth for account "${account}"`),
      };
    }
    if (auth.accessTokenEnv) {
      return {
        method: 'oauth2',
        user: auth.user,
        accessToken: this.requireSecret(auth.accessTokenEnv, `OAuth2 auth for account "${account}"`),
        clientId: auth.clientId,
        clientSecret: undefined,
        refreshToken: auth.refreshTokenEnv ? this.env[auth.refreshTokenEnv] : undefined,
        tokenUrl: auth.tokenUrl,
        scope: auth.scope,
      };
    }
    const accessToken = await this.getAccessToken(account, auth);
    return {
      method: 'oauth2',
      user: auth.user,
      accessToken,
      clientId: auth.clientId,
      refreshToken: auth.refreshTokenEnv ? this.env[auth.refreshTokenEnv] : undefined,
      tokenUrl: auth.tokenUrl,
      scope: auth.scope,
    };
  }

  private async imap(account: string): Promise<ImapClient> {
    let pending = this.imapClients.get(account);
    if (!pending) {
      const config = this.account(account);
      pending = (async () => {
        const auth = await this.resolveAuth(account, config.imap.auth);
        let client: ImapClient;
        try {
          client = this.imapFactory(account, config, auth);
          await client.connect();
        } catch (error) {
          this.fail(`IMAP connection failed for account "${account}"`, error);
        }
        return client;
      })();
      this.imapClients.set(account, pending);
      pending.catch(() => {
        this.imapClients.delete(account);
      });
    }
    return pending;
  }

  private async mailer(account: string): Promise<Mailer> {
    let mailer = this.mailers.get(account);
    if (!mailer) {
      const config = this.account(account);
      const auth = await this.resolveAuth(account, config.smtp.auth);
      mailer = this.smtpFactory(account, config, auth);
      this.mailers.set(account, mailer);
    }
    return mailer;
  }

  async listFolders(account: string): Promise<Array<{ path: string; name: string; delimiter: string; flags: string[]; specialUse: string | null }>> {
    const client = await this.imap(account);
    let folders;
    try {
      folders = await client.list();
    } catch (error) {
      this.fail(`Listing mailboxes for account "${account}" failed`, error);
    }
    return folders.map((folder) => ({
      path: folder.path,
      name: folder.name,
      delimiter: folder.delimiter,
      flags: [...folder.flags],
      specialUse: folder.specialUse ?? null,
    }));
  }

  async searchMessages(account: string, options: SearchOptions = {}): Promise<MessageMeta[]> {
    assertMailbox(options.mailbox ?? 'INBOX');
    const client = await this.imap(account);
    const query: SearchObject = {};
    if (options.from) query.from = options.from;
    if (options.to) query.to = options.to;
    if (options.subject) query.subject = options.subject;
    if (options.since) {
      const since = new Date(options.since);
      if (Number.isNaN(since.getTime())) {
        throw new MailError('Invalid "since" date (expected ISO 8601, e.g. 2026-01-01)');
      }
      query.since = since;
    }
    if (options.unseen) {
      query.seen = false;
    }
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 500);

    const lock = await client.getMailboxLock(options.mailbox ?? 'INBOX');
    try {
      const uids = await client.search(query, { uid: true });
      if (!uids || uids.length === 0) {
        return [];
      }
      const selected = uids.slice(-limit).reverse();
      const results: MessageMeta[] = [];
      for (const uid of selected) {
        const message = await client.fetchOne(
          uid,
          { uid: true, envelope: true, flags: true, internalDate: true },
          { uid: true },
        );
        if (!message) {
          continue;
        }
        results.push({
          uid: message.uid,
          subject: message.envelope?.subject ?? '',
          from: addressStrings(message.envelope?.from),
          to: addressStrings(message.envelope?.to),
          date: isoDateString(message.envelope?.date ?? message.internalDate),
          flags: [...(message.flags ?? [])],
        });
      }
      return results;
    } finally {
      lock.release();
    }
  }

  /** Mailbox lock for the watcher path, classifying a missing mailbox permanently. */
  private async acquireWatchLock(client: ImapClient, account: string, mailbox: string) {
    try {
      return await client.getMailboxLock(mailbox);
    } catch (error) {
      if (isMailboxNotFound(error)) {
        throw new MailboxNotFoundError(`Mailbox "${mailbox}" does not exist for account "${account}"`);
      }
      this.fail(`Opening mailbox "${mailbox}" for account "${account}" failed`, error);
    }
  }

  /** UIDVALIDITY/UIDNEXT status for the watcher path, classifying a missing mailbox permanently. Caller holds the lock. */
  private async watchStatus(client: ImapClient, account: string, mailbox: string): Promise<WatchSnapshot> {
    let status: Awaited<ReturnType<ImapClient['status']>>;
    try {
      status = await client.status(mailbox, { uidValidity: true, uidNext: true, messages: true });
    } catch (error) {
      if (isMailboxNotFound(error)) {
        throw new MailboxNotFoundError(`Mailbox "${mailbox}" does not exist for account "${account}"`);
      }
      this.fail(`Mailbox status for account "${account}" failed`, error);
    }
    if (!status || status.uidValidity === undefined || status.uidNext === undefined) {
      throw new MailError(`Mailbox status for account "${account}" did not return UIDVALIDITY/UIDNEXT`);
    }
    const uidValidity = Number(status.uidValidity);
    const uidNext = Number(status.uidNext);
    if (!Number.isSafeInteger(uidValidity) || !Number.isSafeInteger(uidNext) || uidNext < 1) {
      throw new MailError(`Mailbox status for account "${account}" returned invalid UIDVALIDITY/UIDNEXT`);
    }
    return { uidValidity, uidNext };
  }

  /**
   * Snapshot UIDVALIDITY/UIDNEXT of a mailbox under a brief mailbox lock.
   * Used by MCP Events subscriptions to establish a start position without
   * fetching any message content.
   */
  async watchSnapshot(account: string, mailbox: string): Promise<WatchSnapshot> {
    assertMailbox(mailbox);
    const client = await this.imap(account);
    const lock = await this.acquireWatchLock(client, account, mailbox);
    try {
      return await this.watchStatus(client, account, mailbox);
    } finally {
      lock.release();
    }
  }

  /**
   * Minimal envelope metadata for messages with UID > afterUid, ascending.
   * Fetches envelope/flags/internalDate only (never the RFC822 source), under
   * a mailbox lock held for the whole bounded batch and released afterwards.
   * The snapshot is taken under the same lock so callers can advance their
   * watermark safely. Filtering by sender/subject/unseen is left to the
   * caller (src/events.ts) because the envelopes are fetched anyway.
   *
   * One ranged UID FETCH over (afterUid, spanEnd] with
   * spanEnd = min(head, afterUid + WATCH_SPAN) and head = uidNext-1 from
   * the same-lock STATUS collects at most limit+1 existing messages: the
   * extra peeked message proves hasMore without ever materialising the
   * whole backlog, and the wire work per poll is bounded by the span —
   * a sparse UID space (distant next message) costs one span of FETCH
   * per poll, never a scan of the whole gap. Vanished UIDs simply never
   * appear in a FETCH, so they cannot shrink the batch and make a caller
   * mistake a partial batch for "caught up". Producer contract:
   * scannedThrough is set (to spanEnd) only when the generator exhausted
   * without the peek breaking early — every existing message <= spanEnd
   * was then returned, so a same-UIDVALIDITY caller may advance its
   * watermark to scannedThrough without skipping anything; a peek break
   * yields scannedThrough = null and hasMore = true, exhaustion yields
   * hasMore = (spanEnd < head). Hence hasMore === true always implies
   * progress (messages non-empty or scannedThrough > afterUid). When the
   * STATUS head is at or below afterUid the mailbox is provably empty
   * for this watermark and no FETCH is issued at all (scannedThrough =
   * head, hasMore = false). IMAP FETCH answers arrive in sequence order;
   * the collected <=limit+1 items are sorted in memory as a safeguard.
   */
  async listMailSince(
    account: string,
    mailbox: string,
    afterUid: number,
    limit = MAX_WATCH_BATCH,
  ): Promise<MailSinceResult> {
    assertMailbox(mailbox);
    if (!Number.isSafeInteger(afterUid) || afterUid < 0) {
      throw new MailError('Invalid "afterUid" for mail watcher (expected a non-negative integer UID)');
    }
    const capped = Number.isSafeInteger(limit) ? Math.min(Math.max(limit, 1), MAX_WATCH_BATCH) : MAX_WATCH_BATCH;
    const client = await this.imap(account);
    const lock = await this.acquireWatchLock(client, account, mailbox);
    try {
      const { uidValidity, uidNext } = await this.watchStatus(client, account, mailbox);
      const head = uidNext - 1;
      if (head <= afterUid) {
        // Exhausted-with-no-fetch case: scannedThrough = head keeps the
        // consumer's progress logic uniform (advance by max(), no regress).
        return { uidValidity, uidNext, messages: [], hasMore: false, scannedThrough: head };
      }
      const spanEnd = Math.min(head, afterUid + WATCH_SPAN);
      const collected: WatchedMessageMeta[] = [];
      let brokeEarly = false;
      for await (const message of client.fetch(
        `${afterUid + 1}:${spanEnd}`,
        { uid: true, envelope: true, flags: true, internalDate: true },
        { uid: true },
      )) {
        if (!message || typeof message.uid !== 'number' || !Number.isSafeInteger(message.uid)) {
          continue;
        }
        collected.push(toWatchedMeta(message as EnvelopeFetchLike));
        if (collected.length > capped) {
          brokeEarly = true;
          break;
        }
      }
      collected.sort((a, b) => a.uid - b.uid);
      // peeked ⟺ brokeEarly: the break happens exactly on the cap+1-th push.
      const peeked = collected.length > capped;
      return {
        uidValidity,
        uidNext,
        messages: peeked ? collected.slice(0, capped) : collected,
        hasMore: peeked ? true : spanEnd < head,
        scannedThrough: brokeEarly ? null : spanEnd,
      };
    } finally {
      lock.release();
    }
  }

  async readMessage(account: string, mailbox: string, uid: number): Promise<ReadMessageResult> {
    assertMailbox(mailbox);
    if (!Number.isSafeInteger(uid) || uid <= 0) {
      throw new MailError('Invalid UID');
    }
    const client = await this.imap(account);
    const lock = await client.getMailboxLock(mailbox);
    try {
      const download = await client.download(uid, undefined, { uid: true });
      if (!download.content) {
        throw new MailError(`Message ${uid} was not found in mailbox "${mailbox}"`);
      }
      const chunks: Buffer[] = [];
      for await (const chunk of download.content) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const parsed = await simpleParser(Buffer.concat(chunks));
      return {
        uid,
        subject: parsed.subject ?? '',
        ...(parsed.text !== undefined ? { text: parsed.text } : {}),
        ...(typeof parsed.html === 'string' ? { html: parsed.html } : {}),
        headers: headerRecord(parsed.headerLines),
        attachments: parsed.attachments.map((attachment) => ({
          filename: attachment.filename ?? null,
          contentType: attachment.contentType,
          size: attachment.size,
          contentId: attachment.contentId ?? null,
        })),
      };
    } finally {
      lock.release();
    }
  }

  private mailOptions(validated: ValidatedMessage, from: string, messageId?: string) {
    return {
      from,
      to: validated.to,
      ...(validated.cc.length > 0 ? { cc: validated.cc } : {}),
      ...(validated.bcc.length > 0 ? { bcc: validated.bcc } : {}),
      ...(validated.subject ? { subject: validated.subject } : {}),
      ...(validated.text !== undefined ? { text: validated.text } : {}),
      ...(validated.html !== undefined ? { html: validated.html } : {}),
      ...(validated.attachments.length > 0
        ? {
            attachments: validated.attachments.map((attachment) => ({
              filename: attachment.filename,
              contentType: attachment.contentType,
              content: attachment.content,
            })),
          }
        : {}),
      ...(messageId ? { messageId } : {}),
      disableFileAccess: true,
      disableUrlAccess: true,
    };
  }

  private async buildMime(options: ReturnType<MailService['mailOptions']>): Promise<Buffer> {
    const transport = nodemailer.createTransport({
      streamTransport: true,
      buffer: true,
      newline: 'unix',
    });
    const info = await transport.sendMail(options);
    if (!Buffer.isBuffer(info.message)) {
      throw new MailError('Could not render the message as MIME');
    }
    return info.message;
  }

  private preview(account: string, from: string, validated: ValidatedMessage): SendPreview {
    return {
      account,
      from,
      to: validated.to,
      cc: validated.cc,
      bcc: validated.bcc,
      subject: validated.subject,
      decisions: validated.decisions,
      reasons: validated.reasons,
    };
  }

  private allRecipients(validated: ValidatedMessage): string[] {
    return [...validated.to, ...validated.cc, ...validated.bcc];
  }

  async createDraft(account: string, message: MessageInput): Promise<{ account: string; folder: string; uid: number | null; preview: SendPreview }> {
    const config = this.account(account);
    const validated = validateMessage(message, this.config.security.send, {
      enforceRecipients: this.config.security.send.applyToDrafts,
    });
    if (!validated.allowed) {
      this.audit({
        action: 'draft',
        account,
        recipients: this.allRecipients(validated),
        decision: 'deny',
        reason: validated.reasons.join('; '),
      });
      throw new MailError(`Draft denied by recipient policy: ${validated.reasons.join('; ')}`);
    }

    const from = config.smtp.auth.user;
    const mime = await this.buildMime(this.mailOptions(validated, from));
    const client = await this.imap(account);
    let result;
    try {
      result = await client.append(config.draftsFolder, mime, ['\\Draft', '\\Seen']);
    } catch (error) {
      this.fail(`Appending draft to account "${account}" failed`, error);
    }
    if (result === false) {
      throw new MailError(`Appending draft to folder "${config.draftsFolder}" was rejected by the server`);
    }
    this.audit({
      action: 'draft',
      account,
      recipients: this.allRecipients(validated),
      decision: 'allow',
    });
    return {
      account,
      folder: config.draftsFolder,
      uid: result?.uid ?? null,
      preview: this.preview(account, from, validated),
    };
  }

  async sendMessage(account: string, message: MessageInput, dryRun = false): Promise<SendResult> {
    const config = this.account(account);
    const validated = validateMessage(message, this.config.security.send);
    const from = config.smtp.auth.user;
    const recipients = this.allRecipients(validated);

    if (!validated.allowed) {
      this.audit({
        action: 'send',
        account,
        recipients,
        decision: 'deny',
        reason: validated.reasons.join('; '),
        ...(dryRun ? { details: 'dryRun' } : {}),
      });
      if (dryRun) {
        return { ...this.preview(account, from, validated), dryRun: true, allowed: false };
      }
      throw new MailError(`Send denied by recipient policy: ${validated.reasons.join('; ')}`);
    }

    if (dryRun) {
      this.audit({ action: 'send', account, recipients, decision: 'allow', details: 'dryRun' });
      return { ...this.preview(account, from, validated), dryRun: true, allowed: true };
    }

    const messageId = `<${randomUUID()}@${domainOf(from)}>`;
    const options = this.mailOptions(validated, from, messageId);
    const mailer = await this.mailer(account);
    try {
      await mailer.sendMail(options);
    } catch (error) {
      this.audit({
        action: 'send',
        account,
        recipients,
        decision: 'error',
        reason: this.sanitize(error),
      });
      this.fail(`Sending message via account "${account}" failed`, error);
    }

    let sentCopy: SendResult['sentCopy'];
    if (config.sentFolder) {
      try {
        const mime = await this.buildMime(options);
        const client = await this.imap(account);
        const appended = await client.append(config.sentFolder, mime, ['\\Seen']);
        sentCopy = { folder: config.sentFolder, uid: appended && appended.uid !== undefined ? appended.uid : null, ok: appended !== false };
      } catch (error) {
        sentCopy = { folder: config.sentFolder, uid: null, ok: false, error: this.sanitize(error) };
      }
    }

    this.audit({ action: 'send', account, recipients, decision: 'allow' });
    return {
      ...this.preview(account, from, validated),
      dryRun: false,
      allowed: true,
      messageId,
      ...(sentCopy ? { sentCopy } : {}),
    };
  }

  async setFlags(
    account: string,
    mailbox: string,
    uid: number,
    flags: { add?: string[]; remove?: string[] },
  ): Promise<{ uid: number; flags: { added: string[]; removed: string[] } }> {
    assertMailbox(mailbox);
    if (!Number.isSafeInteger(uid) || uid <= 0) {
      throw new MailError('Invalid UID');
    }
    const add = (flags.add ?? []).map((flag) => flag.trim());
    const remove = (flags.remove ?? []).map((flag) => flag.trim());
    for (const flag of [...add, ...remove]) {
      if (!ALLOWED_FLAGS.has(flag)) {
        throw new MailError(`Unsupported flag "${flag}". Allowed flags: ${[...ALLOWED_FLAGS].join(', ')}`);
      }
    }
    const client = await this.imap(account);
    const lock = await client.getMailboxLock(mailbox);
    try {
      if (add.length > 0) {
        await client.messageFlagsAdd(uid, add, { uid: true });
      }
      if (remove.length > 0) {
        await client.messageFlagsRemove(uid, remove, { uid: true });
      }
      this.audit({ action: 'flags', account, decision: 'allow', details: `uid=${uid}` });
      return { uid, flags: { added: add, removed: remove } };
    } finally {
      lock.release();
    }
  }

  async moveMessage(account: string, mailbox: string, uid: number, destination: string): Promise<{ uid: number; destination: string; moved: boolean }> {
    assertMailbox(mailbox);
    assertMailbox(destination);
    if (!Number.isSafeInteger(uid) || uid <= 0) {
      throw new MailError('Invalid UID');
    }
    const client = await this.imap(account);
    const lock = await client.getMailboxLock(mailbox);
    try {
      const result = await client.messageMove(uid, destination, { uid: true });
      this.audit({ action: 'move', account, decision: result === false ? 'error' : 'allow', details: `uid=${uid}` });
      return { uid, destination, moved: result !== false };
    } finally {
      lock.release();
    }
  }

  async deleteMessage(account: string, mailbox: string, uid: number): Promise<{ uid: number; deleted: boolean }> {
    const config = this.account(account);
    if (!config.allowDelete) {
      throw new MailError(
        `Deleting messages is disabled for account "${account}" (allowDelete=false). Enable it explicitly in the config file.`,
      );
    }
    assertMailbox(mailbox);
    if (!Number.isSafeInteger(uid) || uid <= 0) {
      throw new MailError('Invalid UID');
    }
    const client = await this.imap(account);
    // imapflow's messageDelete() falls back to a plain EXPUNGE without UIDPLUS, which would
    // permanently remove unrelated messages flagged \Deleted. Fail closed in that case.
    if (!client.capabilities.has('UIDPLUS')) {
      throw new MailError(
        `Deleting messages requires the IMAP UIDPLUS capability on account "${account}"; no message was deleted.`,
      );
    }
    const lock = await client.getMailboxLock(mailbox);
    try {
      const deleted = await client.messageDelete(uid, { uid: true });
      this.audit({ action: 'delete', account, decision: deleted ? 'allow' : 'error', details: `uid=${uid}` });
      return { uid, deleted };
    } finally {
      lock.release();
    }
  }

  async close(): Promise<void> {
    const closers: Array<Promise<unknown>> = [];
    for (const pending of this.imapClients.values()) {
      closers.push(
        pending.then(
          (client) => client.logout(),
          () => undefined,
        ),
      );
    }
    for (const mailer of this.mailers.values()) {
      closers.push(Promise.resolve().then(() => mailer.close?.()));
    }
    await Promise.allSettled(closers);
    this.imapClients.clear();
    this.mailers.clear();
    this.tokenCache.clear();
  }
}
