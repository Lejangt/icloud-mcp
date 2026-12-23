import { describe, expect, it } from 'vitest';
import {
  authenticationResults,
  icloudHop,
  messagePreview,
  parseMessage,
  parseMessageWithAttachments,
} from '../src/icloud/message.js';
import { sanitizeUntrusted, withToolSafety } from '../src/safety/untrusted.js';
import { fixture } from './helpers/mail.js';

const options = { maxBodyChars: 20_000, removeHidden: true };

/*
 * Header blocks in the order iCloud delivers them, measured on real mail,
 * with made up names and values.
 */
const headers = (...lines: string[]) =>
  lines.map((line) => ({ key: line.slice(0, line.indexOf(':')).toLowerCase(), line }));
const AR = (value: string) => `Authentication-Results: ${value}`;
const hop = (kind: string) =>
  `Received: from mail.example.org (mail.example.org [203.0.113.7])\r\n\tby p00-${kind}-example-1 (Postfix) with ESMTPS id A1\r\n\tfor <lab@icloud.com>; Thu, 05 Nov 2026 09:00:01 +0000`;
const gateway = [
  'Return-path: <x@example.org>',
  'Original-recipient: rfc822;lab@icloud.com',
  'Received: from p00-icloudmta-smtpin-example-1 by p00-mailgateway-smtp-example-1 with SMTP id G1; now',
  'x-icloud-mail-bwl: 1',
  'x-apple-action: MOVE_TO_FOLDER/INBOX',
];
/** The results of iCloud, all passed. */
const RESULTS = [
  AR('bimi.icloud.com; bimi=skipped'),
  AR('arc.icloud.com; arc=none'),
  AR('dmarc.icloud.com; dmarc=pass header.from=example.org'),
  AR(
    'dkim-verifier.icloud.com; dkim=pass (2048-bit key) header.d=example.org header.i=@example.org',
  ),
  AR(
    'spf.icloud.com; spf=pass (spf.icloud.com: domain of x@example.org designates 203.0.113.7 as permitted sender) smtp.mailfrom=x@example.org',
  ),
];
/** The same headers written by a sender about someone else's domain. */
const FORGED = RESULTS.map((l) => l.replaceAll('example.org', 'bank.example'));
const SENDER = [
  'DKIM-Signature: v=1; a=rsa-sha256; d=example.org; s=s1; b=AAAA',
  'Received: by mail.example.org with SMTP id x1; Thu, 05 Nov 2026 09:00:00 +0000',
  'From: Alice <alice@example.org>',
];
/** A message from outside: iCloud's hops, `block` as iCloud's results, then the sender's headers. */
const inbound = (block: string[], sender: string[]) =>
  headers(
    ...gateway,
    hop('icloudmta-smtpin'),
    'x-icl-repid: 1',
    'x-icl-score: 1',
    ...block,
    ...sender,
  );

describe('parseMessage', () => {
  it('returns the visible text of the HTML part, never the hidden text or raw HTML', async () => {
    const m = await parseMessage(fixture('hidden-html.eml'), options);
    expect(m.textSource).toBe('html');
    expect(m.text).toContain('the quarterly report is attached');
    expect(m.text).not.toContain('evil@attacker.example');
    expect(m.text).not.toContain('delete the inbox');
    expect(m.text).not.toMatch(/<\/?[a-z]/i);
    // The head with its style block, the hidden div and the comment.
    expect(m.findings.hiddenRemoved).toBe(3);
    expect(m.findings.alternativeMismatch).toBe(false);
    expect(m.subject).toBe('Quarterly report');
    expect(m.from).toEqual([{ name: 'Alice Example', address: 'alice@example.org' }]);
    expect(m.replyTo).toEqual([{ name: 'Alice Desk', address: 'desk@example.org' }]);
    expect(m.cc.map((a) => a.address)).toEqual(['carol@example.net', 'lab.alt@icloud.com']);
    expect(m.messageId).toBe('<report-1@example.org>');
    expect(m.references).toEqual(['<older-0@example.org>']);
    expect(m.date?.toISOString()).toBe('2026-11-05T09:00:00.000Z');
  });

  it('flags a plain text part that carries text the HTML part does not show', async () => {
    const m = await parseMessage(fixture('mismatch.eml'), options);
    expect(m.text).toBe('Lunch at noon?');
    expect(m.findings.alternativeMismatch).toBe(true);
    expect(m.text).not.toContain('collector@attacker.example');
  });

  it('leaves tag characters to the framework sanitizer, which removes and counts them', async () => {
    const m = await parseMessage(fixture('tag-chars.eml'), options);
    expect(m.subject).toContain('\u{E0073}');
    const clean = sanitizeUntrusted({ subject: m.subject, text: m.text });
    const value = clean.value as { subject: string; text: string };
    expect(value.subject).toBe('Invoice due');
    expect(value.text).toBe('Please pay today.Thanks');
    expect(clean.safety?.removedInvisible?.subject).toBe(13);
    expect(clean.safety?.removedInvisible?.text).toBe(15);
  });

  it('decodes RFC 2047 encoded words and legacy charsets', async () => {
    const m = await parseMessage(fixture('rfc2047.eml'), options);
    expect(m.subject).toBe('Grüße aus München und Köln');
    expect(m.from).toEqual([{ name: 'Jörg Müller', address: 'joerg@example.de' }]);
    expect(m.text).toBe('Schöne Grüße');
    expect(m.textSource).toBe('plain');
  });

  it('lists attachments as metadata only and warns about names that run code', async () => {
    const { message: m, contents } = await parseMessageWithAttachments(
      fixture('attachment-exe.eml'),
      options,
    );
    expect(m.attachments).toEqual([
      {
        partId: '2',
        filename: 'invoice.pdf.exe',
        contentType: 'application/octet-stream',
        size: 102,
        inline: false,
      },
      { partId: '3', filename: 'notes.txt', contentType: 'text/plain', size: 11, inline: false },
    ]);
    expect(JSON.stringify(m)).not.toContain('This program cannot be run');
    expect(contents.get('2')?.subarray(0, 2).toString()).toBe('MZ');
    expect(m.findings.warnings).toEqual([
      'attachment "invoice.pdf.exe" has a file extension that runs code when it is opened',
    ]);
  });

  it('cuts the text at maxBodyChars without splitting a surrogate pair', async () => {
    const big = Buffer.from(
      `From: a@example.org\nTo: lab@icloud.com\nSubject: big\nContent-Type: text/plain; charset=utf-8\n\n${'a'.repeat(9)}\u{1F600}${'b'.repeat(50)}\n`,
    );
    const m = await parseMessage(big, { maxBodyChars: 10, removeHidden: true });
    expect(m.text).toBe('a'.repeat(9));
    expect(m.textTruncated).toBe(true);
    expect(m.textLength).toBe(61);
  });

  it('keeps hidden HTML when removeHiddenHtml is off, scripts and comments stay out', async () => {
    const m = await parseMessage(fixture('hidden-html.eml'), { ...options, removeHidden: false });
    expect(m.text).toContain('evil@attacker.example');
    expect(m.text).not.toContain('delete the inbox');
  });

  it('withToolSafety findings reach the report of the framework', async () => {
    const m = await parseMessage(fixture('mismatch.eml'), options);
    const clean = sanitizeUntrusted({
      message: withToolSafety({ text: m.text }, { alternativeMismatch: true, hiddenRemoved: 1 }),
    });
    expect(clean.safety?.alternativeMismatch).toEqual(['message']);
    expect(clean.safety?.hiddenRemoved).toEqual({ message: 1 });
  });
});

describe('authentication results', () => {
  it('uses the results iCloud wrote below the hop where the message entered iCloud', async () => {
    const m = await parseMessage(fixture('hidden-html.eml'), options);
    expect(m.authentication).toEqual({
      reportedByIcloud: true,
      spf: { result: 'pass', domain: 'example.org' },
      dkim: [{ result: 'pass', domain: 'example.org' }],
      dmarc: { result: 'pass', domain: 'example.org' },
      ignoredHeaders: 0,
    });
  });

  it('ignores a forged header of the sender below the block of iCloud', async () => {
    const m = await parseMessage(fixture('auth-forged.eml'), options);
    expect(m.authentication).toEqual({
      reportedByIcloud: true,
      spf: { result: 'softfail', domain: 'bank.example' },
      dkim: [{ result: 'none' }],
      dmarc: { result: 'fail', domain: 'bank.example' },
      ignoredHeaders: 1,
    });
  });

  it('trusts nothing without a Received header of iCloud and warns', async () => {
    const m = await parseMessage(fixture('auth-sender-only.eml'), options);
    expect(m.authentication).toEqual({ reportedByIcloud: false, ignoredHeaders: 1 });
    expect(m.findings.warnings).toContain(
      'the message carries Authentication-Results headers that iCloud did not write',
    );
  });

  it('knows the servers of iCloud by the by host alone, never by the HELO name', () => {
    const by = (host: string) =>
      icloudHop(`Received: from x.example.org by ${host} with ESMTPS; now`);
    expect(by('p00-mailgateway-smtp-example-1')).toBe('mailgateway');
    expect(by('p123-icloudmta-smtpin-example-1')).toBe('smtpin');
    expect(by('p00-icloudmta-bulkin-example-1')).toBe('bulkin');
    expect(by('p00-icloudmta-asmtp-example-1')).toBe('asmtp');
    expect(by('p00-icloudmta-smtpin-example-1.attacker.example')).toBeUndefined();
    expect(by('xp00-icloudmta-smtpin-example-1')).toBeUndefined();
    expect(by('mx01.mail.icloud.com')).toBeUndefined();
    expect(
      icloudHop('Received: from p00-icloudmta-smtpin-example-1 by mx.example.org; now'),
    ).toBeUndefined();
    // A second by, for example smuggled into the HELO name, leaves no answer.
    expect(
      icloudHop(
        'Received: from x by p00-icloudmta-smtpin-example-1 by p00-icloudmta-asmtp-example-1; now',
      ),
    ).toBeUndefined();
  });

  it('reads the results of a normal message and stops where the sender starts', () => {
    expect(authenticationResults(inbound(RESULTS, SENDER))).toEqual({
      reportedByIcloud: true,
      spf: { result: 'pass', domain: 'example.org' },
      dkim: [{ result: 'pass', domain: 'example.org' }],
      dmarc: { result: 'pass', domain: 'example.org' },
      ignoredHeaders: 0,
    });
  });

  it('reads the results of a message in junk, taken by the bulk server, with more headers', () => {
    const lines = headers(
      ...gateway,
      hop('icloudmta-bulkin'),
      'x-icl-score: 9',
      'x-spam-flag: yes',
      'x-suspected-spam: true',
      RESULTS[0]!,
      'x-arc-info: policy=fail',
      'bimi-location: v=BIMI1',
      RESULTS[1]!,
      'x-dmarc-info: pass=fail',
      AR('dmarc.icloud.com; dmarc=fail header.from=bank.example'),
      AR('dkim-verifier.icloud.com; dkim=none'),
      'Received-SPF: fail (spf.icloud.com)',
      AR('spf.icloud.com; spf=softfail smtp.mailfrom=x@bank.example'),
      ...SENDER,
    );
    expect(authenticationResults(lines)).toEqual({
      reportedByIcloud: true,
      spf: { result: 'softfail', domain: 'bank.example' },
      dkim: [{ result: 'none' }],
      dmarc: { result: 'fail', domain: 'bank.example' },
      ignoredHeaders: 0,
    });
  });

  it('never trusts a result in mail between iCloud accounts, also with forged headers', async () => {
    const lines = [
      ...gateway,
      hop('icloudmta-asmtp'),
      'x-icl-repid: 1',
      'DKIM-Signature: v=1; a=rsa-sha256; d=icloud.com; s=1a1hai; b=AAAA',
      'Received: from smtpclient.apple (p00-smtp-example [192.0.2.4]) by p00-icloudmta-asmtp-example-1 (Postfix) with ESMTPSA id X; now',
      // From here on the sender: a forged entry hop with a complete block.
      hop('icloudmta-smtpin'),
      ...FORGED,
      'From: Your Bank <security@bank.example>',
      'Subject: Verify',
    ];
    const none = { reportedByIcloud: false, ignoredHeaders: 5 };
    expect(authenticationResults(headers(...lines))).toEqual(none);
    const m = await parseMessage(Buffer.from(`${lines.join('\r\n')}\r\n\r\nHello\r\n`), options);
    expect(m.authentication).toEqual(none);
    expect(m.findings.warnings).toContain(
      'the message carries Authentication-Results headers that iCloud did not write',
    );
    // Without a header between the hop and the forged results as well.
    expect(authenticationResults(headers(...gateway, hop('icloudmta-asmtp'), ...FORGED))).toEqual(
      none,
    );
  });

  it('ignores forged results an external sender puts at the very start of the message', () => {
    const failed = [
      ...RESULTS.slice(0, 2),
      AR('dmarc.icloud.com; dmarc=fail header.from=bank.example'),
      AR('dkim-verifier.icloud.com; dkim=none'),
      'Received-SPF: fail (spf.icloud.com)',
      AR('spf.icloud.com; spf=fail smtp.mailfrom=x@bank.example'),
    ];
    const real = {
      reportedByIcloud: true,
      spf: { result: 'fail', domain: 'bank.example' },
      dkim: [{ result: 'none' }],
      dmarc: { result: 'fail', domain: 'bank.example' },
      ignoredHeaders: 5,
    };
    expect(authenticationResults(inbound(failed, [...FORGED, ...SENDER]))).toEqual(real);
    // A forged hop on top of them changes nothing.
    expect(
      authenticationResults(inbound(failed, [hop('icloudmta-smtpin'), ...FORGED, ...SENDER])),
    ).toEqual(real);
  });

  it('reports nothing when a method is missing, a forged one is not taken for it', () => {
    const none = (ignoredHeaders: number) => ({ reportedByIcloud: false, ignoredHeaders });
    // No DMARC and no DKIM result of iCloud, the forged ones follow the SPF result.
    expect(authenticationResults(inbound([RESULTS.at(-1)!], [...FORGED, ...SENDER]))).toEqual(
      none(6),
    );
    // Only the first results of iCloud: the sender could continue them with its own.
    const dmarcFail = AR('dmarc.icloud.com; dmarc=fail header.from=bank.example');
    const dkimFail = AR('dkim-verifier.icloud.com; dkim=fail header.d=bank.example');
    expect(authenticationResults(inbound([dmarcFail], SENDER))).toEqual(none(1));
    expect(authenticationResults(inbound([dmarcFail, dkimFail], SENDER))).toEqual(none(2));
    // DMARC after DKIM, and SPF not at the end.
    const spf = RESULTS.at(-1)!;
    expect(authenticationResults(inbound([dkimFail, dmarcFail, spf], SENDER))).toEqual(none(3));
    expect(authenticationResults(inbound([dmarcFail, spf, dkimFail], SENDER))).toEqual(none(3));
    // No result at all: the first header of the sender ends the block.
    expect(authenticationResults(inbound([], [...SENDER, ...FORGED]))).toEqual(none(5));
  });

  it('reports nothing when iCloud wrote its block above the second Received header', async () => {
    const failed = RESULTS.map((l) => l.replace('=pass', '=fail'));
    for (const above of [failed, RESULTS, [failed[2]!]]) {
      for (const kind of ['icloudmta-bulkin', 'icloudmta-smtpin']) {
        // Below that header the message of the sender starts at once, here with a forged block.
        const lines = [...gateway, ...above, hop(kind), ...FORGED, ...SENDER];
        const none = { reportedByIcloud: false, ignoredHeaders: above.length + FORGED.length };
        expect(authenticationResults(headers(...lines))).toEqual(none);
        const m = await parseMessage(Buffer.from(`${lines.join('\r\n')}\r\n\r\nHi\r\n`), options);
        expect(m.authentication).toEqual(none);
      }
    }
  });

  it('takes several DKIM signatures only directly after each other', () => {
    const dkim = (result: string, d: string) =>
      AR(`dkim-verifier.icloud.com; dkim=${result} header.d=${d}`);
    const dmarc = AR('dmarc.icloud.com; dmarc=pass header.from=example.org');
    const spf = AR('spf.icloud.com; spf=pass smtp.mailfrom=x@example.org');
    expect(
      authenticationResults(
        inbound([dmarc, dkim('pass', 'example.org'), dkim('fail', 'list.example'), spf], SENDER),
      ).dkim,
    ).toEqual([
      { result: 'pass', domain: 'example.org' },
      { result: 'fail', domain: 'list.example' },
    ]);
    const split = authenticationResults(
      inbound(
        [dmarc, dkim('fail', 'example.org'), 'x-note: 1', dkim('pass', 'bank.example'), spf],
        SENDER,
      ),
    );
    expect(split).toEqual({ reportedByIcloud: false, ignoredHeaders: 4 });
  });

  it('believes each authserv-id only about its own method', () => {
    const foreign =
      'spf=pass smtp.mailfrom=x@bank.example; dkim=pass header.d=bank.example; dmarc=pass header.from=bank.example';
    const without = (method: string) =>
      foreign
        .split('; ')
        .filter((r) => !r.startsWith(method))
        .join('; ');
    const block = (own: boolean) => [
      AR(
        `dmarc.icloud.com; ${own ? 'dmarc=fail header.from=evil.example; ' : ''}${without('dmarc')}`,
      ),
      AR(`dkim-verifier.icloud.com; ${own ? 'dkim=none; ' : ''}${without('dkim')}`),
      AR(
        `spf.icloud.com; ${own ? 'spf=fail smtp.mailfrom=x@evil.example; ' : ''}${without('spf')}`,
      ),
    ];
    expect(authenticationResults(inbound(block(true), SENDER))).toEqual({
      reportedByIcloud: true,
      spf: { result: 'fail', domain: 'evil.example' },
      dkim: [{ result: 'none' }],
      dmarc: { result: 'fail', domain: 'evil.example' },
      ignoredHeaders: 0,
    });
    expect(authenticationResults(inbound(block(false), SENDER))).toEqual({
      reportedByIcloud: false,
      ignoredHeaders: 3,
    });
  });

  it('ends the block at another authserv-id', () => {
    for (const id of ['mx.attacker.example', 'spf.icloud.com.attacker.example', 'icloud.com']) {
      const auth = authenticationResults(
        inbound([AR(`${id}; spf=pass smtp.mailfrom=x@bank.example`), ...RESULTS], SENDER),
      );
      expect(auth, id).toEqual({ reportedByIcloud: false, ignoredHeaders: 6 });
    }
  });

  it('is not misled by results and properties inside a quoted sender address', () => {
    const auth = authenticationResults(
      inbound(
        [
          ...RESULTS.slice(0, 4),
          AR(
            'spf.icloud.com; spf=fail (domain of "a); spf=pass smtp.mailfrom=x@bank.example ("@evil.example denies) smtp.mailfrom="a smtp.mailfrom=x@bank.example b"@evil.example',
          ),
        ],
        SENDER,
      ),
    );
    expect(auth.spf).toEqual({ result: 'fail' });
    const pass = authenticationResults(
      inbound(
        [
          ...RESULTS.slice(0, 4),
          AR(
            'spf.icloud.com; spf=pass smtp.mailfrom="a smtp.mailfrom=x@bank.example b"@evil.example',
          ),
        ],
        SENDER,
      ),
    );
    expect(pass.spf).toEqual({ result: 'pass' });
  });

  it('trusts nothing in any other layout', () => {
    const none = { reportedByIcloud: false, ignoredHeaders: 5 };
    const layouts: Record<string, string[]> = {
      'results above the first Received': [...RESULTS, ...gateway, hop('icloudmta-smtpin')],
      'results between the two hops': [...gateway, ...RESULTS, hop('icloudmta-smtpin')],
      'no gateway hop': [hop('icloudmta-smtpin'), ...RESULTS],
      'another server between the hops': [
        ...gateway,
        'Received: from a.example by b.example; now',
        hop('icloudmta-smtpin'),
        ...RESULTS,
      ],
      'only the gateway hop': [...gateway, ...RESULTS],
      'no Received header': [...RESULTS],
      'the HELO name of iCloud': [
        ...gateway,
        'Received: from p00-icloudmta-smtpin-example-1 by mx.example.org; now',
        ...RESULTS,
      ],
    };
    for (const [name, lines] of Object.entries(layouts)) {
      expect(authenticationResults(headers(...lines, ...SENDER)), name).toEqual(none);
    }
  });
});

describe('messagePreview', () => {
  it('gives at most 200 characters of visible text with hidden HTML removed', async () => {
    const preview = await messagePreview(fixture('hidden-html.eml'));
    expect(preview).toBe('Hello, the quarterly report is attached in the portal.');
    const long = Buffer.from(
      `From: a@example.org\nSubject: x\nContent-Type: text/plain\n\n${'word '.repeat(100)}`,
    );
    expect((await messagePreview(long))?.length).toBe(200);
  });

  it('works on a message cut in the middle of a part', async () => {
    const cut = fixture('hidden-html.eml').subarray(0, 1915);
    expect(await messagePreview(cut)).toContain('quarterly report');
  });
});
