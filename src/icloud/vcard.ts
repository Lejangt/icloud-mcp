import { randomUUID } from 'node:crypto';
import { ICloudError } from './errors.js';

/*
 * Contact and group model to and from vCard 3.0, the version iCloud uses.
 * A small line based reader and writer instead of ical.js: contact updates
 * must keep every property the model does not know byte for byte
 * (X-ABLabel, X-ABRELATEDNAMES, PHOTO, vendor extensions), and the vCard
 * subset iCloud writes is simple. Each line is kept as group, name, raw
 * parameters and raw value, and written back unchanged unless the model
 * changes it.
 */

function invalid(message: string): ICloudError {
  return new ICloudError(message, { service: 'carddav', code: 'invalid' });
}

const shown = (value: string) =>
  JSON.stringify(value.length > 60 ? `${value.slice(0, 60)}...` : value);

/* ---------------------------------------------------------------- lines */

export interface VProp {
  /** Apple's grouping prefix, `item1` in `item1.EMAIL`. */
  group?: string;
  /** Upper case. */
  name: string;
  /** The name as written, for example `X-ABLabel`, kept so unchanged lines stay unchanged. */
  rawName?: string;
  /** Raw parameters including the leading semicolon, or empty. */
  params: string;
  /** Raw value, still escaped. */
  value: string;
}

export interface ParsedCard {
  props: VProp[];
}

/**
 * The logical lines of a text, without empty ones. Everything that looks for
 * BEGIN and END has to look at these: a folded BEGIN:VCARD is one as well.
 */
export function unfold(text: string): string[] {
  const lines: string[] = [];
  for (const raw of text.split(/\r\n|\n|\r/)) {
    if ((raw.startsWith(' ') || raw.startsWith('\t')) && lines.length > 0) {
      lines[lines.length - 1] += raw.slice(1);
    } else if (raw !== '') {
      lines.push(raw);
    }
  }
  return lines;
}

/** Splits `name[;params]:value` at the first colon outside double quotes. */
function splitLine(line: string): VProp | undefined {
  let quoted = false;
  let colon = -1;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') quoted = !quoted;
    else if (c === ':' && !quoted) {
      colon = i;
      break;
    }
  }
  if (colon <= 0) return undefined;
  const head = line.slice(0, colon);
  const semi = head.indexOf(';');
  const nameAndGroup = semi === -1 ? head : head.slice(0, semi);
  const params = semi === -1 ? '' : head.slice(semi);
  const dot = nameAndGroup.indexOf('.');
  const group = dot === -1 ? undefined : nameAndGroup.slice(0, dot);
  const rawName = dot === -1 ? nameAndGroup : nameAndGroup.slice(dot + 1);
  const name = rawName.toUpperCase();
  if (!/^[A-Z0-9-]+$/.test(name)) return undefined;
  return {
    ...(group ? { group } : {}),
    name,
    ...(rawName !== name ? { rawName } : {}),
    params,
    value: line.slice(colon + 1),
  };
}

/*
 * Logical lines per card. A contact of a real address book has a few dozen,
 * a large group one per member. A card with more is unreadable rather
 * than slow: everything below is linear in the lines, but every list and
 * confirmation question reads all cards.
 */
export const MAX_CARD_LINES = 20_000;

/** Parses the first VCARD of a text. */
export function parseVCard(text: string): ParsedCard {
  const lines = unfold(text);
  const begin = lines.findIndex((l) => l.toUpperCase() === 'BEGIN:VCARD');
  if (begin === -1) throw invalid('The contact is not a vCard.');
  const props: VProp[] = [];
  let ended = false;
  for (const line of lines.slice(begin + 1)) {
    if (line.toUpperCase() === 'END:VCARD') {
      ended = true;
      break;
    }
    const prop = splitLine(line);
    if (prop) props.push(prop);
    if (props.length > MAX_CARD_LINES) {
      throw invalid(`The vCard has more than ${MAX_CARD_LINES} lines and is not read.`);
    }
  }
  if (!ended) throw invalid('The vCard is not terminated.');
  return { props };
}

/** Folds a line at 75 octets without splitting a character. */
function fold(line: string): string {
  const out: string[] = [];
  let current = '';
  let bytes = 0;
  let limit = 75;
  for (const ch of line) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (bytes + size > limit) {
      out.push(current);
      current = ' ';
      bytes = 1;
      limit = 75;
    }
    current += ch;
    bytes += size;
  }
  out.push(current);
  return out.join('\r\n');
}

export function serializeVCard(card: ParsedCard): string {
  const lines = ['BEGIN:VCARD'];
  for (const p of card.props) {
    lines.push(fold(`${p.group ? `${p.group}.` : ''}${p.rawName ?? p.name}${p.params}:${p.value}`));
  }
  lines.push('END:VCARD');
  return `${lines.join('\r\n')}\r\n`;
}

/* ------------------------------------------------------------- escaping */

/** Escapes a TEXT value (RFC 2426): backslash, semicolon, comma and line breaks. */
export function escapeText(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n/g, '\\n');
}

export function unescapeText(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const c = value[i]!;
    if (c === '\\' && i + 1 < value.length) {
      const next = value[i + 1]!;
      out += next === 'n' || next === 'N' ? '\n' : next;
      i++;
    } else {
      out += c;
    }
  }
  return out;
}

/** Splits at unescaped `delimiter`, the parts stay escaped. */
function splitEscaped(value: string, delimiter: string): string[] {
  const parts: string[] = [];
  let current = '';
  for (let i = 0; i < value.length; i++) {
    const c = value[i]!;
    if (c === '\\' && i + 1 < value.length) {
      current += c + value[i + 1];
      i++;
    } else if (c === delimiter) {
      parts.push(current);
      current = '';
    } else {
      current += c;
    }
  }
  parts.push(current);
  return parts;
}

const structured = (value: string) => splitEscaped(value, ';').map(unescapeText);

/* ---------------------------------------------------------------- model */

export interface LabeledValue {
  value: string;
  /** Lower case label such as home, work, mobile, or a custom label. */
  type?: string;
}

export interface ContactAddress {
  /** Post office box, the first part of ADR. */
  poBox?: string;
  /** Apartment, floor and the like, the second part of ADR. */
  extended?: string;
  street?: string;
  city?: string;
  region?: string;
  postalCode?: string;
  country?: string;
  type?: string;
}

export interface ContactData {
  uid: string;
  displayName: string;
  prefix?: string;
  givenName?: string;
  middleName?: string;
  familyName?: string;
  suffix?: string;
  nickname?: string;
  organization?: string;
  title?: string;
  emails: LabeledValue[];
  phones: LabeledValue[];
  addresses: ContactAddress[];
  urls: LabeledValue[];
  /** `YYYY-MM-DD`, or `--MM-DD` when the year is not known. */
  birthday?: string;
  notes?: string;
  hasPhoto: boolean;
}

export interface GroupData {
  uid: string;
  name: string;
  /** UIDs of the member contacts. */
  memberUids: string[];
}

export interface ContactInput {
  displayName?: string;
  prefix?: string;
  givenName?: string;
  middleName?: string;
  familyName?: string;
  suffix?: string;
  nickname?: string;
  organization?: string;
  title?: string;
  emails?: LabeledValue[];
  phones?: LabeledValue[];
  addresses?: ContactAddress[];
  urls?: LabeledValue[];
  birthday?: string;
  notes?: string;
}

type Nullable<T> = { [K in keyof T]?: T[K] | null };
type Lists = 'emails' | 'phones' | 'addresses' | 'urls';
/** `null` clears a scalar field, undefined leaves it alone, a list replaces the whole list. */
export type ContactPatch = Nullable<Omit<ContactInput, Lists>> & Pick<ContactInput, Lists>;

const find = (card: ParsedCard, name: string) => card.props.find((p) => p.name === name);
const all = (card: ParsedCard, name: string) => card.props.filter((p) => p.name === name);

function paramValues(prop: VProp): string[] {
  const out: string[] = [];
  for (const raw of splitParams(prop.params)) {
    const eq = raw.indexOf('=');
    // vCard 3.0 allows a bare value as a TYPE, for example `EMAIL;WORK`.
    const key = (eq === -1 ? 'TYPE' : raw.slice(0, eq)).toUpperCase();
    if (key !== 'TYPE') continue;
    const value = eq === -1 ? raw : raw.slice(eq + 1);
    for (const v of value.split(',')) out.push(v.replace(/^"|"$/g, '').trim());
  }
  return out;
}

function splitParams(params: string): string[] {
  const out: string[] = [];
  let current = '';
  let quoted = false;
  for (const c of params.slice(1)) {
    if (c === '"') quoted = !quoted;
    if (c === ';' && !quoted) {
      out.push(current);
      current = '';
    } else {
      current += c;
    }
  }
  if (params !== '') out.push(current);
  return out.filter((p) => p !== '');
}

function paramNamed(prop: VProp, name: string): string | undefined {
  for (const raw of splitParams(prop.params)) {
    const eq = raw.indexOf('=');
    if (eq !== -1 && raw.slice(0, eq).toUpperCase() === name)
      return raw.slice(eq + 1).replace(/^"|"$/g, '');
  }
  return undefined;
}

const SKIPPED_TYPES = new Set(['INTERNET', 'PREF', 'VOICE', 'PAGER']);

/** The first X-ABLabel of each group, built once per card instead of a search per value. */
function labelsOf(card: ParsedCard): Map<string, VProp> {
  const out = new Map<string, VProp>();
  for (const p of card.props) {
    if (p.group !== undefined && p.name === 'X-ABLABEL' && !out.has(p.group)) out.set(p.group, p);
  }
  return out;
}

function labelOf(labels: ReadonlyMap<string, VProp>, prop: VProp): string | undefined {
  if (prop.group) {
    const label = labels.get(prop.group);
    if (label) {
      const text = unescapeText(label.value)
        .replace(/^_\$!<(.*)>!\$_$/, '$1')
        .trim();
      if (text !== '') return text.toLowerCase();
    }
  }
  const types = paramValues(prop)
    .filter((t) => !SKIPPED_TYPES.has(t.toUpperCase()))
    .map((t) => (t.toUpperCase() === 'CELL' ? 'mobile' : t.toLowerCase()));
  return types.length > 0 ? types.join(' ') : undefined;
}

function labeled(
  card: ParsedCard,
  labels: ReadonlyMap<string, VProp>,
  name: string,
  decode: (v: string) => string,
): LabeledValue[] {
  return all(card, name).flatMap((p) => {
    const value = decode(p.value).trim();
    if (value === '') return [];
    const type = labelOf(labels, p);
    return [{ value, ...(type ? { type } : {}) }];
  });
}

const ADDRESS_PARTS = [
  'poBox',
  'extended',
  'street',
  'city',
  'region',
  'postalCode',
  'country',
] as const;

const hasAddress = (a: ContactAddress) => ADDRESS_PARTS.some((k) => a[k]);

function addressesOf(card: ParsedCard, labels: ReadonlyMap<string, VProp>): ContactAddress[] {
  return all(card, 'ADR').flatMap((p) => {
    const [poBox, extended, street, city, region, postalCode, country] = structured(p.value);
    const type = labelOf(labels, p);
    const a: ContactAddress = {
      ...(poBox ? { poBox } : {}),
      ...(extended ? { extended } : {}),
      ...(street ? { street } : {}),
      ...(city ? { city } : {}),
      ...(region ? { region } : {}),
      ...(postalCode ? { postalCode } : {}),
      ...(country ? { country } : {}),
      ...(type ? { type } : {}),
    };
    return hasAddress(a) ? [a] : [];
  });
}

function birthdayOf(card: ParsedCard): string | undefined {
  const p = find(card, 'BDAY');
  if (!p) return undefined;
  const v = p.value.trim();
  const m = /^(\d{4})-?(\d{2})-?(\d{2})(?:T.*)?$/.exec(v);
  if (m) {
    const omit = paramNamed(p, 'X-APPLE-OMIT-YEAR');
    return omit !== undefined && omit === m[1] ? `--${m[2]}-${m[3]}` : `${m[1]}-${m[2]}-${m[3]}`;
  }
  const short = /^--(\d{2})-?(\d{2})$/.exec(v);
  return short ? `--${short[1]}-${short[2]}` : undefined;
}

export function isGroup(card: ParsedCard): boolean {
  return find(card, 'X-ADDRESSBOOKSERVER-KIND')?.value.trim().toLowerCase() === 'group';
}

export function describeContact(card: ParsedCard): ContactData {
  const n = find(card, 'N') ? structured(find(card, 'N')!.value) : [];
  const [familyName, givenName, middleName, prefix, suffix] = n;
  const org = find(card, 'ORG')
    ? structured(find(card, 'ORG')!.value).filter(Boolean).join(', ')
    : '';
  const textOf = (name: string) => {
    const p = find(card, name);
    const v = p ? unescapeText(p.value).trim() : '';
    return v === '' ? undefined : v;
  };
  const title = textOf('TITLE');
  const nickname = textOf('NICKNAME');
  const notes = textOf('NOTE');
  const birthday = birthdayOf(card);
  const labels = labelsOf(card);
  const email = labeled(card, labels, 'EMAIL', unescapeText);
  const displayName = textOf('FN') ?? (org || email[0]?.value || '');
  return {
    uid: textOf('UID') ?? '',
    displayName,
    ...(prefix ? { prefix } : {}),
    ...(givenName ? { givenName } : {}),
    ...(middleName ? { middleName } : {}),
    ...(familyName ? { familyName } : {}),
    ...(suffix ? { suffix } : {}),
    ...(nickname ? { nickname } : {}),
    ...(org ? { organization: org } : {}),
    ...(title ? { title } : {}),
    emails: email,
    phones: labeled(card, labels, 'TEL', unescapeText),
    addresses: addressesOf(card, labels),
    urls: labeled(card, labels, 'URL', unescapeText),
    ...(birthday ? { birthday } : {}),
    ...(notes ? { notes } : {}),
    hasPhoto: all(card, 'PHOTO').length > 0,
  };
}

/* ------------------------------------------------- what the model leaves out */

/** A line of a card that describeContact does not give, or not in full. */
export interface UndescribedField {
  /** The name as written, with its group when that is not one of Apple's `itemN`. */
  name: string;
  /** The value without its escapes, undefined when only `params` are missing from the model. */
  value?: string;
  /** Size of a value that is no text, in bytes. */
  binaryBytes?: number;
  /** The label Apple keeps in a line of its own. */
  label?: string;
  /** Raw parameters, when they say something. */
  params?: string;
  /** False for an extension this server does not know, its value can be anything. */
  known: boolean;
}

/** Fields the model reads from the first line only. */
const READ_ONCE = new Set(['FN', 'N', 'NICKNAME', 'ORG', 'TITLE', 'NOTE', 'BDAY']);
/** Fields the model gives with their label, each line of them. */
const LABELED = new Set(['EMAIL', 'TEL', 'URL', 'ADR']);
/** Fields of RFC 2426 and of Apple whose value is text for a person. */
const KNOWN_TEXT = new Set([
  ...READ_ONCE,
  ...LABELED,
  'ROLE',
  'CATEGORIES',
  'LABEL',
  'MAILER',
  'TZ',
  'GEO',
  'SORT-STRING',
  'CLASS',
  'UID',
  'PRODID',
  'VERSION',
  'REV',
  'IMPP',
  'X-SOCIALPROFILE',
  'X-ABRELATEDNAMES',
  'X-ABDATE',
  'X-ABLABEL',
  'X-ABADR',
  'X-ABSHOWAS',
  'X-PHONETIC-FIRST-NAME',
  'X-PHONETIC-MIDDLE-NAME',
  'X-PHONETIC-LAST-NAME',
  'X-PHONETIC-ORG',
  'X-MAIDENNAME',
  'X-AIM',
  'X-ICQ',
  'X-JABBER',
  'X-MSN',
  'X-YAHOO',
]);
const PLAIN_TYPES =
  /^(HOME|WORK|OTHER|CELL|IPHONE|MAIN|FAX|HOMEFAX|WORKFAX|OTHERFAX|PAGER|VOICE|MSG|VIDEO|CAR|INTERNET|X400|PREF|DOM|INTL|POSTAL|PARCEL|JPEG|PNG)$/i;
const PLAIN_PARAMS: Record<string, RegExp> = {
  VALUE: /^(URI|TEXT|DATE|DATE-TIME|BINARY|PHONE-NUMBER|UTC-OFFSET)$/i,
  ENCODING: /^(B|BASE64)$/i,
  CHARSET: /^[A-Za-z0-9-]{1,20}$/,
  'X-APPLE-OMIT-YEAR': /^\d{4}$/,
};

/** True when a parameter carries something the model does not give. `typesShown`: TYPE is in the label. */
function saysMore(raw: string, typesShown: boolean): boolean {
  const eq = raw.indexOf('=');
  const key = (eq === -1 ? 'TYPE' : raw.slice(0, eq)).toUpperCase();
  const value = (eq === -1 ? raw : raw.slice(eq + 1)).replace(/^"|"$/g, '');
  if (key !== 'TYPE') return !(PLAIN_PARAMS[key]?.test(value) ?? false);
  return !typesShown && !value.split(',').every((t) => PLAIN_TYPES.test(t.trim()));
}

/**
 * The bytes of a value that is encoded and no text, undefined for text. Not
 * for a field that holds text, and not for a value that is no base64: a
 * card could else hide its text behind the parameter.
 */
function binarySize(p: VProp): number | undefined {
  const data = /^data:[^,]{0,200};base64,/i.exec(p.value);
  const encoded = /^(B|BASE64)$/i.test(paramNamed(p, 'ENCODING') ?? '');
  if (KNOWN_TEXT.has(p.name) || (!data && !encoded)) return undefined;
  const base64 = p.value.slice(data ? data[0].length : 0);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return undefined;
  return Math.floor((base64.replace(/=+$/, '').length * 3) / 4);
}

/** Whether describeContact gives the whole value of `p`, the first line of its name or not. */
function describedValue(p: VProp, first: boolean): boolean {
  if (LABELED.has(p.name))
    return (
      p.name !== 'ADR' ||
      structured(p.value)
        .slice(7)
        .every((v) => !v)
    );
  if (!first) return false;
  if (p.name === 'N')
    return structured(p.value)
      .slice(5)
      .every((v) => !v);
  if (p.name === 'BDAY') {
    return /^(\d{4}-?\d{2}-?\d{2}(T[0-9:]{1,8}Z?)?|--\d{2}-?\d{2})$/.test(p.value.trim());
  }
  if (p.name === 'VERSION') return p.value.trim() === '3.0';
  // The time stamp of the last change, written by this server.
  if (p.name === 'REV') return /^[0-9TZ:.-]{1,30}$/.test(p.value.trim());
  return READ_ONCE.has(p.name);
}

/**
 * Every line of a card that describeContact leaves out: a second note or
 * name, related names, messengers, extensions, labels of such lines and
 * parameters that say something. With describeContact it covers the whole
 * card, for a question about a card from outside. Lines without a value
 * are not given.
 */
export function undescribedFields(card: ParsedCard): UndescribedField[] {
  const labels = labelsOf(card);
  const seen = new Set<string>();
  const labelShown = new Set<string>();
  const out: UndescribedField[] = [];
  const add = (p: VProp, field: Omit<UndescribedField, 'name' | 'known'>) => {
    const group = p.group !== undefined && !/^item\d{1,6}$/i.test(p.group) ? `${p.group}.` : '';
    out.push({ name: `${group}${p.rawName ?? p.name}`, known: KNOWN_TEXT.has(p.name), ...field });
  };
  for (const p of card.props) {
    const first = !seen.has(p.name);
    seen.add(p.name);
    if (p.name === 'X-ABLABEL') continue;
    const described = describedValue(p, first);
    const text = unescapeText(p.value).trim();
    const appleLabel = p.group !== undefined ? labels.get(p.group) : undefined;
    const typesShown =
      LABELED.has(p.name) &&
      (appleLabel === undefined || unescapeText(appleLabel.value).trim() === '');
    const params = splitParams(p.params).some((raw) => saysMore(raw, typesShown && text !== ''));
    const oddGroup = p.group !== undefined && !/^item\d{1,6}$/i.test(p.group);
    if (described && !params && !oddGroup) {
      if (LABELED.has(p.name) && text !== '' && p.group !== undefined) labelShown.add(p.group);
      continue;
    }
    if (text === '' && !params && !oddGroup) continue;
    const label = appleLabel !== undefined ? unescapeText(appleLabel.value).trim() : '';
    if (p.group !== undefined) labelShown.add(p.group);
    const size = binarySize(p);
    add(p, {
      ...(described ? {} : size !== undefined ? { binaryBytes: size } : { value: text }),
      ...(label !== '' ? { label } : {}),
      ...(params ? { params: p.params.slice(1) } : {}),
    });
  }
  for (const p of card.props) {
    if (p.name !== 'X-ABLABEL') continue;
    const value = unescapeText(p.value).trim();
    const params = splitParams(p.params).some((raw) => saysMore(raw, false));
    // The first label of a line that is shown is shown with it.
    const shown = p.group !== undefined && labels.get(p.group) === p && labelShown.has(p.group);
    if (params || (!shown && value !== '')) {
      add(p, { value, ...(params ? { params: p.params.slice(1) } : {}) });
    }
  }
  return out;
}

export function describeGroup(card: ParsedCard): GroupData {
  const uid = find(card, 'UID');
  const fn = find(card, 'FN');
  return {
    uid: uid ? unescapeText(uid.value).trim() : '',
    name: fn ? unescapeText(fn.value).trim() : '',
    memberUids: all(card, 'X-ADDRESSBOOKSERVER-MEMBER').map((p) =>
      p.value.trim().replace(/^urn:uuid:/i, ''),
    ),
  };
}

/* ---------------------------------------------------------------- photo */

/** Largest photo written. iCloud reports a max-image-size of 229376 bytes. */
export const MAX_PHOTO_BYTES = 200 * 1024;

/** The type of a photo that may be written, by its signature. */
export function photoType(content: Buffer): 'PNG' | 'JPEG' | undefined {
  const start = content.toString('latin1', 0, 8);
  if (start === '\x89PNG\r\n\x1a\n') return 'PNG';
  return start.startsWith('\xff\xd8\xff') ? 'JPEG' : undefined;
}

/** The bytes of a PHOTO that holds its content, undefined for a URL or broken base64. */
export function inlinePhotoOf(prop: VProp): Buffer | undefined {
  const data = /^data:[^,]{0,200};base64,(.*)$/i.exec(prop.value);
  const encoding = paramNamed(prop, 'ENCODING')?.toUpperCase();
  const isUri = paramNamed(prop, 'VALUE')?.toUpperCase() === 'URI';
  const base64 = data
    ? data[1]!
    : !isUri && (encoding === 'B' || encoding === 'BASE64')
      ? prop.value
      : undefined;
  const compact = base64?.replace(/\s+/g, '');
  if (!compact || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return undefined;
  return Buffer.from(compact, 'base64');
}

/** The first PHOTO of a card: its content, or the URL iCloud stores it under. */
export function photoOf(card: ParsedCard): { content: Buffer } | { url: string } | undefined {
  const prop = find(card, 'PHOTO');
  if (!prop) return undefined;
  const content = inlinePhotoOf(prop);
  return content ? { content } : { url: unescapeText(prop.value).trim() };
}

/** The card with `photo` as its only photo, or without one for null. */
export function setPhoto(text: string, photo: Buffer | null, now: Date): string {
  const card = parseVCard(text);
  if (isGroup(card)) throw invalid('This id is a contact group, it has no photo.');
  const removed = all(card, 'PHOTO');
  card.props = card.props.filter((p) => p.name !== 'PHOTO');
  dropGroupLabels(card, removed);
  if (photo !== null) {
    const type = photoType(photo);
    if (type === undefined) throw invalid('The photo is not a PNG or JPEG image.');
    if (photo.length > MAX_PHOTO_BYTES) {
      throw invalid(`The photo has ${photo.length} bytes, at most ${MAX_PHOTO_BYTES} are stored.`);
    }
    card.props.push({
      name: 'PHOTO',
      params: `;ENCODING=b;TYPE=${type}`,
      value: photo.toString('base64'),
    });
  }
  stamp(card, now);
  return serializeVCard(card);
}

/* ---------------------------------------------------------------- write */

const PRODID = '-//Lejangt//icloud-mcp//EN';

export function newContactUid(): string {
  return randomUUID().toUpperCase();
}

function isoStamp(now: Date): string {
  return now.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function setScalar(
  card: ParsedCard,
  name: string,
  value: string | null | undefined,
  raw = false,
): void {
  if (value === undefined) return;
  const rest = card.props.filter((p) => p.name !== name);
  const index = card.props.findIndex((p) => p.name === name);
  if (value === null || value === '') {
    card.props = rest;
    return;
  }
  const prop: VProp = { name, params: '', value: raw ? value : escapeText(value) };
  if (index === -1) {
    card.props.push(prop);
  } else {
    // Keep the old parameters and group, the position stays.
    const old = card.props[index]!;
    card.props[index] = { ...old, value: prop.value };
  }
}

/** Drops the X-ABLabel lines of the groups of `removed` that have nothing else left. */
function dropGroupLabels(card: ParsedCard, removed: VProp[]): void {
  const groups = new Set(removed.map((p) => p.group).filter((g): g is string => g !== undefined));
  if (groups.size === 0) return;
  // Groups that still hold a property other than a label, counted in one pass.
  const used = new Set<string>();
  for (const q of card.props) {
    if (q.group !== undefined && q.name !== 'X-ABLABEL') used.add(q.group);
  }
  card.props = card.props.filter(
    (p) => !(p.group && groups.has(p.group) && p.name === 'X-ABLABEL' && !used.has(p.group)),
  );
}

function freeGroup(card: ParsedCard): string {
  const used = new Set(card.props.map((p) => p.group));
  for (let i = 1; ; i++) if (!used.has(`item${i}`)) return `item${i}`;
}

const STANDARD: Record<string, Record<string, string>> = {
  EMAIL: { home: 'HOME', work: 'WORK', other: 'OTHER' },
  TEL: { home: 'HOME', work: 'WORK', mobile: 'CELL', fax: 'FAX', other: 'OTHER' },
  URL: { home: 'HOME', work: 'WORK', other: 'OTHER' },
  ADR: { home: 'HOME', work: 'WORK', other: 'OTHER' },
};

/** Adds a property with a label: a TYPE for standard labels, Apple's grouped X-ABLabel for custom ones. */
function addLabeled(card: ParsedCard, name: string, value: string, type: string | undefined): void {
  const base = name === 'EMAIL' ? ['INTERNET'] : [];
  const std = type === undefined ? undefined : STANDARD[name]?.[type.toLowerCase()];
  if (type === undefined || std) {
    const types = [...base, ...(std ? [std] : [])];
    card.props.push({
      name,
      params: types.map((t) => `;TYPE=${t}`).join(''),
      value,
    });
    return;
  }
  const group = freeGroup(card);
  card.props.push({
    group,
    name,
    params: base.map((t) => `;TYPE=${t}`).join(''),
    value,
  });
  card.props.push({
    group,
    name: 'X-ABLABEL',
    rawName: 'X-ABLabel',
    params: '',
    value: escapeText(type),
  });
}

function checkLabel(type: string | undefined): void {
  // eslint-disable-next-line no-control-regex
  if (type !== undefined && (type.length > 40 || /[\u0000-\u001f\u007f]/.test(type))) {
    throw invalid(`The label ${shown(type)} is too long or has control characters.`);
  }
}

function replaceList(
  card: ParsedCard,
  name: string,
  items: Array<{ value: string; type?: string }>,
): void {
  const existing = all(card, name);
  const labels = labelsOf(card);
  const reusable = new Map<string, VProp>();
  for (const p of existing) reusable.set(unescapeText(p.value).trim().toLowerCase(), p);
  const kept = new Set<VProp>();
  const additions: Array<{ value: string; type?: string }> = [];
  for (const item of items) {
    checkLabel(item.type);
    const old = reusable.get(item.value.trim().toLowerCase());
    if (
      old &&
      !kept.has(old) &&
      (item.type === undefined || labelOf(labels, old) === item.type.toLowerCase())
    ) {
      kept.add(old);
    } else {
      additions.push(item);
    }
  }
  const removed = existing.filter((p) => !kept.has(p));
  const gone = new Set(removed);
  card.props = card.props.filter((p) => !gone.has(p));
  dropGroupLabels(card, removed);
  for (const item of additions) {
    const value = item.value.trim();
    // eslint-disable-next-line no-control-regex
    if (value === '' || /[\u0000-\u001f\u007f]/.test(value)) {
      throw invalid(
        `The ${name.toLowerCase()} value ${shown(item.value)} is empty or has control characters.`,
      );
    }
    addLabeled(card, name, escapeText(value), item.type);
  }
}

/** True when both name the same place: the same street in the same city, without a street the same rest. */
function samePlace(a: ContactAddress, b: ContactAddress): boolean {
  const same = (k: (typeof ADDRESS_PARTS)[number]) =>
    (a[k] ?? '').trim().toLowerCase() === (b[k] ?? '').trim().toLowerCase();
  if (a.street) return same('street') && same('city');
  return !b.street && same('city') && same('region') && same('postalCode') && same('country');
}

/**
 * The new addresses. One that names neither PO box nor extended address
 * keeps those of the old address at the same place, a caller that only
 * corrects a postal code does not know that they exist. An empty text
 * removes them.
 */
function replaceAddresses(card: ParsedCard, given: ContactAddress[]): void {
  const old = addressesOf(card, labelsOf(card));
  const items = given.map((a) => {
    const candidates = old.filter((o) => samePlace(a, o));
    const type = a.type?.toLowerCase();
    const match = candidates.find((o) => o.type === type) ?? candidates[0];
    if (match === undefined) return a;
    old.splice(old.indexOf(match), 1);
    const poBox = a.poBox ?? match.poBox;
    const extended = a.extended ?? match.extended;
    return {
      ...a,
      ...(poBox !== undefined ? { poBox } : {}),
      ...(extended !== undefined ? { extended } : {}),
    };
  });
  const removed = all(card, 'ADR');
  card.props = card.props.filter((p) => p.name !== 'ADR');
  dropGroupLabels(card, removed);
  for (const a of items) {
    checkLabel(a.type);
    if (!hasAddress(a)) {
      throw invalid(
        'An address needs at least one of poBox, extended, street, city, region, postalCode or country.',
      );
    }
    const value = ADDRESS_PARTS.map((k) => escapeText(a[k] ?? '')).join(';');
    addLabeled(card, 'ADR', value, a.type);
  }
}

function birthdayProp(card: ParsedCard, value: string | null | undefined): void {
  if (value === undefined) return;
  card.props = card.props.filter((p) => p.name !== 'BDAY');
  if (value === null || value === '') return;
  const full = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const short = /^--(\d{2})-(\d{2})$/.exec(value);
  const parts = full
    ? [full[1]!, full[2]!, full[3]!]
    : short
      ? ['1604', short[1]!, short[2]!]
      : undefined;
  if (!parts) throw invalid(`The birthday ${shown(value)} must look like 1990-05-17 or --05-17.`);
  const d = new Date(Date.UTC(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2])));
  if (d.getUTCMonth() !== Number(parts[1]) - 1 || d.getUTCDate() !== Number(parts[2])) {
    throw invalid(`The birthday ${shown(value)} is not a valid date.`);
  }
  card.props.push({
    name: 'BDAY',
    params: short ? ';X-APPLE-OMIT-YEAR=1604' : '',
    value: parts.join('-'),
  });
}

function composeDisplayName(d: Partial<ContactData>): string {
  const person = [d.prefix, d.givenName, d.middleName, d.familyName, d.suffix]
    .filter((p): p is string => Boolean(p))
    .join(' ');
  return person || d.organization || d.emails?.[0]?.value || d.nickname || '';
}

function applyFields(
  card: ParsedCard,
  input: ContactPatch,
  current: ContactData | undefined,
): void {
  const names = ['familyName', 'givenName', 'middleName', 'prefix', 'suffix'] as const;
  const nameTouched = names.some((k) => input[k] !== undefined);
  if (nameTouched) {
    const merged = Object.fromEntries(
      names.map((k) => [k, input[k] === undefined ? current?.[k] : (input[k] ?? undefined)]),
    ) as Partial<Record<(typeof names)[number], string>>;
    const value = names.map((k) => escapeText(merged[k] ?? '')).join(';');
    const old = find(card, 'N');
    if (old) old.value = value;
    else card.props.push({ name: 'N', params: '', value });
  }
  setScalar(card, 'NICKNAME', input.nickname);
  if (input.organization !== undefined) {
    const value = input.organization === null ? null : `${escapeText(input.organization)};`;
    // ORG is structured, the second component (department) stays empty.
    setScalar(card, 'ORG', input.organization === '' ? null : value, true);
  }
  setScalar(card, 'TITLE', input.title);
  setScalar(card, 'NOTE', input.notes);
  birthdayProp(card, input.birthday);
  if (input.emails) replaceList(card, 'EMAIL', input.emails);
  if (input.phones) replaceList(card, 'TEL', input.phones);
  if (input.urls) replaceList(card, 'URL', input.urls);
  if (input.addresses) replaceAddresses(card, input.addresses);

  // FN is required. A given displayName wins, otherwise it follows the name parts, or the organization of a company.
  const after = describeContact(card);
  const fallback = composeDisplayName(after);
  const personal = Boolean(after.givenName || after.familyName);
  if (input.displayName !== undefined && input.displayName !== null) {
    setScalar(card, 'FN', input.displayName);
  } else if (fallback !== '') {
    const stale = nameTouched || (input.organization !== undefined && !personal);
    if (find(card, 'FN') === undefined || stale) setScalar(card, 'FN', fallback);
  }
  if (find(card, 'FN') === undefined) {
    throw invalid(
      'A contact needs a name: displayName, givenName, familyName, organization or an email.',
    );
  }
  if (find(card, 'N') === undefined) card.props.push({ name: 'N', params: '', value: ';;;;' });
  const company = !after.givenName && !after.familyName && after.organization !== undefined;
  const showAs = find(card, 'X-ABSHOWAS');
  if (company && !showAs)
    card.props.push({ name: 'X-ABSHOWAS', rawName: 'X-ABShowAs', params: '', value: 'COMPANY' });
  if (!company && showAs?.value === 'COMPANY') card.props = card.props.filter((p) => p !== showAs);
}

function stamp(card: ParsedCard, now: Date): void {
  card.props = card.props.filter((p) => p.name !== 'REV');
  card.props.push({ name: 'REV', params: '', value: isoStamp(now) });
}

function head(uid: string): ParsedCard {
  return {
    props: [
      { name: 'VERSION', params: '', value: '3.0' },
      { name: 'PRODID', params: '', value: PRODID },
      { name: 'UID', params: '', value: escapeText(uid) },
    ],
  };
}

export function buildContact(
  input: ContactInput,
  now: Date,
  uid: string = newContactUid(),
): { text: string; uid: string } {
  const card = head(uid);
  card.props.push({ name: 'N', params: '', value: ';;;;' });
  applyFields(card, input, undefined);
  stamp(card, now);
  return { text: serializeVCard(card), uid };
}

export function updateContact(text: string, patch: ContactPatch, now: Date): string {
  const card = parseVCard(text);
  if (isGroup(card)) throw invalid('This id is a contact group, use the group tools.');
  applyFields(card, patch, describeContact(card));
  if (find(card, 'VERSION') === undefined)
    card.props.unshift({ name: 'VERSION', params: '', value: '3.0' });
  stamp(card, now);
  return serializeVCard(card);
}

/*
 * Member UIDs are written raw after `urn:uuid:`. They come from other vCards,
 * so a UID holding a line break would add lines to the group card.
 */
function checkMember(uid: string): string {
  // eslint-disable-next-line no-control-regex
  if (uid === '' || uid.length > 255 || /[\u0000-\u001f\u007f-\u009f]/.test(uid)) {
    // The UID comes from another card, untrusted data that is not quoted.
    throw invalid('A member contact has a UID that is empty, too long or has control characters.');
  }
  return uid;
}

export function buildGroup(
  name: string,
  memberUids: string[],
  now: Date,
  uid: string = newContactUid(),
): { text: string; uid: string } {
  const card = head(uid);
  const escaped = escapeText(name);
  card.props.push(
    { name: 'N', params: '', value: `${escaped};;;;` },
    { name: 'FN', params: '', value: escaped },
    { name: 'X-ADDRESSBOOKSERVER-KIND', params: '', value: 'group' },
  );
  for (const m of new Set(memberUids.map(checkMember))) {
    card.props.push({ name: 'X-ADDRESSBOOKSERVER-MEMBER', params: '', value: `urn:uuid:${m}` });
  }
  stamp(card, now);
  return { text: serializeVCard(card), uid };
}

export function updateGroup(
  text: string,
  change: { name?: string; addMembers?: string[]; removeMembers?: string[] },
  now: Date,
): string {
  const card = parseVCard(text);
  if (!isGroup(card)) throw invalid('This id is a contact, not a group.');
  if (change.name !== undefined) {
    const escaped = escapeText(change.name);
    setScalar(card, 'FN', change.name);
    const n = find(card, 'N');
    if (n) n.value = `${escaped};;;;`;
    else card.props.push({ name: 'N', params: '', value: `${escaped};;;;` });
  }
  const remove = new Set((change.removeMembers ?? []).map((m) => m.toLowerCase()));
  card.props = card.props.filter(
    (p) =>
      !(
        p.name === 'X-ADDRESSBOOKSERVER-MEMBER' &&
        remove.has(
          p.value
            .trim()
            .replace(/^urn:uuid:/i, '')
            .toLowerCase(),
        )
      ),
  );
  const have = new Set(describeGroup(card).memberUids.map((m) => m.toLowerCase()));
  for (const m of (change.addMembers ?? []).map(checkMember)) {
    if (have.has(m.toLowerCase())) continue;
    have.add(m.toLowerCase());
    card.props.push({ name: 'X-ADDRESSBOOKSERVER-MEMBER', params: '', value: `urn:uuid:${m}` });
  }
  stamp(card, now);
  return serializeVCard(card);
}
