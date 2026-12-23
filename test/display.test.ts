import { describe, expect, it } from 'vitest';
import { displayIdentifier, displayText, printableAscii } from '../src/safety/display.js';
import { approvalContent, confirmMessage, textPart } from '../src/server/confirm.js';
import { quote, quoteText } from '../src/tools/targets.js';

/*
 * What a person sees in a confirmation question (src/safety/display.ts):
 * printable text as it is, hidden and misleading characters escaped. Code
 * points are written as numbers, so the source shows what is tested.
 */

const cp = (...points: number[]) => String.fromCodePoint(...points);
const escaped = (text: string) => printableAscii(text);

describe('displayText', () => {
  it('shows text, punctuation, symbols and letters of every script as they are', () => {
    for (const text of [
      'Grüße aus Köln, Straße 5, 20 € – „bis später“ …',
      'Příliš žluťoučký kůň',
      'Добрый день',
      '你好，世界',
      'שלום',
      'नमस्ते',
      'x² ≤ 5 ½ © ™',
      `u${cp(0x308)}ber`,
    ]) {
      expect(displayText(text)).toBe(text);
    }
  });

  it('shows emoji with their valid sequences', () => {
    for (const emoji of [
      cp(0x1f600),
      cp(0x2764, 0xfe0f),
      cp(0x21a9, 0xfe0e),
      cp(0x1f44d, 0x1f3fd),
      cp(0x31, 0xfe0f, 0x20e3),
      cp(0x1f1e9, 0x1f1ea),
      cp(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467, 0x200d, 0x1f466),
      cp(0x1f3f3, 0xfe0f, 0x200d, 0x1f308),
    ]) {
      expect(displayText(`a ${emoji} b`)).toBe(`a ${emoji} b`);
    }
  });

  it('escapes everything invisible or misleading', () => {
    const hidden = {
      nul: 0x0, tab: 0x9, lineFeed: 0xa, escape: 0x1b, nel: 0x85, nbsp: 0xa0, softHyphen: 0xad,
      graphemeJoiner: 0x34f, arabicLetterMark: 0x61c, hangulFiller: 0x3164, thinSpace: 0x2009,
      zeroWidthSpace: 0x200b, nonJoiner: 0x200c, joiner: 0x200d, rightToLeftMark: 0x200f,
      lineSeparator: 0x2028, override: 0x202e, isolate: 0x2067, wordJoiner: 0x2060,
      ideographicSpace: 0x3000, brailleBlank: 0x2800, selector: 0xfe0f, byteOrderMark: 0xfeff,
      objectReplacement: 0xfffc, privateUse: 0xe000, unassigned: 0x378, tag: 0xe0041,
      selectorSupplement: 0xe0101, privatePlane: 0x100000,
    }; // prettier-ignore
    for (const [name, point] of Object.entries(hidden)) {
      const ch = cp(point);
      expect(displayText(`a${ch}b`), name).toBe(`a${escaped(ch)}b`);
      expect(displayIdentifier(`a${ch}b`), name).toBe(`a${escaped(ch)}b`);
    }
    expect(displayText('a\ud83db')).toBe('a\\ud83db');
  });

  it('escapes joiners and selectors that form no known emoji', () => {
    const man = cp(0x1f468);
    expect(displayText(`${man}\u200d${man}\u200d${man}`)).toBe(`${man}\\u200d${man}\\u200d${man}`);
    expect(displayText('1\ufe0f')).toBe('1\\ufe0f');
    expect(displayText(cp(0x2764, 0xfe0f, 0xfe0f))).toBe(`${cp(0x2764, 0xfe0f)}\\ufe0f`);
    // The flag of England is spelled with tag characters, which can carry hidden text.
    const flag = displayText(cp(0x1f3f4, 0xe0067, 0xe0062, 0xe0065, 0xe006e, 0xe0067, 0xe007f));
    expect(flag).toMatch(/^\u{1f3f4}[\x20-\x7e]+$/u);
  });

  it('shows at most two combining marks, and none without a letter before it', () => {
    const mark = cp(0x301);
    expect(displayText(`a${mark.repeat(2)}`)).toBe(`a${mark.repeat(2)}`);
    expect(displayText(`a${mark.repeat(5)}b`)).toBe(`a${mark.repeat(2)}${'\\u0301'.repeat(3)}b`);
    // It would strike through the quote or prefix that the question puts before a value.
    expect(displayText(`"${cp(0x338)}x"`)).toBe('"\\u0338x"');
    expect(quoteText(`${mark}x`)).toBe('"\\u0301x"');
  });

  it('changes nothing when it is applied again, also after displayIdentifier', () => {
    const pieces = [
      'a', '1', '"', '\\', ' ', 'ü', 'д', cp(0x301), cp(0x20e3), '\u200d', '\ufe0f', '\u202e',
      cp(0x1f468), cp(0x1f3fd), cp(0x2764), cp(0x1f1e9), cp(0xe0067), '\ud83d', cp(0x3164),
    ]; // prettier-ignore
    let seed = 7;
    const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648);
    for (let i = 0; i < 5000; i++) {
      const text = Array.from({ length: 8 }, () => pieces[(next() >> 8) % pieces.length]).join('');
      const once = displayText(text);
      expect(displayText(once), JSON.stringify(text)).toBe(once);
      const id = displayIdentifier(text);
      expect(displayText(id), JSON.stringify(text)).toBe(id);
    }
  });

  it('stays fast on long hostile text', () => {
    const start = performance.now();
    for (const piece of [`${cp(0x1f468)}\u200d`, cp(0x1f1e9), `a${cp(0x301)}`, '\u200b']) {
      displayText(piece.repeat(200_000));
      displayText(piece.repeat(Math.floor(40_000 / piece.length)));
    }
    expect(performance.now() - start).toBeLessThan(5_000);
  });
});

describe('displayIdentifier', () => {
  it('shows ASCII and accented Latin letters, composed or not', () => {
    for (const name of [
      'Übersicht Größe.pdf',
      'año-français-Łódź-Ærø.txt',
      `Mu${cp(0x308)}ller.pdf`,
      'jörg@example.com',
    ]) {
      expect(displayIdentifier(name)).toBe(name);
    }
  });

  it('escapes other scripts and Latin letters that imitate another one', () => {
    const lookalikes = {
      cyrillicA: 0x430, greekOmicron: 0x3bf, fullWidthA: 0xff41, dotlessI: 0x131, scriptG: 0x261,
      longS: 0x17f, kelvin: 0x212a, click: 0x1c3, mathA: 0x1d41a, divisionSlash: 0x2215,
      dotLeader: 0x2024,
    }; // prettier-ignore
    for (const [name, point] of Object.entries(lookalikes)) {
      expect(displayIdentifier(`p${cp(point)}y`), name).toBe(`p${escaped(cp(point))}y`);
    }
    // An overlay is no accent, and marks do not pile up.
    expect(displayIdentifier(`a${cp(0x338)}`)).toBe('a\\u0338');
    expect(displayIdentifier(`a${cp(0x308, 0x301, 0x301)}`)).toBe('a\\u0308\\u0301\\u0301');
  });
});

describe('questions and the approval page', () => {
  const target =
    `to ${quote(`b${cp(0x43e)}b@example.com`)}; subject ${quoteText('Grüße "Q4" 🎉')}; ` +
    textPart('body', `Schöne Grüße\n${cp(0x202e)}Jörg`);

  it('are readable, and an address with a look-alike letter stands out', () => {
    const message = confirmMessage({ tool: 't', account: 'lab', kind: 'outbound', target });
    expect(message).toContain(
      'to "b\\u043eb@example.com"; subject "Grüße \\"Q4\\" 🎉"; body below',
    );
    expect(message).toMatch(/\| Schöne Grüße\n\| \\u202eJörg$/);
    const page = approvalContent(target);
    expect(message).toContain(page.summary!);
    expect(message.endsWith(page.text!)).toBe(true);
  });

  it('refuse a text that is too long before looking at its characters', () => {
    const start = performance.now();
    expect(() => textPart('body', `${cp(0x1f468)}\u200d`.repeat(500_000))).toThrow(
      /at most 20000 are shown and nothing is cut/,
    );
    expect(performance.now() - start).toBeLessThan(2_000);
  });
});
