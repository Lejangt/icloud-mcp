import type { MailAddress, MessageSummary } from '../../icloud/types.js';
import { formatMessageId } from './ids.js';

/*
 * Addresses, summaries and subjects of messages as results and as header values.
 */

export const MAX_SUBJECT_CHARS = 900;

// eslint-disable-next-line no-control-regex
export const HEADER_BREAKING = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;

export function addressOut(list: MailAddress[]): Array<{ name?: string; address: string }> {
  return list.map((a) => ({ ...(a.name ? { name: a.name } : {}), address: a.address }));
}

export function summaryOut(s: MessageSummary) {
  return {
    id: formatMessageId(s.ref),
    date: s.date?.toISOString() ?? null,
    from: addressOut(s.from),
    to: addressOut(s.to),
    cc: addressOut(s.cc),
    subject: s.subject ?? '',
    flags: s.flags,
    size: s.size ?? null,
    hasAttachments: s.hasAttachments,
    ...(s.preview !== undefined ? { preview: s.preview } : {}),
  };
}

/** A subject from a message as a header value: no line breaks or controls, bounded. */
export function headerText(value: string | undefined): string {
  return (value ?? '').replace(HEADER_BREAKING, ' ').trim().slice(0, MAX_SUBJECT_CHARS);
}

export function prefixed(prefix: string, subject: string | undefined): string {
  const clean = headerText(subject);
  return new RegExp(`^${prefix}:`, 'i').test(clean) ? clean : `${prefix}: ${clean}`.trim();
}

export function formatAddresses(list: MailAddress[]): string {
  return list.map((a) => (a.name ? `${headerText(a.name)} <${a.address}>` : a.address)).join(', ');
}
