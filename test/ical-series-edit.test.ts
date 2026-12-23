import ICAL from 'ical.js';
import { describe, expect, it } from 'vitest';
import {
  describeTodo,
  expandEvent,
  parseObject,
  updateEvent,
  updateTodo,
  type UnreadableObjectError,
} from '../src/icloud/ical.js';
import { IcalRunner } from '../src/icloud/ical-runner.js';

/*
 * Changes of a series and of tasks that have to keep what other clients
 * read: moved starts with their exceptions, new single occurrences over a
 * change of daylight saving time, and tasks with DURATION instead of DUE.
 */

const OWN = { organizer: { addresses: ['me@icloud.com'] }, now: new Date('2026-03-01T00:00:00Z') };

function calendar(...components: string[][]): string {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//test//EN',
    ...components.flatMap((lines) => [
      'BEGIN:VEVENT',
      'UID:u1',
      'DTSTAMP:20200101T000000Z',
      ...lines,
      'END:VEVENT',
    ]),
    'END:VCALENDAR',
    '',
  ].join('\r\n');
}

/** Occurrences as this server lists them: summary and start instant. */
function listed(text: string, from: string, to: string): string[] {
  const fromMs = Date.parse(from);
  const toMs = Date.parse(to);
  return expandEvent(parseObject(text, 'VEVENT', { fromMs, toMs }), fromMs, toMs, 100).map(
    (o) => `${o.data.summary} ${new Date(o.startMs).toISOString()}`,
  );
}

/** The same read by ical.js alone with the VTIMEZONEs as written, as another client does. */
function otherClient(text: string, from: string, to: string): string[] {
  const comps = ICAL.Component.fromString(text).getAllSubcomponents('vevent');
  const master = comps.find((c) => !c.hasProperty('recurrence-id'))!;
  const event = new ICAL.Event(master);
  for (const c of comps) if (c !== master) event.relateException(c);
  const out: string[] = [];
  const it = event.iterator();
  for (let i = 0; i < 5000; i++) {
    const next = it.next();
    if (!next) break;
    const d = event.getOccurrenceDetails(next);
    const ms = d.startDate.toUnixTime() * 1000;
    if (next.toUnixTime() * 1000 >= Date.parse(to) + 86_400_000) break;
    if (ms >= Date.parse(from) && ms < Date.parse(to)) {
      out.push(
        `${String(d.item.component.getFirstPropertyValue('summary'))} ${new Date(ms).toISOString()}`,
      );
    }
  }
  return out.sort();
}

describe('moving the start of a series', () => {
  const series = calendar(
    [
      'SUMMARY:Series',
      'DTSTART;TZID=Europe/Berlin:20260302T090000',
      'DTEND;TZID=Europe/Berlin:20260302T100000',
      'RRULE:FREQ=DAILY',
      'EXDATE;TZID=Europe/Berlin:20260304T090000',
      'RDATE;TZID=Europe/Berlin:20260320T090000',
    ],
    [
      'SUMMARY:Moved',
      'RECURRENCE-ID;TZID=Europe/Berlin:20260305T090000',
      'DTSTART;TZID=Europe/Berlin:20260305T140000',
      'DTEND;TZID=Europe/Berlin:20260305T150000',
    ],
  );
  const from = '2026-03-03T00:00:00Z';
  const to = '2026-03-07T00:00:00Z';

  it('moves EXDATE and the RECURRENCE-ID of a changed occurrence along', () => {
    const moved = updateEvent(
      series,
      { start: '2026-03-02T10:00:00', timeZone: 'Europe/Berlin' },
      OWN,
    );
    const want = [
      'Series 2026-03-03T09:00:00.000Z',
      'Moved 2026-03-05T13:00:00.000Z',
      'Series 2026-03-06T09:00:00.000Z',
    ];
    expect(listed(moved, from, to)).toEqual(want);
    expect(otherClient(moved, from, to)).toEqual([...want].sort());
    expect(moved).toContain('EXDATE;TZID=Europe/Berlin:20260304T100000');
    expect(moved).toContain('RECURRENCE-ID;TZID=Europe/Berlin:20260305T100000');
    expect(moved).toContain('RDATE;TZID=Europe/Berlin:20260320T100000');
  });

  it('follows a start that moves into another zone', () => {
    const moved = updateEvent(
      series,
      { start: '2026-03-02T09:00:00', timeZone: 'America/New_York' },
      OWN,
    );
    const want = [
      'Series 2026-03-03T14:00:00.000Z',
      'Moved 2026-03-05T13:00:00.000Z',
      'Series 2026-03-06T14:00:00.000Z',
    ];
    expect(listed(moved, from, to)).toEqual(want);
    expect(otherClient(moved, from, to)).toEqual([...want].sort());
  });
});

describe('moving the start of a series over a change of daylight saving time', () => {
  it('moves values in UTC and in another zone by the wall clock of the start, into summer time', () => {
    const series = calendar(
      [
        'SUMMARY:S',
        'DTSTART;TZID=Europe/Berlin:20260302T100000',
        'DTEND;TZID=Europe/Berlin:20260302T110000',
        'RRULE:FREQ=WEEKLY',
        'EXDATE:20260316T090000Z',
      ],
      [
        'SUMMARY:X',
        'RECURRENCE-ID:20260309T090000Z',
        'DTSTART;TZID=Europe/Berlin:20260309T150000',
        'DTEND;TZID=Europe/Berlin:20260309T160000',
      ],
    );
    const moved = updateEvent(
      series,
      { start: '2026-03-30T10:00:00', timeZone: 'Europe/Berlin' },
      OWN,
    );
    // 10:00 in summer time is 08:00 UTC, the values keep their UTC form.
    expect(moved).toContain('EXDATE:20260413T080000Z');
    expect(moved).toContain('RECURRENCE-ID:20260406T080000Z');
    const from = '2026-03-25T00:00:00Z';
    const to = '2026-05-01T00:00:00Z';
    const want = [
      'S 2026-03-30T08:00:00.000Z',
      'S 2026-04-20T08:00:00.000Z',
      'S 2026-04-27T08:00:00.000Z',
    ];
    expect(listed(moved, from, to)).toEqual(want);
    expect(otherClient(moved, from, to)).toEqual(want);
  });

  it('does the same into winter time', () => {
    const series = calendar(
      [
        'SUMMARY:S',
        'DTSTART;TZID=Europe/Berlin:20261012T100000',
        'DTEND;TZID=Europe/Berlin:20261012T110000',
        'RRULE:FREQ=WEEKLY',
        'EXDATE;TZID=Europe/London:20261019T090000',
      ],
      [
        'SUMMARY:X',
        'RECURRENCE-ID:20261026T090000Z',
        'DTSTART;TZID=Europe/Berlin:20261026T150000',
        'DTEND;TZID=Europe/Berlin:20261026T160000',
      ],
    );
    const moved = updateEvent(
      series,
      { start: '2026-10-26T10:00:00', timeZone: 'Europe/Berlin' },
      OWN,
    );
    // 10:00 in winter time is 09:00 UTC and 09:00 in London.
    expect(moved).toContain('EXDATE;TZID=Europe/London:20261102T090000');
    expect(moved).toContain('RECURRENCE-ID:20261109T090000Z');
    const from = '2026-10-25T00:00:00Z';
    const to = '2026-11-20T00:00:00Z';
    const want = [
      'S 2026-10-26T09:00:00.000Z',
      'X 2026-10-26T14:00:00.000Z',
      'S 2026-11-16T09:00:00.000Z',
    ];
    expect(listed(moved, from, to).sort()).toEqual([...want].sort());
    expect(otherClient(moved, from, to)).toEqual([...want].sort());
  });
});

describe('a changed occurrence with a RECURRENCE-ID in UTC', () => {
  it('is listed once in a series with a zone', () => {
    const text = calendar(
      [
        'SUMMARY:S',
        'DTSTART;TZID=Europe/Berlin:20260302T100000',
        'DTEND;TZID=Europe/Berlin:20260302T110000',
        'RRULE:FREQ=WEEKLY;COUNT=3',
      ],
      [
        'SUMMARY:X',
        'RECURRENCE-ID:20260309T090000Z',
        'DTSTART;TZID=Europe/Berlin:20260309T150000',
        'DTEND;TZID=Europe/Berlin:20260309T160000',
      ],
    );
    expect(listed(text, '2026-03-01T00:00:00Z', '2026-04-01T00:00:00Z')).toEqual([
      'S 2026-03-02T09:00:00.000Z',
      'X 2026-03-09T14:00:00.000Z',
      'S 2026-03-16T09:00:00.000Z',
    ]);
  });
});

describe('moving the start of a series with an EXDATE that is a date', () => {
  const series = calendar([
    'SUMMARY:S',
    'DTSTART;TZID=Europe/Berlin:20260302T090000',
    'DTEND;TZID=Europe/Berlin:20260302T100000',
    'RRULE:FREQ=DAILY',
    'EXDATE;VALUE=DATE:20260304',
  ]);
  const from = '2026-03-03T00:00:00Z';
  const to = '2026-03-07T00:00:00Z';
  const cases: Array<[string, string, string, string[]]> = [
    // The date becomes a date time in the form of DTSTART.
    // An hour earlier the third occurrence is still on 4 March.
    [
      '2026-03-02T08:00:00',
      'Europe/Berlin',
      'EXDATE;TZID=Europe/Berlin:20260304T080000',
      ['S 2026-03-03T07:00:00.000Z', 'S 2026-03-05T07:00:00.000Z', 'S 2026-03-06T07:00:00.000Z'],
    ],
    // A day and an hour later it is on 5 March.
    [
      '2026-03-03T08:00:00',
      'Europe/Berlin',
      'EXDATE;TZID=Europe/Berlin:20260305T080000',
      ['S 2026-03-03T07:00:00.000Z', 'S 2026-03-04T07:00:00.000Z', 'S 2026-03-06T07:00:00.000Z'],
    ],
    // In another zone it is written in that zone.
    [
      '2026-03-02T09:00:00',
      'Europe/London',
      'EXDATE;TZID=Europe/London:20260304T090000',
      ['S 2026-03-03T09:00:00.000Z', 'S 2026-03-05T09:00:00.000Z', 'S 2026-03-06T09:00:00.000Z'],
    ],
  ];
  it.each(cases)('to %s in %s', (start, timeZone, exdate, want) => {
    const moved = updateEvent(series, { start, timeZone }, OWN);
    expect(moved.split('\r\n')).toContain(exdate);
    expect(listed(moved, from, to)).toEqual(want);
    expect(otherClient(moved, from, to)).toEqual(want);
  });
});

describe('a changed occurrence with a floating RECURRENCE-ID', () => {
  it('is listed once in a series with a zone, ical.js relates it by its text', () => {
    const text = calendar(
      [
        'SUMMARY:S',
        'DTSTART;TZID=Europe/Berlin:20260302T090000',
        'DTEND;TZID=Europe/Berlin:20260302T100000',
        'RRULE:FREQ=DAILY',
      ],
      [
        'SUMMARY:X',
        'RECURRENCE-ID:20260304T090000',
        'DTSTART;TZID=Europe/Berlin:20260304T150000',
        'DTEND;TZID=Europe/Berlin:20260304T160000',
      ],
    );
    expect(listed(text, '2026-03-03T00:00:00Z', '2026-03-07T00:00:00Z')).toEqual([
      'S 2026-03-03T08:00:00.000Z',
      'X 2026-03-04T14:00:00.000Z',
      'S 2026-03-05T08:00:00.000Z',
      'S 2026-03-06T08:00:00.000Z',
    ]);
  });
});

describe('a new changed occurrence', () => {
  it('ends as the occurrence did, also over a change of daylight saving time', () => {
    const weekend = calendar([
      'SUMMARY:Weekend',
      'DTSTART;TZID=Europe/Berlin:20260307T120000',
      'DTEND;TZID=Europe/Berlin:20260308T120000',
      'RRULE:FREQ=WEEKLY',
    ]);
    const from = '2026-03-27T00:00:00Z';
    const to = '2026-03-31T00:00:00Z';
    const ends = (text: string) =>
      expandEvent(parseObject(text, 'VEVENT'), Date.parse(from), Date.parse(to), 10).map(
        (o) => o.data.end,
      );
    expect(ends(weekend)).toEqual(['2026-03-29T12:00:00+02:00']);
    const renamed = updateEvent(
      weekend,
      { summary: 'Renamed' },
      {
        ...OWN,
        occurrence: '2026-03-28T12:00:00',
      },
    );
    expect(ends(renamed)).toEqual(['2026-03-29T12:00:00+02:00']);
  });
});

describe('a task with DTSTART and DURATION', () => {
  const task = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//test//EN',
    'BEGIN:VTODO',
    'UID:t1',
    'DTSTAMP:20200101T000000Z',
    'SUMMARY:Task',
    'DTSTART;TZID=Europe/Berlin:20260302T090000',
    'DURATION:PT2H',
    'END:VTODO',
    'END:VCALENDAR',
    '',
  ].join('\r\n');
  const lines = (text: string) =>
    text
      .split('\r\n')
      .filter((l) => /^(DUE|DURATION|DTSTART;TZID=Europe)/.test(l))
      .sort();

  it('is due at its start plus the duration', () => {
    expect(describeTodo(parseObject(task, 'VTODO')).due).toBe('2026-03-02T11:00:00+01:00');
  });

  it('replaces DURATION by DUE when due is set or the start is removed', () => {
    expect(lines(updateTodo(task, { due: '2026-03-05T10:00:00' }, OWN.now))).toEqual([
      'DTSTART;TZID=Europe/Berlin:20260302T090000',
      'DUE;TZID=Europe/Berlin:20260305T100000',
    ]);
    expect(lines(updateTodo(task, { start: null }, OWN.now))).toEqual([
      'DUE;TZID=Europe/Berlin:20260302T110000',
    ]);
    // Moving the start keeps the duration, the task stays two hours long.
    expect(lines(updateTodo(task, { start: '2026-03-04T10:00:00' }, OWN.now))).toEqual([
      'DTSTART;TZID=Europe/Berlin:20260304T100000',
      'DURATION:PT2H',
    ]);
  });
});

describe('a task over the time limit', () => {
  it('is not planned again with another time of the plan', async () => {
    const text = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//test//EN',
      'BEGIN:VTODO',
      'UID:t2',
      'DTSTAMP:20200101T000000Z',
      'SUMMARY:Slow',
      `DESCRIPTION:${'x'.repeat(200_000)}`,
      'END:VTODO',
      'END:VCALENDAR',
      '',
    ].join('\r\n');
    const runner = new IcalRunner({ taskTimeoutMs: 1 });
    const plan = (now: number) =>
      runner.run('planTodoUpdate', text, { summary: 'y' }, now).then(
        () => undefined,
        (e: unknown) => e as UnreadableObjectError,
      );
    try {
      const first = await plan(Date.now());
      expect(first?.reason).toBe('timeout');
      const second = await plan(Date.now() + 1000);
      expect(second?.message).toContain('not read again until it changes');
    } finally {
      runner.close();
    }
  });
});
