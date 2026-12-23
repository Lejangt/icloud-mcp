import { Parser } from 'htmlparser2';

/*
 * HTML to visible text, docs/architecture.md, "Untrusted content and prompt
 * injection", item 3. Content a mail client would not show is removed and
 * counted, because hidden text is the classic carrier for instructions
 * aimed at an agent. Remote resources are never fetched: links become
 * `text <url>`, images `[image: alt]` without their URL.
 *
 * Styles are evaluated like a browser would for the properties that hide
 * text: inline styles plus the rules of <style> blocks that apply on every
 * screen (see "style sheets" below), with !important, CSS escapes, comments
 * and calc() handled. Display, opacity, clipping, a scale to nothing and
 * offscreen positions hide an element with all of its children, so does a
 * closed <details> for everything but its summary. Visibility, a tiny font
 * size and text that nothing paints (transparent color or fill, or the
 * color of its background) are inherited but a child can undo them (a
 * child with `visibility:visible` or `font-size:14px` is shown again), as
 * in a browser. Rules that could hide text but cannot be evaluated with
 * certainty never remove text, they produce a warning.
 */

export interface VisibleText {
  text: string;
  /**
   * Number of hidden elements and comments whose text was removed because a
   * mail client would not show it. Nested hidden elements count once.
   */
  hiddenRemoved: number;
  /**
   * Style sheet rules that could hide text but were not evaluated, so text
   * they hide may be included. Absent when there is nothing to say. Pass
   * them on as `warnings` of the tool safety report (src/safety/untrusted.ts).
   */
  warnings?: string[];
}

export interface HtmlOptions {
  /**
   * safety.untrustedContent.removeHiddenHtml. False keeps text that styles or
   * the hidden attribute hide. Elements that never render text (script,
   * style, head and similar) and comments are dropped either way.
   */
  removeHidden?: boolean;
  /** HTML beyond this many characters is not converted, default MAX_HTML_CHARS. */
  maxInputChars?: number;
}

/** 2 MB of HTML is far more than any real message body, the rest is cut with a note. */
export const MAX_HTML_CHARS = 2_000_000;
/** CSS of <style> blocks beyond this is ignored. */
const MAX_CSS_CHARS = 200_000;
/** Longest link URL shown, tracking links can be very long. */
const MAX_URL_CHARS = 2048;

/** Elements whose content is never shown. */
const HIDDEN_ELEMENTS = new Set([
  'script', 'style', 'head', 'title', 'template', 'noscript', 'object', 'iframe', 'frame',
  'frameset', 'embed', 'svg', 'math', 'applet', 'audio', 'video', 'canvas', 'datalist',
]); // prettier-ignore

const BLOCK_ELEMENTS = new Set([
  'address', 'article', 'aside', 'blockquote', 'center', 'dd', 'details', 'dialog', 'div', 'dl',
  'dt', 'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'header', 'hgroup', 'hr', 'li', 'main', 'menu', 'nav', 'ol', 'p', 'pre', 'section', 'summary',
  'table', 'tr', 'ul', 'caption', 'body', 'html',
]); // prettier-ignore

const VOID_ELEMENTS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source',
  'track', 'wbr', 'param', 'keygen',
]); // prettier-ignore

/* Placeholders that survive the white space cleanup: a kept space, line break and tab. */
const KEPT_SPACE = '\u0001';
const KEPT_BREAK = '\u0002';
const KEPT_TAB = '\u0003';

/** Replaces the placeholders, without control characters in a regular expression. */
function replacePlaceholders(text: string, space = '', lineBreak = '', tab = ''): string {
  // Most text has none, three scans cost less than three splits.
  if (!text.includes(KEPT_SPACE) && !text.includes(KEPT_BREAK) && !text.includes(KEPT_TAB)) {
    return text;
  }
  return text
    .split(KEPT_SPACE)
    .join(space)
    .split(KEPT_BREAK)
    .join(lineBreak)
    .split(KEPT_TAB)
    .join(tab);
}

// ---------------------------------------------------------------- CSS values

interface Declaration {
  value: string;
  important: boolean;
}
type Declarations = Map<string, Declaration>;
/** Shared and never written to, see declarationsFor(). */
const NO_DECLARATIONS: Declarations = new Map();

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, ' ');
}

/** Resolves CSS escapes: `d\69 splay` and `disp\lay` both read `display`. */
function decodeCssEscapes(text: string): string {
  return text.replace(
    /\\(?:([0-9a-fA-F]{1,6})[ \t\n\r\f]?|([^\n\r\f0-9a-fA-F]))/g,
    (_m, hex, ch) => {
      if (hex !== undefined) {
        const cp = Number.parseInt(hex as string, 16);
        return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '�';
      }
      return ch as string;
    },
  );
}

/** Declarations of a style attribute or rule body, lower cased, the last one wins unless an earlier one is !important. */
export function parseDeclarations(style: string, into: Declarations = new Map()): Declarations {
  const text = decodeCssEscapes(stripCssComments(style));
  for (const part of text.split(';')) {
    const colon = part.indexOf(':');
    if (colon === -1) continue;
    const key = part.slice(0, colon).trim().toLowerCase();
    if (!/^-?[a-z][a-z0-9-]*$/.test(key)) continue;
    let value = part
      .slice(colon + 1)
      .trim()
      .toLowerCase();
    const important = /!\s*important\s*$/.test(value);
    if (important) value = value.replace(/!\s*important\s*$/, '').trim();
    value = value.replace(/\s+/g, ' ');
    setDeclaration(into, key, { value, important });
  }
  return into;
}

function setDeclaration(into: Declarations, key: string, decl: Declaration): void {
  const before = into.get(key);
  if (before?.important && !decl.important) return;
  into.set(key, decl);
}

function mergeDeclarations(into: Declarations, from: Declarations): void {
  for (const [key, decl] of from) setDeclaration(into, key, decl);
}

/** Splits a CSS value at white space outside parentheses: `rgb(0, 0, 0) url(x)` gives two tokens. */
function cssTokens(value: string): string[] {
  const tokens: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of value) {
    if (ch === '(') depth++;
    if (ch === ')') depth = Math.max(0, depth - 1);
    if (depth === 0 && (ch === ' ' || ch === ',')) {
      if (current) tokens.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

/*
 * The integer and fraction parts must not overlap (`\d+\.?\d*` would let a
 * long run of digits split in every possible way, quadratic backtracking).
 */
const NUMBER_SOURCE = '[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:e[+-]?\\d+)?';
const LENGTH = new RegExp(
  `^(${NUMBER_SOURCE})(px|pt|pc|in|cm|mm|q|em|rem|ex|ch|%|vw|vh|vmin|vmax)?$`,
);
const PLAIN_NUMBER = new RegExp(`^${NUMBER_SOURCE}$`);

interface Length {
  px: number;
  /** True for em, ex, ch and %, which are relative to the parent font size. */
  relative: boolean;
}

/** A CSS length in px (16px per em and 100%), undefined when it is not a length. */
function parseLength(value: string | undefined): Length | undefined {
  if (value === undefined) return undefined;
  const v = value.trim();
  if (MATH_FUNCTION.test(v)) {
    const r = evalMath(v);
    // A unitless result is not a length, a browser drops the declaration.
    return r === undefined || r.unitless ? undefined : { px: r.px, relative: r.relative };
  }
  const m = LENGTH.exec(v);
  if (!m) return undefined;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return undefined;
  switch (m[2]) {
    case undefined:
    case 'px':
      return { px: n, relative: false };
    case 'pt':
      return { px: (n * 4) / 3, relative: false };
    case 'pc':
      return { px: n * 16, relative: false };
    case 'in':
      return { px: n * 96, relative: false };
    case 'cm':
      return { px: (n * 96) / 2.54, relative: false };
    case 'mm':
      return { px: (n * 96) / 25.4, relative: false };
    case 'q':
      return { px: (n * 96) / 101.6, relative: false };
    case 'rem':
      return { px: n * 16, relative: false };
    case 'em':
      return { px: n * 16, relative: true };
    case 'ex':
    case 'ch':
      return { px: n * 8, relative: true };
    case '%':
      return { px: (n * 16) / 100, relative: true };
    default:
      // Viewport units: only zero is certain.
      return n === 0 ? { px: 0, relative: false } : undefined;
  }
}

// ------------------------------------------------------------ CSS math

/*
 * calc(), min(), max() and clamp() over lengths and numbers, so
 * `font-size:calc(0px)` or `font-size:min(0px, 12px)` count like `0px`.
 * A small recursive descent parser over sticky tokens: every token is
 * matched once at a fixed position, nothing backtracks. Anything it does not
 * understand gives undefined, the value then counts as unknown (not hidden).
 */

const MATH_FUNCTION = /^(?:-webkit-)?(?:calc|min|max|clamp)\(/;
const MAX_MATH_CHARS = 512;
const MAX_MATH_DEPTH = 16;
const MATH_TOKEN = new RegExp(
  `\\s*(?:(${NUMBER_SOURCE})([a-z%]*)|((?:-webkit-)?[a-z]+)\\(|([-+*/(),]))`,
  'y',
);

interface MathValue {
  px: number;
  relative: boolean;
  /** A plain number (a factor), not a length. */
  unitless: boolean;
}

type MathToken =
  | { kind: 'number'; value: number; unit: string }
  | { kind: 'function'; name: string }
  | { kind: 'op'; op: string };

function mathTokens(text: string): MathToken[] | undefined {
  const tokens: MathToken[] = [];
  MATH_TOKEN.lastIndex = 0;
  while (MATH_TOKEN.lastIndex < text.length) {
    const m = MATH_TOKEN.exec(text);
    if (!m) return undefined;
    if (m[1] !== undefined) tokens.push({ kind: 'number', value: Number(m[1]), unit: m[2] ?? '' });
    else if (m[3] !== undefined) tokens.push({ kind: 'function', name: m[3] });
    else tokens.push({ kind: 'op', op: m[4] ?? '' });
  }
  return tokens;
}

/** Value of a CSS math expression in px, undefined when it is not one this parser understands. */
function evalMath(text: string): MathValue | undefined {
  if (text.length > MAX_MATH_CHARS) return undefined;
  const tokens = mathTokens(text.trim());
  if (tokens === undefined) return undefined;
  let i = 0;
  const isOp = (op: string): boolean => {
    const t = tokens[i];
    return t !== undefined && t.kind === 'op' && t.op === op;
  };

  const primary = (depth: number): MathValue | undefined => {
    if (depth > MAX_MATH_DEPTH) return undefined;
    const t = tokens[i++];
    if (t === undefined) return undefined;
    if (t.kind === 'number') {
      if (!Number.isFinite(t.value)) return undefined;
      if (t.unit === '') return { px: t.value, relative: false, unitless: true };
      const len = parseLength(`${t.value}${t.unit}`);
      return len === undefined ? undefined : { ...len, unitless: false };
    }
    if (t.kind === 'op') {
      if (t.op !== '(') return undefined;
      const inner = sum(depth + 1);
      if (!isOp(')')) return undefined;
      i++;
      return inner;
    }
    const name = t.name.replace(/^-webkit-/, '');
    const args: MathValue[] = [];
    for (;;) {
      const arg = sum(depth + 1);
      if (arg === undefined) return undefined;
      args.push(arg);
      if (isOp(',')) {
        i++;
        continue;
      }
      if (!isOp(')')) return undefined;
      i++;
      break;
    }
    const unitless = args[0]!.unitless;
    if (args.some((a) => a.unitless !== unitless)) return undefined;
    const relative = args.some((a) => a.relative);
    const px = args.map((a) => a.px);
    switch (name) {
      case 'calc':
        return args.length === 1 ? args[0] : undefined;
      case 'min':
        return { px: Math.min(...px), relative, unitless };
      case 'max':
        return { px: Math.max(...px), relative, unitless };
      case 'clamp':
        return args.length === 3
          ? { px: Math.max(px[0]!, Math.min(px[1]!, px[2]!)), relative, unitless }
          : undefined;
      default:
        return undefined;
    }
  };

  const product = (depth: number): MathValue | undefined => {
    let left = primary(depth);
    while (left !== undefined && (isOp('*') || isOp('/'))) {
      const divide = isOp('/');
      i++;
      const right = primary(depth);
      if (right === undefined) return undefined;
      if (divide) {
        if (!right.unitless || right.px === 0) return undefined;
        left = { ...left, px: left.px / right.px };
      } else {
        if (!left.unitless && !right.unitless) return undefined;
        left = {
          px: left.px * right.px,
          relative: left.relative || right.relative,
          unitless: left.unitless && right.unitless,
        };
      }
    }
    return left;
  };

  const sum = (depth: number): MathValue | undefined => {
    let left = product(depth);
    while (left !== undefined && (isOp('+') || isOp('-'))) {
      const minus = isOp('-');
      i++;
      const right = product(depth);
      if (right === undefined || right.unitless !== left.unitless) return undefined;
      left = {
        px: minus ? left.px - right.px : left.px + right.px,
        relative: left.relative || right.relative,
        unitless: left.unitless,
      };
    }
    return left;
  };

  const result = sum(0);
  return result !== undefined && i === tokens.length && Number.isFinite(result.px)
    ? result
    : undefined;
}

/** A plain number or percentage (as a fraction), also through calc(), for scale factors and zoom. */
function parseFactor(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const v = value.trim();
  if (MATH_FUNCTION.test(v)) {
    const r = evalMath(v);
    return r?.unitless ? r.px : undefined;
  }
  const percent = v.endsWith('%');
  const number = percent ? v.slice(0, -1) : v;
  if (!PLAIN_NUMBER.test(number)) return undefined;
  const n = Number(number);
  return Number.isFinite(n) ? (percent ? n / 100 : n) : undefined;
}

/**
 * The top level functions of a CSS value with their argument text:
 * `translate(calc(-2000px)) scale(0.5)` gives translate and scale. A
 * single pass with a depth counter, so nesting and unclosed parentheses
 * cost linear time.
 */
function cssFunctions(value: string): Array<{ name: string; args: string }> {
  const out: Array<{ name: string; args: string }> = [];
  let i = 0;
  while (i < value.length) {
    const open = value.indexOf('(', i);
    if (open === -1) break;
    let start = open;
    while (start > i && /[a-z0-9-]/.test(value[start - 1]!)) start--;
    let depth = 1;
    let j = open + 1;
    for (; j < value.length && depth > 0; j++) {
      if (value[j] === '(') depth++;
      else if (value[j] === ')') depth--;
    }
    out.push({
      name: value.slice(start, open),
      args: value.slice(open + 1, depth === 0 ? j - 1 : j),
    });
    i = j;
  }
  return out;
}

function atMostPx(value: string | undefined, max: number): boolean {
  const len = parseLength(value);
  return len !== undefined && len.px <= max;
}

/** Font size of `font-size` or of the `font` shorthand (`font: 0/0 a`). */
function fontSize(d: Declarations): Length | undefined {
  const size = d.get('font-size');
  const font = d.get('font');
  // The later of both wins in a browser, the map keeps no order, so prefer the explicit property.
  if (size !== undefined) return parseLength(size.value);
  if (font === undefined) return undefined;
  for (const token of cssTokens(font.value)) {
    const first = token.split('/')[0] ?? '';
    // A unitless number in the shorthand is a weight (400, 700), except 0.
    if (/^[+-]?[\d.]+$/.test(first) && Number(first) !== 0) continue;
    const len = parseLength(first);
    if (len !== undefined) return len;
  }
  return undefined;
}

// -------------------------------------------------------------------- colors

interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

/* CSS named colors, name and hex value, so `color:white;background:#fff` compares as equal. */
const NAMED_COLORS = new Map<string, string>(
  (
    'aliceblue f0f8ff antiquewhite faebd7 aqua 00ffff aquamarine 7fffd4 azure f0ffff beige f5f5dc bisque ffe4c4 ' +
    'black 000000 blanchedalmond ffebcd blue 0000ff blueviolet 8a2be2 brown a52a2a burlywood deb887 cadetblue 5f9ea0 ' +
    'chartreuse 7fff00 chocolate d2691e coral ff7f50 cornflowerblue 6495ed cornsilk fff8dc crimson dc143c cyan 00ffff ' +
    'darkblue 00008b darkcyan 008b8b darkgoldenrod b8860b darkgray a9a9a9 darkgreen 006400 darkgrey a9a9a9 ' +
    'darkkhaki bdb76b darkmagenta 8b008b darkolivegreen 556b2f darkorange ff8c00 darkorchid 9932cc darkred 8b0000 ' +
    'darksalmon e9967a darkseagreen 8fbc8f darkslateblue 483d8b darkslategray 2f4f4f darkslategrey 2f4f4f ' +
    'darkturquoise 00ced1 darkviolet 9400d3 deeppink ff1493 deepskyblue 00bfff dimgray 696969 dimgrey 696969 ' +
    'dodgerblue 1e90ff firebrick b22222 floralwhite fffaf0 forestgreen 228b22 fuchsia ff00ff gainsboro dcdcdc ' +
    'ghostwhite f8f8ff gold ffd700 goldenrod daa520 gray 808080 green 008000 greenyellow adff2f grey 808080 ' +
    'honeydew f0fff0 hotpink ff69b4 indianred cd5c5c indigo 4b0082 ivory fffff0 khaki f0e68c lavender e6e6fa ' +
    'lavenderblush fff0f5 lawngreen 7cfc00 lemonchiffon fffacd lightblue add8e6 lightcoral f08080 lightcyan e0ffff ' +
    'lightgoldenrodyellow fafad2 lightgray d3d3d3 lightgreen 90ee90 lightgrey d3d3d3 lightpink ffb6c1 ' +
    'lightsalmon ffa07a lightseagreen 20b2aa lightskyblue 87cefa lightslategray 778899 lightslategrey 778899 ' +
    'lightsteelblue b0c4de lightyellow ffffe0 lime 00ff00 limegreen 32cd32 linen faf0e6 magenta ff00ff maroon 800000 ' +
    'mediumaquamarine 66cdaa mediumblue 0000cd mediumorchid ba55d3 mediumpurple 9370db mediumseagreen 3cb371 ' +
    'mediumslateblue 7b68ee mediumspringgreen 00fa9a mediumturquoise 48d1cc mediumvioletred c71585 ' +
    'midnightblue 191970 mintcream f5fffa mistyrose ffe4e1 moccasin ffe4b5 navajowhite ffdead navy 000080 ' +
    'oldlace fdf5e6 olive 808000 olivedrab 6b8e23 orange ffa500 orangered ff4500 orchid da70d6 palegoldenrod eee8aa ' +
    'palegreen 98fb98 paleturquoise afeeee palevioletred db7093 papayawhip ffefd5 peachpuff ffdab9 peru cd853f ' +
    'pink ffc0cb plum dda0dd powderblue b0e0e6 purple 800080 rebeccapurple 663399 red ff0000 rosybrown bc8f8f ' +
    'royalblue 4169e1 saddlebrown 8b4513 salmon fa8072 sandybrown f4a460 seagreen 2e8b57 seashell fff5ee ' +
    'sienna a0522d silver c0c0c0 skyblue 87ceeb slateblue 6a5acd slategray 708090 slategrey 708090 snow fffafa ' +
    'springgreen 00ff7f steelblue 4682b4 tan d2b48c teal 008080 thistle d8bfd8 tomato ff6347 turquoise 40e0d0 ' +
    'violet ee82ee wheat f5deb3 white ffffff whitesmoke f5f5f5 yellow ffff00 yellowgreen 9acd32'
  )
    .split(' ')
    .reduce<Array<[string, string]>>((pairs, word, i, all) => {
      if (i % 2 === 0) pairs.push([word, all[i + 1] ?? '000000']);
      return pairs;
    }, []),
);

function hexColor(hex: string): Rgba | undefined {
  if (!/^[0-9a-f]+$/.test(hex)) return undefined;
  const full =
    hex.length === 3 || hex.length === 4
      ? [...hex].map((c) => c + c).join('')
      : hex.length === 6 || hex.length === 8
        ? hex
        : undefined;
  if (full === undefined) return undefined;
  const byte = (i: number) => Number.parseInt(full.slice(i, i + 2), 16);
  return { r: byte(0), g: byte(2), b: byte(4), a: full.length === 8 ? byte(6) / 255 : 1 };
}

const CHANNEL = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))(%)?$/;

function channel(token: string, scale: number): number | undefined {
  const m = CHANNEL.exec(token);
  if (!m) return token === 'none' ? 0 : undefined;
  const n = Number(m[1]);
  return Math.min(scale, Math.max(0, m[2] ? (n / 100) * scale : n));
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const k = (n: number) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [f(0) * 255, f(8) * 255, f(4) * 255];
}

/** A CSS color value, undefined for anything else (currentcolor, gradients, variables). */
export function parseColor(value: string | undefined): Rgba | undefined {
  if (value === undefined) return undefined;
  const v = value.trim().toLowerCase();
  if (v === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
  if (v.startsWith('#')) return hexColor(v.slice(1));
  const named = NAMED_COLORS.get(v);
  if (named !== undefined) return hexColor(named);
  // No white space class before the argument group, it would overlap with it.
  const fn = /^(rgba?|hsla?)\(([^)]*)\)$/.exec(v);
  if (!fn) return undefined;
  const parts = fn[2]!.split(/[\s,/]+/).filter((p) => p.length > 0);
  if (parts.length < 3) return undefined;
  const alpha = parts[3] === undefined ? 1 : channel(parts[3], 1);
  if (alpha === undefined) return undefined;
  if (fn[1]!.startsWith('rgb')) {
    const [r, g, b] = parts.slice(0, 3).map((p) => channel(p, 255));
    if (r === undefined || g === undefined || b === undefined) return undefined;
    return { r, g, b, a: alpha };
  }
  const h = Number.parseFloat(parts[0]!.replace(/deg$/, ''));
  const s = channel(parts[1]!, 1);
  const l = channel(parts[2]!, 1);
  if (!Number.isFinite(h) || s === undefined || l === undefined) return undefined;
  const [r, g, b] = hslToRgb(((h % 360) + 360) % 360, s, l);
  return { r, g, b, a: alpha };
}

function luminance(c: Rgba): number {
  const lin = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
}

/*
 * Text counts as invisible when its contrast ratio (WCAG) against the
 * background is below 1.1: the same color in another notation gives 1,
 * #f5f5f5 on white about 1.09, light gray #eeeeee on white 1.16 stays.
 */
const MIN_CONTRAST = 1.1;
/*
 * A color with at most this alpha stays below MIN_CONTRAST on any
 * background: blended over white it gives about 1.09, over black 1.06. So
 * `rgba(0,0,0,0.03)` is as invisible as `transparent`.
 */
const INVISIBLE_ALPHA = 0.04;

function invisibleOn(text: Rgba, background: Rgba): boolean {
  if (text.a <= INVISIBLE_ALPHA) return true;
  const blend = (t: number, b: number) => t * text.a + b * (1 - text.a);
  const shown: Rgba = {
    r: blend(text.r, background.r),
    g: blend(text.g, background.g),
    b: blend(text.b, background.b),
    a: 1,
  };
  const l1 = luminance(shown);
  const l2 = luminance(background);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05) < MIN_CONTRAST;
}

/*
 * Background of the declarations: a color, 'image' when an image or gradient
 * covers it and no visible color is given, or undefined. A given background
 * color wins over an image: the image is a remote resource that the mail
 * client may block or that may not exist, and then the text sits on that
 * color. `color:#fff; background:#fff url(x)` therefore counts as hidden,
 * as the specification requires for color equal to the background.
 */
function backgroundOf(d: Declarations): Rgba | 'image' | undefined {
  const imageValue = d.get('background-image')?.value;
  let image = imageValue !== undefined && imageValue !== 'none';
  let color = parseColor(d.get('background-color')?.value);
  const shorthand = d.get('background')?.value;
  if (shorthand !== undefined) {
    if (/url\(|gradient\(|image-set\(/.test(shorthand)) image = true;
    if (color === undefined) {
      for (const token of cssTokens(shorthand)) {
        const c = parseColor(token);
        if (c) {
          color = c;
          break;
        }
      }
    }
  }
  if (color !== undefined && color.a > 0.01) return color;
  return image ? 'image' : color;
}

// ----------------------------------------------------------------------- ink

/*
 * What paints the glyphs of a text. WebKit, and so Apple Mail, fills text
 * with -webkit-text-fill-color when it is set and with color otherwise. A
 * text stroke, a text shadow or a background clipped to the text
 * (background-clip:text, used for gradient headlines) also make text
 * visible, so transparent fill only hides text when none of them shows.
 * All of these are inherited, background-clip is not, but its clipped
 * background shows through the text of every descendant, so it is carried
 * down as well.
 */
interface Ink {
  /** The color property, undefined for the default text color (visible). */
  color?: Rgba;
  /** -webkit-text-fill-color, undefined for currentcolor. */
  fill?: Rgba;
  background?: Rgba | 'image';
  strokePx: number;
  /** -webkit-text-stroke-color, undefined for currentcolor. */
  stroke?: Rgba;
  /** One entry per text shadow, its color or undefined for currentcolor. */
  shadows: Array<Rgba | undefined>;
  clipText: boolean;
}

const NO_INK: Ink = { strokePx: 0, shadows: [], clipText: false };

/** Splits a CSS value at a separator outside parentheses. */
function splitTopLevel(value: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === separator && depth === 0) {
      parts.push(value.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(value.slice(start));
  return parts;
}

const STROKE_KEYWORDS = new Map([
  ['thin', 1],
  ['medium', 3],
  ['thick', 5],
]);
const RESET_KEYWORDS = new Set(['currentcolor', 'initial', 'unset', 'revert', 'revert-layer']);

function strokeWidthPx(token: string): number | undefined {
  return STROKE_KEYWORDS.get(token) ?? parseLength(token)?.px;
}

/** The ink of an element: its own declarations over what it inherits from `parent`. */
function inkOf(d: Declarations, parent: Ink, attrColor?: string, attrBackground?: string): Ink {
  const ink: Ink = { ...parent };
  const color = parseColor(d.get('color')?.value) ?? parseColor(attrColor);
  if (color) ink.color = color;

  const fill = d.get('-webkit-text-fill-color')?.value;
  if (fill !== undefined) {
    const c = parseColor(fill);
    if (c) ink.fill = c;
    else if (RESET_KEYWORDS.has(fill)) delete ink.fill;
  }

  // The longhands win over the shorthand, the map keeps no order (as for font-size).
  const stroke = d.get('-webkit-text-stroke')?.value;
  if (stroke !== undefined) {
    for (const token of cssTokens(stroke)) {
      const width = strokeWidthPx(token);
      const c = parseColor(token);
      if (width !== undefined) ink.strokePx = width;
      else if (c) ink.stroke = c;
      else if (RESET_KEYWORDS.has(token)) delete ink.stroke;
    }
  }
  const strokeWidth = d.get('-webkit-text-stroke-width')?.value;
  if (strokeWidth !== undefined) ink.strokePx = strokeWidthPx(strokeWidth) ?? ink.strokePx;
  const strokeColor = d.get('-webkit-text-stroke-color')?.value;
  if (strokeColor !== undefined) {
    const c = parseColor(strokeColor);
    if (c) ink.stroke = c;
    else if (RESET_KEYWORDS.has(strokeColor)) delete ink.stroke;
  }

  const shadow = d.get('text-shadow')?.value;
  if (shadow !== undefined) {
    ink.shadows =
      shadow === 'none' || shadow === 'initial'
        ? []
        : splitTopLevel(shadow, ',').map((one) => {
            for (const token of cssTokens(one)) {
              const c = parseColor(token);
              if (c) return c;
            }
            return undefined;
          });
  }

  const background = backgroundOf(d) ?? parseColor(attrBackground);
  if (background === 'image') ink.background = 'image';
  else if (background && background.a >= 0.99) ink.background = background;
  else if (background && background.a > 0.01) ink.background = 'image';

  const clip = [
    d.get('background-clip')?.value,
    d.get('-webkit-background-clip')?.value,
    d.get('background')?.value,
  ];
  if (clip.some((v) => v !== undefined && cssTokens(v).includes('text'))) {
    // Only a visible background paints the clipped text, without one the text stays invisible.
    const own = backgroundOf(d);
    if (own === 'image' || (own !== undefined && own.a > INVISIBLE_ALPHA)) ink.clipText = true;
  }
  return ink;
}

/** True when nothing paints the text: fill, stroke and shadows are invisible and no background is clipped to it. */
function inkHidden(ink: Ink): boolean {
  if (ink.clipText) return false;
  const paint = ink.fill ?? ink.color;
  if (paint === undefined) return false;
  const background = typeof ink.background === 'object' ? ink.background : undefined;
  const invisible = (c: Rgba | undefined): boolean =>
    c !== undefined &&
    (c.a <= INVISIBLE_ALPHA || (background !== undefined && invisibleOn(c, background)));
  if (!invisible(paint)) return false;
  if (ink.strokePx > 0 && !invisible(ink.stroke ?? ink.color)) return false;
  return ink.shadows.every((c) => invisible(c ?? ink.color));
}

// ------------------------------------------------------------- hiding rules

const OFFSCREEN_PX = -1000;
/** A scale factor this small shrinks 16px text to at most 1px, the limit for tiny fonts. */
const MAX_HIDDEN_SCALE = 1 / 16;

function offscreen(d: Declarations): boolean {
  for (const key of [
    'left', 'top', 'right', 'bottom', 'margin-left', 'margin-top', 'margin-right', 'text-indent',
  ]) {
    const len = parseLength(d.get(key)?.value);
    if (len !== undefined && len.px <= OFFSCREEN_PX) return true;
  } // prettier-ignore
  for (const key of ['margin', 'inset', 'translate']) {
    const value = d.get(key)?.value;
    if (value === undefined) continue;
    if (cssTokens(value).some((t) => (parseLength(t)?.px ?? 0) <= OFFSCREEN_PX)) return true;
  }
  return false;
}

function tinyFactor(n: number | undefined): boolean {
  return n !== undefined && Math.abs(n) <= MAX_HIDDEN_SCALE;
}

/** Transforms, the scale property and zoom that shrink an element to nothing or move it offscreen. */
function transformHides(d: Declarations): boolean {
  const scale = d.get('scale')?.value;
  if (scale !== undefined && scale !== 'none') {
    if (cssTokens(scale).some((t) => tinyFactor(parseFactor(t)))) return true;
  }
  const zoom = parseFactor(d.get('zoom')?.value);
  // Browsers treat zoom:0 as zoom:1.
  if (zoom !== undefined && zoom > 0 && zoom <= MAX_HIDDEN_SCALE) return true;
  const transform = d.get('transform')?.value;
  if (transform === undefined) return false;
  for (const { name, args } of cssFunctions(transform)) {
    const parts = cssTokens(args);
    switch (name) {
      case 'scale':
      case 'scale3d':
        if (parts.slice(0, 2).some((t) => tinyFactor(parseFactor(t)))) return true;
        break;
      case 'scalex':
      case 'scaley':
        if (tinyFactor(parseFactor(parts[0]))) return true;
        break;
      case 'translate':
      case 'translatex':
      case 'translatey':
      case 'translate3d':
        if (parts.some((t) => (parseLength(t)?.px ?? 0) <= OFFSCREEN_PX)) return true;
        break;
      case 'matrix': {
        const n = parts.map((t) => parseFactor(t));
        if (n.length !== 6 || n.some((x) => x === undefined)) break;
        const [a, b, c, dd, e, f] = n as number[];
        if (Math.hypot(a!, b!) <= MAX_HIDDEN_SCALE || Math.hypot(c!, dd!) <= MAX_HIDDEN_SCALE) {
          return true;
        }
        if (e! <= OFFSCREEN_PX || f! <= OFFSCREEN_PX) return true;
        break;
      }
      default:
        break;
    }
  }
  return false;
}

function clipped(d: Declarations): boolean {
  const clip = d.get('clip')?.value;
  if (clip !== undefined) {
    const m = /^rect\(([^)]*)\)$/.exec(clip);
    if (m) {
      const [top, right, bottom, left] = cssTokens(m[1] ?? '').map((t) =>
        t === 'auto' ? undefined : parseLength(t)?.px,
      );
      if (
        top !== undefined &&
        right !== undefined &&
        bottom !== undefined &&
        left !== undefined &&
        (bottom - top <= 1 || right - left <= 1)
      ) {
        return true;
      }
    }
  }
  const clipPath = d.get('clip-path')?.value;
  if (
    clipPath !== undefined &&
    /^(?:inset\(\s*(?:50(?:\.0+)?|[5-9]\d|100)%|circle\(\s*0)/.test(clipPath)
  ) {
    return true;
  }
  return false;
}

function overflowHidden(d: Declarations): boolean {
  return ['overflow', 'overflow-x', 'overflow-y'].some((key) => {
    const v = d.get(key)?.value;
    return v !== undefined && /(?:^|\s)(?:hidden|clip)(?:\s|$)/.test(v);
  });
}

/** True when the declarations remove the element with all of its children. */
function hidesHard(d: Declarations): boolean {
  if (d.get('display')?.value === 'none') return true;
  const opacity = d.get('opacity')?.value;
  if (opacity !== undefined) {
    const n = Number.parseFloat(opacity);
    if (Number.isFinite(n) && (opacity.endsWith('%') ? n / 100 : n) <= 0.01) return true;
  }
  if (overflowHidden(d)) {
    for (const key of ['height', 'max-height', 'width', 'max-width']) {
      if (atMostPx(d.get(key)?.value, 1)) return true;
    }
  }
  if (d.get('content-visibility')?.value === 'hidden') return true;
  return offscreen(d) || transformHides(d) || clipped(d);
}

/** True when the declarations alone hide the text of the element they apply to. */
function declarationsHide(d: Declarations): boolean {
  if (hidesHard(d)) return true;
  const visibility = d.get('visibility')?.value;
  if (visibility === 'hidden' || visibility === 'collapse') return true;
  const size = fontSize(d);
  if (size !== undefined && size.px <= 1) return true;
  return inkHidden(inkOf(d, NO_INK));
}

/**
 * True when an inline style hides the element per the documented rules:
 * display, visibility, opacity, a font size of at most 1px (also through
 * calc(), min(), max() and clamp()), a collapsed box with hidden overflow,
 * text that nothing paints (transparent color or fill, or the color of the
 * background of the same declaration), clipping, a scale that shrinks it
 * to nothing or an offscreen position.
 */
export function styleHides(style: string): boolean {
  return declarationsHide(parseDeclarations(style));
}

// ------------------------------------------------------------- style sheets

/*
 * Rules of <style> blocks are evaluated for selectors made of compounds
 * (tag, *, .class, #id, combined like `td.note#x`) joined by descendant or
 * child combinators, top level or inside an @media block that always
 * applies on a screen (`all`, `screen`, no query). Rules this code cannot
 * evaluate with certainty, under a condition (@media with a feature query,
 * @supports, @container, @layer and others), with other selectors
 * (attributes, pseudo classes, sibling combinators) or nested in another
 * rule, never remove text. When such a rule could hide text, a warning says
 * so, for conditional rules only when the rule matches an element.
 */

interface Compound {
  tag?: string;
  id?: string;
  classes: string[];
}

interface Selector {
  /** Left to right. */
  compounds: Compound[];
  /** combinators[i] joins compounds[i] and compounds[i + 1]. */
  combinators: Array<'descendant' | 'child'>;
  specificity: number;
  /** Shortened selector text for warnings. */
  text: string;
}

interface SheetRule {
  selector: Selector;
  declarations: Declarations;
  order: number;
}

/** Rules by the key of their rightmost compound, the way browsers find candidate rules. */
interface RuleIndex {
  ids: Map<string, SheetRule[]>;
  classes: Map<string, SheetRule[]>;
  tags: Map<string, SheetRule[]>;
  universal: SheetRule[];
}

interface StyleSheet {
  /** Rules that apply on every screen. */
  always: RuleIndex;
  /** Hiding rules under a condition, matched only to warn. */
  conditional: RuleIndex;
  conditionalHits: Set<SheetRule>;
  /** Hiding rules that are not evaluated at all: count and a few selector texts. */
  unevaluated: number;
  examples: string[];
  /**
   * Candidate rules, compound checks with their class lookups and merged
   * declarations so far, bounded by MAX_SELECTOR_WORK.
   */
  work: number;
  exhausted: boolean;
  /** Elements with too many classes or attributes, the style sheets were not matched to them. */
  crowded: number;
  /** The CSS was longer than MAX_CSS_CHARS. */
  cut: boolean;
  empty: boolean;
}

/** More compounds than this in one selector are not evaluated. */
const MAX_COMPOUNDS = 8;
/** At-rules and nested rules deeper than this are not evaluated. */
const MAX_CSS_DEPTH = 8;
/*
 * Work of the style sheet matching per message: every candidate rule of an
 * element, every compound check plus one per class it looks up, and every
 * merged declaration. A large newsletter needs a few ten thousand, a crafted
 * style sheet with many rules, many elements, long selectors and deep
 * nesting stops here with a warning instead of taking seconds.
 */
const MAX_SELECTOR_WORK = 1_000_000;
/*
 * An element with more classes or attributes than this is not matched to the
 * style sheets, with a warning. Real mail uses a handful, the limits keep the
 * work per element small no matter how the rules are written.
 */
export const MAX_ELEMENT_CLASSES = 256;
export const MAX_ELEMENT_ATTRIBUTES = 256;
const MAX_EXAMPLES = 3;
const MAX_EXAMPLE_CHARS = 60;

function newIndex(): RuleIndex {
  return { ids: new Map(), classes: new Map(), tags: new Map(), universal: [] };
}

function newSheet(): StyleSheet {
  return {
    always: newIndex(),
    conditional: newIndex(),
    conditionalHits: new Set(),
    unevaluated: 0,
    examples: [],
    work: 0,
    exhausted: false,
    crowded: 0,
    cut: false,
    empty: true,
  };
}

function excerpt(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > MAX_EXAMPLE_CHARS ? `${clean.slice(0, MAX_EXAMPLE_CHARS)}...` : clean;
}

function isNameChar(ch: string | undefined): boolean {
  if (ch === undefined) return false;
  const c = ch.charCodeAt(0);
  return (
    (c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39) || c === 0x2d || c === 0x5f || c >= 0x80
  );
}

function isCssSpace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

/** A selector of compounds and descendant or child combinators, undefined for anything else. */
function parseSelector(source: string): Selector | undefined {
  const s = source.trim().toLowerCase();
  if (s.length === 0 || s.length > 1000) return undefined;
  const compounds: Compound[] = [];
  const combinators: Array<'descendant' | 'child'> = [];
  let i = 0;
  const readName = (): string => {
    const start = i;
    while (isNameChar(s[i])) i++;
    return s.slice(start, i);
  };
  for (;;) {
    const compound: Compound = { classes: [] };
    let any = false;
    if (s[i] === '*') {
      i++;
      any = true;
    } else if (s[i] !== undefined && /[a-z]/.test(s[i]!)) {
      compound.tag = readName();
      any = true;
    }
    while (s[i] === '.' || s[i] === '#') {
      const kind = s[i];
      i++;
      const name = readName();
      if (name === '') return undefined;
      if (kind === '.') compound.classes.push(name);
      else if (compound.id === undefined) compound.id = name;
      else if (compound.id !== name) return undefined;
      any = true;
    }
    if (!any) return undefined;
    compounds.push(compound);
    if (compounds.length > MAX_COMPOUNDS) return undefined;
    let space = false;
    while (isCssSpace(s[i])) {
      i++;
      space = true;
    }
    if (i >= s.length) break;
    if (s[i] === '>') {
      i++;
      while (isCssSpace(s[i])) i++;
      combinators.push('child');
    } else if (space) {
      combinators.push('descendant');
    } else {
      return undefined;
    }
  }
  let specificity = 0;
  for (const c of compounds) {
    specificity += (c.id !== undefined ? 100 : 0) + 10 * c.classes.length + (c.tag ? 1 : 0);
  }
  return { compounds, combinators, specificity, text: excerpt(s) };
}

function addToIndex(index: RuleIndex, rule: SheetRule): void {
  const last = rule.selector.compounds[rule.selector.compounds.length - 1]!;
  const put = (map: Map<string, SheetRule[]>, key: string) => {
    const list = map.get(key);
    if (list) list.push(rule);
    else map.set(key, [rule]);
  };
  if (last.id !== undefined) put(index.ids, last.id);
  else if (last.classes[0] !== undefined) put(index.classes, last.classes[0]);
  else if (last.tag !== undefined) put(index.tags, last.tag);
  else index.universal.push(rule);
}

function notEvaluated(sheet: StyleSheet, text: string): void {
  sheet.unevaluated++;
  if (sheet.examples.length < MAX_EXAMPLES) sheet.examples.push(excerpt(text));
}

/** How the block of an at-rule applies on a screen. */
function atRuleApplies(name: string, prelude: string): 'always' | 'maybe' | 'never' {
  switch (name) {
    case 'media': {
      let result: 'maybe' | 'never' = 'never';
      for (const part of prelude.toLowerCase().split(',')) {
        const q = part.trim().replace(/\s+/g, ' ');
        if (['', 'all', 'screen', 'only all', 'only screen', 'not print'].includes(q)) {
          return 'always';
        }
        if (!['print', 'only print'].includes(q)) result = 'maybe';
      }
      return result;
    }
    case 'font-face':
    case 'page':
    case 'counter-style':
    case 'property':
    case 'font-feature-values':
    case 'font-palette-values':
      // Descriptors only, nothing in them selects elements.
      return 'never';
    default:
      return 'maybe';
  }
}

/** The text of a block without its nested blocks: the own declarations of a nested rule. */
function withoutBlocks(body: string): string {
  let depth = 0;
  let out = '';
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '{') {
      if (depth === 0) out += body.slice(start, i);
      depth++;
    } else if (body[i] === '}' && depth > 0) {
      depth--;
      if (depth === 0) start = i + 1;
    }
  }
  if (depth === 0) out += body.slice(start);
  return out;
}

function addRules(
  sheet: StyleSheet,
  selectorText: string,
  declarations: Declarations,
  condition: 'always' | 'maybe',
  nested: boolean,
  order: { n: number },
): void {
  if (declarations.size === 0) return;
  const hides = declarationsHide(declarations);
  if (condition === 'maybe' && !hides) return;
  for (const raw of selectorText.split(',')) {
    const text = raw.trim();
    if (text === '') continue;
    const selector = nested ? undefined : parseSelector(decodeCssEscapes(text));
    if (selector !== undefined) {
      const rule: SheetRule = { selector, declarations, order: order.n++ };
      addToIndex(condition === 'always' ? sheet.always : sheet.conditional, rule);
      sheet.empty = false;
    } else if (hides) {
      notEvaluated(sheet, text);
    }
  }
}

function parseRules(
  css: string,
  sheet: StyleSheet,
  condition: 'always' | 'maybe',
  depth: number,
  nested: boolean,
  order: { n: number },
): void {
  let i = 0;
  while (i < css.length) {
    const open = css.indexOf('{', i);
    if (open === -1) break;
    // Find the matching close brace, an unclosed block runs to the end.
    let level = 1;
    let j = open + 1;
    for (; j < css.length && level > 0; j++) {
      if (css[j] === '{') level++;
      else if (css[j] === '}') level--;
    }
    const body = css.slice(open + 1, level === 0 ? j - 1 : j);
    const raw = css.slice(i, open);
    i = j;
    // A statement before the block (`@import x;` or a declaration of an outer rule) belongs to nothing.
    const statementEnd = raw.lastIndexOf(';');
    const prelude = (statementEnd === -1 ? raw : raw.slice(statementEnd + 1)).trim();
    if (prelude.startsWith('@')) {
      const name = /^@([a-z-]*)/i.exec(prelude)?.[1]?.toLowerCase() ?? '';
      const applies = atRuleApplies(name, prelude.slice(name.length + 1));
      if (applies === 'never') continue;
      if (depth >= MAX_CSS_DEPTH) {
        notEvaluated(sheet, prelude);
        continue;
      }
      // Keyframe selectors (from, to, 50%) are not element selectors.
      const keyframes = name.endsWith('keyframes');
      parseRules(
        body,
        sheet,
        applies === 'always' ? condition : 'maybe',
        depth + 1,
        nested || keyframes,
        order,
      );
      continue;
    }
    if (body.includes('{')) {
      // CSS nesting: the own declarations apply, the nested rules are not evaluated.
      addRules(sheet, prelude, parseDeclarations(withoutBlocks(body)), condition, nested, order);
      if (depth >= MAX_CSS_DEPTH) notEvaluated(sheet, prelude);
      else parseRules(body, sheet, 'maybe', depth + 1, true, order);
      continue;
    }
    addRules(sheet, prelude, parseDeclarations(body), condition, nested, order);
  }
}

function isTagEnd(ch: string | undefined): boolean {
  return ch === undefined || ch === '>' || ch === '/' || isCssSpace(ch);
}

/**
 * The text of every <style> element. Found with indexOf: a lazy regular
 * expression would rescan the rest of the message from every unclosed
 * <style> tag, quadratic in the input. ASCII lower casing keeps the
 * offsets of the original. An unclosed <style> runs to the end, as the HTML
 * parser reads it.
 */
function styleText(html: string): { css: string; cut: boolean } {
  const lower = html.replace(/[A-Z]+/g, (m) => m.toLowerCase());
  const parts: string[] = [];
  let length = 0;
  let pos = 0;
  while (pos < lower.length) {
    const open = lower.indexOf('<style', pos);
    if (open === -1) break;
    pos = open + 6;
    if (!isTagEnd(lower[pos])) continue;
    const gt = lower.indexOf('>', pos);
    if (gt === -1) break;
    let close = lower.indexOf('</style', gt + 1);
    while (close !== -1 && !isTagEnd(lower[close + 7])) close = lower.indexOf('</style', close + 7);
    const end = close === -1 ? lower.length : close;
    parts.push(html.slice(gt + 1, end));
    length += end - gt;
    if (length > MAX_CSS_CHARS) return { css: parts.join('\n').slice(0, MAX_CSS_CHARS), cut: true };
    pos = close === -1 ? lower.length : close + 7;
  }
  return { css: parts.join('\n'), cut: false };
}

function parseStyleSheets(html: string): StyleSheet {
  const sheet = newSheet();
  const { css, cut } = styleText(html);
  sheet.cut = cut;
  if (css.length > 0) parseRules(stripCssComments(css), sheet, 'always', 0, false, { n: 0 });
  return sheet;
}

function compoundMatches(c: Compound, f: Frame): boolean {
  if (c.tag !== undefined && c.tag !== f.name) return false;
  if (c.id !== undefined && c.id !== f.id) return false;
  return c.classes.every((cls) => f.classes.has(cls));
}

/**
 * Whether compound `part` of a selector and the compounds left of it match
 * the element at `index` of the chain `ancestors` plus `self` (the parent
 * last). Descendant combinators try every ancestor, so the work is counted
 * and stops at MAX_SELECTOR_WORK.
 */
function selectorMatches(
  sheet: StyleSheet,
  selector: Selector,
  ancestors: readonly Frame[],
  self: Frame,
  part = selector.compounds.length - 1,
  index = ancestors.length,
): boolean {
  const compound = selector.compounds[part]!;
  // A compound costs one check plus one lookup per class, a selector may list hundreds.
  sheet.work += 1 + compound.classes.length;
  if (sheet.work > MAX_SELECTOR_WORK) {
    sheet.exhausted = true;
    return false;
  }
  const frame = index === ancestors.length ? self : ancestors[index]!;
  if (!compoundMatches(compound, frame)) return false;
  if (part === 0) return true;
  if (selector.combinators[part - 1] === 'child') {
    return index > 0 && selectorMatches(sheet, selector, ancestors, self, part - 1, index - 1);
  }
  for (let a = index - 1; a >= 0 && !sheet.exhausted; a--) {
    if (selectorMatches(sheet, selector, ancestors, self, part - 1, a)) return true;
  }
  return false;
}

/**
 * The rules whose rightmost compound can match the element. Each rule sits in
 * one list of the index and the classes of a frame are distinct, so no rule
 * comes twice. Every candidate counts as work, also one that is skipped later.
 */
function candidates(sheet: StyleSheet, index: RuleIndex, f: Frame): SheetRule[] {
  const out = [...index.universal, ...(index.tags.get(f.name) ?? [])];
  for (const cls of f.classes) {
    const list = index.classes.get(cls);
    if (list) out.push(...list);
  }
  if (f.id !== undefined) out.push(...(index.ids.get(f.id) ?? []));
  sheet.work += f.classes.size + out.length;
  if (sheet.work > MAX_SELECTOR_WORK) sheet.exhausted = true;
  return out;
}

/** Declarations of the style sheets that match the element, then its inline style. */
function declarationsFor(
  sheet: StyleSheet,
  ancestors: readonly Frame[],
  self: Frame,
  style: string | undefined,
): Declarations {
  // Most elements have neither matching rules nor a style, they share one empty map.
  const match = !sheet.empty && !sheet.exhausted && !self.crowded;
  if (!match && style === undefined) return NO_DECLARATIONS;
  const out: Declarations = new Map();
  if (match) {
    const matched = candidates(sheet, sheet.always, self).filter(
      (rule) => !sheet.exhausted && selectorMatches(sheet, rule.selector, ancestors, self),
    );
    matched.sort((a, b) => a.selector.specificity - b.selector.specificity || a.order - b.order);
    for (const rule of matched) {
      // Merging counts as work too: many rules that all match every element add up as well.
      sheet.work += rule.declarations.size;
      mergeDeclarations(out, rule.declarations);
    }
    if (sheet.work > MAX_SELECTOR_WORK) sheet.exhausted = true;
    const conditional = sheet.exhausted ? [] : candidates(sheet, sheet.conditional, self);
    for (const rule of conditional) {
      if (sheet.exhausted) break;
      if (sheet.conditionalHits.has(rule)) continue;
      if (selectorMatches(sheet, rule.selector, ancestors, self)) sheet.conditionalHits.add(rule);
    }
  }
  if (style !== undefined) mergeDeclarations(out, parseDeclarations(style));
  return out;
}

/** Warnings about style sheet rules that could hide text but were not evaluated. */
function sheetWarnings(sheet: StyleSheet): string[] {
  const warnings: string[] = [];
  const skipped = sheet.unevaluated + sheet.conditionalHits.size;
  if (skipped > 0) {
    const examples = [...sheet.examples, ...[...sheet.conditionalHits].map((r) => r.selector.text)]
      .slice(0, MAX_EXAMPLES)
      .map((s) => JSON.stringify(s))
      .join(', ');
    warnings.push(
      `${skipped} style sheet ${skipped === 1 ? 'rule' : 'rules'} that can hide text ` +
        'could not be evaluated (a condition such as @media with a query, nesting or a selector ' +
        `this server does not evaluate), text hidden by them is still included: ${examples}`,
    );
  }
  if (sheet.exhausted) {
    warnings.push(
      'the style sheets are too complex to evaluate completely, text they hide may be included',
    );
  }
  if (sheet.crowded > 0 && !sheet.empty) {
    warnings.push(
      `${sheet.crowded} ${sheet.crowded === 1 ? 'element has' : 'elements have'} more than ` +
        `${MAX_ELEMENT_CLASSES} classes or ${MAX_ELEMENT_ATTRIBUTES} attributes, the style sheets ` +
        'were not evaluated for them, text they hide may be included',
    );
  }
  if (sheet.cut) {
    warnings.push(
      `style sheets beyond ${MAX_CSS_CHARS} characters were not evaluated, text they hide may be included`,
    );
  }
  return warnings;
}

// ------------------------------------------------------------------ converter

interface Frame {
  name: string;
  /** Lower cased class names and id, for the style sheet selectors. */
  classes: ReadonlySet<string>;
  id?: string;
  /**
   * More than MAX_ELEMENT_CLASSES classes or MAX_ELEMENT_ATTRIBUTES
   * attributes: no style sheet rule is matched to the element, and its
   * classes and id stay empty, so no selector matches it as an ancestor.
   */
  crowded?: boolean;
  /** Removed with all children, nothing below can show again. */
  hard: boolean;
  visibilityHidden: boolean;
  tinyFont: boolean;
  ink: Ink;
  /** The element that made this one invisible, undefined when it is visible. */
  origin?: Frame;
  /** Whether the origin was counted in hiddenRemoved already. */
  counted: boolean;
  /** A details element without `open`: only its first summary child is shown. */
  closedDetails?: boolean;
  summaryShown?: boolean;
  href?: string;
  linkStart?: OutputMark;
  list?: { ordered: boolean; next: number };
  row?: { cells: number };
  cellStart?: OutputMark;
  /** A shown blockquote, its lines get a `> ` prefix. */
  quoted?: boolean;
}

/** Shared by every frame without classes and never written to. */
const NO_CLASSES: Set<string> = new Set();

/** The number of attributes, counting stops just above the limit. */
function attributeCount(attrs: Record<string, string>): number {
  let n = 0;
  for (const key in attrs) {
    if (Object.hasOwn(attrs, key) && ++n > MAX_ELEMENT_ATTRIBUTES) break;
  }
  return n;
}

/** A position in the output with the running totals of countSolid() up to it. */
interface OutputMark {
  index: number;
  chars: number;
  solid: number;
  cell: number;
}

const ROOT: Frame = {
  name: '#root',
  classes: new Set(),
  hard: false,
  visibilityHidden: false,
  tinyFont: false,
  ink: NO_INK,
  counted: false,
};

function attrPx(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number.parseFloat(value);
  return Number.isFinite(n) ? n : undefined;
}

function shownUrl(href: string): string | undefined {
  const url = replacePlaceholders(href).trim();
  if (!/^(?:https?:\/\/|mailto:|tel:)/i.test(url)) return undefined;
  const clean = url.replace(/[\s<>"]/g, (c) => encodeURIComponent(c));
  return clean.length > MAX_URL_CHARS ? `${clean.slice(0, MAX_URL_CHARS)}...` : clean;
}

/*
 * Trailing slashes are cut in a loop: /\/+$/ starts at every slash of a
 * long run and scans to its end, quadratic in a crafted link text.
 */
function withoutTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 0x2f) end--;
  return s.slice(0, end);
}

function sameDestination(label: string, url: string): boolean {
  const norm = (s: string) =>
    withoutTrailingSlashes(
      s
        .trim()
        .toLowerCase()
        .replace(/^(?:https?:\/\/|mailto:|tel:)/, '')
        .replace(/^www\./, ''),
    );
  return norm(label) === norm(url);
}

/** Visible text beyond this many characters is cut with a note, mail.maxBodyChars cannot exceed it. */
export const MAX_TEXT_CHARS = 1_000_000;
/** Quote levels and list indents shown at most, deeper nesting keeps the deepest prefix. */
export const MAX_PREFIX_LEVELS = 8;
/* Markers for the start and end of a quote, turned into `> ` prefixes in one pass at the end. */
const QUOTE_IN = '\u0004';
const QUOTE_OUT = '\u0005';

function withoutQuoteMarkers(text: string): string {
  if (!text.includes(QUOTE_IN) && !text.includes(QUOTE_OUT)) return text;
  return text.split(QUOTE_IN).join('').split(QUOTE_OUT).join('');
}

/**
 * Characters of `piece` that are not white space, placeholders or quote
 * markers (`solid`), and how many of those are not a `|` either (`cell`).
 */
function countSolid(piece: string): { solid: number; cell: number } {
  let solid = 0;
  let cell = 0;
  for (let i = 0; i < piece.length; i++) {
    const c = piece.charCodeAt(i);
    // Placeholders and quote markers (U+0001 to U+0005) count as white space.
    if (c === 0x20 || (c >= 0x09 && c <= 0x0d) || (c >= 0x01 && c <= 0x05) || isJsSpace(c)) {
      continue;
    }
    solid++;
    if (c !== 0x7c) cell++;
  }
  return { solid, cell };
}

/** The white space of /\s/ above U+0020, checked per character without a regular expression. */
function isJsSpace(c: number): boolean {
  if (c < 0xa0) return false;
  return (
    c === 0xa0 ||
    c === 0x1680 ||
    (c >= 0x2000 && c <= 0x200a) ||
    c === 0x2028 ||
    c === 0x2029 ||
    c === 0x202f ||
    c === 0x205f ||
    c === 0x3000 ||
    c === 0xfeff
  );
}

/** Cuts `text` at MAX_TEXT_CHARS, without splitting a surrogate pair. */
function capText(text: string): { text: string; cut: boolean } {
  if (text.length <= MAX_TEXT_CHARS) return { text, cut: false };
  let end = MAX_TEXT_CHARS;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return { text: text.slice(0, end), cut: true };
}

const TEXT_CUT_NOTE = `\n\n[Text cut: the visible text has more than ${MAX_TEXT_CHARS} characters, the rest was left out.]`;
const TEXT_CUT_WARNING = `the visible text was cut at ${MAX_TEXT_CHARS} characters`;

/** The fallback beyond the limits of the parse, `reason` starts the warning. */
function tooComplex(input: string, cutNote: string, reason: string): VisibleText {
  const { text, cut } = capText(stripTags(input));
  return {
    text: text + (cut ? TEXT_CUT_NOTE : '') + cutNote,
    hiddenRemoved: 0,
    warnings: [
      `${reason}, its tags were stripped without removing hidden content, ` +
        'so text a mail client would not show may be included',
      ...(cut ? [TEXT_CUT_WARNING] : []),
    ],
  };
}

/**
 * Joins the output, turns the quote markers into `> ` prefixes, collapses
 * white space and cuts the text at MAX_TEXT_CHARS. Linear in the output.
 */
function finishText(out: readonly string[], quoted: boolean): { text: string; cut: boolean } {
  const lines = out.join('').split('\n');
  const kept: string[] = [];
  let quoteDepth = 0;
  let size = 0;
  let cut = false;
  for (const raw of lines) {
    let line = raw;
    let depth = quoteDepth;
    if (quoted && (line.includes(QUOTE_IN) || line.includes(QUOTE_OUT))) {
      let first = true;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === QUOTE_IN) quoteDepth++;
        else if (ch === QUOTE_OUT) quoteDepth = Math.max(0, quoteDepth - 1);
        else if (first) {
          depth = quoteDepth;
          first = false;
        }
      }
      line = withoutQuoteMarkers(line);
    }
    // Most lines have no run of spaces or tabs, the regular expression is skipped for them.
    let shown =
      line.includes('  ') || line.includes('\t')
        ? line.replace(/[ \t]+/g, ' ').trim()
        : line.trim();
    if (shown !== '' && depth > 0) {
      shown = `${'> '.repeat(Math.min(depth, MAX_PREFIX_LEVELS))}${shown}`;
    }
    kept.push(shown);
    size += shown === '' ? 0 : shown.length + 1;
    // Blank lines are not counted, they collapse below, so the text is long enough to be cut.
    if (size > MAX_TEXT_CHARS) {
      cut = true;
      break;
    }
  }
  const capped = capText(
    replacePlaceholders(
      kept
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim(),
      ' ',
      '\n',
      '\t',
    ),
  );
  return { text: capped.text, cut: cut || capped.cut };
}

/** Thrown from the parser callbacks once the nesting limits are exceeded. */
class NestingExceeded extends Error {}
/**
 * Thrown once the output holds more than MAX_TEXT_CHARS characters that
 * are not white space. They all stay in the text, so it is cut anyway.
 */
class TextFull extends Error {}

/** Depth of the open element stack of htmlparser2, the work it caused and the elements opened. */
interface NestingGuard {
  depth: number;
  maxDepth: number;
  work: number;
  elements: number;
}

function limitReason(depth: number, elements: number): string {
  return elements > MAX_HTML_ELEMENTS
    ? `the HTML has too many elements to evaluate (more than ${MAX_HTML_ELEMENTS})`
    : `the HTML is nested too deeply to evaluate (depth ${depth})`;
}

/**
 * htmlparser2 with the parse cost counted as it happens: every open and end
 * tag the tokenizer reports costs the current depth, as in measureNesting.
 * measureNesting is a model of the parser, this counts the real stack, so
 * input the model gets wrong still stops at the limits.
 */
class GuardedParser extends Parser {
  private readonly guard: NestingGuard;

  constructor(guard: NestingGuard, ...args: ConstructorParameters<typeof Parser>) {
    super(...args);
    this.guard = guard;
  }

  private charge(): void {
    this.guard.work += this.guard.depth;
    if (this.guard.work > MAX_NESTING_WORK) throw new NestingExceeded();
  }

  override onopentagname(start: number, endIndex: number): void {
    this.charge();
    super.onopentagname(start, endIndex);
  }

  override onclosetag(start: number, endIndex: number): void {
    this.charge();
    super.onclosetag(start, endIndex);
  }
}

/**
 * Converts HTML to the text a mail client shows. Scripts, styles, comments
 * and hidden elements are dropped, and every hidden element or comment
 * whose text was dropped is counted once in hiddenRemoved. Malformed HTML is
 * repaired the way htmlparser2 does it, an unclosed hidden element hides the
 * rest of the document as it would in a browser.
 *
 * The work is linear in the input: closing an element never joins its
 * content again, quote and list prefixes stop at MAX_PREFIX_LEVELS, and the
 * text is cut at MAX_TEXT_CHARS with a note and a warning.
 */
export function htmlToVisibleText(html: string, options: HtmlOptions = {}): VisibleText {
  const removeHidden = options.removeHidden !== false;
  const max = options.maxInputChars ?? MAX_HTML_CHARS;
  let input = html;
  let cutNote = '';
  if (input.length > max) {
    // Cut before a tag when one is near, so no half tag turns into text.
    const lt = input.lastIndexOf('<', max);
    const cut = lt > max - 65_536 && lt > 0 ? lt : max;
    input = input.slice(0, cut);
    cutNote = `\n\n[HTML cut: the message has ${html.length} characters of HTML, only the first ${cut} were converted.]`;
  }

  const nesting = measureNesting(input);
  if (
    nesting.depth > MAX_HTML_DEPTH ||
    nesting.work > MAX_NESTING_WORK ||
    nesting.elements > MAX_HTML_ELEMENTS
  ) {
    return tooComplex(input, cutNote, limitReason(nesting.depth, nesting.elements));
  }

  const sheet = removeHidden ? parseStyleSheets(input) : newSheet();
  const out: string[] = [];
  /*
   * Running totals of `out`: all characters, the solid ones and the cell
   * ones of countSolid(). A link or cell keeps them from its start, so its
   * close reads what it contains without joining its content again.
   */
  let chars = 0;
  let solid = 0;
  let cell = 0;
  const stack: Frame[] = [];
  /* The open list and table row frames, innermost last, so no element searches the stack. */
  const lists: Frame[] = [];
  const rows: Frame[] = [];
  const guard: NestingGuard = { depth: 0, maxDepth: 0, work: 0, elements: 0 };
  let hiddenRemoved = 0;
  let preDepth = 0;
  let quoted = false;

  const emit = (piece: string): void => {
    const counted = countSolid(piece);
    out.push(piece);
    chars += piece.length;
    solid += counted.solid;
    cell += counted.cell;
    if (solid > MAX_TEXT_CHARS) throw new TextFull();
  };
  const mark = (): OutputMark => ({ index: out.length, chars, solid, cell });
  /* Drops the output after `at`, a mark taken earlier, nothing before it was removed since. */
  const truncate = (at: OutputMark): void => {
    out.length = at.index;
    chars = at.chars;
    solid = at.solid;
    cell = at.cell;
  };
  const labelFrom = (start: number): string =>
    withoutQuoteMarkers(replacePlaceholders(out.slice(start).join(''), ' ', ' ', ' '))
      .replace(/\s+/g, ' ')
      .trim();

  const top = (): Frame => stack[stack.length - 1] ?? ROOT;
  const visible = (): boolean => top().origin === undefined;
  const countOnce = (frame: Frame): void => {
    if (frame.counted) return;
    frame.counted = true;
    hiddenRemoved++;
  };
  const countDropped = (frame: Frame): void => {
    if (frame.origin) countOnce(frame.origin);
  };

  function frameFor(name: string, attrs: Record<string, string>): Frame {
    const parent = top();
    let classes: Set<string> = NO_CLASSES;
    let id = removeHidden ? attrs.id?.trim().toLowerCase() : undefined;
    let crowded = false;
    if (removeHidden && !sheet.empty) {
      if (attrs.class) {
        classes = new Set(attrs.class.toLowerCase().split(/\s+/));
        classes.delete('');
      }
      if (classes.size > MAX_ELEMENT_CLASSES || attributeCount(attrs) > MAX_ELEMENT_ATTRIBUTES) {
        crowded = true;
        classes = NO_CLASSES;
        id = undefined;
        sheet.crowded++;
      }
    }
    const frame: Frame = {
      name,
      classes,
      ...(id ? { id } : {}),
      ...(crowded ? { crowded } : {}),
      hard: parent.hard,
      visibilityHidden: parent.visibilityHidden,
      tinyFont: parent.tinyFont,
      ink: parent.ink,
      counted: false,
    };
    const d = removeHidden ? declarationsFor(sheet, stack, frame, attrs.style) : NO_DECLARATIONS;
    let hardSelf = HIDDEN_ELEMENTS.has(name);
    // A closed details element shows its first summary child and nothing else.
    let hiddenBy: Frame | undefined;
    if (removeHidden && parent.closedDetails) {
      if (name === 'summary' && !parent.summaryShown) parent.summaryShown = true;
      else hiddenBy = parent;
    }
    if (removeHidden && !hardSelf) {
      hardSelf =
        hiddenBy !== undefined ||
        attrs.hidden !== undefined ||
        (name === 'input' && attrs.type?.trim().toLowerCase() === 'hidden') ||
        (d.size > 0 && hidesHard(d));
      if (!hardSelf && name === 'img') {
        // Tracking pixels: an alt text on a 1x1 image is never seen.
        const w = attrPx(attrs.width) ?? parseLength(d.get('width')?.value)?.px;
        const h = attrPx(attrs.height) ?? parseLength(d.get('height')?.value)?.px;
        hardSelf = (w !== undefined && w <= 1) || (h !== undefined && h <= 1);
      }
    }
    if (removeHidden && name === 'details' && attrs.open === undefined) frame.closedDetails = true;
    frame.hard = parent.hard || hardSelf;
    // Without declarations or color attributes nothing below changes, the common case.
    if (removeHidden && (d.size > 0 || attrs.bgcolor !== undefined || name === 'font')) {
      const visibility = d.get('visibility')?.value;
      if (visibility === 'hidden' || visibility === 'collapse') frame.visibilityHidden = true;
      else if (visibility === 'visible') frame.visibilityHidden = false;
      const size = fontSize(d);
      if (size !== undefined) {
        // em and % multiply the parent size, so they cannot undo a tiny parent.
        frame.tinyFont = size.relative ? parent.tinyFont || size.px <= 1 : size.px <= 1;
      }
      frame.ink = inkOf(d, parent.ink, name === 'font' ? attrs.color : undefined, attrs.bgcolor);
    }
    const soft = frame.visibilityHidden || frame.tinyFont || inkHidden(frame.ink);
    if (parent.hard) frame.origin = parent.origin;
    // Everything a closed details element hides counts once, as that element.
    else if (hardSelf) frame.origin = hiddenBy ?? frame;
    else if (soft) frame.origin = parent.origin ?? frame;
    return frame;
  }

  const closeFrame = (frame: Frame): void => {
    const shown = frame.origin === undefined;
    if (frame.list) lists.pop();
    if (frame.row) rows.pop();
    if (frame.name === 'a' && frame.href !== undefined && shown) {
      const start = frame.linkStart ?? mark();
      const url = shownUrl(frame.href);
      // A link without visible text cannot be seen or clicked, so its URL is not shown either.
      if (url !== undefined && solid > start.solid) {
        // A label far longer than the URL cannot name it, so it is not joined to compare.
        const comparable = chars - start.chars <= 2 * url.length + 256;
        if (!comparable || !sameDestination(labelFrom(start.index), url)) emit(` <${url}>`);
      }
    }
    if ((frame.name === 'td' || frame.name === 'th') && shown && frame.cellStart !== undefined) {
      // A cell of nothing but white space and separators is dropped with its separator.
      if (cell === frame.cellStart.cell) truncate(frame.cellStart);
      else {
        const row = rows[rows.length - 1]?.row;
        if (row) row.cells++;
      }
    }
    if (frame.quoted) emit(`\n${QUOTE_OUT}\n`);
    if (frame.name === 'pre') preDepth = Math.max(0, preDepth - 1);
    if (BLOCK_ELEMENTS.has(frame.name) && shown) emit('\n');
  };

  const parser = new GuardedParser(
    guard,
    {
      onopentag(name, attrs) {
        // Void elements are closed right away, the depth counts the open ones as measureNesting does.
        guard.depth++;
        if (++guard.elements > MAX_HTML_ELEMENTS) throw new NestingExceeded();
        if (!PARSER_VOID.has(name)) {
          if (guard.depth > guard.maxDepth) guard.maxDepth = guard.depth;
          if (guard.depth > MAX_HTML_DEPTH) throw new NestingExceeded();
        }
        const frame = frameFor(name, attrs);
        const shown = frame.origin === undefined;
        if (VOID_ELEMENTS.has(name)) {
          if (!shown) {
            if (name === 'img' && (attrs.alt ?? '').trim() !== '') countDropped(frame);
            return;
          }
          if (name === 'br') emit('\n');
          else if (name === 'hr') emit('\n---\n');
          else if (name === 'img') {
            const alt = replacePlaceholders(attrs.alt ?? '')
              .replace(/\s+/g, ' ')
              .trim();
            emit(alt ? `[image: ${alt}]` : '[image]');
          }
          return;
        }
        if (shown) {
          if (BLOCK_ELEMENTS.has(name)) emit('\n');
          if (name === 'li') {
            const list = lists[lists.length - 1]?.list;
            const levels = Math.min(Math.max(0, lists.length - 1), MAX_PREFIX_LEVELS);
            emit(`${KEPT_SPACE.repeat(2 * levels)}${list?.ordered ? `${list.next++}.` : '-'} `);
          }
          if (name === 'ul' || name === 'ol' || name === 'menu') {
            const start = Number.parseInt(attrs.start ?? '1', 10);
            frame.list = { ordered: name === 'ol', next: Number.isFinite(start) ? start : 1 };
            lists.push(frame);
          }
          if (name === 'tr') {
            frame.row = { cells: 0 };
            rows.push(frame);
          }
          if (name === 'td' || name === 'th') {
            frame.cellStart = mark();
            const row = rows[rows.length - 1]?.row;
            if (row && row.cells > 0) emit(' | ');
          }
          if (name === 'blockquote') {
            frame.quoted = true;
            quoted = true;
            emit(`\n${QUOTE_IN}`);
          }
          if (name === 'a' && attrs.href !== undefined) {
            frame.href = attrs.href;
            frame.linkStart = mark();
          }
        }
        if (name === 'pre') preDepth++;
        stack.push(frame);
      },
      onclosetag(name) {
        guard.depth = Math.max(0, guard.depth - 1);
        if (VOID_ELEMENTS.has(name)) return;
        // Pop to the matching element, htmlparser2 reports implied closes in order.
        for (let i = stack.length - 1; i >= 0; i--) {
          if (stack[i]!.name !== name) continue;
          while (stack.length > i) closeFrame(stack.pop()!);
          break;
        }
      },
      ontext(raw) {
        const text = replacePlaceholders(raw);
        if (!visible()) {
          if (/\S/.test(text)) countDropped(top());
          return;
        }
        if (top().closedDetails) {
          // Text directly in a closed details element, outside its summary.
          if (/\S/.test(text)) countOnce(top());
          return;
        }
        if (preDepth > 0) {
          emit(
            text
              .replace(/\r\n?/g, '\n')
              .replace(/ /g, KEPT_SPACE)
              .replace(/\t/g, KEPT_TAB)
              .replace(/\n/g, KEPT_BREAK),
          );
        } else {
          emit(text.replace(/[ \t\r\n\f\u00a0]+/g, ' '));
        }
      },
      oncomment(data) {
        if (visible() && /\S/.test(data)) hiddenRemoved++;
      },
    },
    { decodeEntities: true, lowerCaseTags: true, lowerCaseAttributeNames: true },
  );
  try {
    parser.write(input);
    parser.end();
  } catch (error) {
    if (error instanceof NestingExceeded) {
      return tooComplex(input, cutNote, limitReason(guard.maxDepth, guard.elements));
    }
    // The text is long enough to be cut, the rest of the HTML is not converted.
    if (!(error instanceof TextFull)) throw error;
  }

  const { text, cut } = finishText(out, quoted);
  const warnings = sheetWarnings(sheet);
  if (cut) warnings.push(TEXT_CUT_WARNING);
  return {
    text: text + (cut ? TEXT_CUT_NOTE : '') + cutNote,
    hiddenRemoved,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

// ------------------------------------------------------------ nesting limit

/*
 * htmlparser2 keeps its open elements in an array that it shifts and
 * unshifts at the front, and it searches that array for every end tag, so
 * each tag costs time in proportion to the nesting depth: 100000 unclosed
 * <div> take about 12 seconds. A message is measured in one linear pass
 * before it is parsed, and the parse itself counts the same cost on the
 * real stack (GuardedParser), so input the measurement models wrongly
 * stops as well. The number of elements is limited the same way. Beyond
 * these limits the tags are stripped instead, which loses the removal of
 * hidden content and says so in a warning.
 */

/** Deepest nesting that is parsed. Real mail stays far below 100. */
export const MAX_HTML_DEPTH = 1000;
/**
 * Upper bound of the summed nesting depth over all tags, the parse cost.
 * 20 million takes about 300 ms, a large newsletter needs about 100000.
 */
export const MAX_NESTING_WORK = 20_000_000;
/**
 * Most elements that are converted. Each costs about 5 microseconds in the
 * parser and the conversion, 200000 about one second. A large newsletter
 * has a few thousand.
 */
export const MAX_HTML_ELEMENTS = 200_000;

/** Tags whose start closes open elements, the table htmlparser2 12 uses. */
const P_TAG = new Set(['p']);
const HEADING_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p']);
const FORM_TAGS = new Set([
  'input', 'option', 'optgroup', 'select', 'button', 'datalist', 'textarea',
]); // prettier-ignore
const DDT_TAGS = new Set(['dd', 'dt']);
const RTP_TAGS = new Set(['rt', 'rp']);
const TABLE_SECTION_TAGS = new Set(['thead', 'tbody']);
const OPEN_IMPLIES_CLOSE = new Map<string, ReadonlySet<string>>([
  ['tr', new Set(['tr', 'th', 'td'])],
  ['th', new Set(['th'])],
  ['td', new Set(['thead', 'th', 'td'])],
  ['body', new Set(['head', 'link', 'script'])],
  ['a', new Set(['a'])],
  ['li', new Set(['li'])],
  ['p', P_TAG],
  ...['h1', 'h2', 'h3', 'h4', 'h5', 'h6'].map((h): [string, ReadonlySet<string>] => [
    h,
    HEADING_TAGS,
  ]),
  ...['select', 'input', 'output', 'button', 'datalist', 'textarea'].map(
    (t): [string, ReadonlySet<string>] => [t, FORM_TAGS],
  ),
  ['option', new Set(['option'])],
  ['optgroup', new Set(['optgroup', 'option'])],
  ['dd', DDT_TAGS],
  ['dt', DDT_TAGS],
  ...[
    'address', 'article', 'aside', 'blockquote', 'details', 'div', 'dl', 'fieldset', 'figcaption',
    'figure', 'footer', 'form', 'header', 'hr', 'main', 'nav', 'ol', 'pre', 'section', 'table', 'ul',
  ].map((t): [string, ReadonlySet<string>] => [t, P_TAG]), // prettier-ignore
  ['rt', RTP_TAGS],
  ['rp', RTP_TAGS],
  ['tbody', TABLE_SECTION_TAGS],
  ['tfoot', TABLE_SECTION_TAGS],
]);
/** Void elements of htmlparser2, they never stay open. */
const PARSER_VOID = new Set([
  'area', 'base', 'basefont', 'br', 'col', 'command', 'embed', 'frame', 'hr', 'img', 'input',
  'isindex', 'keygen', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]); // prettier-ignore
/**
 * Elements whose content the tokenizer reads as text up to the matching end
 * tag, outside svg and math only. htmlparser2 has a few more (iframe, xmp
 * and others), counting their content as tags only overestimates.
 */
const RAW_TEXT = new Set(['script', 'style', 'title', 'textarea']);

/*
 * Foreign content: inside svg and math a `/>` closes any element, outside
 * it closes nothing (htmlparser2 12 keeps `<span/>` open in HTML). The
 * integration points switch back to HTML rules for their content.
 */
const HTML_CONTEXT = 0;
const SVG_CONTEXT = 1;
const MATH_CONTEXT = 2;
const INTEGRATION_POINTS = new Set([
  'mi', 'mo', 'mn', 'ms', 'mtext', 'annotation-xml', 'foreignObject', 'desc', 'title',
]); // prettier-ignore

function isAsciiLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isTagSpace(c: number): boolean {
  return c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d;
}

/** End of a tag name that starts at `start`, as the tokenizer reads it. */
function tagNameEnd(lower: string, start: number): number {
  let i = start;
  while (i < lower.length) {
    const c = lower.charCodeAt(i);
    // White space, `/` and `>` end a tag name.
    if (isTagSpace(c) || c === 0x2f || c === 0x3e) break;
    i++;
  }
  return i;
}

/* Attribute states of the htmlparser2 tokenizer. */
const BEFORE_NAME = 0;
const IN_NAME = 1;
const AFTER_NAME = 2;
const BEFORE_VALUE = 3;
const UNQUOTED = 4;
const DOUBLE_QUOTED = 5;
const SINGLE_QUOTED = 6;
const SELF_CLOSING = 7;

/**
 * The `>` that ends an open tag whose name ends at `start`, and whether the
 * tag ends in `/>`. Follows the attribute states of the tokenizer: a `>` in
 * a quoted value does not end the tag, and a `/` at the end of an unquoted
 * value belongs to the value (`<g a=x/>` does not close itself).
 */
function scanOpenTag(
  lower: string,
  start: number,
): { gt: number; selfClosing: boolean } | undefined {
  let state = BEFORE_NAME;
  for (let i = start; i < lower.length; i++) {
    const c = lower.charCodeAt(i);
    switch (state) {
      case SELF_CLOSING:
        if (c === 0x3e) return { gt: i, selfClosing: true };
        if (isTagSpace(c)) break;
      // Anything else starts a new attribute name, as in BEFORE_NAME.
      // falls through
      case BEFORE_NAME:
        if (c === 0x3e) return { gt: i, selfClosing: false };
        if (c === 0x2f) state = SELF_CLOSING;
        else if (!isTagSpace(c)) state = IN_NAME;
        else state = BEFORE_NAME;
        break;
      case IN_NAME:
      case AFTER_NAME:
        if (c === 0x3d) state = BEFORE_VALUE;
        else if (c === 0x3e) return { gt: i, selfClosing: false };
        else if (c === 0x2f) state = SELF_CLOSING;
        else if (isTagSpace(c)) state = AFTER_NAME;
        else state = IN_NAME;
        break;
      case BEFORE_VALUE:
        if (c === 0x22) state = DOUBLE_QUOTED;
        else if (c === 0x27) state = SINGLE_QUOTED;
        else if (c === 0x3e) return { gt: i, selfClosing: false };
        else if (!isTagSpace(c)) state = UNQUOTED;
        break;
      case UNQUOTED:
        if (c === 0x3e) return { gt: i, selfClosing: false };
        if (isTagSpace(c)) state = BEFORE_NAME;
        break;
      case DOUBLE_QUOTED:
        if (c === 0x22) state = BEFORE_NAME;
        break;
      case SINGLE_QUOTED:
        if (c === 0x27) state = BEFORE_NAME;
        break;
    }
  }
  return undefined;
}

/**
 * Finds `needle` from a position that only grows, remembering the last
 * hit: a search that fails or lands far ahead is not repeated for every
 * comment, which would be quadratic.
 */
function forwardFinder(text: string, needle: string): (from: number) => number {
  let hit = -2;
  return (from) => {
    if (hit === -1 || hit >= from) return hit;
    hit = text.indexOf(needle, from);
    return hit;
  };
}

/** Index after the end of a comment that starts with `<!--` at `lt`, or -1. */
function commentEnd(
  lower: string,
  lt: number,
  plainEnd: (from: number) => number,
  bangEnd: (from: number) => number,
): number {
  // `<!-->` and `<!--->` are empty comments, `--!>` ends one as well as `-->`.
  if (lower.charCodeAt(lt + 4) === 0x3e) return lt + 5;
  if (lower.startsWith('->', lt + 4)) return lt + 6;
  const plain = plainEnd(lt + 4);
  const bang = bangEnd(lt + 4);
  if (plain === -1 && bang === -1) return -1;
  if (bang === -1 || (plain !== -1 && plain < bang)) return plain + 3;
  return bang + 4;
}

/**
 * Nesting depth, parse cost and number of elements of `html`, measured in one linear pass that
 * follows the open element stack of htmlparser2 closely enough to bound its
 * work: implied closes as in its table, void elements, raw text elements,
 * comments, `/>` only in svg and math, and end tags without an open element
 * ignored in constant time. Where it cannot follow the parser exactly it
 * errs towards a deeper nesting. Stops counting once a limit is exceeded.
 */
export function measureNesting(html: string): { depth: number; work: number; elements: number } {
  const lower = html.toLowerCase();
  const stack: string[] = [];
  /* Whether the element at the same index of `stack` started a context. */
  const startedContext: boolean[] = [];
  const contexts: number[] = [HTML_CONTEXT];
  const open = new Map<string, number>();
  let maxDepth = 0;
  let work = 0;
  let elements = 0;
  const context = (): number => contexts[contexts.length - 1]!;
  const push = (name: string): void => {
    stack.push(name);
    open.set(name, (open.get(name) ?? 0) + 1);
    let next: number | undefined;
    if (name === 'svg') next = SVG_CONTEXT;
    else if (name === 'math') next = MATH_CONTEXT;
    else if (INTEGRATION_POINTS.has(name)) next = HTML_CONTEXT;
    startedContext.push(next !== undefined);
    if (next !== undefined) contexts.push(next);
  };
  const pop = (): string | undefined => {
    const name = stack.pop();
    if (name !== undefined) open.set(name, (open.get(name) ?? 1) - 1);
    if (startedContext.pop() === true) contexts.pop();
    return name;
  };
  /* The name htmlparser2 uses: <image> is <img> in HTML, foreignObject keeps its case in svg. */
  const parserName = (name: string): string => {
    if (name === 'image' && context() === HTML_CONTEXT) return 'img';
    if (
      name === 'foreignobject' &&
      (context() === SVG_CONTEXT || (contexts.length > 1 && (open.get('foreignObject') ?? 0) > 0))
    ) {
      return 'foreignObject';
    }
    return name;
  };

  const plainEnd = forwardFinder(lower, '-->');
  const bangEnd = forwardFinder(lower, '--!>');
  let i = 0;
  while (i < lower.length) {
    const lt = lower.indexOf('<', i);
    if (lt === -1) break;
    if (lower.startsWith('<!--', lt)) {
      const end = commentEnd(lower, lt, plainEnd, bangEnd);
      if (end === -1) break;
      i = end;
      continue;
    }
    const next = lower.charCodeAt(lt + 1);
    if (next === 0x2f) {
      // An end tag.
      const nameEnd = tagNameEnd(lower, lt + 2);
      const name = parserName(lower.slice(lt + 2, nameEnd));
      work += stack.length;
      if (name !== '' && !PARSER_VOID.has(name) && (open.get(name) ?? 0) > 0) {
        while (pop() !== name) {
          /* pops the implied ends up to the matching element */
        }
      }
      if (work > MAX_NESTING_WORK) break;
      const gt = lower.indexOf('>', nameEnd);
      if (gt === -1) break;
      i = gt + 1;
      continue;
    }
    if (!isAsciiLetter(next)) {
      i = lt + 1;
      continue;
    }
    const nameEnd = tagNameEnd(lower, lt + 1);
    const outside = context() === HTML_CONTEXT;
    const name = parserName(lower.slice(lt + 1, nameEnd));
    const tag = scanOpenTag(lower, nameEnd);
    if (tag === undefined) break;
    i = tag.gt + 1;
    // htmlparser2 ignores a form inside a form, as the HTML standard does.
    if (name === 'form' && (open.get('form') ?? 0) > 0) continue;
    if (++elements > MAX_HTML_ELEMENTS) break;
    const implied = OPEN_IMPLIES_CLOSE.get(name);
    if (implied) {
      while (stack.length > 0 && implied.has(stack[stack.length - 1]!)) pop();
    }
    work += stack.length;
    if (RAW_TEXT.has(name) && outside) {
      const end = lower.indexOf(`</${name}`, i);
      if (end === -1) break;
      i = end;
      continue;
    }
    if (PARSER_VOID.has(name)) continue;
    push(name);
    if (stack.length > maxDepth) maxDepth = stack.length;
    // In svg and math `/>` closes the element, its own context counts (<svg/> closes too).
    if (tag.selfClosing && context() !== HTML_CONTEXT) pop();
    if (maxDepth > MAX_HTML_DEPTH || work > MAX_NESTING_WORK) break;
  }
  return { depth: maxDepth, work, elements };
}

/** Elements whose content the fallback drops: never shown, or not text at all. */
const STRIPPED_WITH_CONTENT = ['script', 'style', 'head', 'title', 'template', 'noscript'];
const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,8});/gi, (all, ref: string) => {
    if (ref.startsWith('#')) {
      const code =
        ref[1] === 'x' || ref[1] === 'X' ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
        ? String.fromCodePoint(code)
        : '';
    }
    return NAMED_ENTITIES[ref.toLowerCase()] ?? all;
  });
}

/**
 * Text of HTML without parsing it: comments and the content of elements
 * that are never shown are dropped, every other tag is removed, block
 * level tags become line breaks. Linear in the input, used when the HTML
 * is too deeply nested to parse. Hidden content is not recognized.
 */
export function stripTags(html: string): string {
  const lower = html.toLowerCase();
  const out: string[] = [];
  let i = 0;
  while (i < html.length) {
    const lt = lower.indexOf('<', i);
    if (lt === -1) {
      out.push(html.slice(i));
      break;
    }
    out.push(html.slice(i, lt));
    if (lower.startsWith('<!--', lt)) {
      const end = lower.indexOf('-->', lt + 4);
      if (end === -1) break;
      i = end + 3;
      continue;
    }
    const closing = lower.charCodeAt(lt + 1) === 0x2f;
    const nameStart = closing ? lt + 2 : lt + 1;
    if (!isAsciiLetter(lower.charCodeAt(nameStart))) {
      out.push('<');
      i = lt + 1;
      continue;
    }
    const nameEnd = tagNameEnd(lower, nameStart);
    const name = lower.slice(nameStart, nameEnd);
    const gt = lower.indexOf('>', nameEnd);
    if (gt === -1) break;
    i = gt + 1;
    if (!closing && STRIPPED_WITH_CONTENT.includes(name)) {
      const end = lower.indexOf(`</${name}`, i);
      if (end === -1) break;
      const endGt = lower.indexOf('>', end);
      if (endGt === -1) break;
      i = endGt + 1;
      continue;
    }
    if (name === 'br' || BLOCK_ELEMENTS.has(name)) out.push('\n');
    else out.push(' ');
  }
  return decodeEntities(out.join(''))
    .split('\n')
    .map((line) => line.replace(/[ \t\r\f\u00a0]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// -------------------------------------------------------- alternative parts

/**
 * True for a token like `local@domain.tld`: something, an @, something, a
 * dot, something. Checked in one pass per token, the regular expression
 * /\S+@\S+\.\S+/ backtracks cubically on input like `a@a@a@...`.
 */
function looksLikeAddress(token: string): boolean {
  const at = token.indexOf('@', 1);
  if (at === -1) return false;
  const dot = token.lastIndexOf('.');
  return dot >= at + 2 && dot <= token.length - 2;
}

/*
 * Bounds of the word comparison. NFKC can turn one character into 18
 * (U+FDFA), so a plain part of many megabytes must not be folded at once:
 * only its first MAX_COMPARE_CHARS characters count, they are folded token
 * by token in pieces of MAX_FOLD_CHARS, and at most MAX_COMPARE_WORDS words
 * are kept.
 */
const MAX_COMPARE_CHARS = MAX_TEXT_CHARS;
const MAX_FOLD_CHARS = 1024;
const MAX_COMPARE_WORDS = 200_000;
const URL_START = /https?:\/\/|www\./;

/** Words of at least three letters, digits only and URLs left out: they differ between parts for harmless reasons. */
function words(text: string): string[] {
  const out: string[] = [];
  const tokens = /\S+/g;
  const input = capText(text.slice(0, MAX_COMPARE_CHARS + 1)).text;
  for (let m = tokens.exec(input); m !== null; m = tokens.exec(input)) {
    const raw = m[0];
    for (let at = 0; at < raw.length; at += MAX_FOLD_CHARS) {
      let end = Math.min(raw.length, at + MAX_FOLD_CHARS);
      const code = raw.charCodeAt(end - 1);
      // Never split a surrogate pair.
      if (end < raw.length && code >= 0xd800 && code <= 0xdbff) end++;
      // Folding can produce white space (U+FDFA is four words), so split again.
      for (const folded of raw.slice(at, end).normalize('NFKC').toLowerCase().split(/\s+/)) {
        // A URL runs to the end of its token, what comes before it still counts.
        const url = folded.search(URL_START);
        const token = url === -1 ? folded : folded.slice(0, url);
        if (token === '' || looksLikeAddress(token)) continue;
        for (const w of token.match(/[\p{L}\p{N}]{3,}/gu) ?? []) {
          if (/^\p{N}+$/u.test(w)) continue;
          out.push(w);
          if (out.length >= MAX_COMPARE_WORDS) return out;
        }
      }
      if (end > at + MAX_FOLD_CHARS) at = end - MAX_FOLD_CHARS;
    }
  }
  return out;
}

/** Window of consecutive plain text words that is checked for text missing from the HTML. */
const MISMATCH_WINDOW = 24;
/** Missing words in one window that make a mismatch: a sentence or more of hidden text. */
const MISMATCH_MIN_MISSING = 15;
const MISMATCH_RATIO = 0.65;
/** Spread out differences: this many distinct missing words, making up this share of the plain part. */
const SPREAD_MIN_MISSING = 30;
const SPREAD_RATIO = 0.4;

/**
 * True when the plain text alternative of a message carries a substantial
 * amount of text that the visible text of its HTML alternative does not.
 * Apple Mail shows the HTML part, so text that only exists in the plain part
 * is invisible to the user but may reach the model.
 *
 * Words are compared, not lines, so different wrapping, link notation and
 * punctuation do not matter. It triggers on a run of words that is mostly
 * missing from the HTML (a hidden paragraph of about 15 words or more), or
 * when much of the plain part is missing overall. A short plain part ("this
 * message needs an HTML capable mail client") never triggers, neither do
 * plain parts that leave out text of the HTML.
 */
export function compareAlternatives(plainText: string, visibleHtmlText: string): boolean {
  const plain = words(plainText);
  if (plain.length < MISMATCH_MIN_MISSING) return false;
  const visible = new Set(words(visibleHtmlText));
  const missing = plain.map((w) => !visible.has(w));

  const window = Math.min(MISMATCH_WINDOW, plain.length);
  let inWindow = 0;
  for (let i = 0; i < plain.length; i++) {
    if (missing[i]) inWindow++;
    if (i >= window && missing[i - window]) inWindow--;
    if (
      i >= window - 1 &&
      inWindow >= MISMATCH_MIN_MISSING &&
      inWindow / window >= MISMATCH_RATIO
    ) {
      return true;
    }
  }

  const distinctPlain = new Set(plain);
  let distinctMissing = 0;
  for (const w of distinctPlain) if (!visible.has(w)) distinctMissing++;
  return (
    distinctMissing >= SPREAD_MIN_MISSING && distinctMissing / distinctPlain.size >= SPREAD_RATIO
  );
}
