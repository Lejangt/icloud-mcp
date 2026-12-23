import { describe, expect, it } from 'vitest';
import {
  buildContact,
  buildGroup,
  describeContact,
  describeGroup,
  escapeText,
  isGroup,
  MAX_CARD_LINES,
  parseVCard,
  serializeVCard,
  unescapeText,
  updateContact,
  updateGroup,
} from '../src/icloud/vcard.js';
import { underLimit } from './helpers/timing.js';

const NOW = new Date('2026-01-05T12:00:00Z');
const unfold = (text: string) => text.replace(/\r\n[ \t]/g, '');

const APPLE = [
  'BEGIN:VCARD',
  'VERSION:3.0',
  'PRODID:-//Apple Inc.//iPhone OS 18.0//EN',
  'N:Doe;Jane;Marie;Dr.;PhD',
  'FN:Dr. Jane Marie Doe PhD',
  'NICKNAME:Janie',
  'ORG:Acme\\, Inc.;Research',
  'TITLE:Chief',
  'item1.EMAIL;type=INTERNET;type=pref:jane@example.com',
  'item1.X-ABLabel:_$!<Work>!$_',
  'EMAIL;type=INTERNET;type=HOME:jane.home@example.com',
  'item2.EMAIL;type=INTERNET:jd@sideproject.example',
  'item2.X-ABLabel:Side project',
  'TEL;type=CELL;type=VOICE;type=pref:+49 170 1234567',
  'TEL;type=WORK;type=FAX:+49 30 1',
  'ADR;type=HOME;type=pref:;;1 Main St\\;Apt 2;Berlin;BE;10115;Germany',
  'item3.URL;type=pref:https\\://example.com/jane',
  'item3.X-ABLabel:_$!<HomePage>!$_',
  'BDAY:1990-05-17',
  'NOTE:Line one\\nLine two\\, with comma',
  'PHOTO;ENCODING=b;TYPE=JPEG:/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/',
  'X-ABRELATEDNAMES;type=pref:John',
  'X-CUSTOM-THING;X-FLAG=1:keep me',
  'UID:CONTACT-1',
  'REV:2025-01-01T00:00:00Z',
  'END:VCARD',
  '',
].join('\r\n');

describe('vCard text handling', () => {
  it('escapes and unescapes TEXT values', () => {
    expect(escapeText('a;b,c\\d\ne')).toBe('a\\;b\\,c\\\\d\\ne');
    expect(unescapeText('a\\;b\\,c\\\\d\\ne')).toBe('a;b,c\\d\ne');
  });

  it('round trips lines unchanged apart from folding', () => {
    const out = serializeVCard(parseVCard(APPLE));
    expect(unfold(out)).toBe(unfold(APPLE).replace('PRODID:', 'PRODID:'));
    // No line is longer than 75 octets.
    for (const line of out.split('\r\n')) expect(Buffer.byteLength(line)).toBeLessThanOrEqual(75);
  });

  it('folds long lines at 75 octets without splitting a character', () => {
    const note = 'ä'.repeat(100);
    const text = buildContact({ givenName: 'A', notes: note }, NOW).text;
    for (const line of text.split('\r\n')) expect(Buffer.byteLength(line)).toBeLessThanOrEqual(75);
    expect(describeContact(parseVCard(text)).notes).toBe(note);
  });

  it('refuses text that is not a vCard', () => {
    expect(() => parseVCard('hello')).toThrow(/not a vCard/);
    expect(() => parseVCard('BEGIN:VCARD\r\nFN:x\r\n')).toThrow(/not terminated/);
  });
});

describe('contacts', () => {
  it('reads an Apple vCard with grouped labels', () => {
    const c = describeContact(parseVCard(APPLE));
    expect(c).toEqual({
      uid: 'CONTACT-1',
      displayName: 'Dr. Jane Marie Doe PhD',
      prefix: 'Dr.',
      givenName: 'Jane',
      middleName: 'Marie',
      familyName: 'Doe',
      suffix: 'PhD',
      nickname: 'Janie',
      organization: 'Acme, Inc., Research',
      title: 'Chief',
      emails: [
        { value: 'jane@example.com', type: 'work' },
        { value: 'jane.home@example.com', type: 'home' },
        { value: 'jd@sideproject.example', type: 'side project' },
      ],
      phones: [
        { value: '+49 170 1234567', type: 'mobile' },
        { value: '+49 30 1', type: 'work fax' },
      ],
      addresses: [
        {
          street: '1 Main St;Apt 2',
          city: 'Berlin',
          region: 'BE',
          postalCode: '10115',
          country: 'Germany',
          type: 'home',
        },
      ],
      urls: [{ value: 'https://example.com/jane', type: 'homepage' }],
      birthday: '1990-05-17',
      notes: 'Line one\nLine two, with comma',
      hasPhoto: true,
    });
  });

  it('reads a birthday without year', () => {
    const text = APPLE.replace('BDAY:1990-05-17', 'BDAY;X-APPLE-OMIT-YEAR=1604:1604-05-17');
    expect(describeContact(parseVCard(text)).birthday).toBe('--05-17');
  });

  it('creates a contact with FN, N, labels and grouped custom labels', () => {
    const { text, uid } = buildContact(
      {
        givenName: 'Max',
        familyName: 'Muster',
        organization: 'Muster GmbH',
        emails: [
          { value: 'max@example.com', type: 'work' },
          { value: 'm@other.example', type: 'Club' },
        ],
        phones: [{ value: '+49 1', type: 'mobile' }],
        addresses: [
          { street: 'Weg 1', city: 'Köln', postalCode: '50667', country: 'DE', type: 'home' },
        ],
        birthday: '--12-24',
        notes: 'a; b, c\nnew line',
      },
      NOW,
      'NEW-1',
    );
    expect(uid).toBe('NEW-1');
    const t = unfold(text);
    expect(t).toContain('VERSION:3.0');
    expect(t).toContain('FN:Max Muster');
    expect(t).toContain('N:Muster;Max;;;');
    expect(t).toContain('ORG:Muster GmbH;');
    expect(t).toContain('EMAIL;TYPE=INTERNET;TYPE=WORK:max@example.com');
    expect(t).toContain('item1.EMAIL;TYPE=INTERNET:m@other.example');
    expect(t).toContain('item1.X-ABLabel:Club');
    expect(t).toContain('TEL;TYPE=CELL:+49 1');
    expect(t).toContain('ADR;TYPE=HOME:;;Weg 1;Köln;;50667;DE');
    expect(t).toContain('BDAY;X-APPLE-OMIT-YEAR=1604:1604-12-24');
    expect(t).toContain('NOTE:a\\; b\\, c\\nnew line');
    expect(t).toContain('REV:2026-01-05T12:00:00Z');
    expect(t).toContain('UID:NEW-1');
    const back = describeContact(parseVCard(text));
    expect(back).toMatchObject({
      displayName: 'Max Muster',
      emails: [
        { value: 'max@example.com', type: 'work' },
        { value: 'm@other.example', type: 'club' },
      ],
      birthday: '--12-24',
      notes: 'a; b, c\nnew line',
    });
  });

  it('makes a company contact from an organization alone', () => {
    const t = unfold(buildContact({ organization: 'Acme' }, NOW).text);
    expect(t).toContain('FN:Acme');
    expect(t).toContain('X-ABShowAs:COMPANY');
  });

  it('refuses a contact without any name, bad birthdays and bad values', () => {
    expect(() => buildContact({}, NOW)).toThrow(/needs a name/);
    expect(() => buildContact({ givenName: 'A', birthday: '1990-02-30' }, NOW)).toThrow(
      /not a valid date/,
    );
    expect(() => buildContact({ givenName: 'A', birthday: 'May 5' }, NOW)).toThrow(
      /must look like/,
    );
    expect(() => buildContact({ givenName: 'A', emails: [{ value: 'a\nb@x.y' }] }, NOW)).toThrow(
      /control/,
    );
    expect(() => buildContact({ givenName: 'A', addresses: [{ type: 'home' }] }, NOW)).toThrow(
      /at least one/,
    );
  });

  it('updates fields and keeps everything it does not know', () => {
    const updated = updateContact(
      APPLE,
      {
        title: 'Director',
        notes: null,
        givenName: 'Janet',
        phones: [{ value: '+49 170 1234567' }, { value: '+49 99', type: 'home' }],
      },
      NOW,
    );
    const t = unfold(updated);
    expect(t).toContain('TITLE:Director');
    expect(t).not.toContain('NOTE:');
    expect(t).toContain('N:Doe;Janet;Marie;Dr.;PhD');
    expect(t).toContain('FN:Dr. Janet Marie Doe PhD');
    expect(t).toContain('X-ABRELATEDNAMES;type=pref:John');
    expect(t).toContain('X-CUSTOM-THING;X-FLAG=1:keep me');
    expect(t).toContain(
      'PHOTO;ENCODING=b;TYPE=JPEG:/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/',
    );
    expect(t).toContain('PRODID:-//Apple Inc.//iPhone OS 18.0//EN');
    // The kept phone keeps its original parameters, the second fax is gone, the new one is added.
    expect(t).toContain('TEL;type=CELL;type=VOICE;type=pref:+49 170 1234567');
    expect(t).not.toContain('+49 30 1');
    expect(t).toContain('TEL;TYPE=HOME:+49 99');
    // Grouped emails stay untouched.
    expect(t).toContain('item1.X-ABLabel:_$!<Work>!$_');
    expect(t).toContain('UID:CONTACT-1');
    expect(t).toContain('REV:2026-01-05T12:00:00Z');
    expect(describeContact(parseVCard(updated))).toMatchObject({
      givenName: 'Janet',
      hasPhoto: true,
    });
  });

  it('removes the label line together with a removed grouped email', () => {
    const updated = updateContact(
      APPLE,
      { emails: [{ value: 'jane@example.com', type: 'work' }] },
      NOW,
    );
    const t = unfold(updated);
    expect(t).not.toContain('Side project');
    expect(t).not.toContain('jd@sideproject.example');
    expect(t).toContain('item1.EMAIL;type=INTERNET;type=pref:jane@example.com');
    expect(t).toContain('item1.X-ABLabel:_$!<Work>!$_');
  });

  it('refuses to update a group as a contact', () => {
    const { text } = buildGroup('Team', [], NOW);
    expect(() => updateContact(text, { title: 'x' }, NOW)).toThrow(/group/);
  });
});

describe('groups', () => {
  it('writes and reads a group with members', () => {
    const { text } = buildGroup('Family, close', ['A-1', 'B-2', 'A-1'], NOW, 'G-1');
    const t = unfold(text);
    expect(t).toContain('X-ADDRESSBOOKSERVER-KIND:group');
    expect(t).toContain('X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:A-1');
    expect(t.match(/MEMBER/g)).toHaveLength(2);
    const card = parseVCard(text);
    expect(isGroup(card)).toBe(true);
    expect(describeGroup(card)).toEqual({
      uid: 'G-1',
      name: 'Family, close',
      memberUids: ['A-1', 'B-2'],
    });
  });

  it('renames, adds and removes members without duplicates', () => {
    const { text } = buildGroup('Team', ['A-1', 'B-2'], NOW, 'G-1');
    const updated = updateGroup(
      text,
      { name: 'Crew', addMembers: ['C-3', 'a-1'], removeMembers: ['b-2'] },
      NOW,
    );
    expect(describeGroup(parseVCard(updated))).toEqual({
      uid: 'G-1',
      name: 'Crew',
      memberUids: ['A-1', 'C-3'],
    });
    expect(() => updateGroup(APPLE, { name: 'x' }, NOW)).toThrow(/not a group/);
  });
});

/*
 * Apple's grouped labels on a crafted card: every value used to search all
 * lines for its X-ABLabel, and an update compared every line with every
 * removed one, quadratic in the lines (9000 labeled emails took 2 to 3
 * seconds, 40000 took 33 seconds).
 */
describe('crafted cards with many labeled values', () => {
  const card = (n: number) => {
    const lines = ['BEGIN:VCARD', 'VERSION:3.0', 'FN:x'];
    for (let i = 1; i <= n; i++) {
      lines.push(`item${i}.EMAIL;type=INTERNET:a${i}@b.example`, `item${i}.X-ABLabel:lbl${i}`);
    }
    lines.push('END:VCARD');
    return lines.join('\r\n');
  };

  it('reads and updates a card just below the line limit in linear time', () => {
    const text = card(Math.floor((MAX_CARD_LINES - 3) / 2));
    const read = underLimit(() => describeContact(parseVCard(text)), 1000);
    expect(read.ms).toBeLessThan(1000);
    const data = read.value;
    expect(data.emails[4]).toEqual({ value: 'a5@b.example', type: 'lbl5' });
    const update = underLimit(
      () => updateContact(text, { emails: [{ value: 'a5@b.example' }] }, NOW),
      1000,
    );
    expect(update.ms).toBeLessThan(1000);
    const out = update.value;
    // The kept email keeps its label, the labels of the removed ones go with them.
    expect(describeContact(parseVCard(out)).emails).toEqual([
      { value: 'a5@b.example', type: 'lbl5' },
    ]);
    expect(out.match(/X-ABLabel/g)).toHaveLength(1);
  });

  it('refuses a card above the line limit quickly', () => {
    const { ms } = underLimit(
      () => expect(() => parseVCard(card(40_000))).toThrow(/more than 20000 lines/),
      1000,
    );
    expect(ms).toBeLessThan(1000);
  });
});
