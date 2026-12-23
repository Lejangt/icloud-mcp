import { INVISIBLE_CLASS } from './untrusted.js';

/*
 * Text a person reads before deciding: confirmation questions and the
 * approval page, docs/architecture.md, "Untrusted content and prompt
 * injection", item 5. Whoever cannot read a question confirms it blind, so
 * printable characters stay as they are. Everything that is invisible or
 * makes the text look like another one is shown as `\uXXXX`.
 *
 * displayText is for free text (subject, body, titles, notes, names).
 * displayIdentifier is for values where one look-alike letter means another
 * target (addresses, file names, links, ids). Applying displayText to the
 * result of either changes nothing, so a question can be escaped as a whole
 * after its values were.
 */

/** Every UTF-16 unit of `text` as `\uXXXX`. */
function escapeUnits(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    out += `\\u${text.charCodeAt(i).toString(16).padStart(4, '0')}`;
  }
  return out;
}

/** Every character outside printable ASCII as `\uXXXX`, for fixed texts and logs. */
export function printableAscii(text: string): string {
  return text.replace(/[^\x20-\x7e]/g, escapeUnits);
}

/*
 * Never shown as is: the characters the safety layer removes, every other
 * control, format, surrogate, private use and unassigned character (\p{C}),
 * every separator but the plain space (\p{Z}), the rest of what Unicode
 * tells programs to ignore (variation selectors, fillers), and three
 * symbols without a visible glyph: the braille blank, the object
 * replacement character and the musical null notehead.
 */
const HIDDEN = `(?! )[\\p{C}\\p{Z}\\p{Default_Ignorable_Code_Point}\\u2800\\ufffc\\u{1d159}${INVISIBLE_CLASS}]`;
const HIDDEN_CHAR = new RegExp(`^${HIDDEN}$`, 'u');
/** Digits, `#` and `*` count as emoji in Unicode, but only a keycap makes them one. */
const EMOJI = '(?![0-9#*])\\p{Emoji}';
const KEYCAP = '[0-9#*]\\ufe0f\\u20e3';
const EMOJI_RUN = `${EMOJI}(?:[\\ufe0e\\ufe0f\\p{Emoji_Modifier}]|\\u200d${EMOJI})+`;
const TOKENS = new RegExp(
  `${KEYCAP}|(?<emoji>${EMOJI_RUN})|(?<base>[\\p{L}\\p{N}])(?<marks>\\p{M}+)|\\p{M}|${HIDDEN}`,
  'gu',
);
const EMOJI_BASE = new RegExp(`^${EMOJI}$`, 'u');
const MODIFIER = /^\p{Emoji_Modifier}$/u;
/** The joined emoji Unicode recommends for interchange, no other sequence draws as one picture. */
const JOINED_EMOJI = new RegExp('^\\p{RGI_Emoji}$', 'v');
/** The longest recommended sequence has 10 code points. */
const MAX_EMOJI_UNITS = 24;
/** Combining marks shown after a letter or digit, more would pile up over the lines around it. */
const MAX_MARKS = 2;
/**
 * Longer texts are escaped as ASCII. No question shows that many characters
 * (MAX_OUTBOUND_TARGET_CHARS in src/server/confirm.ts), so the call is
 * refused anyway, and a long text of a sender cannot hold the event loop.
 */
const MAX_READABLE_UNITS = 40_000;

/** A run of emoji parts: kept when it is one known picture, else without its joiners. */
function emojiRun(run: string): string {
  if (run.includes('‍') && run.length <= MAX_EMOJI_UNITS && JOINED_EMOJI.test(run)) return run;
  let out = '';
  let previous = '';
  for (const ch of run) {
    const selector = ch === '︎' || ch === '️';
    const visible = selector ? EMOJI_BASE.test(previous) && !MODIFIER.test(previous) : ch !== '‍';
    out += visible ? ch : escapeUnits(ch);
    previous = ch;
  }
  return out;
}

/**
 * Free text for a person to read: letters of every script, digits,
 * punctuation, symbols and emoji as they are, everything hidden or
 * misleading as `\uXXXX`. A combining mark is only shown on a letter or
 * digit, so it cannot change a quote or prefix the question put before it.
 */
export function displayText(text: string): string {
  if (/^[\x20-\x7e]*$/.test(text)) return text;
  if (text.length > MAX_READABLE_UNITS) return printableAscii(text);
  return text.replace(TOKENS, (match: string, ...rest: unknown[]) => {
    const groups = rest.at(-1) as { emoji?: string; base?: string; marks?: string };
    if (groups.emoji !== undefined) return emojiRun(match);
    if (groups.base !== undefined && groups.marks !== undefined) {
      if (HIDDEN_CHAR.test(groups.base)) return escapeUnits(match);
      let shown = 0;
      let out = groups.base;
      for (const mark of groups.marks) {
        // Once one is escaped the next ones have no letter before them.
        const ok = shown >= 0 && shown < MAX_MARKS && !HIDDEN_CHAR.test(mark);
        shown = ok ? shown + 1 : -1;
        out += ok ? mark : escapeUnits(mark);
      }
      return out;
    }
    return match.endsWith('⃣') && match.length === 3 ? match : escapeUnits(match);
  });
}

/** Latin letters of European languages that are not a plain letter with an accent. */
const OTHER_LATIN = new Set('ßẞæÆœŒøØłŁđĐðÐþÞ');

/** True for a letter that is an ASCII letter with accents, in its composed form, or in OTHER_LATIN. */
function isAccentedLatin(ch: string): boolean {
  return (
    OTHER_LATIN.has(ch) ||
    (/^\p{L}$/u.test(ch) &&
      ch.normalize('NFC') === ch &&
      /^[A-Za-z]\p{M}{1,2}$/u.test(ch.normalize('NFD')))
  );
}

/**
 * An address, file name, link or id for a person to read: printable ASCII
 * and Latin letters with accents as they are, everything else as `\uXXXX`.
 * Letters of other scripts, and Latin ones that only imitate another letter
 * (full width, dotless i, script g), can make a name look like a known one.
 */
export function displayIdentifier(text: string): string {
  if (/^[\x20-\x7e]*$/.test(text)) return text;
  if (text.length > MAX_READABLE_UNITS) return printableAscii(text);
  return text.replace(
    /([A-Za-z])(\p{M}+)|[^\x20-\x7e]/gu,
    (match, base?: string, marks?: string) => {
      // macOS writes file names decomposed, a letter and its accent as two characters.
      if (base !== undefined && marks !== undefined) {
        return marks.length <= MAX_MARKS && isAccentedLatin(match.normalize('NFC'))
          ? match
          : base + escapeUnits(marks);
      }
      return isAccentedLatin(match) ? match : escapeUnits(match);
    },
  );
}
