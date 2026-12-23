import { z } from 'zod';
import type { CardObject } from '../icloud/carddav.js';
import { ChangedMeanwhileError, ICloudError } from '../icloud/errors.js';
import {
  buildContact,
  buildGroup,
  describeContact,
  describeGroup,
  isGroup,
  parseVCard,
  serializeVCard,
  undescribedFields,
  updateContact,
  updateGroup,
  type ContactData,
  type ContactInput,
  type ContactPatch,
  type GroupData,
  type ParsedCard,
  type UndescribedField,
} from '../icloud/vcard.js';
import { extractAddress } from '../policy/glob.js';
import {
  defineTool,
  type AnyToolDef,
  type ToolArgs,
  type ToolContext,
} from '../server/registry.js';
import { checkId, etagArg, idArg, itemLimit, line, memo, text } from './dav-common.js';
import {
  changeLines,
  type Field,
  fieldLines,
  jsonText,
  longField,
  plainField,
  quote,
  quoteText,
  textField,
  valueField,
} from './targets.js';

/*
 * Contacts and contact groups over CardDAV, docs/architecture.md,
 * "Categories and tools". iCloud has one address book per account, groups
 * are vCards in it. There is no allowlist for contacts, the account's
 * read-only state applies (enforced by the framework). Contact notes and
 * every other field can be written by third parties (shared contacts,
 * cards received by mail), so every read is untrusted.
 */

function invalid(message: string): ICloudError {
  return new ICloudError(message, { service: 'carddav', code: 'invalid' });
}

function notFound(what: string): ICloudError {
  return new ICloudError(`No ${what} with this id. List them again to get current ids.`, {
    service: 'carddav',
    code: 'not-found',
  });
}

const contactId = idArg('Contact id from icloud_contact_list or icloud_contact_search.');
const groupId = idArg('Group id from icloud_contact_group_list.');

const labeledArg = z.object({
  value: line(500).min(1),
  type: line(40).optional().describe('home, work, mobile, other or a custom label.'),
});
const addressArg = z.object({
  poBox: line(200)
    .optional()
    .describe(
      'PO box. Left out in an update, an address with the same street and city keeps it, "" removes it.',
    ),
  extended: line(200)
    .optional()
    .describe('Apartment, floor and the like, kept and removed like poBox.'),
  street: text(500).optional(),
  city: line(200).optional(),
  region: line(200).optional(),
  postalCode: line(40).optional(),
  country: line(200).optional(),
  type: line(40).optional(),
});
const birthdayArg = z
  .string()
  .regex(/^(\d{4}|-)-\d{2}-\d{2}$/, { message: 'must look like 1990-05-17 or --05-17' });

const scalarFields = {
  displayName: line(200).min(1),
  prefix: line(100),
  givenName: line(200),
  middleName: line(200),
  familyName: line(200),
  suffix: line(100),
  nickname: line(200),
  organization: line(200),
  title: line(200),
  birthday: birthdayArg,
  notes: text(20_000),
} as const;

const listFields = {
  emails: z.array(labeledArg).max(50).optional(),
  phones: z.array(labeledArg).max(50).optional(),
  addresses: z.array(addressArg).max(20).optional(),
  urls: z.array(labeledArg).max(50).optional(),
};

const createShape = {
  displayName: scalarFields.displayName.optional(),
  prefix: scalarFields.prefix.optional(),
  givenName: scalarFields.givenName.optional(),
  middleName: scalarFields.middleName.optional(),
  familyName: scalarFields.familyName.optional(),
  suffix: scalarFields.suffix.optional(),
  nickname: scalarFields.nickname.optional(),
  organization: scalarFields.organization.optional(),
  title: scalarFields.title.optional(),
  birthday: scalarFields.birthday.optional(),
  notes: scalarFields.notes.optional(),
  ...listFields,
};

const updateShape = {
  id: contactId,
  displayName: scalarFields.displayName.nullable().optional(),
  prefix: scalarFields.prefix.nullable().optional(),
  givenName: scalarFields.givenName.nullable().optional(),
  middleName: scalarFields.middleName.nullable().optional(),
  familyName: scalarFields.familyName.nullable().optional(),
  suffix: scalarFields.suffix.nullable().optional(),
  nickname: scalarFields.nickname.nullable().optional(),
  organization: scalarFields.organization.nullable().optional(),
  title: scalarFields.title.nullable().optional(),
  birthday: scalarFields.birthday.nullable().optional(),
  notes: scalarFields.notes.nullable().optional(),
  ...listFields,
  etag: etagArg,
};
type UpdateArgs = ToolArgs<typeof updateShape>;

const FIELD_KEYS = [
  'displayName',
  'prefix',
  'givenName',
  'middleName',
  'familyName',
  'suffix',
  'nickname',
  'organization',
  'title',
  'birthday',
  'notes',
  'emails',
  'phones',
  'addresses',
  'urls',
] as const;

function fieldsOf(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of FIELD_KEYS) if (args[key] !== undefined) out[key] = args[key];
  return out;
}

/** The fields of a contact for a question. */
export function contactFields(data: ContactData): Field[] {
  const labeled = (label: string, list: ContactData['emails']): Field[] =>
    list.map(({ value, type }) => {
      const field = valueField(label, value);
      if (type === undefined) return field;
      return {
        label,
        shown: `${field.shown} (${quoteText(type)})`,
        old: `${field.old} (${quoteText(type, 100)})`,
      };
    });
  const texts = [
    ['prefix', data.prefix],
    ['given name', data.givenName],
    ['middle name', data.middleName],
    ['family name', data.familyName],
    ['suffix', data.suffix],
    ['nickname', data.nickname],
    ['organization', data.organization],
    ['title', data.title],
  ] as const;
  return [
    textField('name', data.displayName),
    ...texts.flatMap(([label, value]) => (value !== undefined ? [textField(label, value)] : [])),
    ...(data.birthday !== undefined ? [valueField('birthday', data.birthday)] : []),
    ...labeled('email', data.emails),
    ...labeled('phone', data.phones),
    ...data.addresses.map((a) => plainField('address', jsonText(a))),
    ...labeled('url', data.urls),
    ...(data.hasPhoto ? [plainField('photo', 'yes')] : []),
    ...(data.notes !== undefined ? [longField('notes', data.notes)] : []),
  ];
}

function builtFields(card: string): Field[] {
  return contactFields(describeContact(parseVCard(card)));
}

/** Longest value of an extension this server does not know, it can hold anything. */
const UNKNOWN_VALUE_CHARS = 300;

/** A line of a card contactFields does not show, under its name in the card. */
export function otherField(f: UndescribedField): Field {
  const details: string[] = [];
  if (f.label !== undefined) details.push(`(${quoteText(f.label)})`);
  if (f.params !== undefined) details.push(`with parameters ${quote(f.params)}`);
  let value: Pick<Field, 'shown' | 'old'> | undefined;
  if (f.binaryBytes !== undefined) {
    const text = `(binary data, ${f.binaryBytes} bytes, not shown)`;
    value = { shown: text, old: text };
  } else if (f.value !== undefined) {
    const { shown, old } = textField('', f.value);
    const cut = !f.known && f.value.length > UNKNOWN_VALUE_CHARS;
    value = {
      shown: cut
        ? `${quoteText(f.value, UNKNOWN_VALUE_CHARS)} (shortened, ${f.value.length} characters)`
        : shown,
      old,
    };
  }
  return {
    // A group of the card can hold any text, so the name is quoted when it is not a plain one.
    label: /^[A-Za-z0-9-]{1,60}$/.test(f.name) ? f.name : quote(f.name),
    shown: [...(value ? [value.shown] : []), ...details].join(' '),
    old: [...(value ? [value.old] : []), ...details].join(' '),
  };
}

/**
 * Every line of a card, for the comparison of an update: clearing a field
 * removes each line of it, contactFields gives only the first.
 */
function allFields(card: string): Field[] {
  return [...builtFields(card), ...undescribedFields(parseVCard(card)).map(otherField)];
}

/* ------------------------------------------------------------- the book */

interface Entry {
  card: CardObject;
  parsed: ParsedCard;
  group: boolean;
}

export interface Book {
  contacts: Entry[];
  groups: Array<Entry & { data: GroupData }>;
  unreadable: number;
  /** Contact id by lower case UID. */
  idByUid: Map<string, string>;
  /** Group id and name by member UID (lower case). */
  groupsByUid: Map<string, Array<{ id: string; name: string }>>;
}

/** Every card of the address book, parsed once per call. */
export function loadBook(ctx: ToolContext): Promise<Book> {
  return memo(ctx, 'book', async () => {
    const cards = await (await ctx.account.carddav()).listCards();
    const book: Book = {
      contacts: [],
      groups: [],
      unreadable: 0,
      idByUid: new Map(),
      groupsByUid: new Map(),
    };
    for (const card of cards) {
      let parsed: ParsedCard;
      try {
        parsed = parseVCard(card.data);
      } catch {
        book.unreadable++;
        continue;
      }
      if (isGroup(parsed)) {
        book.groups.push({ card, parsed, group: true, data: describeGroup(parsed) });
      } else {
        book.contacts.push({ card, parsed, group: false });
        const uid = describeContact(parsed).uid.toLowerCase();
        if (uid !== '') book.idByUid.set(uid, card.id);
      }
    }
    for (const g of book.groups) {
      for (const m of g.data.memberUids) {
        const key = m.toLowerCase();
        const list = book.groupsByUid.get(key) ?? [];
        list.push({ id: g.card.id, name: g.data.name });
        book.groupsByUid.set(key, list);
      }
    }
    return book;
  });
}

function contactOut(book: Book, card: CardObject, data: ContactData) {
  return {
    id: card.id,
    etag: card.etag,
    ...data,
    groups: book.groupsByUid.get(data.uid.toLowerCase()) ?? [],
  };
}

function groupOut(book: Book, g: Entry & { data: GroupData }) {
  const memberIds: string[] = [];
  let unknownMembers = 0;
  for (const uid of g.data.memberUids) {
    const id = book.idByUid.get(uid.toLowerCase());
    if (id) memberIds.push(id);
    else unknownMembers++;
  }
  return {
    id: g.card.id,
    etag: g.card.etag,
    uid: g.data.uid,
    name: g.data.name,
    memberIds,
    ...(unknownMembers > 0 ? { unknownMembers } : {}),
  };
}

/** One card fresh from the server, checked to be a contact or a group. */
export async function loadCard(ctx: ToolContext, id: string, kind: 'contact' | 'group') {
  checkId(ctx, id);
  ctx.audit(kind === 'group' ? { groupId: id } : { contactId: id });
  let card: CardObject;
  try {
    card = await (await ctx.account.carddav()).getCard(id);
  } catch (err) {
    if (err instanceof ICloudError && err.code === 'not-found') throw notFound(kind);
    throw err;
  }
  const parsed = parseVCard(card.data);
  if (isGroup(parsed) !== (kind === 'group')) {
    throw invalid(
      kind === 'group'
        ? 'This id is a contact, not a group. Use the contact tools.'
        : 'This id is a contact group. Use the contact group tools.',
    );
  }
  return { card, parsed };
}

/**
 * Records a contact this client created or changed, so it does not make
 * its addresses "known" in later confirmation questions (src/safety/
 * session.ts, UntrustedMark).
 */
export function noteWritten(
  ctx: ToolContext,
  id: string | undefined,
  emails: Array<{ value: string }> | undefined,
): void {
  ctx.session.noteWrittenContact(
    ctx.account.alias,
    id === undefined ? undefined : new URL(id).href,
    // Both forms: the confirmation compares normalized addresses (punycode domain).
    (emails ?? []).flatMap((e) => {
      const normalized = extractAddress(e.value);
      return normalized && normalized !== e.value ? [e.value, normalized] : [e.value];
    }),
  );
}

export function pinnedEtag(args: { etag?: string }, card: CardObject, what: string): string {
  if (args.etag !== undefined && args.etag !== card.etag)
    throw new ChangedMeanwhileError('carddav', what);
  return card.etag;
}

/** Member UIDs for contact ids, every id must be a contact of the address book. */
async function memberUids(ctx: ToolContext, ids: string[] | undefined): Promise<string[]> {
  if (!ids || ids.length === 0) return [];
  const book = await loadBook(ctx);
  const byId = new Map(book.contacts.map((e) => [e.card.id, e]));
  return ids.map((id) => {
    checkId(ctx, id);
    const entry = byId.get(new URL(id).href);
    if (!entry) throw notFound('contact');
    const uid = describeContact(entry.parsed).uid;
    if (uid === '') throw invalid('This contact has no UID, it cannot be a group member.');
    return uid;
  });
}

/** The contacts with these ids by name and first address, one per line, for a question about a group. */
async function memberLines(ctx: ToolContext, ids: string[]): Promise<string> {
  const byId = new Map((await loadBook(ctx)).contacts.map((e) => [e.card.id, e]));
  return [...new Set(ids.map((id) => new URL(id).href))]
    .map((id) => {
      const entry = byId.get(id);
      if (!entry) throw notFound('contact');
      const { displayName, emails } = describeContact(entry.parsed);
      const email = emails[0] ? ` ${quote(emails[0].value, 100)}` : '';
      return `\n    ${quoteText(displayName, 100)}${email}`;
    })
    .join('');
}

/** The raw vCard without photo data, which is large and of no use as text. */
function rawWithoutPhoto(parsed: ParsedCard): string {
  return serializeVCard({
    props: parsed.props.map((p) =>
      p.name === 'PHOTO'
        ? { ...p, params: '', value: `[photo omitted, ${p.value.length} characters]` }
        : p,
    ),
  });
}

/* -------------------------------------------------------------- search */

const SEARCH_FIELDS = ['name', 'organization', 'email', 'phone', 'notes'] as const;
type SearchField = (typeof SEARCH_FIELDS)[number];

function matches(data: ContactData, query: string, fields: readonly SearchField[]): boolean {
  const q = query.toLowerCase();
  const digits = query.replace(/\D/g, '');
  const has = (v: string | undefined) => v !== undefined && v.toLowerCase().includes(q);
  for (const field of fields) {
    switch (field) {
      case 'name':
        if (
          [data.displayName, data.givenName, data.middleName, data.familyName, data.nickname].some(
            has,
          )
        )
          return true;
        break;
      case 'organization':
        if (has(data.organization) || has(data.title)) return true;
        break;
      case 'email':
        if (data.emails.some((e) => has(e.value))) return true;
        break;
      case 'phone':
        if (data.phones.some((p) => has(p.value))) return true;
        if (
          digits.length >= 3 &&
          data.phones.some((p) => p.value.replace(/\D/g, '').includes(digits))
        )
          return true;
        break;
      case 'notes':
        if (has(data.notes)) return true;
        break;
    }
  }
  return false;
}

function sortKey(data: ContactData, sort: 'displayName' | 'familyName' | 'givenName'): string {
  return (
    sort === 'displayName' ? data.displayName : (data[sort] ?? data.displayName)
  ).toLowerCase();
}

/* --------------------------------------------------------------- tools */

export const contactTools: AnyToolDef[] = [
  defineTool({
    name: 'icloud_contact_list',
    category: 'contacts',
    title: 'List contacts',
    description:
      'Contacts of the address book, paged and sorted, with names, organization, emails, phones, addresses, ' +
      'urls, birthday, notes and the groups they belong to. Returned as untrusted data, contact fields can be ' +
      'written by other people.',
    access: 'read',
    untrusted: true,
    input: {
      offset: z.number().int().min(0).optional(),
      limit: z
        .number()
        .int()
        .min(1)
        .max(10_000)
        .optional()
        .describe('Default 100, at most limits.maxItems.'),
      sort: z.enum(['displayName', 'familyName', 'givenName']).optional(),
    },
    handler: async (args, ctx) => {
      const book = await loadBook(ctx);
      const sort = args.sort ?? 'displayName';
      const all = book.contacts
        .map((e) => ({ e, data: describeContact(e.parsed) }))
        .sort((a, b) => sortKey(a.data, sort).localeCompare(sortKey(b.data, sort)));
      const offset = args.offset ?? 0;
      const limit = itemLimit(ctx, args.limit ?? 100);
      return {
        total: all.length,
        offset,
        contacts: all.slice(offset, offset + limit).map((x) => contactOut(book, x.e.card, x.data)),
        ...(book.unreadable > 0 ? { unreadable: book.unreadable } : {}),
      };
    },
  }),

  defineTool({
    name: 'icloud_contact_search',
    category: 'contacts',
    title: 'Search contacts',
    description:
      'Search contacts by a text in name, organization and title, email, phone (digits compared without ' +
      'formatting) and notes, case insensitive. fields limits where to look. Returned as untrusted data.',
    access: 'read',
    untrusted: true,
    input: {
      query: line(200).min(1),
      fields: z.array(z.enum(SEARCH_FIELDS)).min(1).max(5).optional(),
      limit: z
        .number()
        .int()
        .min(1)
        .max(10_000)
        .optional()
        .describe('Default 50, at most limits.maxItems.'),
    },
    handler: async (args, ctx) => {
      const book = await loadBook(ctx);
      const fields = args.fields ?? SEARCH_FIELDS;
      const found = book.contacts
        .map((e) => ({ e, data: describeContact(e.parsed) }))
        .filter((x) => matches(x.data, args.query, fields));
      const limit = itemLimit(ctx, args.limit ?? 50);
      return {
        total: found.length,
        contacts: found.slice(0, limit).map((x) => contactOut(book, x.e.card, x.data)),
      };
    },
  }),

  defineTool({
    name: 'icloud_contact_get',
    category: 'contacts',
    title: 'Get contact',
    description:
      'One contact with all fields and its groups. raw adds the vCard text (photo data left out). Returned ' +
      'as untrusted data.',
    access: 'read',
    untrusted: true,
    input: { id: contactId, raw: z.boolean().optional() },
    handler: async (args, ctx) => {
      const { card, parsed } = await loadCard(ctx, args.id, 'contact');
      const book = await loadBook(ctx);
      return {
        ...contactOut(book, card, describeContact(parsed)),
        ...(args.raw ? { vcard: rawWithoutPhoto(parsed) } : {}),
      };
    },
  }),

  defineTool({
    name: 'icloud_contact_create',
    category: 'contacts',
    title: 'Create contact',
    description:
      'Create a contact. It needs a name: displayName, givenName, familyName, organization or an email. ' +
      'Labels (type) are home, work, mobile, other or a custom text. birthday is 1990-05-17 or --05-17.',
    access: 'write',
    input: createShape,
    prepare: async (args) => {
      // Builds once so invalid input fails before anything is written.
      buildContact(fieldsOf(args) as ContactInput, new Date());
      return args;
    },
    confirmTarget: (args) => {
      const built = buildContact(fieldsOf(args) as ContactInput, new Date());
      return `new contact\n${fieldLines(builtFields(built.text))}`;
    },
    handler: async (args, ctx) => {
      const { text: data, uid } = buildContact(fieldsOf(args) as ContactInput, new Date());
      // Recorded before the write, so a failure after the server stored the card still counts.
      noteWritten(ctx, undefined, args.emails);
      const created = await (await ctx.account.carddav()).createCard(data);
      noteWritten(ctx, created.id, args.emails);
      ctx.audit({ contactId: created.id });
      return { id: created.id, etag: created.etag, uid };
    },
  }),

  defineTool({
    name: 'icloud_contact_update',
    category: 'contacts',
    title: 'Update contact',
    description:
      'Change a contact. Only the given fields change, null clears a field, emails, phones, addresses and ' +
      'urls replace the whole list. Fields the tool does not know (photo, related names) stay as they are.',
    access: 'write',
    input: updateShape,
    prepare: async (args, ctx) => ({
      ...args,
      etag: args.etag ?? (await planContactUpdate(args, ctx)).card.etag,
    }),
    confirmTarget: async (args, ctx) => {
      const { card, text: after } = await planContactUpdate(args, ctx);
      const before = describeContact(parseVCard(card.data));
      return (
        `change contact ${quoteText(before.displayName, 200)}\n` +
        changeLines(allFields(card.data), allFields(after))
      );
    },
    handler: async (args, ctx) => {
      const plan = await planContactUpdate(args, ctx);
      const etag = pinnedEtag(args, plan.card, 'The contact');
      noteWritten(ctx, plan.card.id, args.emails);
      const res = await (await ctx.account.carddav()).updateCard(args.id, plan.text, etag);
      return { id: args.id, etag: res.etag, updated: true };
    },
  }),

  defineTool({
    name: 'icloud_contact_delete',
    category: 'contacts',
    title: 'Delete contact',
    description: 'Delete a contact from the address book. This cannot be undone.',
    access: 'destructive',
    input: { id: contactId, etag: etagArg },
    prepare: async (args, ctx) => ({
      ...args,
      etag:
        args.etag ?? (await memo(ctx, 'card', () => loadCard(ctx, args.id, 'contact'))).card.etag,
    }),
    confirmTarget: async (args, ctx) => {
      const { parsed } = await memo(ctx, 'card', () => loadCard(ctx, args.id, 'contact'));
      return `contact ${quoteText(describeContact(parsed).displayName, 200)}`;
    },
    handler: async (args, ctx) => {
      const { card } = await memo(ctx, 'card', () => loadCard(ctx, args.id, 'contact'));
      const etag = pinnedEtag(args, card, 'The contact');
      await (await ctx.account.carddav()).deleteCard(args.id, etag);
      return { id: args.id, deleted: true };
    },
  }),

  defineTool({
    name: 'icloud_contact_group_list',
    category: 'contacts',
    title: 'List contact groups',
    description:
      'Contact groups with id, name and the ids of their member contacts. Returned as untrusted data.',
    access: 'read',
    untrusted: true,
    input: {},
    handler: async (_args, ctx) => {
      const book = await loadBook(ctx);
      return {
        groups: book.groups
          .map((g) => groupOut(book, g))
          .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase())),
      };
    },
  }),

  defineTool({
    name: 'icloud_contact_group_create',
    category: 'contacts',
    title: 'Create contact group',
    description: 'Create a contact group, optionally with member contacts given by their ids.',
    access: 'write',
    input: {
      name: line(200).min(1),
      memberIds: z.array(contactId).max(1000).optional(),
    },
    prepare: async (args, ctx) => {
      await memberUids(ctx, args.memberIds);
      return args;
    },
    confirmTarget: async (args, ctx) => {
      const ids = args.memberIds ?? [];
      return (
        `new contact group ${quoteText(args.name)}` +
        (ids.length > 0 ? `\n  members:${await memberLines(ctx, ids)}` : ', without members')
      );
    },
    handler: async (args, ctx) => {
      const members = await memberUids(ctx, args.memberIds);
      const { text: data, uid } = buildGroup(args.name, members, new Date());
      const created = await (await ctx.account.carddav()).createCard(data);
      ctx.audit({ groupId: created.id });
      return { id: created.id, etag: created.etag, uid };
    },
  }),

  defineTool({
    name: 'icloud_contact_group_update',
    category: 'contacts',
    title: 'Update contact group',
    description: 'Rename a contact group, add members or remove members, given by contact ids.',
    access: 'write',
    input: {
      id: groupId,
      name: line(200).min(1).optional(),
      addMemberIds: z.array(contactId).max(1000).optional(),
      removeMemberIds: z.array(contactId).max(1000).optional(),
      etag: etagArg,
    },
    prepare: async (args, ctx) => ({
      ...args,
      etag: args.etag ?? (await planGroupUpdate(args, ctx)).card.etag,
    }),
    confirmTarget: async (args, ctx) => {
      const { name } = describeGroup(parseVCard((await planGroupUpdate(args, ctx)).card.data));
      const lines = [`change contact group ${quoteText(name, 200)}`];
      if (args.name !== undefined) {
        lines.push(changeLines([textField('name', name)], [textField('name', args.name)]));
      }
      if (args.addMemberIds?.length) {
        lines.push(`  add members:${await memberLines(ctx, args.addMemberIds)}`);
      }
      if (args.removeMemberIds?.length) {
        lines.push(`  remove members:${await memberLines(ctx, args.removeMemberIds)}`);
      }
      return lines.join('\n');
    },
    handler: async (args, ctx) => {
      const plan = await planGroupUpdate(args, ctx);
      const etag = pinnedEtag(args, plan.card, 'The group');
      const res = await (await ctx.account.carddav()).updateCard(args.id, plan.text, etag);
      return { id: args.id, etag: res.etag, updated: true };
    },
  }),

  defineTool({
    name: 'icloud_contact_group_delete',
    category: 'contacts',
    title: 'Delete contact group',
    description: 'Delete a contact group. The member contacts stay.',
    access: 'destructive',
    input: { id: groupId, etag: etagArg },
    prepare: async (args, ctx) => ({
      ...args,
      etag: args.etag ?? (await memo(ctx, 'card', () => loadCard(ctx, args.id, 'group'))).card.etag,
    }),
    confirmTarget: async (args, ctx) => {
      const { parsed } = await memo(ctx, 'card', () => loadCard(ctx, args.id, 'group'));
      const data = describeGroup(parsed);
      return `contact group ${quoteText(data.name, 200)} (${data.memberUids.length} members, the contacts stay)`;
    },
    handler: async (args, ctx) => {
      const { card } = await memo(ctx, 'card', () => loadCard(ctx, args.id, 'group'));
      const etag = pinnedEtag(args, card, 'The group');
      await (await ctx.account.carddav()).deleteCard(args.id, etag);
      return { id: args.id, deleted: true };
    },
  }),
];

function planContactUpdate(args: UpdateArgs, ctx: ToolContext) {
  return memo(ctx, 'contact-update', async () => {
    const patch = fieldsOf(args);
    if (Object.keys(patch).length === 0)
      throw invalid('Nothing to change: pass at least one field.');
    const { card } = await loadCard(ctx, args.id, 'contact');
    return { card, text: updateContact(card.data, patch as ContactPatch, new Date()) };
  });
}

function planGroupUpdate(
  args: { id: string; name?: string; addMemberIds?: string[]; removeMemberIds?: string[] },
  ctx: ToolContext,
) {
  return memo(ctx, 'group-update', async () => {
    if (args.name === undefined && !args.addMemberIds?.length && !args.removeMemberIds?.length) {
      throw invalid('Nothing to change: pass name, addMemberIds or removeMemberIds.');
    }
    const { card } = await loadCard(ctx, args.id, 'group');
    const add = await memberUids(ctx, args.addMemberIds);
    const remove = await memberUids(ctx, args.removeMemberIds);
    return {
      card,
      text: updateGroup(
        card.data,
        {
          ...(args.name !== undefined ? { name: args.name } : {}),
          addMembers: add,
          removeMembers: remove,
        },
        new Date(),
      ),
    };
  });
}
