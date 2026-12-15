import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { z, ZodError } from 'zod';

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

const AUTH_ENV_KEYS = [
  'passwordEnv',
  'accessTokenEnv',
  'refreshTokenEnv',
  'clientSecretEnv',
] as const;

const SECRET_KEY_PATTERN = /(?:pass(word|wd)?|secret|token|api[_-]?key|credential)/i;
const ALLOWED_SECRETISH_KEYS = new Set<string>([...AUTH_ENV_KEYS, 'tokenUrl']);
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

const envNameSchema = z
  .string()
  .regex(ENV_NAME_PATTERN, 'must be an environment variable name (A-Z, 0-9, _)');

const authSchema = z
  .object({
    method: z.enum(['password', 'oauth2']),
    user: z.string().min(1),
    passwordEnv: envNameSchema.optional(),
    accessTokenEnv: envNameSchema.optional(),
    refreshTokenEnv: envNameSchema.optional(),
    clientId: z.string().min(1).optional(),
    clientSecretEnv: envNameSchema.optional(),
    tokenUrl: z
      .string()
      .url()
      .refine((value) => new URL(value).protocol === 'https:', 'must use https://')
      .optional(),
    scope: z.string().min(1).optional(),
  })
  .strict()
  .superRefine((auth, ctx) => {
    if (auth.method === 'password') {
      if (!auth.passwordEnv) {
        ctx.addIssue({ code: 'custom', path: ['passwordEnv'], message: 'required for method "password"' });
      }
      for (const key of ['accessTokenEnv', 'refreshTokenEnv', 'clientSecretEnv'] as const) {
        if (auth[key]) {
          ctx.addIssue({ code: 'custom', path: [key], message: 'not allowed for method "password"' });
        }
      }
    }
    if (auth.method === 'oauth2') {
      if (!auth.accessTokenEnv && !auth.refreshTokenEnv) {
        ctx.addIssue({
          code: 'custom',
          path: ['accessTokenEnv'],
          message: 'either accessTokenEnv or refreshTokenEnv is required for method "oauth2"',
        });
      }
      if (auth.passwordEnv) {
        ctx.addIssue({ code: 'custom', path: ['passwordEnv'], message: 'not allowed for method "oauth2"' });
      }
      if (auth.refreshTokenEnv && !auth.tokenUrl) {
        ctx.addIssue({ code: 'custom', path: ['tokenUrl'], message: 'required when refreshTokenEnv is set' });
      }
    }
  });

const serverSchema = z
  .object({
    host: z.string().min(1),
    port: z.number().int().min(1).max(65535),
    secure: z.boolean(),
    auth: authSchema,
  })
  .strict();

const accountSchema = z
  .object({
    imap: serverSchema,
    smtp: serverSchema,
    draftsFolder: z.string().min(1).default('Drafts'),
    sentFolder: z.string().min(1).default('Sent'),
    allowDelete: z.boolean().default(false),
  })
  .strict();

// A domain rule is either a plain domain ("corp.example", exact match only) or a wildcard
// domain ("*.corp.example", strict subdomains only). Labels are LDH (letters/digits/hyphens,
// alphanumeric at both ends, 1-63 chars). Keep in sync with DOMAIN_RULE_PATTERN in security.ts,
// which re-validates programmatically constructed policies at runtime.
const DOMAIN_RULE_PATTERN =
  /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

const recipientRuleSchema = z.union([
  z.string().min(1).max(320),
  z
    .object({
      domain: z
        .string()
        .min(1)
        .max(253)
        .regex(DOMAIN_RULE_PATTERN, 'must be a valid domain or a "*.domain" wildcard'),
    })
    .strict(),
  z.object({ regex: z.string().min(1).max(256) }).strict(),
]);

const sendPolicySchema = z
  .object({
    allow: z.array(recipientRuleSchema).default([]),
    deny: z.array(recipientRuleSchema).default([]),
    recipientLists: z.record(z.string(), z.array(z.string().min(1))).default({}),
    maxRecipients: z.number().int().positive().default(20),
    maxSubjectLength: z.number().int().positive().default(200),
    maxBodyLength: z.number().int().positive().default(100000),
    maxAttachments: z.number().int().nonnegative().default(10),
    maxAttachmentBytes: z.number().int().positive().default(10485760),
    applyToDrafts: z.boolean().default(true),
    // Additive shortcut on top of the allow whitelist: also allow the sending account's
    // own address (smtp.auth.user). Never replaces allow rules; deny rules still win.
    allowSelf: z.boolean().default(false),
  })
  .strict();

const configSchema = z
  .object({
    accounts: z
      .record(z.string().min(1), accountSchema)
      .refine((accounts) => Object.keys(accounts).length > 0, 'at least one account is required'),
    security: z
      .object({
        send: sendPolicySchema.optional(),
      })
      .strict()
      .optional(),
    audit: z
      .object({
        stderr: z.boolean().default(true),
      })
      .strict()
      .optional(),
  })
  .strict()
  .transform((raw) => ({
    accounts: raw.accounts,
    security: { send: raw.security?.send ?? sendPolicySchema.parse({}) },
    audit: { stderr: raw.audit?.stderr ?? true },
  }));

export type Config = z.output<typeof configSchema> & { debug: boolean };
export type AccountConfig = Config['accounts'][string];
export type AuthConfig = AccountConfig['imap']['auth'];
export type SendPolicy = Config['security']['send'];

export interface LoadConfigOptions {
  configPath?: string;
  env?: NodeJS.ProcessEnv;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Keys starting with "_" are comment keys and are ignored everywhere in the config file. */
function stripCommentKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripCommentKeys);
  }
  if (isRecord(value)) {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (!key.startsWith('_')) {
        result[key] = stripCommentKeys(item);
      }
    }
    return result;
  }
  return value;
}

function assertNoInlineSecrets(value: unknown, label: string): void {
  if (!isRecord(value)) {
    return;
  }
  for (const [key, item] of Object.entries(value)) {
    // Only leaf values can be secret material. Object keys are account/list names and must
    // not be rejected for containing words like "pass" or "token".
    if (!isRecord(item) && !Array.isArray(item) && SECRET_KEY_PATTERN.test(key) && !ALLOWED_SECRETISH_KEYS.has(key)) {
      throw new ConfigError(
        `Inline secrets are not allowed in ${label}: key "${key}" looks like a credential. ` +
          `Use passwordEnv / accessTokenEnv / refreshTokenEnv / clientSecretEnv with an environment ` +
          `variable name instead. Inject the value from your secret store; never write it to the config file.`,
      );
    }
    assertNoInlineSecrets(item, `${label}.${key}`);
  }
}

function expandPath(value: string): string {
  if (value === '~' || value.startsWith('~/')) {
    return join(homedir(), value.slice(2));
  }
  return resolve(value);
}

function readBoolEnv(name: string, fallback: boolean, env: NodeJS.ProcessEnv): boolean {
  const raw = env[name];
  if (raw === undefined || raw === '') {
    return fallback;
  }
  if (/^(1|true|yes|on)$/i.test(raw)) {
    return true;
  }
  if (/^(0|false|no|off)$/i.test(raw)) {
    return false;
  }
  throw new ConfigError(
    `Invalid boolean value in ${name}; expected 1/true/yes/on or 0/false/no/off (value omitted).`,
  );
}

function requireEnv(name: string, context: string, env: NodeJS.ProcessEnv): string {
  const value = env[name];
  if (typeof value !== 'string' || value.length === 0) {
    throw new ConfigError(
      `Missing environment variable ${name} for ${context}. ` +
        `Inject it from your secret store before starting the server; never put secret values in the config file.`,
    );
  }
  return value;
}

function checkAuthEnv(auth: AuthConfig, context: string, env: NodeJS.ProcessEnv): void {
  for (const key of AUTH_ENV_KEYS) {
    const name = auth[key];
    if (name) {
      requireEnv(name, `${context} (${key})`, env);
    }
  }
}

function formatZodError(error: ZodError): string {
  const details = error.issues
    .map((issue) => `${issue.path.length > 0 ? issue.path.join('.') : '(root)'}: ${issue.message}`)
    .join('; ');
  return `Invalid configuration structure: ${details}`;
}

export function loadConfig(options: LoadConfigOptions = {}): Config {
  const env = options.env ?? process.env;
  const requestedPath =
    options.configPath ?? env.EMAIL_MCP_CONFIG ?? join(homedir(), '.config', 'email-mcp', 'config.json');
  const configPath = expandPath(requestedPath);

  let contents: string;
  try {
    contents = readFileSync(configPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new ConfigError(
        `Config file not found: ${configPath}. Create it from config.example.json and set ` +
          `EMAIL_MCP_CONFIG to its path (or place it at ~/.config/email-mcp/config.json).`,
      );
    }
    throw new ConfigError(`Could not read config file ${configPath}: ${(error as Error).message}`);
  }

  let json: unknown;
  try {
    json = JSON.parse(contents);
  } catch {
    throw new ConfigError(`Config file ${configPath} does not contain valid JSON.`);
  }

  const cleaned = stripCommentKeys(json);
  assertNoInlineSecrets(cleaned, configPath);

  let parsed: z.output<typeof configSchema>;
  try {
    parsed = configSchema.parse(cleaned);
  } catch (error) {
    if (error instanceof ZodError) {
      throw new ConfigError(formatZodError(error));
    }
    throw error;
  }

  for (const [name, account] of Object.entries(parsed.accounts)) {
    checkAuthEnv(account.imap.auth, `account "${name}" IMAP`, env);
    checkAuthEnv(account.smtp.auth, `account "${name}" SMTP`, env);
  }

  return {
    ...parsed,
    debug: readBoolEnv('EMAIL_MCP_DEBUG', false, env),
    audit: { stderr: readBoolEnv('EMAIL_MCP_AUDIT_LOG', parsed.audit.stderr, env) },
  };
}
