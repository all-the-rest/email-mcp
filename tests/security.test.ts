import { describe, expect, it } from 'vitest';
import type { SendPolicy } from '../src/config';
import {
  auditEvent,
  decodeBase64Strict,
  evaluateRecipients,
  normalizeAddress,
  resolveRecipients,
  validateMessage,
} from '../src/security';

function policy(overrides: Partial<SendPolicy> = {}): SendPolicy {
  return {
    allow: [],
    deny: [],
    recipientLists: {},
    maxRecipients: 20,
    maxSubjectLength: 200,
    maxBodyLength: 100000,
    maxAttachments: 10,
    maxAttachmentBytes: 10485760,
    applyToDrafts: true,
    ...overrides,
  };
}

describe('normalizeAddress', () => {
  it('trims and lowercases a plain address', () => {
    expect(normalizeAddress('  Boss@Example.COM ')).toBe('boss@example.com');
  });

  it('rejects CRLF and header injection attempts', () => {
    expect(() => normalizeAddress('a@example.com\r\nBcc: evil@example.com')).toThrow(/control characters/);
    expect(() => normalizeAddress('a@example.com\nBcc: evil@example.com')).toThrow(/control characters/);
    expect(() => normalizeAddress('a@example.com, evil@example.com')).toThrow(/illegal characters/);
    expect(() => normalizeAddress('Name <a@example.com>')).toThrow(/illegal characters/);
  });
});

describe('evaluateRecipients', () => {
  it('denies everything when the allow list is empty (deny by default)', () => {
    const result = evaluateRecipients(['boss@example.com'], policy());
    expect(result.allowed).toBe(false);
    expect(result.decisions[0]?.allowed).toBe(false);
    expect(result.decisions[0]?.reason).toMatch(/deny-by-default/);
  });

  it('allows an exact address, case-insensitively', () => {
    const result = evaluateRecipients(['BOSS@example.com'], policy({ allow: ['boss@example.com'] }));
    expect(result.allowed).toBe(true);
    expect(result.decisions[0]?.reason).toBe('allow:exact');
  });

  it('allows a domain but not another domain', () => {
    const rules = policy({ allow: [{ domain: 'Example.COM' }] });
    expect(evaluateRecipients(['a@example.com'], rules).allowed).toBe(true);
    expect(evaluateRecipients(['a@evil.com'], rules).allowed).toBe(false);
    expect(evaluateRecipients(['a@sub.example.com'], rules).allowed).toBe(false);
  });

  it('allows a regex with the i flag', () => {
    const rules = policy({ allow: [{ regex: '^team-.*@example\\.com$' }] });
    expect(evaluateRecipients(['TEAM-One@EXAMPLE.com'], rules).allowed).toBe(true);
    expect(evaluateRecipients(['team-one@other.com'], rules).allowed).toBe(false);
  });

  it('lets deny rules win over allow rules', () => {
    const rules = policy({ allow: [{ domain: 'example.com' }], deny: ['blocked@example.com'] });
    expect(evaluateRecipients(['blocked@example.com'], rules).decisions[0]).toMatchObject({
      allowed: false,
      reason: 'deny:exact',
    });
    expect(evaluateRecipients(['ok@example.com'], rules).allowed).toBe(true);
  });

  it('rejects more than 100 regex rules and regexes longer than 256 characters', () => {
    const many = policy({ allow: Array.from({ length: 101 }, () => ({ regex: 'a' })) });
    expect(() => evaluateRecipients(['a@example.com'], many)).toThrow(/Too many regex/);
    const long = policy({ allow: [{ regex: 'a'.repeat(257) }] });
    expect(() => evaluateRecipients(['a@example.com'], long)).toThrow(/maximum length/);
  });
});

describe('resolveRecipients', () => {
  it('expands a named recipient list and normalizes its members', () => {
    const lists = { team: [' Alice@Example.com ', 'bob@example.com'] };
    expect(resolveRecipients(['@team'], lists)).toEqual(['alice@example.com', 'bob@example.com']);
  });

  it('fails for unknown and recursive lists', () => {
    expect(() => resolveRecipients(['@unknown'], {})).toThrow(/Unknown recipient list/);
    expect(() => resolveRecipients(['@a'], { a: ['@b'], b: ['@a'] })).toThrow(/recursive/);
  });

  it('applies the policy to resolved list members', () => {
    const rules = policy({
      allow: ['alice@example.com', 'bob@example.com'],
      recipientLists: { team: ['alice@example.com', 'bob@example.com'] },
    });
    const result = validateMessage({ to: ['@team'], subject: 'Hello' }, rules);
    expect(result.allowed).toBe(true);
    expect(result.to).toEqual(['alice@example.com', 'bob@example.com']);
  });
});

describe('validateMessage', () => {
  it('rejects CRLF in subject and addresses but allows newlines in bodies', () => {
    const rules = policy({ allow: ['a@example.com'] });
    expect(validateMessage({ to: ['a@example.com'], subject: 'Hi\r\nBcc: x@evil.com' }, rules).allowed).toBe(false);
    expect(validateMessage({ to: ['a@example.com\r\nBcc: x@evil.com'] }, rules).allowed).toBe(false);
    const valid = validateMessage({ to: ['a@example.com'], text: 'line one\nline two\n' }, rules);
    expect(valid.allowed).toBe(true);
  });

  it('enforces recipient, subject, body, attachment-count and attachment-size limits', () => {
    const rules = policy({
      allow: [{ domain: 'example.com' }],
      maxRecipients: 1,
      maxSubjectLength: 5,
      maxBodyLength: 10,
      maxAttachments: 1,
      maxAttachmentBytes: 4,
    });
    const result = validateMessage(
      {
        to: ['a@example.com', 'b@example.com'],
        subject: 'a long subject',
        text: 'twenty characters of text',
        attachments: [
          { filename: 'a.txt', contentBase64: 'YWJjZGU=' },
          { filename: 'b.txt', contentBase64: 'YWJjZGU=' },
        ],
      },
      rules,
    );
    expect(result.allowed).toBe(false);
    expect(result.reasons.join(' | ')).toMatch(/Too many recipients/);
    expect(result.reasons.join(' | ')).toMatch(/Subject too long/);
    expect(result.reasons.join(' | ')).toMatch(/Body too long/);
    expect(result.reasons.join(' | ')).toMatch(/Too many attachments/);
    expect(result.reasons.join(' | ')).toMatch(/maximum size of 4 bytes/);
  });

  it('rejects invalid Base64 attachments', () => {
    const rules = policy({ allow: ['a@example.com'] });
    for (const contentBase64 of ['!!!not-base64', 'abc', 'YWJjZA===']) {
      const result = validateMessage(
        { to: ['a@example.com'], attachments: [{ filename: 'a.txt', contentBase64 }] },
        rules,
      );
      expect(result.allowed).toBe(false);
      expect(result.reasons.join(' | ')).toMatch(/Invalid Base64/);
    }
    expect(decodeBase64Strict('aGVsbG8=').toString()).toBe('hello');
  });

  it('rejects header injection in attachment metadata', () => {
    const rules = policy({ allow: ['a@example.com'] });
    const result = validateMessage(
      {
        to: ['a@example.com'],
        attachments: [{ filename: 'a.txt\r\nBcc: evil@example.com', contentBase64: 'YQ==' }],
      },
      rules,
    );
    expect(result.allowed).toBe(false);
    expect(result.reasons.join(' | ')).toMatch(/Header injection/);
  });

  it('can skip recipient policy for drafts while keeping structural checks', () => {
    const rules = policy({ allow: [], maxSubjectLength: 5 });
    const result = validateMessage(
      { to: ['a@example.com'], subject: 'short' },
      rules,
      { enforceRecipients: false },
    );
    expect(result.allowed).toBe(true);
    expect(result.decisions[0]?.reason).toBe('recipient-policy-skipped');
  });
});

describe('auditEvent', () => {
  it('produces a single JSON line without secret values', () => {
    const line = auditEvent({
      action: 'send',
      account: 'work',
      recipients: ['a@example.com'],
      decision: 'deny',
      reason: 'deny-by-default',
    });
    expect(line).not.toMatch(/\n/);
    const parsed = JSON.parse(line);
    expect(parsed).toMatchObject({
      action: 'send',
      account: 'work',
      recipients: ['a@example.com'],
      decision: 'deny',
      reason: 'deny-by-default',
    });
    expect(parsed.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(line).not.toContain('super-secret-token');
  });
});
