import { isIP } from 'node:net';
import { z } from 'zod';
import { globPatternProblem, isAddress } from '../policy/glob.js';
import { parseCidr } from '../server/ip.js';
import { DEFAULT_REDIRECT_URIS, parseRedirectPattern } from '../server/oauth/redirects.js';
import type { Access, CategoryId } from '../server/registry.js';
import { CATEGORIES } from '../server/registry.js';
import type { SecretRef } from '../secrets/types.js';
import { TOOL_PRESETS } from './preset.js';
import { type AccountSettings, type Settings, TOOL_LEVELS } from './types.js';

/*
 * Every object schema is strict: an unknown key is an error, because a typo
 * such as `readonly: true` must never silently leave a safety switch off.
 * Defaults follow docs/architecture.md, section "Settings file".
 */

/** Minimal tool description used by config rendering and validation. */
export interface CatalogEntry {
  name: string;
  category: CategoryId;
  access: Access;
  title: string;
}

export const ACCOUNT_ALIAS_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
/** Profile and token names follow the alias rules. */
export const NAME_PATTERN = ACCOUNT_ALIAS_PATTERN;
export const TOOL_NAME_PATTERN = /^icloud_[a-z0-9_]{1,60}$/;
/** The profile name that stands for the base settings, it cannot be defined. */
export const DEFAULT_PROFILE = 'default';
export const TOKEN_HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;

const UUID_PATTERN =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export const CATEGORY_IDS = CATEGORIES.map((c) => c.id) as [CategoryId, ...CategoryId[]];
const CATEGORY_ID_SET = new Set<string>(CATEGORY_IDS);

const safeString = (what: string, max = 1024) =>
  z
    .string()
    .min(1, `${what} must not be empty`)
    .max(max)
    .refine((v) => !CONTROL_CHARS.test(v), `${what} must not contain control characters`);

/** A CLI argument that is placed as a positional value must not look like an option. */
const positionalArg = (what: string) =>
  safeString(what).refine((v) => !v.startsWith('-'), `${what} must not start with "-"`);

const binarySchema = safeString('binary', 4096).describe(
  'Executable name (looked up in PATH) or absolute path of the CLI.',
);

function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

const httpsUrl = (what: string, allowLoopbackHttp = false) =>
  z.string().refine((value) => {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return false;
    }
    if (url.username || url.password) return false;
    if (url.protocol === 'https:') return true;
    return allowLoopbackHttp && url.protocol === 'http:' && isLoopback(url.hostname);
  }, `${what} must be an https:// URL without credentials`);

/* ---------------------------------------------------------------- secrets */

const envRef = z.strictObject({
  source: z.literal('env'),
  name: z.string().regex(ENV_NAME_PATTERN, 'name must be an environment variable name'),
});
const fileRef = z.strictObject({
  source: z.literal('file'),
  path: safeString('path', 4096),
});
const keyringRef = z.strictObject({
  source: z.literal('keyring'),
  service: safeString('service', 256).optional(),
  account: safeString('account', 256).optional(),
});
/* A nested keyring ref has no account alias to default to, so account is required. */
const nestedKeyringRef = keyringRef.extend({ account: safeString('account', 256) });
const onePasswordRef = z.strictObject({
  source: z.literal('1password'),
  ref: safeString('ref', 2048).refine(
    (v) => v.startsWith('op://') && !/\s/.test(v),
    'ref must be a secret reference like op://vault/item/field',
  ),
  account: safeString('account', 256).optional(),
  binary: binarySchema.optional(),
});
const passRef = z.strictObject({
  source: z.literal('pass'),
  name: positionalArg('name').refine(
    (v) => !v.split('/').some((p) => p === '..' || p === '.'),
    'name must not contain "." or ".." segments',
  ),
  binary: binarySchema.optional(),
});
const commandRef = z.strictObject({
  source: z.literal('command'),
  command: z
    .array(
      z
        .string()
        .max(4096)
        .refine((v) => !v.includes('\u0000'), 'no NUL characters'),
    )
    .min(1, 'command must name the executable')
    .max(64)
    .refine((argv) => (argv[0] ?? '').length > 0, 'command[0] must not be empty'),
  timeoutSeconds: z.number().int().min(1).max(300).optional(),
});

/* Refs that may appear inside bws.accessToken and vault.token: no bws, no vault, no recursion. */
const nestedSecretRefSchema = z.discriminatedUnion('source', [
  envRef,
  fileRef,
  nestedKeyringRef,
  onePasswordRef,
  passRef,
  commandRef,
]);

const bwsRef = z.strictObject({
  source: z.literal('bws'),
  secretId: z.string().regex(UUID_PATTERN, 'secretId must be a UUID'),
  accessToken: nestedSecretRefSchema.optional(),
  serverUrl: httpsUrl('serverUrl').optional(),
  binary: binarySchema.optional(),
});
const vaultRef = z.strictObject({
  source: z.literal('vault'),
  path: positionalArg('path'),
  field: safeString('field', 256),
  mount: safeString('mount', 256).optional(),
  address: httpsUrl('address', true).optional(),
  token: nestedSecretRefSchema.optional(),
  namespace: safeString('namespace', 256).optional(),
  binary: binarySchema.optional(),
});

export const secretRefSchema = z.discriminatedUnion('source', [
  envRef,
  fileRef,
  keyringRef,
  bwsRef,
  onePasswordRef,
  vaultRef,
  passRef,
  commandRef,
]);

/* --------------------------------------------------------------- accounts */

const address = (what: string) =>
  z
    .string()
    .max(254)
    .refine(isAddress, `${what} must be a plain mail address like jane@icloud.com`);

const globPattern = z.string().superRefine((value, ctx) => {
  const problem = globPatternProblem(value);
  if (problem) ctx.addIssue({ code: 'custom', message: problem });
});

const patternList = (fallback: string[]) => z.array(globPattern).max(500).default(fallback);

/** `host` or `host:port`, lower case, as the URL parser normalizes it. */
function hostSpecProblem(value: string, allowPort: boolean): string | undefined {
  if (value.length === 0 || value.length > 260 || /[\s/?#@\\]/.test(value)) {
    return 'must be a host name';
  }
  let url: URL;
  try {
    url = new URL(`https://${value}/`);
  } catch {
    return 'must be a host name';
  }
  const expected = allowPort ? url.host : url.hostname;
  if (expected !== value.toLowerCase()) {
    return allowPort ? 'must be a host name or host:port' : 'must be a host name without port';
  }
  return undefined;
}

const hostName = (allowPort: boolean) =>
  z
    .string()
    .superRefine((value, ctx) => {
      const problem = hostSpecProblem(value, allowPort);
      if (problem) ctx.addIssue({ code: 'custom', message: problem });
    })
    .transform((v) => v.toLowerCase());

const davUrl = (what: string) =>
  httpsUrl(what).transform((value, ctx) => {
    const url = new URL(value);
    if (url.search || url.hash) {
      ctx.addIssue({ code: 'custom', message: `${what} must not contain a query or fragment` });
      return z.NEVER;
    }
    return url.href;
  });

const port = z.number().int().min(1).max(65535);

export const endpointsSchema = z.strictObject({
  caldavUrl: davUrl('caldavUrl').optional(),
  carddavUrl: davUrl('carddavUrl').optional(),
  imap: z.strictObject({ host: hostName(false), port: port.default(993) }).optional(),
  smtp: z
    .strictObject({
      host: hostName(false),
      port: port.optional(),
      security: z.enum(['starttls', 'tls']).default('starttls'),
    })
    .transform((smtp) => ({
      host: smtp.host,
      port: smtp.port ?? (smtp.security === 'tls' ? 465 : 587),
      security: smtp.security,
    }))
    .optional(),
  allowHosts: z.array(hostName(true)).max(50).default([]),
  tls: z.strictObject({ caFile: safeString('caFile', 4096).optional() }).prefault({}),
});

export const accountSchema = z.strictObject({
  description: safeString('description', 500).optional(),
  appleId: address('appleId'),
  password: secretRefSchema,
  readOnly: z.boolean().default(false),
  calendars: z.strictObject({ read: patternList(['*']), write: patternList(['*']) }).prefault({}),
  // Mailbox paths have levels, '*' stops at a / and would leave every subfolder out.
  mailboxes: z.strictObject({ read: patternList(['**']), write: patternList(['**']) }).prefault({}),
  mail: z
    .strictObject({
      address: address('mail.address').optional(),
      senders: z.array(address('mail.senders entry')).min(1).max(50).optional(),
      recipients: patternList(['*']),
      saveToSent: z.boolean().default(true),
      imapUser: safeString('imapUser', 254).optional(),
    })
    .prefault({}),
  timeoutSeconds: z.number().int().min(1).max(300).default(30),
  endpoints: endpointsSchema.optional(),
});

/* ------------------------------------------------------------ the rest */

const confirmMode = z.enum(['auto', 'always', 'never']);

const attachmentsSchema = z.strictObject({
  downloadDir: safeString('downloadDir', 4096).default('~/Downloads/icloud-mcp'),
  uploadDirs: z.array(safeString('uploadDirs entry', 4096)).max(50).default([]),
  maxDownloadBytes: z
    .number()
    .int()
    .min(1)
    .max(1024 ** 3)
    .default(26214400),
  maxUploadBytes: z
    .number()
    .int()
    .min(1)
    .max(1024 ** 3)
    .default(20971520),
  keepDangerousExtensions: z.boolean().default(false),
});

const safetySchema = z.strictObject({
  untrustedContent: z
    .strictObject({
      stripInvisible: z.boolean().default(true),
      removeHiddenHtml: z.boolean().default(true),
      detectInjection: z.boolean().default(true),
      maxBodyChars: z.number().int().min(1000).max(1_000_000).default(20000),
    })
    .prefault({}),
  outbound: z
    .strictObject({
      confirm: confirmMode.default('always'),
      confirmAfterUntrustedContent: z.boolean().default(true),
      maxPerHour: z.number().int().min(1).max(10_000).default(10),
      maxRecipients: z.number().int().min(1).max(1000).default(20),
      flagUnknownRecipients: z.boolean().default(true),
    })
    .prefault({}),
  drafts: z
    .strictObject({
      maxPerHour: z.number().int().min(1).max(10_000).default(30),
      maxBytesPerHour: z
        .number()
        .int()
        .min(1024 * 1024)
        .max(64 * 1024 ** 3)
        .default(104857600),
    })
    .prefault({}),
});

const auditSchema = z.strictObject({
  enabled: z.boolean().default(true),
  level: z.enum(['all', 'changes']).default('all'),
  path: safeString('path', 4096).optional(),
  maxBytes: z
    .number()
    .int()
    .min(64 * 1024)
    .max(1024 ** 3)
    .default(10485760),
  keep: z.number().int().min(0).max(100).default(5),
});

const limitsSchema = z.strictObject({
  maxOutputChars: z.number().int().min(1000).max(10_000_000).default(60000),
  maxResponseBytes: z
    .number()
    .int()
    .min(64 * 1024)
    .max(1024 ** 3)
    .default(20971520),
  maxItems: z.number().int().min(1).max(10_000).default(500),
});

function isValidDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

const tokenSchema = z.strictObject({
  hash: z
    .string()
    .transform((v) => v.toLowerCase())
    .pipe(z.string().regex(TOKEN_HASH_PATTERN, 'hash must be sha256: followed by 64 hex digits')),
  profile: z.string().regex(NAME_PATTERN, 'profile must name a profile').optional(),
  expires: z.string().refine(isValidDate, 'expires must be a date like 2027-06-30').optional(),
});

const originSchema = z.string().superRefine((value, ctx) => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    ctx.addIssue({ code: 'custom', message: 'must be an origin like https://app.example.com' });
    return;
  }
  if (
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    url.origin !== value.toLowerCase().replace(/\/$/, '')
  ) {
    ctx.addIssue({ code: 'custom', message: 'must be an origin like https://app.example.com' });
  }
});

/** Origin of the server as clients see it, https (http only on loopback for local tests). */
const publicUrlSchema = z
  .string()
  .superRefine((value, ctx) => {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      ctx.addIssue({ code: 'custom', message: 'must be a URL like https://icloud.example.com' });
      return;
    }
    const loopbackHttp = url.protocol === 'http:' && isLoopback(url.hostname);
    if (
      (url.protocol !== 'https:' && !loopbackHttp) ||
      url.username !== '' ||
      url.password !== '' ||
      url.search !== '' ||
      url.hash !== '' ||
      url.pathname !== '/' ||
      /[?#]/.test(value)
    ) {
      ctx.addIssue({
        code: 'custom',
        message:
          'must be an https:// origin without path, query or credentials, like https://icloud.example.com',
      });
    }
  })
  .transform((value) => new URL(value).origin);

const redirectPatternSchema = z.string().superRefine((value, ctx) => {
  const pattern = parseRedirectPattern(value);
  if (typeof pattern === 'string') ctx.addIssue({ code: 'custom', message: pattern });
});

const oauthSchema = z.strictObject({
  enabled: z.boolean().default(false),
  publicUrl: publicUrlSchema.optional(),
  profile: z.string().regex(NAME_PATTERN, 'profile must name a profile').default(DEFAULT_PROFILE),
  accessTokenMinutes: z
    .number()
    .int()
    .min(5)
    .max(24 * 60)
    .default(60),
  refreshIdleDays: z.number().int().min(1).max(3650).default(90),
  refreshMaxDays: z.number().int().min(1).max(3650).default(365),
  redirectUris: z
    .array(redirectPatternSchema)
    .min(1)
    .max(20)
    .default([...DEFAULT_REDIRECT_URIS]),
  registration: z.enum(['closed', 'open']).default('closed'),
  // Older settings files have it. Any value is accepted and ignored, loadSettings warns about it.
  approvals: z
    .unknown()
    .optional()
    .meta({ deprecated: true, description: 'Without effect, can be removed.' }),
  apiNetworks: z
    .array(
      z
        .string()
        .refine(
          (v) => parseCidr(v) !== undefined,
          'must be an IPv4 or IPv6 network like 160.79.104.0/21 or 2001:db8::/32',
        ),
    )
    .max(50)
    .default([]),
});

const ipAddress = z
  .string()
  .refine((v) => isIP(v) !== 0, 'must be an IPv4 or IPv6 address')
  .transform((v) => v.toLowerCase());

/** Upload links for draft attachments, src/server/uploads/. */
const uploadsSchema = z.strictObject({
  publicUrl: publicUrlSchema.optional(),
  linkMinutes: z.number().int().min(1).max(60).default(15),
  keepHours: z
    .number()
    .int()
    .min(1)
    .max(7 * 24)
    .default(24),
  maxFileBytes: z
    .number()
    .int()
    .min(1024)
    .max(1024 ** 3)
    .default(10485760),
  maxFiles: z.number().int().min(1).max(1000).default(50),
  maxTotalBytes: z
    .number()
    .int()
    .min(1024 * 1024)
    .max(16 * 1024 ** 3)
    .default(209715200),
});

const httpSchema = z.strictObject({
  host: hostName(false).default('127.0.0.1'),
  port: port.default(7337),
  path: z
    .string()
    .regex(/^\/[A-Za-z0-9._~/-]{0,127}$/, 'path must start with / and use URL safe characters')
    .default('/mcp'),
  tls: z
    .strictObject({
      certFile: safeString('certFile', 4096),
      keyFile: safeString('keyFile', 4096),
    })
    .optional(),
  allowedHosts: z.array(hostName(true)).max(50).default([]),
  allowedOrigins: z.array(originSchema).max(50).default([]),
  trustedProxies: z.array(ipAddress).max(50).default([]),
  maxSessions: z.number().int().min(1).max(1000).default(16),
  sessionIdleMinutes: z
    .number()
    .int()
    .min(1)
    .max(24 * 60)
    .default(30),
  tokens: z
    .record(
      z.string().regex(NAME_PATTERN, 'token names use lower case letters, digits, "_" and "-"'),
      tokenSchema,
    )
    .default({}),
  oauth: oauthSchema.optional(),
  uploads: uploadsSchema.prefault({}),
});

const disableEntry = z
  .string()
  .refine(
    (v) => CATEGORY_ID_SET.has(v) || TOOL_NAME_PATTERN.test(v),
    'entries are category ids or tool names',
  );

const profileSchema = z.strictObject({
  readOnly: z.boolean().optional(),
  accounts: z.array(z.string().regex(ACCOUNT_ALIAS_PATTERN)).max(100).optional(),
  disable: z.array(disableEntry).max(200).optional(),
  ask: z.array(disableEntry).max(200).optional(),
  confirmChanges: confirmMode.optional(),
  confirmDestructive: confirmMode.optional(),
  outboundConfirm: confirmMode.optional(),
});

const categoryKey = z.string().refine((key) => CATEGORY_ID_SET.has(key), {
  message: `unknown category, known categories: ${CATEGORY_IDS.join(', ')}`,
});

const toolSwitchSchema = z.union([z.boolean(), z.enum(TOOL_LEVELS)], {
  error: 'must be off, ask or allow (true: on with the preset of the tool, false: off)',
});

export const categorySchema = z.strictObject({
  enabled: z.boolean().default(true),
  tools: z
    .record(
      z.string().regex(TOOL_NAME_PATTERN, 'tool names look like icloud_something'),
      toolSwitchSchema,
    )
    .default({}),
});

function known(names: string[]): string {
  return names.join(', ') || 'none';
}

export const settingsSchema = z
  .strictObject({
    version: z.literal(1),
    readOnly: z.boolean().default(true),
    toolPreset: z.enum(TOOL_PRESETS).optional(),
    confirmChanges: confirmMode.default('always'),
    confirmDestructive: confirmMode.default('always'),
    defaultAccount: z.string().regex(ACCOUNT_ALIAS_PATTERN).optional(),
    accounts: z
      .record(
        z
          .string()
          .regex(
            ACCOUNT_ALIAS_PATTERN,
            'account aliases use lower case letters, digits, "_" and "-" (max 32, first a letter or digit)',
          ),
        accountSchema,
      )
      .default({}),
    attachments: attachmentsSchema.prefault({}),
    safety: safetySchema.prefault({}),
    audit: auditSchema.prefault({}),
    limits: limitsSchema.prefault({}),
    http: httpSchema.prefault({}),
    profiles: z
      .record(
        z.string().regex(NAME_PATTERN, 'profile names use lower case letters, digits, "_" and "-"'),
        profileSchema,
      )
      .default({}),
    categories: z.record(categoryKey, categorySchema).default({}),
  })
  .superRefine((settings, ctx) => {
    const aliases = Object.keys(settings.accounts);
    if (settings.defaultAccount !== undefined && !aliases.includes(settings.defaultAccount)) {
      ctx.addIssue({
        code: 'custom',
        path: ['defaultAccount'],
        message: `defaultAccount "${settings.defaultAccount}" is not defined under accounts (known: ${known(aliases)})`,
      });
    }
    const profiles = Object.keys(settings.profiles);
    if (profiles.includes(DEFAULT_PROFILE)) {
      ctx.addIssue({
        code: 'custom',
        path: ['profiles', DEFAULT_PROFILE],
        message: `the profile name "${DEFAULT_PROFILE}" is reserved for the base settings`,
      });
    }
    for (const [name, profile] of Object.entries(settings.profiles)) {
      for (const alias of profile.accounts ?? []) {
        if (!aliases.includes(alias)) {
          ctx.addIssue({
            code: 'custom',
            path: ['profiles', name, 'accounts'],
            message: `account "${alias}" is not defined under accounts (known: ${known(aliases)})`,
          });
        }
      }
    }
    for (const [name, token] of Object.entries(settings.http.tokens)) {
      if (
        token.profile !== undefined &&
        token.profile !== DEFAULT_PROFILE &&
        !profiles.includes(token.profile)
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['http', 'tokens', name, 'profile'],
          message: `profile "${token.profile}" is not defined under profiles (known: ${known([DEFAULT_PROFILE, ...profiles])})`,
        });
      }
    }
    if (/^\/upload(\/|$)/.test(settings.http.path)) {
      ctx.addIssue({
        code: 'custom',
        path: ['http', 'path'],
        message: 'path must not lie under /upload, the upload links use it',
      });
    }
    if (/^\/download(\/|$)/.test(settings.http.path)) {
      ctx.addIssue({
        code: 'custom',
        path: ['http', 'path'],
        message: 'path must not lie under /download, the download links use it',
      });
    }
    const uploads = settings.http.uploads;
    if (uploads.maxFileBytes > uploads.maxTotalBytes) {
      ctx.addIssue({
        code: 'custom',
        path: ['http', 'uploads', 'maxFileBytes'],
        message: 'maxFileBytes must not be larger than maxTotalBytes',
      });
    }
    const oauth = settings.http.oauth;
    if (oauth !== undefined) {
      if (oauth.enabled && oauth.publicUrl === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['http', 'oauth', 'publicUrl'],
          message: 'publicUrl is required when OAuth is enabled',
        });
      }
      if (oauth.profile !== DEFAULT_PROFILE && !profiles.includes(oauth.profile)) {
        ctx.addIssue({
          code: 'custom',
          path: ['http', 'oauth', 'profile'],
          message: `profile "${oauth.profile}" is not defined under profiles (known: ${known([DEFAULT_PROFILE, ...profiles])})`,
        });
      }
      if (oauth.refreshIdleDays > oauth.refreshMaxDays) {
        ctx.addIssue({
          code: 'custom',
          path: ['http', 'oauth', 'refreshIdleDays'],
          message: 'refreshIdleDays must not be larger than refreshMaxDays',
        });
      }
      if (/^\/(oauth|\.well-known)(\/|$)/.test(settings.http.path)) {
        ctx.addIssue({
          code: 'custom',
          path: ['http', 'path'],
          message: 'path must not lie under /oauth or /.well-known when OAuth is configured',
        });
      }
    }
  });

export type SettingsInput = z.input<typeof settingsSchema>;
export type AccountSettingsInput = z.input<typeof accountSchema>;

/*
 * Compile time check that the schema output fits the hand written contract
 * types. If one of these lines fails, schema and src/config/types.ts drifted.
 */
type Extends<A, B> = [A] extends [B] ? true : false;
type Assert<T extends true> = T;
export type SchemaMatchesSettings = Assert<Extends<z.output<typeof settingsSchema>, Settings>>;
export type SchemaMatchesAccount = Assert<Extends<z.output<typeof accountSchema>, AccountSettings>>;
export type SchemaMatchesSecretRef = Assert<Extends<z.output<typeof secretRefSchema>, SecretRef>>;
export type SettingsMatchSchemaKeys = Assert<
  Extends<keyof Settings, keyof z.output<typeof settingsSchema>>
>;

/** Formats zod issues as `path: message` lines without echoing input values. */
export function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.map(String).join('.');
      return path ? `${path}: ${issue.message}` : issue.message;
    })
    .join('\n');
}

/**
 * JSON Schema of the settings file (input side, so defaults are optional).
 * With a catalog, every category lists its tools so editors can complete
 * and validate tool names.
 */
export function settingsJsonSchema(catalog?: readonly CatalogEntry[]): Record<string, unknown> {
  const schema = z.toJSONSchema(settingsSchema, {
    io: 'input',
    target: 'draft-2020-12',
    unrepresentable: 'any',
  }) as Record<string, unknown>;
  schema.title = 'icloud-mcp settings';
  const properties = schema.properties as Record<string, Record<string, unknown>> | undefined;
  const categories = properties?.categories;
  if (categories) {
    const categoryValue = categories.additionalProperties as Record<string, unknown> | undefined;
    const categoryProps: Record<string, unknown> = {};
    for (const category of CATEGORIES) {
      const value = structuredClone(categoryValue ?? {}) as Record<string, unknown>;
      value.description = `${category.title}: ${category.description}`;
      const tools = catalog?.filter((t) => t.category === category.id) ?? [];
      if (tools.length > 0) {
        const valueProps = value.properties as Record<string, Record<string, unknown>> | undefined;
        if (valueProps?.tools) {
          valueProps.tools = {
            type: 'object',
            properties: Object.fromEntries(
              tools.map((t) => [
                t.name,
                {
                  enum: [...TOOL_LEVELS, true, false],
                  description: `[${accessLetter(t.access)}] ${t.title}`,
                },
              ]),
            ),
            additionalProperties: false,
          };
        }
      }
      categoryProps[category.id] = value;
    }
    categories.properties = categoryProps;
    categories.additionalProperties = false;
    delete categories.propertyNames;
  }
  return schema;
}

export function accessLetter(access: Access): 'R' | 'W' | 'D' {
  return access === 'read' ? 'R' : access === 'write' ? 'W' : 'D';
}

/** Domains for which the iCloud Mail address defaults to the Apple ID. */
export const ICLOUD_MAIL_DOMAINS = ['icloud.com', 'me.com', 'mac.com'];

/**
 * The iCloud Mail address of an account: mail.address, or the Apple ID when
 * its domain is icloud.com, me.com or mac.com. Undefined otherwise, then
 * the mail category cannot be used for the account.
 */
export function mailAddressOf(
  account: Pick<AccountSettings, 'appleId' | 'mail'>,
): string | undefined {
  if (account.mail.address !== undefined) return account.mail.address;
  const domain = account.appleId.slice(account.appleId.lastIndexOf('@') + 1).toLowerCase();
  return ICLOUD_MAIL_DOMAINS.includes(domain) ? account.appleId : undefined;
}

/** Allowed From addresses: mail.senders, or the mail address alone. */
export function sendersOf(account: Pick<AccountSettings, 'appleId' | 'mail'>): string[] {
  if (account.mail.senders !== undefined) return [...account.mail.senders];
  const own = mailAddressOf(account);
  return own === undefined ? [] : [own];
}
