import { randomUUID } from 'node:crypto';
import { ImapFlow, type SearchObject } from 'imapflow';
import { simpleParser } from 'mailparser';
import nodemailer, { type Transporter } from 'nodemailer';
import { jitteredBackoff } from './backoff.js';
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
  | 'close'
  | 'idle'
  | 'mailboxOpen'
  | 'on'
  | 'enabled'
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
  /**
   * Builds one IMAP client. The optional fourth argument is set only for the
   * dedicated IDLE watcher client (`disableAutoIdle: true,
   * socketTimeout: WATCHER_SOCKET_TIMEOUT_MS` — see buildImapClient); the
   * shared cached client never sets it.
   */
  imapFactory?: (
    account: string,
    config: AccountConfig,
    auth: ResolvedAuth,
    options?: { disableAutoIdle?: boolean; socketTimeout?: number },
  ) => ImapClient;
  smtpFactory?: (account: string, config: AccountConfig, auth: ResolvedAuth) => Mailer;
  auditLog?: (line: string) => void;
  fetchImpl?: typeof fetch;
  /** Internal/test seam: base delay (ms) for watcher reconnect/rapid-IDLE backoff (default 1000). */
  watchBackoffBaseMs?: number;
  /** Internal/test seam: cap (ms) for watcher reconnect/rapid-IDLE backoff (default 30000). */
  watchBackoffMaxMs?: number;
  /** Internal/test seam: an idle() session at least this long (ms) resets the watcher backoff; shorter settles sleep the current backoff (default 30000). */
  watchIdleResetMs?: number;
  /** Internal/test seam: jitter source in [0, 1] for watcher backoff (default Math.random). */
  watchRandom?: () => number;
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

export interface ReplyDraftInput {
  text: string;
  html?: string;
  subject?: string;
  includeCc?: boolean;
  quote?: boolean;
}

export interface ReplyDraftResult {
  account: string;
  folder: string;
  uid: number | null;
  preview: SendPreview;
  /** Threading headers echoed when the original message carried a Message-ID (additive). */
  inReplyTo?: string;
  references?: string[];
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

/** Wrap a bare message-id token in `<...>`; leave an already bracketed token unchanged. */
function bracketMessageId(token: string): string {
  const value = token.trim();
  return value.startsWith('<') && value.endsWith('>') ? value : `<${value}>`;
}

/**
 * Strict validation for a bracket-normalized message-id token used only in
 * threading headers (In-Reply-To/References). RFC 5322 msg-id (id-left/
 * id-right) permits more specials, but a strict drop is acceptable here:
 * the worst case is losing threading on exotic IDs while the draft is
 * still created. Fail-soft by design — invalid tokens are dropped, never
 * thrown, and never block draft creation. Whitespace-splitting happens
 * before this check, so CRLF can never survive into a token; this pattern
 * additionally requires printable ASCII only, excluding whitespace, `"`
 * (0x22), `:` (0x3A), `<`, `>` and `\` (0x5C) from the interior — a hostile
 * header could otherwise smuggle those into a nodemailer header value.
 */
const MESSAGE_ID_TOKEN_PATTERN = /^<[\x21\x23-\x39\x3B\x3D\x3F-\x5B\x5D-\x7E]+>$/;
/** Maximum total length of one bracketed message-id token (brackets included). */
const MAX_MESSAGE_ID_TOKEN_LENGTH = 998;
/** Maximum number of tokens kept in a References list (most recent ones). */
const MAX_REFERENCES_TOKENS = 100;

/** Bracket-normalize and validate one token, or return undefined when it must be dropped. */
function validMessageIdToken(token: string): string | undefined {
  const normalized = bracketMessageId(token);
  if (normalized.length > MAX_MESSAGE_ID_TOKEN_LENGTH || !MESSAGE_ID_TOKEN_PATTERN.test(normalized)) {
    return undefined;
  }
  return normalized;
}

/**
 * One message-id from a raw header/envelope value: the first whitespace-separated
 * token, bracket-normalized and validated, or undefined when blank/invalid
 * (an invalid original Message-ID yields no In-Reply-To and is not appended
 * to References).
 */
function normalizeMessageId(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const token = raw.trim().split(/\s+/)[0];
  return token ? validMessageIdToken(token) : undefined;
}

/**
 * Message-id tokens from a References-shaped value (string, token list or array of
 * either), bracket-normalized, validated, deduplicated preserving first-seen
 * order, and capped to the most recent MAX_REFERENCES_TOKENS tokens (oldest
 * tokens are dropped from the front).
 */
function messageIdTokens(raw: unknown): string[] {
  const tokens: string[] = [];
  const seen = new Set<string>();
  const visit = (value: unknown): void => {
    if (typeof value === 'string') {
      for (const token of value.split(/\s+/)) {
        if (!token) continue;
        const normalized = validMessageIdToken(token);
        if (normalized && !seen.has(normalized)) {
          seen.add(normalized);
          tokens.push(normalized);
        }
      }
    } else if (Array.isArray(value)) {
      for (const entry of value) visit(entry);
    }
  };
  visit(raw);
  return tokens.slice(-MAX_REFERENCES_TOKENS);
}

/**
 * Trimmed `.address` values of envelope entries; entries without an address are
 * ignored (no name fallback — a reply target must be an address). When
 * `excludeListReferences` is set (reply-draft path only), entries whose trimmed
 * value starts with `@` are dropped: a leading `@` in agent-supplied recipient
 * input refers to a `recipientLists` entry (resolveRecipients), but envelope
 * From/Cc addresses are sender-controlled message data, not agent input lists,
 * so they must never be expanded into list members on the reply path. This does
 * not change resolveRecipients' general recipient-side semantics.
 */
function envelopeAddresses(
  addresses: Array<EnvelopeAddressLike> | undefined | null,
  excludeListReferences = false,
): string[] {
  if (!addresses) return [];
  const result: string[] = [];
  for (const entry of addresses) {
    const address = typeof entry?.address === 'string' ? entry.address.trim() : '';
    if (!address) continue;
    if (excludeListReferences && address.startsWith('@')) continue;
    result.push(address);
  }
  return result;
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
 * Explicit IMAP socket inactivity timeout for the *shared* cached client
 * (5 minutes, the ImapFlow default, pinned here so library default drift
 * cannot silently change it).
 * ImapFlow's socketTimeout arms `socket.setTimeout` (inactivity, not a
 * per-command budget): the timeout handler re-arms while a fetch response
 * is being processed, NOOP-probes when a lock/download is merely quiet,
 * and only errors when an in-flight command is truly stuck. A long
 * `read_message` download that keeps delivering (or draining) data is
 * therefore not truncated by this value.
 *
 * Dedicated IDLE watcher clients deliberately do not use this value: a
 * legitimate long IDLE wait would hit the inactivity watchdog every 300 s
 * and settle spuriously. They are built with the large finite
 * WATCHER_SOCKET_TIMEOUT_MS instead (see below).
 */
export const IMAP_SOCKET_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Socket inactivity timeout for dedicated IDLE watcher clients (24 h).
 * ImapFlow's constructor accepts positive values verbatim, while 0 is
 * normalized back to its 300 s default (`Number(...) || SOCKET_TIMEOUT`
 * in imap-flow.js) — hence a large finite value instead of 0, and never a
 * post-construction property assignment: the same property also arms the
 * IDLE continuation timer in commands/idle.js, so zeroing it would kill
 * real IDLE ~immediately on any server whose "+" is not instant.
 * At 24 h that continuation timer is harmless, and the inactivity
 * watchdog's NOOP-break/re-idle wake on a quiet-but-healthy IDLE shrinks
 * to ~1/day. Dead-peer detection on the watcher connection then relies
 * on TCP keepalive (ImapFlow's configureSocket sets a 5 s keepalive) plus
 * its FIN/RST handlers and the watcher's abort/force-close at shutdown;
 * polling on the shared connection is unaffected throughout. 24 h sits
 * far below Node's 2^31-1 timer limit, so every dist consumer (watchdog
 * arm, IDLE continuation, throttle cap) handles it safely.
 */
export const WATCHER_SOCKET_TIMEOUT_MS = 86_400_000;

/** Default base/cap for the dedicated IDLE watcher reconnect backoff (plus up to 50% jitter). */
export const WATCH_RECONNECT_BASE_MS = 1_000;
export const WATCH_RECONNECT_MAX_MS = 30_000;
/**
 * An idle() session at least this long resets the watcher backoff to its
 * base; a shorter settle sleeps the current backoff before re-idling (see
 * runWatcher). The 30 s threshold keeps a server that ends IDLE every
 * ~1 s from being reset to a ~1 STATUS/s/stream cadence forever: its
 * settles keep sleeping the (doubling, capped) backoff instead.
 */
export const WATCH_IDLE_RESET_MS = 30_000;

/**
 * IDLE availability exactly as the ImapFlow 2.12.2 dist computes it
 * (`hasCapability(connection, 'IDLE')` in tools.js): a plain `IDLE`
 * capability token, or IDLE folded into an active IMAP4rev2 session
 * (tools.js isRev2Active — enabled `IMAP4REV2`, or `IMAP4rev2` advertised
 * without `IMAP4rev1` — and `IDLE` is in IMAP4REV2_FOLDED_CAPABILITIES).
 * Pure helper over the client's capability/enabled collections (the dist
 * stores rev1/rev2 tokens as `IMAP4rev1`/`IMAP4rev2`); never throws.
 */
export function hasIdleCapability(client: {
  capabilities?: { has(name: string): boolean } | null;
  enabled?: { has(name: string): boolean } | null;
}): boolean {
  try {
    const capabilities = client?.capabilities;
    if (capabilities?.has?.('IDLE')) return true;
    const enabled = client?.enabled;
    if (enabled?.has?.('IMAP4REV2')) return true;
    if (capabilities?.has?.('IMAP4rev2') && !capabilities?.has?.('IMAP4rev1')) return true;
  } catch {
    return false;
  }
  return false;
}

function positiveMsOption(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function buildImapClient(
  _account: string,
  config: AccountConfig,
  auth: ResolvedAuth,
  options?: { disableAutoIdle?: boolean; socketTimeout?: number },
): ImapClient {
  const imapAuth =
    auth.method === 'password'
      ? { user: auth.user, pass: auth.password ?? '' }
      : { user: auth.user, accessToken: auth.accessToken ?? '' };
  const client = new ImapFlow({
    host: config.imap.host,
    port: config.imap.port,
    secure: config.imap.secure,
    auth: imapAuth,
    logger: false,
    // Shared client: the pinned 300 s inactivity watchdog. Watcher client:
    // the caller passes WATCHER_SOCKET_TIMEOUT_MS via options. The value is
    // set only here, in the constructor — constructed instances are never
    // mutated (the same property arms the IDLE continuation timer).
    socketTimeout: options?.socketTimeout ?? IMAP_SOCKET_TIMEOUT_MS,
    // Only the dedicated watcher client sets this (verified against the
    // ImapFlow 2.12.2 dist): with auto-IDLE enabled a second idle() call
    // while auto-IDLE runs returns immediately (imap-flow.js idle(),
    // "if (!this.idling)"), which would hot-loop a manual idle loop, and
    // autoidle() would race the manual loop for the connection. The shared
    // cached client keeps the library default unchanged.
    ...(options?.disableAutoIdle ? { disableAutoIdle: true } : {}),
  });
  return client;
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

/** One refcounted dedicated IDLE watcher per (account, mailbox) — see MailService.watchMailbox. */
interface WatchEntry {
  account: string;
  mailbox: string;
  /** Wake callbacks by identity, with a subscription count per callback. */
  subscriptions: Map<() => void, number>;
  stopped: boolean;
  /** Terminal quiet stop (no IDLE capability / mailbox not found): the entry stays until refs reach 0. */
  terminal: boolean;
  currentClient: ImapClient | null;
  backoffMs: number;
  /**
   * Per-entry stop signal, aborted by stopWatcher()/close(). Sleeps and the
   * idle race listen on this signal and remove their listener on settle, so
   * no per-iteration reaction is retained on any long-lived promise.
   */
  controller: AbortController;
  task: Promise<void>;
}

export class MailService {
  private readonly config: Config;
  private readonly env: NodeJS.ProcessEnv;
  private readonly imapFactory: NonNullable<MailServiceOptions['imapFactory']>;
  private readonly smtpFactory: NonNullable<MailServiceOptions['smtpFactory']>;
  private readonly auditLog: NonNullable<MailServiceOptions['auditLog']>;
  private readonly fetchImpl: typeof fetch;
  private readonly secrets: string[];
  private readonly watchBackoffBaseMs: number;
  private readonly watchBackoffMaxMs: number;
  private readonly watchIdleResetMs: number;
  private readonly watchRandom: () => number;

  private readonly imapClients = new Map<string, Promise<ImapClient>>();
  private readonly mailers = new Map<string, Mailer>();
  private readonly tokenCache = new Map<string, { token: string; expiresAt: number }>();
  private readonly watchers = new Map<string, WatchEntry>();
  /** Clients already force-closed by the watcher teardown path (dedupe close/logout per client). */
  private readonly closedWatchClients = new WeakSet<object>();
  private serviceClosed = false;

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
    this.watchBackoffBaseMs = positiveMsOption(options.watchBackoffBaseMs, WATCH_RECONNECT_BASE_MS);
    this.watchBackoffMaxMs = Math.max(
      this.watchBackoffBaseMs,
      positiveMsOption(options.watchBackoffMaxMs, WATCH_RECONNECT_MAX_MS),
    );
    this.watchIdleResetMs = positiveMsOption(options.watchIdleResetMs, WATCH_IDLE_RESET_MS);
    this.watchRandom = options.watchRandom ?? Math.random;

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

  /**
   * Subscribe to push wakes for one (account, mailbox) via a dedicated,
   * read-only IDLE watcher connection (never the shared cached connection,
   * never held under the shared mailbox lock). Synchronous and never
   * throws: an unknown account, an invalid mailbox, a missing IDLE
   * capability or any watcher failure simply means no wakes — callers keep
   * polling. Subscriptions for the same key share one watcher client
   * (refcounted here); the returned unsubscribe is idempotent and stops
   * the watcher when the last reference goes away. Wake callbacks carry
   * no mail content.
   *
   * Terminal entries: when a watcher stops terminally (missing IDLE
   * capability, mailbox not found, or missing client methods), its entry
   * stays in the registry until every reference drains. Later joiners on
   * the same key attach to that terminal entry and get no wakes (and no
   * watcher restart) until the last reference goes away and a fresh entry
   * can start — polling remains the fallback throughout.
   */
  watchMailbox(account: string, mailbox: string, onWake: () => void): () => void {
    if (this.serviceClosed) return () => undefined;
    try {
      assertMailbox(mailbox);
    } catch {
      return () => undefined;
    }
    if (typeof onWake !== 'function') return () => undefined;
    if (!Object.prototype.hasOwnProperty.call(this.config.accounts, account)) return () => undefined;
    const key = JSON.stringify([account, mailbox]);
    let entry = this.watchers.get(key);
    if (!entry) {
      entry = {
        account,
        mailbox,
        subscriptions: new Map(),
        stopped: false,
        terminal: false,
        currentClient: null,
        backoffMs: this.watchBackoffBaseMs,
        controller: new AbortController(),
        task: Promise.resolve(),
      };
      this.watchers.set(key, entry);
      entry.task = this.runWatcher(entry).catch(() => undefined);
    }
    entry.subscriptions.set(onWake, (entry.subscriptions.get(onWake) ?? 0) + 1);
    let released = false;
    const current = entry;
    return () => {
      if (released) return;
      released = true;
      const remaining = (current.subscriptions.get(onWake) ?? 0) - 1;
      if (remaining > 0) {
        current.subscriptions.set(onWake, remaining);
        return;
      }
      current.subscriptions.delete(onWake);
      if (current.subscriptions.size > 0) return;
      if (this.watchers.get(key) === current) {
        this.watchers.delete(key);
      }
      this.stopWatcher(current);
    };
  }

  private stopWatcher(entry: WatchEntry): void {
    entry.stopped = true;
    entry.controller.abort();
    const client = entry.currentClient;
    if (client) void this.closeWatchClient(client);
  }

  private notifyWatch(entry: WatchEntry): void {
    if (entry.stopped || entry.terminal) return;
    for (const callback of [...entry.subscriptions.keys()]) {
      try {
        callback();
      } catch {
        // A throwing subscriber must not break the watcher or other subscribers.
      }
    }
  }

  /**
   * Force close first: closing the client schedules any pending IDLE to
   * break, but loop-level promptness on shutdown comes from the watcher's
   * AbortController race (runWatcher), not from close() settling. Logout
   * after the close is then a swallowed no-op; all errors are swallowed.
   */
  private async closeWatchClient(client: ImapClient): Promise<void> {
    if (this.closedWatchClients.has(client)) return;
    this.closedWatchClients.add(client);
    try {
      client.close?.();
    } catch {
      // Swallow: teardown must never throw into subscriptions.
    }
    try {
      await client.logout?.();
    } catch {
      // Swallow: closing an already-closed connection is expected here.
    }
  }

  private interruptibleWatchSleep(entry: WatchEntry, ms: number): Promise<void> {
    if (ms <= 0 || entry.stopped) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const signal = entry.controller.signal;
      if (signal.aborted) {
        resolve();
        return;
      }
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      signal.addEventListener('abort', finish, { once: true });
    });
  }

  /** Jittered current backoff, then doubles the base for the next failure (capped). */
  private nextWatchBackoff(entry: WatchEntry): number {
    const wait = jitteredBackoff(entry.backoffMs, this.watchRandom);
    entry.backoffMs = Math.min(entry.backoffMs * 2, this.watchBackoffMaxMs);
    return wait;
  }

  /**
   * Dedicated-watcher loop for one entry. Verified ImapFlow pattern
   * (dist 2.12.2): the client is built with disableAutoIdle, mailboxOpen
   * SELECTs/EXAMINEs the mailbox read-only, then `await client.idle()`
   * blocks until IDLE ends (commands/idle.js runIdle via run('IDLE')).
   * Untagged EXISTS arriving during IDLE is emitted as the 'exists' event
   * (imap-flow.js untaggedExists) and wakes subscribers immediately.
   * Each idle() settle also wakes. A settle shorter than the reset
   * threshold (30 s by default; server ends IDLE at once, or a second
   * idle() while already idling returns immediately — imap-flow.js idle())
   * sleeps the current backoff instead of hot-looping; only a settle at
   * or beyond the threshold resets the backoff to its base.
   */
  private async runWatcher(entry: WatchEntry): Promise<void> {
    try {
      while (!entry.stopped && !entry.terminal) {
        let client: ImapClient | undefined;
        let sessionError = false;
        let failed = false;
        try {
          const config = this.account(entry.account);
          const auth = await this.resolveAuth(entry.account, config.imap.auth);
          if (entry.stopped) break;
          client = this.imapFactory(entry.account, config, auth, {
            disableAutoIdle: true,
            socketTimeout: WATCHER_SOCKET_TIMEOUT_MS,
          });
          entry.currentClient = client;
          const sessionClient = client;
          if (
            typeof sessionClient.on !== 'function' ||
            typeof sessionClient.connect !== 'function' ||
            typeof sessionClient.idle !== 'function' ||
            typeof sessionClient.mailboxOpen !== 'function'
          ) {
            entry.terminal = true;
            break;
          }
          try {
            sessionClient.on('exists', () => {
              this.notifyWatch(entry);
            });
          } catch {
            entry.terminal = true;
            break;
          }
          try {
            sessionClient.on('error', () => {
              sessionError = true;
              this.notifyWatch(entry);
            });
          } catch {
            entry.terminal = true;
            break;
          }
          await sessionClient.connect();
          if (entry.stopped) break;
          if (!hasIdleCapability(sessionClient)) {
            entry.terminal = true;
            break;
          }
          await sessionClient.mailboxOpen(entry.mailbox, { readOnly: true });
          if (entry.stopped) break;
          while (!entry.stopped) {
            const startedAt = Date.now();
            const idlePromise = Promise.resolve().then(() => sessionClient.idle());
            type IdleOutcome =
              | { kind: 'value'; value: boolean | undefined }
              | { kind: 'error'; error: unknown }
              | { kind: 'stopped' };
            // Race idle() against the entry's AbortSignal (mirroring
            // sleepWithWake in events.ts): the abort listener is removed on
            // settle, so iterations retain nothing on the long-lived
            // signal. idle() itself may keep running on a client being
            // closed — its handlers below finish as no-ops, so a late
            // rejection is still handled, never unhandled.
            const outcome: IdleOutcome = await new Promise<IdleOutcome>((resolveRace) => {
              let settled = false;
              const signal = entry.controller.signal;
              const finish = (result: IdleOutcome): void => {
                if (settled) return;
                settled = true;
                signal.removeEventListener('abort', onAbort);
                resolveRace(result);
              };
              const onAbort = (): void => finish({ kind: 'stopped' });
              if (signal.aborted) {
                finish({ kind: 'stopped' });
                // Still observe idlePromise so a late rejection is handled.
                void idlePromise.then(
                  () => undefined,
                  () => undefined,
                );
                return;
              }
              signal.addEventListener('abort', onAbort, { once: true });
              void idlePromise.then(
                (value): void => finish({ kind: 'value', value }),
                (error: unknown): void => finish({ kind: 'error', error }),
              );
            });
            if (outcome.kind === 'stopped' || entry.stopped) break;
            if (outcome.kind === 'error') throw outcome.error;
            if (sessionError) throw new Error('Mailbox watcher connection error event');
            if (outcome.value === false) throw new Error('Mailbox watcher IDLE failed');
            this.notifyWatch(entry);
            const elapsed = Date.now() - startedAt;
            if (elapsed >= this.watchIdleResetMs) {
              entry.backoffMs = this.watchBackoffBaseMs;
            } else {
              await this.interruptibleWatchSleep(entry, this.nextWatchBackoff(entry));
            }
          }
        } catch (error) {
          if (entry.stopped) {
            failed = false;
          } else if (isMailboxNotFound(error)) {
            entry.terminal = true;
          } else {
            failed = true;
          }
        } finally {
          if (client) {
            if (entry.currentClient === client) entry.currentClient = null;
            await this.closeWatchClient(client);
          }
        }
        if (entry.stopped || entry.terminal) break;
        if (failed) {
          await this.interruptibleWatchSleep(entry, this.nextWatchBackoff(entry));
        }
      }
    } catch {
      // The watcher task must never reject into subscriptions or close().
    } finally {
      const client = entry.currentClient;
      if (client) {
        entry.currentClient = null;
        void this.closeWatchClient(client);
      }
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

  private mailOptions(
    validated: ValidatedMessage,
    from: string,
    messageId?: string,
    threading?: { inReplyTo?: string; references?: string[] },
  ) {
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
      ...(threading?.inReplyTo ? { inReplyTo: threading.inReplyTo } : {}),
      ...(threading?.references && threading.references.length > 0 ? { references: threading.references } : {}),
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
      ownAddress: config.smtp.auth.user,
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

  /**
   * Create a reply DRAFT to an existing message: To = all usable envelope From
   * addresses of the original (RFC reply semantics), In-Reply-To/References
   * threading headers when the original carried a Message-ID, optional quoted
   * original text. Never sends (no SMTP); appended to the drafts folder only,
   * under the same recipient policy as createDraft (applyToDrafts + ownAddress).
   *
   * The original is fetched once with `{ envelope, source, flags, internalDate }`
   * under a mailbox lock. In the installed imapflow (2.12.2) the `source` fetch
   * item is issued as BODY.PEEK (dist/cjs/commands/fetch.js in imapflow 2.12.2; the esm build mirrors it, `setBodyPeek(null, …)`),
   * so fetching the original does not set `\Seen` on it — the same fetchOne-based
   * mechanism `readMessage`'s `download()` is built on. No flags are set here.
   */
  async createReplyDraft(account: string, mailbox: string, uid: number, input: ReplyDraftInput): Promise<ReplyDraftResult> {
    const config = this.account(account);
    assertMailbox(mailbox);
    if (!Number.isSafeInteger(uid) || uid <= 0) {
      throw new MailError('Invalid UID');
    }
    const client = await this.imap(account);

    type OriginalEnvelope = {
      subject?: string | null;
      from?: EnvelopeAddressLike[] | null;
      cc?: EnvelopeAddressLike[] | null;
      date?: Date | string | null;
      messageId?: string | null;
      references?: unknown;
    };
    let envelope: OriginalEnvelope | undefined;
    let internalDate: Date | string | null | undefined;
    let parsedMail: Awaited<ReturnType<typeof simpleParser>> | undefined;
    const lock = await client.getMailboxLock(mailbox);
    try {
      const original = await client.fetchOne(
        uid,
        { envelope: true, source: true, flags: true, internalDate: true },
        { uid: true },
      );
      if (!original) {
        throw new MailError(`Message ${uid} was not found in mailbox "${mailbox}"`);
      }
      // imapflow 2.12.2's MessageEnvelopeObject has no `references` field (the
      // envelope parser only fills date/subject/messageId/inReplyTo/addresses);
      // read it defensively anyway and merge with the parsed References header.
      envelope = (original.envelope ?? undefined) as unknown as OriginalEnvelope | undefined;
      internalDate = original.internalDate;
      parsedMail = original.source ? await simpleParser(original.source) : undefined;
    } finally {
      lock.release();
    }

    const headerLineValue = (key: string): string | undefined => {
      const line = parsedMail?.headerLines?.find((header) => header.key === key)?.line;
      if (!line) return undefined;
      const separator = line.indexOf(':');
      return separator >= 0 ? line.slice(separator + 1).trim() : undefined;
    };

    // Reply path only: drop leading-'@' envelope addresses instead of letting
    // validateMessage/resolveRecipients expand them as recipientLists (see
    // envelopeAddresses). If every From is dropped, the no-usable-From error
    // below fires and nothing is appended.
    const senderAddresses = envelopeAddresses(envelope?.from, true);
    if (senderAddresses.length === 0) {
      throw new MailError(`Original message ${uid} in mailbox "${mailbox}" has no usable From address to reply to`);
    }

    const parsedSubject = typeof parsedMail?.subject === 'string' ? parsedMail.subject : undefined;
    const originalSubject = envelope?.subject || parsedSubject || '';
    // Empty original subject becomes exactly "Re:" (no trailing space).
    const subject =
      input.subject ??
      (/^re\s*:/i.test(originalSubject) ? originalSubject : originalSubject ? `Re: ${originalSubject}` : 'Re:');

    const ownNormalized = config.smtp.auth.user.trim().toLowerCase();
    const senderNormalized = new Set(senderAddresses.map((address) => address.toLowerCase()));
    let cc: string[] = [];
    if (input.includeCc === true) {
      const seenCc = new Set<string>();
      cc = envelopeAddresses(envelope?.cc, true).filter((address) => {
        const normalized = address.toLowerCase();
        if (normalized === ownNormalized || senderNormalized.has(normalized) || seenCc.has(normalized)) {
          return false;
        }
        seenCc.add(normalized);
        return true;
      });
    }

    const messageId =
      normalizeMessageId(envelope?.messageId) ??
      normalizeMessageId(parsedMail?.messageId) ??
      normalizeMessageId(headerLineValue('message-id'));
    let threading: { inReplyTo: string; references: string[] } | undefined;
    if (messageId) {
      const references = messageIdTokens([envelope?.references, parsedMail?.references, headerLineValue('references')]).filter(
        (token) => token !== messageId,
      );
      references.push(messageId);
      // Final cap (messageIdTokens already caps its own list): keep the most
      // recent MAX_REFERENCES_TOKENS, dropping from the front; the original
      // Message-ID stays last because it was just pushed.
      threading = { inReplyTo: messageId, references: references.slice(-MAX_REFERENCES_TOKENS) };
    }

    let composedText = input.text;
    const originalText = typeof parsedMail?.text === 'string' ? parsedMail.text : undefined;
    if (input.quote !== false && originalText && originalText.trim().length > 0) {
      const dateIso = isoDateString(envelope?.date ?? internalDate ?? parsedMail?.date);
      const quoted = originalText
        .replace(/(?:\r?\n)+$/, '')
        .split(/\r?\n/)
        .map((line) => (line ? `> ${line}` : '>'))
        .join('\n');
      const quoteHeader = [
        `From: ${senderAddresses.join(', ')}`,
        `Subject: ${originalSubject}`,
        ...(dateIso ? [`Date: ${dateIso}`] : []),
      ].join('\n');
      composedText = `${input.text}\n\n----- Original message -----\n${quoteHeader}\n\n${quoted}`;
    }

    const validated = validateMessage(
      {
        to: senderAddresses,
        ...(cc.length > 0 ? { cc } : {}),
        subject,
        text: composedText,
        ...(input.html !== undefined ? { html: input.html } : {}),
      },
      this.config.security.send,
      {
        enforceRecipients: this.config.security.send.applyToDrafts,
        ownAddress: config.smtp.auth.user,
      },
    );
    if (!validated.allowed) {
      this.audit({
        action: 'draft',
        account,
        recipients: this.allRecipients(validated),
        decision: 'deny',
        reason: validated.reasons.join('; '),
      });
      throw new MailError(`Reply draft denied by recipient policy: ${validated.reasons.join('; ')}`);
    }

    const from = config.smtp.auth.user;
    const mime = await this.buildMime(this.mailOptions(validated, from, undefined, threading));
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
      ...(threading ? { inReplyTo: threading.inReplyTo, references: threading.references } : {}),
    };
  }

  async sendMessage(account: string, message: MessageInput, dryRun = false): Promise<SendResult> {
    const config = this.account(account);
    const validated = validateMessage(message, this.config.security.send, {
      ownAddress: config.smtp.auth.user,
    });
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
    this.serviceClosed = true;
    const closers: Array<Promise<unknown>> = [];
    // Stop every dedicated IDLE watcher too: aborting its controller
    // wakes idle/backoff awaits, and the client is force-closed.
    const watcherEntries = [...this.watchers.values()];
    this.watchers.clear();
    for (const entry of watcherEntries) {
      entry.stopped = true;
      entry.controller.abort();
      const client = entry.currentClient;
      if (client) closers.push(this.closeWatchClient(client));
      closers.push(entry.task);
    }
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
