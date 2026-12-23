/*
 * Line ends of iCalendar and vCard text. Both formats end a line with CRLF,
 * but readers differ in what else they take for one: ical.js splits at LF
 * only and keeps a single CR inside the value, another reader starts a new
 * line there. A value could then hold an ORGANIZER or ATTENDEE that is
 * neither removed nor shown here and is acted on by iCloud.
 */

/** `text` with every line end (CRLF, CR or LF) as LF, for text from outside before it is parsed. */
export function unifyLineEnds(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

/** `text` with a single LF as CRLF, the line end both formats store. A single CR stays as it is. */
export function crlfLineEnds(text: string): string {
  return text.replace(/\r?\n/g, '\r\n');
}

/*
 * Of U+0080 to U+009F only U+0085 (next line) ends a line for some readers.
 * The others are common in real events as wrongly decoded Windows-1252
 * (U+0092 for an apostrophe) and must not block a change or an answer.
 */
const UNSAFE =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u0085]|\r(?!\n)|(?<!\r)\n/;

/**
 * True when `text` holds a control character other than tab, CRLF and the
 * harmless ones above, a single CR or LF included.
 */
export function hasUnsafeControls(text: string): boolean {
  return UNSAFE.test(text);
}
