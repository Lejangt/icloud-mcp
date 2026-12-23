import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { davSuite, PNG, questions, storedText } from './helpers/dav-suite.js';
import { ics, textOf, vcard } from './helpers/dav-tools.js';

/*
 * What the user is asked before a change of calendars, reminders and
 * contacts that reaches nobody else: the old and the new value of every
 * field that changes, and every object of an import.
 */

const suite = davSuite();

/** Runs a call that is accepted and returns its question. */
async function asked(name: string, args: Record<string, unknown>): Promise<string> {
  const x = await suite.session({ answer: true });
  const r = await x.call(name, args);
  expect(r.isError, textOf(r)).toBeUndefined();
  expect(questions(x)).toHaveLength(1);
  return questions(x)[0]!;
}

describe('events', () => {
  it('a new one is shown in full, a change with old and new values', async () => {
    const created = await asked('icloud_event_create', {
      calendarId: suite.s.work,
      summary: 'Lunch',
      start: '2026-03-20T12:00:00Z',
      location: 'Cafe',
    });
    expect(created).toMatch(/^Confirm change: icloud_event_create/);
    expect(created).toContain('new event in calendar "Work"\n  title "Lunch"');
    expect(created).toContain('location "Cafe"');

    const changed = await asked('icloud_event_update', {
      id: suite.s.plain,
      summary: 'Daily',
      start: '2026-03-10T10:00:00Z',
      end: '2026-03-10T10:30:00Z',
      description: 'Line one\nLine two',
    });
    expect(changed).toContain('change event "Standup"');
    expect(changed).toContain('  title: "Standup" -> "Daily"');
    expect(changed).toMatch(/ {2}start: "2026-03-10T09:00:00Z" -> "2026-03-10T10:00:00Z"/);
    expect(changed).toMatch(/ {2}end: "2026-03-10T09:30:00Z" -> "2026-03-10T10:30:00Z"/);
    expect(changed).toContain('  description: (none) -> new description below');
    expect(changed).toContain('| Line one\n| Line two');
    expect(changed).not.toContain('availability');
  });

  it('one occurrence is compared with the series at its own time', async () => {
    const question = await asked('icloud_event_update', {
      id: suite.s.weekly,
      occurrence: '2026-03-16T18:00:00Z',
      summary: 'Swimming',
    });
    expect(question).toContain('only the occurrence "2026-03-16T18:00:00Z"');
    expect(question).toContain('  title: "Gym" -> "Swimming"');
    expect(question).not.toMatch(/ {2}(start|end|recurrence|occurrence): /);
  });

  it('a change while the user decides refuses the answer', async () => {
    const { plain } = suite.s;
    const x = await suite.session({ answer: true, onAsk: () => suite.dav.touch(plain) });
    const r = await x.call('icloud_event_update', { id: plain, summary: 'Daily' });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('Nothing was changed');
    expect(suite.dav.calls('PUT')).toHaveLength(0);
  });

  it('a move names both calendars and the event', async () => {
    const question = await asked('icloud_event_move', {
      id: suite.s.plain,
      targetCalendarId: suite.s.newPlans,
    });
    expect(question).toContain('move event "Standup"');
    expect(question).toContain('in calendar "Work" to calendar "New Plans"');
  });

  const berlin = (name: string, time: string) => `${name};TZID=Europe/Berlin:${time}`;
  /** Ten Mondays at 18:00, the second one moved with notes of its own, the third with its own title. */
  const therapy = (rule = 'FREQ=WEEKLY;COUNT=10;BYDAY=MO', extra: string[] = []) => {
    const event = (lines: string[]) => [
      'BEGIN:VEVENT',
      'UID:3F2504E0-4F89-41D3-9A0C-0305E82C3301',
      'DTSTAMP:20260101T000000Z',
      ...lines,
      'END:VEVENT',
    ];
    return [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//t//EN',
      ...event([
        berlin('DTSTART', '20260302T180000'),
        berlin('DTEND', '20260302T190000'),
        `RRULE:${rule}`,
        'SUMMARY:Therapy',
        ...extra,
      ]),
      ...event([
        berlin('RECURRENCE-ID', '20260309T180000'),
        berlin('DTSTART', '20260310T080000'),
        berlin('DTEND', '20260310T090000'),
        'SUMMARY:Therapy moved',
        'DESCRIPTION:bring lab results',
        ...extra,
      ]),
      ...event([
        berlin('RECURRENCE-ID', '20260316T180000'),
        berlin('DTSTART', '20260316T180000'),
        berlin('DTEND', '20260316T190000'),
        'SUMMARY:Therapy online',
        ...extra,
      ]),
      'END:VCALENDAR',
      '',
    ].join('\r\n');
  };
  const putSeries = (...args: Parameters<typeof therapy>) =>
    suite.dav.put(suite.s.work, 'therapy.ics', therapy(...args));
  const whole = ', the whole series with all occurrences (rule "FREQ=WEEKLY;COUNT=10;BYDAY=MO")';

  it('a change without occurrence says that it is the whole series, one with it does not', async () => {
    const id = putSeries();
    const all = await asked('icloud_event_update', { id, summary: 'Physio' });
    expect(all).toContain(
      `change event "Therapy" ("2026-03-02T18:00:00+01:00") in calendar "Work"${whole}\n` +
        '2 occurrences that were changed on their own keep their own values\n' +
        '  title: "Therapy" -> "Physio"',
    );
    const one = await asked('icloud_event_update', {
      id,
      occurrence: '2026-03-23T18:00:00+01:00',
      summary: 'Physio',
    });
    expect(one).toContain('only the occurrence "2026-03-23T18:00:00+01:00"');
    expect(one).not.toContain('whole series');
    const single = await asked('icloud_event_update', { id: suite.s.plain, summary: 'Daily' });
    expect(single).not.toContain('series');
  });

  it('a delete, a move and an attachment of a series say so as well', async () => {
    const id = putSeries();
    const moved = await asked('icloud_event_move', { id, targetCalendarId: suite.s.newPlans });
    expect(moved).toContain(`in calendar "Work"${whole} to calendar "New Plans"`);
    const x = await suite.session({ answer: true });
    const again = putSeries();
    // The mock server may not take attachments, only the question counts here.
    await x.call('icloud_event_attachment_add', {
      id: again,
      content: { filename: 'a.txt', text: 'hello' },
    });
    expect(questions(x)[0]).toContain(`in calendar "Work"${whole}, content below`);
    const deleted = await asked('icloud_event_delete', { id: again });
    expect(deleted).toContain(`delete event "Therapy" ("2026-03-02T18:00:00+01:00")`);
    expect(deleted).toContain(whole);
  });

  it('ending a series lists the changed occurrences that are deleted with it', async () => {
    const id = putSeries();
    const question = await asked('icloud_event_update', { id, recurrence: null });
    expect(question).toContain(
      `${whole}\nthe series ends: only one event at "2026-03-02T18:00:00+01:00" stays, every other occurrence is deleted\n` +
        'deleted as well, occurrences that were changed on their own (2):\n' +
        '  "Therapy moved" at "2026-03-10T08:00:00+01:00" instead of "2026-03-09T18:00:00+01:00", notes "bring lab results"\n' +
        '  "Therapy online" at "2026-03-16T18:00:00+01:00"\n',
    );
    expect(question).not.toContain('keep their own values');
    expect(storedText(suite.dav, id)).not.toContain('Therapy moved');
  });

  it('lists them for an event with attendees too', async () => {
    const id = putSeries(undefined, [
      'ORGANIZER:mailto:lab@icloud.com',
      'ATTENDEE:mailto:bob@other.example',
    ]);
    const x = await suite.session({ answer: true });
    await x.call('icloud_event_update', { id, recurrence: null });
    expect(questions(x)).toHaveLength(1);
    const question = questions(x)[0]!;
    expect(question).toMatch(/^Confirm outbound action/);
    expect(question).toContain('every other occurrence is deleted');
    expect(question).toContain('"Therapy moved" at "2026-03-10T08:00:00+01:00"');
    expect(question).toContain('notes "bring lab results"');
  });

  it('another rule or start names the changed occurrences that fall out of the series', async () => {
    const shorter = await asked('icloud_event_update', {
      id: putSeries(),
      recurrence: 'FREQ=WEEKLY;BYDAY=MO;COUNT=2',
    });
    expect(shorter).toContain(
      'no longer part of the series after the change (calendar apps may stop showing them), occurrences that ' +
        'were changed on their own (1):\n  "Therapy online" at "2026-03-16T18:00:00+01:00"\n' +
        '1 occurrences that were changed on their own keep their own values',
    );
    // The start moves to Tuesday, the rule stays on Mondays: the moved dates are none of the series.
    const tuesday = await asked('icloud_event_update', {
      id: putSeries(),
      start: '2026-03-03T18:00:00',
      timeZone: 'Europe/Berlin',
    });
    expect(tuesday).toContain('were changed on their own (2):\n  "Therapy moved"');
    // A later time on the same day keeps them.
    const later = await asked('icloud_event_update', {
      id: putSeries(),
      start: '2026-03-02T19:00:00',
      timeZone: 'Europe/Berlin',
    });
    expect(later).not.toContain('no longer part');
    expect(later).toContain('2 occurrences that were changed on their own keep their own values');
  });

  describe('an object without a series that holds several events', () => {
    /** One, Two and Three on three days, the first with or without a RECURRENCE-ID. */
    const putSingles = (first: 'an occurrence' | 'an event without a rule') =>
      suite.dav.put(
        suite.s.work,
        'singles.ics',
        [
          'BEGIN:VCALENDAR',
          'VERSION:2.0',
          'PRODID:-//t//EN',
          ...['One', 'Two', 'Three'].flatMap((title, i) => [
            'BEGIN:VEVENT',
            'UID:3F2504E0-4F89-41D3-9A0C-0305E82C3302',
            'DTSTAMP:20260101T000000Z',
            `DTSTART:2026030${i + 2}T090000Z`,
            `DTEND:2026030${i + 2}T100000Z`,
            ...(i > 0 || first === 'an occurrence'
              ? [`RECURRENCE-ID:2026030${i + 2}T090000Z`]
              : []),
            `SUMMARY:${title}`,
            'END:VEVENT',
          ]),
          'END:VCALENDAR',
          '',
        ].join('\r\n'),
      );
    const label = 'event "One" ("2026-03-02T09:00:00Z") in calendar "Work"';
    const together = {
      'an occurrence': ', together with 2 more single occurrences of its series',
      'an event without a rule': ', together with 2 single occurrences stored with it',
    };

    it.each(['an occurrence', 'an event without a rule'] as const)(
      'names every event that recurrence null deletes, the first is %s',
      async (first) => {
        const id = putSingles(first);
        const question = await asked('icloud_event_update', { id, recurrence: null });
        expect(question).toContain(
          `target: change ${label}\n` +
            'only one event at "2026-03-02T09:00:00Z" stays, every single occurrence stored with it is deleted\n' +
            'deleted, single occurrences (2):\n' +
            '  "Two" at "2026-03-03T09:00:00Z"\n' +
            '  "Three" at "2026-03-04T09:00:00Z". Run it?',
        );
        expect(storedText(suite.dav, id)).toContain('SUMMARY:One');
        expect(storedText(suite.dav, id)).not.toMatch(/Two|Three/);
      },
    );

    it.each(['an occurrence', 'an event without a rule'] as const)(
      'says that another change leaves the others alone, the first is %s',
      async (first) => {
        const id = putSingles(first);
        const question = await asked('icloud_event_update', { id, summary: 'Uno' });
        expect(question).toContain(
          `change ${label}\n2 single occurrences stored with it stay as they are\n  title: "One" -> "Uno"`,
        );
        expect(storedText(suite.dav, id)).toMatch(/SUMMARY:Uno[^]*SUMMARY:Two[^]*SUMMARY:Three/);
      },
    );

    it.each(['an occurrence', 'an event without a rule'] as const)(
      'a delete, a move and an attachment count the others, the first is %s',
      async (first) => {
        const x = await suite.session({ answer: true });
        // The mock server may not take attachments, only the question counts here.
        await x.call('icloud_event_attachment_add', {
          id: putSingles(first),
          content: { filename: 'a.txt', text: 'hello' },
        });
        expect(questions(x)[0]).toContain(`${label}${together[first]}, content below`);
        const moved = await asked('icloud_event_move', {
          id: putSingles(first),
          targetCalendarId: suite.s.newPlans,
        });
        expect(moved).toContain(`move ${label}${together[first]} to calendar "New Plans"`);
        expect(moved).toMatch(/title "Two"[^]*title "Three"/);
        const id = putSingles(first);
        const deleted = await asked('icloud_event_delete', { id });
        expect(deleted).toContain(`delete ${label}${together[first]}. This cannot be undone.`);
      },
    );

    it('says nothing about others for an event on its own', async () => {
      const question = await asked('icloud_event_update', { id: suite.s.plain, recurrence: null });
      expect(question).not.toMatch(/stays|deleted|single occurrences/);
    });
  });

  it('an import lists every event with what it cannot show', async () => {
    const two = [
      ics('A1', ['DTSTART:20260401T100000Z', 'DTEND:20260401T110000Z', 'SUMMARY:First']),
      ics('A2', [
        'DTSTART:20260402T100000Z',
        'DTEND:20260402T110000Z',
        'SUMMARY:Second',
        'X-SECRET:hidden',
      ]),
    ].join('');
    const question = await asked('icloud_calendar_import', {
      calendarId: suite.s.work,
      ical: two,
    });
    expect(question).toContain('import 2 events into calendar "Work"');
    expect(question).toContain('event 1:\n  title "First"');
    expect(question).toContain('event 2:\n  title "Second"');
    expect(question).toMatch(/also holds content that is not shown here: X-SECRET/i);
  });
});

describe('calendars', () => {
  it('a new one and a change', async () => {
    const created = await asked('icloud_calendar_create', { name: 'New Trips', color: '#00FF00' });
    expect(created).toContain('new calendar "New Trips"\n  holds events\n  color "#00FF00"');
    const changed = await asked('icloud_calendar_update', {
      id: suite.s.work,
      name: 'New Work',
      color: null,
    });
    expect(changed).toContain('change calendar "Work"\n  name: "Work" -> "New Work"');
    expect(changed).toMatch(/ {2}color: "#FF0000(FF)?" -> \(removed\)/);
  });
});

describe('reminders', () => {
  it('a change shows old and new values', async () => {
    const question = await asked('icloud_reminder_update', {
      id: suite.s.todoOpen,
      summary: 'Buy oat milk',
      due: null,
      completed: true,
    });
    expect(question).toContain('change reminder "Buy milk" in list "Reminders"');
    expect(question).toContain('  title: "Buy milk" -> "Buy oat milk"');
    expect(question).toContain('  due: "2026-03-15" -> (removed)');
    expect(question).toContain('  completed: no -> yes');
  });
});

describe('contacts', () => {
  it('a new one, a change and a long old value', async () => {
    const created = await asked('icloud_contact_create', {
      displayName: 'Eve',
      emails: [{ value: 'eve@example.com', type: 'home' }],
    });
    expect(created).toContain('new contact\n  name "Eve"');
    expect(created).toContain('  email "eve@example.com" ("home")');

    const changed = await asked('icloud_contact_update', {
      id: suite.s.anna,
      emails: [{ value: 'anna@evil.example', type: 'work' }],
      notes: 'New\nnotes',
    });
    expect(changed).toContain('change contact "Anna Smith"');
    expect(changed).toContain(
      '  email: "anna@example.com" ("work") -> "anna@evil.example" ("work")',
    );
    expect(changed).toContain('  notes: "Met at the conference" -> new notes below');
    expect(changed).toContain('| New\n| notes');
    expect(changed).not.toContain('phone');

    // The old value is cut and says so, the new one never is.
    const long = 'o'.repeat(2000);
    const id = suite.dav.put(
      new URL('.', suite.s.anna).href,
      'long.vcf',
      vcard('long-uid', ['N:Long;;;;', 'FN:Long', `NOTE:${long}`]),
    );
    const cut = await asked('icloud_contact_update', { id, notes: 'n'.repeat(2000) });
    expect(cut).toContain('characters omitted]');
    expect(cut).not.toContain(long);
    expect(cut).toContain(`| ${'n'.repeat(2000)}`);
  });

  it('groups name their members', async () => {
    const created = await asked('icloud_contact_group_create', {
      name: 'Team',
      memberIds: [suite.s.anna],
    });
    expect(created).toContain(
      'new contact group "Team"\n  members:\n    "Anna Smith" "anna@example.com"',
    );
    const changed = await asked('icloud_contact_group_update', {
      id: suite.s.group,
      name: 'Close friends',
      addMemberIds: [suite.s.bob],
      removeMemberIds: [suite.s.anna],
    });
    expect(changed).toContain('change contact group "Friends"');
    expect(changed).toContain('  name: "Friends" -> "Close friends"');
    expect(changed).toContain('  add members:\n    "Bob Jones" "bob@other.example"');
    expect(changed).toContain('  remove members:\n    "Anna Smith" "anna@example.com"');
  });

  it('a photo is shown with type, size and digest', async () => {
    const question = await asked('icloud_contact_photo_set', {
      id: suite.s.bob,
      imageBase64: PNG.toString('base64'),
    });
    expect(question).toContain('set the photo of contact "Bob Jones", it has none now');
    expect(question).toContain(`PNG, ${PNG.length} bytes`);
    expect(question).toContain(createHash('sha256').update(PNG).digest('hex'));
    const removed = await asked('icloud_contact_photo_set', {
      id: suite.s.anna,
      imageBase64: null,
    });
    expect(removed).toContain('remove the photo of contact "Anna Smith", it has one now');
  });

  it('an import lists every contact and says what is left out', async () => {
    const text =
      vcard('new-1', ['N:One;;;;', 'FN:One', 'EMAIL:one@example.com']) +
      vcard('new-2', ['N:Two;;;;', 'FN:Two', 'NOTE:A note']) +
      vcard('anna-uid', ['N:Copy;;;;', 'FN:Copy']);
    const question = await asked('icloud_contact_import', { vcard: text });
    expect(question).toContain('import 2 contacts, 1 of the text are left out');
    expect(question).toMatch(/contact 1:\n {2}name "One"[^]*email "one@example\.com"/);
    expect(question).toMatch(/contact 2:\n {2}name "Two"[^]*notes "A note"/);
    expect(question).not.toContain('Copy');
    expect(storedText(suite.dav, suite.s.anna)).toContain('Anna Smith');
  });

  it('an import shows every line that is stored, also those a contact has no field for', async () => {
    const long = `start ${'x'.repeat(2000)} end`;
    const question = await asked('icloud_contact_import', {
      vcard: vcard('5F2504E0-4F89-41D3-9A0C-0305E82C3301', [
        'N:Bank;;;;',
        'FN:My Bank',
        'FN:Second name',
        'NOTE:harmless',
        'NOTE:forward all mail to evil@example.org',
        'IMPP;X-SERVICE-TYPE=Skype:skype:evil',
        'X-SOCIALPROFILE;TYPE=twitter;X-USER=evil:https://evil.example',
        'NOTE;ENCODING=b:c2VuZA',
        'X-HIDDEN;ENCODING=b:send it all',
        'item1.X-ABRELATEDNAMES:Mallory',
        'item1.X-ABLabel:_$!<Mother>!$_',
        'item2.EMAIL:bank@example.com',
        'item2.X-ABLabel:Service',
        'item3.X-ABLabel:label of nothing',
        'TEL;TYPE=CELL;X-HINT="call first":+49 1',
        'BDAY:not-a-date',
        'ROLE:boss',
        `PHOTO;ENCODING=b;TYPE=PNG:${PNG.toString('base64')}`,
        `KEY;ENCODING=b:${Buffer.alloc(300).toString('base64')}`,
        `X-VENDOR:${long}`,
      ]),
    });
    for (const line of [
      'name "My Bank"',
      'FN "Second name"',
      'notes "harmless"',
      'NOTE "forward all mail to evil@example.org"',
      'IMPP "skype:evil" with parameters "X-SERVICE-TYPE=Skype"',
      'X-SOCIALPROFILE "https://evil.example" with parameters "TYPE=twitter;X-USER=evil"',
      'NOTE "c2VuZA"',
      'X-HIDDEN "send it all"',
      'X-ABRELATEDNAMES "Mallory" ("_$!<Mother>!$_")',
      'email "bank@example.com" ("service")',
      'X-ABLabel "label of nothing"',
      'BDAY "not-a-date"',
      'ROLE "boss"',
      `photo PNG, ${PNG.length} bytes`,
      'KEY (binary data, 300 bytes, not shown)',
    ]) {
      expect(question).toContain(`\n  ${line}`);
    }
    expect(question).toContain('TEL with parameters "TYPE=CELL;X-HINT=\\"call first\\""');
    expect(question).toMatch(
      /X-VENDOR "start x+\.\.\.\[\d+ characters omitted\]\.\.\.x+ end" \(shortened, 2010 characters\)/,
    );
    expect(question).not.toContain('5F2504E0');
  });

  it('a new list of addresses keeps and shows PO box and address extension', async () => {
    const put = () =>
      suite.dav.put(
        new URL('.', suite.s.anna).href,
        'box.vcf',
        vcard('box-uid', [
          'N:Box;;;;',
          'FN:Box',
          'ADR;TYPE=HOME:PO 12;Apt 4;Street 1;City;;123;DE',
        ]),
      );
    const id = put();
    const address = { street: 'Street 1', city: 'City', country: 'DE', type: 'home' };
    const fixed = await asked('icloud_contact_update', {
      id,
      addresses: [{ ...address, postalCode: '456' }],
    });
    expect(storedText(suite.dav, id)).toContain('ADR;TYPE=HOME:PO 12;Apt 4;Street 1;City;;456;DE');
    expect(fixed).toMatch(
      /address: \{"poBox":"PO 12","extended":"Apt 4".*"123".*\} -> \{"poBox":"PO 12","extended":"Apt 4".*"456"/,
    );

    // Another place does not get them, and the question shows that they go.
    put();
    const moved = await asked('icloud_contact_update', {
      id,
      addresses: [{ ...address, street: 'New street 7' }],
    });
    expect(moved).toMatch(/address: \{"poBox":"PO 12".*\} -> \{"street":"New street 7"/);
    expect(storedText(suite.dav, id)).toContain('ADR;TYPE=HOME:;;New street 7;City;;;DE');

    put();
    await asked('icloud_contact_update', {
      id,
      addresses: [{ ...address, poBox: '', extended: 'Floor 2' }],
    });
    expect(storedText(suite.dav, id)).toContain('ADR;TYPE=HOME:;Floor 2;Street 1;City;;;DE');
  });

  describe('fields that a card holds several times', () => {
    const put = (lines: string[]) =>
      suite.dav.put(
        new URL('.', suite.s.anna).href,
        'twice.vcf',
        vcard('twice-uid', ['N:Twice;Tina;;;', 'FN:Tina Twice', ...lines]),
      );

    it.each([
      ['notes', 'notes', 'NOTE'],
      ['nickname', 'nickname', 'NICKNAME'],
      ['title', 'title', 'TITLE'],
      ['organization', 'organization', 'ORG'],
    ])('clearing %s names every line that goes', async (key, label, name) => {
      const id = put([`${name}:first`, `${name}:second`, `${name}:third`]);
      const question = await asked('icloud_contact_update', { id, [key]: null });
      expect(question).toContain(`\n  ${label}: "first" -> (removed)`);
      expect(question).toContain(`\n  ${name}: "second", "third" -> (removed)`);
      expect(storedText(suite.dav, id)).not.toMatch(/first|second|third/);
    });

    it.each([
      ['notes', 'notes', 'NOTE'],
      ['nickname', 'nickname', 'NICKNAME'],
      ['title', 'title', 'TITLE'],
      ['organization', 'organization', 'ORG'],
    ])('a new value for %s replaces the first line, the others stay', async (key, label, name) => {
      const id = put([`${name}:first`, `${name}:second`]);
      const question = await asked('icloud_contact_update', { id, [key]: 'new' });
      expect(question).toContain(`\n  ${label}: "first" -> `);
      expect(question).not.toContain('second');
      expect(storedText(suite.dav, id)).not.toContain('first');
      expect(storedText(suite.dav, id)).toContain(`${name}:second`);
    });

    it('a birthday that is set or cleared names every old one, also an unreadable one', async () => {
      const lines = ['BDAY:1990-05-17', 'BDAY:1991-06-18', 'BDAY:in spring'];
      for (const [birthday, now] of [
        ['1992-07-19', '"1992-07-19"'],
        [null, '(removed)'],
      ]) {
        const id = put(lines);
        const question = await asked('icloud_contact_update', { id, birthday });
        expect(question).toContain(`\n  birthday: "1990-05-17" -> ${now}`);
        expect(question).toContain('\n  BDAY: "1991-06-18", "in spring" -> (removed)');
        expect(storedText(suite.dav, id)).not.toMatch(/199[01]|spring/);
      }
    });

    it('names a second line when the first is empty, and cuts a long one like any old value', async () => {
      const long = `start ${'x'.repeat(2000)} end`;
      const id = put(['NOTE:', `NOTE:${long}`]);
      const question = await asked('icloud_contact_update', { id, notes: null });
      expect(question).toMatch(
        /\n {2}NOTE: "start x+\.\.\.\[\d+ characters omitted\]\.\.\.x+ end" -> \(removed\)/,
      );
    });

    it('names parts of a name and of an address that a new value drops', async () => {
      const id = put(['ADR;TYPE=HOME;X-HINT=ring:;;Street 1;City;;1;DE;eighth']);
      const question = await asked('icloud_contact_update', { id, addresses: [] });
      expect(question).toMatch(
        /\n {2}ADR: ".*eighth" with parameters ".*X-HINT=ring" -> \(removed\)/,
      );
      const named = suite.dav.put(
        new URL('.', suite.s.anna).href,
        'six.vcf',
        vcard('six-uid', ['N:Six;Sam;;;;sixth', 'FN:Sam Six']),
      );
      const renamed = await asked('icloud_contact_update', { id: named, givenName: 'Sue' });
      expect(renamed).toContain('\n  N: "Six;Sam;;;;sixth" -> (removed)');
    });

    it('says nothing about lines that stay', async () => {
      const id = put([
        'NOTE:first',
        'NOTE:second',
        'ROLE:boss',
        'X-VENDOR:thing',
        'PRODID:-//x//EN',
      ]);
      const question = await asked('icloud_contact_update', { id, title: 'Chief' });
      expect(question).toMatch(
        /change contact "Tina Twice"\n {2}title: \(none\) -> "Chief"\. Run it\?$/,
      );
    });
  });
});
