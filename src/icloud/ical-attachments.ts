import ICAL from 'ical.js';
import { ICloudError } from './errors.js';
import { parseObject } from './ical.js';

/*
 * The ATTACH properties of an event. Runs in the worker (ical-tasks.ts).
 * Three kinds: `managed` (RFC 8607, a MANAGED-ID and a URL iCloud made),
 * `inline` (the content as BASE64 in the event) and `link` (any other URL,
 * written by whoever wrote the event and never requested by this server).
 */

/** Most attachments of an event that are looked at. */
export const MAX_EVENT_ATTACHMENTS = 100;
const MAX_NAME_CHARS = 255;
const MAX_URL_CHARS = 4096;

export interface EventAttachment {
  /** Position in the event, how an inline attachment is named in a call. */
  index: number;
  kind: 'managed' | 'inline' | 'link';
  managedId?: string;
  filename?: string;
  contentType?: string;
  /** Bytes, as the event says (SIZE) or counted for inline content. */
  size?: number;
  /** The URL, for `managed` and `link`. */
  url?: string;
}

function paramOf(prop: ICAL.Property, name: string, max: number): string | undefined {
  const raw = ((prop.jCal[1] ?? {}) as Record<string, unknown>)[name];
  return typeof raw === 'string' && raw !== '' && raw.length <= max ? raw : undefined;
}

function isInline(prop: ICAL.Property): boolean {
  return (
    String(prop.jCal[2]) === 'binary' || paramOf(prop, 'encoding', 20)?.toUpperCase() === 'BASE64'
  );
}

/** Attachments of the master and of every changed occurrence, a managed one listed once. */
function attachProps(text: string): ICAL.Property[] {
  const obj = parseObject(text, 'VEVENT');
  const out: ICAL.Property[] = [];
  const seen = new Set<string>();
  for (const comp of [obj.master, ...obj.overrides]) {
    for (const prop of comp.getAllProperties('attach')) {
      if (out.length >= MAX_EVENT_ATTACHMENTS) return out;
      const id = paramOf(prop, 'managed-id', MAX_NAME_CHARS);
      if (id !== undefined && seen.has(id)) continue;
      if (id !== undefined) seen.add(id);
      out.push(prop);
    }
  }
  return out;
}

function base64Bytes(value: string): number {
  return Buffer.byteLength(value, 'base64');
}

export function eventAttachments(text: string): EventAttachment[] {
  return attachProps(text).map((prop, index) => {
    const value = prop.jCal[3];
    const inline = isInline(prop);
    const url =
      !inline && typeof value === 'string' && value.length <= MAX_URL_CHARS ? value : undefined;
    const managedId = inline ? undefined : paramOf(prop, 'managed-id', MAX_NAME_CHARS);
    const filename =
      paramOf(prop, 'filename', MAX_NAME_CHARS) ?? paramOf(prop, 'x-filename', MAX_NAME_CHARS);
    const contentType = paramOf(prop, 'fmttype', 200);
    const declared = paramOf(prop, 'size', 15);
    const size = inline
      ? base64Bytes(typeof value === 'string' ? value : '')
      : declared !== undefined && /^\d+$/.test(declared)
        ? Number(declared)
        : undefined;
    return {
      index,
      kind: inline ? ('inline' as const) : managedId !== undefined ? 'managed' : 'link',
      ...(managedId !== undefined ? { managedId } : {}),
      ...(filename !== undefined ? { filename } : {}),
      ...(contentType !== undefined ? { contentType } : {}),
      ...(size !== undefined ? { size } : {}),
      ...(url !== undefined ? { url } : {}),
    };
  });
}

/** The base64 text of the inline attachment at `index` of eventAttachments. */
export function inlineAttachment(text: string, index: number): string {
  const prop = attachProps(text)[index];
  const value = prop?.jCal[3];
  if (!prop || !isInline(prop) || typeof value !== 'string') {
    throw new ICloudError('The event has no inline attachment at this position.', {
      service: 'caldav',
      code: 'not-found',
    });
  }
  return value;
}
