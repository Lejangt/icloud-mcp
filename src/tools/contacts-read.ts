import { z } from 'zod';
import { SYNC_TOKEN_MAX, isSyncToken } from '../icloud/carddav.js';
import { ICloudError } from '../icloud/errors.js';
import { isValidTimeZone, localFields } from '../icloud/timezone.js';
import {
  describeContact,
  isGroup,
  parseVCard,
  serializeVCard,
  type ContactData,
  type ParsedCard,
} from '../icloud/vcard.js';
import { extractAddress } from '../policy/glob.js';
import { defineTool, type AnyToolDef, type ToolContext } from '../server/registry.js';
import { loadBook, type Book } from './contacts.js';
import { checkId, idArg, itemLimit } from './dav-common.js';

/*
 * Read only tools on top of the contact book: export, upcoming birthdays,
 * likely duplicates and changes since a sync token. Every field of a
 * contact can be written by other people, so all of them are untrusted.
 * Groups (X-ADDRESSBOOKSERVER-KIND:group) are cards of the same address
 * book but not contacts, loadBook keeps them apart.
 */

function invalid(message: string): ICloudError {
  return new ICloudError(message, { service: 'carddav', code: 'invalid' });
}

/** Upper bound for the contacts one call looks at, so a huge book cannot hold a call. */
const MAX_CONTACTS = 20_000;
/** Upper bound for the emails and phones of one contact that are compared. */
const MAX_VALUES_PER_CONTACT = 50;
const MAX_EXPORT_IDS = 1000;
const MAX_DUPLICATE_GROUPS = 100;
const MAX_GROUP_MEMBERS = 50;
const DAY_MS = 86_400_000;

type Entry = Book['contacts'][number];

/** The contacts of the book up to MAX_CONTACTS, with the number left out. */
function scanned(book: Book): { entries: Entry[]; skipped: number } {
  const entries = book.contacts.slice(0, MAX_CONTACTS);
  return { entries, skipped: book.contacts.length - entries.length };
}

/** Checks the abort signal every so often inside a loop over contacts. */
function checkAbort(ctx: ToolContext, index: number): void {
  if (index % 200 === 0) ctx.signal.throwIfAborted();
}

const contactId = idArg('Contact id from icloud_contact_list or icloud_contact_search.');

/* ------------------------------------------------------------- export */

/** The card as vCard text without PHOTO lines, which hold large data or a URL that needs a login. */
function cardWithoutPhoto(entry: Entry): { text: string; hadPhoto: boolean } {
  const props = entry.parsed.props.filter((p) => p.name !== 'PHOTO');
  return {
    text: serializeVCard({ props }),
    hadPhoto: props.length !== entry.parsed.props.length,
  };
}

/** Length of a text inside the JSON result, where line breaks and quotes are escaped. */
function jsonLength(text: string): number {
  return JSON.stringify(text).length - 2;
}

/** Room for the vCards inside limits.maxOutputChars, the rest is for the other fields and escaping. */
function exportBudget(ctx: ToolContext): number {
  return Math.max(500, Math.floor(ctx.settings.limits.maxOutputChars * 0.8) - 1500);
}

/* ----------------------------------------------------------- birthdays */

const isLeap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
/** Days of a month, February counted with 29 so a birthday on the 29th is valid. */
const LONGEST_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

interface Birthday {
  year?: number;
  month: number;
  day: number;
}

/** ContactData.birthday is `YYYY-MM-DD` or `--MM-DD`, anything else or an impossible date is undefined. */
function parseBirthday(value: string): Birthday | undefined {
  const m = /^(?:(\d{4})-|--)(\d{2})-(\d{2})$/.exec(value);
  if (!m) return undefined;
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > LONGEST_MONTH[month - 1]!) return undefined;
  const year = m[1] === undefined ? undefined : Number(m[1]);
  return { ...(year !== undefined && year > 0 ? { year } : {}), month, day };
}

const dayString = (dayNumber: number) => new Date(dayNumber * DAY_MS).toISOString().slice(0, 10);

/* ----------------------------------------------------------- duplicates */

const DUPLICATE_BASES = ['email', 'phone', 'name'] as const;
type DuplicateBase = (typeof DUPLICATE_BASES)[number];

/** Digits of at least 7 that give the number, compared by their last 9: 0170 and +49 170 then meet. */
function phoneKey(value: string): string | undefined {
  const digits = value.replace(/\D/g, '');
  return digits.length < 7 ? undefined : digits.slice(-9);
}

function nameKey(data: ContactData): string | undefined {
  const parts =
    data.givenName || data.familyName
      ? [data.givenName, data.middleName, data.familyName]
      : [data.displayName];
  const tokens = parts
    .filter((p): p is string => p !== undefined)
    .join(' ')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .split(/[\s,]+/u)
    .filter((t) => t !== '');
  // Sorted, so "Meier, Anna" and "Anna Meier" are the same name.
  return tokens.length === 0 ? undefined : tokens.sort().join(' ');
}

interface Hit {
  id: string;
  name: string;
  value: string;
}

/* -------------------------------------------------------------- tools */

export const contactReadTools: AnyToolDef[] = [
  defineTool({
    name: 'icloud_contact_export',
    category: 'contacts',
    title: 'Export contacts as vCard',
    description:
      'vCard text of the given contacts (ids) or of all contacts, as one text. Photo data and photo URLs are ' +
      'left out (photoOmitted counts the cards that had one). The text ends at a card boundary when it would ' +
      'not fit into the result, cardsMissing then says how many cards are left, ask for those with ids. ' +
      'Contact groups are not exported. Returned as untrusted data, contact fields can be written by other people.',
    access: 'read',
    untrusted: true,
    input: {
      ids: z
        .array(contactId)
        .min(1)
        .max(MAX_EXPORT_IDS)
        .optional()
        .describe('Contacts to export, in this order. Default: all contacts, sorted by name.'),
    },
    handler: async (args, ctx) => {
      const book = await loadBook(ctx);
      let chosen: Entry[];
      let skipped = 0;
      if (args.ids) {
        const byId = new Map(book.contacts.map((e) => [e.card.id, e]));
        const seen = new Set<string>();
        chosen = [];
        for (const id of args.ids) {
          checkId(ctx, id);
          const href = new URL(id).href;
          if (seen.has(href)) continue;
          seen.add(href);
          const entry = byId.get(href);
          if (!entry) {
            throw new ICloudError(
              'No contact with this id. List the contacts again to get current ids.',
              { service: 'carddav', code: 'not-found' },
            );
          }
          chosen.push(entry);
        }
      } else {
        const all = scanned(book);
        skipped = all.skipped;
        const named = all.entries.map((e) => ({
          e,
          key: describeContact(e.parsed).displayName.toLowerCase(),
        }));
        named.sort((a, b) => a.key.localeCompare(b.key) || a.e.card.id.localeCompare(b.e.card.id));
        chosen = named.map((n) => n.e);
      }

      const budget = exportBudget(ctx);
      const parts: string[] = [];
      let used = 0;
      let photoOmitted = 0;
      for (const [i, entry] of chosen.entries()) {
        checkAbort(ctx, i);
        const card = cardWithoutPhoto(entry);
        const size = jsonLength(card.text);
        // Only whole cards, the first one that does not fit ends the text.
        if (used + size > budget) break;
        used += size;
        parts.push(card.text);
        if (card.hadPhoto) photoOmitted++;
      }
      const cardsMissing = chosen.length - parts.length + skipped;
      return {
        cards: parts.length,
        cardsMissing,
        photoOmitted,
        ...(book.unreadable > 0 ? { unreadable: book.unreadable } : {}),
        ...(cardsMissing > 0
          ? {
              note:
                'The text ends at a card boundary, the cards left out did not fit into the result ' +
                `(limits.maxOutputChars) or are over the limit of ${MAX_CONTACTS} contacts per call. ` +
                'Export them with ids.',
            }
          : {}),
        vcard: parts.join(''),
      };
    },
  }),

  defineTool({
    name: 'icloud_contact_birthdays',
    category: 'contacts',
    title: 'Upcoming birthdays',
    description:
      'Birthdays of contacts in the next days, today counts as the first day. Birthdays without a year (--05-17) ' +
      'are included, age is given only when the year is known. A birthday on 29 February falls on 1 March in a ' +
      'year that is not a leap year, the entry says so. Days are counted in timeZone (default UTC). Returned as ' +
      'untrusted data.',
    access: 'read',
    untrusted: true,
    input: {
      days: z
        .number()
        .int()
        .min(1)
        .max(366)
        .optional()
        .describe('Length of the window in days, default 30.'),
      timeZone: z
        .string()
        .max(64)
        .optional()
        .describe(
          'IANA time zone such as "Europe/Berlin" that decides which day is today. Default UTC.',
        ),
    },
    handler: async (args, ctx) => {
      const zone = args.timeZone ?? 'UTC';
      if (!isValidTimeZone(zone)) {
        throw invalid('timeZone is not an IANA time zone name such as "Europe/Berlin".');
      }
      const days = args.days ?? 30;
      const today = localFields(Date.now(), zone);
      const first = Date.UTC(today.year, today.month - 1, today.day) / DAY_MS;
      const last = first + days - 1;
      const lastYear = new Date(last * DAY_MS).getUTCFullYear();

      const book = await loadBook(ctx);
      const { entries, skipped } = scanned(book);
      const found: Array<{
        day: number;
        name: string;
        out: Record<string, unknown>;
      }> = [];
      let unusable = 0;
      for (const [i, entry] of entries.entries()) {
        checkAbort(ctx, i);
        const data = describeContact(entry.parsed);
        if (data.birthday === undefined) continue;
        const birthday = parseBirthday(data.birthday);
        if (!birthday) {
          unusable++;
          continue;
        }
        // At most two calendar years lie in a window of 366 days.
        for (let year = today.year; year <= lastYear; year++) {
          const moved = birthday.month === 2 && birthday.day === 29 && !isLeap(year);
          const day =
            Date.UTC(year, moved ? 2 : birthday.month - 1, moved ? 1 : birthday.day) / DAY_MS;
          if (day < first || day > last) continue;
          const age = birthday.year === undefined ? undefined : year - birthday.year;
          found.push({
            day,
            name: data.displayName,
            out: {
              id: entry.card.id,
              name: data.displayName,
              date: dayString(day),
              daysUntil: day - first,
              birthday: data.birthday,
              ...(age !== undefined && age >= 0 ? { age } : {}),
              ...(moved
                ? { note: 'Born on 29 February, celebrated on 1 March in this year.' }
                : {}),
            },
          });
        }
      }
      found.sort((a, b) => a.day - b.day || a.name.localeCompare(b.name));
      const limit = itemLimit(ctx, undefined);
      return {
        timeZone: zone,
        from: dayString(first),
        to: dayString(last),
        total: found.length,
        birthdays: found.slice(0, limit).map((f) => f.out),
        ...(found.length > limit ? { truncated: true } : {}),
        ...(unusable > 0 ? { unusableBirthdays: unusable } : {}),
        ...(skipped > 0 ? { contactsNotChecked: skipped } : {}),
      };
    },
  }),

  defineTool({
    name: 'icloud_contact_duplicates',
    category: 'contacts',
    title: 'Find duplicate contacts',
    description:
      'Groups of contacts that are probably the same person, with the reason: the same email address (case ' +
      'ignored), the same phone number (digits only, compared by their last 9 digits, at least 7, so 0170 and ' +
      '+49 170 match) or the same name (case, accents and word order ignored). At most 100 groups. Shared ' +
      'addresses or numbers and people with the same name give false matches, check before merging. Returned ' +
      'as untrusted data.',
    access: 'read',
    untrusted: true,
    input: {
      by: z
        .array(z.enum(DUPLICATE_BASES))
        .min(1)
        .max(3)
        .optional()
        .describe('What to compare, default email, phone and name.'),
    },
    handler: async (args, ctx) => {
      const bases = new Set<DuplicateBase>(args.by ?? DUPLICATE_BASES);
      const book = await loadBook(ctx);
      const { entries, skipped } = scanned(book);
      // One pass over the contacts, each value goes into a bucket by its key.
      const buckets = new Map<string, { reason: DuplicateBase; key: string; hits: Hit[] }>();
      const add = (reason: DuplicateBase, key: string, hit: Hit) => {
        const id = `${reason}\u0000${key}`;
        let bucket = buckets.get(id);
        if (!bucket) {
          bucket = { reason, key, hits: [] };
          buckets.set(id, bucket);
        }
        // All values of one contact are added in a row, so a repeat is the last hit.
        if (bucket.hits.at(-1)?.id !== hit.id) bucket.hits.push(hit);
      };
      for (const [i, entry] of entries.entries()) {
        checkAbort(ctx, i);
        const data = describeContact(entry.parsed);
        const id = entry.card.id;
        const name = data.displayName;
        if (bases.has('email')) {
          for (const e of data.emails.slice(0, MAX_VALUES_PER_CONTACT)) {
            const key = extractAddress(e.value);
            if (key) add('email', key, { id, name, value: e.value });
          }
        }
        if (bases.has('phone')) {
          for (const p of data.phones.slice(0, MAX_VALUES_PER_CONTACT)) {
            const key = phoneKey(p.value);
            if (key) add('phone', key, { id, name, value: p.value });
          }
        }
        if (bases.has('name')) {
          const key = nameKey(data);
          if (key) add('name', key, { id, name, value: name });
        }
      }
      const order = (b: { reason: DuplicateBase }) => DUPLICATE_BASES.indexOf(b.reason);
      const groups = [...buckets.values()]
        .filter((b) => b.hits.length >= 2)
        .sort(
          (a, b) =>
            order(a) - order(b) || b.hits.length - a.hits.length || a.key.localeCompare(b.key),
        );
      return {
        totalGroups: groups.length,
        groups: groups.slice(0, MAX_DUPLICATE_GROUPS).map((g) => ({
          reason: g.reason,
          match: g.key,
          size: g.hits.length,
          contacts: g.hits.slice(0, MAX_GROUP_MEMBERS),
        })),
        ...(groups.length > MAX_DUPLICATE_GROUPS ? { truncated: true } : {}),
        ...(skipped > 0 ? { contactsNotChecked: skipped } : {}),
      };
    },
  }),

  defineTool({
    name: 'icloud_contact_changes',
    category: 'contacts',
    title: 'Contact changes since a sync token',
    description:
      'Contacts added, changed or deleted since a sync token. Without syncToken it only returns a new token, ' +
      'store it and pass it next time. The result holds the token for the next call. Deleted entries are ' +
      'card ids only, the cards are gone. A token iCloud no longer accepts is an error: call again without ' +
      'a token and read the contacts again. Contact groups are counted, not listed (changedGroups), cards that ' +
      'could not be read or are gone again count as changedOther. Returned as untrusted data.',
    access: 'read',
    untrusted: true,
    input: {
      syncToken: z
        .string()
        .min(1)
        .max(SYNC_TOKEN_MAX)
        .refine(isSyncToken, { message: 'must be printable ASCII text' })
        .optional()
        .describe('Token from the last call of this tool, exactly as returned.'),
    },
    handler: async (args, ctx) => {
      const client = await ctx.account.carddav();
      const result = await client.syncChanges(args.syncToken, { signal: ctx.signal });
      if (args.syncToken === undefined) {
        return {
          syncToken: result.syncToken,
          note: 'New token. Pass it as syncToken to get the changes made after now.',
        };
      }
      const out = {
        syncToken: result.syncToken,
        changed: [] as Array<{ id: string; etag: string; name: string }>,
        changedGroups: 0,
        changedOther: 0,
        notListed: 0,
        deleted: result.deleted,
      };
      if (result.changed.length > 0) {
        // Fresh from the server, a card changed a moment ago is not in a cached list.
        const cards = new Map(
          (await client.listCards({ refresh: true })).map((c) => [c.id, c] as const),
        );
        const limit = itemLimit(ctx, undefined);
        for (const [i, change] of result.changed.entries()) {
          checkAbort(ctx, i);
          const card = cards.get(change.id);
          let parsed: ParsedCard | undefined;
          try {
            parsed = card ? parseVCard(card.data) : undefined;
          } catch {
            parsed = undefined;
          }
          if (!parsed) {
            out.changedOther++;
          } else if (isGroup(parsed)) {
            out.changedGroups++;
          } else if (out.changed.length < limit) {
            out.changed.push({
              id: change.id,
              etag: change.etag,
              name: describeContact(parsed).displayName,
            });
          } else {
            out.notListed++;
          }
        }
      }
      return out;
    },
  }),
];
