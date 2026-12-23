import { domainToASCII } from 'node:url';

/*
 * Glob matching for calendar names and ids, mailbox paths and mail
 * addresses, as documented in docs/architecture.md (Access control):
 *
 * - case insensitive (both sides NFC normalized and lower cased)
 * - `*` matches any run of characters except `/`
 * - `**` matches any run of characters including `/`
 * - `?` matches exactly one character except `/`
 * - everything else matches literally, there are no classes or escapes
 *
 * Matching is a dynamic programme over code points, O(pattern x text), so
 * a pattern like `*a*a*a*a*b` cannot cause the exponential backtracking a
 * regular expression would.
 */

export const MAX_PATTERN_LENGTH = 256;
/** Texts longer than this never match, so a crafted name cannot make matching expensive. */
export const MAX_MATCH_TEXT_LENGTH = 4096;

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

type Token =
  { kind: 'lit'; ch: string } | { kind: 'star' } | { kind: 'globstar' } | { kind: 'one' };

function fold(text: string): string {
  return text.normalize('NFC').toLowerCase();
}

/** The reason a pattern is not usable, or undefined when it is fine. */
export function globPatternProblem(pattern: string): string | undefined {
  if (pattern.length === 0) return 'pattern must not be empty';
  if (pattern.length > MAX_PATTERN_LENGTH) {
    return `pattern must be at most ${MAX_PATTERN_LENGTH} characters`;
  }
  if (CONTROL.test(pattern)) return 'pattern must not contain control characters';
  return undefined;
}

function tokenize(pattern: string): Token[] {
  const chars = [...fold(pattern)];
  const tokens: Token[] = [];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    if (ch === '*') {
      if (chars[i + 1] === '*') {
        while (chars[i + 1] === '*') i++;
        tokens.push({ kind: 'globstar' });
      } else {
        tokens.push({ kind: 'star' });
      }
    } else if (ch === '?') {
      tokens.push({ kind: 'one' });
    } else {
      tokens.push({ kind: 'lit', ch });
    }
  }
  return tokens;
}

function matchTokens(tokens: Token[], text: string[]): boolean {
  // prev[j]: tokens[0..i) match text[0..j)
  let prev = new Array<boolean>(text.length + 1).fill(false);
  prev[0] = true;
  for (const token of tokens) {
    const next = new Array<boolean>(text.length + 1).fill(false);
    if (token.kind === 'star' || token.kind === 'globstar') {
      next[0] = prev[0]!;
      for (let j = 1; j <= text.length; j++) {
        const crossesSlash = token.kind === 'star' && text[j - 1] === '/';
        next[j] = prev[j]! || (!crossesSlash && next[j - 1]!);
      }
    } else {
      for (let j = 1; j <= text.length; j++) {
        if (!prev[j - 1]) continue;
        const ch = text[j - 1]!;
        next[j] = token.kind === 'one' ? ch !== '/' : ch === token.ch;
      }
    }
    prev = next;
  }
  return prev[text.length]!;
}

/** A compiled glob pattern. */
export interface Glob {
  readonly pattern: string;
  matches(text: string): boolean;
}

export function compileGlob(pattern: string): Glob {
  const problem = globPatternProblem(pattern);
  if (problem) throw new Error(`invalid glob pattern: ${problem}`);
  const tokens = tokenize(pattern);
  return {
    pattern,
    matches(text: string): boolean {
      if (text.length > MAX_MATCH_TEXT_LENGTH || CONTROL.test(text)) return false;
      return matchTokens(tokens, [...fold(text)]);
    },
  };
}

/** True when `text` matches any of the patterns. An empty list matches nothing. */
export function matchesAny(patterns: readonly string[], text: string): boolean {
  return patterns.some((p) => compileGlob(p).matches(text));
}

/*
 * Addresses. Only the addr-spec is compared: the local part as dot-atom of
 * printable ASCII (RFC 5322 atext), the domain as host name, converted to
 * punycode with domainToASCII. Quoted local parts, IP literals, comments and
 * non-ASCII local parts are refused: they are rare in practice and each one
 * is a way to make two addresses look alike in a confirmation question.
 */

const ATEXT = "A-Za-z0-9!#$%&'*+\\-/=?^_`{|}~";
const LOCAL_PART = new RegExp(`^[${ATEXT}]+(\\.[${ATEXT}]+)*$`);
const DOMAIN_LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;
const MAX_ADDRESS_LENGTH = 254;

/**
 * Normalizes a host name: NFC, lower case, a trailing dot removed, IDN
 * labels in punycode. Undefined when it is not a valid DNS name with at
 * least two labels.
 */
export function normalizeDomain(domain: string): string | undefined {
  if (domain.length === 0 || domain.length > 253 || CONTROL.test(domain)) return undefined;
  const ascii = domainToASCII(domain.normalize('NFC').replace(/\.$/, ''));
  if (!ascii) return undefined;
  const lower = ascii.toLowerCase();
  const labels = lower.split('.');
  if (labels.length < 2 || !labels.every((l) => DOMAIN_LABEL.test(l))) return undefined;
  return lower;
}

/**
 * The normalized addr-spec (`local@domain`, lower case, domain in punycode),
 * or undefined when `input` is not a plain address. Surrounding white space
 * is ignored, display names are not accepted here (see extractAddress).
 */
export function normalizeAddress(input: string): string | undefined {
  // A line break is refused, not trimmed: it would be a header injection downstream.
  if (CONTROL.test(input)) return undefined;
  const value = input.trim();
  if (value.length === 0 || value.length > MAX_ADDRESS_LENGTH) return undefined;
  const at = value.lastIndexOf('@');
  if (at <= 0 || at === value.length - 1) return undefined;
  const local = value.slice(0, at);
  if (local.length > 64 || !LOCAL_PART.test(local)) return undefined;
  const domain = normalizeDomain(value.slice(at + 1));
  if (!domain) return undefined;
  return `${local.toLowerCase()}@${domain}`;
}

/** True when `input` is a plain addr-spec this server accepts. */
export function isAddress(input: string): boolean {
  return normalizeAddress(input) !== undefined;
}

/**
 * The addr-spec of `Name <local@domain>` or of a plain address, normalized.
 * The display name is ignored. Undefined when no valid address is found.
 */
export function extractAddress(input: string): string | undefined {
  const value = input.trim();
  const open = value.lastIndexOf('<');
  if (open !== -1 && value.endsWith('>')) {
    return normalizeAddress(value.slice(open + 1, -1));
  }
  return normalizeAddress(value);
}

/**
 * Normalizes an address glob pattern like the addresses it is compared with:
 * lower case, and the domain part converted label by label to punycode,
 * except labels that contain `*` or `?`.
 */
export function normalizeAddressPattern(pattern: string): string {
  const value = fold(pattern.trim());
  const at = value.lastIndexOf('@');
  if (at === -1) return value;
  const labels = value
    .slice(at + 1)
    .split('.')
    .map((label) => {
      if (label === '' || /[*?]/.test(label) || /^[\x20-\x7e]*$/.test(label)) return label;
      return domainToASCII(label) || label;
    });
  return `${value.slice(0, at)}@${labels.join('.')}`;
}

/**
 * True when the address matches one of the patterns. The address is
 * normalized first, an invalid address never matches. `*@example.com`
 * matches `jane@example.com` but not `jane@mail.example.com`.
 */
export function addressMatches(patterns: readonly string[], address: string): boolean {
  const normalized = normalizeAddress(address);
  if (!normalized) return false;
  return patterns.some((p) => compileGlob(normalizeAddressPattern(p)).matches(normalized));
}
