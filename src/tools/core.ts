import { mailAddressOf } from '../config/schema.js';
import { dav } from '../icloud/dav.js';
import { scrubErrorMessage } from '../icloud/errors.js';
import type { QuotaInfo } from '../icloud/types.js';
import { defineTool, type AnyToolDef, type ToolContext } from '../server/registry.js';

/** Result of one service check. Errors are scrubbed and never contain secrets. */
export type CheckResult =
  { ok: true; detail?: string } | { ok: false; error: string } | { skipped: string };

async function check(run: () => Promise<string | undefined>): Promise<CheckResult> {
  try {
    const detail = await run();
    return detail === undefined ? { ok: true } : { ok: true, detail };
  } catch (err) {
    return { ok: false, error: scrubErrorMessage(err) };
  }
}

function categoryOff(ctx: ToolContext, ...categories: string[]): boolean {
  return categories.every(
    (c) => ctx.settings.categories[c]?.enabled === false || ctx.policy.disabled.has(c),
  );
}

async function davCheck(ctx: ToolContext, which: 'caldav' | 'carddav'): Promise<CheckResult> {
  return check(async () => {
    const client = which === 'caldav' ? await ctx.account.caldav() : await ctx.account.carddav();
    const ms = await client.dav.propfind(client.serverUrl, [dav('current-user-principal')], '0', {
      signal: ctx.signal,
    });
    const found = ms.resources.some((r) => r.props.has(dav('current-user-principal')));
    if (!found) throw new Error('the server did not report a current-user-principal');
    return undefined;
  });
}

async function imapCheck(ctx: ToolContext): Promise<CheckResult & { quota?: QuotaInfo }> {
  let quota: QuotaInfo | undefined;
  const result = await check(async () => {
    const conn = await ctx.account.imapConnection();
    return conn.withClient('login check', async (client) => {
      if (!client.capabilities.has('QUOTA')) return 'no QUOTA support';
      const q = await client.getQuota();
      if (q === false) return 'no quota reported';
      quota = {};
      if (q.storage?.usage !== undefined && q.storage.limit !== undefined) {
        quota.storage = { usage: q.storage.usage, limit: q.storage.limit };
      }
      if (q.message?.usage !== undefined && q.message.limit !== undefined) {
        quota.messages = { usage: q.message.usage, limit: q.message.limit };
      }
      return undefined;
    });
  });
  return quota !== undefined && 'ok' in result && result.ok ? { ...result, quota } : result;
}

export const coreTools: AnyToolDef[] = [
  defineTool({
    name: 'icloud_accounts_list',
    category: 'core',
    title: 'List iCloud accounts',
    description:
      'List the configured iCloud accounts this session may use, with alias, Apple ID, mail address, description, ' +
      'read-only state and which one is the default. Call this first when several accounts exist. Every other ' +
      'tool takes an optional "account" alias from this list. No network access.',
    access: 'read',
    local: true,
    input: {},
    handler: async (_args, ctx) => ({
      defaultAccount: ctx.policy.defaultAccount() ?? null,
      globalReadOnly: ctx.policy.readOnly,
      accounts: ctx.accounts
        .list()
        .filter((a) => ctx.policy.allowsAccount(a.alias))
        .map((a) => ({
          ...a,
          readOnly: ctx.policy.accountReadOnly(a.alias),
          isDefault: a.alias === ctx.policy.defaultAccount(),
        })),
    }),
  }),

  defineTool({
    name: 'icloud_policy',
    category: 'core',
    title: 'Effective policy',
    description:
      'Show the effective policy of this session: global and per account read-only state, the calendar and ' +
      'mailbox allowlists for reading and writing, allowed senders and recipients, confirmation and outbound ' +
      'rules, attachment directories and limits. tools gives the level of every tool that changes something: off, ' +
      'ask (the user confirms every call), auto (asks when the client can) or allow. Use it to find out why a call was refused before retrying. ' +
      'No network access, no secrets.',
    access: 'read',
    local: true,
    input: {},
    handler: async (_args, ctx) => ({
      ...ctx.policy.summary(),
      ...(ctx.toolLevels ? { tools: ctx.toolLevels() } : {}),
    }),
  }),

  defineTool({
    name: 'icloud_account_check',
    category: 'core',
    title: 'Check account connectivity',
    description:
      'Check that an account works: CalDAV and CardDAV login (PROPFIND of the current user principal), IMAP ' +
      'login with the mail quota when the server supports it, and SMTP login without sending anything. Each ' +
      'service reports ok, an error or why it was skipped. Use it when other tools fail with connection or ' +
      'login errors.',
    access: 'read',
    input: {},
    handler: async (_args, ctx) => {
      const alias = ctx.account.alias;
      const account = ctx.settings.accounts[alias];
      const hasMail = account !== undefined && mailAddressOf(account) !== undefined;
      const mailSkip = categoryOff(ctx, 'mail')
        ? 'the mail category is disabled'
        : !hasMail
          ? 'no mail address configured (mail.address)'
          : undefined;
      const [caldav, carddav, imap, smtp] = await Promise.all([
        categoryOff(ctx, 'calendar', 'reminders')
          ? Promise.resolve<CheckResult>({
              skipped: 'the calendar and reminders categories are disabled',
            })
          : davCheck(ctx, 'caldav'),
        categoryOff(ctx, 'contacts')
          ? Promise.resolve<CheckResult>({ skipped: 'the contacts category is disabled' })
          : davCheck(ctx, 'carddav'),
        mailSkip ? Promise.resolve<CheckResult>({ skipped: mailSkip }) : imapCheck(ctx),
        mailSkip
          ? Promise.resolve<CheckResult>({ skipped: mailSkip })
          : check(async () => {
              await (await ctx.account.smtpConnection()).verify();
              return undefined;
            }),
      ]);
      return { account: alias, caldav, carddav, imap, smtp };
    },
  }),
];
