import { dirname } from 'node:path';
import { DEFAULT_PROFILE, NAME_PATTERN } from '../config/schema.js';
import { addHttpTokenToDocument, removeHttpTokenFromDocument } from '../config/write.js';
import { generateToken, hashToken, normalizeBindHost, tokenExpired } from '../server/http.js';
import { createOAuthService } from '../server/oauth/service.js';
import { createOAuthStore, oauthStatePath } from '../server/oauth/store.js';
import { maxPositionals, renderTable, runCommand, type ContextInput } from './common.js';
import type { CliContext } from './context.js';
import { CliError, UsageError } from './errors.js';
import {
  configLocation,
  loadForCli,
  requireConfigText,
  validateText,
  writeValidated,
} from './settings-file.js';

const HELP = `Usage: icloud-mcp http <command>

Commands:
  serve [--host <h>] [--port <p>]                   start the Streamable HTTP server
  token add <name> [--profile <p>] [--expires <d>]  create a client token, shown once
  token list [--json]                               tokens with profile and expiry, never the hash
  token remove <name>                               delete a token, its client is locked out
  oauth setup-code                                  one time code to set up OAuth sign-in (15 minutes)
  oauth client-code                                 one time code for one more OAuth client (15 minutes)
  oauth list [--json]                               OAuth clients and grants with creation and expiry
  oauth revoke <id> | --all                         end one grant, remove one client, or end every grant

Each client gets its own token, and each token a profile from the settings
file (profiles:), "default" means the base settings. Clients send the token
as "Authorization: Bearer <token>". The settings file stores only the
SHA-256 hash, so a lost token cannot be shown again, create a new one.

serve listens on http.host and http.port (default 127.0.0.1:7337) at
http.path (default /mcp). Without http.tls on an address other than
loopback the server starts with a warning, because tokens and data then
cross the network unencrypted.

With http.oauth.enabled the server is also an OAuth 2.1 authorization
server for one owner, for remote connectors such as claude.ai. Run
"oauth setup-code" on the server, open <publicUrl>/oauth/setup, enter the
code, choose a password and add the authenticator app. With
http.oauth.registration "closed" (the default) the page then shows the
client ID and secret to enter in claude.ai under "Use your own OAuth
client", once. "oauth client-code" creates a code for one more client on
<publicUrl>/oauth/client, which asks for the code, the password and the
authenticator app. No secret is ever printed here. A new setup code
replaces password and app once its setup is finished and revokes every
grant. The state lies in oauth-state.json next to the settings file.

Options:
  --host <h>        bind address, overrides http.host
  --port <p>        port, overrides http.port
  --profile <p>     profile of a new token (default: default)
  --expires <d>     last valid day of a new token, YYYY-MM-DD (UTC)
  --json            machine readable list
  --all             with oauth revoke: every grant and device cookie (clients stay)
  --config <path>   settings file
  -h, --help        show this help
`;

function log(ctx: CliContext, message: string): void {
  ctx.stderr(`[icloud-mcp] ${message}\n`);
}

function parsePort(value: string): number {
  if (!/^[0-9]{1,5}$/.test(value) || Number(value) < 1 || Number(value) > 65535) {
    throw new UsageError('--port must be a number from 1 to 65535');
  }
  return Number(value);
}

function parseHost(value: string): string {
  const host = normalizeBindHost(value);
  if (host === undefined) throw new UsageError('--host must be a host name or IP address');
  return host;
}

function checkName(name: string | undefined, usage: string): string {
  if (name === undefined) throw new UsageError(`name the token: ${usage}`);
  if (!NAME_PATTERN.test(name)) {
    throw new UsageError(
      `token names use lower case letters, digits, "_" and "-", start with a letter or digit and have at most 32 characters`,
    );
  }
  return name;
}

function checkExpires(value: string, now: number): string {
  const valid =
    /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value) &&
    !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) &&
    new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);
  if (!valid) throw new UsageError('--expires must be a date like 2027-06-30');
  if (tokenExpired(value, now)) throw new UsageError('--expires lies in the past');
  return value;
}

/** OAuth service over the state next to the settings file, for the oauth commands. */
async function oauthOf(ctx: CliContext) {
  const location = configLocation(ctx);
  const text = await requireConfigText(location.path);
  const settings = validateText(text, await ctx.catalog(), `Settings file ${location.path}`);
  const oauth = settings.http.oauth;
  if (!oauth?.enabled || oauth.publicUrl === undefined) {
    throw new CliError(
      'OAuth is not enabled. Set http.oauth.enabled: true and http.oauth.publicUrl in the settings file first.',
    );
  }
  const store = createOAuthStore(oauthStatePath(dirname(location.path)));
  return createOAuthService({
    settings: { ...oauth, publicUrl: oauth.publicUrl },
    httpPath: settings.http.path,
    store,
  });
}

function day(ms: number): string {
  return new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
}

async function cmdOAuthSetupCode(ctx: CliContext): Promise<number> {
  const service = await oauthOf(ctx);
  const { code, expiresAt } = service.createSetupCode();
  ctx.stderr(
    `Open ${service.issuer}/oauth/setup and enter the code below, valid until ${day(expiresAt)} UTC.\n` +
      'Once that setup is finished it replaces the password and the authenticator app, every grant ends\n' +
      'and earlier clients with a secret are removed.\n' +
      (service.registrationOpen
        ? ''
        : 'The last page shows the client ID and secret for claude.ai once.\n') +
      'The code is shown only now, the state file keeps only its SHA-256 hash.\n\n',
  );
  ctx.stdout(`${code}\n`);
  return 0;
}

async function cmdOAuthClientCode(ctx: CliContext): Promise<number> {
  const service = await oauthOf(ctx);
  if (service.registrationOpen) {
    throw new CliError(
      'Clients with a secret are created only with http.oauth.registration: closed. ' +
        'With "open" clients register themselves.',
    );
  }
  if (!service.ownerReady()) {
    throw new CliError(
      'OAuth sign-in is not set up yet. Run `icloud-mcp http oauth setup-code` first, ' +
        'its page creates the first client.',
    );
  }
  const { code, expiresAt } = service.createClientCode();
  ctx.stderr(
    `Open ${service.issuer}/oauth/client and enter the code below, valid until ${day(expiresAt)} UTC.\n` +
      'The page asks for the password and the authenticator app and shows the new client ID and secret once.\n' +
      'The code is shown only now, the state file keeps only its SHA-256 hash.\n\n',
  );
  ctx.stdout(`${code}\n`);
  return 0;
}

async function cmdOAuthList(ctx: CliContext, json: boolean): Promise<number> {
  const service = await oauthOf(ctx);
  const clients = service.listClients();
  const grants = service.listGrants();
  if (json) {
    const out = {
      clients: clients.map((c) => ({
        id: c.id,
        name: c.name,
        type: c.confidential ? 'confidential' : 'public',
        created: new Date(c.createdAt).toISOString(),
        grants: c.grants,
      })),
      grants: grants.map((g) => ({
        id: g.id,
        clientId: g.clientId,
        client: g.clientName,
        redirectHosts: g.redirectHosts,
        created: new Date(g.createdAt).toISOString(),
        lastUsed: new Date(g.lastUsedAt).toISOString(),
        expires: new Date(g.expiresAt).toISOString(),
      })),
    };
    ctx.stdout(`${JSON.stringify(out, null, 2)}\n`);
    return 0;
  }
  if (clients.length === 0) {
    ctx.stdout(
      service.registrationOpen
        ? 'No OAuth clients. Add the connector in Claude, it registers itself.\n'
        : 'No OAuth clients. The setup page and `icloud-mcp http oauth client-code` create one.\n',
    );
  } else {
    ctx.stdout('Clients:\n');
    ctx.stdout(
      renderTable(
        ['ID', 'NAME', 'TYPE', 'CREATED (UTC)', 'GRANTS'],
        clients.map((c) => [
          c.id,
          c.name,
          c.confidential ? 'confidential' : 'public',
          day(c.createdAt),
          String(c.grants),
        ]),
      ),
    );
  }
  if (grants.length === 0) {
    ctx.stdout('No OAuth grants. Add the connector in Claude to create one.\n');
    return 0;
  }
  ctx.stdout('\nGrants:\n');
  ctx.stdout(
    renderTable(
      ['ID', 'CLIENT', 'REDIRECT', 'CREATED (UTC)', 'LAST USED', 'EXPIRES'],
      grants.map((g) => [
        g.id,
        g.clientName,
        g.redirectHosts.join(', '),
        day(g.createdAt),
        day(g.lastUsedAt),
        day(g.expiresAt),
      ]),
    ),
  );
  return 0;
}

async function cmdOAuthRevoke(
  ctx: CliContext,
  id: string | undefined,
  all: boolean,
): Promise<number> {
  const service = await oauthOf(ctx);
  if (all) {
    const count = service.revokeAll();
    ctx.stdout(
      `Revoked ${count} grant${count === 1 ? '' : 's'}. A running server refuses their tokens at once.\n` +
        'Browsers that signed in before lost their device cookie and wait out a global sign-in block.\n',
    );
    return 0;
  }
  if (id === undefined) {
    throw new UsageError('name the grant or client: http oauth revoke <id>, or --all');
  }
  if (/^[A-Za-z0-9_-]{22}$/.test(id)) {
    if (service.revokeGrant(id)) {
      ctx.stdout(`Revoked grant ${id}. A running server refuses its tokens at once.\n`);
      return 0;
    }
    if (service.removeClient(id)) {
      ctx.stdout(
        `Removed client ${id} with its grants. A running server refuses its secret and tokens at once.\n`,
      );
      return 0;
    }
  }
  throw new CliError(
    `Unknown grant or client "${id.slice(0, 40)}". List them with \`icloud-mcp http oauth list\`.`,
  );
}

export interface ServeOverrides {
  host?: string;
  port?: number;
}

/**
 * Runs the HTTP server until SIGINT or SIGTERM (or `stop` in tests), then
 * closes every session, the account connections and the audit log.
 */
export async function cmdServe(
  ctx: CliContext,
  overrides: ServeOverrides,
  stop?: AbortSignal,
): Promise<number> {
  const [
    { createAccountRegistry },
    { openAuditLog },
    { startHttpServer },
    { ALL_TOOLS },
    { openUntrustedStore, untrustedStatePath },
  ] = await Promise.all([
    import('../icloud/accounts.js'),
    import('../audit/open.js'),
    import('../server/http.js'),
    import('../tools/catalog.js'),
    import('../safety/untrusted-state.js'),
  ]);
  const loaded = await loadForCli(ctx);
  const write = (message: string): void => log(ctx, message);
  for (const warning of loaded.warnings) write(`warning: ${warning}`);
  write(`settings: ${loaded.path ?? loaded.source}`);

  const accounts = createAccountRegistry(loaded.settings, {
    log: write,
    ...(loaded.path !== undefined ? { settingsDir: dirname(loaded.path) } : {}),
  });
  const audit = openAuditLog(loaded, { log: write, env: ctx.env });
  let server;
  try {
    server = await startHttpServer({
      settings: loaded.settings,
      accounts,
      tools: ALL_TOOLS,
      log: write,
      audit,
      untrustedStore: openUntrustedStore(loaded, { log: write, env: ctx.env }),
      // Upload links keep their state next to own-drafts.json and untrusted-state.json.
      uploadStateDir: dirname(untrustedStatePath(loaded, ctx.env)),
      ...(loaded.path !== undefined
        ? { oauthStateFile: oauthStatePath(dirname(loaded.path)) }
        : {}),
      ...(overrides.host !== undefined ? { host: overrides.host } : {}),
      ...(overrides.port !== undefined ? { port: overrides.port } : {}),
    });
  } catch (err) {
    await accounts.close();
    await audit.flush();
    throw err;
  }
  write(`ready on ${server.url} (Ctrl+C stops it)`);

  await new Promise<void>((resolve) => {
    const done = (): void => {
      process.off('SIGINT', done);
      process.off('SIGTERM', done);
      stop?.removeEventListener('abort', done);
      resolve();
    };
    process.once('SIGINT', done);
    process.once('SIGTERM', done);
    if (stop?.aborted) done();
    else stop?.addEventListener('abort', done, { once: true });
  });
  write('stopping, closing sessions');
  await server.close();
  await accounts.close();
  await audit.flush();
  return 0;
}

async function cmdTokenAdd(
  ctx: CliContext,
  name: string,
  options: { profile?: string; expires?: string },
): Promise<number> {
  const location = configLocation(ctx);
  const text = await requireConfigText(location.path);
  const catalog = await ctx.catalog();
  const settings = validateText(text, catalog, `Settings file ${location.path}`);
  if (name in settings.http.tokens) {
    throw new CliError(
      `Token "${name}" already exists. Remove it first with \`icloud-mcp http token remove ${name}\`, ` +
        'or choose another name.',
    );
  }
  const profile = options.profile ?? DEFAULT_PROFILE;
  if (profile !== DEFAULT_PROFILE && !(profile in settings.profiles)) {
    const known = [DEFAULT_PROFILE, ...Object.keys(settings.profiles)].join(', ');
    throw new CliError(
      `Unknown profile "${profile.slice(0, 40)}". Known profiles: ${known}. Define it under profiles: first.`,
    );
  }
  const expires =
    options.expires !== undefined ? checkExpires(options.expires, Date.now()) : undefined;

  const token = generateToken();
  const next = addHttpTokenToDocument(text, name, {
    hash: hashToken(token),
    profile,
    ...(expires !== undefined ? { expires } : {}),
  });
  await writeValidated(location.path, next, catalog);

  // Only the token goes to stdout, so `TOKEN=$(icloud-mcp http token add ci)` captures exactly it.
  ctx.stderr(
    `Created token "${name}" (profile ${profile}, ${expires !== undefined ? `valid through ${expires} UTC` : 'no expiry'}).\n` +
      'Store it in the client now. It cannot be shown again, the settings file keeps only its SHA-256 hash.\n' +
      'Clients send it as: Authorization: Bearer <token>\n\n',
  );
  ctx.stdout(`${token}\n`);
  return 0;
}

async function cmdTokenList(ctx: CliContext, json: boolean): Promise<number> {
  const location = configLocation(ctx);
  const text = await requireConfigText(location.path);
  const settings = validateText(text, await ctx.catalog(), `Settings file ${location.path}`);
  const now = Date.now();
  const rows = Object.entries(settings.http.tokens).map(([name, token]) => ({
    name,
    profile: token.profile ?? DEFAULT_PROFILE,
    expires: token.expires ?? null,
    expired: tokenExpired(token.expires, now),
  }));
  if (json) {
    ctx.stdout(`${JSON.stringify(rows, null, 2)}\n`);
    return 0;
  }
  if (rows.length === 0) {
    ctx.stdout('No HTTP tokens. Create one with `icloud-mcp http token add <name>`.\n');
    return 0;
  }
  ctx.stdout(
    renderTable(
      ['NAME', 'PROFILE', 'EXPIRES', 'EXPIRED'],
      rows.map((r) => [r.name, r.profile, r.expires ?? 'never', r.expired ? 'yes' : 'no']),
    ),
  );
  return 0;
}

async function cmdTokenRemove(ctx: CliContext, name: string): Promise<number> {
  const location = configLocation(ctx);
  const text = await requireConfigText(location.path);
  const catalog = await ctx.catalog();
  const settings = validateText(text, catalog, `Settings file ${location.path}`);
  if (!(name in settings.http.tokens)) {
    const known = Object.keys(settings.http.tokens).join(', ') || 'none';
    throw new CliError(`Unknown token "${name}". Known tokens: ${known}.`);
  }
  await writeValidated(location.path, removeHttpTokenFromDocument(text, name), catalog);
  ctx.stdout(
    `Removed token "${name}". A running server keeps accepting it until it is restarted.\n`,
  );
  return 0;
}

export function run(args: string[], ctx?: ContextInput): Promise<number> {
  return runCommand(
    {
      help: HELP,
      options: {
        host: { type: 'string' },
        port: { type: 'string' },
        profile: { type: 'string' },
        expires: { type: 'string' },
        json: { type: 'boolean' },
        all: { type: 'boolean' },
      },
      async run(parsed, ctx) {
        const [sub, action, name] = parsed.positionals;
        const v = parsed.values;
        const only = (allowed: string[], where: string): void => {
          for (const key of ['host', 'port', 'profile', 'expires', 'json', 'all']) {
            if (v[key] !== undefined && !allowed.includes(key)) {
              throw new UsageError(`--${key} does not apply to ${where}`);
            }
          }
        };
        if (sub === 'serve') {
          maxPositionals(parsed, 1);
          only(['host', 'port'], 'http serve');
          return cmdServe(ctx, {
            ...(typeof v.host === 'string' ? { host: parseHost(v.host) } : {}),
            ...(typeof v.port === 'string' ? { port: parsePort(v.port) } : {}),
          });
        }
        if (sub === 'oauth') {
          if (action === 'setup-code') {
            maxPositionals(parsed, 2);
            only([], 'http oauth setup-code');
            return cmdOAuthSetupCode(ctx);
          }
          if (action === 'client-code') {
            maxPositionals(parsed, 2);
            only([], 'http oauth client-code');
            return cmdOAuthClientCode(ctx);
          }
          if (action === 'list') {
            maxPositionals(parsed, 2);
            only(['json'], 'http oauth list');
            return cmdOAuthList(ctx, v.json === true);
          }
          if (action === 'revoke') {
            maxPositionals(parsed, 3);
            only(['all'], 'http oauth revoke');
            if (v.all === true && name !== undefined) {
              throw new UsageError('give a grant id or --all, not both');
            }
            return cmdOAuthRevoke(ctx, name, v.all === true);
          }
          throw new UsageError(
            action === undefined
              ? 'name an oauth command: setup-code, client-code, list, revoke'
              : `unknown oauth command "${action.slice(0, 40)}"`,
          );
        }
        if (sub !== 'token') {
          throw new UsageError(
            sub === undefined
              ? 'name a subcommand: serve, token, oauth'
              : `unknown subcommand "${sub.slice(0, 40)}"`,
          );
        }
        if (action === 'add') {
          maxPositionals(parsed, 3);
          only(['profile', 'expires'], 'http token add');
          return cmdTokenAdd(ctx, checkName(name, 'http token add <name>'), {
            ...(typeof v.profile === 'string' ? { profile: v.profile } : {}),
            ...(typeof v.expires === 'string' ? { expires: v.expires } : {}),
          });
        }
        if (action === 'list') {
          maxPositionals(parsed, 2);
          only(['json'], 'http token list');
          return cmdTokenList(ctx, v.json === true);
        }
        if (action === 'remove') {
          maxPositionals(parsed, 3);
          only([], 'http token remove');
          return cmdTokenRemove(ctx, checkName(name, 'http token remove <name>'));
        }
        throw new UsageError(
          action === undefined
            ? 'name a token command: add, list, remove'
            : `unknown token command "${action.slice(0, 40)}"`,
        );
      },
    },
    args,
    ctx,
  );
}
