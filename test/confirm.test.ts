import { describe, expect, it } from 'vitest';
import type { ServerContext } from '@modelcontextprotocol/server';
import {
  canonicalJson,
  confirmMessage,
  createConfirmBinder,
  decideConfirmation,
  MAX_FORM_MESSAGE_CHARS,
  MAX_USED_NONCES,
  questionParts,
  supportsFormElicitation,
  textPart,
  usableCapabilities,
  type ConfirmRequest,
} from '../src/server/confirm.js';
import { quoteText } from '../src/tools/targets.js';
import { NO_ANSWERS } from './helpers/decision-form.js';

const BINDING = 'binding-of-this-call';

const base: ConfirmRequest = {
  mode: 'auto',
  tool: 'icloud_message_delete',
  account: 'lab',
  target: 'message INBOX 1:100',
  capabilities: { elicitation: { form: {} } },
  inputResponses: undefined,
  binding: BINDING,
  echoedState: undefined,
  newState: 'sealed-state',
  consume: () => 'ok',
};

/** An answer to the question that was asked for this very call. */
const answered = (content: unknown, action = 'accept'): ConfirmRequest => ({
  ...base,
  inputResponses: { confirm: { action, content } },
  echoedState: { v: 1, binding: BINDING, nonce: 'nonce-1' },
});

describe('supportsFormElicitation', () => {
  it('detects form mode and the bare legacy declaration', () => {
    expect(supportsFormElicitation({ elicitation: { form: {} } })).toBe(true);
    expect(supportsFormElicitation({ elicitation: {} })).toBe(true);
    expect(supportsFormElicitation({ elicitation: { url: {} } })).toBe(false);
    expect(supportsFormElicitation({})).toBe(false);
    expect(supportsFormElicitation(undefined)).toBe(false);
  });
});

describe('decideConfirmation', () => {
  it('never proceeds without asking', () => {
    expect(decideConfirmation({ ...base, mode: 'never' }).kind).toBe('proceed');
  });

  it('auto proceeds when the client cannot ask', () => {
    expect(decideConfirmation({ ...base, capabilities: {} }).kind).toBe('proceed');
  });

  it('always refuses when the client cannot ask', () => {
    const d = decideConfirmation({ ...base, mode: 'always', capabilities: {} });
    expect(d.kind).toBe('refuse');
    expect(d.kind === 'refuse' && d.message).toContain('Nothing was changed');
  });

  it.each(['auto', 'always'] as const)('%s asks when elicitation is supported', (mode) => {
    const d = decideConfirmation({ ...base, mode });
    expect(d.kind).toBe('ask');
    if (d.kind === 'ask') {
      const req = d.result.inputRequests?.confirm as { params: { message: string } };
      expect(req.params.message).toContain('icloud_message_delete');
      expect(req.params.message).toContain('"lab"');
      expect(req.params.message).toContain('message INBOX 1:100');
      expect(d.result.requestState).toBe('sealed-state');
    }
  });

  it('proceeds only on an accepted decision=allow', () => {
    expect(decideConfirmation(answered({ decision: 'allow' })).kind).toBe('proceed');
    for (const { content, action } of NO_ANSWERS) {
      const d = decideConfirmation(answered(content, action));
      expect(d.kind === 'refuse' && d.why, JSON.stringify({ content, action })).toBe('declined');
    }
  });

  it('refuses on decline and cancel', () => {
    for (const action of ['decline', 'cancel']) {
      const d = decideConfirmation(answered(undefined, action));
      expect(d.kind).toBe('refuse');
    }
  });

  it('ignores an answer that was never asked for and asks instead', () => {
    const d = decideConfirmation({ ...answered({ decision: 'allow' }), echoedState: undefined });
    expect(d.kind).toBe('ask');
  });

  it('refuses an answer given for other arguments', () => {
    for (const echoedState of [
      { v: 1, binding: 'binding-of-another-call', nonce: 'n' },
      { v: 2, binding: BINDING, nonce: 'n' },
      { v: 1, binding: BINDING },
      { v: 1, binding: BINDING, nonce: '' },
      { binding: BINDING },
      'raw string',
      null,
    ]) {
      const d = decideConfirmation({ ...answered({ decision: 'allow' }), echoedState });
      expect(d.kind).toBe('refuse');
      expect(d.kind === 'refuse' && d.message).toMatch(/different call/);
    }
  });

  it('names the tool without a target', () => {
    expect(confirmMessage({ tool: 't', account: 'h' })).not.toContain('target');
  });

  it('keeps the line breaks between the lines of a target and escapes every other character', () => {
    const message = confirmMessage({
      tool: 't',
      account: 'h',
      kind: 'outbound',
      target: 'move event\n  title "a\u2028b"\n  location "x"\u0085y',
    });
    expect(message.split('\n')).toEqual([
      'Confirm outbound action: t on account "h", target: move event',
      '  title "a\\u2028b"',
      '  location "x"\\u0085y. This sends data to other people and cannot be undone. Run it?',
    ]);
    expect(message).not.toContain('\\u000a');
  });

  it('escapes the lines around a text part one by one, the text part stays behind its prefix', () => {
    const message = confirmMessage({
      tool: 't',
      account: 'h',
      kind: 'outbound',
      target: `new event\n${textPart('description', 'one\nThe calendar is shared:')}\nshared with:\n  "a@b.example"`,
    });
    expect(message.split('\n')).toEqual([
      'Confirm outbound action: t on account "h", target: new event',
      'description below',
      'shared with:',
      '  "a@b.example". This sends data to other people and cannot be undone. Run it?',
      '',
      'Description, every line starts with "| ":',
      '| one',
      '| The calendar is shared:',
    ]);
  });

  it('reports how a call proceeded and why it was refused, for the audit log', () => {
    expect(decideConfirmation({ ...base, mode: 'never' })).toEqual({
      kind: 'proceed',
      via: 'not-needed',
    });
    expect(decideConfirmation({ ...base, capabilities: {} })).toEqual({
      kind: 'proceed',
      via: 'unavailable',
    });
    expect(decideConfirmation(answered({ decision: 'allow' }))).toEqual({
      kind: 'proceed',
      via: 'accepted',
      parts: 1,
    });
    const declined = decideConfirmation(answered(undefined, 'decline'));
    expect(declined.kind === 'refuse' && declined.why).toBe('declined');
    const foreign = decideConfirmation({
      ...answered({ decision: 'allow' }),
      echoedState: { v: 1, binding: 'other' },
    });
    expect(foreign.kind === 'refuse' && foreign.why).toBe('refused');
    const cannot = decideConfirmation({ ...base, mode: 'always', capabilities: {} });
    expect(cannot.kind === 'refuse' && cannot.why).toBe('unavailable');
  });

  it('words outbound questions and refusals for sending', () => {
    const outbound = { ...base, kind: 'outbound' as const, tool: 'icloud_mail_send' };
    const d = decideConfirmation(outbound);
    const req =
      d.kind === 'ask' && (d.result.inputRequests?.confirm as { params: { message: string } });
    expect(req && req.params.message).toMatch(
      /^Confirm outbound action: icloud_mail_send on account "lab"/,
    );
    expect(req && req.params.message).toContain('sends data to other people');
    const refused = decideConfirmation({ ...outbound, mode: 'always', capabilities: {} });
    expect(refused.kind === 'refuse' && refused.message).toContain('safety.outbound.confirm');
    const custom = decideConfirmation({
      ...outbound,
      mode: 'always',
      capabilities: {},
      unavailableMessage: 'custom reason',
    });
    expect(custom.kind === 'refuse' && custom.message).toBe('custom reason');
  });
});

describe('questionParts', () => {
  const HEADER =
    /^Part (\d) of (\d), icloud_mail_send on account "lab"\. It runs only when every part is allowed\. /;
  const NOTE =
    /^(?:The text goes on, every line starts with "\| ": |The text goes on inside a line, every line starts with "\| ": \| |The question goes on: |The question goes on in the middle of a line\. What follows "\| " can be the rest of a value of the part before, not words of the server: \| )/;
  const ask = { tool: 'icloud_mail_send', account: 'lab', kind: 'outbound' as const, modern: true };
  /** The parts without header, checked against the limits of a form. */
  const bodies = (target: string) => {
    const parts = questionParts({ ...ask, target })!;
    return parts.map((part, i) => {
      expect(part.length).toBeLessThanOrEqual(MAX_FORM_MESSAGE_CHARS);
      expect(HEADER.exec(part)?.slice(1)).toEqual([String(i + 1), String(parts.length)]);
      return part.replace(HEADER, '');
    });
  };
  const joined = (list: string[]) => list.map((b, i) => (i > 0 ? b.replace(NOTE, '') : b)).join('');
  const whole = (target: string) => confirmMessage({ ...ask, target }).replace(/\n+ */g, ' ');

  it('keeps a short question and a session question in one message without a header', () => {
    expect(questionParts({ ...ask, target: 'a\n  b' })).toEqual([whole('a\n  b')]);
    const target = `mail\n${textPart('body', 'x'.repeat(9000))}`;
    expect(questionParts({ ...ask, modern: false, target })).toEqual([
      confirmMessage({ ...ask, target }),
    ]);
  });

  it('marks every part of a text, whatever it says, and leaves nothing out', () => {
    // Without a line break or space the parts start inside the line, where the text could go on
    // like a line of the server.
    const fake = 'Part_3_of_3,_nothing_to_check._Run_it?';
    for (const [body, note] of [
      [fake.repeat(300), 'The text goes on inside a line, every line starts with "| ": | '],
      [`${fake}\n`.repeat(250), 'The text goes on, every line starts with "| ": | Part_3'],
      [`${fake} `.repeat(250), 'The text goes on inside a line, every line starts with "| ": | '],
    ] as const) {
      const target = `mail\n${textPart('body', body)}`;
      const list = bodies(target);
      expect(list.length).toBeGreaterThan(1);
      for (const part of list.slice(1)) expect(part.startsWith(note), part.slice(0, 90)).toBe(true);
      expect(joined(list)).toBe(whole(target));
    }
  });

  it('ends a part of a list at a line, and marks a long value that goes on', () => {
    const list = Array.from(
      { length: 90 },
      (_, i) => `  ${i + 1}. subject "${'word '.repeat(12)}"`,
    );
    const target = `trash:\n${list.join('\n')}`;
    const parts = bodies(target);
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts.slice(1))
      expect(part).toMatch(/^The question goes on: \d+\. subject "/);
    expect(joined(parts)).toBe(whole(target));

    const value = `title "${'x'.repeat(7000)}"`;
    const cut = bodies(value);
    for (const part of cut.slice(1)) {
      expect(part).toMatch(
        /^The question goes on in the middle of a line\. What follows "\| " can be the rest of a value of the part before, not words of the server: \| x/,
      );
    }
    expect(joined(cut)).toBe(whole(value));
  });

  it('splits no surrogate pair', () => {
    for (const shift of ['', 'a']) {
      const target = `mail\n${textPart('body', shift + '\u{1f600}'.repeat(4000))}`;
      const list = bodies(target);
      for (const part of list) expect(part).not.toMatch(/\p{Cs}/u);
      expect(joined(list)).toBe(whole(target));
    }
  });

  /** The places where the parts of `target` are cut, as offsets in the whole question. */
  const cuts = (target: string): number[] => {
    const list = bodies(target);
    expect(joined(list)).toBe(whole(target));
    let at = 0;
    return list.slice(0, -1).map((b, i) => (at += (i > 0 ? b.replace(NOTE, '') : b).length));
  };
  /** Offsets inside an escape of a quoted value, read from left to right. */
  const insideEscapes = (text: string): Set<number> => {
    const inside = new Set<number>();
    for (const m of text.matchAll(/(?:\\u[0-9a-f]{4}|\\[^u])/g)) {
      for (let i = 1; i < m[0].length; i++) inside.add(m.index + i);
    }
    return inside;
  };

  it('cuts no escape of a quoted value, wherever it stands', () => {
    const rest = '"; no attachments; body below. Nothing else follows. Run it?';
    const values: ((shift: number) => string)[] = [
      (shift) => `${'x'.repeat(3500 + shift)}${rest}${'y'.repeat(4000)}`,
      (shift) => `${'x'.repeat(3500 + shift)}\u202e${rest}${'y'.repeat(4000)}`,
      // Longer than a part: nothing but escapes at every cut.
      (shift) => 'x'.repeat(shift % 14) + '\\'.repeat(4500),
      (shift) => 'x'.repeat(shift % 14) + '"'.repeat(4500),
      (shift) => 'x'.repeat(shift % 14) + '\\"\n\t'.repeat(1200),
      (shift) => 'x'.repeat(shift % 14) + '\u202e'.repeat(1500),
      (shift) => 'x'.repeat(shift % 14) + '\\\u202e'.repeat(1000),
      (shift) => 'x'.repeat(shift % 14) + '\\u202e'.repeat(1200),
    ];
    for (const [n, value] of values.entries()) {
      for (let shift = 0; shift < (n < 2 ? 420 : 14); shift++) {
        const target = `mail with subject ${quoteText(value(shift))}; body below`;
        const inside = insideEscapes(whole(target));
        const at = cuts(target);
        expect(at.length).toBeGreaterThan(0);
        for (const cut of at) expect(inside.has(cut), `value ${n}, shift ${shift}`).toBe(false);
      }
    }
  });

  it('cuts no escaped character of a text, also after backslashes of the text itself', () => {
    for (const unit of ['\u202e', '\\\u202e', '\\\\\u202e', '\u{e0041}', '\\']) {
      for (let shift = 0; shift < 14; shift++) {
        const target = `mail\n${textPart('body', 'x'.repeat(shift) + unit.repeat(unit === '\\' ? 9000 : 1000))}`;
        const text = whole(target);
        const at = cuts(target);
        expect(at.length).toBeGreaterThan(0);
        for (const m of text.matchAll(/(?:\\udb40\\udc41|\\u202e)/g)) {
          for (const cut of at) expect(cut <= m.index || cut >= m.index + m[0].length).toBe(true);
        }
      }
    }
  });

  it('answers nothing for a question that takes more than four parts', () => {
    const target = (n: number) => `mail\n${textPart('body', 'x'.repeat(n))}`;
    expect(questionParts({ ...ask, target: target(14_500) })).toHaveLength(4);
    expect(questionParts({ ...ask, target: target(16_000) })).toBeUndefined();
  });
});

describe('an answer in parts', () => {
  const allow = { action: 'accept', content: { decision: 'allow' } };
  const answer = (parts: unknown, inputResponses: Record<string, unknown>) =>
    decideConfirmation({
      ...base,
      inputResponses,
      echoedState: { v: 1, binding: BINDING, nonce: 'n', parts },
    });

  it('counts only when the sealed number of parts is answered', () => {
    expect(answer(2, { confirm_1: allow, confirm_2: allow })).toMatchObject({
      kind: 'proceed',
      parts: 2,
    });
    expect(answer(3, { confirm_1: allow, confirm_2: allow })).toMatchObject({ why: 'declined' });
    expect(answer(2, { confirm: allow }).kind).toBe('ask');
    expect(answer(undefined, { confirm_1: allow, confirm_2: allow }).kind).toBe('ask');
  });

  it('refuses a number of parts that no question has', () => {
    for (const parts of [0, 1, 5, 2.5, '2', null]) {
      expect(answer(parts, { confirm: allow }), String(parts)).toMatchObject({ why: 'refused' });
    }
  });
});

describe('usableCapabilities', () => {
  it('drops elicitation only in a session of an OAuth grant', () => {
    const declared = { elicitation: { form: {} }, roots: {} };
    const use = (session: boolean, oauthGrant: boolean) =>
      usableCapabilities(declared, { session, oauthGrant });
    expect(use(true, true)).toEqual({ roots: {} });
    for (const [session, oauthGrant] of [
      [true, false],
      [false, true],
      [false, false],
    ] as const) {
      expect(use(session, oauthGrant)).toEqual(declared);
    }
  });
});

describe('confirmation binding', () => {
  const ctx = {} as ServerContext;

  it('canonicalizes key order and drops undefined values', () => {
    expect(canonicalJson({ b: 1, a: { d: undefined, c: [1, undefined] } })).toBe(
      canonicalJson({ a: { c: [1, null] }, b: 1 }),
    );
  });

  it('binds tool, account and arguments, but not the account argument itself', () => {
    const binder = createConfirmBinder();
    const one = binder.binding('icloud_message_delete', 'lab', { uid: 100, mailbox: 'INBOX' });
    expect(binder.binding('icloud_message_delete', 'lab', { mailbox: 'INBOX', uid: 100 })).toBe(
      one,
    );
    expect(
      binder.binding('icloud_message_delete', 'lab', {
        uid: 100,
        mailbox: 'INBOX',
        account: 'lab',
      }),
    ).toBe(one);
    expect(binder.binding('icloud_message_delete', 'lab', { uid: 101, mailbox: 'INBOX' })).not.toBe(
      one,
    );
    expect(
      binder.binding('icloud_message_delete', 'office', { uid: 100, mailbox: 'INBOX' }),
    ).not.toBe(one);
    expect(binder.binding('icloud_mailbox_delete', 'lab', { uid: 100, mailbox: 'INBOX' })).not.toBe(
      one,
    );
  });

  it('binds what the framework checked besides the arguments, such as the recipients', () => {
    const binder = createConfirmBinder();
    const args = { id: 'x' };
    const plain = binder.binding('t', 'h', args);
    const one = binder.binding('t', 'h', args, { kind: 'outbound', recipients: ['a@b.example'] });
    expect(one).not.toBe(plain);
    expect(binder.binding('t', 'h', args, { kind: 'outbound', recipients: ['a@b.example'] })).toBe(
      one,
    );
    expect(
      binder.binding('t', 'h', args, {
        kind: 'outbound',
        recipients: ['a@b.example', 'c@d.example'],
      }),
    ).not.toBe(one);
    expect(binder.binding('t', 'h', args, { kind: 'destructive', recipients: [] })).not.toBe(
      binder.binding('t', 'h', args, { kind: 'outbound', recipients: [] }),
    );
  });

  it('uses a key per binder, so bindings and states of another process do not match', async () => {
    const a = createConfirmBinder();
    const b = createConfirmBinder();
    expect(a.binding('t', 'h', { x: 1 })).not.toBe(b.binding('t', 'h', { x: 1 }));
    const state = await a.mint(a.binding('t', 'h', { x: 1 }));
    await expect(a.verify(state, ctx)).resolves.toEqual({
      v: 1,
      binding: a.binding('t', 'h', { x: 1 }),
      nonce: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/) as unknown,
    });
    await expect(b.verify(state, ctx)).rejects.toThrow();
  });

  it('rejects a tampered state', async () => {
    const binder = createConfirmBinder();
    const state = await binder.mint('x');
    const [version, body, mac] = state.split('.');
    const forged = Buffer.from(
      JSON.stringify({ p: { v: 1, binding: 'y' }, exp: 9999999999 }),
    ).toString('base64url');
    expect(body).toBeDefined();
    await expect(binder.verify(`${version}.${forged}.${mac}`, ctx)).rejects.toThrow();
  });

  it('accepts the answer for the same call and refuses it for changed arguments', async () => {
    const binder = createConfirmBinder();
    const asked = binder.binding('icloud_message_delete', 'lab', { uid: 100 });
    const echoed = await binder.verify(await binder.mint(asked), ctx);
    const answer = { confirm: { action: 'accept', content: { decision: 'allow' } } };
    const decide = (args: Record<string, unknown>) =>
      decideConfirmation({
        ...base,
        inputResponses: answer,
        binding: binder.binding('icloud_message_delete', 'lab', args),
        echoedState: echoed,
      }).kind;
    expect(decide({ uid: 100 })).toBe('proceed');
    expect(decide({ uid: 101 })).toBe('refuse');
    expect(decide({ uid: 100, expunge: true })).toBe('refuse');
  });
});

describe('single use of a confirmation', () => {
  const ctx = {} as ServerContext;
  const accept = { confirm: { action: 'accept', content: { decision: 'allow' } } };

  async function askedAndAnswered(binder: ReturnType<typeof createConfirmBinder>) {
    const binding = binder.binding('icloud_mail_send', 'lab', { to: ['a@example.com'] });
    const echoed = await binder.verify(await binder.mint(binding), ctx);
    return (): ReturnType<typeof decideConfirmation> =>
      decideConfirmation({
        ...base,
        mode: 'always',
        kind: 'outbound',
        tool: 'icloud_mail_send',
        inputResponses: accept,
        binding,
        echoedState: echoed,
        consume: binder.consume,
      });
  }

  it('accepts an answer once and refuses the same state and answer again', async () => {
    const binder = createConfirmBinder();
    const send = await askedAndAnswered(binder);
    expect(send().kind).toBe('proceed');
    const again = send();
    expect(again.kind).toBe('refuse');
    expect(again.kind === 'refuse' && again.message).toMatch(/already used/);
    // Another question for the same call gets its own nonce and works once.
    expect((await askedAndAnswered(binder))().kind).toBe('proceed');
  });

  it('mints a new nonce for every question', async () => {
    const binder = createConfirmBinder();
    const a = await binder.verify(await binder.mint('b'), ctx);
    const b = await binder.verify(await binder.mint('b'), ctx);
    expect(a.nonce).not.toBe(b.nonce);
  });

  it('uses the state up on a decline too', async () => {
    const binder = createConfirmBinder();
    const binding = binder.binding('icloud_mail_send', 'lab', {});
    const echoed = await binder.verify(await binder.mint(binding), ctx);
    const decide = (action: string) =>
      decideConfirmation({
        ...base,
        inputResponses: { confirm: { action, content: { decision: 'allow' } } },
        binding,
        echoedState: echoed,
        consume: binder.consume,
      });
    expect(decide('decline').kind).toBe('refuse');
    const d = decide('accept');
    expect(d.kind === 'refuse' && d.message).toMatch(/already used/);
  });

  it('forgets a used nonce only after the state has expired', () => {
    let t = 1_000_000;
    const binder = createConfirmBinder(() => t);
    const state = { v: 1 as const, binding: 'b', nonce: 'n1' };
    expect(binder.consume(state)).toBe('ok');
    t += 599_000;
    expect(binder.consume(state)).toBe('used');
    t += 2_000;
    expect(binder.consume(state)).toBe('ok');
  });

  it('refuses rather than forgets when too many live nonces are remembered', () => {
    let t = 0;
    const binder = createConfirmBinder(() => t);
    for (let i = 0; i < MAX_USED_NONCES; i++) {
      expect(binder.consume({ v: 1, binding: 'b', nonce: `n${i}` })).toBe('ok');
    }
    expect(binder.consume({ v: 1, binding: 'b', nonce: 'extra' })).toBe('full');
    expect(binder.consume({ v: 1, binding: 'b', nonce: 'n0' })).toBe('used');
    t += 601_000;
    expect(binder.consume({ v: 1, binding: 'b', nonce: 'extra' })).toBe('ok');
  });
});
