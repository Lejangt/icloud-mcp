import { describe, expect, it } from 'vitest';
import {
  htmlToVisibleText,
  MAX_HTML_DEPTH,
  MAX_HTML_ELEMENTS,
  MAX_PREFIX_LEVELS,
  MAX_TEXT_CHARS,
  measureNesting,
  stripTags,
} from '../src/safety/html.js';
import { linearReference, loadScaledLimit, underLimit } from './helpers/timing.js';

/*
 * htmlparser2 needs time in proportion to the nesting depth for every tag,
 * so deeply nested HTML (100000 open <div>, about 12 seconds unguarded)
 * would stall the server. The limits fall back to stripping tags.
 */

describe('nesting limit', () => {
  it('converts 100000 unclosed <div> quickly, by stripping tags with a warning', () => {
    const html = `${'<div>'.repeat(100_000)}<span style="display:none">hidden</span>visible`;
    const { value, ms } = underLimit(() => htmlToVisibleText(html), 2000);
    expect(ms).toBeLessThan(2000);
    expect(value.text).toContain('visible');
    expect(value.hiddenRemoved).toBe(0);
    expect(value.warnings?.[0]).toMatch(/nested too deeply.*hidden content/);
  });

  it('bounds the total work, also when the depth stays under the limit', () => {
    const block = `${'<div>'.repeat(MAX_HTML_DEPTH - 1)}x${'</div>'.repeat(MAX_HTML_DEPTH - 1)}`;
    const { value, ms } = underLimit(() => htmlToVisibleText(block.repeat(60)), 3000);
    expect(ms).toBeLessThan(3000);
    expect(value.warnings?.[0]).toMatch(/nested too deeply/);
  });

  it('bounds end tags without an open element at depth', () => {
    const html = `${'<div>'.repeat(900)}${'</span>'.repeat(300_000)}text`;
    const { value, ms } = underLimit(() => htmlToVisibleText(html), 2000);
    expect(ms).toBeLessThan(2000);
    expect(value.warnings?.[0]).toMatch(/nested too deeply/);
  });

  it('keeps normal mail on the full path', () => {
    const html = `<table>${'<tr><td><p>row</p><li>x<li>y</td></tr>'.repeat(5000)}</table>`;
    expect(measureNesting(html).depth).toBeLessThan(10);
    const r = htmlToVisibleText(`${html}<div style="display:none">secret</div>`);
    expect(r.warnings).toBeUndefined();
    expect(r.text).not.toContain('secret');
    expect(r.hiddenRemoved).toBe(1);
  });

  it('follows implied closes: siblings of p, li and td do not nest', () => {
    expect(measureNesting('<p>a<p>b<p>c').depth).toBe(1);
    expect(measureNesting('<ul><li>a<li>b<li>c</ul>').depth).toBe(2);
    expect(measureNesting('<div><br><img src=x><input></div>').depth).toBe(1);
    // Script content is raw text, the tags inside it never open.
    expect(measureNesting('<script><div><div><div></script>').depth).toBe(0);
    expect(measureNesting('<!-- <div><div> -->').depth).toBe(0);
  });
});

describe('self closing tags', () => {
  it('counts <span/> as open, htmlparser2 keeps it open in HTML', () => {
    // 100000 <span/> took 12.7 s of CPU at depth 0 before.
    const html = `${'<span/>'.repeat(100_000)}visible`;
    const { value, ms } = underLimit(() => htmlToVisibleText(html), 2000);
    expect(ms).toBeLessThan(2000);
    expect(value.warnings?.[0]).toMatch(/nested too deeply/);
    expect(measureNesting('<span/><span/><span/>').depth).toBe(3);
  });

  it('closes on /> only for void elements and inside svg and math', () => {
    expect(measureNesting('<br/><img src=x/><hr />').depth).toBe(0);
    // The element opens and closes at once, so the depth reaches 2 for a moment.
    expect(measureNesting('<svg><g/><g/><path d="m0 0"/></svg>').depth).toBe(2);
    expect(measureNesting('<svg/><math/>').depth).toBe(1);
    // An integration point switches back to HTML rules.
    expect(measureNesting('<math><mi/><mi/></math>').depth).toBe(3);
    expect(measureNesting('<svg><foreignObject><div/><div/></foreignObject></svg>').depth).toBe(4);
  });

  it('keeps a slash at the end of an unquoted value with the value', () => {
    expect(measureNesting('<svg><g a=x/><g a=y/></svg>').depth).toBe(3);
    expect(measureNesting('<svg><g a="x"/><g a=\'y\'/></svg>').depth).toBe(2);
    // A > in a quoted value does not end the tag.
    expect(measureNesting('<div title="a>b"><div title=\'<div>\'></div></div>').depth).toBe(2);
  });

  it('parses tags in svg and math that are raw text in HTML', () => {
    const html = `<svg><title>${'<div>'.repeat(MAX_HTML_DEPTH + 10)}</title></svg>`;
    expect(measureNesting(html).depth).toBeGreaterThan(MAX_HTML_DEPTH);
    expect(htmlToVisibleText(html).warnings?.[0]).toMatch(/nested too deeply/);
  });

  it('ends comments where htmlparser2 does', () => {
    for (const open of ['<!-->', '<!--->', '<!-- a --!>']) {
      const html = `${open}${'<div>'.repeat(5)}-->`;
      expect(measureNesting(html).depth).toBe(5);
    }
  });

  it('stops at the limits on the real parser stack where the measurement is wrong', () => {
    // In svg </clippath> is </clipPath> and does not close a <clippath> opened in HTML.
    const html = `${'<desc><clippath><svg></clippath>'.repeat(400)}x`;
    expect(measureNesting(html).depth).toBeLessThan(MAX_HTML_DEPTH);
    const { value, ms } = underLimit(() => htmlToVisibleText(html), 2000);
    expect(ms).toBeLessThan(2000);
    expect(value.warnings?.[0]).toMatch(/nested too deeply/);
  });
});

describe('linear conversion', () => {
  it('quotes nested blockquotes with a capped prefix and keeps the format', () => {
    expect(htmlToVisibleText('a<blockquote>b<blockquote>c</blockquote>d</blockquote>e').text).toBe(
      'a\n\n> b\n\n> > c\n\n> d\n\ne',
    );
    const deep = htmlToVisibleText(`${'<blockquote>'.repeat(20)}x`).text;
    expect(deep).toBe(`${'> '.repeat(MAX_PREFIX_LEVELS)}x`);
  });

  it('caps the list indent', () => {
    expect(htmlToVisibleText('<ul><li>a<ul><li>b</ul></ul><ol start=3><li>c<li>d</ol>').text).toBe(
      '- a\n\n  - b\n\n3. c\n\n4. d',
    );
    const deep = htmlToVisibleText(`${'<ul><li>'.repeat(30)}x`)
      .text.split('\n')
      .pop();
    expect(deep).toBe(`${' '.repeat(2 * MAX_PREFIX_LEVELS)}- x`);
  });

  it('converts 56 KB of nested <blockquote> fast and without growing the text', () => {
    // 56 s and 16 MB of text before, every closing quote rewrote its content.
    const block = `${'<blockquote>x<br>'.repeat(990)}${'</blockquote>'.repeat(990)}`;
    const html = block.repeat(2);
    expect(html.length).toBeGreaterThan(56_000);
    const { value, ms } = underLimit(() => htmlToVisibleText(html), 2000);
    expect(ms).toBeLessThan(2000);
    expect(value.warnings).toBeUndefined();
    expect(value.text.length).toBeLessThan(2 * 990 * (2 * MAX_PREFIX_LEVELS + 4));
  });

  it('converts nested <ul><li> without growing the indent', () => {
    // 64 KB gave 64 MB of text before.
    const html = '<ul><li>x'.repeat(495);
    const { value, ms } = underLimit(() => htmlToVisibleText(html), 2000);
    expect(ms).toBeLessThan(2000);
    expect(value.text.length).toBeLessThan(495 * (2 * MAX_PREFIX_LEVELS + 6));
  });

  it('does not join the content of nested links and cells again on every close', () => {
    const text = 'word '.repeat(60_000);
    for (const [open, close] of [
      ['<a href="https://example.com/"><span>', '</span></a>'],
      ['<table><tr><td>', '</td></tr></table>'],
      ['<blockquote>', '</blockquote>'],
    ]) {
      const html = `${open!.repeat(320)}${text}${close!.repeat(320)}`;
      const { value, ms } = underLimit(() => htmlToVisibleText(html), 2000);
      expect(ms, open).toBeLessThan(2000);
      expect(value.text).toContain('word word');
    }
  });

  it('cuts the text at MAX_TEXT_CHARS with a note and a warning', () => {
    const html = `<p>${'abcdefghi '.repeat(150_000)}</p>`;
    const r = htmlToVisibleText(html);
    expect(r.text.length).toBeLessThan(MAX_TEXT_CHARS + 200);
    expect(r.text).toMatch(/\[Text cut: .*left out\.\]$/);
    expect(r.warnings).toContainEqual(expect.stringMatching(/cut at 1000000 characters/));
  });

  /*
   * About 2 MB of every kind of element, flat and nested close to the depth
   * limit, each converted in under two seconds. `full` inputs stay on the
   * full conversion, `limit` inputs exceed a limit and are stripped.
   */
  const unit = 2_000_000;
  const fill = (piece: string, size = unit): string =>
    piece.repeat(Math.floor(size / piece.length));
  const nested = (open: string, inner: string, close: string, levels: number): string =>
    `${open.repeat(levels)}${fill(inner, unit - (open.length + close.length) * levels)}${close.repeat(levels)}`;
  const inputs: Array<[string, string, 'full' | 'limit']> = [
    ['flat div', fill('<div>x</div>'), 'full'],
    ['flat spans with styles', fill('<span style="color:red;font-size:12px">x</span>'), 'full'],
    ['flat links', fill('<a href="https://example.com/abc">x</a>'), 'full'],
    ['flat images', fill('<img alt="a" src="x">'), 'full'],
    ['flat table cells', fill('<tr><td>a</td><td></td><th>b</th></tr>'), 'limit'],
    ['flat list items', fill('<li>x'), 'limit'],
    ['line breaks in quotes', `${'<blockquote>'.repeat(20)}${fill('<br>')}`, 'limit'],
    ['pre text in a quote', `<blockquote><pre>${fill('a\n b\t')}`, 'full'],
    ['hidden elements', fill('<div style="display:none">x</div><p hidden>y</p>'), 'full'],
    ['closed details', fill('<details><summary>s</summary>x</details>'), 'full'],
    ['comments', fill('<!-- c -->x'), 'full'],
    ['nested blockquote', nested('<blockquote>', 'word ', '</blockquote>', 990), 'full'],
    ['nested lists', nested('<ul><li>', 'word ', '</li></ul>', 495), 'full'],
    [
      'nested links',
      nested('<a href="https://example.com/"><span>', 'x ', '</span></a>', 495),
      'full',
    ],
    ['nested tables', nested('<table><tr><td>', 'x y ', '</table>', 330), 'full'],
    ['nested pre', nested('<pre>', 'a\n ', '</pre>', 990), 'full'],
    ['nested hidden', nested('<div style="visibility:hidden">', 'x', '</div>', 990), 'full'],
    [
      'tags in shallow quotes',
      nested('<blockquote>', 'some text<br>', '</blockquote>', 40),
      'full',
    ],
    ['tags in shallow lists', nested('<ol><li>', 'x<span>y</span>', '</ol>', 20), 'full'],
    ['tags deeply nested', nested('<div class="a b">', '<p>x</p>', '</div>', 990), 'limit'],
    [
      'spans with a style sheet',
      `<style>.a .b{display:none}</style>${nested('<span class="a">', '<b class="b">x</b> ', '</span>', 50)}`,
      'full',
    ],
    [
      'nested beyond the depth limit',
      `${'<div>'.repeat(MAX_HTML_DEPTH + 1)}${fill('x ')}`,
      'limit',
    ],
  ];
  for (const [label, html, path] of inputs) {
    // A busy machine (all test files run in parallel) can stretch one run, a slow conversion fails every try.
    it(`converts 2 MB of ${label} in under 2 s`, { retry: 2 }, () => {
      expect(html.length).toBeGreaterThan(unit * 0.9);
      // The reference is linear work that does not run the converter (about 300 ms idle, so the
      // limit stays 2 s there). Under load (other agents and test files on the same host) the
      // limit grows with the host, a conversion that grows faster than its input stays over it.
      const limit = loadScaledLimit(2000, () => linearReference(unit), 6);
      const { value, ms } = underLimit(() => htmlToVisibleText(html), limit);
      expect(ms).toBeLessThan(limit);
      expect(value.text.length).toBeLessThan(MAX_TEXT_CHARS + 400);
      const limited = (value.warnings ?? []).some((w) => /too deeply|too many elements/.test(w));
      expect(limited).toBe(path === 'limit');
    });
  }

  it('strips the tags of more than MAX_HTML_ELEMENTS elements with a warning', () => {
    const html = '<b>x</b>'.repeat(MAX_HTML_ELEMENTS + 1);
    expect(measureNesting(html).elements).toBeGreaterThan(MAX_HTML_ELEMENTS);
    const r = htmlToVisibleText(html);
    expect(r.warnings?.[0]).toMatch(/too many elements.*hidden content/);
    expect(htmlToVisibleText('<b>x</b>'.repeat(MAX_HTML_ELEMENTS)).warnings).toBeUndefined();
  });
});

describe('stripTags', () => {
  it('drops scripts, styles, comments and tags and decodes entities', () => {
    expect(
      stripTags(
        '<head><title>t</title></head><style>p{}</style><script>x()</script><!-- c --><p>A &amp; B&nbsp;&#x41;&#66;</p><br>next',
      ),
    ).toBe('A & B AB\n\nnext');
  });

  it('is linear on unterminated tags', () => {
    const { ms } = underLimit(() => stripTags('<a'.repeat(500_000)), 2000);
    expect(ms).toBeLessThan(2000);
  });
});
