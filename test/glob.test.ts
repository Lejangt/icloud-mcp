import { describe, expect, it } from 'vitest';
import {
  addressMatches,
  compileGlob,
  extractAddress,
  globPatternProblem,
  matchesAny,
  normalizeAddress,
  normalizeAddressPattern,
  normalizeDomain,
} from '../src/policy/glob.js';
import { underLimit } from './helpers/timing.js';

const cp = (...codes: number[]) => String.fromCodePoint(...codes);

describe('glob matching', () => {
  const m = (pattern: string, text: string) => compileGlob(pattern).matches(text);

  it('matches literally and case insensitively', () => {
    expect(m('Work', 'work')).toBe(true);
    expect(m('WORK', 'Work')).toBe(true);
    expect(m('Work', 'Workshop')).toBe(false);
    expect(m('Work', 'My Work')).toBe(false);
  });

  it('* stays within a path element, ** crosses /', () => {
    expect(m('Archive/*', 'Archive/2026')).toBe(true);
    expect(m('Archive/*', 'Archive/2026/Q1')).toBe(false);
    expect(m('Archive/**', 'Archive/2026/Q1')).toBe(true);
    expect(m('Archive/**', 'Archive/')).toBe(true);
    expect(m('*', 'INBOX')).toBe(true);
    expect(m('*', 'Archive/2026')).toBe(false);
    expect(m('**', 'Archive/2026')).toBe(true);
    expect(m('**/Spam', 'a/b/Spam')).toBe(true);
    expect(m('*@example.com', 'jane@example.com')).toBe(true);
  });

  it('? matches exactly one character but not /', () => {
    expect(m('Q?', 'Q1')).toBe(true);
    expect(m('Q?', 'Q12')).toBe(false);
    expect(m('a?b', 'a/b')).toBe(false);
  });

  it('treats regular expression syntax as literal characters', () => {
    expect(m('a.b', 'axb')).toBe(false);
    expect(m('a.b', 'a.b')).toBe(true);
    expect(m('[abc]', 'a')).toBe(false);
    expect(m('[abc]', '[abc]')).toBe(true);
    expect(m('(x|y)+', 'x')).toBe(false);
    expect(m('a\\*', 'a\\bc')).toBe(true);
  });

  it('compares NFC normalized text, so composed and decomposed forms are equal', () => {
    const composed = `Fam${cp(0xe9)}`;
    const decomposed = `Fame${cp(0x301)}`;
    expect(m(composed, decomposed)).toBe(true);
    expect(m(decomposed, composed)).toBe(true);
  });

  it('never matches control characters or overlong texts', () => {
    expect(m('*', `INBOX${cp(0)}`)).toBe(false);
    expect(m('**', 'a'.repeat(5000))).toBe(false);
  });

  it('stays fast on patterns that make regular expressions backtrack', () => {
    const { value, ms } = underLimit(
      () => [m('*a*a*a*a*a*a*a*a*b', 'a'.repeat(4000)), m('**a**a**a**a**b', 'a'.repeat(4000))],
      2000,
    );
    expect(value).toEqual([false, false]);
    expect(ms).toBeLessThan(2000);
  });

  it('refuses unusable patterns', () => {
    expect(globPatternProblem('')).toMatch(/empty/);
    expect(globPatternProblem('a\nb')).toMatch(/control/);
    expect(globPatternProblem('x'.repeat(257))).toMatch(/256/);
    expect(() => compileGlob('')).toThrow();
    expect(matchesAny([], 'INBOX')).toBe(false);
    expect(matchesAny(['Drafts', 'INBOX'], 'inbox')).toBe(true);
  });
});

describe('addresses', () => {
  it('normalizes the addr-spec to lower case with a punycode domain', () => {
    expect(normalizeAddress(' Jane.Doe@iCloud.COM ')).toBe('jane.doe@icloud.com');
    expect(normalizeAddress(`max@b${cp(0xfc)}cher.de`)).toBe('max@xn--bcher-kva.de');
    expect(normalizeAddress('jane@example.com.')).toBe('jane@example.com');
    expect(normalizeDomain('EXAMPLE.com')).toBe('example.com');
  });

  it('refuses everything that is not a plain address', () => {
    for (const bad of [
      'jane',
      '@example.com',
      'jane@',
      'jane@localhost',
      'Jane <jane@example.com>',
      '"jane doe"@example.com',
      'jane..doe@example.com',
      '.jane@example.com',
      'jane@exa_mple.com',
      'jane@-example.com',
      'jane@[192.0.2.1]',
      'jane@example.com\n',
      `j${cp(0xe4)}ne@example.com`,
      `jane@example.com${cp(0x202e)}`,
      'a@b@example.com',
      `${'a'.repeat(65)}@example.com`,
    ]) {
      expect(normalizeAddress(bad), JSON.stringify(bad)).toBeUndefined();
    }
  });

  it('extracts the address from a display name form', () => {
    expect(extractAddress('Jane Doe <Jane@Example.com>')).toBe('jane@example.com');
    expect(extractAddress('jane@example.com')).toBe('jane@example.com');
    expect(extractAddress('Jane <not an address>')).toBeUndefined();
  });

  it('normalizes patterns label by label', () => {
    expect(normalizeAddressPattern(`*@B${cp(0xfc)}cher.de`)).toBe('*@xn--bcher-kva.de');
    expect(normalizeAddressPattern('*@*.Example.com')).toBe('*@*.example.com');
  });

  it('*@example.com matches the domain but not subdomains or lookalikes', () => {
    const allowed = ['*@example.com'];
    expect(addressMatches(allowed, 'jane@example.com')).toBe(true);
    expect(addressMatches(allowed, 'JANE@EXAMPLE.COM')).toBe(true);
    expect(addressMatches(allowed, 'Jane Doe <jane@example.com>')).toBe(false);
    expect(addressMatches(allowed, 'jane@mail.example.com')).toBe(false);
    expect(addressMatches(allowed, 'jane@example.com.evil.net')).toBe(false);
    expect(addressMatches(allowed, 'jane@evilexample.com')).toBe(false);
    // Cyrillic a (U+0430) and Greek omicron (U+03BF) look like a and o.
    expect(addressMatches(allowed, `jane@ex${cp(0x430)}mple.com`)).toBe(false);
    expect(addressMatches(['*@google.com'], `jane@g${cp(0x3bf)}ogle.com`)).toBe(false);
    // A local part with a lookalike is not a plain ASCII address at all.
    expect(addressMatches(['*'], `j${cp(0x430)}ne@example.com`)).toBe(false);
  });

  it('subdomain patterns need an explicit *. label', () => {
    expect(addressMatches(['*@*.example.com'], 'jane@mail.example.com')).toBe(true);
    expect(addressMatches(['*@*.example.com'], 'jane@example.com')).toBe(false);
  });

  it('matches an IDN pattern against the punycode form and the reverse', () => {
    expect(addressMatches([`*@b${cp(0xfc)}cher.de`], 'max@xn--bcher-kva.de')).toBe(true);
    expect(addressMatches(['*@xn--bcher-kva.de'], `max@b${cp(0xfc)}cher.de`)).toBe(true);
  });

  it('never matches an invalid address, even with *', () => {
    expect(addressMatches(['*'], 'not an address')).toBe(false);
    expect(addressMatches(['*'], 'a@b@example.com')).toBe(false);
  });
});
