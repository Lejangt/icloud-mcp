import { serialize } from 'node:v8';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { clearRegisteredSecrets } from '../src/icloud/errors.js';
import { IcalRunner } from '../src/icloud/ical-runner.js';
import { createTestPki, type TestPki } from './helpers/certs.js';
import {
  davSettings,
  ics,
  isEnveloped,
  open,
  parseResult,
  seed,
  textOf,
  type Seeded,
  type Session,
} from './helpers/dav-tools.js';
import { startMockDav, type MockDav } from './helpers/mock-dav.js';

/*
 * A series in a shared calendar with a long text: every occurrence used to
 * carry the whole text, in the worker, in the message to the main thread
 * and in the untrusted content checks, so 13 daily events with 0.9 MB each
 * over a year meant gigabytes of work in the main thread.
 */

const ms = (iso: string) => Date.parse(iso);
const LONG = 900_000;

/** Text that the injection heuristics and the normalization have to read in full. */
function longText(chars: number, seedWord: string): string {
  const words = ['meeting', 'agenda', seedWord, 'notes', 'project', 'call', 'link'];
  let out = '';
  for (let i = 0; out.length < chars; i++) out += `${words[(i * 5 + 3) % words.length]} `;
  return `${out.slice(0, chars - 1)}.`;
}

/** A daily series from 2026-01-01 with a long DESCRIPTION, lines folded as iCalendar wants. */
function dailySeries(uid: string, description: string, extra: string[] = []): string {
  const prop = `DESCRIPTION:${description}`;
  const folded: string[] = [];
  for (let i = 0; i < prop.length; i += 74)
    folded.push((i === 0 ? '' : ' ') + prop.slice(i, i + 74));
  return ics(uid, [
    'DTSTART:20260101T090000Z',
    'DTEND:20260101T093000Z',
    'RRULE:FREQ=DAILY',
    `SUMMARY:Daily ${uid}`,
    ...folded,
    ...extra,
  ]);
}

function calendarText(lines: string[]): string {
  return ics('series-1', lines);
}

describe('expanding a series in the worker', () => {
  let runner: IcalRunner | undefined;
  afterEach(() => {
    runner?.close();
    runner = undefined;
  });

  it('sends the texts once per component and only times per occurrence', async () => {
    runner = new IcalRunner({ taskTimeoutMs: 20_000 });
    const text = dailySeries('long-1', longText(LONG, 'alpha'));
    const r = await runner.run('expandEventText', text, ms('2026-01-01'), ms('2027-01-01'), {
      cap: 10_000,
    });
    expect(r.occurrences).toHaveLength(365);
    expect(r.bases).toHaveLength(1);
    expect(r.bases[0]!.data.description).toHaveLength(LONG);
    expect(r.occurrences.every((o) => o.base === 0)).toBe(true);
    expect(r.occurrences[364]!.start).toBe('2026-12-31T09:00:00Z');
    expect(r.truncated).toBe(false);
    // What crossed the thread boundary: one copy of the text, not 365.
    expect(serialize(r).length).toBeLessThan(2 * LONG);
  }, 30_000);

  it('keeps the fields of a changed occurrence as their own base', async () => {
    runner = new IcalRunner({ taskTimeoutMs: 5_000 });
    const text = calendarText([
      'DTSTART:20260101T090000Z',
      'DTEND:20260101T093000Z',
      'RRULE:FREQ=DAILY;COUNT=5',
      'SUMMARY:Standup',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:series-1',
      'DTSTAMP:20260101T000000Z',
      'RECURRENCE-ID:20260103T090000Z',
      'DTSTART:20260103T100000Z',
      'DTEND:20260103T103000Z',
      'SUMMARY:Standup moved',
      'LOCATION:Room 2',
    ]);
    const r = await runner.run('expandEventText', text, ms('2026-01-01'), ms('2026-02-01'), {
      cap: 50,
    });
    expect(r.occurrences).toHaveLength(5);
    expect(r.bases).toHaveLength(2);
    const third = r.occurrences[2]!;
    expect(third.start).toBe('2026-01-03T10:00:00Z');
    expect(third.recurrenceId).toBe('2026-01-03T09:00:00Z');
    expect(r.bases[third.base]!.data).toMatchObject({
      summary: 'Standup moved',
      location: 'Room 2',
    });
    expect(r.bases[r.occurrences[0]!.base]!.data.summary).toBe('Standup');
  }, 20_000);

  it('cuts long strings and stops at the character budget with a warning instead of an error', async () => {
    runner = new IcalRunner({ taskTimeoutMs: 20_000 });
    const text = dailySeries('long-2', longText(LONG, 'beta'));
    const r = await runner.run('expandEventText', text, ms('2026-01-01'), ms('2027-01-01'), {
      cap: 10_000,
      maxChars: 50_000,
      maxStringChars: 10_000,
    });
    expect(r.truncated).toBe(true);
    expect(r.occurrences.length).toBeGreaterThan(1);
    expect(r.occurrences.length).toBeLessThan(365);
    const description = r.bases[0]!.data.description!;
    expect(description.length).toBeLessThan(10_100);
    expect(description).toMatch(/\.\.\.\[\d+ characters cut\]$/);
    const warnings = r.warnings.join('\n');
    expect(warnings).toContain('were cut to 10000 characters');
    expect(warnings).toContain(`Only the first ${r.occurrences.length} occurrences`);
    expect(serialize(r).length).toBeLessThan(100_000);
  }, 30_000);
});

describe('icloud_event_list with long series in a shared calendar', () => {
  let pki: TestPki;
  let dav: MockDav;
  let s: Seeded;
  const sessions: Session[] = [];

  beforeAll(async () => {
    pki = createTestPki();
    dav = await startMockDav(pki.leaf);
  });
  afterAll(async () => {
    await dav.close();
    pki.cleanup();
  });
  beforeEach(() => {
    s = seed(dav);
  });
  afterEach(async () => {
    for (const x of sessions.splice(0)) {
      await x.h.close();
      await x.registry.close();
    }
    clearRegisteredSecrets();
  });

  async function session(): Promise<Session> {
    const x = await open(davSettings(dav, pki));
    sessions.push(x);
    return x;
  }

  it('lists 13 daily events with 0.9 MB descriptions over a year in bounded time and memory', async () => {
    for (let i = 0; i < 13; i++) {
      dav.put(s.shared, `long-${i}.ics`, dailySeries(`long-${i}`, longText(LONG, `w${i}`)));
    }
    const x = await session();
    const before = process.memoryUsage().heapUsed;
    let peak = before;
    const sampler = setInterval(() => {
      peak = Math.max(peak, process.memoryUsage().heapUsed);
    }, 5);
    const began = Date.now();
    let r: Record<string, unknown>;
    try {
      r = await x.call('icloud_event_list', {
        start: '2026-01-01',
        end: '2027-01-01',
        calendarIds: [s.shared],
      });
    } finally {
      clearInterval(sampler);
    }
    const took = Date.now() - began;
    peak = Math.max(peak, process.memoryUsage().heapUsed);
    // Before the fix: about 330 MB per event in the main thread and minutes of scanning.
    expect(took).toBeLessThan(20_000);
    expect(peak - before).toBeLessThan(250 * 1024 * 1024);

    const text = textOf(r);
    expect(r.isError).toBeFalsy();
    expect(isEnveloped(text)).toBe(true);
    const data = parseResult(text) as {
      events: Array<{ summary: string; description?: string }>;
      truncated?: boolean;
      unreadable?: number;
      _safety: { warnings: string[] };
    };
    expect(data.unreadable).toBeUndefined();
    expect(data.truncated).toBe(true);
    expect(data.events.length).toBeGreaterThan(0);
    expect(data._safety.warnings.join('\n')).toContain('do not fit into the result');
  }, 60_000);

  it('gives the text to the first occurrence of a series and a short form to the others', async () => {
    const description = longText(5_000, 'gamma');
    dav.put(
      s.shared,
      'zoom.ics',
      ics('zoom-1', [
        'DTSTART:20260301T090000Z',
        'DTEND:20260301T093000Z',
        'RRULE:FREQ=DAILY;COUNT=4',
        'SUMMARY:Zoom standup',
        `DESCRIPTION:${description}`,
      ]),
    );
    const x = await session();
    const data = parseResult(
      textOf(
        await x.call('icloud_event_list', {
          start: '2026-03-01',
          end: '2026-03-08',
          calendarIds: [s.shared],
        }),
      ),
    ) as { events: Array<{ summary: string; description?: string; recurrenceId?: string }> };
    const zoom = data.events.filter((e) => e.summary === 'Zoom standup');
    expect(zoom).toHaveLength(4);
    expect(zoom[0]!.description).toBe(description);
    for (const e of zoom.slice(1)) {
      expect(e.description!.length).toBeLessThan(500);
      expect(e.description).toContain(
        'the first occurrence of this event in the list has the text',
      );
    }
    expect(zoom.map((e) => e.recurrenceId)).toEqual([
      '2026-03-01T09:00:00Z',
      '2026-03-02T09:00:00Z',
      '2026-03-03T09:00:00Z',
      '2026-03-04T09:00:00Z',
    ]);
  }, 30_000);
});
