import { DEFAULT_PROFILE, mailAddressOf, sendersOf } from '../config/schema.js';
import { type Follower, followersOfAsk, followersOff, followersOfList } from '../config/follows.js';
import { presetLevel, toolSwitch } from '../config/levels.js';
import type { CatalogEntry } from '../config/schema.js';
import type { AccountSettings, ConfirmMode, Profile, Settings } from '../config/types.js';
import { PolicyError } from '../icloud/errors.js';
import { addressMatches, matchesAny, normalizeAddress } from './glob.js';

/*
 * The effective policy of a session: the settings, restricted by the HTTP
 * profile of the client (stdio uses the base settings, profile `default`).
 * A profile can only tighten: readOnly true wins, accounts are a subset,
 * disable adds to the disabled categories and tools, ask raises tools to a
 * question, confirmation modes take the stricter of both values. See docs/architecture.md, sections
 * "Access control" and "HTTP transport".
 *
 * Every check answers for one account. Unknown accounts and accounts
 * outside the profile are refused by every check.
 */

const CONFIRM_STRICTNESS: Record<ConfirmMode, number> = { never: 0, auto: 1, always: 2 };

/** The stricter of two confirmation modes: always over auto over never. */
export function stricterConfirm(a: ConfirmMode, b: ConfirmMode | undefined): ConfirmMode {
  if (b === undefined) return a;
  return CONFIRM_STRICTNESS[b] > CONFIRM_STRICTNESS[a] ? b : a;
}

/**
 * A calendar as the policy sees it: its id (href), its display name and
 * whose it is. Patterns match the name only when `owner` is `self`: the
 * name of a shared calendar of someone else is written by its owner, who
 * could call it "Family" and so walk into calendars.read or
 * calendars.write. Such a calendar, and one whose owner is not known,
 * matches by id only.
 */
export interface CalendarRef {
  id?: string;
  name?: string;
  /** `self` when the account owns the calendar (CalendarInfo.owner). Anything else matches by id only. */
  owner?: 'self' | 'other';
}

export type SenderCheck = { ok: true; address: string } | { ok: false; reason: string };

/** Value free summary of the policy, what icloud_policy returns. */
/** A catalog entry with the hooks of the tool definition (src/server/registry.ts) that decide its level. */
export interface PolicyTool extends CatalogEntry {
  outbound?: unknown;
  needsConfirmation?: unknown;
  alwaysConfirm?: unknown;
}

/** What a call does, as far as it decides whether the user is asked. */
export interface CallNature {
  /** The call reaches other people. */
  outbound: boolean;
  /** ToolDef.needsConfirmation answered true for the arguments. */
  needsConfirmation: boolean;
}

/** Whether a call asks the user, and what in the settings file says so. */
export interface Confirmation {
  mode: ConfirmMode;
  /** The entry that decided, for example `confirmChanges: always`. */
  setting: string;
  /** True when the profile of the client decided, an entry of the tool then changes nothing. */
  byProfile: boolean;
}

type ConfirmSwitch = 'confirmChanges' | 'confirmDestructive' | 'outboundConfirm';

/** The global switches that apply to a call of a tool without a level of its own. */
function switchesFor(tool: CatalogEntry, call: CallNature): ConfirmSwitch[] {
  if (call.outbound) return ['outboundConfirm'];
  const out: ConfirmSwitch[] = [];
  if (tool.access === 'destructive' || call.needsConfirmation) out.push('confirmDestructive');
  if (tool.access === 'write' && presetLevel(tool) === 'ask') out.push('confirmChanges');
  return out;
}

export interface PolicySummary {
  profile: string;
  readOnly: boolean;
  /** The tool preset of the settings file, null without one. */
  toolPreset: string | null;
  confirmChanges: ConfirmMode;
  confirmDestructive: ConfirmMode;
  /** Categories and tools the profile lets run only after a question, followers included. */
  ask: string[];
  outbound: Settings['safety']['outbound'] & { confirm: ConfirmMode };
  drafts: Settings['safety']['drafts'];
  disabled: string[];
  /**
   * Tools without an entry of their own that are off because the older tool
   * they follow is (src/config/follows.ts), by where that one is off.
   */
  disabledByOlderTool: Array<Follower & { in: 'categories' | 'profile' }>;
  defaultAccount: string | null;
  accounts: Array<{
    alias: string;
    readOnly: boolean;
    calendars: { read: string[]; write: string[] };
    mailboxes: { read: string[]; write: string[] };
    mail: {
      address: string | null;
      senders: string[];
      recipients: string[];
      saveToSent: boolean;
    };
  }>;
  attachments: {
    downloadDir: string;
    uploadDirs: string[];
    maxDownloadBytes: number;
    maxUploadBytes: number;
    keepDangerousExtensions: boolean;
  };
  limits: Settings['limits'];
}

export interface EffectivePolicy {
  /** Name of the profile, `default` for the base settings. */
  readonly profile: string;
  /** Global read-only: settings or profile. */
  readonly readOnly: boolean;
  readonly confirmChanges: ConfirmMode;
  readonly confirmDestructive: ConfirmMode;
  /** safety.outbound.confirm, tightened by the profile's outboundConfirm. */
  readonly outboundConfirm: ConfirmMode;
  /** Categories and tool names the profile disables (on top of the settings), followers included. */
  readonly disabled: ReadonlySet<string>;
  /** Aliases this session may use, in settings order. */
  accountAliases(): string[];
  /** The default account of this session, if any. */
  defaultAccount(): string | undefined;
  allowsAccount(alias: string): boolean;
  /** True when the account refuses write and destructive calls. */
  accountReadOnly(alias: string): boolean;
  /** Throws PolicyError when the account may not be used by this session. */
  assertAccount(alias: string): void;
  /**
   * Whether a call of `tool` asks the user, before the lower bounds of the
   * framework (alwaysConfirm, confirmAfterUntrustedContent). The level of
   * the tool goes before the global switches, the profile can only tighten
   * the result.
   */
  confirmationFor(tool: CatalogEntry, call: CallNature): Confirmation;
  /**
   * The level of an active tool in words, for icloud_policy and the command
   * line: `ask`, `allow` or `auto` (asks when the client can, else runs),
   * with what differs for some of its calls.
   */
  levelText(tool: PolicyTool): string;
  /** Category or tool switched off by the profile. */
  isDisabled(category: string, tool: string): boolean;
  /** Patterns match the name only for a calendar of the account, see CalendarRef. */
  canReadCalendar(alias: string, calendar: CalendarRef): boolean;
  /** Needs read as well, a calendar outside `read` is invisible. Names as in canReadCalendar. */
  canWriteCalendar(alias: string, calendar: CalendarRef): boolean;
  canReadMailbox(alias: string, path: string): boolean;
  /** Needs read as well, a mailbox outside `read` is invisible. */
  canWriteMailbox(alias: string, path: string): boolean;
  /** The normalized From address when it is one of the account's senders. */
  checkSender(alias: string, address: string): SenderCheck;
  /**
   * The addresses (as given) that are not valid plain addresses or that no
   * `mail.recipients` pattern allows. An empty array means all are allowed.
   */
  checkRecipients(alias: string, addresses: readonly string[]): string[];
  summary(): PolicySummary;
}

/** `*`, `**` and longer runs of stars: patterns that select every calendar, not some names. */
function selectsAll(pattern: string): boolean {
  return /^\*+$/.test(pattern);
}

/**
 * A calendar of the account matches by name or id. Any other calendar
 * matches by id, or by a pattern of stars only (the default `*`), which
 * selects every calendar and so no name chosen by an owner can be steered
 * into it.
 */
function calendarMatches(patterns: readonly string[], calendar: CalendarRef): boolean {
  if (calendar.id !== undefined && matchesAny(patterns, calendar.id)) return true;
  if (calendar.name === undefined) return false;
  if (calendar.owner === 'self') return matchesAny(patterns, calendar.name);
  return patterns.some(selectsAll);
}

/** Mailbox paths are compared with `/` as delimiter and without a trailing one. */
function mailboxPath(path: string): string {
  return path.replace(/\/+$/, '');
}

/**
 * Builds the effective policy from the settings and an optional profile
 * name. An unknown profile is an error, `default` or undefined means the
 * base settings.
 */
export function createPolicy(settings: Settings, profileName?: string): EffectivePolicy {
  const name = profileName ?? DEFAULT_PROFILE;
  let profile: Profile = {};
  if (name !== DEFAULT_PROFILE) {
    const found = settings.profiles[name];
    if (!found) throw new PolicyError(`Unknown profile "${name.slice(0, 64)}".`, 'invalid');
    profile = found;
  }

  const allAliases = Object.keys(settings.accounts);
  const allowedSet = new Set(
    profile.accounts === undefined
      ? allAliases
      : allAliases.filter((a) => profile.accounts!.includes(a)),
  );
  const allowed = allAliases.filter((a) => allowedSet.has(a));
  const readOnly = settings.readOnly || profile.readOnly === true;
  const followers = followersOfList(profile.disable ?? [], settings.categories);
  const disabled = new Set([...(profile.disable ?? []), ...followers.map((f) => f.tool)]);
  const ask = new Set([...(profile.ask ?? []), ...followersOfAsk(profile.ask ?? [])]);
  const base: Record<ConfirmSwitch, ConfirmMode> = {
    confirmChanges: settings.confirmChanges,
    confirmDestructive: settings.confirmDestructive,
    outboundConfirm: settings.safety.outbound.confirm,
  };
  const confirmChanges = stricterConfirm(base.confirmChanges, profile.confirmChanges);
  const confirmDestructive = stricterConfirm(base.confirmDestructive, profile.confirmDestructive);
  const outboundConfirm = stricterConfirm(base.outboundConfirm, profile.outboundConfirm);

  const confirmationFor = (tool: CatalogEntry, call: CallNature): Confirmation => {
    const relevant = switchesFor(tool, call);
    const own = toolSwitch(settings.categories[tool.category]?.tools, tool.name);
    let out: Confirmation = { mode: 'never', setting: 'preset of the tool', byProfile: false };
    if (own.level !== undefined) {
      out = {
        mode: own.level === 'ask' ? 'always' : 'never',
        setting: `categories.${tool.category}.tools.${own.follows ?? tool.name}: ${own.level}`,
        byProfile: false,
      };
    } else {
      for (const key of relevant) {
        if (CONFIRM_STRICTNESS[base[key]] <= CONFIRM_STRICTNESS[out.mode]) continue;
        const shown = key === 'outboundConfirm' ? 'safety.outbound.confirm' : key;
        out = { mode: base[key], setting: `${shown}: ${base[key]}`, byProfile: false };
      }
    }
    if (ask.has(tool.name) || ask.has(tool.category)) {
      return { mode: 'always', setting: `profiles.${name}.ask`, byProfile: true };
    }
    for (const key of relevant) {
      const mode = profile[key];
      if (mode === undefined || CONFIRM_STRICTNESS[mode] <= CONFIRM_STRICTNESS[out.mode]) continue;
      out = { mode, setting: `profiles.${name}.${key}: ${mode}`, byProfile: true };
    }
    return out;
  };

  const levelText = (tool: PolicyTool): string => {
    const shown = { always: 'ask', auto: 'auto', never: 'allow' } as const;
    const levelOf = (call: Partial<CallNature>) =>
      shown[confirmationFor(tool, { outbound: false, needsConfirmation: false, ...call }).mode];
    if (tool.alwaysConfirm === true) return 'ask';
    const level = levelOf({ outbound: tool.outbound === true });
    const notes: string[] = [];
    if (typeof tool.outbound === 'function') {
      const outbound = levelOf({ outbound: true });
      if (outbound !== level) notes.push(`calls that reach other people: ${outbound}`);
    }
    if (tool.needsConfirmation !== undefined && tool.outbound === undefined) {
      const needed = levelOf({ needsConfirmation: true });
      if (needed !== level) notes.push(`files from attachments.uploadDirs: ${needed}`);
    }
    if (tool.alwaysConfirm !== undefined && level !== 'ask') notes.push('some calls always ask');
    return notes.length > 0 ? `${level} (${notes.join(', ')})` : level;
  };

  const account = (alias: string): AccountSettings | undefined =>
    allowedSet.has(alias) ? settings.accounts[alias] : undefined;

  const defaultAccount = (): string | undefined => {
    if (settings.defaultAccount !== undefined && allowedSet.has(settings.defaultAccount)) {
      return settings.defaultAccount;
    }
    return allowed.length === 1 ? allowed[0] : undefined;
  };

  const policy: EffectivePolicy = {
    profile: name,
    readOnly,
    confirmChanges,
    confirmDestructive,
    outboundConfirm,
    disabled,
    confirmationFor,
    levelText,
    accountAliases: () => [...allowed],
    defaultAccount,
    allowsAccount: (alias) => allowedSet.has(alias),
    accountReadOnly(alias) {
      const acc = account(alias);
      return acc === undefined || readOnly || acc.readOnly;
    },
    assertAccount(alias) {
      if (allowedSet.has(alias)) return;
      if (alias in settings.accounts) {
        throw new PolicyError(
          `Account "${alias}" is not available to this client (profile "${name}"). Allowed: ${allowed.join(', ') || 'none'}.`,
        );
      }
      throw new PolicyError(
        `Unknown account ${JSON.stringify(alias.slice(0, 64))}. Known accounts: ${allowed.join(', ') || 'none'}.`,
        'invalid',
      );
    },
    isDisabled: (category, tool) => disabled.has(category) || disabled.has(tool),
    canReadCalendar(alias, calendar) {
      const acc = account(alias);
      return acc !== undefined && calendarMatches(acc.calendars.read, calendar);
    },
    canWriteCalendar(alias, calendar) {
      const acc = account(alias);
      return (
        acc !== undefined &&
        !policy.accountReadOnly(alias) &&
        calendarMatches(acc.calendars.read, calendar) &&
        calendarMatches(acc.calendars.write, calendar)
      );
    },
    canReadMailbox(alias, path) {
      const acc = account(alias);
      return acc !== undefined && matchesAny(acc.mailboxes.read, mailboxPath(path));
    },
    canWriteMailbox(alias, path) {
      const acc = account(alias);
      const p = mailboxPath(path);
      return (
        acc !== undefined &&
        !policy.accountReadOnly(alias) &&
        matchesAny(acc.mailboxes.read, p) &&
        matchesAny(acc.mailboxes.write, p)
      );
    },
    checkSender(alias, from) {
      const acc = account(alias);
      if (!acc) return { ok: false, reason: `account "${alias}" is not available` };
      const normalized = normalizeAddress(from);
      if (!normalized) return { ok: false, reason: 'the From address is not a plain mail address' };
      const senders = sendersOf(acc)
        .map((s) => normalizeAddress(s))
        .filter((s): s is string => s !== undefined);
      if (senders.length === 0) {
        return {
          ok: false,
          reason: `account "${alias}" has no mail address, set mail.address in the settings file`,
        };
      }
      if (!senders.includes(normalized)) {
        return {
          ok: false,
          reason: `the From address is not in mail.senders of account "${alias}" (allowed: ${senders.join(', ')})`,
        };
      }
      return { ok: true, address: normalized };
    },
    checkRecipients(alias, addresses) {
      const acc = account(alias);
      if (!acc) return [...addresses];
      return addresses.filter((a) => !addressMatches(acc.mail.recipients, a));
    },
    summary() {
      return {
        profile: name,
        readOnly,
        toolPreset: settings.toolPreset ?? null,
        confirmChanges,
        confirmDestructive,
        ask: [...ask].sort(),
        outbound: { ...settings.safety.outbound, confirm: outboundConfirm },
        drafts: { ...settings.safety.drafts },
        disabled: [...disabled].sort(),
        disabledByOlderTool: [
          ...followersOff(settings.categories).map((f) => ({ ...f, in: 'categories' as const })),
          ...followers.map((f) => ({ ...f, in: 'profile' as const })),
        ],
        defaultAccount: defaultAccount() ?? null,
        accounts: allowed.map((alias) => {
          const acc = settings.accounts[alias]!;
          return {
            alias,
            readOnly: policy.accountReadOnly(alias),
            calendars: { read: [...acc.calendars.read], write: [...acc.calendars.write] },
            mailboxes: { read: [...acc.mailboxes.read], write: [...acc.mailboxes.write] },
            mail: {
              address: mailAddressOf(acc) ?? null,
              senders: sendersOf(acc),
              recipients: [...acc.mail.recipients],
              saveToSent: acc.mail.saveToSent,
            },
          };
        }),
        attachments: { ...settings.attachments, uploadDirs: [...settings.attachments.uploadDirs] },
        limits: { ...settings.limits },
      };
    },
  };
  return policy;
}
