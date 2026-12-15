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
    allowSelf: false,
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

  it('pins unanchored regex semantics: a bare pattern matches as a substring, an anchored one only exactly', () => {
    const unanchored = policy({ allow: [{ regex: 'example' }] });
    expect(evaluateRecipients(['alice@example.com'], unanchored).decisions[0]).toMatchObject({
      allowed: true,
      reason: 'allow:regex',
    });

    const anchored = policy({ allow: [{ regex: '^alice@example\\.com$' }] });
    expect(evaluateRecipients(['alice@example.com'], anchored).allowed).toBe(true);
    expect(evaluateRecipients(['xalice@example.com'], anchored).allowed).toBe(false);
    expect(evaluateRecipients(['alice@example.com.evil.com'], anchored).allowed).toBe(false);
  });

  it('lets deny rules win over allow rules', () => {
    const rules = policy({ allow: [{ domain: 'example.com' }], deny: ['blocked@example.com'] });
    expect(evaluateRecipients(['blocked@example.com'], rules).decisions[0]).toMatchObject({
      allowed: false,
      reason: 'deny:exact',
    });
    expect(evaluateRecipients(['ok@example.com'], rules).allowed).toBe(true);
  });

  it('matches a wildcard domain only for strict subdomains, never the apex or lookalikes', () => {
    const rules = policy({ allow: [{ domain: '*.corp.example' }] });
    expect(evaluateRecipients(['svc@alerts.corp.example'], rules).decisions[0]).toMatchObject({
      allowed: true,
      reason: 'allow:domain',
    });
    expect(evaluateRecipients(['a@deep.sub.corp.example'], rules).allowed).toBe(true);
    expect(evaluateRecipients(['a@corp.example'], rules).decisions[0]).toMatchObject({
      allowed: false,
      reason: 'not-allowed: no allow rule matched',
    });
    expect(evaluateRecipients(['a@evilexample.org'], rules).allowed).toBe(false);
    expect(evaluateRecipients(['a@corp.example.evil.com'], rules).allowed).toBe(false);
    expect(evaluateRecipients(['a@notcorp.example'], rules).allowed).toBe(false);
  });

  it('keeps plain domain rules exact-only (subdomains are not implied)', () => {
    const rules = policy({ allow: [{ domain: 'corp.example' }] });
    expect(evaluateRecipients(['a@corp.example'], rules).allowed).toBe(true);
    expect(evaluateRecipients(['a@alerts.corp.example'], rules).allowed).toBe(false);
  });

  it('matches wildcard domains case-insensitively', () => {
    const rules = policy({ allow: [{ domain: '*.Corp.Example' }] });
    expect(evaluateRecipients(['svc@ALERTS.CORP.EXAMPLE'], rules).allowed).toBe(true);
  });

  it('lets a wildcard deny rule win over allow rules and over allowSelf', () => {
    const exactAllow = policy({
      allow: ['svc@alerts.corp.example'],
      deny: [{ domain: '*.corp.example' }],
    });
    expect(evaluateRecipients(['svc@alerts.corp.example'], exactAllow).decisions[0]).toMatchObject({
      allowed: false,
      reason: 'deny:domain',
    });

    const selfRules = policy({
      allow: [],
      allowSelf: true,
      deny: [{ domain: '*.corp.example' }],
    });
    expect(
      evaluateRecipients(['svc@alerts.corp.example'], selfRules, { ownAddress: 'svc@alerts.corp.example' })
        .decisions[0],
    ).toMatchObject({ allowed: false, reason: 'deny:domain' });
  });

  it('rejects malformed domain rules constructed programmatically instead of silently ignoring them', () => {
    for (const domain of ['*', '*.', '**.corp.example', 'exam*ple.com', '*example.com', 'a..b.com']) {
      const rules = policy({ allow: [{ domain }] });
      expect(() => evaluateRecipients(['a@corp.example'], rules)).toThrow(/Invalid domain recipient rule/);
    }
    const result = validateMessage(
      { to: ['a@corp.example'] },
      policy({ allow: [{ domain: 'exam*ple.com' }] }),
    );
    expect(result.allowed).toBe(false);
    expect(result.reasons.join(' | ')).toMatch(/Invalid domain recipient rule/);
  });

  it('rejects more than 100 regex rules and regexes longer than 256 characters', () => {
    const many = policy({ allow: Array.from({ length: 101 }, () => ({ regex: 'a' })) });
    expect(() => evaluateRecipients(['a@example.com'], many)).toThrow(/Too many regex/);
    const long = policy({ allow: [{ regex: 'a'.repeat(257) }] });
    expect(() => evaluateRecipients(['a@example.com'], long)).toThrow(/maximum length/);
  });
});

describe('evaluateRecipients with allowSelf', () => {
  const own = 'user@example.com';

  it('allows the own address with an empty allow list (reason allow:self)', () => {
    const result = evaluateRecipients(['user@example.com'], policy({ allow: [], allowSelf: true }), {
      ownAddress: own,
    });
    expect(result.allowed).toBe(true);
    expect(result.decisions[0]).toMatchObject({ allowed: true, reason: 'allow:self' });
  });

  it('still denies by default when allowSelf is false and allow is empty', () => {
    const result = evaluateRecipients(['user@example.com'], policy({ allow: [], allowSelf: false }), {
      ownAddress: own,
    });
    expect(result.allowed).toBe(false);
    expect(result.decisions[0]?.reason).toMatch(/deny-by-default/);
  });

  it('denies non-self recipients by default when allow is empty despite allowSelf', () => {
    const result = evaluateRecipients(['other@example.com'], policy({ allow: [], allowSelf: true }), {
      ownAddress: own,
    });
    expect(result.allowed).toBe(false);
    expect(result.decisions[0]?.reason).toMatch(/deny-by-default/);
  });

  it('lets an exact deny rule win over allowSelf', () => {
    const result = evaluateRecipients(
      ['user@example.com'],
      policy({ allow: [], allowSelf: true, deny: ['user@example.com'] }),
      { ownAddress: own },
    );
    expect(result.decisions[0]).toMatchObject({ allowed: false, reason: 'deny:exact' });
  });

  it('matches the own address case-insensitively', () => {
    const result = evaluateRecipients(['user@example.com'], policy({ allow: [], allowSelf: true }), {
      ownAddress: 'USER@Example.COM',
    });
    expect(result.decisions[0]).toMatchObject({ allowed: true, reason: 'allow:self' });
  });

  it('never matches an invalid own address and does not throw', () => {
    const rules = policy({ allow: [], allowSelf: true });
    for (const ownAddress of ['alice', '', undefined]) {
      expect(() =>
        evaluateRecipients(['alice@example.com'], rules, { ownAddress }),
      ).not.toThrow();
      const result = evaluateRecipients(['alice@example.com'], rules, { ownAddress });
      expect(result.allowed).toBe(false);
      expect(result.decisions[0]?.reason).toMatch(/deny-by-default/);
    }
  });

  it('pins allow:self as the reason when an exact allow rule would also match (self is checked first)', () => {
    const result = evaluateRecipients(
      ['user@example.com'],
      policy({ allow: ['user@example.com'], allowSelf: true }),
      { ownAddress: own },
    );
    expect(result.decisions[0]).toMatchObject({ allowed: true, reason: 'allow:self' });
  });

  it('composes with the general allow whitelist instead of replacing it', () => {
    const rules = policy({ allow: ['alice@example.com'], allowSelf: true });
    expect(evaluateRecipients(['alice@example.com'], rules, { ownAddress: own }).decisions[0]).toMatchObject({
      allowed: true,
      reason: 'allow:exact',
    });
    expect(evaluateRecipients(['user@example.com'], rules, { ownAddress: own }).decisions[0]).toMatchObject({
      allowed: true,
      reason: 'allow:self',
    });
    expect(evaluateRecipients(['bob@example.com'], rules, { ownAddress: own }).decisions[0]).toMatchObject({
      allowed: false,
      reason: 'not-allowed: no allow rule matched',
    });
  });

  it('allows the own address in cc and bcc via validateMessage', () => {
    const rules = policy({ allow: [], allowSelf: true });
    const result = validateMessage(
      { to: ['user@example.com'], cc: ['user@example.com'], bcc: ['user@example.com'] },
      rules,
      { ownAddress: own },
    );
    expect(result.allowed).toBe(true);
    expect(result.decisions.map((decision) => decision.reason)).toEqual(['allow:self', 'allow:self', 'allow:self']);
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

  it('allows the own list member via allowSelf and denies other members (mixed decisions)', () => {
    const rules = policy({
      allow: [],
      allowSelf: true,
      recipientLists: { team: ['user@example.com', 'other@example.com'] },
    });
    const result = validateMessage({ to: ['@team'], subject: 'Hello' }, rules, { ownAddress: 'user@example.com' });
    expect(result.allowed).toBe(false);
    expect(result.to).toEqual(['user@example.com', 'other@example.com']);
    expect(result.decisions).toEqual([
      { address: 'user@example.com', allowed: true, reason: 'allow:self' },
      { address: 'other@example.com', allowed: false, reason: 'deny-by-default: no allow rules configured' },
    ]);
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
