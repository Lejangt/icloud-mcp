import ICAL from 'ical.js';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  buildEvent,
  MAX_OBJECT_CHARS,
  MAX_TZIDS,
  normalizeRrule,
  parseObject,
  parseWhen,
  recurrenceProblem,
  ruleProblem,
  UnreadableObjectError,
} from '../src/icloud/ical.js';
import { IcalRunner, icalWorkerUsage } from '../src/icloud/ical-runner.js';
import { SLOW_RRULE_LINES, slowLimitMs } from './helpers/slow-object.js';
import { underLimitAsync } from './helpers/timing.js';

/*
 * Calendar objects written by other people must not stop the process:
 * rules ical.js cannot finish, hostile VTIMEZONEs, time zone and size
 * bombs. The cases from the review run through the worker, so a
 * regression ends as a failed assertion (timeout instead of the expected
 * result) instead of a test process that hangs.
 */

const ME = { addresses: ['lab@icloud.com'] };
const NOW = new Date('2026-03-01T00:00:00Z');
const ms = (iso: string) => Date.parse(iso);

// The time limit for the slow object, a quarter of what a worker needs for it on this host.
let limit = 0;
beforeAll(async () => {
  limit = await slowLimitMs();
}, 120_000);

function calendar(lines: string[], extra: string[] = []): string {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//other//EN',
    ...extra,
    'BEGIN:VEVENT',
    'UID:hostile-1',
    'DTSTAMP:20260101T000000Z',
    'SUMMARY:Hostile',
    ...lines,
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n');
}

/** A VTIMEZONE whose observance repeats every second: ical.js expands it whenever a time in the zone is read. */
function secondlyZone(tzid: string): string[] {
  return [
    'BEGIN:VTIMEZONE',
    `TZID:${tzid}`,
    'BEGIN:STANDARD',
    'DTSTART:19000101T000000',
    'RRULE:FREQ=SECONDLY',
    'TZOFFSETFROM:+0100',
    'TZOFFSETTO:+0100',
    'END:STANDARD',
    'END:VTIMEZONE',
  ];
}

const rule = (text: string) => ICAL.Recur.fromString(text);

describe('rules ical.js is not asked to expand', () => {
  it('flags rules more often than daily, BY parts RFC 5545 forbids and combinations no date meets', () => {
    for (const r of [
      'FREQ=SECONDLY',
      'FREQ=MINUTELY',
      'FREQ=HOURLY;COUNT=5',
      'FREQ=DAILY;BYHOUR=1,2',
      'FREQ=DAILY;BYMONTH=2;BYMONTHDAY=31',
      'FREQ=DAILY;BYMONTH=4,6;BYMONTHDAY=31,-31',
      'FREQ=MONTHLY;BYMONTH=2;BYMONTHDAY=30',
      'FREQ=YEARLY;BYMONTH=1;BYYEARDAY=100',
      'FREQ=WEEKLY;BYMONTHDAY=5',
      'FREQ=DAILY;BYWEEKNO=5',
      'FREQ=MONTHLY;BYYEARDAY=5',
      'FREQ=DAILY;BYDAY=1MO',
    ]) {
      expect(ruleProblem(rule(r)), r).toBeDefined();
    }
    for (const r of [
      'FREQ=DAILY',
      'FREQ=WEEKLY;BYDAY=MO,WE',
      'FREQ=MONTHLY;BYMONTHDAY=31',
      'FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29',
      'FREQ=MONTHLY;BYMONTHDAY=-31;BYMONTH=1',
      'FREQ=YEARLY;BYYEARDAY=366',
      'FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU',
      'FREQ=MONTHLY;BYDAY=5FR',
      'FREQ=YEARLY;BYDAY=20MO',
    ]) {
      expect(ruleProblem(rule(r)), r).toBeUndefined();
    }
  });

  it('refuses such rules when the agent creates an event', () => {
    const start = parseWhen('2026-03-01T10:00:00', 'Europe/Berlin');
    for (const r of ['FREQ=SECONDLY', 'FREQ=MINUTELY', 'FREQ=HOURLY']) {
      expect(() => normalizeRrule(r, start), r).toThrow(/FREQ=DAILY, WEEKLY, MONTHLY or YEARLY/);
    }
    expect(() => normalizeRrule('FREQ=DAILY;BYMONTH=2;BYMONTHDAY=31', start)).toThrow(
      /not supported: no date matches BYMONTH and BYMONTHDAY/,
    );
    expect(() =>
      buildEvent(
        {
          summary: 'x',
          start: '2026-03-01T10:00:00',
          timeZone: 'Europe/Berlin',
          recurrence: 'FREQ=YEARLY;BYMONTH=4;BYMONTHDAY=31',
        },
        ME,
        NOW,
      ),
    ).toThrow(/no date matches/);
  });
});

describe('calendar objects from iCloud in the worker', () => {
  let runner: IcalRunner | undefined;
  afterEach(() => {
    runner?.close();
    runner = undefined;
  });

  it('returns a series with FREQ=DAILY;BYMONTH=2;BYMONTHDAY=31 once with its rule and a warning', async () => {
    runner = new IcalRunner({ taskTimeoutMs: 5_000 });
    const text = calendar([
      'DTSTART:20260101T100000Z',
      'DTEND:20260101T110000Z',
      'RRULE:FREQ=DAILY;BYMONTH=2;BYMONTHDAY=31',
    ]);
    const r = await runner.run('expandEventText', text, ms('2026-01-01'), ms('2026-12-31'), {
      cap: 50,
    });
    expect(r.notExpanded).toBe(true);
    expect(r.occurrences).toHaveLength(1);
    expect(r.bases[r.occurrences[0]!.base]!.data.recurrence).toContain('BYMONTHDAY=31');
    expect(r.warnings.join('\n')).toContain(
      'not expanded (no date matches BYMONTH and BYMONTHDAY)',
    );
    // Changing a single occurrence needs the expansion, it is refused.
    await expect(
      runner.run(
        'planEventUpdate',
        text,
        { summary: 'x' },
        { organizer: ME, nowMs: NOW.getTime(), occurrence: '2026-02-01T10:00:00Z' },
      ),
    ).rejects.toThrow(/not expanded/);
  }, 20_000);

  it('does not expand FREQ=SECONDLY that starts in 1900', async () => {
    runner = new IcalRunner({ taskTimeoutMs: 5_000 });
    const text = calendar([
      'DTSTART:19000101T000000Z',
      'DTEND:19000101T000001Z',
      'RRULE:FREQ=SECONDLY',
    ]);
    const r = await runner.run('expandEventText', text, ms('2026-01-01'), ms('2026-01-02'), {
      cap: 50,
    });
    expect(r.notExpanded).toBe(true);
    expect(r.warnings.join('\n')).toContain('more often than daily');
  }, 20_000);

  it('replaces a foreign VTIMEZONE with FREQ=SECONDLY by a generated one', async () => {
    runner = new IcalRunner({ taskTimeoutMs: 5_000 });
    const text = calendar(
      ['DTSTART;TZID=Europe/Berlin:20260701T100000', 'DTEND;TZID=Europe/Berlin:20260701T110000'],
      secondlyZone('Europe/Berlin'),
    );
    const view = await runner.run('viewEvent', text);
    expect(view.data.start).toBe('2026-07-01T10:00:00+02:00');
    expect(view.warnings).toEqual([]);
    const listed = await runner.run('expandEventText', text, ms('2026-07-01'), ms('2026-07-02'), {
      cap: 10,
    });
    expect(listed.occurrences.map((o) => o.start)).toEqual(['2026-07-01T10:00:00+02:00']);
  }, 20_000);

  it('reads an unknown TZID as UTC with a warning and writes its own VTIMEZONE back', async () => {
    runner = new IcalRunner({ taskTimeoutMs: 5_000 });
    const tzid = 'W. Europe Standard Time';
    const text = calendar(
      [`DTSTART;TZID=${tzid}:20260701T100000`, `DTEND;TZID=${tzid}:20260701T110000`],
      secondlyZone(tzid),
    );
    const view = await runner.run('viewEvent', text);
    expect(view.data.start).toBe('2026-07-01T10:00:00+00:00');
    expect(view.warnings.join('\n')).toContain(
      'is not an IANA zone name, its times are read as UTC',
    );
    const change = await runner.run(
      'planEventUpdate',
      text,
      { summary: 'Renamed' },
      { organizer: ME, nowMs: NOW.getTime() },
    );
    const unfolded = change.text.replace(/\r\n /g, '');
    expect(unfolded).toContain(`DTSTART;TZID=${tzid}:20260701T100000`);
    // Kept as the other client wrote it, so its local time does not move for that client.
    expect(unfolded).toContain('TZOFFSETTO:+0100');
    expect(unfolded).toContain('SUMMARY:Renamed');
  }, 20_000);

  it('refuses an object with every IANA zone as TZID quickly', async () => {
    runner = new IcalRunner({ taskTimeoutMs: 5_000 });
    const zones = Intl.supportedValuesOf('timeZone');
    expect(zones.length).toBeGreaterThan(MAX_TZIDS);
    const text = calendar([
      'DTSTART:20260101T100000Z',
      'DTEND:20260101T110000Z',
      ...zones.map((z) => `RDATE;TZID=${z}:20260102T100000`),
    ]);
    const read = runner;
    const { value: err, ms: took } = await underLimitAsync(
      () => read.run('viewEvent', text).catch((e: unknown) => e),
      4_000,
    );
    expect(err).toBeInstanceOf(UnreadableObjectError);
    expect((err as UnreadableObjectError).reason).toBe('time-zones');
    expect(took).toBeLessThan(4_000);
  }, 20_000);

  it('refuses an object above the size limit', async () => {
    runner = new IcalRunner({ taskTimeoutMs: 5_000 });
    const text = calendar([
      'DTSTART:20260101T100000Z',
      `DESCRIPTION:${'x'.repeat(MAX_OBJECT_CHARS)}`,
    ]);
    const err = await runner.run('viewEvent', text).catch((e: unknown) => e);
    expect((err as UnreadableObjectError).reason).toBe('size');
  }, 20_000);

  it('ends a task over the time limit without blocking the event loop and goes on with a new worker', async () => {
    runner = new IcalRunner({ taskTimeoutMs: limit });
    const slow = calendar(SLOW_RRULE_LINES);
    const busy = runner;
    const { value, ms: took } = await underLimitAsync(async () => {
      let ticks = 0;
      // About 15 ticks fit into the time limit if the loop stays free.
      const timer = setInterval(() => ticks++, Math.max(1, Math.floor(limit / 15)));
      const err = await busy
        .run('expandEventText', slow, ms('2026-03-01'), ms('2026-04-01'), { cap: 10_000 })
        .catch((e: unknown) => e);
      clearInterval(timer);
      return { err, ticks };
    }, 5_000);
    expect(value.err).toBeInstanceOf(UnreadableObjectError);
    expect((value.err as UnreadableObjectError).reason).toBe('timeout');
    expect(took).toBeLessThan(5_000);
    expect(value.ticks).toBeGreaterThan(3);
    const ok = await runner.run(
      'viewEvent',
      calendar(['DTSTART:20260101T100000Z', 'DTEND:20260101T110000Z']),
    );
    expect(ok.data.summary).toBe('Hostile');
  }, 30_000);

  it('refuses further objects once the time budget of the call is used', async () => {
    runner = new IcalRunner({ budgetMs: 1, taskTimeoutMs: 5_000 });
    const text = calendar(['DTSTART:20260101T100000Z', 'DTEND:20260101T110000Z']);
    await runner.run('viewEvent', text);
    const err = await runner.run('viewEvent', text).catch((e: unknown) => e);
    expect((err as UnreadableObjectError).reason).toBe('budget');
  }, 20_000);

  it('gives the worker slot back after a refusal for the budget', async () => {
    runner = new IcalRunner({ budgetMs: 1, taskTimeoutMs: 5_000, idleMs: 50 });
    const text = calendar(['DTSTART:20260101T100000Z', 'DTEND:20260101T110000Z']);
    await runner.run('viewEvent', text);
    await runner.run('viewEvent', text).catch(() => undefined);
    // Without a further task the idle worker ends and frees its slot.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(icalWorkerUsage().active).toBe(0);
  }, 20_000);

  it('passes errors about the input on and hides library messages', async () => {
    runner = new IcalRunner({ taskTimeoutMs: 5_000 });
    await expect(runner.run('viewEvent', 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n')).rejects.toThrow(
      'The calendar object holds no VEVENT.',
    );
    // ical.js quotes the value in its message, which comes from the object.
    const broken = calendar(['DTSTART:20260101T100000Z', 'DURATION:secret-text']);
    const err = await runner
      .run('expandEventText', broken, ms('2026-01-01'), ms('2026-02-01'), { cap: 5 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain('not valid iCalendar data or uses a feature');
    expect((err as Error).message).not.toContain('secret-text');
  }, 20_000);
});

describe('the cost of a series before ical.js walks it', () => {
  const END = ms('2026-12-01T00:00:00Z');
  const problem = (lines: string[]) =>
    recurrenceProblem(parseObject(calendar(lines), 'VEVENT').master, END);

  it('refuses intervals that never reach a date the rule allows', () => {
    // 2000-01-05 is a Wednesday, every seventh day from it is a Wednesday too.
    for (const lines of [
      ['DTSTART:20000105T090000Z', 'RRULE:FREQ=DAILY;INTERVAL=7;BYDAY=MO'],
      ['DTSTART:20200101T090000Z', 'RRULE:FREQ=MONTHLY;INTERVAL=2;BYMONTH=2'],
      ['DTSTART:20200201T090000Z', 'RRULE:FREQ=MONTHLY;INTERVAL=12;BYMONTHDAY=31'],
      ['DTSTART:20210101T090000Z', 'RRULE:FREQ=YEARLY;INTERVAL=4;BYMONTH=2;BYMONTHDAY=29'],
      ['DTSTART:20200101T090000Z', 'RRULE:FREQ=WEEKLY;INTERVAL=10;BYMONTH=6'],
    ]) {
      expect(problem(lines), lines[1]).toBeDefined();
    }
    // The same rules with a start they reach.
    expect(problem(['DTSTART:20000105T090000Z', 'RRULE:FREQ=DAILY;INTERVAL=7;BYDAY=WE'])).toBe(
      undefined,
    );
    expect(
      problem(['DTSTART:20200101T090000Z', 'RRULE:FREQ=YEARLY;INTERVAL=4;BYMONTH=2;BYMONTHDAY=29']),
    ).toBe(undefined);
  });

  it('counts a numbered weekday of a monthly rule at its measured cost', () => {
    expect(problem(['DTSTART:19000101T090000Z', 'RRULE:FREQ=MONTHLY;BYDAY=1MO'])).toBeDefined();
    expect(problem(['DTSTART:20000101T090000Z', 'RRULE:FREQ=MONTHLY;BYDAY=1MO'])).toBe(undefined);
  });

  it('refuses more than 3 RRULEs and counts each rule times the number of rules', () => {
    const yearly = Array.from({ length: 4 }, (_, i) => `RRULE:FREQ=YEARLY;INTERVAL=${i + 1}`);
    expect(problem(['DTSTART:20200101T090000Z', ...yearly])).toContain('more than 3');
    expect(problem(['DTSTART:20200101T090000Z', ...yearly.slice(0, 3)])).toBe(undefined);
    // Three daily rules of about 4300 steps each: ical.js walks all three at every step.
    const daily = [
      'RRULE:FREQ=DAILY',
      'RRULE:FREQ=DAILY;INTERVAL=2',
      'RRULE:FREQ=DAILY;INTERVAL=3',
    ];
    expect(problem(['DTSTART:20150101T090000Z', ...daily])).toBeDefined();
  });

  it('does not underestimate a daily rule with BY parts in a time zone', () => {
    // Every day matches, and every step converts the local time: about 22800 steps from 1990.
    expect(
      problem([
        'DTSTART;TZID=Europe/Berlin:19900101T100000',
        'RRULE:FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR,SA,SU',
      ]),
    ).toBeDefined();
  });

  it('expands the last workday of the month from 2000 (BYSETPOS at its measured cost)', () => {
    expect(
      problem(['DTSTART:20000131T090000Z', 'RRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1']),
    ).toBe(undefined);
  });

  it('adds up every RRULE, RDATE and EXDATE', () => {
    // Each rule alone stays below the limit, both together do not.
    const daily = ['DTSTART:19900101T090000Z', 'RRULE:FREQ=DAILY', 'RRULE:FREQ=DAILY;INTERVAL=2'];
    expect(problem(daily.slice(0, 2))).toBe(undefined);
    expect(problem(daily)).toBeDefined();
    const dates = Array.from({ length: 16_000 }, (_, i) =>
      new Date(ms('1950-01-01T09:00:00Z') + i * 86_400_000)
        .toISOString()
        .replace(/[-:]/g, '')
        .replace(/\.\d{3}/, ''),
    );
    const rdates: string[] = [];
    for (let i = 0; i < dates.length; i += 50)
      rdates.push(`RDATE:${dates.slice(i, i + 50).join(',')}`);
    expect(problem(['DTSTART:19500101T090000Z', ...rdates])).toBeDefined();
  });
});

describe('an object that ran over the time limit', () => {
  it('is not read again by a later call until it changes', async () => {
    const slow = calendar([...SLOW_RRULE_LINES, 'DESCRIPTION:remembered']);
    const first = new IcalRunner({ taskTimeoutMs: limit });
    const err = await first
      .run('expandEventText', slow, ms('2026-03-01'), ms('2026-04-01'), { cap: 10_000 })
      .catch((e: unknown) => e);
    first.close();
    expect((err as UnreadableObjectError).reason).toBe('timeout');
    const later = new IcalRunner({ taskTimeoutMs: limit });
    // Refused before a worker runs it: well under the time limit.
    const { value: again, ms: took } = await underLimitAsync(
      () =>
        later
          .run('expandEventText', slow, ms('2026-03-01'), ms('2026-04-01'), { cap: 10_000 })
          .catch((e: unknown) => e),
      limit * 0.75,
    );
    expect(took).toBeLessThan(limit * 0.75);
    expect((again as UnreadableObjectError).message).toContain('not read again until it changes');
    // A changed object is read again.
    const changed = slow.replace('DESCRIPTION:remembered', 'DESCRIPTION:changed');
    const third = await later
      .run('expandEventText', changed, ms('2026-03-01'), ms('2026-04-01'), { cap: 10_000 })
      .catch((e: unknown) => e);
    later.close();
    expect((third as UnreadableObjectError).message).toContain(`took longer than ${limit} ms`);
  }, 30_000);

  it('is read again for another range', async () => {
    const slow = calendar([...SLOW_RRULE_LINES, 'DESCRIPTION:range']);
    const runner = new IcalRunner({ taskTimeoutMs: limit });
    const read = (from: string, to: string) =>
      runner.run('expandEventText', slow, ms(from), ms(to), { cap: 10_000 }).then(
        () => {
          throw new Error('read without running over the time limit');
        },
        (e: unknown) => e as UnreadableObjectError,
      );
    expect((await read('2026-03-01', '2026-04-01')).reason).toBe('timeout');
    expect((await read('2026-03-01', '2026-04-01')).message).toContain('not read again');
    // A slow list of March does not block reading May.
    const may = await read('2026-05-01', '2026-06-01');
    expect(may.reason).toBe('timeout');
    expect(may.message).not.toContain('not read again');
    runner.close();
  }, 30_000);
});
