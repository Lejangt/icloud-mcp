import type { z } from 'zod';
import type { AuditTarget } from '../audit/audit.js';
import type { Settings } from '../config/types.js';
import type { AccountClients, AccountRegistry } from '../icloud/accounts.js';
import type { EffectivePolicy } from '../policy/policy.js';
import type { SafetySession } from '../safety/session.js';
import type { DownloadAccess } from './downloads/store.js';
import type { UploadAccess } from './uploads/store.js';

/*
 * SDK note for server.ts (@modelcontextprotocol/server 2.4):
 * registerTool(name, config, cb) takes `inputSchema` either as a zod object
 * (preferred, any StandardSchemaWithJSON) with cb(args, ctx), or as a plain
 * ZodRawShape, which is deprecated but still auto-wrapped with z.object().
 * Build `z.object({ ...def.input, account })` in server.ts and pass that
 * object, then call the handler with (args, ctx) after resolving the account.
 */

export type Access = 'read' | 'write' | 'destructive';

export type CategoryId = 'core' | 'calendar' | 'reminders' | 'contacts' | 'mail';

export interface CategoryInfo {
  id: CategoryId;
  title: string;
  description: string;
}

export const CATEGORIES: CategoryInfo[] = [
  {
    id: 'core',
    title: 'Core',
    description: 'Configured accounts, the effective policy and a connection check per account.',
  },
  {
    id: 'calendar',
    title: 'Calendar',
    description: 'Calendars and events over CalDAV, invitations and free/busy times.',
  },
  {
    id: 'reminders',
    title: 'Reminders',
    description: 'Reminder lists and reminders (VTODO over CalDAV).',
  },
  {
    id: 'contacts',
    title: 'Contacts',
    description: 'Contacts and contact groups over CardDAV.',
  },
  {
    id: 'mail',
    title: 'Mail',
    description: 'Mailboxes and messages over IMAP, drafts and sending over SMTP.',
  },
];

/** Arguments every handler receives: the tool input plus the account alias. */
export type ToolArgs<Shape extends z.ZodRawShape> = z.infer<z.ZodObject<Shape>> & {
  account?: string;
};

export interface ToolContext {
  /**
   * Clients of the account named by args.account (or the default account).
   * For tools with `local: true` any use throws.
   */
  account: AccountClients;
  accounts: AccountRegistry;
  settings: Settings;
  /** Effective policy of this call: settings restricted by the HTTP profile. */
  policy: EffectivePolicy;
  /** Per session safety state: untrusted content seen, outbound counters. */
  session: SafetySession;
  /**
   * Adds identifiers to the audit record of this call (calendar id, mailbox,
   * message id, recipient addresses, attachment names). Never pass free text
   * such as subjects, bodies, notes or search texts.
   */
  audit(fields: AuditTarget): void;
  signal: AbortSignal;
  /** Writes to stderr, never pass secrets. */
  log(message: string): void;
  /**
   * The level of every tool that changes something, `off` included, and of
   * every read that is not `allow`, for icloud_policy.
   */
  toolLevels?(): Record<string, string>;
  /**
   * Upload links of the principal of this session (src/server/uploads/).
   * Only over the HTTP transport with a public URL, undefined otherwise.
   */
  uploads?: UploadAccess;
  /** Download links for attachments of the principal (src/server/downloads/), like `uploads`. */
  downloads?: DownloadAccess;
}

/*
 * Declared through a method so its parameters stay bivariant like those of
 * the other hooks, otherwise ToolDef<Shape> would not fit in AnyToolDef.
 */
type OutboundFn<Shape extends z.ZodRawShape> = {
  decide(args: ToolArgs<Shape>, ctx: ToolContext): boolean | Promise<boolean>;
}['decide'];

type AlwaysConfirmFn<Shape extends z.ZodRawShape> = {
  decide(args: ToolArgs<Shape>): boolean | string;
}['decide'];

export interface ToolDef<Shape extends z.ZodRawShape = z.ZodRawShape> {
  /** snake_case with prefix icloud_ */
  name: string;
  category: CategoryId;
  title: string;
  /**
   * Written for an agent: what the tool does, when to use it, notable params.
   * Static text only: never put iCloud data (calendar or mailbox names,
   * contacts) here, because tool metadata reaches the model unmarked.
   */
  description: string;
  access: Access;
  /** The `account` argument is added by the framework. */
  input: Shape;
  /**
   * True for tools that never talk to iCloud (icloud_accounts_list). The
   * framework then adds no `account` argument, resolves no account (so a
   * broken secret store cannot break the tool) and passes a `ctx.account`
   * that throws when used.
   */
  local?: boolean;
  /**
   * True, or a function answering true, when the call sends something to
   * other people (mail, invitations, cancellations). Outbound calls are
   * confirmed per the level of the tool or `safety.outbound.confirm`, count against the outbound rate
   * limit and get `openWorldHint`. The function may read through ctx but must
   * not change anything, and should answer true when in doubt.
   */
  outbound?: boolean | OutboundFn<Shape>;
  /**
   * Every address an outbound call would send to (To, Cc, Bcc of mail,
   * attendees that iCloud would mail an invitation, update or cancellation).
   * Required for outbound tools (enforced by a test, and a call without it
   * is refused). Each entry must be a plain addr-spec, the exact address the
   * tool sends to: display names and lists in one string are refused, because
   * a string the framework reads one way and a mailer another way would get
   * around the check. The framework checks the list against
   * `mail.recipients` and `safety.outbound.maxRecipients` before anything is
   * asked or sent, so a tool does not repeat these checks, and records the
   * normalized addresses in the audit log. An empty list refuses the call,
   * an outbound call has to name someone. It may read through ctx (the
   * attendees of an existing event) but must not change anything.
   */
  recipients?(
    args: z.infer<z.ZodObject<Shape>> & { account?: string },
    ctx: ToolContext,
  ): string[] | Promise<string[]>;
  /**
   * The From address of an outbound call, when the tool lets the caller
   * choose it (mail). The framework checks it against the account's
   * `mail.senders` before anything is asked or sent and records it in the
   * audit log. Tools without it send as the account itself (invitations).
   * It must not change anything.
   */
  sender?(
    args: z.infer<z.ZodObject<Shape>> & { account?: string },
    ctx: ToolContext,
  ): string | Promise<string>;
  /**
   * True when the result contains third party content (mail, invitations,
   * shared calendars, contact notes). The framework wraps the result in the
   * untrusted data envelope and marks the session, which makes later
   * outbound calls ask the user.
   */
  untrusted?: boolean;
  /**
   * True for a tool with `access: 'read'` that writes files on the machine
   * of the server (icloud_attachment_save). The access stays `read`: it
   * changes nothing in iCloud, so read-only mode keeps it. Only the MCP
   * annotations change: readOnlyHint, idempotentHint and destructiveHint
   * are all false, so a client does not treat a call as free of effects or
   * safe to repeat (a repeated call writes another file).
   */
  writesLocalFiles?: boolean;
  /**
   * Runs before needsConfirmation, the confirmation and the handler, and
   * returns the arguments all of them use. It pins state that a decision
   * rests on into the arguments (an ETag read from iCloud), so the
   * confirmation binding covers it and the handler sends it. It runs again
   * in the call that carries the answer to a question, so a pinned value that
   * changed in between no longer matches the confirmed call and the call is
   * refused. It may read from iCloud through ctx but must not change
   * anything, and may only set arguments of the tool's own input. The
   * framework checks the result against the input schema with unknown keys
   * refused and the account unchanged.
   */
  prepare?(args: ToolArgs<Shape>, ctx: ToolContext): Promise<ToolArgs<Shape>>;
  /**
   * For tools that are not `destructive` as a whole but are for some
   * arguments. When this returns true `confirmDestructive` applies to the
   * call as well, unless the tool has a level of its own. Declaring it also sets destructiveHint. It
   * may read through ctx but must not change anything. A lookup that fails,
   * or a missing ctx, should answer true, so doubt leads to a question.
   */
  needsConfirmation?(args: ToolArgs<Shape>, ctx?: ToolContext): boolean | Promise<boolean>;
  /**
   * True, or a function answering true, for calls that run only after the
   * user confirmed them, whatever the level of the tool, `confirmDestructive`
   * and `safety.outbound.confirm` say: with `allow`, `auto` or `never`, and for a client
   * that cannot ask, the call is refused instead of run. For changes that
   * open data to others for good (sharing or publishing a calendar), or
   * would touch what the user wrote (a draft changed in the Mail app). A
   * text counts as true and is the reason a refusal gives, only an explicit
   * false lets the call run without the question. The function
   * sees the prepared arguments, so prepare can look at iCloud for it. A
   * function that fails counts as true. Needs confirmTarget and sets
   * destructiveHint.
   */
  alwaysConfirm?: boolean | AlwaysConfirmFn<Shape>;
  /**
   * True for a tool that asks through needsConfirmation or alwaysConfirm
   * although the user can undo every call of it: it only stores something
   * new or moves something to the trash. Its question then does not say that
   * the call cannot be undone. Nothing else changes, it asks exactly as
   * before. Leave it out when in doubt. Refused at registration for a
   * `destructive` or outbound tool.
   */
  reversible?: true;
  /**
   * Concrete description of what the call affects, used in the confirmation
   * message, for example `event "Dentist" in calendar "Family"` or the
   * recipients, subject and body of a message. Required for every tool that
   * is not a read (enforced by a test), each can stand on `ask`. A read
   * without one is asked about with its arguments. For a change of something
   * that exists it names the old and the new value of each field
   * (changeLines in src/tools/targets.ts). Values the call acts on are shown
   * in full, never cut, a question longer than maxTargetChars is refused.
   * It runs the checks of the handler first, so nobody is asked about a call
   * that is refused anyway. Throw
   * ConfirmRefusal to refuse the call instead of asking. Keep it free of
   * secrets.
   */
  confirmTarget?(args: ToolArgs<Shape>, ctx: ToolContext): string | Promise<string>;
  /**
   * Does the work. For outbound calls the framework takes one slot of the
   * outbound rate limit right before the handler runs. A failure keeps the
   * slot, because the message or invitation may have left already. Only an
   * error marked with markNotSent (src/icloud/errors.ts) or a ConfirmRefusal
   * gives it back: throw `markNotSent(err)` when nothing was sent, for
   * example a refused attachment or a failed connect before the first
   * byte. A plain PolicyError keeps the slot.
   *
   * For tools with `untrusted: true` attach findings about an item (hidden
   * HTML, alternativeMismatch, style sheet warnings) with withToolSafety
   * (src/safety/untrusted.ts), never with a `_safety` key: such a key is
   * treated as content. They can return one image with withToolImage
   * (src/server/images.ts).
   *
   * Method syntax keeps parameters bivariant so ToolDef<Shape> fits in AnyToolDef.
   */
  handler(args: ToolArgs<Shape>, ctx: ToolContext): Promise<unknown>;
}

export type AnyToolDef = ToolDef<z.ZodRawShape>;

export function defineTool<Shape extends z.ZodRawShape>(def: ToolDef<Shape>): ToolDef<Shape> {
  return def;
}

/** True when the tool is outbound for at least some arguments. */
export function mayBeOutbound(def: AnyToolDef): boolean {
  return def.outbound !== undefined && def.outbound !== false;
}

/**
 * Declarations the framework refuses at registration: an outbound tool must
 * not have access read (it would be offered in read-only mode and announced
 * with readOnlyHint), and must not be local (local tools skip the account
 * and with it every outbound check). A tool that always asks needs a
 * confirmTarget, the question would not say what it is about. A tool that
 * deletes or sends cannot be declared reversible. Returns one message per
 * problem.
 */
export function toolDefinitionProblems(def: AnyToolDef): string[] {
  const problems: string[] = [];
  if (mayBeOutbound(def)) {
    if (def.access === 'read') {
      problems.push(
        `${def.name}: an outbound tool must have access write or destructive, not read`,
      );
    }
    if (def.local === true) problems.push(`${def.name}: an outbound tool cannot be local`);
  }
  if (def.alwaysConfirm !== undefined && def.confirmTarget === undefined) {
    problems.push(`${def.name}: alwaysConfirm needs a confirmTarget`);
  }
  if (def.reversible !== undefined && (def.access !== 'write' || mayBeOutbound(def))) {
    problems.push(`${def.name}: only a write tool that is not outbound can be reversible`);
  }
  return problems;
}

/** Throws when any tool is declared in a way toolDefinitionProblems refuses. */
export function assertToolDefinitions(tools: readonly AnyToolDef[]): void {
  const problems = tools.flatMap(toolDefinitionProblems);
  if (problems.length > 0) throw new Error(`Invalid tool definitions: ${problems.join(', ')}`);
}
