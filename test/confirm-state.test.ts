import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineTool } from '../src/server/registry.js';
import { mailTools } from '../src/tools/mail.js';
import { davSuite, PNG, questions } from './helpers/dav-suite.js';
import { ics, textOf } from './helpers/dav-tools.js';
import { fakeAccountClients, fakeAccounts, fakeSettings } from './helpers/fixtures.js';
import { accept, buildServer, elicitation } from './helpers/framework.js';
import { FakeMailStore } from './helpers/mail.js';
import { connect } from './helpers/mcp-harness.js';

/*
 * A confirmation counts for what the user saw. Each test changes what the
 * call acts on between the question and the answer, the way an agent that
 * follows injected instructions could with calls that need no question.
 */

const message = (subject: string) =>
  Buffer.from(`From: a@example.com\r\nSubject: ${subject}\r\n\r\nx`);

/**
 * The mail tools against a fake store, `onAsk` runs while the question is open. The fake store
 * changes its mailboxes before its methods return, so nothing has to be awaited there.
 */
async function mail(onAsk: (store: FakeMailStore) => void, ask = true) {
  const settings = fakeSettings(['lab'], {
    categories: {
      mail: {
        tools: {
          icloud_message_delete: true,
          ...(ask ? {} : { icloud_mailbox_delete: 'allow' }),
        },
      },
    },
  } as never);
  const store = new FakeMailStore();
  const accounts = fakeAccounts(settings, {
    lab: fakeAccountClients('lab', { imap: async () => store }),
  });
  const { server } = buildServer(mailTools, settings, { accounts });
  const h = ask
    ? await connect(server, {
        capabilities: elicitation,
        onRequest: () => {
          onAsk(store);
          return accept();
        },
      })
    : await connect(server);
  return { h, store };
}

describe('deleting a mailbox', () => {
  const remove = 'icloud_mailbox_delete';

  it('refuses when another mailbox got the name since the question', async () => {
    const { h, store } = await mail((st) => {
      void st.renameMailbox('Temp', 'Temp2');
      void st.renameMailbox('Private', 'Temp');
    });
    await store.createMailbox('Temp');
    store.add('Private', message('important'));
    const r = await h.callTool(remove, { path: 'Temp' });
    expect(textOf(r)).toContain('changed since the question');
    expect(store.box('Temp').messages).toHaveLength(1);
    expect(store.calls.some((c) => c.startsWith('deleteMailbox'))).toBe(false);
  });

  it('refuses when messages were moved in or a mailbox below changed', async () => {
    for (const change of [
      (st: FakeMailStore) => void st.add('Temp', message('moved')),
      (st: FakeMailStore) => void st.add('Temp/Sub', message('moved')),
      (st: FakeMailStore) => void st.createMailbox('Temp/New'),
      // As many messages as before, one was exchanged.
      (st: FakeMailStore) => {
        st.box('Temp').messages.pop();
        st.add('Temp', message('other'));
      },
    ]) {
      const { h, store } = await mail(change);
      await store.createMailbox('Temp');
      await store.createMailbox('Temp/Sub');
      store.add('Temp', message('old'));
      const r = await h.callTool(remove, { path: 'Temp' });
      expect(textOf(r)).toContain('changed since the question');
      expect(store.boxes.has('Temp')).toBe(true);
    }
  });

  it('names what is lost and deletes it when nothing changed', async () => {
    const { h, store } = await mail(() => undefined);
    await store.createMailbox('Temp');
    await store.createMailbox('Temp/Sub');
    store.add('Temp/Sub', message('old'));
    expect((await h.callTool(remove, { path: 'Temp' })).isError).toBeUndefined();
    expect(String(h.incoming.at(-1)!.params.message)).toContain(
      'mailbox "Temp" with 0 messages, below it "Temp/Sub" with 1 messages',
    );
    expect(store.boxes.has('Temp')).toBe(false);
  });

  it('looks again right before the deletion', async () => {
    const { h, store } = await mail(() => undefined, false);
    await store.createMailbox('Temp');
    const list = store.listMailboxes.bind(store);
    let reads = 0;
    store.listMailboxes = async (options = {}) => {
      const boxes = await list(options);
      // Arrives after prepare read the state, before the handler does.
      if (options.status && ++reads === 1) store.add('Temp', message('late'));
      return boxes;
    };
    const r = await h.callTool(remove, { path: 'Temp' });
    expect(textOf(r)).toContain('The mailbox changed after it was checked');
    expect(reads).toBe(2);
    expect(store.boxes.has('Temp')).toBe(true);
  });

  it('refuses when the server does not say what the mailbox holds', async () => {
    const { h, store } = await mail(() => undefined);
    await store.createMailbox('Temp');
    const list = store.listMailboxes.bind(store);
    store.listMailboxes = async () => list();
    expect(textOf(await h.callTool(remove, { path: 'Temp' }))).toContain(
      'the server does not say what it',
    );
    expect(h.incoming).toHaveLength(0);
    expect(store.boxes.has('Temp')).toBe(true);
  });
});

describe('deleting messages', () => {
  it('refuses when the ids name other messages by now', async () => {
    const { h, store } = await mail((st) => {
      void st.renameMailbox('Temp', 'Temp2');
      void st.renameMailbox('Private', 'Temp');
    });
    await store.createMailbox('Temp');
    // The same UIDVALIDITY in both, the ids alone cannot tell them apart.
    store.box('Private').uidValidity = store.box('Temp').uidValidity;
    const id = store.add('Temp', message('junk'));
    store.add('Private', message('important'));
    const r = await h.callTool('icloud_message_delete', { ids: [id] });
    expect(textOf(r)).toContain('no longer what the call would do');
    expect(store.box('Temp').messages).toHaveLength(1);
  });
});

describe('the text of the question', () => {
  const run = async (onAsk: () => void) => {
    let runs = 0;
    const state = { target: 'three files' };
    const tool = defineTool({
      name: 'icloud_test_wipe',
      category: 'mail',
      title: 'Wipe',
      description: 'pins nothing in its arguments',
      access: 'destructive',
      input: { name: z.string() },
      confirmTarget: () => state.target,
      handler: async () => (runs++, { ok: true }),
    });
    const { server } = buildServer([tool]);
    const h = await connect(server, {
      capabilities: elicitation,
      onRequest: () => {
        onAsk();
        state.target = onAsk === same ? state.target : 'everything';
        return accept();
      },
    });
    const r = await h.callTool('icloud_test_wipe', { name: 'a' });
    return { r, runs, questions: h.incoming.length };
  };
  const same = () => undefined;

  it('binds the answer also when no argument pins the state', async () => {
    const changed = await run(() => undefined);
    expect(changed.r.isError).toBe(true);
    expect(textOf(changed.r)).toContain('Call the tool again to ask the user');
    expect(changed.runs).toBe(0);
    expect((await run(same)).runs).toBe(1);
  });
});

describe('calendars', () => {
  const suite = davSuite();
  const settings = {
    categories: {
      calendar: { tools: { icloud_calendar_share: true, icloud_calendar_publish: true } },
    },
  } as never;
  const newEvent = (n: number) =>
    ics(`C0000000-0000-4000-8000-00000000000${n}`, [
      'DTSTART:20260401T090000Z',
      'DTEND:20260401T100000Z',
      'SUMMARY:Private',
    ]);
  const calendarAt = (id: string) => suite.dav.calendars.get(new URL(id).pathname)!;

  for (const [tool, args] of [
    ['icloud_calendar_share', { people: [{ email: 'bob@example.com', access: 'read' }] }],
    ['icloud_calendar_publish', { publish: true }],
  ] as const) {
    for (const reportCtag of [true, false]) {
      it(`${tool} refuses when events were put in since the question (ctag ${reportCtag})`, async () => {
        const id = suite.dav.addCalendar('temp', { name: 'New Temp', reportCtag });
        let change = true;
        const x = await suite.session({
          answer: true,
          settings,
          onAsk: () => {
            if (change) suite.dav.put(id, 'late.ics', newEvent(1));
          },
        });
        const r = await x.call(tool, { calendarId: id, ...args });
        expect(textOf(r)).toContain('changed since the question');
        expect(suite.dav.calls('POST')).toHaveLength(0);
        change = false;
        expect((await x.call(tool, { calendarId: id, ...args })).isError).toBeUndefined();
        expect(suite.dav.calls('POST')).toHaveLength(1);
      });
    }
  }

  it('deleting one without a ctag is bound to its objects, the question counts them', async () => {
    const id = suite.dav.addCalendar('temp', { name: 'New Temp', reportCtag: false });
    suite.dav.put(id, 'one.ics', newEvent(1));
    let change = true;
    const x = await suite.session({
      answer: true,
      onAsk: () => {
        if (!change) return;
        suite.dav.remove(`${id}one.ics`);
        suite.dav.put(id, 'two.ics', newEvent(2));
      },
    });
    expect(textOf(await x.call('icloud_calendar_delete', { id }))).toContain(
      'changed since the question',
    );
    expect(calendarAt(id).objects.size).toBe(1);
    expect(questions(x)[0]).toContain('with all its events and reminders, 1 at the moment');
    change = false;
    expect((await x.call('icloud_calendar_delete', { id })).isError).toBeUndefined();
    expect(calendarAt(id)).toBeUndefined();
  });

  it('renaming one while its deletion waits is refused, the question named another', async () => {
    const x = await suite.session({
      answer: true,
      onAsk: () => {
        calendarAt(suite.s.newPlans).name = 'New Archive';
      },
    });
    // The calendar list is cached, the scan of the deletion reads it again.
    const r = await x.call('icloud_calendar_delete', { id: suite.s.newPlans });
    expect(textOf(r)).toContain('no longer what the call would do');
    expect(calendarAt(suite.s.newPlans)).toBeDefined();
  });

  it('keeps names and titles readable in every script', async () => {
    const id = suite.dav.addCalendar('family2', { name: 'New Семья' });
    const x = await suite.session({ answer: true, settings });
    const people = [{ email: 'bob@example.com', access: 'read' }];
    await x.data('icloud_calendar_share', { calendarId: id, people });
    await x.data('icloud_calendar_import', {
      calendarId: id,
      ical: newEvent(1).replace('SUMMARY:Private', 'SUMMARY:Обед'),
    });
    const [share, imported] = questions(x);
    expect(share).toContain('share calendar "New Семья"');
    expect(imported).toContain('title "Обед"');
  });

  it('names the digest of a file it cannot show', async () => {
    const x = await suite.session({ answer: true });
    await x.data('icloud_event_attachment_add', {
      id: suite.s.meeting,
      content: {
        filename: 'a.png',
        contentType: 'image/png',
        contentBase64: PNG.toString('base64'),
      },
    });
    expect(questions(x)[0]).toMatch(/cannot be shown here \(SHA-256 [0-9a-f]{64}\)/);
  });
});
