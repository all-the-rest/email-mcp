import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config';

const directories: string[] = [];

function writeConfig(config: unknown): string {
  const directory = mkdtempSync(join(tmpdir(), 'email-mcp-config-'));
  directories.push(directory);
  const file = join(directory, 'config.json');
  writeFileSync(file, JSON.stringify(config));
  return file;
}

function validConfig(): Record<string, unknown> {
  return {
    _comment: 'No secrets in this file — only environment variable names.',
    accounts: {
      work: {
        imap: {
          host: 'imap.example.com',
          port: 993,
          secure: true,
          auth: { method: 'password', user: 'user@example.com', passwordEnv: 'WORK_IMAP_PASSWORD' },
        },
        smtp: {
          host: 'smtp.example.com',
          port: 465,
          secure: true,
          auth: { method: 'password', user: 'user@example.com', passwordEnv: 'WORK_SMTP_PASSWORD' },
        },
      },
    },
    security: { send: { allow: [{ domain: 'example.com' }] } },
  };
}

const env = {
  WORK_IMAP_PASSWORD: 'super-secret-imap-value-that-must-never-appear',
  WORK_SMTP_PASSWORD: 'super-secret-smtp-value-that-must-never-appear',
};

afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory) {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

describe('loadConfig', () => {
  it('loads a valid config and applies defaults', () => {
    const config = loadConfig({ configPath: writeConfig(validConfig()), env });
    expect(config.accounts.work?.draftsFolder).toBe('Drafts');
    expect(config.accounts.work?.sentFolder).toBe('Sent');
    expect(config.accounts.work?.allowDelete).toBe(false);
    expect(config.security.send.applyToDrafts).toBe(true);
    expect(config.security.send.allowSelf).toBe(false);
    expect(config.security.send.maxRecipients).toBe(20);
    expect(config.security.send.maxAttachmentBytes).toBe(10485760);
    expect(config.audit.stderr).toBe(true);
    expect(config.debug).toBe(false);
  });

  it('reports a missing file with its path', () => {
    expect(() => loadConfig({ configPath: '/nonexistent/email-mcp/config.json', env })).toThrow(
      /Config file not found: \/nonexistent\/email-mcp\/config\.json/,
    );
  });

  it('fails when a referenced environment variable is missing, without leaking the value', () => {
    const config = validConfig();
    const file = writeConfig(config);
    expect(() => loadConfig({ configPath: file, env: { WORK_IMAP_PASSWORD: '' } })).toThrow(ConfigError);
    try {
      loadConfig({ configPath: file, env: { WORK_IMAP_PASSWORD: '' } });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      expect(message).toContain('WORK_IMAP_PASSWORD');
      expect(message).not.toContain('super-secret');
    }
  });

  it('rejects inline secrets instead of environment variable names', () => {
    const config = validConfig();
    const accounts = config.accounts as Record<string, { imap: { auth: Record<string, unknown> } }>;
    delete accounts.work?.imap.auth.passwordEnv;
    accounts.work!.imap.auth.password = 'super-secret-inline-password';
    try {
      loadConfig({ configPath: writeConfig(config), env });
      throw new Error('expected ConfigError');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const message = error instanceof Error ? error.message : String(error);
      expect(message).toMatch(/Inline secrets are not allowed/);
      expect(message).not.toContain('super-secret-inline-password');
    }
  });

  it('does not mistake benign account names for inline secrets', () => {
    const config = validConfig();
    config.accounts = {
      'password-reset': (config.accounts as Record<string, unknown>).work,
    };
    const loaded = loadConfig({ configPath: writeConfig(config), env });
    expect(loaded.accounts['password-reset']).toBeDefined();
  });

  it('rejects a cleartext OAuth token endpoint', () => {
    const config = validConfig();
    const accounts = config.accounts as Record<string, { imap: { auth: Record<string, unknown> } }>;
    delete accounts.work!.imap.auth.passwordEnv;
    Object.assign(accounts.work!.imap.auth, {
      method: 'oauth2',
      refreshTokenEnv: 'WORK_REFRESH_TOKEN',
      tokenUrl: 'http://login.example.com/token',
    });
    expect(() =>
      loadConfig({ configPath: writeConfig(config), env: { ...env, WORK_REFRESH_TOKEN: 'refresh' } }),
    ).toThrow(/must use https:\/\//);
  });

  it('accepts allowSelf=true and wildcard/plain domain rules', () => {
    const config = JSON.parse(JSON.stringify(validConfig())) as {
      security: { send: { allow: unknown; deny: unknown; allowSelf: unknown } };
    };
    config.security.send.allow = [
      { domain: '*.corp.example' },
      { domain: 'corp.example' },
      { domain: 'Example.COM' },
      { domain: 'a-b.example.com' },
    ];
    config.security.send.deny = [{ domain: '*.bad.corp.example' }];
    config.security.send.allowSelf = true;
    const loaded = loadConfig({ configPath: writeConfig(config), env });
    expect(loaded.security.send.allowSelf).toBe(true);
    expect(loaded.security.send.allow).toEqual(config.security.send.allow);
    expect(loaded.security.send.deny).toEqual(config.security.send.deny);
  });

  it('rejects malformed domain rules at load time', () => {
    for (const domain of [
      '*',
      '*.',
      '**.example.com',
      'exam*ple.com',
      '*example.com',
      'a..b.com',
      '-bad.example.com',
      'bad-.example.com',
      '.example.com',
      'example.com.',
    ]) {
      const config = JSON.parse(JSON.stringify(validConfig())) as {
        security: { send: { allow: unknown } };
      };
      config.security.send.allow = [{ domain }];
      expect(() => loadConfig({ configPath: writeConfig(config), env }), domain).toThrow(ConfigError);
      expect(() => loadConfig({ configPath: writeConfig(config), env }), domain).toThrow(/Invalid configuration structure/);
    }
  });

  it('denies everything when no security section is configured', () => {
    const config = validConfig();
    delete config.security;
    const loaded = loadConfig({ configPath: writeConfig(config), env });
    expect(loaded.security.send.allow).toEqual([]);
    expect(loaded.security.send.applyToDrafts).toBe(true);
  });

  it('honours EMAIL_MCP_DEBUG and EMAIL_MCP_AUDIT_LOG overrides', () => {
    const file = writeConfig(validConfig());
    const overridden = loadConfig({
      configPath: file,
      env: { ...env, EMAIL_MCP_DEBUG: '1', EMAIL_MCP_AUDIT_LOG: 'false' },
    });
    expect(overridden.debug).toBe(true);
    expect(overridden.audit.stderr).toBe(false);
    expect(() =>
      loadConfig({ configPath: file, env: { ...env, EMAIL_MCP_AUDIT_LOG: 'super-secret-value' } }),
    ).toThrow(/Invalid boolean value in EMAIL_MCP_AUDIT_LOG/);
  });

  it('accepts OAuth2 configs referencing secrets by name', () => {
    const config = validConfig();
    const accounts = config.accounts as Record<string, { imap: { auth: Record<string, unknown> }; smtp: { auth: Record<string, unknown> } }>;
    delete accounts.work!.imap.auth.passwordEnv;
    Object.assign(accounts.work!.imap.auth, {
      method: 'oauth2',
      refreshTokenEnv: 'WORK_REFRESH_TOKEN',
      clientId: 'client-id',
      clientSecretEnv: 'WORK_CLIENT_SECRET',
      tokenUrl: 'https://login.example.com/token',
    });
    const oauthEnv = {
      WORK_IMAP_PASSWORD: 'unused',
      WORK_SMTP_PASSWORD: 'unused',
      WORK_REFRESH_TOKEN: 'a-refresh-token',
      WORK_CLIENT_SECRET: 'a-client-secret',
    };
    const loaded = loadConfig({ configPath: writeConfig(config), env: oauthEnv });
    expect(loaded.accounts.work?.imap.auth.method).toBe('oauth2');
  });
});
