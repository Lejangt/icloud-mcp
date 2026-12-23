/*
 * Plays the MCP tools of the server through once against a REAL iCloud
 * account, on objects the run creates itself and deletes at the end. Run by
 * hand, never in CI and not part of the npm package:
 *
 *   npx tsx scripts/live-tools.ts [--config <path>] [--only core,calendar,contacts,mail] [alias]
 *   npm run live-tools -- [--config <path>] [--only <groups>] [--keep-temp] [alias]
 *
 * Settings, file trust and secrets come from src/config/load.ts and the
 * account registry of src/icloud/accounts.ts, like scripts/live-check.ts. For
 * the run the permissions of the file are replaced in memory: nothing is
 * read-only, every tool is on, no tool preset, every confirmation question is
 * asked and a client in this process accepts it and counts it. Only mail to
 * the account's own address is allowed. Audit log and state files live in a
 * temporary directory, never next to the settings file.
 *
 * Every object carries `icloud-mcp-test-<8 hex>` in its name. All calls go
 * through GuardedCaller, the single place that lets a changing call pass only
 * when it names objects this run created (or found by that name), and mail
 * only to the own address. Anything else throws before the call is made.
 * Cleanup runs in `finally`, also after Ctrl+C, and ends with a check that
 * nothing with the marker is left, leftovers are named with their id.
 *
 * The output holds one line per step with tool name, duration and numbers,
 * never the content of mails, events or contacts. test/live-tools.test.ts runs
 * the groups calendar, contacts and mail against the mock servers.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { createFileAuditLog } from '../src/audit/audit.js';
import { printable } from '../src/cli/describe.js';
import { loadSettings } from '../src/config/load.js';
import { mailAddressOf } from '../src/config/schema.js';
import type { Settings } from '../src/config/types.js';
import { createAccountRegistry, type AccountRegistryOptions } from '../src/icloud/accounts.js';
import { scrubErrorMessage } from '../src/icloud/errors.js';
import { createSafetySession } from '../src/safety/session.js';
import { createServer } from '../src/server/server.js';
import { ALL_TOOLS } from '../src/tools/catalog.js';

export const MARKER_PREFIX = 'icloud-mcp-test-';
export const GROUPS = ['core', 'calendar', 'contacts', 'mail'] as const;
export type Group = (typeof GROUPS)[number];

type Json = Record<string, unknown>;

const DAY = 86_400_000;
/** Longest confirmation text Claude shows as one paragraph. */
const MAX_QUESTION_CHARS = 4000;
/** Time a single tool call may take, mail operations on a real account can be slow. */
const CALL_TIMEOUT_MS = 180_000;
/** Mailboxes searched for leftovers and for the received test mail. */
const SWEEP_MAILBOXES = ['inbox', 'sent', 'drafts', 'trash', 'junk'] as const;
/** Most message ids per delete call, the tool's own limit is 50. */
const DELETE_CHUNK = 40;

/* ------------------------------------------------------------------ helpers */

const obj = (v: unknown): Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Json) : {};
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const ymd = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export function newMarker(): string {
  return `${MARKER_PREFIX}${randomBytes(4).toString('hex')}`;
}

function normalizeId(id: string): string {
  try {
    return new URL(id).href;
  } catch {
    return id.trim();
  }
}

/** Last path segment, enough to find an object again when a server re-encodes the href. */
function tailOf(id: string): string {
  const parts = id.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? id;
}

function walk(value: unknown, visit: (o: Json) => void, depth = 0): void {
  if (depth > 8) return;
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 5000)) walk(item, visit, depth + 1);
    return;
  }
  if (typeof value === 'object' && value !== null) {
    visit(value as Json);
    for (const item of Object.values(value)) walk(item, visit, depth + 1);
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

/* ----------------------------------------------------------------- the guard */

export class GuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GuardError';
  }
}

export type Kind = 'calendar' | 'event' | 'contact' | 'group' | 'message' | 'mailbox';

/** Tools that are never called, whatever the arguments: they would reach other people. */
const NEVER_CALLED = new Set(['icloud_calendar_share', 'icloud_calendar_unshare']);

const MESSAGE_ID = /^(.+)\/([0-9]{1,10}):([0-9]{1,10})$/;

/**
 * What this run may change. A changing call passes only when every object it
 * names was created by this run (its id came back from a tool) or carries the
 * marker in its name, and mail goes only to `own`. Reads always pass.
 */
export class LiveGuard {
  /** Ids that may be changed, kept after deletion. */
  private readonly known: Record<Kind, Set<string>> = {
    calendar: new Set(),
    event: new Set(),
    contact: new Set(),
    group: new Set(),
    message: new Set(),
    mailbox: new Set(),
  };
  /** Ids that still exist as far as this run knows, what cleanup deletes. */
  readonly alive: Record<Kind, Set<string>> = {
    calendar: new Set(),
    event: new Set(),
    contact: new Set(),
    group: new Set(),
    message: new Set(),
    mailbox: new Set(),
  };
  /** Calendars this run published. */
  readonly published = new Set<string>();

  constructor(
    readonly marker: string,
    readonly own: string | undefined,
  ) {}

  remember(kind: Kind, id: string): void {
    const key = kind === 'mailbox' || kind === 'message' ? id.trim() : normalizeId(id);
    if (key === '') return;
    this.known[kind].add(key);
    this.alive[kind].add(key);
  }

  forget(kind: Kind, id: string): void {
    const key = kind === 'mailbox' || kind === 'message' ? id.trim() : normalizeId(id);
    this.alive[kind].delete(key);
  }

  isKnown(kind: Kind, id: string): boolean {
    const key = kind === 'mailbox' || kind === 'message' ? id.trim() : normalizeId(id);
    return this.known[kind].has(key);
  }

  named(value: unknown): boolean {
    return typeof value === 'string' && value.toLowerCase().includes(this.marker.toLowerCase());
  }

  /** Throws a GuardError unless `tool` may be called with `args`. Reads always pass. */
  check(tool: string, args: Json, readOnly: boolean): void {
    if (NEVER_CALLED.has(tool)) {
      throw new GuardError(`${tool} is never called, it would reach other people`);
    }
    if (readOnly) return;
    const rule = RULES[tool];
    if (!rule) throw new GuardError(`${tool}: this changing tool is not allowed in this run`);
    rule(args, this);
  }

  requireKnown(kind: Kind, value: unknown, what: string): void {
    if (typeof value !== 'string' || value === '') {
      throw new GuardError(`${what} is missing`);
    }
    if (this.isKnown(kind, value)) return;
    if (kind === 'message') {
      // Ids name their mailbox, a mailbox of this run is enough.
      const m = MESSAGE_ID.exec(value.trim());
      if (m && this.named(m[1])) return;
    }
    throw new GuardError(`${what} does not come from this run`);
  }

  requireNamed(value: unknown, what: string): void {
    if (!this.named(value)) throw new GuardError(`${what} does not carry the marker`);
  }

  /** Every address must be the own address, plain, nothing else. */
  requireOwnOnly(value: unknown, what: string): void {
    if (value === undefined) return;
    if (!Array.isArray(value)) throw new GuardError(`${what} is not a list`);
    for (const entry of value) {
      const address = typeof entry === 'string' ? entry : str(obj(entry).email);
      if (this.own === undefined || address.trim().toLowerCase() !== this.own) {
        throw new GuardError(`${what} names a foreign address`);
      }
    }
  }
}

type Rule = (args: Json, g: LiveGuard) => void;

const ids = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

function requireMessages(g: LiveGuard, value: unknown, what: string): void {
  const all = ids(value);
  if (all.length === 0) throw new GuardError(`${what} is missing`);
  for (const id of all) g.requireKnown('message', id, what);
}

function requireEmpty(value: unknown, what: string): void {
  if (Array.isArray(value) && value.length > 0) {
    throw new GuardError(`${what} is not allowed in this run`);
  }
}

function requireSelfOnlyDraft(a: Json, g: LiveGuard): void {
  g.requireOwnOnly(a.to, 'Recipient');
  g.requireOwnOnly(a.cc, 'Cc');
  g.requireOwnOnly(a.bcc, 'Bcc');
  if (a.from !== undefined) g.requireOwnOnly([a.from], 'Sender');
  requireEmpty(a.attachments, 'File attachment from disk');
  requireEmpty(a.forwardAttachments, 'Forwarded attachment');
  requireEmpty(a.uploads, 'Upload');
}

function firstString(a: Json, keys: string[]): unknown {
  for (const key of keys) if (a[key] !== undefined) return a[key];
  return undefined;
}

/** Changing tools of this run. A tool that is not here is refused. */
const RULES: Record<string, Rule> = {
  icloud_calendar_create: (a, g) => g.requireNamed(a.name, 'Calendar name'),
  icloud_calendar_update: (a, g) => {
    g.requireKnown('calendar', a.id, 'Calendar id');
    if (a.name !== undefined) g.requireNamed(a.name, 'Calendar name');
  },
  icloud_calendar_delete: (a, g) => g.requireKnown('calendar', a.id, 'Calendar id'),
  icloud_calendar_publish: (a, g) =>
    g.requireKnown('calendar', firstString(a, ['id', 'calendarId']), 'Calendar id'),
  icloud_calendar_import: (a, g) => {
    g.requireKnown('calendar', firstString(a, ['calendarId', 'id']), 'Calendar id');
    const text = JSON.stringify(a);
    if (!g.named(text)) throw new GuardError('The import text does not carry the marker');
    if (/ATTENDEE|ORGANIZER/i.test(text)) {
      throw new GuardError('The import text names an organizer or attendee');
    }
    for (const key of ['messageId', 'messageIds', 'attachmentId', 'partId']) {
      if (a[key] !== undefined) throw new GuardError('Import from a mail is not allowed');
    }
  },
  icloud_event_create: (a, g) => {
    g.requireKnown('calendar', a.calendarId, 'Calendar id');
    g.requireNamed(a.summary, 'Title');
    g.requireOwnOnly(a.attendees, 'Attendees');
  },
  icloud_event_update: (a, g) => {
    g.requireKnown('event', a.id, 'Event id');
    if (a.summary !== undefined) g.requireNamed(a.summary, 'Title');
    g.requireOwnOnly(a.attendees, 'Attendees');
  },
  icloud_event_delete: (a, g) => g.requireKnown('event', a.id, 'Event id'),
  icloud_event_move: (a, g) => {
    g.requireKnown('event', a.id, 'Event id');
    g.requireKnown('calendar', a.targetCalendarId, 'Target calendar id');
  },
  icloud_event_attachment_add: (a, g) => {
    g.requireKnown('event', firstString(a, ['id', 'eventId']), 'Event id');
    // Only a file given in the call: no mail attachment and no upload.
    for (const key of ['fromMessage', 'upload', 'messageId', 'attachmentId', 'partId', 'uploads']) {
      if (a[key] !== undefined)
        throw new GuardError('An attachment from a foreign source is not allowed');
    }
  },
  icloud_event_attachment_remove: (a, g) =>
    g.requireKnown('event', firstString(a, ['id', 'eventId']), 'Event id'),
  icloud_contact_create: (a, g) => g.requireNamed(a.displayName, 'Contact name'),
  icloud_contact_update: (a, g) => {
    g.requireKnown('contact', a.id, 'Contact id');
    if (a.displayName !== undefined) g.requireNamed(a.displayName, 'Contact name');
  },
  icloud_contact_delete: (a, g) => g.requireKnown('contact', a.id, 'Contact id'),
  icloud_contact_photo_set: (a, g) => g.requireKnown('contact', a.id, 'Contact id'),
  icloud_contact_import: (a, g) => {
    const text = JSON.stringify(a);
    if (!g.named(text)) throw new GuardError('The import text does not carry the marker');
    // Every card needs a name with the marker.
    const cards = (text.match(/BEGIN:VCARD/gi) ?? []).length;
    const names = [...text.matchAll(/FN:([^\\]*)/gi)].filter((m) => g.named(m[1])).length;
    if (cards === 0 || names !== cards) throw new GuardError('A card does not carry the marker');
  },
  icloud_contact_group_create: (a, g) => {
    g.requireNamed(a.name, 'Group name');
    for (const id of ids(a.memberIds)) g.requireKnown('contact', id, 'Member id');
  },
  icloud_contact_group_update: (a, g) => {
    g.requireKnown('group', a.id, 'Group id');
    if (a.name !== undefined) g.requireNamed(a.name, 'Group name');
    for (const id of [...ids(a.addMemberIds), ...ids(a.removeMemberIds)]) {
      g.requireKnown('contact', id, 'Member id');
    }
  },
  icloud_contact_group_delete: (a, g) => g.requireKnown('group', a.id, 'Group id'),
  icloud_mailbox_create: (a, g) => g.requireNamed(a.path, 'Mailbox name'),
  icloud_mailbox_rename: (a, g) => {
    g.requireNamed(a.path, 'Mailbox name');
    g.requireNamed(a.newPath, 'New mailbox name');
  },
  icloud_mailbox_delete: (a, g) => g.requireNamed(a.path, 'Mailbox name'),
  icloud_mailbox_mark_read: (a, g) =>
    g.requireNamed(firstString(a, ['mailbox', 'path']), 'Mailbox name'),
  icloud_message_flag: (a, g) => requireMessages(g, a.ids, 'Message id'),
  icloud_message_copy: (a, g) => {
    requireMessages(g, a.ids, 'Message id');
    g.requireNamed(a.target, 'Target mailbox');
  },
  icloud_message_move: (a, g) => {
    requireMessages(g, a.ids, 'Message id');
    g.requireNamed(a.target, 'Target mailbox');
  },
  icloud_message_trash: (a, g) => requireMessages(g, a.ids, 'Message id'),
  icloud_message_delete: (a, g) => requireMessages(g, a.ids, 'Message id'),
  icloud_message_junk: (a, g) => requireMessages(g, a.ids, 'Message id'),
  icloud_draft_create: (a, g) => {
    requireSelfOnlyDraft(a, g);
    g.requireNamed(a.subject, 'Subject');
    if (a.inReplyTo !== undefined) g.requireKnown('message', a.inReplyTo, 'Reference id');
  },
  icloud_draft_update: (a, g) => {
    g.requireKnown('message', a.id, 'Draft id');
    requireSelfOnlyDraft(a, g);
    if (a.subject !== undefined) g.requireNamed(a.subject, 'Subject');
    if (a.inReplyTo !== undefined) g.requireKnown('message', a.inReplyTo, 'Reference id');
  },
  icloud_draft_delete: (a, g) => requireMessages(g, a.ids, 'Draft id'),
  icloud_draft_send: (a, g) =>
    g.requireKnown('message', firstString(a, ['id', 'draftId']), 'Draft id'),
  icloud_mail_send: (a, g) => {
    if (!Array.isArray(a.to) || a.to.length === 0) throw new GuardError('Recipient is missing');
    requireSelfOnlyDraft(a, g);
    g.requireNamed(a.subject, 'Subject');
  },
  icloud_mail_reply: (a, g) => {
    g.requireKnown('message', a.id, 'Message id');
    if (a.from !== undefined) g.requireOwnOnly([a.from], 'Sender');
    requireEmpty(a.attachments, 'File attachment from disk');
  },
  icloud_mail_forward: (a, g) => {
    g.requireKnown('message', a.id, 'Message id');
    if (!Array.isArray(a.to) || a.to.length === 0) throw new GuardError('Recipient is missing');
    requireSelfOnlyDraft(a, g);
  },
};

/** Registers the objects a result names: created ones by their id, found ones by their name. */
export function observe(g: LiveGuard, tool: string, args: Json, data: unknown): void {
  const result = obj(data);
  const named = (o: Json, key: string, kind: Kind, idKey = 'id'): void => {
    const id = o[idKey];
    if (typeof id === 'string' && g.named(o[key])) g.remember(kind, id);
  };
  switch (tool) {
    case 'icloud_calendar_create':
      if (typeof result.id === 'string') g.remember('calendar', result.id);
      break;
    case 'icloud_event_create':
      if (typeof result.id === 'string') g.remember('event', result.id);
      break;
    case 'icloud_event_move':
      if (typeof result.id === 'string') g.remember('event', result.id);
      if (typeof args.id === 'string') g.forget('event', args.id);
      break;
    case 'icloud_contact_create':
      if (typeof result.id === 'string') g.remember('contact', result.id);
      break;
    case 'icloud_contact_group_create':
      if (typeof result.id === 'string') g.remember('group', result.id);
      break;
    case 'icloud_mailbox_create':
      g.remember('mailbox', str(result.path) || str(args.path));
      break;
    case 'icloud_mailbox_rename':
      if (typeof args.path === 'string') g.forget('mailbox', args.path);
      g.remember('mailbox', str(result.path) || str(args.newPath));
      break;
    case 'icloud_draft_create':
    case 'icloud_draft_update':
      if (typeof result.id === 'string') g.remember('message', result.id);
      break;
    case 'icloud_message_copy':
    case 'icloud_message_move':
      walk(result.newIds, (o) => {
        if (typeof o.newId === 'string') g.remember('message', o.newId);
      });
      break;
    case 'icloud_calendar_delete':
      if (typeof args.id === 'string') g.forget('calendar', args.id);
      break;
    case 'icloud_event_delete':
      if (typeof args.id === 'string' && args.occurrence === undefined) g.forget('event', args.id);
      break;
    case 'icloud_contact_delete':
      if (typeof args.id === 'string') g.forget('contact', args.id);
      break;
    case 'icloud_contact_group_delete':
      if (typeof args.id === 'string') g.forget('group', args.id);
      break;
    case 'icloud_mailbox_delete':
      if (typeof args.path === 'string') g.forget('mailbox', args.path);
      break;
    case 'icloud_calendar_list':
      walk(result.calendars, (o) => named(o, 'name', 'calendar'));
      break;
    case 'icloud_event_list':
    case 'icloud_event_search':
    case 'icloud_event_get':
    case 'icloud_invitation_list':
    case 'icloud_calendar_changes':
      walk(result, (o) => named(o, 'summary', 'event'));
      break;
    case 'icloud_contact_list':
    case 'icloud_contact_search':
    case 'icloud_contact_get':
      walk(result, (o) => named(o, 'displayName', 'contact'));
      break;
    case 'icloud_contact_group_list':
      walk(result.groups, (o) => named(o, 'name', 'group'));
      break;
    case 'icloud_mailbox_list':
      walk(result.mailboxes, (o) => {
        if (typeof o.path === 'string' && g.named(o.path)) g.remember('mailbox', o.path);
      });
      break;
    case 'icloud_message_list':
    case 'icloud_message_search':
    case 'icloud_thread_get':
      walk(result, (o) => named(o, 'subject', 'message'));
      break;
    default:
      break;
  }
}

/* ----------------------------------------------------------- the guarded call */

export interface ToolOutput {
  isError: boolean;
  text: string;
}

export type RawCall = (name: string, args: Json, signal?: AbortSignal) => Promise<ToolOutput>;

/** The text of a result, the JSON inside the untrusted envelope when there is one. */
export function parseOutput(text: string): unknown {
  const envelope =
    /<untrusted-data boundary="([0-9a-f]{16})">\n([\s\S]*?)\n<\/untrusted-data boundary="\1">/.exec(
      text,
    );
  const body = envelope ? envelope[2]! : text;
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

/**
 * The single place every call of the run goes through. A changing call that
 * the guard refuses never reaches `raw`.
 */
export class GuardedCaller {
  constructor(
    readonly guard: LiveGuard,
    private readonly raw: RawCall,
    /** True for a tool that only reads, undefined for a tool that is not registered. */
    private readonly readOnly: (tool: string) => boolean | undefined,
  ) {}

  async call(
    tool: string,
    args: Json,
    signal?: AbortSignal,
  ): Promise<ToolOutput & { data: unknown }> {
    const readOnly = this.readOnly(tool);
    if (readOnly === undefined) throw new GuardError(`${tool} is not registered`);
    this.guard.check(tool, args, readOnly);
    const out = await this.raw(tool, args, signal);
    if (out.isError) return { ...out, data: undefined };
    const data = parseOutput(out.text);
    observe(this.guard, tool, args, data);
    return { ...out, data };
  }
}

/* ------------------------------------------------------------------ settings */

/**
 * The settings of the run: nothing read-only, every tool on, no preset, every
 * question asked, mail only to the own address, audit log and state files in
 * `tempDir`. Changes only the copy in memory.
 */
export function overrideSettings(
  settings: Settings,
  alias: string,
  tempDir: string,
  own: string | undefined,
): Settings {
  const account = settings.accounts[alias]!;
  const categories: Settings['categories'] = {};
  for (const tool of ALL_TOOLS) {
    const entry = (categories[tool.category] ??= { enabled: true, tools: {} });
    entry.tools[tool.name] = true;
  }
  const next: Settings = {
    ...structuredClone(settings),
    readOnly: false,
    confirmChanges: 'always',
    confirmDestructive: 'always',
    defaultAccount: alias,
    accounts: {
      [alias]: {
        ...structuredClone(account),
        readOnly: false,
        calendars: { read: ['*'], write: ['*'] },
        mailboxes: { read: ['**'], write: ['**'] },
        mail: { ...structuredClone(account.mail), recipients: own === undefined ? [] : [own] },
      },
    },
    safety: {
      ...structuredClone(settings.safety),
      outbound: {
        ...structuredClone(settings.safety.outbound),
        confirm: 'always',
        maxPerHour: Math.max(settings.safety.outbound.maxPerHour, 50),
      },
    },
    audit: {
      ...structuredClone(settings.audit),
      enabled: true,
      level: 'all',
      path: path.join(tempDir, 'audit.jsonl'),
    },
    categories,
    profiles: {},
  };
  delete next.toolPreset;
  return next;
}

/* --------------------------------------------------------------------- steps */

export type Status = 'ok' | 'FAILED' | 'skipped';

export interface StepResult {
  group: Group | 'cleanup';
  tool: string;
  status: Status;
  ms: number;
  text: string;
  questions: number;
}

class Failure extends Error {}
class Skip extends Error {}

interface ToolInfo {
  readOnly: boolean;
}

export interface QuestionStats {
  count: number;
  longest: number;
  tooLong: number;
}

/** A short message without quoted names of objects this run did not create. */
function brief(text: string, marker: string): string {
  const first = text.split('\n')[0] ?? '';
  const masked = first.replace(/"[^"]*"/g, (m) => (m.includes(marker) ? m : '"..."'));
  return printable(masked, 160);
}

function formatLine(r: StepResult): string {
  const secs = (r.ms / 1000).toFixed(1);
  const asked = r.questions > 0 ? ` [${r.questions} questions]` : '';
  return `${r.status.padEnd(8)}${r.tool.padEnd(36)}${secs.padStart(6)} s  ${r.text}${asked}`;
}

/** What the steps of a group need from the run. */
class Live {
  readonly steps: StepResult[] = [];
  signal: AbortSignal | undefined;

  constructor(
    readonly caller: GuardedCaller,
    readonly tools: Map<string, ToolInfo>,
    readonly questions: QuestionStats,
    readonly out: (line: string) => void,
    readonly marker: string,
    readonly own: string | undefined,
    signal: AbortSignal | undefined,
  ) {
    this.signal = signal;
  }

  /** Questions answered so far. */
  get asked(): number {
    return this.questions.count;
  }

  get guard(): LiveGuard {
    return this.caller.guard;
  }

  get aborted(): boolean {
    return this.signal?.aborted === true;
  }

  private record(
    group: StepResult['group'],
    tool: string,
    status: Status,
    ms: number,
    text: string,
    questions: number,
  ): void {
    const result: StepResult = { group, tool, status, ms, text, questions };
    this.steps.push(result);
    this.out(formatLine(result));
  }

  /** Calls a tool through the guard. A tool error throws a Failure. */
  async call(tool: string, args: Json = {}): Promise<unknown> {
    const out = await this.caller.call(tool, args, this.signal);
    if (out.isError) throw new Failure(brief(out.text, this.marker));
    return out.data;
  }

  /** Calls a tool that has to fail, returns its error text. */
  async callRefused(tool: string, args: Json = {}): Promise<string> {
    const out = await this.caller.call(tool, args, this.signal);
    if (!out.isError) throw new Failure('was not refused');
    return brief(out.text, this.marker);
  }

  async step(group: StepResult['group'], tool: string, fn: () => Promise<string>): Promise<void> {
    if (this.aborted) {
      this.record(group, tool, 'skipped', 0, 'aborted', 0);
      return;
    }
    const started = Date.now();
    const askedBefore = this.asked;
    let status: Status = 'ok';
    let text: string;
    try {
      text = await fn();
    } catch (err) {
      if (err instanceof Skip) {
        status = 'skipped';
        text = err.message;
      } else if (this.aborted) {
        status = 'skipped';
        text = 'aborted';
      } else {
        status = 'FAILED';
        text =
          err instanceof GuardError
            ? `guard: ${err.message}`
            : err instanceof Failure
              ? err.message
              : brief(scrubErrorMessage(err), this.marker);
      }
    }
    this.record(group, tool, status, Date.now() - started, text, this.asked - askedBefore);
  }

  skip(group: StepResult['group'], tool: string, why: string): void {
    this.record(group, tool, 'skipped', 0, why, 0);
  }
}

function expect(condition: boolean, what: string): void {
  if (!condition) throw new Failure(what);
}

function need<T>(value: T | undefined, what: string): T {
  if (value === undefined || value === '') throw new Skip(`${what} is missing`);
  return value;
}

/** Lower case names of the headers icloud_message_get returned. */
function headerNames(message: Json): string[] {
  return list(message.headers).map((h) => str(obj(h).name).toLowerCase());
}

function count(v: unknown): number {
  return Array.isArray(v) ? v.length : 0;
}

/** One pixel PNG, base64. */
const PNG_1X1 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

interface Ctx {
  marker: string;
  now: number;
  own: string | undefined;
}

/* --------------------------------------------------------------------- core */

async function coreGroup(l: Live, c: Ctx): Promise<void> {
  await l.step('core', 'icloud_accounts_list', async () => {
    const data = obj(await l.call('icloud_accounts_list'));
    const n = count(data.accounts);
    expect(n > 0, 'no account listed');
    return `${n} account(s)`;
  });
  await l.step('core', 'icloud_policy', async () => {
    const data = obj(await l.call('icloud_policy'));
    expect(data.readOnly === false, 'the session is read-only');
    expect(data.toolPreset === null, 'a tool preset is active');
    return `writable, ${l.tools.size} tools registered`;
  });
  await l.step('core', 'icloud_account_check', async () => {
    const data = obj(await l.call('icloud_account_check'));
    const parts: string[] = [];
    for (const service of ['caldav', 'carddav', 'imap', 'smtp']) {
      const r = obj(data[service]);
      if (r.ok === false) throw new Failure(`${service} without sign-in`);
      parts.push(`${service} ${r.ok === true ? 'ok' : 'skipped'}`);
    }
    void c;
    return parts.join(', ');
  });
}

/* ----------------------------------------------------------------- calendar */

async function calendarGroup(l: Live, c: Ctx): Promise<void> {
  const M = c.marker;
  const tz = 'Europe/Berlin';
  const day = (n: number): string => ymd(c.now + n * DAY);
  let calA: string | undefined;
  let calB: string | undefined;
  let evS: string | undefined;
  let evD: string | undefined;
  let evR: string | undefined;
  let evI: string | undefined;
  const calendarIds = (): string[] => [calA, calB].filter((x): x is string => x !== undefined);

  await l.step('calendar', 'icloud_calendar_create', async () => {
    const a = obj(
      await l.call('icloud_calendar_create', {
        name: `${M} A`,
        color: '#2E8B57',
        description: `${M} test calendar`,
      }),
    );
    const b = obj(await l.call('icloud_calendar_create', { name: `${M} B` }));
    calA = str(a.id) || undefined;
    calB = str(b.id) || undefined;
    expect(calA !== undefined && calB !== undefined, 'no id came back');
    return '2 test calendars created';
  });
  await l.step('calendar', 'icloud_calendar_update', async () => {
    const id = need(calA, 'Test calendar A');
    await l.call('icloud_calendar_update', { id, name: `${M} A renamed`, color: '#AA3300' });
    const lists = obj(await l.call('icloud_calendar_list'));
    const found = list(lists.calendars)
      .map(obj)
      .find((x) => normalizeId(str(x.id)) === normalizeId(id));
    expect(found !== undefined, 'calendar not in the list after the change');
    expect(str(found?.name) === `${M} A renamed`, 'new name not visible');
    expect(str(found?.color).toLowerCase().startsWith('#aa3300'), 'new color not visible');
    return 'renamed and recolored, confirmed in the list';
  });

  await l.step('calendar', 'icloud_event_create', async () => {
    const a = need(calA, 'Test calendar A');
    const simple = obj(
      await l.call('icloud_event_create', {
        calendarId: a,
        summary: `${M} simple`,
        start: `${day(1)}T10:00:00`,
        end: `${day(1)}T11:00:00`,
        timeZone: tz,
        location: `${M} place`,
      }),
    );
    evS = str(simple.id) || undefined;
    const allDay = obj(
      await l.call('icloud_event_create', {
        calendarId: a,
        summary: `${M} allday`,
        start: day(2),
        end: day(3),
      }),
    );
    evD = str(allDay.id) || undefined;
    const series = obj(
      await l.call('icloud_event_create', {
        calendarId: a,
        summary: `${M} series`,
        start: `${day(3)}T09:00:00`,
        end: `${day(3)}T09:30:00`,
        timeZone: tz,
        recurrence: 'FREQ=DAILY;COUNT=4',
      }),
    );
    evR = str(series.id) || undefined;
    expect(evS !== undefined && evD !== undefined && evR !== undefined, 'no id came back');
    return 'simple, all-day and series (4 occurrences) created';
  });
  await l.step('calendar', 'icloud_event_create (own address)', async () => {
    const a = need(calA, 'Test calendar A');
    const own = need(c.own, 'own address');
    const made = obj(
      await l.call('icloud_event_create', {
        calendarId: a,
        summary: `${M} own attendee`,
        start: `${day(4)}T14:00:00`,
        end: `${day(4)}T14:30:00`,
        timeZone: tz,
        attendees: [{ email: own }],
      }),
    );
    evI = str(made.id) || undefined;
    expect(evI !== undefined, 'no id came back');
    return 'event with the own address as attendee created';
  });
  await l.step('calendar', 'icloud_event_get', async () => {
    const id = need(evS, 'Simple event');
    const data = obj(await l.call('icloud_event_get', { id, raw: true }));
    expect(str(data.summary) === `${M} simple`, 'title differs');
    expect(str(data.ical).includes('BEGIN:VEVENT'), 'no iCalendar text');
    return 'read, title matches';
  });
  let occurrences: string[] = [];
  await l.step('calendar', 'icloud_event_list', async () => {
    const data = obj(
      await l.call('icloud_event_list', {
        start: `${day(0)}T00:00:00`,
        end: `${day(9)}T00:00:00`,
        timeZone: tz,
        calendarIds: calendarIds(),
      }),
    );
    const events = list(data.events).map(obj);
    const series = events.filter((e) => normalizeId(str(e.id)) === normalizeId(evR ?? '-'));
    occurrences = series
      .map((e) => str(e.recurrenceId))
      .filter((x) => x !== '')
      .sort();
    expect(events.length >= 6, `only ${events.length} events, expected at least 6`);
    expect(series.length === 4, `${series.length} occurrences of the series, expected 4`);
    return `${events.length} events, series with ${series.length} occurrences`;
  });
  await l.step('calendar', 'icloud_event_update', async () => {
    const id = need(evS, 'Simple event');
    await l.call('icloud_event_update', {
      id,
      summary: `${M} simple changed`,
      location: `${M} other place`,
    });
    const data = obj(await l.call('icloud_event_get', { id }));
    expect(str(data.summary) === `${M} simple changed`, 'new title not visible');
    return 'title and location changed, read back';
  });
  await l.step('calendar', 'icloud_event_update (occurrence)', async () => {
    const id = need(evR, 'Series');
    const occurrence = need(occurrences[1], 'second occurrence');
    await l.call('icloud_event_update', { id, occurrence, summary: `${M} series exception` });
    const data = obj(await l.call('icloud_event_get', { id }));
    expect(count(data.changedOccurrences) >= 1, 'no changed exception in the series');
    return 'exception in the series created';
  });
  await l.step('calendar', 'icloud_event_delete (occurrence)', async () => {
    const id = need(evR, 'Series');
    const occurrence = need(occurrences[2], 'third occurrence');
    await l.call('icloud_event_delete', { id, occurrence });
    const data = obj(
      await l.call('icloud_event_list', {
        start: `${day(0)}T00:00:00`,
        end: `${day(9)}T00:00:00`,
        timeZone: tz,
        calendarIds: calendarIds(),
      }),
    );
    const left = list(data.events)
      .map(obj)
      .filter((e) => normalizeId(str(e.id)) === normalizeId(id)).length;
    expect(left === 3, `${left} occurrences left, expected 3`);
    return 'one occurrence deleted, 3 left';
  });
  await l.step('calendar', 'icloud_event_move', async () => {
    const id = need(evS, 'Simple event');
    const target = need(calB, 'Test calendar B');
    const moved = obj(await l.call('icloud_event_move', { id, targetCalendarId: target }));
    evS = str(moved.id) || undefined;
    expect(evS !== undefined, 'no new id came back');
    return 'moved to the second test calendar';
  });
  await l.step('calendar', 'icloud_event_search', async () => {
    const data = obj(
      await l.call('icloud_event_search', {
        query: M,
        timeZone: tz,
        calendarIds: calendarIds(),
        limit: 50,
      }),
    );
    const n = count(data.events);
    expect(n >= 4, `${n} hits, expected at least 4`);
    return `${n} hits`;
  });
  await l.step('calendar', 'icloud_invitation_list', async () => {
    const data = obj(
      await l.call('icloud_invitation_list', { timeZone: tz, calendarIds: calendarIds() }),
    );
    return `${count(data.events)} open invitations in the test calendars`;
  });
  await l.step('calendar', 'icloud_free_slots', async () => {
    const data = obj(
      await l.call('icloud_free_slots', {
        start: `${day(1)}T00:00:00`,
        end: `${day(2)}T00:00:00`,
        timeZone: tz,
        calendarIds: calendarIds(),
        minMinutes: 30,
        dayStart: '09:00',
        dayEnd: '17:00',
        bufferMinutes: 10,
      }),
    );
    const slots = list(data.slots).map(obj);
    expect(slots.length >= 1, 'no free slot on the day with an event');
    return `${slots.length} free slots`;
  });
  await l.step('calendar', 'icloud_freebusy', async () => {
    const data = obj(
      await l.call('icloud_freebusy', {
        start: `${day(1)}T00:00:00`,
        end: `${day(2)}T00:00:00`,
        timeZone: tz,
        calendarIds: calendarIds(),
      }),
    );
    expect(count(data.busy) >= 1, 'no busy time on the day with an event');
    return `${count(data.busy)} busy periods`;
  });
  await l.step('calendar', 'icloud_calendar_export', async () => {
    const id = need(calA, 'Test calendar A');
    const data = obj(await l.call('icloud_calendar_export', { calendarId: id }));
    expect(str(data.ical).includes('BEGIN:VCALENDAR'), 'no iCalendar text');
    expect(str(data.ical).includes(M), 'marker missing in the export');
    return `${num(data.events)} events exported`;
  });

  await l.step('calendar', 'icloud_calendar_changes', async () => {
    const calendarId = need(calA, 'Test calendar A');
    const idD = need(evD, 'All-day event');
    const idR = need(evR, 'Series');
    const start = obj(await l.call('icloud_calendar_changes', { calendarId }));
    const token = need(str(start.syncToken) || undefined, 'Token');
    await l.call('icloud_event_update', { id: idD, summary: `${M} allday changed` });
    await l.call('icloud_event_delete', { id: idR });
    evR = undefined;
    const data = obj(await l.call('icloud_calendar_changes', { calendarId, syncToken: token }));
    const changed = JSON.stringify(data.changed ?? []);
    const deleted = JSON.stringify(data.deleted ?? []);
    expect(changed.includes(tailOf(idD)), 'changed event missing in changed');
    expect(deleted.includes(tailOf(idR)), 'deleted event missing in deleted');
    return `${count(data.changed)} changed, ${count(data.deleted)} deleted, token renewed`;
  });
  await l.step('calendar', 'icloud_calendar_changes (invalid token)', async () => {
    const calendarId = need(calA, 'Test calendar A');
    const why = await l.callRefused('icloud_calendar_changes', {
      calendarId,
      syncToken: `data:,${M}-invalid`,
    });
    return `refused as expected: ${why}`;
  });

  await l.step('calendar', 'icloud_calendar_publish', async () => {
    const calendarId = need(calA, 'Test calendar A');
    await l.call('icloud_calendar_publish', { calendarId, publish: true });
    l.guard.published.add(calendarId);
    return 'test calendar published';
  });
  await l.step('calendar', 'icloud_calendar_publish (off)', async () => {
    const calendarId = need(calA, 'Test calendar A');
    expect(l.guard.published.has(calendarId), 'publishing did not run');
    await l.call('icloud_calendar_publish', { calendarId, publish: false });
    l.guard.published.delete(calendarId);
    return 'publishing taken back';
  });
  const importText = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//icloud-mcp live-tools//EN',
    'BEGIN:VEVENT',
    `UID:${M}-import@live-tools.invalid`,
    `DTSTAMP:${day(0).replace(/-/g, '')}T000000Z`,
    `DTSTART;VALUE=DATE:${day(6).replace(/-/g, '')}`,
    `DTEND;VALUE=DATE:${day(7).replace(/-/g, '')}`,
    `SUMMARY:${M} imported`,
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n');
  await l.step('calendar', 'icloud_calendar_import', async () => {
    const calendarId = need(calB, 'Test calendar B');
    await l.call('icloud_calendar_import', { calendarId, ical: importText });
    const found = obj(
      await l.call('icloud_event_search', {
        query: `${M} imported`,
        timeZone: tz,
        calendarIds: calendarIds(),
      }),
    );
    expect(count(found.events) >= 1, 'imported event not found');
    return 'imported and found';
  });
  let managedId: string | undefined;
  await l.step('calendar', 'icloud_event_attachment_add', async () => {
    const id = need(evS, 'Test event');
    const data = obj(
      await l.call('icloud_event_attachment_add', {
        id,
        content: { filename: 'test.txt', text: `${M} attachment`, contentType: 'text/plain' },
      }),
    );
    managedId = str(data.managedId) || undefined;
    expect(managedId !== undefined, 'the result names no managedId');
    return 'file attached to the test event';
  });
  await l.step('calendar', 'icloud_event_attachment_get', async () => {
    const id = need(evS, 'Test event');
    const wanted = need(managedId, 'Attachment');
    const listed = obj(await l.call('icloud_event_attachment_get', { id }));
    const found = list(listed.attachments)
      .map(obj)
      .find((x) => str(x.managedId) === wanted);
    expect(found !== undefined, 'attachment not in the list of the event');
    const data = obj(await l.call('icloud_event_attachment_get', { id, managedId: wanted }));
    expect(str(data.text).includes(M), 'content of the attachment differs');
    return 'listed and read, content matches';
  });
  await l.step('calendar', 'icloud_event_attachment_remove', async () => {
    const id = need(evS, 'Test event');
    const wanted = need(managedId, 'Attachment');
    const data = obj(await l.call('icloud_event_attachment_remove', { id, managedId: wanted }));
    expect(data.removed === true, 'iCloud still lists the attachment');
    managedId = undefined;
    return 'attachment removed';
  });

  await l.step('calendar', 'icloud_event_delete', async () => {
    let n = 0;
    for (const [label, id] of [
      ['own address', evI],
      ['all-day', evD],
      ['simple', evS],
    ] as const) {
      if (id === undefined) continue;
      await l.call('icloud_event_delete', { id });
      n++;
      void label;
    }
    return `${n} events deleted`;
  });
  await l.step('calendar', 'icloud_calendar_delete', async () => {
    let n = 0;
    for (const id of calendarIds()) {
      await l.call('icloud_calendar_delete', { id });
      n++;
    }
    return `${n} test calendars deleted`;
  });
}

function num(v: unknown): number {
  return typeof v === 'number' ? v : 0;
}

/* ----------------------------------------------------------------- contacts */

async function contactsGroup(l: Live, c: Ctx): Promise<void> {
  const M = c.marker;
  const tomorrow = ymd(c.now + DAY);
  // A leap year, so a birthday on 29 February is valid too.
  const birthday = `1992${tomorrow.slice(4)}`;
  const digits = String(parseInt(M.slice(-8), 16) % 100_000_000).padStart(8, '0');
  const phone = `+49 151 ${digits}`;
  let c1: string | undefined;
  let c2: string | undefined;
  let grp: string | undefined;

  await l.step('contacts', 'icloud_contact_create', async () => {
    const a = obj(
      await l.call('icloud_contact_create', {
        displayName: `${M} contact one`,
        givenName: 'Test',
        familyName: `${M} one`,
        organization: `${M} org`,
        birthday,
        phones: [{ value: phone, type: 'mobile' }],
        emails: [{ value: `${M}@example.invalid`, type: 'home' }],
      }),
    );
    c1 = str(a.id) || undefined;
    const b = obj(
      await l.call('icloud_contact_create', {
        displayName: `${M} contact two`,
        familyName: `${M} two`,
        phones: [{ value: phone, type: 'work' }],
      }),
    );
    c2 = str(b.id) || undefined;
    expect(c1 !== undefined && c2 !== undefined, 'no id came back');
    return '2 test contacts created';
  });
  await l.step('contacts', 'icloud_contact_group_create', async () => {
    const one = need(c1, 'Test contact 1');
    const made = obj(
      await l.call('icloud_contact_group_create', { name: `${M} group`, memberIds: [one] }),
    );
    grp = str(made.id) || undefined;
    expect(grp !== undefined, 'no id came back');
    return 'test group with 1 member created';
  });
  await l.step('contacts', 'icloud_contact_update', async () => {
    const id = need(c1, 'Test contact 1');
    await l.call('icloud_contact_update', {
      id,
      givenName: 'Changed',
      notes: `${M} note`,
      urls: [{ value: 'https://example.invalid/test' }],
    });
    return 'given name, note and URL changed';
  });
  await l.step('contacts', 'icloud_contact_get', async () => {
    const id = need(c1, 'Test contact 1');
    const data = obj(await l.call('icloud_contact_get', { id }));
    expect(str(data.givenName) === 'Changed', 'new given name not visible');
    expect(JSON.stringify(data.groups ?? []).length > 2, 'group membership not visible');
    return 'read, change and group visible';
  });
  await l.step('contacts', 'icloud_contact_search', async () => {
    const data = obj(await l.call('icloud_contact_search', { query: M }));
    const n = count(data.contacts);
    expect(n >= 2, `${n} hits, expected at least 2`);
    return `${n} hits`;
  });
  await l.step('contacts', 'icloud_contact_group_update', async () => {
    const id = need(grp, 'Test group');
    const two = need(c2, 'Test contact 2');
    await l.call('icloud_contact_group_update', {
      id,
      name: `${M} group renamed`,
      addMemberIds: [two],
    });
    const data = obj(await l.call('icloud_contact_group_list'));
    const found = list(data.groups)
      .map(obj)
      .find((g) => normalizeId(str(g.id)) === normalizeId(id));
    expect(found !== undefined, 'group not in the list');
    expect(str(found?.name) === `${M} group renamed`, 'new name not visible');
    expect(count(found?.memberIds) === 2, `${count(found?.memberIds)} members, expected 2`);
    return 'renamed, 2 members';
  });
  await l.step('contacts', 'icloud_contact_export', async () => {
    const one = need(c1, 'Test contact 1');
    const two = need(c2, 'Test contact 2');
    const data = obj(await l.call('icloud_contact_export', { ids: [one, two] }));
    expect(num(data.cards) === 2, `${num(data.cards)} cards, expected 2`);
    expect(str(data.vcard).includes('BEGIN:VCARD'), 'no vCard text');
    return '2 cards exported';
  });
  await l.step('contacts', 'icloud_contact_birthdays', async () => {
    const one = need(c1, 'Test contact 1');
    const data = obj(await l.call('icloud_contact_birthdays', { days: 3 }));
    expect(JSON.stringify(data.birthdays ?? []).includes(tailOf(one)), 'test contact missing');
    return `${num(data.total)} birthdays in 3 days, the test contact among them`;
  });
  await l.step('contacts', 'icloud_contact_duplicates', async () => {
    const one = need(c1, 'Test contact 1');
    const two = need(c2, 'Test contact 2');
    const data = obj(await l.call('icloud_contact_duplicates', { by: ['phone'] }));
    const ours = list(data.groups)
      .map(obj)
      .filter((g) => {
        const text = JSON.stringify(g.contacts ?? []);
        return text.includes(tailOf(one)) && text.includes(tailOf(two));
      });
    expect(ours.length >= 1, 'duplicate of the test contacts not found');
    return `${num(data.totalGroups)} groups, the duplicate of the test contacts among them`;
  });
  await l.step('contacts', 'icloud_contact_changes', async () => {
    const one = need(c1, 'Test contact 1');
    const two = need(c2, 'Test contact 2');
    const start = obj(await l.call('icloud_contact_changes'));
    const token = need(str(start.syncToken) || undefined, 'Token');
    await l.call('icloud_contact_update', { id: one, nickname: `${M} nick` });
    const data = obj(await l.call('icloud_contact_changes', { syncToken: token }));
    expect(
      JSON.stringify(data.changed ?? []).includes(tailOf(one)) || num(data.changedOther) > 0,
      'changed contact missing in changed',
    );
    void two;
    return `${count(data.changed)} changed, ${count(data.deleted)} deleted, token renewed`;
  });
  await l.step('contacts', 'icloud_contact_changes (invalid token)', async () => {
    const why = await l.callRefused('icloud_contact_changes', { syncToken: `data:,${M}-invalid` });
    return `refused as expected: ${why}`;
  });

  await l.step('contacts', 'icloud_contact_photo_set', async () => {
    const id = need(c1, 'Test contact 1');
    await l.call('icloud_contact_photo_set', { id, imageBase64: PNG_1X1 });
    return 'photo set';
  });
  await l.step('contacts', 'icloud_contact_photo_get', async () => {
    const id = need(c1, 'Test contact 1');
    await l.call('icloud_contact_photo_get', { id });
    return 'photo read';
  });
  const card = [
    'BEGIN:VCARD',
    'VERSION:3.0',
    `UID:${M}-import@live-tools.invalid`,
    `N:${M} imported;;;;`,
    `FN:${M} imported`,
    'END:VCARD',
    '',
  ].join('\r\n');
  await l.step('contacts', 'icloud_contact_import', async () => {
    await l.call('icloud_contact_import', { vcard: card });
    const found = obj(await l.call('icloud_contact_search', { query: `${M} imported` }));
    expect(count(found.contacts) >= 1, 'imported card not found');
    return 'card imported and found';
  });

  await l.step('contacts', 'icloud_contact_group_delete', async () => {
    const id = need(grp, 'Test group');
    await l.call('icloud_contact_group_delete', { id });
    grp = undefined;
    return 'test group deleted';
  });
  await l.step('contacts', 'icloud_contact_delete', async () => {
    let n = 0;
    for (const id of [c1, c2]) {
      if (id === undefined) continue;
      await l.call('icloud_contact_delete', { id });
      n++;
    }
    const left = obj(await l.call('icloud_contact_search', { query: M }));
    expect(
      !list(left.contacts)
        .map(obj)
        .some((x) => str(x.displayName).includes(M) && str(x.displayName).includes('contact')),
      'a test contact is still there',
    );
    return `${n} test contacts deleted`;
  });
}

/* --------------------------------------------------------------------- mail */

async function mailGroup(l: Live, c: Ctx): Promise<void> {
  const M = c.marker;
  const own = c.own;
  if (own === undefined) {
    l.skip('mail', 'mail', 'the account has no mail address');
    return;
  }
  let box: string | undefined;
  let received: string | undefined;
  let copied: string | undefined;
  let moved: string | undefined;
  let draftA: string | undefined;
  let draftB: string | undefined;
  let partId: string | undefined;

  /** Messages of a mailbox with the marker in the subject, as {id, subject}. */
  async function found(mailbox: string, subject: string): Promise<Json[]> {
    const data = obj(
      await l.call('icloud_message_search', { mailbox, subject, offset: 0, limit: 20 }),
    );
    return list(data.messages)
      .map(obj)
      .filter((m) => str(m.subject).includes(M));
  }

  await l.step('mail', 'icloud_mailbox_list', async () => {
    const data = obj(await l.call('icloud_mailbox_list', { status: true }));
    expect(count(data.mailboxes) > 0, 'no mailboxes');
    return `${count(data.mailboxes)} mailboxes`;
  });
  await l.step('mail', 'icloud_mailbox_create', async () => {
    const made = obj(await l.call('icloud_mailbox_create', { path: M }));
    box = str(made.path) || M;
    return 'test mailbox created';
  });
  await l.step('mail', 'icloud_mailbox_rename', async () => {
    const from = need(box, 'Test mailbox');
    const done = obj(
      await l.call('icloud_mailbox_rename', { path: from, newPath: `${M}-renamed` }),
    );
    box = str(done.path) || `${M}-renamed`;
    return 'test mailbox renamed';
  });
  await l.step('mail', 'icloud_mail_send', async () => {
    await l.call('icloud_mail_send', {
      to: [own],
      subject: `${M} mail`,
      body: `Test mail ${M}, can be deleted.`,
    });
    return 'mail sent to the own address';
  });
  await l.step('mail', 'icloud_message_search (inbox)', async () => {
    let hits: Json[] = [];
    for (let attempt = 0; attempt < 18 && hits.length === 0; attempt++) {
      if (attempt > 0) await sleep(5000, l.signal);
      if (l.aborted) throw new Skip('aborted');
      hits = await found('inbox', `${M} mail`);
    }
    expect(hits.length >= 1, 'test mail not in the inbox after 90 s');
    received = str(hits[0]?.id) || undefined;
    return `${hits.length} hits in the inbox`;
  });
  await l.step('mail', 'icloud_message_get', async () => {
    const id = need(received, 'Test mail');
    const data = obj(await l.call('icloud_message_get', { id }));
    expect(str(data.subject).includes(M), 'subject differs');
    expect(str(data.text).includes(M), 'text differs');
    return 'read, subject and text match';
  });
  await l.step('mail', 'icloud_message_flag', async () => {
    const id = need(received, 'Test mail');
    await l.call('icloud_message_flag', { ids: [id], seen: true, flagged: true, addKeywords: [M] });
    const data = obj(await l.call('icloud_message_get', { id }));
    const flags = list(data.flags).map(str);
    expect(flags.includes('\\Flagged'), 'flag not visible');
    expect(flags.includes('\\Seen'), 'seen flag not visible');
    return 'marked as read, flagged and given a keyword';
  });
  await l.step('mail', 'icloud_message_flag (color)', async () => {
    const id = need(received, 'Test mail');
    await l.call('icloud_message_flag', { ids: [id], flagged: true, color: 'green' });
    return 'flag color set';
  });
  await l.step('mail', 'icloud_message_copy', async () => {
    const id = need(received, 'Test mail');
    const target = need(box, 'Test mailbox');
    const data = obj(await l.call('icloud_message_copy', { ids: [id], target }));
    copied = str(obj(list(data.newIds)[0]).newId) || undefined;
    if (copied === undefined) {
      copied = str((await found(target, `${M} mail`))[0]?.id) || undefined;
    }
    expect(copied !== undefined, 'copy not found in the test mailbox');
    return 'copied to the test mailbox';
  });
  await l.step('mail', 'icloud_message_move', async () => {
    const id = need(received, 'Test mail');
    const target = need(box, 'Test mailbox');
    const data = obj(await l.call('icloud_message_move', { ids: [id], target }));
    moved = str(obj(list(data.newIds)[0]).newId) || undefined;
    if (moved === undefined) {
      const inBox = await found(target, `${M} mail`);
      moved = inBox.map((m) => str(m.id)).find((x) => x !== copied);
    }
    expect(moved !== undefined, 'moved message not found in the test mailbox');
    received = undefined;
    return 'moved to the test mailbox';
  });
  await l.step('mail', 'icloud_mailbox_mark_read', async () => {
    const mailbox = need(box, 'Test mailbox');
    await l.call('icloud_mailbox_mark_read', { mailbox });
    const id = need(moved, 'Moved message');
    const data = obj(await l.call('icloud_message_get', { id }));
    expect(list(data.flags).map(str).includes('\\Seen'), 'seen flag not set');
    return 'everything in the test mailbox marked as read';
  });
  await l.step('mail', 'icloud_message_search (mailboxes)', async () => {
    const mailbox = need(box, 'Test mailbox');
    const data = obj(
      await l.call('icloud_message_search', {
        mailboxes: ['inbox', mailbox],
        subject: `${M} mail`,
        offset: 0,
        limit: 20,
      }),
    );
    expect(count(data.messages) >= 2, `${count(data.messages)} hits, expected at least 2`);
    return `${count(data.messages)} hits across several mailboxes`;
  });
  await l.step('mail', 'icloud_thread_get', async () => {
    const id = need(moved, 'Test mail');
    const data = obj(await l.call('icloud_thread_get', { id }));
    return `${count(data.messages)} messages in the conversation`;
  });
  await l.step('mail', 'icloud_message_junk', async () => {
    const id = need(copied, 'Copy');
    await l.call('icloud_message_junk', { ids: [id], junk: true });
    const inJunk = await found('junk', `${M} mail`);
    expect(inJunk.length >= 1, 'message not in the junk mailbox');
    await l.call('icloud_message_junk', { ids: [str(inJunk[0]?.id)], junk: false });
    copied = undefined;
    return 'moved to junk and back';
  });
  await l.step('mail', 'icloud_mail_reply', async () => {
    const id = need(moved, 'Test mail');
    // A reply to the own message has no recipient other than the own address, which
    // the tool leaves out. The call must be refused before anything is sent.
    const why = await l.callRefused('icloud_mail_reply', { id, all: false, body: `Reply ${M}` });
    return `refused as expected: ${why}`;
  });

  await l.step('mail', 'icloud_draft_create', async () => {
    const a = obj(
      await l.call('icloud_draft_create', {
        to: [own],
        subject: `${M} draft`,
        body: `Draft ${M}`,
      }),
    );
    draftA = str(a.id) || undefined;
    const b = obj(
      await l.call('icloud_draft_create', {
        to: [own],
        subject: `${M} draft attach`,
        body: `Draft with attachment ${M}`,
        attachmentContent: [{ filename: 'test.txt', text: `${M} attachment` }],
      }),
    );
    draftB = str(b.id) || undefined;
    if (draftA === undefined)
      draftA = str((await found('drafts', `${M} draft`))[0]?.id) || undefined;
    if (draftB === undefined) {
      const attach = (await found('drafts', `${M} draft attach`))[0];
      draftB = str(attach?.id) || undefined;
    }
    expect(draftA !== undefined && draftB !== undefined, 'draft not found');
    return '2 drafts created, one with an attachment';
  });
  await l.step('mail', 'icloud_draft_update', async () => {
    const id = need(draftA, 'Draft');
    const data = obj(
      await l.call('icloud_draft_update', {
        id,
        subject: `${M} draft changed`,
        body: `Changed draft ${M}`,
      }),
    );
    draftA = str(data.id) || undefined;
    if (draftA === undefined) {
      draftA = str((await found('drafts', `${M} draft changed`))[0]?.id) || undefined;
    }
    expect(draftA !== undefined, 'changed draft not found');
    return 'draft changed';
  });
  await l.step('mail', 'icloud_draft_update (own draft, no question)', async () => {
    // iCloud may write a draft differently than it was handed in. As long as it says the same,
    // scheduled tasks can change and delete their drafts with nobody there to ask.
    const before = l.asked;
    const subject = `${M} silent`;
    const made = obj(
      await l.call('icloud_draft_create', {
        to: [own],
        cc: [own],
        subject,
        body: `Grüße  ${M}\n\n- line with trailing space \n> quote\n\nlast line\n`,
        attachmentContent: [{ filename: 'silent.txt', text: `${M} attachment\n` }],
      }),
    );
    let id = str(made.id) || str((await found('drafts', subject))[0]?.id);
    expect(id !== '', 'draft not found');
    for (const round of ['once', 'twice']) {
      const data = obj(
        await l.call('icloud_draft_update', { id, body: `Changed ${round} äöü ${M}` }),
      );
      expect(data.previousTrashed === true, 'the old draft is still in Drafts');
      id = str(data.id) || str((await found('drafts', subject))[0]?.id);
      expect(id !== '', 'changed draft not found');
    }
    await l.call('icloud_draft_delete', { ids: [id] });
    const questions = l.asked - before;
    expect(questions === 0, `${questions} questions for an own unchanged draft, expected 0`);
    return 'changed twice and deleted, 0 questions';
  });
  await l.step('mail', 'icloud_attachment_get', async () => {
    const id = need(draftB, 'Draft with attachment');
    const message = obj(await l.call('icloud_message_get', { id }));
    partId = str(obj(list(message.attachments)[0]).partId) || undefined;
    const part = need(partId, 'Attachment in the draft');
    await l.call('icloud_attachment_get', { id, partId: part });
    return 'attachment read';
  });
  await l.step('mail', 'icloud_attachment_link', async () => {
    const id = need(draftB, 'Draft with attachment');
    const part = need(partId, 'Attachment in the draft');
    try {
      await l.call('icloud_attachment_link', { id, partId: part });
    } catch (err) {
      // The link needs the HTTP transport with a public URL, this run has neither.
      if (err instanceof Failure && /http|public|url/i.test(err.message)) {
        throw new Skip('only over HTTP with a public address');
      }
      throw err;
    }
    return 'one-time link created';
  });
  await l.step('mail', 'icloud_draft_send', async () => {
    const id = need(draftA, 'Draft');
    await l.call('icloud_draft_send', { id });
    draftA = undefined;
    return 'draft sent to the own address';
  });
  await l.step('mail', 'icloud_draft_send (Sent Messages, Bcc)', async () => {
    // iCloud keeps no copy of SMTP mail, the server appends one: it must be there exactly once.
    const mailCopies = await found('sent', `${M} mail`);
    expect(mailCopies.length === 1, `${mailCopies.length} copies of the sent mail, expected 1`);
    // A draft keeps its Bcc line, the sent copy must not.
    const made = obj(
      await l.call('icloud_draft_create', {
        to: [own],
        bcc: [own],
        subject: `${M} bcc`,
        body: `Bcc test ${M}`,
      }),
    );
    const id = str(made.id) || str((await found('drafts', `${M} bcc`))[0]?.id);
    expect(id !== '', 'Bcc draft not found');
    const draft = obj(await l.call('icloud_message_get', { id, headers: true }));
    expect(
      headerNames(draft).includes('bcc'),
      'the draft has no Bcc line, the check below would prove nothing',
    );
    await l.call('icloud_draft_send', { id });
    let copies = await found('sent', `${M} bcc`);
    if (copies.length === 0) {
      await sleep(3000, l.signal);
      copies = await found('sent', `${M} bcc`);
    }
    expect(copies.length === 1, `${copies.length} copies in Sent Messages, expected 1`);
    const sent = obj(await l.call('icloud_message_get', { id: str(copies[0]?.id), headers: true }));
    expect(headerNames(sent).length > 0, 'no headers returned for the sent copy');
    expect(!headerNames(sent).includes('bcc'), 'the sent copy carries a Bcc header');
    return 'exactly one copy in Sent Messages, no Bcc header';
  });
  await l.step('mail', 'icloud_draft_delete', async () => {
    const left = [draftA, draftB].filter((x): x is string => x !== undefined);
    if (left.length === 0) throw new Skip('no draft left');
    await l.call('icloud_draft_delete', { ids: left });
    return `${left.length} drafts moved to the trash`;
  });
  await l.step('mail', 'icloud_message_trash', async () => {
    const id = need(copied ?? moved, 'Test message in the test mailbox');
    await l.call('icloud_message_trash', { ids: [id] });
    if (id === copied) copied = undefined;
    else moved = undefined;
    return 'message moved to the trash';
  });
  await l.step('mail', 'icloud_message_delete', async () => {
    const hits = await found('trash', M);
    expect(hits.length >= 1, 'nothing with the marker in the trash');
    const idList = hits.map((m) => str(m.id)).slice(0, DELETE_CHUNK);
    await l.call('icloud_message_delete', { ids: idList });
    return `${idList.length} messages deleted for good`;
  });
  await l.step('mail', 'icloud_mailbox_delete', async () => {
    const path_ = need(box, 'Test mailbox');
    await l.call('icloud_mailbox_delete', { path: path_ });
    box = undefined;
    return 'test mailbox deleted';
  });
}

/* ------------------------------------------------------------------ cleanup */

/** Names of the leftovers of a group, with their ids. */
async function sweep(l: Live, groups: Group[]): Promise<string[]> {
  const left: string[] = [];
  const safely = async (what: string, fn: () => Promise<void>): Promise<void> => {
    try {
      await fn();
    } catch (err) {
      left.push(`${what} could not be checked: ${brief(scrubErrorMessage(err), l.marker)}`);
    }
  };
  if (groups.includes('calendar')) {
    await safely('Calendars', async () => {
      const data = obj(await l.call('icloud_calendar_list'));
      for (const x of list(data.calendars).map(obj)) {
        if (l.guard.named(x.name)) left.push(`calendar ${str(x.id)}`);
      }
    });
  }
  if (groups.includes('contacts')) {
    await safely('Contacts', async () => {
      const data = obj(await l.call('icloud_contact_search', { query: l.marker, limit: 100 }));
      for (const x of list(data.contacts).map(obj)) {
        if (l.guard.named(x.displayName)) left.push(`contact ${str(x.id)}`);
      }
      const groupsData = obj(await l.call('icloud_contact_group_list'));
      for (const x of list(groupsData.groups).map(obj)) {
        if (l.guard.named(x.name)) left.push(`contact group ${str(x.id)}`);
      }
    });
  }
  if (groups.includes('mail') && l.own !== undefined) {
    await safely('Mailboxes', async () => {
      const data = obj(await l.call('icloud_mailbox_list', { status: false }));
      for (const x of list(data.mailboxes).map(obj)) {
        if (l.guard.named(x.path)) left.push(`mailbox ${str(x.path)}`);
      }
    });
    for (const mailbox of SWEEP_MAILBOXES) {
      await safely(`Messages in ${mailbox}`, async () => {
        const data = obj(
          await l.call('icloud_message_search', {
            mailbox,
            subject: l.marker,
            offset: 0,
            limit: 50,
          }),
        );
        for (const x of list(data.messages).map(obj)) {
          if (l.guard.named(x.subject)) left.push(`message ${str(x.id)}`);
        }
      });
    }
  }
  return left;
}

/** Deletes what the run still knows and what carries the marker, then checks. Never throws. */
async function cleanup(l: Live, groups: Group[]): Promise<string[]> {
  const g = l.guard;
  const tried = async (fn: () => Promise<unknown>): Promise<void> => {
    try {
      await fn();
    } catch {
      // The check below names what is left.
    }
  };
  await l.step('cleanup', 'clean up', async () => {
    // Objects whose creation was cut off by an abort carry the marker, adopt them first.
    if (groups.includes('calendar')) await tried(() => l.call('icloud_calendar_list'));
    if (groups.includes('contacts')) {
      await tried(() => l.call('icloud_contact_search', { query: l.marker, limit: 100 }));
      await tried(() => l.call('icloud_contact_group_list'));
    }
    if (groups.includes('mail') && l.own !== undefined) {
      await tried(() => l.call('icloud_mailbox_list', { status: false }));
    }
    if (groups.includes('calendar')) {
      for (const id of [...g.published]) {
        await tried(() => l.call('icloud_calendar_publish', { calendarId: id, publish: false }));
        g.published.delete(id);
      }
      for (const id of [...g.alive.event]) {
        await tried(() => l.call('icloud_event_delete', { id }));
      }
      for (const id of [...g.alive.calendar]) {
        await tried(() => l.call('icloud_calendar_delete', { id }));
      }
    }
    if (groups.includes('contacts')) {
      for (const id of [...g.alive.group]) {
        await tried(() => l.call('icloud_contact_group_delete', { id }));
      }
      for (const id of [...g.alive.contact]) {
        await tried(() => l.call('icloud_contact_delete', { id }));
      }
    }
    if (groups.includes('mail') && l.own !== undefined) {
      for (const mailbox of SWEEP_MAILBOXES) {
        await tried(async () => {
          const data = obj(
            await l.call('icloud_message_search', {
              mailbox,
              subject: l.marker,
              offset: 0,
              limit: 50,
            }),
          );
          const byBox = new Map<string, string[]>();
          for (const x of list(data.messages).map(obj)) {
            const id = str(x.id);
            if (!g.named(x.subject) || id === '') continue;
            const key = id.slice(0, id.lastIndexOf('/'));
            byBox.set(key, [...(byBox.get(key) ?? []), id]);
          }
          for (const idList of byBox.values()) {
            for (let i = 0; i < idList.length; i += DELETE_CHUNK) {
              await tried(() =>
                l.call('icloud_message_delete', { ids: idList.slice(i, i + DELETE_CHUNK) }),
              );
            }
          }
        });
      }
      for (const path_ of [...g.alive.mailbox]) {
        await tried(() => l.call('icloud_mailbox_delete', { path: path_ }));
      }
    }
    return 'test objects deleted where present';
  });
  let left: string[] = [];
  await l.step('cleanup', 'check', async () => {
    left = await sweep(l, groups);
    if (left.length > 0) throw new Failure(`${left.length} leftovers: ${left.join('; ')}`);
    return `nothing with ${l.marker} left`;
  });
  return left;
}

/* ------------------------------------------------------------------- the run */

export interface LiveToolsOptions {
  configPath?: string;
  alias?: string;
  /** Groups to run, default all. */
  only?: Group[];
  env?: NodeJS.ProcessEnv;
  /** Receives warnings of the settings loader. Defaults to stderr. */
  warn?: (message: string) => void;
  /** One output line at a time. Defaults to stdout. */
  out?: (line: string) => void;
  /** Aborts the run, cleanup still runs. */
  signal?: AbortSignal;
  /** Keeps the temporary directory with the audit log. */
  keepTemp?: boolean;
  /** Only for tests: hooks of the account registry (fake servers, DNS). */
  registry?: Pick<
    AccountRegistryOptions,
    'davLookup' | 'createImapClient' | 'createSmtpTransport' | 'services' | 'gatewayOrigin'
  >;
}

export interface LiveToolsReport {
  alias: string;
  address?: string;
  marker: string;
  steps: StepResult[];
  leftovers: string[];
  questions: QuestionStats;
  ok: number;
  failed: number;
  skipped: number;
  aborted: boolean;
  tempDir?: string;
}

export function exitCodeOf(report: LiveToolsReport): number {
  if (report.aborted) return 130;
  return report.failed > 0 || report.leftovers.length > 0 ? 1 : 0;
}

export function formatSummary(report: LiveToolsReport): string {
  const q = report.questions;
  return (
    `Total: ${report.ok} ok, ${report.failed} FAILED, ${report.skipped} skipped. ` +
    `Questions: ${q.count}, longest ${q.longest} characters` +
    (q.tooLong > 0 ? `, ${q.tooLong} over ${MAX_QUESTION_CHARS} characters` : '') +
    `. Leftovers: ${report.leftovers.length}. Exit ${exitCodeOf(report)}.`
  );
}

function infoOf(tool: {
  annotations?: { readOnlyHint?: boolean | undefined } | undefined;
}): ToolInfo {
  return { readOnly: tool.annotations?.readOnlyHint === true };
}

/** Runs the groups. Throws only when the settings or the account cannot be loaded. */
export async function liveTools(options: LiveToolsOptions = {}): Promise<LiveToolsReport> {
  const env = options.env ?? process.env;
  const warn = options.warn ?? ((m: string) => process.stderr.write(`warning: ${m}\n`));
  const out = options.out ?? ((line: string) => void process.stdout.write(`${line}\n`));
  const groups = options.only && options.only.length > 0 ? [...options.only] : [...GROUPS];

  const loaded = await loadSettings({
    env,
    ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
  });
  for (const w of loaded.warnings) warn(printable(w, 300));
  const alias =
    options.alias ?? loaded.settings.defaultAccount ?? Object.keys(loaded.settings.accounts)[0];
  const account = alias === undefined ? undefined : loaded.settings.accounts[alias];
  if (alias === undefined || account === undefined) {
    throw new Error(
      `Unknown account${alias !== undefined ? ` ${JSON.stringify(printable(alias, 64))}` : ''}. ` +
        `Known accounts: ${Object.keys(loaded.settings.accounts).join(', ') || 'none'}`,
    );
  }
  const own = (account.mail.imapUser ?? mailAddressOf(account))?.trim().toLowerCase();
  const marker = newMarker();
  const tempDir = mkdtempSync(path.join(tmpdir(), 'icloud-mcp-live-tools-'));
  const settings = overrideSettings(loaded.settings, alias, tempDir, own);
  const serverLog: string[] = [];
  const registry = createAccountRegistry(settings, {
    env,
    log: (m) => serverLog.push(m),
    settingsDir: tempDir,
    ...options.registry,
  });
  const audit = createFileAuditLog({
    path: path.join(tempDir, 'audit.jsonl'),
    maxBytes: settings.audit.maxBytes,
    keep: settings.audit.keep,
    log: (m) => serverLog.push(m),
  });
  const server = createServer({
    settings,
    accounts: registry,
    tools: ALL_TOOLS,
    log: (m) => serverLog.push(m),
    audit,
    session: createSafetySession(),
  });
  const questions: QuestionStats = { count: 0, longest: 0, tooLong: 0 };
  const client = new Client(
    { name: 'live-tools', version: '0.0.0' },
    { capabilities: { elicitation: { form: {} } } },
  );
  (
    client as unknown as {
      setRequestHandler(method: string, handler: (request: { params?: Json }) => unknown): void;
    }
  ).setRequestHandler('elicitation/create', async (request) => {
    const params = obj(request.params);
    // Link requests need a person, this client only answers questions.
    if (params.mode === 'url') return { action: 'decline' };
    const length = str(params.message).length;
    questions.count++;
    questions.longest = Math.max(questions.longest, length);
    if (length > MAX_QUESTION_CHARS) questions.tooLong++;
    return { action: 'accept', content: { decision: 'allow' } };
  });

  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);

  const tools = new Map<string, ToolInfo>();
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor === undefined ? {} : { cursor });
    for (const tool of page.tools) tools.set(tool.name, infoOf(tool));
    cursor = page.nextCursor;
  } while (cursor !== undefined);

  const guard = new LiveGuard(marker, own);
  const caller = new GuardedCaller(
    guard,
    async (name, args, signal) => {
      const result = await client.callTool(
        { name, arguments: args },
        { timeout: CALL_TIMEOUT_MS, ...(signal ? { signal } : {}) },
      );
      const content = list((result as { content?: unknown }).content).map(obj);
      return {
        isError: (result as { isError?: boolean }).isError === true,
        text: content.map((x) => (x.type === 'text' ? str(x.text) : `[${str(x.type)}]`)).join('\n'),
      };
    },
    (tool) => tools.get(tool)?.readOnly,
  );
  const ctx: Ctx = { marker, now: Date.now(), own };
  const live = new Live(caller, tools, questions, out, marker, own, options.signal);

  out(
    `icloud-mcp live tools, account ${JSON.stringify(printable(alias, 64))}` +
      `${own ? ` (${printable(own, 120)})` : ''}, marker ${marker}`,
  );
  out(`Groups: ${groups.join(', ')}. Only test objects created by this run are touched.`);
  out('');

  let leftovers: string[];
  try {
    if (groups.includes('core')) await coreGroup(live, ctx);
    if (groups.includes('calendar')) await calendarGroup(live, ctx);
    if (groups.includes('contacts')) await contactsGroup(live, ctx);
    if (groups.includes('mail')) await mailGroup(live, ctx);
  } catch (err) {
    out(`FAILED  run stopped: ${brief(scrubErrorMessage(err), marker)}`);
  } finally {
    // Cleanup must finish also after Ctrl+C.
    live.signal = undefined;
    leftovers = await cleanup(live, groups).catch((err) => [
      `Cleanup failed: ${brief(scrubErrorMessage(err), marker)}`,
    ]);
    await client.close().catch(() => undefined);
    await server.close().catch(() => undefined);
    await registry.close().catch(() => undefined);
    await audit.flush().catch(() => undefined);
  }
  if (options.keepTemp !== true) {
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }

  const steps = live.steps;
  return {
    alias,
    ...(own !== undefined ? { address: own } : {}),
    marker,
    steps,
    leftovers,
    questions,
    ok: steps.filter((s) => s.status === 'ok').length,
    failed: steps.filter((s) => s.status === 'FAILED').length,
    skipped: steps.filter((s) => s.status === 'skipped').length,
    aborted: options.signal?.aborted === true,
    ...(options.keepTemp === true ? { tempDir } : {}),
  };
}

/* ---------------------------------------------------------------------- main */

const USAGE = `Usage: npx tsx scripts/live-tools.ts [--config <path>] [--only <groups>] [--keep-temp] [alias]

Plays the MCP tools through once against a real iCloud account, on objects it
creates itself (name with icloud-mcp-test-<8 hex>) and deletes at the end. Mail
goes only to the account's own address. The output holds counts, never content.

Options:
  --config <path>   settings file
  --only <groups>   comma separated: ${GROUPS.join(', ')} (default: all)
  --keep-temp       keep the temporary directory with the audit log
  -h, --help        show this help
`;

export async function main(argv: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        config: { type: 'string' },
        only: { type: 'string' },
        'keep-temp': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch (err) {
    process.stderr.write(`${printable(scrubErrorMessage(err), 200)}\n\n${USAGE}`);
    return 2;
  }
  if (parsed.values.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (parsed.positionals.length > 1) {
    process.stderr.write(USAGE);
    return 2;
  }
  let only: Group[] | undefined;
  if (parsed.values.only !== undefined) {
    const names = parsed.values.only.split(',').map((s) => s.trim());
    const unknown = names.filter((n) => !(GROUPS as readonly string[]).includes(n));
    if (unknown.length > 0 || names.length === 0) {
      process.stderr.write(`unknown group: ${printable(unknown.join(', '), 100)}\n\n${USAGE}`);
      return 2;
    }
    only = names as Group[];
  }

  const controller = new AbortController();
  let interrupts = 0;
  const onInterrupt = (): void => {
    interrupts++;
    if (interrupts > 1) {
      process.stderr.write('\nsecond interrupt, no further cleanup\n');
      process.exit(130);
    }
    process.stderr.write('\nInterrupted, cleaning up (Ctrl+C again exits at once)\n');
    controller.abort();
  };
  process.on('SIGINT', onInterrupt);
  process.on('SIGTERM', onInterrupt);
  try {
    const report = await liveTools({
      ...(parsed.values.config !== undefined ? { configPath: parsed.values.config } : {}),
      ...(parsed.positionals[0] !== undefined ? { alias: parsed.positionals[0] } : {}),
      ...(only ? { only } : {}),
      keepTemp: parsed.values['keep-temp'] === true,
      signal: controller.signal,
    });
    process.stdout.write(`\n${formatSummary(report)}\n`);
    if (report.tempDir) process.stdout.write(`Audit log and state: ${report.tempDir}\n`);
    return exitCodeOf(report);
  } catch (err) {
    process.stderr.write(`live tools failed: ${printable(scrubErrorMessage(err), 300)}\n`);
    return 1;
  } finally {
    process.off('SIGINT', onInterrupt);
    process.off('SIGTERM', onInterrupt);
  }
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(path.resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
