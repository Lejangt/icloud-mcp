import { extractAddress } from '../policy/glob.js';
import { displayIdentifier, displayText } from '../safety/display.js';
import { ConfirmRefusal, cutMiddle, MAX_OUTBOUND_BODY_CHARS, textPart } from '../server/confirm.js';
import type { ToolContext } from '../server/registry.js';

/*
 * Helpers for confirmTarget: short, concrete descriptions of what a call
 * affects, shown to the user in the confirmation question. Values are
 * quoted with JSON escaping and hidden or misleading characters are shown as
 * \uXXXX (src/safety/display.ts), so a crafted value cannot add lines or
 * reorder text in the question. Free text goes through quoteText(), names of
 * a target (addresses, files, links, ids) through the stricter quote(), which
 * is also right when in doubt. Values the call acts on (recipients, subject, body,
 * attachment names) are shown in full: a model that follows injected
 * instructions could put its payload into a part that is left out, so a
 * question that would get too long is refused (maxTargetChars in
 * src/server/confirm.ts) instead of cut. Only descriptive values read from
 * iCloud (a calendar name, the old value of a field) pass a `max` and are
 * cut in the middle. A mail
 * body is the one exception to the single line: bodyPart() keeps its line
 * breaks, the question shows it at its end with every line prefixed.
 */

/**
 * An address, file name, link, id or fixed value in double quotes, JSON
 * escaped, with everything but ASCII and accented Latin letters as \uXXXX.
 * Shown in full unless `max` is given, then longer values lose their
 * middle. Never pass `max` for a value the call acts on.
 */
export function quote(value: string, max?: number): string {
  return displayIdentifier(JSON.stringify(max === undefined ? value : cutMiddle(value, max)));
}

/**
 * Free text (a subject, title, note or the name of a person or calendar) in
 * double quotes like quote(), but readable in every script.
 */
export function quoteText(value: string, max?: number): string {
  return displayText(JSON.stringify(max === undefined ? value : cutMiddle(value, max)));
}

/**
 * A JSON rendering of a list or object, escaped like quote() because it can
 * hold addresses and links. Shown in full unless `max` is given. Never pass
 * `max` for a value the call acts on.
 */
export function jsonText(value: unknown, max?: number): string {
  const text = displayIdentifier(JSON.stringify(value) ?? 'null');
  return max === undefined ? text : cutMiddle(text, max);
}

/**
 * A mail body for an outbound question, quoted in full. Throws
 * ConfirmRefusal when the escaped body is longer than
 * MAX_OUTBOUND_BODY_CHARS, so the call is refused instead of asked
 * (docs/architecture.md, item 5).
 */
export function quoteBody(body: string): string {
  const quoted = quoteText(body);
  if (quoted.length > MAX_OUTBOUND_BODY_CHARS) {
    throw new ConfirmRefusal(
      `The message body has ${quoted.length} characters in the confirmation question, at most ` +
        `${MAX_OUTBOUND_BODY_CHARS} are shown and nothing is cut. Nothing was sent. Shorten the body, ` +
        'or send the message from the Mail app.',
    );
  }
  return quoted;
}

/**
 * A mail body for a confirmation question, with its line breaks, shown in
 * full at the end of the question with every line behind `| `
 * (src/server/confirm.ts, textPart). Throws ConfirmRefusal when the escaped
 * body is longer than MAX_OUTBOUND_BODY_CHARS.
 */
export function bodyPart(body: string): string {
  return textPart('body', body);
}

/* ------------------------------------------------- old and new values */

/** Longest old value next to the new one. It is descriptive, the new one is what the call writes. */
const OLD_VALUE_CHARS = 300;

/** A named value of an event, reminder or contact in a question. */
export interface Field {
  /** Fields that can occur several times (attendees, addresses) share a label. */
  label: string;
  /** Escaped and in full. */
  shown: string;
  /** The same as an old value: escaped after a long one lost its middle. */
  old: string;
  /** The text as it is, for a long one that may stand at the end of the question. */
  long?: string;
}

export function textField(label: string, value: string): Field {
  return { label, shown: quoteText(value), old: quoteText(value, OLD_VALUE_CHARS) };
}

/** Text of several lines, such as notes. */
export function longField(label: string, value: string): Field {
  return { ...textField(label, value), long: value };
}

/** A link, date, address or fixed value, see quote(). */
export function valueField(label: string, value: string): Field {
  return { label, shown: quote(value), old: quote(value, OLD_VALUE_CHARS) };
}

/** Text that is escaped already or holds no foreign part. */
export function plainField(label: string, shown: string): Field {
  return { label, shown, old: shown };
}

/**
 * Every field on a line of its own, in full. The last long text becomes the
 * text part of the question unless `inline` is set (a question has one).
 */
export function fieldLines(fields: readonly Field[], inline = false): string {
  const part = inline ? undefined : fields.findLast((f) => f.long !== undefined);
  return fields
    .map((f) => `  ${f === part ? textPart(f.label, f.long!) : `${f.label} ${f.shown}`}`)
    .join('\n');
}

function byLabel(fields: readonly Field[]): Map<string, Field[]> {
  const out = new Map<string, Field[]>();
  for (const f of fields) out.set(f.label, [...(out.get(f.label) ?? []), f]);
  return out;
}

/** What changeLines answers when no field differs. */
export const NO_FIELD_CHANGES = '  no field that can be shown changes';

/**
 * The fields that differ, each with its old and its new value. Compared are
 * the objects before and after the change, not the arguments of the call,
 * so a field that changes along with another one is shown as well. With
 * `oldOnly` the new values are left out, for a question that shows the
 * whole new object anyway.
 */
export function changeLines(
  before: readonly Field[],
  after: readonly Field[],
  options: { oldOnly?: boolean } = {},
): string {
  const old = byLabel(before);
  const now = byLabel(after);
  const lines: string[] = [];
  let part: string | undefined;
  const full = (list: readonly Field[] | undefined) => (list ?? []).map((f) => f.shown).join(', ');
  for (const label of new Set([...now.keys(), ...old.keys()])) {
    const was = old.get(label);
    const is = now.get(label);
    if (full(was) === full(is)) continue;
    const wasText = was ? was.map((f) => f.old).join(', ') : '(none)';
    if (options.oldOnly) {
      lines.push(`  ${label} was ${wasText}`);
      continue;
    }
    const long = is?.length === 1 ? is[0]!.long : undefined;
    let isText = is ? full(is) : '(removed)';
    if (long !== undefined && part === undefined) {
      part = textPart(`new ${label}`, long);
      isText = part;
    }
    lines.push(`  ${label}: ${wasText} -> ${isText}`);
  }
  return lines.length > 0 ? lines.join('\n') : NO_FIELD_CHANGES;
}

/** How long describeRecipients waits for the contacts lookup before it marks every address. */
export const CONTACTS_LOOKUP_TIMEOUT_MS = 10_000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Recipients for a confirmation question, one per line, each quoted in full
 * as the normalized addr-spec that is checked against `mail.recipients` and
 * used for sending (lower case, domain in punycode), so a display name or a
 * look-alike notation cannot disguise the address. Duplicates are shown once.
 * A value that is not a plain address is shown as given and marked.
 *
 * With `safety.outbound.flagUnknownRecipients` every address that is not an
 * email of a contact of the account is marked, because an injected
 * instruction typically sends to an address the user has never written to.
 * A failed or slow contacts lookup marks every address instead of hiding
 * the problem. Contacts this client created or changed do not count
 * (src/safety/session.ts, UntrustedMark), an injected instruction could
 * have added the address it wants to send to.
 */
export async function describeRecipients(ctx: ToolContext, addresses: string[]): Promise<string> {
  const entries: Array<{ shown: string; address?: string }> = [];
  const seen = new Set<string>();
  for (const raw of addresses) {
    const address = extractAddress(raw);
    if (address === undefined) {
      entries.push({ shown: raw });
      continue;
    }
    if (seen.has(address)) continue;
    seen.add(address);
    entries.push({ shown: address, address });
  }
  if (entries.length === 0) return '  (none)';

  const valid = [...seen];
  let known: Set<string> | undefined;
  let lookupFailed = false;
  if (ctx.settings.safety.outbound.flagUnknownRecipients && valid.length > 0) {
    try {
      const found = await withTimeout(
        (async () =>
          (await ctx.account.carddav()).knownAddresses(
            valid,
            ctx.session.writtenContacts(ctx.account.alias),
          ))(),
        CONTACTS_LOOKUP_TIMEOUT_MS,
      );
      known = new Set(
        [...found].map((a) => extractAddress(a)).filter((a): a is string => a !== undefined),
      );
    } catch {
      lookupFailed = true;
    }
  }

  return entries
    .map(({ shown, address }) => {
      const note =
        address === undefined
          ? ' (not a valid address)'
          : lookupFailed
            ? ' (contacts lookup failed)'
            : known !== undefined && !known.has(address)
              ? ' (not in contacts)'
              : '';
      return `  ${quote(shown)}${note}`;
    })
    .join('\n');
}
