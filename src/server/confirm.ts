import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  CLIENT_CAPABILITIES_META_KEY,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  PROTOCOL_VERSION_META_KEY,
  type ClientCapabilities,
  type InputRequiredResult,
  type RequestStateCodec,
  type ServerContext,
} from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { ConfirmMode } from '../config/types.js';
import { displayText, printableAscii } from '../safety/display.js';
import type { ApprovalAccess } from './approvals.js';

/**
 * Confirmation of destructive tools through MCP elicitation.
 *
 * SDK v2 serves two protocol eras with one handler: a tool callback returns
 * `inputRequired(...)` to ask the client for input and is called again with
 * the answer in `ctx.mcpReq.inputResponses`. On 2026-07-28 connections the
 * client fulfils the request itself, on 2025-era connections (most stdio
 * clients today) the SDK shim sends a real `elicitation/create` request and
 * re-enters the handler. That is why this module returns a decision for the
 * tool callback to act on instead of awaiting `ctx.mcpReq.elicitInput`.
 *
 * A confirmation is bound to the exact call it was asked for. The question
 * carries a `requestState` that holds a binding over tool name, account and the
 * canonical arguments, keyed with a random per-process secret, and the state
 * itself is sealed with the SDK's HMAC codec (also keyed per process). An
 * answer is only accepted when the echoed state verifies and its binding
 * matches the arguments of the call that carries the answer, so an answer
 * cannot be replayed for other arguments, and an answer that was never asked
 * for (no state) is ignored. The arguments are those returned by the tool's
 * `prepare`, which runs again in the answering call, so state pinned there
 * (the ETag of an event or contact) is covered by the binding as well.
 *
 * The state (and an approval on the page) also carries a digest of the
 * question. The server builds the question again before it acts on the answer
 * and refuses when it reads differently, so an answer never counts for
 * something the user did not see, also where no argument pins the state.
 *
 * Every state carries a random nonce and is good for one answer: the first
 * answer that matches its binding uses it up, the nonce is remembered until
 * the state expires, and a second call with the same state and answer is
 * refused. Without it a client (or anything able to repeat its requests)
 * could send the same confirmed mail again for as long as the state lives.
 *
 * On 2026-07-28 connections clients show the question as one paragraph of at
 * most MAX_FORM_MESSAGE_CHARS characters and may cut the rest, so a longer
 * one is not asked there. That case, and a client without form elicitation,
 * goes to the approval page of the OAuth server when there is one
 * (src/server/approvals.ts). With a page, sessions of the 2025 era over HTTP
 * always go there, see usableCapabilities.
 */

/**
 * What the server does with a call that may need a confirmation. `via` and
 * `why` feed the `confirmation` field of the audit record.
 */
export type ConfirmDecision =
  /** `shown` with `accepted`: the digest of the question the user answered, the caller compares it. */
  | { kind: 'proceed'; via: 'not-needed' | 'accepted' | 'unavailable'; shown?: string | undefined }
  | { kind: 'ask'; result: InputRequiredResult }
  /** The caller creates an approval for the page and hands its link to the client. */
  | { kind: 'page' }
  | {
      kind: 'refuse';
      message: string;
      why: 'declined' | 'refused' | 'unavailable' | 'pending';
    };

/**
 * Destructive calls delete data or open it to others, outbound calls send
 * something to other people, a change does neither, and a read changes
 * nothing (it asks only when the settings file says so).
 */
export type ConfirmKind = 'destructive' | 'outbound' | 'change' | 'read';

export interface ConfirmRequest {
  mode: ConfirmMode;
  /** Default destructive. */
  kind?: ConfirmKind;
  /** ToolDef.reversible: a destructive question does not say that the call cannot be undone. */
  reversible?: boolean;
  tool: string;
  account: string;
  /** What the call affects, for example the recipients, subject and body of a message. */
  target?: string;
  /** The entry of the settings file that makes the call ask, default the global switch of the kind. */
  setting?: string;
  /** What the user can change so that the call runs without a question. */
  remedy?: string;
  /**
   * Refusal text when the mode needs a question and the client cannot ask.
   * Replaces the generic text, used for outbound calls after untrusted content.
   */
  unavailableMessage?: string;
  /** Capabilities the client declared, undefined when unknown. */
  capabilities: ClientCapabilities | undefined;
  /** The call came over protocol 2026-07-28, see MAX_FORM_MESSAGE_CHARS. */
  modern?: boolean;
  /** The approval page for this principal, undefined when there is none. */
  page?: ApprovalAccess | undefined;
  inputResponses: Record<string, unknown> | undefined;
  /** Binding of this call (confirmBinding of tool, account and arguments). */
  binding: string;
  /** Verified requestState payload echoed by the client, undefined when none was sent. */
  echoedState: unknown;
  /** Sealed requestState to attach when asking, carries `binding`. */
  newState: string;
  /** ConfirmBinder.consume of the server: uses up the echoed state. */
  consume(state: ConfirmState): ConsumeResult;
}

/** Payload of the confirmation requestState. */
export interface ConfirmState {
  v: 1;
  binding: string;
  /** Random, makes the state single use (ConfirmBinder.consume). */
  nonce: string;
  /** ConfirmBinder.digest of the question. */
  shown?: string;
}

/** `used`: the state answered a call before. `full`: too many live states were used to track another. */
export type ConsumeResult = 'ok' | 'used' | 'full';

const CONFIRM_KEY = 'confirm';
const PAGE_KEY = 'approve';
/** Longest question on a 2026-07-28 connection, clients may cut a longer one. */
export const MAX_FORM_MESSAGE_CHARS = 4000;
/** A question older than this is no longer accepted as an answer. */
const STATE_TTL_SECONDS = 600;
/**
 * Most used nonces remembered at once. Each is kept for STATE_TTL_SECONDS,
 * so this allows about 16 confirmed calls per second over ten minutes. When
 * it is full the answer is refused rather than a nonce forgotten early,
 * which would let its state be used again.
 */
export const MAX_USED_NONCES = 10_000;

/**
 * One choice with the yes preselected, so that the accept button of the client
 * is enough. A checkbox would need a second tap, and a client that fills the
 * form from an approve button of its own finds no option to pick for a
 * boolean and leaves it out. Such a client looks for an option value like
 * `allow` and may ignore the default, so the values are part of the contract.
 * Written as the JSON Schema that goes over the wire, because the
 * specification names options with a title only as `oneOf` with `const`.
 */
const DECISION_FORM = {
  type: 'object' as const,
  properties: {
    decision: {
      type: 'string' as const,
      title: 'Decision',
      description: 'Allow runs this call once. Deny stops it, nothing is changed or sent.',
      oneOf: [
        { const: 'allow', title: 'Allow' },
        { const: 'deny', title: 'Deny' },
      ],
      default: 'allow',
    },
  },
  required: ['decision'],
};

/** The only content that counts as yes. The default is never filled in here, a missing decision is a no. */
const allowedContent = z.object({ decision: z.literal('allow') });

/** Form mode is supported when declared, a bare `elicitation: {}` counts as form (older clients). */
export function supportsFormElicitation(caps: ClientCapabilities | undefined): boolean {
  const elicitation = caps?.elicitation;
  if (!elicitation) return false;
  return elicitation.form !== undefined || elicitation.url === undefined;
}

/** The link of an approval as an elicitation, undefined when the client does not declare URL mode. */
export function askWithLink(
  caps: ClientCapabilities | undefined,
  message: string,
  url: string,
): InputRequiredResult | undefined {
  if (caps?.elicitation?.url === undefined) return undefined;
  return inputRequired({
    inputRequests: { [PAGE_KEY]: inputRequired.elicitUrl({ message, url }) },
  });
}

/**
 * Longest target text, after escaping, that a confirmation question of a
 * destructive call carries. Values the call acts on are never cut in a
 * question, because a model that follows injected instructions could place
 * its payload in the part left out. A target longer than this is refused
 * instead of shown.
 */
export const MAX_TARGET_CHARS = 5000;

/**
 * Longest mail body, after escaping, that an outbound question shows
 * (docs/architecture.md, item 5: a longer body is refused instead of asked).
 */
export const MAX_OUTBOUND_BODY_CHARS = 20000;

/**
 * Longest target text of an outbound question: the body plus room for
 * sender, recipients (safety.outbound.maxRecipients, 20 by default),
 * subject and attachment names.
 */
export const MAX_OUTBOUND_TARGET_CHARS = MAX_OUTBOUND_BODY_CHARS + 12000;

/**
 * Longest target text on the approval page of a call that sends nothing: a
 * list of 100 messages or the contacts of an import, which the page shows
 * line by line. The largest there is.
 */
export const MAX_PAGE_TARGET_CHARS = 100_000;

/** The longest target text a question of this kind shows in a form. */
export function maxTargetChars(kind: ConfirmKind | undefined): number {
  return kind === undefined || kind === 'destructive'
    ? MAX_TARGET_CHARS
    : MAX_OUTBOUND_TARGET_CHARS;
}

/**
 * Thrown by a confirmTarget to refuse the call instead of asking, for example
 * when the values it would have to show are too long to read, or when what it
 * read from iCloud is no longer what the call would act on.
 */
export class ConfirmRefusal extends Error {
  override name = 'ConfirmRefusal';
}

/**
 * `text` when it fits, otherwise its start and its end with the number of
 * characters left out in between, so the end of a long value stays visible.
 * Only for descriptive values read from iCloud (a calendar name, a contact
 * name), never for a value the call acts on.
 */
export function cutMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const tail = Math.floor(max / 2);
  const head = max - tail;
  return `${text.slice(0, head)}...[${text.length - max} characters omitted]...${text.slice(text.length - tail)}`;
}

/*
 * The text part of a question: a mail body is shown with its line breaks
 * at the end of the question, after "Run it?", every line behind a fixed
 * prefix. Everything else keeps only the line breaks the tool put between
 * its lines (escapeLines), every other line break and every hidden or
 * misleading character is escaped (src/safety/display.ts), so the text
 * cannot pose as a line of the question (sender,
 * recipients, subject, attachments, the people who see a calendar): each of
 * its lines starts with the prefix. The part is delimited by a random marker
 * of this process, a value that was not passed through textPart() cannot
 * contain it and so cannot add a text part.
 */
const TEXT_MARK = `\u0000${randomBytes(16).toString('hex')}\u0000`;
/** Starts every line of the text part of a question. */
export const TEXT_LINE_PREFIX = '| ';

/**
 * displayText for each line of a text the tool composed: the line breaks
 * between its lines stay, everything hidden or misleading is escaped.
 * Values from iCloud and from the agent are quoted with JSON escaping before
 * they are put into such a text (src/tools/targets.ts, quote and quoteText),
 * so they hold no line break and cannot start a line of their own.
 */
function escapeLines(text: string): string {
  // Too long for any question, the call is refused: no need to look at every character.
  const show = text.length > MAX_PAGE_TARGET_CHARS ? printableAscii : displayText;
  return text.split('\n').map(show).join('\n');
}

function textLines(text: string): string[] {
  // A CR LF pair is one line break, as in the sent message. Other control characters stay escaped.
  return text.split(/\r?\n/).map(displayText);
}

/** Characters of the text part as counted against MAX_OUTBOUND_BODY_CHARS: escaped, without prefixes. */
function textLength(lines: readonly string[]): number {
  return lines.reduce((n, line) => n + line.length, 0) + Math.max(0, lines.length - 1);
}

/**
 * `text` as the text part of a confirmation target, for the body of a
 * message. The target names it as `<label> below`, the question shows it at
 * its end. At most one per target. Throws ConfirmRefusal when the escaped
 * text is longer than MAX_OUTBOUND_BODY_CHARS, a longer text is refused
 * instead of cut.
 */
export function textPart(label: string, text: string): string {
  // Escaping only adds characters, a text that is too long as it is needs none.
  const raw = textLength(text.split(/\r?\n/));
  const lines = raw > MAX_OUTBOUND_BODY_CHARS ? [] : textLines(text);
  const length = Math.max(raw, textLength(lines));
  if (length > MAX_OUTBOUND_BODY_CHARS) {
    throw new ConfirmRefusal(
      `The ${printableAscii(label)} has ${length} characters in the confirmation question, at most ` +
        `${MAX_OUTBOUND_BODY_CHARS} are shown and nothing is cut. Nothing was sent. Shorten it, ` +
        'or send the message from the Mail app.',
    );
  }
  return `${TEXT_MARK}${label}${TEXT_MARK}${lines.join('\n')}${TEXT_MARK}`;
}

/**
 * The lines of a target, its text part when it has one, and the length
 * that is limited. The lines keep the line breaks the tool put between
 * them (escapeLines).
 */
function renderTarget(target: string): { line: string; text?: string; length: number } {
  const parts = target.split(TEXT_MARK);
  if (parts.length === 1) {
    const line = escapeLines(target);
    return { line, length: line.length };
  }
  if (parts.length !== 4) throw new Error('A confirmation target has at most one text part.');
  const [head, label, body, tail] = parts as [string, string, string, string];
  const line = escapeLines(`${head}${label} below${tail}`);
  // Escaping again changes nothing, the lines come from textPart().
  const lines = body.split('\n').map(displayText);
  const shownLabel = printableAscii(label);
  const text = [
    `${shownLabel.charAt(0).toUpperCase()}${shownLabel.slice(1)}, every line starts with "${TEXT_LINE_PREFIX}":`,
    ...lines.map((l) => `${TEXT_LINE_PREFIX}${l}`),
  ].join('\n');
  return { line, text, length: line.length + textLength(lines) };
}

const QUESTION: Record<ConfirmKind, [what: string, effect: string]> = {
  outbound: ['Confirm outbound action', ' This sends data to other people and cannot be undone.'],
  destructive: ['Confirm destructive operation', ' This cannot be undone.'],
  change: ['Confirm change', ''],
  read: ['Confirm read access', ' The client gets the result.'],
};

export function confirmMessage(
  req: Pick<ConfirmRequest, 'tool' | 'account' | 'target' | 'kind' | 'reversible'>,
): string {
  const rendered = req.target ? renderTarget(req.target) : undefined;
  const target = rendered ? `, target: ${rendered.line}` : '';
  const tool = printableAscii(req.tool);
  const account = printableAscii(req.account);
  // The target is escaped line by line already, every other part is printable ASCII.
  const kind = req.kind ?? 'destructive';
  const [what, final] = QUESTION[kind];
  const effect = kind === 'destructive' && req.reversible === true ? '' : final;
  const question = `${what}: ${tool} on account "${account}"${target}.${effect} Run it?`;
  return rendered?.text !== undefined ? `${question}\n\n${rendered.text}` : question;
}

/** The question as one paragraph, the way 2026-07-28 clients show it. Values hold no line breaks of their own. */
function oneParagraph(message: string): string {
  return message.replace(/\n+ */g, ' ');
}

/** What the approval page shows of a target, the same escaped text as in a question. */
export function approvalContent(target: string | undefined): { summary?: string; text?: string } {
  if (target === undefined) return {};
  const { line, text } = renderTarget(target);
  return { summary: line, ...(text !== undefined ? { text } : {}) };
}

/** JSON with sorted object keys and without undefined values, so equal arguments give equal text. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonical(value)) ?? 'null';
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((v) => (v === undefined ? null : canonical(v)));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = canonical(v);
    }
    return out;
  }
  return value;
}

/**
 * Seals and binds confirmation state. One instance per server, both keys are
 * random per process, so state minted by another process never verifies.
 */
export interface ConfirmBinder {
  /**
   * HMAC-SHA256 over tool name, account alias, the canonical arguments
   * (without `account`) and, when given, `context`: what the framework
   * checked for the call besides its arguments, such as the recipients of
   * an outbound call, so an answer counts only while those stay the same.
   */
  binding(tool: string, account: string, args: Record<string, unknown>, context?: unknown): string;
  /** Digest of a question (confirmMessage), to tell whether it still reads the same. */
  digest(question: string): string;
  /** `shown` is the digest of the question the state goes out with. */
  mint(binding: string, shown?: string): Promise<string>;
  /** Pass as ServerOptions.requestState.verify. Throws on a bad, foreign or expired state. */
  verify(state: string, ctx: ServerContext): Promise<ConfirmState>;
  /** Marks a verified state as used. Answers `used` for a state used before. */
  consume(state: ConfirmState): ConsumeResult;
}

export function createConfirmBinder(now: () => number = Date.now): ConfirmBinder {
  const bindingKey = randomBytes(32);
  const codec: RequestStateCodec<ConfirmState> = createRequestStateCodec<ConfirmState>({
    key: randomBytes(32),
    ttlSeconds: STATE_TTL_SECONDS,
  });
  /*
   * Used nonce to the time it can be forgotten. A state expires at most
   * STATE_TTL_SECONDS after it was minted, so after the same time from its
   * use it can no longer verify. Entries are added in time order with the
   * same lifetime, so the oldest are at the front of the map.
   */
  const used = new Map<string, number>();
  function prune(t: number): void {
    for (const [nonce, until] of used) {
      if (until > t) break;
      used.delete(nonce);
    }
  }
  return {
    binding(tool, account, args, context) {
      const rest = { ...args };
      delete rest.account;
      const bound = ['icloud-mcp.confirm.v1', tool, account, rest];
      if (context !== undefined) bound.push({ context });
      return createHmac('sha256', bindingKey).update(canonicalJson(bound)).digest('base64url');
    },
    digest: (question) =>
      createHmac('sha256', bindingKey)
        .update(canonicalJson(['icloud-mcp.question.v1', question]))
        .digest('base64url'),
    mint: (binding, shown) =>
      codec.mint({
        v: 1,
        binding,
        nonce: randomBytes(16).toString('base64url'),
        ...(shown !== undefined ? { shown } : {}),
      }),
    verify: (state, ctx) => codec.verify(state, ctx),
    consume(state) {
      const t = now();
      prune(t);
      if (used.has(state.nonce)) return 'used';
      if (used.size >= MAX_USED_NONCES) return 'full';
      used.set(state.nonce, t + STATE_TTL_SECONDS * 1000);
      return 'ok';
    },
  };
}

function confirmState(state: unknown): ConfirmState | undefined {
  if (state === null || typeof state !== 'object') return undefined;
  const { v, binding, nonce, shown } = state as Partial<ConfirmState>;
  return v === 1 && typeof binding === 'string' && typeof nonce === 'string' && nonce.length > 0
    ? { v, binding, nonce, ...(typeof shown === 'string' ? { shown } : {}) }
    : undefined;
}

/** Whether the question the user answered reads like the one of the call that acts on it. */
export function sameQuestion(shown: string | undefined, now: string): boolean {
  return shown !== undefined && sameBinding(shown, now);
}

export function changedQuestion(tool: string, kind: ConfirmKind | undefined): string {
  return (
    `${tool}: what the user confirmed is no longer what the call would do, something it acts on changed ` +
    `since the question. ${kind === 'outbound' ? 'Nothing was sent' : 'Nothing was changed'}. The ` +
    'confirmation is used up. Call the tool again to ask the user about the current state.'
  );
}

function sameBinding(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function decideConfirmation(req: ConfirmRequest): ConfirmDecision {
  if (req.mode === 'never') return { kind: 'proceed', via: 'not-needed' };

  const form = supportsFormElicitation(req.capabilities);
  const { page } = req;
  const nothing = req.kind === 'outbound' ? 'Nothing was sent' : 'Nothing was changed';
  const answer = inputResponse(req.inputResponses, CONFIRM_KEY);
  // A form answer decides on its own, a decision on the page must not override a decline.
  const answered = form && answer.kind !== 'missing' && req.echoedState !== undefined;
  if (page && !answered) {
    const link = inputResponse(req.inputResponses, PAGE_KEY);
    if (link.kind === 'elicit' && link.action === 'decline') {
      page.withdraw(req.binding);
      return {
        kind: 'refuse',
        why: 'declined',
        message: `${req.tool} was not confirmed by the user. ${nothing}.`,
      };
    }
    const approval = page.take(req.binding);
    if (approval?.status === 'approved') {
      return { kind: 'proceed', via: 'accepted', shown: approval.shown };
    }
    if (approval?.status === 'denied') {
      return {
        kind: 'refuse',
        why: 'declined',
        message: `${req.tool} was denied by the user on the approval page. ${nothing}.`,
      };
    }
    if (approval) {
      return {
        kind: 'refuse',
        why: 'pending',
        message:
          `${req.tool} is not approved yet. ${nothing}. The user must open ${approval.url} and approve it ` +
          `until ${new Date(approval.expiresAt).toISOString()}. Call the tool again with exactly the same ` +
          'arguments only after the user says that it is approved.',
      };
    }
  }

  if (!form && !page) {
    // auto relies on the approval prompt of the client, always needs our own.
    if (req.mode === 'auto') return { kind: 'proceed', via: 'unavailable' };
    const outbound = req.kind === 'outbound';
    const global = outbound ? 'safety.outbound.confirm' : 'confirmDestructive';
    const setting = req.setting ?? `${global}: always`;
    const remedy = req.remedy ?? `set ${global} to auto or never in the settings file`;
    return {
      kind: 'refuse',
      why: 'unavailable',
      message:
        req.unavailableMessage ??
        `${req.tool} needs user confirmation (${setting}) but this MCP client cannot ask ` +
          `questions (no elicitation support). ${outbound ? 'Nothing was sent' : 'Nothing was changed'}. ` +
          (outbound ? 'The user can send it from the Mail or Calendar app, use' : 'Use') +
          ` a client with elicitation support, or the user can ${remedy}.`,
    };
  }

  if (req.target !== undefined) {
    const rendered = renderTarget(req.target);
    const length = rendered.length;
    // The text part has its own limit (textPart), a destructive question gets room for it as well.
    const inForm =
      maxTargetChars(req.kind) +
      (rendered.text !== undefined && req.kind !== 'outbound' ? MAX_OUTBOUND_BODY_CHARS : 0);
    const max = page && req.kind !== 'outbound' ? Math.max(inForm, MAX_PAGE_TARGET_CHARS) : inForm;
    if (length > max) {
      return {
        kind: 'refuse',
        why: 'refused',
        message:
          `${req.tool}: the confirmation question would show ${length} characters of arguments, at most ` +
          `${max} are shown and nothing is cut. Nothing was changed. Call it with fewer items or shorter values.`,
      };
    }
    if (page && length > inForm) return { kind: 'page' };
  }

  if (!form) return { kind: 'page' };
  const question = confirmMessage(req);
  const message = req.modern ? oneParagraph(question) : question;
  if (req.modern && message.length > MAX_FORM_MESSAGE_CHARS) {
    if (page) return { kind: 'page' };
    return {
      kind: 'refuse',
      why: 'refused',
      message:
        `${req.tool}: the confirmation question has ${message.length} characters, this client shows at ` +
        `most ${MAX_FORM_MESSAGE_CHARS} and nothing is cut. ${nothing}. Call it with fewer items or shorter values.`,
    };
  }

  const ask: ConfirmDecision = {
    kind: 'ask',
    result: inputRequired({
      inputRequests: {
        [CONFIRM_KEY]: inputRequired.elicit({
          message,
          requestedSchema: DECISION_FORM,
        }),
      },
      requestState: req.newState,
    }),
  };

  if (answer.kind === 'missing') return ask;
  // An answer without our state was never asked for in this flow: ignore it and ask.
  if (req.echoedState === undefined) return ask;
  const echoed = confirmState(req.echoedState);
  if (echoed === undefined || !sameBinding(echoed.binding, req.binding)) {
    return {
      kind: 'refuse',
      why: 'refused',
      message:
        `${req.tool}: the confirmation was given for a different call (tool, account or arguments differ, ` +
        'or the state the call was pinned to changed since the question). Nothing was changed. Call the ' +
        'tool again to be asked for the current arguments.',
    };
  }
  // Any answer uses the state up, also a decline, so it cannot be sent again as an accept.
  const use = req.consume(echoed);
  if (use !== 'ok') {
    return {
      kind: 'refuse',
      why: 'refused',
      message:
        use === 'used'
          ? `${req.tool}: this confirmation was already used for a call, an answer counts once. Nothing ` +
            'was changed. Call the tool again to be asked again.'
          : `${req.tool}: too many confirmations in the last ${STATE_TTL_SECONDS / 60} minutes. Nothing ` +
            'was changed. Try again later.',
    };
  }
  if (
    answer.kind === 'elicit' &&
    answer.action === 'accept' &&
    allowedContent.safeParse(answer.content).success
  ) {
    return { kind: 'proceed', via: 'accepted', shown: echoed.shown };
  }
  return {
    kind: 'refuse',
    why: 'declined',
    message: `${req.tool} was not confirmed by the user. Nothing was changed.`,
  };
}

/** Client capabilities of the current request, from the 2026 envelope or the initialize handshake. */
export function capabilitiesOf(
  ctx: ServerContext,
  fallback: () => ClientCapabilities | undefined,
): ClientCapabilities | undefined {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const fromEnvelope = envelope?.[CLIENT_CAPABILITIES_META_KEY] as ClientCapabilities | undefined;
  return fromEnvelope ?? fallback();
}

/**
 * The capabilities a confirmation may use. Claude shows neither forms nor
 * links on protocol 2025-11-25 and earlier, although it declares elicitation
 * there: the question stays unseen and the call hangs until it counts as
 * declined. So a session gets no elicitation while there is an approval page
 * and is answered like a client that cannot ask, with the link as text.
 * Without a page the form is the only way to ask, and it stays.
 */
export function usableCapabilities(
  declared: ClientCapabilities | undefined,
  call: { page: boolean; session: boolean },
): ClientCapabilities | undefined {
  if (!call.page || !call.session || declared?.elicitation === undefined) return declared;
  const rest = { ...declared };
  delete rest.elicitation;
  return rest;
}

/** Whether the call came over protocol 2026-07-28, which carries its version with every request. */
export function isModernCall(ctx: ServerContext): boolean {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  return envelope?.[PROTOCOL_VERSION_META_KEY] !== undefined;
}
