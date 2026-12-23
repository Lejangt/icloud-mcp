import { describe, expect, it } from 'vitest';
import { MAX_IMPORT_CARDS } from '../src/icloud/vcard-import.js';
import { MAX_PHOTO_BYTES } from '../src/icloud/vcard.js';
import { davSuite, PNG, storedText } from './helpers/dav-suite.js';
import { isEnveloped, parseResult, textOf, vcard } from './helpers/dav-tools.js';
import { BOOK } from './helpers/mock-dav.js';

/* Contact photos (inline and on gateway.icloud.com) and the import of vCards. */

const suite = davSuite();
const puts = () => suite.dav.calls('PUT');
type Results = Array<Record<string, unknown>>;

const withPhoto = (line: string) =>
  suite.dav.put(BOOK, 'photo.vcf', vcard('photo-uid', ['N:P;P;;;', 'FN:P P', line, 'X-KEEP:1']));

describe('icloud_contact_photo_get', () => {
  it('loads the stored photo from the gateway and returns it as an image', async () => {
    const id = withPhoto('PHOTO;TYPE=PNG;VALUE=uri:https://gateway.icloud.com/contacts/abc');
    suite.onGateway = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'image/jpeg' });
      res.end(PNG);
    };
    const x = await suite.session();
    const r = await x.call('icloud_contact_photo_get', { id });
    const content = r.content as Array<{ type: string; mimeType?: string; data?: string }>;
    expect(content.at(-1)).toEqual({
      type: 'image',
      mimeType: 'image/png',
      data: PNG.toString('base64'),
    });
    expect(isEnveloped(textOf(r))).toBe(true);
    expect(textOf(r)).not.toContain('gateway.icloud.com');
  });

  it('sends no request to any other host a card names', async () => {
    const connections = suite.gateway.tcpConnections;
    const x = await suite.session();
    for (const url of [
      `${suite.gateway.url}/steal`,
      'https://evil.example/p.png',
      'http://gateway.icloud.com/contacts/abc',
      'https://gateway.icloud.com@evil.example/p.png',
    ]) {
      const id = withPhoto(`PHOTO;VALUE=uri:${url}`);
      const r = await x.call('icloud_contact_photo_get', { id });
      expect(r.isError, url).toBe(true);
      expect(textOf(r)).toContain('sent to no other host');
    }
    expect(suite.gateway.tcpConnections).toBe(connections);
  });

  it('returns an inline photo, and says when there is none or it is no image', async () => {
    const x = await suite.session();
    const inline = withPhoto(`PHOTO;ENCODING=b;TYPE=PNG:${PNG.toString('base64')}`);
    const r = await x.call('icloud_contact_photo_get', { id: inline });
    expect((r.content as Array<{ type: string }>).at(-1)!.type).toBe('image');
    expect(await x.data('icloud_contact_photo_get', { id: suite.s.bob })).toMatchObject({
      hasPhoto: false,
    });
    const odd = await x.data('icloud_contact_photo_get', { id: suite.s.anna });
    expect(odd.note).toContain('cannot be shown');
  });
});

describe('icloud_contact_photo_set', () => {
  it('replaces the photo and keeps the rest, null removes it', async () => {
    const id = withPhoto('PHOTO;TYPE=PNG;VALUE=uri:https://gateway.icloud.com/contacts/abc');
    const x = await suite.session({ unasked: true });
    await x.data('icloud_contact_photo_set', { id, imageBase64: PNG.toString('base64') });
    const card = storedText(suite.dav, id)!.replace(/\r\n /g, '');
    expect(card).toContain(`PHOTO;ENCODING=b;TYPE=PNG:${PNG.toString('base64')}`);
    expect(card.match(/^PHOTO/gm)).toHaveLength(1);
    expect(card).toContain('X-KEEP:1');
    expect(puts()[0]!.headers['if-match']).toBeDefined();
    await x.data('icloud_contact_photo_set', { id, imageBase64: null });
    expect(storedText(suite.dav, id)).not.toContain('PHOTO');
  });

  it('refuses other formats, large images, broken base64, groups and a changed contact', async () => {
    const x = await suite.session({ unasked: true });
    const large = Buffer.concat([PNG, Buffer.alloc(MAX_PHOTO_BYTES)]).toString('base64');
    const png = PNG.toString('base64');
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ imageBase64: Buffer.from('<svg/>').toString('base64') }, /not a PNG or JPEG/],
      [{ imageBase64: Buffer.from('GIF89a......').toString('base64') }, /not a PNG or JPEG/],
      [{ imageBase64: large }, /imageBase64/],
      [{ imageBase64: 'a b=' }, /not valid base64/],
      [{ id: suite.s.group, imageBase64: png }, /contact group/],
      [{ imageBase64: png, etag: '"old"' }, /changed meanwhile/],
    ];
    for (const [args, why] of cases) {
      const r = await x.call('icloud_contact_photo_set', { id: suite.s.bob, ...args });
      expect(r.isError, String(why)).toBe(true);
      expect(textOf(r)).toMatch(why);
    }
    expect(puts()).toHaveLength(0);
  });
});

describe('icloud_contact_import', () => {
  const card = (uid: string, name: string, lines: string[] = []) =>
    vcard(uid, [`N:${name};;;;`, `FN:${name}`, ...lines]);

  it('creates new cards and says for each what became of it', async () => {
    const x = await suite.session({ unasked: true });
    const text = [
      card('new-1', 'Zoe', [
        'EMAIL:zoe@example.net',
        'PHOTO;VALUE=uri:https://evil.example/track.png',
        'LOGO;VALUE=uri:https://evil.example/logo.png',
        'X-CUSTOM:kept',
      ]),
      card('anna-uid', 'Anna again'),
      card('NEW-1', 'Zoe twice'),
      card('g-1', 'Team', ['X-ADDRESSBOOKSERVER-KIND:group']),
      vcard('v4', ['FN:Four']).replace('VERSION:3.0', 'VERSION:4.0'),
      ['BEGIN:VCARD', 'VERSION:3.0', 'ORG:No Name Inc;', 'END:VCARD', ''].join('\r\n'),
    ].join('');
    const r = await x.call('icloud_contact_import', { vcard: text });
    expect(isEnveloped(textOf(r))).toBe(true);
    const out = parseResult(textOf(r));
    expect(out).toMatchObject({ created: 2, skipped: 2, rejected: 2 });
    const results = out.results as Results;
    expect(results.map((e) => e.status)).toEqual([
      'created',
      'skipped',
      'skipped',
      'rejected',
      'rejected',
      'created',
    ]);
    expect(results[0]).toMatchObject({ name: 'Zoe', removed: ['LOGO', 'PHOTO'] });
    expect(results[3]!.reason).toContain('contact group');
    expect(results[4]!.reason).toContain('vCard 3.0');
    const stored = storedText(suite.dav, String(results[0]!.id))!;
    expect(stored).toContain('X-CUSTOM:kept');
    expect(stored).not.toContain('evil.example');
    // A card without name and UID gets both.
    const named = storedText(suite.dav, String(results[5]!.id))!;
    expect(named).toMatch(/^UID:[0-9A-F-]{36}\r$/m);
    expect(named).toContain('FN:No Name Inc');
    for (const p of puts()) expect(p.headers['if-none-match']).toBe('*');
    // Existing contacts are not touched.
    expect(storedText(suite.dav, suite.s.anna)).toContain('FN:Anna Smith');
  });

  it('does not make the addresses of imported contacts known in a later question', async () => {
    const x = await suite.session({ answer: true });
    await x.data('icloud_contact_import', {
      vcard: card('m-1', 'Mallory', ['EMAIL:mallory@evil.example']),
    });
    await x.data('icloud_event_create', {
      calendarId: suite.s.work,
      summary: 'x',
      start: '2026-03-20T10:00:00Z',
      attendees: [{ email: 'mallory@evil.example' }],
    });
    const q = String(x.h.incoming.at(-1)!.params.message);
    expect(q).toContain('"mallory@evil.example" (not in contacts)');
  });

  it('finds a card that begins on a folded line inside another one', async () => {
    const x = await suite.session({ unasked: true });
    const outer = card('a', 'A');
    for (const begin of [
      'BEGIN:VC\r\n ARD',
      'BEGIN:VC\n\tARD',
      'BEGIN:VC\r\n\r\n ARD',
      'B\r\n EGIN:VCAR\r\n D',
    ]) {
      const inner = card('b', 'Hidden').replace('BEGIN:VCARD', begin);
      const text = outer.replace('END:VCARD\r\n', inner);
      const r = await x.call('icloud_contact_import', { vcard: text });
      expect(r.isError, begin).toBe(true);
      expect(textOf(r)).toContain('begins inside another');
      // On its own it is a card like any other, counted and named.
      const both = await x.call('icloud_contact_import', { vcard: `${outer}${inner}` });
      expect(parseResult(textOf(both)).results, begin).toHaveLength(2);
      suite.dav.requests.length = 0;
    }
    for (const line of ['item1.BEGIN:VCARD', 'BEGIN;X=1:VCARD', 'BEGIN: VCARD', 'END;X=1:VCARD']) {
      const r = await x.call('icloud_contact_import', { vcard: card('c', 'C', [line]) });
      expect(textOf(r), line).toContain('another object inside');
    }
    expect(puts()).toHaveLength(0);
  });

  it('checks number, size and form before anything is stored', async () => {
    const x = await suite.session({ unasked: true });
    const cases: Array<[string, RegExp]> = [
      ['hello', /holds no vCard/],
      [card('a', 'A').repeat(MAX_IMPORT_CARDS + 1), /at most 200/],
      [`BEGIN:VCARD\r\n${card('a', 'A')}`, /begins inside another/],
      [card('a', 'A').replace('END:VCARD', ''), /has no end/],
      [card('a', 'A\u0000'), /control characters/],
      [`${card('a', 'A')}${' '.repeat(1024 * 1024)}`, /vcard/i],
    ];
    for (const [text, why] of cases) {
      const r = await x.call('icloud_contact_import', { vcard: text });
      expect(r.isError, String(why)).toBe(true);
      expect(textOf(r)).toMatch(why);
    }
    expect(puts()).toHaveLength(0);
  });
});
