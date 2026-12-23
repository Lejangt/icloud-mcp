import { mailAddressOf } from '../config/schema.js';
import type { AccountSettings, Settings } from '../config/types.js';
import type { CalendarInfo } from '../icloud/caldav.js';
import { registerSecret, scrubErrorMessage } from '../icloud/errors.js';
import type { MailboxInfo, MailStore } from '../icloud/types.js';
import { matchesAny } from '../policy/glob.js';
import { resolveSecret } from '../secrets/resolve.js';
import type { SecretRef } from '../secrets/types.js';
import type { CliContext } from './context.js';
import { describeSecretRef, printable } from './describe.js';
import { messageOf } from './errors.js';
import type { CheckLine } from './report.js';
import { looksLikeAppPassword } from './secret.js';

/*
 * Login checks of one account for setup, account test and doctor. The
 * password is resolved once and handed to the account registry through a
 * private environment variable, so the same value is used for every service
 * and a secret command or vault lookup runs only once. Nothing in the
 * result holds the password: lines carry counts, names of the user's own
 * calendars and mailboxes (made printable) and scrubbed error texts.
 */

/** Name of the variable that carries the resolved password into the probe registry. */
const PROBE_ENV = 'ICLOUD_MCP_PROBE_PASSWORD';

/** Messages of Sent that the duplicate check reads (newest first). */
export const SENT_SCAN_LIMIT = 50;
/** Bytes of each message the duplicate check fetches, enough for the header. */
const SENT_HEADER_BYTES = 16 * 1024;

export const APPLE_ID_PASSWORD_WARNING =
  'This does not look like an app-specific password (xxxx-xxxx-xxxx-xxxx, 16 lower case ' +
  'letters). The Apple ID password does not work for CalDAV, CardDAV, IMAP and SMTP and must ' +
  'not be stored. Create an app-specific password at appleid.apple.com > Sign-In and Security > ' +
  'App-Specific Passwords.';

export interface ProbeSecret {
  /** Reference that is resolved for the test. */
  ref: SecretRef;
  /** Environment for the resolution, for example with the value typed into setup. */
  env: NodeJS.ProcessEnv;
}

export interface ProbeOptions {
  /** Settings the account belongs to (categories, limits). Defaults apply in setup. */
  settings: Settings;
  /** Where the password comes from for this test. Default: the account's own reference. */
  secret?: ProbeSecret;
  /** Policy, reminder lists and duplicates in Sent, for doctor. */
  deep?: boolean;
  /** Directory of the settings file, for the attachment store of the registry. */
  settingsDir?: string;
}

export interface AccountProbe {
  alias: string;
  appleId: string;
  lines: CheckLine[];
  failed: boolean;
  calendars?: CalendarInfo[];
  mailboxes?: MailboxInfo[];
}

type Outcome<T> = { ok: true; value: T } | { ok: false; error: string } | { skipped: string };

async function attempt<T>(run: () => Promise<T>): Promise<Outcome<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (err) {
    return { ok: false, error: printable(scrubErrorMessage(err), 300) };
  }
}

function lineOf<T>(label: string, outcome: Outcome<T>, detail: (value: T) => string): CheckLine {
  if ('skipped' in outcome) return { status: 'skip', label, detail: outcome.skipped };
  if (!outcome.ok) return { status: 'fail', label, detail: outcome.error };
  return { status: 'ok', label, detail: detail(outcome.value) };
}

function categoryOff(settings: Settings, ...ids: string[]): boolean {
  return ids.every((id) => settings.categories[id]?.enabled === false);
}

const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

/** The Message-ID header of a message source, undefined when there is none. */
export function messageIdOf(source: Buffer): string | undefined {
  const text = source.toString('latin1');
  const end = text.search(/\r?\n\r?\n/);
  const header = (end === -1 ? text : text.slice(0, end)).replace(/\r?\n[ \t]+/g, ' ');
  const match = /^message-id:[ \t]*(.+)$/im.exec(header);
  const value = match?.[1]?.trim();
  return value ? value : undefined;
}

/** How many message ids appear more than once among the newest messages of Sent. */
async function sentDuplicates(
  store: MailStore,
  sent: string,
): Promise<{ scanned: number; duplicated: number }> {
  const page = await store.listMessages(sent, { offset: 0, limit: SENT_SCAN_LIMIT });
  const seen = new Map<string, number>();
  for (const summary of page.messages) {
    const fetched = await store.fetchMessage(summary.ref, {
      maxBytes: SENT_HEADER_BYTES,
      allowPartial: true,
    });
    const id = messageIdOf(fetched.source);
    if (id !== undefined) seen.set(id, (seen.get(id) ?? 0) + 1);
  }
  const duplicated = [...seen.values()].filter((n) => n > 1).length;
  return { scanned: page.messages.length, duplicated };
}

function unmatchedPatterns(patterns: readonly string[], names: (string | undefined)[][]): string[] {
  return patterns.filter(
    (p) =>
      !names.some((candidates) => candidates.some((n) => n !== undefined && matchesAny([p], n))),
  );
}

function policyLines(
  account: AccountSettings,
  calendars: CalendarInfo[] | undefined,
  mailboxes: MailboxInfo[] | undefined,
): CheckLine[] {
  const lines: CheckLine[] = [];
  const show = (p: string) => JSON.stringify(printable(p, 80));
  if (calendars && calendars.length > 0) {
    const names = calendars.map((c) => [c.name, c.id]);
    for (const key of ['read', 'write'] as const) {
      for (const p of unmatchedPatterns(account.calendars[key], names)) {
        lines.push({
          status: 'warn',
          label: 'Policy',
          detail: `calendars.${key} pattern ${show(p)} matches no calendar`,
        });
      }
    }
  }
  if (mailboxes && mailboxes.length > 0) {
    const names = mailboxes.map((m) => [m.path]);
    for (const key of ['read', 'write'] as const) {
      for (const p of unmatchedPatterns(account.mailboxes[key], names)) {
        lines.push({
          status: 'warn',
          label: 'Policy',
          detail: `mailboxes.${key} pattern ${show(p)} matches no mailbox`,
        });
      }
    }
  }
  if (lines.length === 0 && (calendars !== undefined || mailboxes !== undefined)) {
    lines.push({
      status: 'ok',
      label: 'Policy',
      detail: 'every allowlist pattern matches something',
    });
  }
  return lines;
}

/**
 * Resolves the password and tests CalDAV, CardDAV, IMAP and SMTP login (SMTP
 * without sending). With `deep` also the allowlists, the reminder lists and
 * duplicates in Sent. Never throws for a failing service, the result says it.
 */
export async function probeAccount(
  ctx: Pick<CliContext, 'env' | 'createAccounts'>,
  alias: string,
  account: AccountSettings,
  options: ProbeOptions,
): Promise<AccountProbe> {
  const lines: CheckLine[] = [];
  const done = (extra: Partial<AccountProbe> = {}): AccountProbe => ({
    alias,
    appleId: account.appleId,
    lines,
    failed: lines.some((l) => l.status === 'fail'),
    ...extra,
  });

  const secret = options.secret ?? { ref: account.password, env: ctx.env };
  let password: string;
  try {
    password = await resolveSecret(secret.ref, { account: alias, env: secret.env });
    registerSecret(password);
  } catch (err) {
    lines.push({ status: 'fail', label: 'Password', detail: printable(messageOf(err)) });
    for (const label of ['CalDAV', 'CardDAV', 'IMAP', 'SMTP']) {
      lines.push({ status: 'skip', label, detail: 'the password could not be read' });
    }
    return done();
  }
  lines.push({
    status: 'ok',
    label: 'Password',
    detail: `read from ${describeSecretRef(account.password, alias)} (value not shown)`,
  });
  if (!looksLikeAppPassword(password)) {
    lines.push({ status: 'warn', label: 'Password', detail: APPLE_ID_PASSWORD_WARNING });
  }

  const settings = options.settings;
  const probeSettings: Settings = {
    ...settings,
    defaultAccount: alias,
    accounts: { [alias]: { ...account, password: { source: 'env', name: PROBE_ENV } } },
  };
  const registry = await ctx.createAccounts(probeSettings, {
    env: { [PROBE_ENV]: password },
    // Warnings of the registry are about the settings, which doctor reports on its own.
    log: () => undefined,
    ...(options.settingsDir !== undefined ? { settingsDir: options.settingsDir } : {}),
  });
  try {
    const clients = await registry.get(alias);
    const mailAddress = account.mail.imapUser ?? mailAddressOf(account);
    const mailSkip = categoryOff(settings, 'mail')
      ? 'the mail category is disabled'
      : mailAddress === undefined
        ? 'no mail address configured (mail.address)'
        : undefined;
    const calendarsOff = categoryOff(settings, 'calendar', 'reminders');
    const contactsOff = categoryOff(settings, 'contacts');

    let store: MailStore | undefined;
    const [caldav, carddav, imap, smtp] = await Promise.all([
      calendarsOff
        ? Promise.resolve<Outcome<CalendarInfo[]>>({
            skipped: 'the calendar and reminders categories are disabled',
          })
        : attempt(async () => (await clients.caldav()).listCalendars()),
      contactsOff
        ? Promise.resolve<Outcome<URL>>({ skipped: 'the contacts category is disabled' })
        : attempt(async () => (await clients.carddav()).addressBook()),
      mailSkip
        ? Promise.resolve<Outcome<MailboxInfo[]>>({ skipped: mailSkip })
        : attempt(async () => {
            store = await clients.imap();
            return store.listMailboxes();
          }),
      mailSkip
        ? Promise.resolve<Outcome<void>>({ skipped: mailSkip })
        : attempt(async () => (await clients.smtp()).verify()),
    ]);

    lines.push(
      lineOf('CalDAV', caldav, (cals) => {
        const events = cals.filter((c) => c.components.includes('VEVENT')).length;
        const todos = cals.filter((c) => c.components.includes('VTODO')).length;
        return `login works, ${plural(events, 'calendar')}, ${plural(todos, 'reminder list')}`;
      }),
      lineOf('CardDAV', carddav, () => 'login works, address book found'),
      lineOf(
        'IMAP',
        imap,
        (boxes) => `login works as ${mailAddress}, ${plural(boxes.length, 'mailbox', 'mailboxes')}`,
      ),
      lineOf('SMTP', smtp, () => 'login works, nothing was sent'),
    );

    const calendars = 'ok' in caldav && caldav.ok ? caldav.value : undefined;
    const mailboxes = 'ok' in imap && imap.ok ? imap.value : undefined;

    if (options.deep) {
      lines.push(...policyLines(account, calendars, mailboxes));

      if (calendars !== undefined && !categoryOff(settings, 'reminders')) {
        const lists = calendars.filter((c) => c.components.includes('VTODO')).length;
        lines.push(
          lists > 0
            ? {
                status: 'ok',
                label: 'Reminders',
                detail: `${plural(lists, 'reminder list')} over CalDAV`,
              }
            : {
                status: 'warn',
                label: 'Reminders',
                detail:
                  'no reminder lists (VTODO) found. The account most likely uses the new Reminders ' +
                  'app (upgraded in iOS 13 or later), whose lists CalDAV does not expose. The ' +
                  'reminder tools cannot reach them.',
              },
        );
      }

      if (store !== undefined && mailboxes !== undefined) {
        const mailStore = store;
        const sent = await attempt(() => mailStore.resolveMailbox('sent'));
        if ('ok' in sent && sent.ok) {
          const sentPath = sent.value;
          if (!matchesAny(account.mailboxes.read, sentPath.replace(/\/+$/, ''))) {
            lines.push({
              status: 'skip',
              label: 'Sent',
              detail: 'not checked for duplicates, Sent is not in mailboxes.read',
            });
          } else {
            const dup = await attempt(() => sentDuplicates(mailStore, sentPath));
            if ('ok' in dup && dup.ok) {
              const { scanned, duplicated } = dup.value;
              lines.push(
                duplicated === 0
                  ? {
                      status: 'ok',
                      label: 'Sent',
                      detail: `no duplicates among the newest ${plural(scanned, 'message')}`,
                    }
                  : {
                      status: 'warn',
                      label: 'Sent',
                      detail:
                        `${plural(duplicated, 'message id')} appear more than once among the newest ` +
                        `${plural(scanned, 'message')}. ` +
                        (account.mail.saveToSent
                          ? 'iCloud probably stores sent mail on its own, set mail.saveToSent: false for this account.'
                          : 'mail.saveToSent is already false, the copies come from elsewhere.'),
                    },
              );
            } else {
              lines.push(lineOf('Sent', dup, () => ''));
            }
          }
        } else {
          lines.push({
            status: 'warn',
            label: 'Sent',
            detail: `no Sent mailbox found (${'ok' in sent ? sent.error : 'skipped'})`,
          });
        }
      }
    }
    return done({
      ...(calendars !== undefined ? { calendars } : {}),
      ...(mailboxes !== undefined ? { mailboxes } : {}),
    });
  } finally {
    await registry.close().catch(() => undefined);
  }
}
