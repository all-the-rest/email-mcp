import type { SendPolicy } from './config.js';

export class SecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecurityError';
  }
}

const ADDRESS_PATTERN = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
const CONTROL_PATTERN = /[\u0000-\u001F\u007F]/;
const ILLEGAL_ADDRESS_CHARS = /[\s<>,;:"()[\]\\]/;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export interface RecipientDecision {
  address: string;
  allowed: boolean;
  reason: string;
}

export interface RecipientEvaluation {
  allowed: boolean;
  decisions: RecipientDecision[];
}

export interface AttachmentInput {
  filename: string;
  contentBase64: string;
  contentType?: string;
}

export interface PreparedAttachment {
  filename: string;
  contentType: string;
  content: Buffer;
  size: number;
}

export interface MessageInput {
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  text?: string;
  html?: string;
  attachments?: AttachmentInput[];
}

export interface ValidateOptions {
  /** When false, only structural limits are checked (used for drafts when applyToDrafts=false). */
  enforceRecipients?: boolean;
  /** The sending account's own address (smtp.auth.user); enables the allowSelf shortcut when policy.allowSelf is set. */
  ownAddress?: string;
}

export interface EvaluateOptions {
  /** The sending account's own address (smtp.auth.user); enables the allowSelf shortcut when policy.allowSelf is set. */
  ownAddress?: string;
}

export interface ValidatedMessage {
  allowed: boolean;
  reasons: string[];
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  text?: string;
  html?: string;
  attachments: PreparedAttachment[];
  decisions: RecipientDecision[];
}

export interface AuditEventInput {
  action: string;
  account: string;
  recipients?: readonly string[];
  decision: 'allow' | 'deny' | 'error';
  reason?: string;
  details?: string;
}

type RecipientRule = SendPolicy['allow'][number];

function safeMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function normalizeAddress(input: string): string {
  if (typeof input !== 'string') {
    throw new SecurityError('Invalid recipient address: expected a string');
  }
  const value = input.trim().toLowerCase();
  if (value.length === 0 || value.length > 320) {
    throw new SecurityError('Invalid recipient address: empty or too long');
  }
  if (CONTROL_PATTERN.test(value)) {
    throw new SecurityError('Invalid recipient address: control characters (CRLF/header injection) are not allowed');
  }
  if (ILLEGAL_ADDRESS_CHARS.test(value)) {
    throw new SecurityError('Invalid recipient address: illegal characters');
  }
  if (!ADDRESS_PATTERN.test(value)) {
    throw new SecurityError('Invalid recipient address: expected the form user@example.com');
  }
  return value;
}

export function resolveRecipients(
  input: readonly string[],
  lists: Record<string, string[]>,
  seen: ReadonlySet<string> = new Set<string>(),
): string[] {
  const resolved: string[] = [];
  for (const entry of input) {
    const value = entry.trim();
    if (value.startsWith('@')) {
      const name = value.slice(1);
      if (!name) {
        throw new SecurityError('Empty recipient list name');
      }
      const key = name.toLowerCase();
      if (seen.has(key)) {
        throw new SecurityError(`Recipient list @${name} is recursive`);
      }
      const members = lists[name] ?? lists[key];
      if (!members) {
        throw new SecurityError(`Unknown recipient list @${name}`);
      }
      const nextSeen = new Set(seen);
      nextSeen.add(key);
      resolved.push(...resolveRecipients(members, lists, nextSeen));
    } else {
      resolved.push(normalizeAddress(value));
    }
  }
  return resolved;
}

// Same LDH domain / "*.domain" wildcard shape as DOMAIN_RULE_PATTERN in config.ts (kept in
// sync deliberately: config.ts validates at load time, this re-validates programmatic policies).
const DOMAIN_RULE_PATTERN =
  /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

function ruleMatch(address: string, rule: RecipientRule, prefix: 'allow' | 'deny'): string | null {
  try {
    if (typeof rule === 'string') {
      return normalizeAddress(rule) === address ? `${prefix}:exact` : null;
    }
    if ('domain' in rule) {
      const domain = address.slice(address.lastIndexOf('@') + 1);
      const ruleDomain = rule.domain.trim().toLowerCase();
      if (!DOMAIN_RULE_PATTERN.test(ruleDomain)) {
        // Mirror the invalid-regex handling: fail loudly (converted to a policy denial by
        // validateMessage) instead of silently never matching. Config files are already
        // rejected at load time; this guards programmatically constructed policies.
        throw new SecurityError('Invalid domain recipient rule in configuration');
      }
      if (ruleDomain.startsWith('*.')) {
        // Wildcard: strict subdomain at a dot boundary only. endsWith('.' + suffix) excludes
        // the apex itself and lookalikes (evilexample.org, corp.example.evil.com); any depth
        // of subdomain matches. The reason stays `${prefix}:domain` (it is still a domain rule).
        const suffix = ruleDomain.slice(2);
        return domain.endsWith(`.${suffix}`) ? `${prefix}:domain` : null;
      }
      return domain === ruleDomain ? `${prefix}:domain` : null;
    }
    const pattern = rule.regex;
    if (pattern.length > 256) {
      throw new SecurityError('Regex recipient rule exceeds the maximum length of 256 characters');
    }
    return new RegExp(pattern, 'i').test(address) ? `${prefix}:regex` : null;
  } catch (error) {
    if (error instanceof SecurityError) {
      throw error;
    }
    throw new SecurityError('Invalid regex recipient rule in configuration');
  }
}

function firstMatch(address: string, rules: readonly RecipientRule[], prefix: 'allow' | 'deny'): string | null {
  for (const rule of rules) {
    const reason = ruleMatch(address, rule, prefix);
    if (reason) {
      return reason;
    }
  }
  return null;
}

export function evaluateRecipients(
  recipients: readonly string[],
  policy: SendPolicy,
  options: EvaluateOptions = {},
): RecipientEvaluation {
  // Normalize the account's own address once; an invalid value (plain username, empty, …)
  // simply never matches (fail closed) instead of throwing.
  let normalizedOwn: string | undefined;
  if (options.ownAddress !== undefined) {
    try {
      normalizedOwn = normalizeAddress(options.ownAddress);
    } catch {
      normalizedOwn = undefined;
    }
  }

  const rules = [...policy.allow, ...policy.deny];
  const regexCount = rules.filter((rule): rule is { regex: string } => typeof rule !== 'string' && 'regex' in rule).length;
  if (regexCount > 100) {
    throw new SecurityError('Too many regex recipient rules (maximum is 100)');
  }

  const decisions: RecipientDecision[] = [];
  for (const recipient of recipients) {
    let address: string;
    try {
      address = normalizeAddress(recipient);
    } catch (error) {
      decisions.push({ address: String(recipient), allowed: false, reason: `invalid-address: ${safeMessage(error)}` });
      continue;
    }

    // Decision order per recipient:
    //   (1) deny rules — always win, including over allowSelf and allow rules;
    //   (2) allowSelf — the sending account's own address (additive shortcut on top of the
    //       allow whitelist; checked before the empty-allow branch so allow:[] + allowSelf:true
    //       is a self-only policy);
    //   (3) deny-by-default when no allow rules are configured;
    //   (4) allow rules; otherwise not-allowed.
    const denyReason = firstMatch(address, policy.deny, 'deny');
    if (denyReason) {
      decisions.push({ address, allowed: false, reason: denyReason });
      continue;
    }
    if (policy.allowSelf && normalizedOwn && address === normalizedOwn) {
      decisions.push({ address, allowed: true, reason: 'allow:self' });
      continue;
    }
    if (policy.allow.length === 0) {
      decisions.push({ address, allowed: false, reason: 'deny-by-default: no allow rules configured' });
      continue;
    }
    const allowReason = firstMatch(address, policy.allow, 'allow');
    decisions.push(
      allowReason
        ? { address, allowed: true, reason: allowReason }
        : { address, allowed: false, reason: 'not-allowed: no allow rule matched' },
    );
  }

  return { allowed: decisions.every((decision) => decision.allowed), decisions };
}

export function decodeBase64Strict(value: string): Buffer {
  if (typeof value !== 'string' || value.length % 4 !== 0 || !BASE64_PATTERN.test(value)) {
    throw new SecurityError('Invalid Base64 attachment content');
  }
  const decoded = Buffer.from(value, 'base64');
  if (decoded.toString('base64') !== value) {
    throw new SecurityError('Invalid Base64 attachment content');
  }
  return decoded;
}

export function validateMessage(
  input: MessageInput,
  policy: SendPolicy,
  options: ValidateOptions = {},
): ValidatedMessage {
  const reasons: string[] = [];
  const lists = policy.recipientLists;
  const enforceRecipients = options.enforceRecipients !== false;

  let to: string[] = [];
  let cc: string[] = [];
  let bcc: string[] = [];
  try {
    to = resolveRecipients(input.to ?? [], lists);
    cc = resolveRecipients(input.cc ?? [], lists);
    bcc = resolveRecipients(input.bcc ?? [], lists);
  } catch (error) {
    reasons.push(`Recipients: ${safeMessage(error)}`);
  }

  const allRecipients = [...to, ...cc, ...bcc];
  if (allRecipients.length === 0) {
    reasons.push('At least one recipient is required');
  }
  if (allRecipients.length > policy.maxRecipients) {
    reasons.push(`Too many recipients (maximum is ${policy.maxRecipients})`);
  }

  let decisions: RecipientDecision[];
  if (enforceRecipients) {
    try {
      const evaluation = evaluateRecipients(allRecipients, policy, { ownAddress: options.ownAddress });
      decisions = evaluation.decisions;
      if (!evaluation.allowed) {
        reasons.push('Recipient policy denied the message');
      }
    } catch (error) {
      decisions = [];
      reasons.push(`Recipient policy: ${safeMessage(error)}`);
    }
  } else {
    decisions = allRecipients.map((address) => ({ address, allowed: true, reason: 'recipient-policy-skipped' }));
  }

  const subject = input.subject ?? '';
  if (CONTROL_PATTERN.test(subject)) {
    reasons.push('Subject contains control characters (CRLF/header injection)');
  }
  if (subject.length > policy.maxSubjectLength) {
    reasons.push(`Subject too long (maximum is ${policy.maxSubjectLength} characters)`);
  }

  const text = input.text;
  const html = input.html;
  const bodyLength = (text?.length ?? 0) + (html?.length ?? 0);
  if (bodyLength > policy.maxBodyLength) {
    reasons.push(`Body too long (maximum is ${policy.maxBodyLength} characters)`);
  }

  const attachments: PreparedAttachment[] = [];
  const attachmentInputs = input.attachments ?? [];
  if (attachmentInputs.length > policy.maxAttachments) {
    reasons.push(`Too many attachments (maximum is ${policy.maxAttachments})`);
  }
  attachmentInputs.forEach((attachment, index) => {
    const label = `Attachment ${index + 1}`;
    try {
      if (CONTROL_PATTERN.test(attachment.filename) || CONTROL_PATTERN.test(attachment.contentType ?? '')) {
        throw new SecurityError('Header injection in filename or content type');
      }
      const content = decodeBase64Strict(attachment.contentBase64);
      if (content.length > policy.maxAttachmentBytes) {
        throw new SecurityError(`exceeds the maximum size of ${policy.maxAttachmentBytes} bytes`);
      }
      attachments.push({
        filename: attachment.filename,
        contentType: attachment.contentType ?? 'application/octet-stream',
        content,
        size: content.length,
      });
    } catch (error) {
      reasons.push(`${label}: ${safeMessage(error)}`);
    }
  });

  return {
    allowed: reasons.length === 0,
    reasons,
    to,
    cc,
    bcc,
    subject,
    text,
    html,
    attachments,
    decisions,
  };
}

export function auditEvent(input: AuditEventInput, now: Date = new Date()): string {
  return JSON.stringify({
    timestamp: now.toISOString(),
    action: input.action,
    account: input.account,
    recipients: input.recipients ? [...input.recipients] : [],
    decision: input.decision,
    ...(input.reason ? { reason: input.reason } : {}),
    ...(input.details ? { details: input.details } : {}),
  });
}
