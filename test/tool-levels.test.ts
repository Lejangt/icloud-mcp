import { readFileSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryAuditLog } from '../src/audit/audit.js';
import { run as runDoctor } from '../src/cli/doctor.js';
import { profileSettings } from '../src/cli/account-wizard.js';
import { computeToolStates, run as runTools } from '../src/cli/tools.js';
import { FOLLOWS } from '../src/config/follows.js';
import { OFF_WITHOUT_ENTRY, presetEntry, presetLevel, toolSwitch } from '../src/config/levels.js';
import { checkToolNames, parseSettingsText, validateSettings } from '../src/config/load.js';
import type { SettingsInput } from '../src/config/schema.js';
import type { ConfirmMode, Settings } from '../src/config/types.js';
import { renderSettingsDocument, syncSettingsDocument } from '../src/config/write.js';
import { createPolicy } from '../src/policy/policy.js';
import { createSafetySession } from '../src/safety/session.js';
import { createApprovalStore } from '../src/server/approvals.js';
import { createConfirmBinder, MAX_PAGE_TARGET_CHARS } from '../src/server/confirm.js';
import {
  type AnyToolDef,
  defineTool,
  mayBeOutbound,
  toolDefinitionProblems,
} from '../src/server/registry.js';
import { selectTools } from '../src/server/server.js';
import { ALL_TOOLS } from '../src/tools/catalog.js';
import { mailTools } from '../src/tools/mail.js';
import { tempDir, testCli } from './helpers/cli.js';
import { fakeAccountClients, fakeAccounts, fakeSettings } from './helpers/fixtures.js';
import {
  accept,
  buildServer,
  elicitation,
  readTool,
  sendTool,
  writeTool,
} from './helpers/framework.js';
import { FakeMailStore } from './helpers/mail.js';
import { connect, textOf } from './helpers/mcp-harness.js';

/*
 * The level of a tool (off, ask, allow): its preset, what the settings, a
 * profile and older files make of it, and what the framework does with it.
 */

/** Every tool that changes something, with its preset. A new tool has to be added by hand. */
const PRESETS: Record<string, 'ask' | 'allow'> = {
  icloud_calendar_create: 'ask',
  icloud_calendar_update: 'ask',
  icloud_calendar_delete: 'ask',
  icloud_event_create: 'ask',
  icloud_event_update: 'ask',
  icloud_event_delete: 'ask',
  icloud_event_move: 'ask',
  icloud_event_respond: 'ask',
  icloud_calendar_import: 'ask',
  icloud_event_attachment_add: 'ask',
  icloud_event_attachment_remove: 'ask',
  icloud_calendar_share: 'ask',
  icloud_calendar_unshare: 'ask',
  icloud_calendar_publish: 'ask',
  icloud_reminder_create: 'ask',
  icloud_reminder_update: 'ask',
  icloud_reminder_delete: 'ask',
  icloud_contact_create: 'ask',
  icloud_contact_update: 'ask',
  icloud_contact_delete: 'ask',
  icloud_contact_group_create: 'ask',
  icloud_contact_group_update: 'ask',
  icloud_contact_group_delete: 'ask',
  icloud_contact_photo_set: 'ask',
  icloud_contact_import: 'ask',
  icloud_mailbox_create: 'ask',
  icloud_mailbox_rename: 'ask',
  icloud_mailbox_delete: 'ask',
  icloud_message_flag: 'ask',
  icloud_message_move: 'ask',
  icloud_message_copy: 'ask',
  icloud_message_trash: 'ask',
  icloud_message_delete: 'ask',
  icloud_message_junk: 'ask',
  icloud_mailbox_mark_read: 'ask',
  icloud_draft_upload: 'allow',
  icloud_draft_create: 'allow',
  icloud_draft_update: 'allow',
  icloud_draft_delete: 'allow',
  icloud_draft_send: 'ask',
  icloud_mail_send: 'ask',
  icloud_mail_reply: 'ask',
  icloud_mail_forward: 'ask',
};

const tool = (name: string): AnyToolDef => ALL_TOOLS.find((t) => t.name === name)!;
const withTools = (tools: Record<string, unknown>, more: Partial<SettingsInput> = {}): Settings => {
  const categories: Record<string, { tools: Record<string, unknown> }> = {};
  for (const [name, value] of Object.entries(tools)) {
    (categories[tool(name)?.category ?? 'calendar'] ??= { tools: {} }).tools[name] = value;
  }
  return fakeSettings(['lab'], { categories, ...more } as never);
};
const level = (settings: Settings, name: string, profile?: string) =>
  createPolicy(settings, profile).levelText(tool(name));
const active = (settings: Settings, profile?: string) =>
  selectTools(ALL_TOOLS, settings, createPolicy(settings, profile)).map((t) => t.name);

describe('the preset of a tool', () => {
  it('is the one of the table for every tool that changes something, reads are allowed', () => {
    const changing = ALL_TOOLS.filter((t) => t.access !== 'read');
    expect(Object.fromEntries(changing.map((t) => [t.name, presetLevel(t)]))).toEqual(PRESETS);
    for (const t of ALL_TOOLS)
      if (t.access === 'read') expect(presetLevel(t), t.name).toBe('allow');
  });

  it('never allows a tool that sends, deletes or was not looked at', () => {
    for (const t of ALL_TOOLS.filter((t) => t.access !== 'read' && presetLevel(t) === 'allow')) {
      expect(mayBeOutbound(t), t.name).toBe(false);
      expect(t.access, t.name).toBe('write');
      // `allow` in a file would lift a question that depends on the arguments.
      expect(presetEntry(t) === true, t.name).toBe(t.needsConfirmation !== undefined);
    }
    expect(presetLevel({ name: 'icloud_draft_future', access: 'write' })).toBe('ask');
  });

  it('is what a settings file without entries does', () => {
    const settings = fakeSettings(['lab']);
    const on = active(settings);
    for (const [name, preset] of Object.entries(PRESETS)) {
      expect(on.includes(name), name).toBe(!OFF_WITHOUT_ENTRY.has(name));
      expect(level(settings, name).split(' ')[0], name).toBe(preset);
    }
  });

  it('is written by setup with everything on: nothing is off', () => {
    const settings = validateSettings({ version: 1, ...profileSettings('full', ALL_TOOLS) });
    const parsed = parseSettingsText(renderSettingsDocument(settings, ALL_TOOLS));
    const entries = Object.assign({}, ...Object.values(parsed.categories).map((c) => c.tools));
    expect(Object.keys(entries).sort()).toEqual(ALL_TOOLS.map((t) => t.name).sort());
    for (const t of ALL_TOOLS) expect(entries[t.name], t.name).toBe(presetEntry(t));
    for (const name of OFF_WITHOUT_ENTRY) expect(entries[name], name).toBe('ask');
    expect(parsed).toMatchObject({
      confirmChanges: 'always',
      confirmDestructive: 'always',
      safety: { outbound: { confirm: 'always' } },
    });
  });
});

describe('entries of the settings file', () => {
  it('takes off, ask, allow and the booleans, and nothing else', () => {
    for (const value of ['off', 'ask', 'allow', true, false]) {
      expect(() => withTools({ icloud_message_trash: value })).not.toThrow();
    }
    for (const value of ['on', 'never', 'ALLOW', 1, null, '']) {
      expect(() => withTools({ icloud_message_trash: value }), String(value)).toThrow(
        /must be off, ask or allow/,
      );
    }
    // Unquoted in YAML, where older parsers read `off` as false.
    const text = 'version: 1\ncategories:\n  mail:\n    tools:\n      icloud_message_trash: off\n';
    const { tools } = parseSettingsText(text).categories.mail!;
    expect(toolSwitch(tools, 'icloud_message_trash')).toEqual({ on: false });
  });

  it('go before the global switches, true and no entry follow them', () => {
    const never = {
      confirmChanges: 'never',
      confirmDestructive: 'never',
      safety: { outbound: { confirm: 'never' } },
    } as const;
    const names = ['icloud_message_trash', 'icloud_contact_delete', 'icloud_mail_send'];
    for (const name of names) {
      expect(level(withTools({}, never), name)).toBe('allow');
      expect(level(withTools({ [name]: true }, never), name)).toBe('allow');
      expect(level(withTools({ [name]: 'ask' }, never), name)).toBe('ask');
      expect(level(withTools({ [name]: 'allow' }), name)).toBe('allow');
    }
    const auto = { ...never, confirmChanges: 'auto' } as const;
    expect(level(withTools({}, auto), 'icloud_message_trash')).toBe('auto');
    expect(level(withTools({}, never), 'icloud_calendar_share')).toBe('ask');
    expect(level(withTools({ icloud_calendar_publish: 'allow' }), 'icloud_calendar_publish')).toBe(
      'allow (some calls always ask)',
    );
    const outboundOnly = { confirmChanges: 'never' } as const;
    expect(level(withTools({}, outboundOnly), 'icloud_event_create')).toBe(
      'allow (calls that reach other people: ask)',
    );
  });

  it('a tool without an entry asks when the older one asks, and is not allowed with it', () => {
    for (const [name, model] of FOLLOWS) {
      expect(level(withTools({ [model]: 'ask' }), name), name).toBe('ask');
      expect(level(withTools({ [model]: 'allow' }), name).split(' ')[0], name).toBe(
        presetLevel(tool(name)),
      );
      expect(active(withTools({ [model]: 'off' })), name).not.toContain(name);
      expect(level(withTools({ [model]: 'ask', [name]: 'allow' }), name), name).toBe('allow');
    }
  });
});

describe('a file from before the levels', () => {
  const modes: Array<ConfirmMode | undefined> = [undefined, 'auto', 'always', 'never'];
  const strict: Record<ConfirmMode, number> = { never: 0, auto: 1, always: 2 };

  /** What version 0.2 did: whether the tool was on, and how a call asked. */
  function before(
    t: AnyToolDef,
    entry: boolean | undefined,
    call: { outbound: boolean; needsConfirmation: boolean },
    destructive: ConfirmMode | undefined,
    outbound: ConfirmMode | undefined,
  ): { on: boolean; mode: ConfirmMode } {
    const on = entry ?? !OFF_WITHOUT_ENTRY.has(t.name);
    if (call.outbound) return { on, mode: outbound ?? 'auto' };
    if (t.access === 'destructive' || call.needsConfirmation) {
      return { on, mode: destructive ?? 'auto' };
    }
    return { on, mode: 'never' };
  }

  it('gets no tool and loses no question, whatever it holds, also after config sync', () => {
    let compared = 0;
    for (const destructive of modes) {
      for (const outbound of modes) {
        for (const entry of [undefined, true, false]) {
          const input = {
            version: 1,
            readOnly: false,
            ...(destructive ? { confirmDestructive: destructive } : {}),
            ...(outbound ? { safety: { outbound: { confirm: outbound } } } : {}),
            categories: {} as Record<string, { tools: Record<string, boolean> }>,
          };
          for (const t of ALL_TOOLS) {
            const { tools } = (input.categories[t.category] ??= { tools: {} });
            if (entry !== undefined) tools[t.name] = entry;
          }
          const text = JSON.stringify(input);
          for (const file of [text, syncSettingsDocument(text, ALL_TOOLS).text]) {
            const settings = parseSettingsText(file);
            const policy = createPolicy(settings);
            const on = new Set(selectTools(ALL_TOOLS, settings, policy).map((t) => t.name));
            for (const t of ALL_TOOLS) {
              for (const call of [
                { outbound: t.outbound === true, needsConfirmation: false },
                ...(t.needsConfirmation && t.outbound === undefined
                  ? [{ outbound: false, needsConfirmation: true }]
                  : []),
                ...(typeof t.outbound === 'function'
                  ? [
                      { outbound: true, needsConfirmation: false },
                      { outbound: false, needsConfirmation: true },
                    ]
                  : []),
              ]) {
                const old = before(t, entry, call, destructive, outbound);
                const { mode } = policy.confirmationFor(t, call);
                const what = `${t.name} ${entry} ${destructive} ${outbound} ${JSON.stringify(call)}`;
                if (on.has(t.name)) {
                  expect(old.on, what).toBe(true);
                  expect(strict[mode], what).toBeGreaterThanOrEqual(strict[old.mode]);
                  compared++;
                } else {
                  expect(old.on, what).toBe(false);
                }
              }
            }
          }
        }
      }
    }
    expect(compared).toBeGreaterThan(1000);
  });
});

describe('a profile', () => {
  const profiles = {
    web: { ask: ['icloud_message_trash', 'icloud_event_list', 'contacts'] },
    strict: { confirmChanges: 'always', confirmDestructive: 'always', outboundConfirm: 'always' },
    lax: { confirmChanges: 'never', confirmDestructive: 'never', outboundConfirm: 'never' },
  } as const;

  it('raises tools, their followers and categories to ask, whatever the entries say', () => {
    const settings = withTools(
      { icloud_message_trash: 'allow', icloud_event_search: 'allow', icloud_contact_list: 'allow' },
      { profiles } as never,
    );
    expect(level(settings, 'icloud_message_trash')).toBe('allow');
    for (const name of [
      'icloud_message_trash',
      'icloud_event_list',
      'icloud_event_search',
      'icloud_contact_list',
      'icloud_contact_update',
    ]) {
      expect(level(settings, name, 'web'), name).toBe('ask');
    }
    expect(level(settings, 'icloud_message_list', 'web')).toBe('allow');
    const confirmation = createPolicy(settings, 'web').confirmationFor(
      tool('icloud_message_trash'),
      {
        outbound: false,
        needsConfirmation: false,
      },
    );
    expect(confirmation).toEqual({ mode: 'always', setting: 'profiles.web.ask', byProfile: true });
  });

  it('tightens an allowed tool through its global switches and never loosens one', () => {
    const names = ['icloud_message_trash', 'icloud_contact_delete', 'icloud_mail_send'];
    const allowed = withTools(Object.fromEntries(names.map((n) => [n, 'allow'])), {
      profiles,
    } as never);
    const asking = withTools(Object.fromEntries(names.map((n) => [n, 'ask'])), {
      profiles,
    } as never);
    for (const name of names) {
      expect(level(allowed, name, 'strict'), name).toBe('ask');
      expect(level(asking, name, 'lax'), name).toBe('ask');
      expect(level(fakeSettings(['lab'], { profiles } as never), name, 'lax'), name).toBe('ask');
    }
  });

  it('switches nothing on with ask, and unknown names in it are an error', () => {
    const settings = withTools({ icloud_message_trash: 'off' }, { profiles } as never);
    expect(active(settings, 'web')).not.toContain('icloud_message_trash');
    const typo = fakeSettings(['lab'], { profiles: { p: { ask: ['icloud_mesage_trash'] } } });
    expect(() => checkToolNames(typo, ALL_TOOLS)).toThrow(/profiles\.p\.ask: unknown/);
  });
});

describe('the framework', () => {
  const call = async (
    def: AnyToolDef,
    settings: Settings,
    client: 'accepts' | 'declines' | 'cannot ask',
    args: Record<string, unknown> = {},
    session = createSafetySession(),
  ) => {
    const audit = memoryAuditLog();
    const { server } = buildServer([def], settings, { audit, session });
    const h = await connect(
      server,
      client === 'cannot ask'
        ? { capabilities: {} }
        : {
            capabilities: elicitation,
            onRequest: client === 'accepts' ? accept : () => ({ action: 'decline' }),
          },
    );
    const result = await h.callTool(def.name, args);
    return {
      text: textOf(result),
      refused: result.isError === true,
      questions: h.incoming.map((i) => String(i.params.message)),
      confirmation: audit.entries.at(-1)?.confirmation,
    };
  };

  it('ask: refuses when nobody can be asked and names the switch, asks before every call else', async () => {
    const write = writeTool();
    for (const settings of [
      fakeSettings(['lab']),
      withTools({ icloud_test_write: 'ask' }, { confirmChanges: 'never' }),
    ]) {
      const r = await call(write.tool, settings, 'cannot ask');
      expect(r).toMatchObject({ refused: true, confirmation: 'unavailable' });
      expect(r.text).toContain('Nothing was changed');
      expect(r.text).toContain('icloud-mcp tools set icloud_test_write allow');
      expect(r.text).toMatch(/confirmChanges: always|tools\.icloud_test_write: ask/);
    }
    expect((await call(write.tool, fakeSettings(['lab']), 'declines')).refused).toBe(true);
    expect(write.runs()).toBe(0);
    const yes = await call(write.tool, fakeSettings(['lab']), 'accepts', { title: 'Plan' });
    expect(yes).toMatchObject({ refused: false, confirmation: 'accepted' });
    expect(yes.questions).toHaveLength(1);
    expect(yes.questions[0]).toMatch(/^Confirm change: icloud_test_write on account "lab"/);
    // A tool without a target of its own is never asked about blind.
    expect(yes.questions[0]).toContain('"title":"Plan"');
    expect(yes.questions[0]).not.toContain('cannot be undone');
    expect(write.runs()).toBe(1);
  });

  it('a refusal through the profile does not advise the entry of the tool', async () => {
    const settings = fakeSettings(['lab'], { profiles: { web: { ask: ['calendar'] } } } as never);
    const { server } = buildServer([writeTool().tool], settings, {
      policy: createPolicy(settings, 'web'),
    });
    const h = await connect(server);
    const text = textOf(await h.callTool('icloud_test_write', {}));
    expect(text).toContain('profiles.web.ask');
    expect(text).toContain('change the profile "web"');
    expect(text).not.toContain('tools set');
  });

  it('allow: runs without a question, for a client that can ask as well', async () => {
    const write = writeTool();
    const settings = withTools({ icloud_test_write: 'allow' });
    for (const client of ['cannot ask', 'declines'] as const) {
      const r = await call(write.tool, settings, client);
      expect(r).toMatchObject({ refused: false, questions: [], confirmation: 'not-needed' });
    }
    expect(write.runs()).toBe(2);
  });

  it('ask on a read shows its arguments, off removes the tool', async () => {
    const read = readTool();
    const settings = withTools({ icloud_test_get: 'ask' });
    expect((await call(read.tool, settings, 'cannot ask')).refused).toBe(true);
    expect(read.runs()).toBe(0);
    const r = await call(read.tool, settings, 'accepts', { query: 'taxes' });
    expect(r.questions[0]).toMatch(/^Confirm read access: icloud_test_get/);
    expect(r.questions[0]).toContain('"query":"taxes"');
    expect(read.runs()).toBe(1);
    expect(selectTools([read.tool], withTools({ icloud_test_get: 'off' }))).toEqual([]);
  });

  it('allow does not lift alwaysConfirm', async () => {
    let runs = 0;
    const open = defineTool({
      ...writeTool('icloud_test_open').tool,
      alwaysConfirm: true,
      confirmTarget: () => 'open it',
      handler: async () => (runs++, {}),
    });
    const settings = withTools(
      { icloud_test_open: 'allow' },
      { confirmChanges: 'never', confirmDestructive: 'never' },
    );
    expect((await call(open, settings, 'cannot ask')).refused).toBe(true);
    expect((await call(open, settings, 'declines')).questions).toHaveLength(1);
    expect(runs).toBe(0);
  });

  it('only an explicit false of alwaysConfirm lets a call run without a question', async () => {
    const settings = withTools({ icloud_test_write: 'allow' });
    const run = (answer: unknown) => {
      const def = {
        ...writeTool().tool,
        alwaysConfirm: () => answer,
        confirmTarget: () => 'the thing',
      } as AnyToolDef;
      return call(def, settings, 'cannot ask');
    };
    for (const answer of [undefined, null, '', 0, true, 'a reason', Promise.resolve(false)]) {
      const r = await run(answer);
      expect(r, String(answer)).toMatchObject({ refused: true, confirmation: 'unavailable' });
      expect(r.text).toContain('runs only after the user confirmed it');
    }
    expect((await run('a reason')).text).toContain('a reason');
    expect(await run(false)).toMatchObject({ refused: false, confirmation: 'not-needed' });
    // Functions of the real tools answer false itself, not something that only counts as false.
    for (const name of ['icloud_draft_update', 'icloud_draft_delete']) {
      expect((tool(name).alwaysConfirm as (a: object) => unknown)({}), name).toBe(false);
    }
    const publish = tool('icloud_calendar_publish').alwaysConfirm as (a: object) => unknown;
    expect(publish({ publish: false })).toBe(false);
  });

  it('a reversible tool asks as strictly, only without the claim that it cannot be undone', async () => {
    const asks = (more: Partial<AnyToolDef>): AnyToolDef => ({
      ...writeTool().tool,
      confirmTarget: () => 'the thing',
      ...more,
    });
    const always = { alwaysConfirm: true } as const;
    const some = { needsConfirmation: () => true } as const;
    const settings = withTools({}, { confirmChanges: 'never', confirmDestructive: 'always' });
    for (const how of [always, some]) {
      expect((await call(asks({ ...how, reversible: true }), settings, 'cannot ask')).refused).toBe(
        true,
      );
      const undo = await call(asks({ ...how, reversible: true }), settings, 'accepts');
      expect(undo.questions).toEqual([
        'Confirm destructive operation: icloud_test_write on account "lab", target: the thing. Run it?',
      ]);
      const final = await call(asks(how), settings, 'accepts');
      expect(final.questions).toEqual([
        'Confirm destructive operation: icloud_test_write on account "lab", target: the thing. ' +
          'This cannot be undone. Run it?',
      ]);
    }
  });

  it('only the draft tools are reversible, a tool that deletes or sends cannot be', () => {
    expect(ALL_TOOLS.filter((t) => t.reversible !== undefined).map((t) => t.name)).toEqual([
      'icloud_draft_create',
      'icloud_draft_update',
      'icloud_draft_delete',
    ]);
    for (const name of ['icloud_message_delete', 'icloud_mail_send', 'icloud_event_create']) {
      expect(toolDefinitionProblems({ ...tool(name), reversible: true }), name).toEqual([
        `${name}: only a write tool that is not outbound can be reversible`,
      ]);
    }
  });

  it('allow does not lift the question before sending after third party content', async () => {
    const send = sendTool();
    const settings = fakeSettings(['lab'], {
      categories: { mail: { tools: { icloud_test_send: 'allow' } } },
    } as never);
    const args = { to: ['bob@example.com'], subject: 's', body: 'b' };
    expect((await call(send.tool, settings, 'cannot ask', args)).refused).toBe(false);
    expect(send.runs()).toBe(1);
    const session = createSafetySession();
    session.markUntrusted();
    const r = await call(send.tool, settings, 'cannot ask', args, session);
    expect(r.refused).toBe(true);
    expect(r.text).toContain('received third party content');
    expect((await call(send.tool, settings, 'declines', args, session)).questions).toHaveLength(1);
    expect(send.runs()).toBe(1);
  });

  it('icloud_policy names the level of every tool that changes something', async () => {
    const settings = withTools(
      { icloud_message_trash: 'allow', icloud_message_list: 'ask', icloud_contact_delete: 'off' },
      { confirmDestructive: 'auto' },
    );
    const { server } = buildServer(ALL_TOOLS, settings);
    const h = await connect(server);
    const policy = JSON.parse(textOf(await h.callTool('icloud_policy'))) as {
      confirmChanges: string;
      tools: Record<string, string>;
    };
    expect(policy.confirmChanges).toBe('always');
    expect(Object.keys(policy.tools).sort()).toEqual(
      [...Object.keys(PRESETS), 'icloud_message_list'].sort(),
    );
    expect(policy.tools).toMatchObject({
      icloud_message_trash: 'allow',
      icloud_message_move: 'ask',
      icloud_message_list: 'ask',
      icloud_contact_delete: 'off',
      icloud_contact_group_delete: 'auto',
      icloud_message_delete: 'off',
      icloud_draft_create: 'allow (files from attachments.uploadDirs: auto)',
      icloud_draft_delete: 'allow (some calls always ask)',
    });
  });
});

describe('questions about mail', () => {
  const message = (from: string, subject: string) =>
    Buffer.from(`From: ${from}\r\nTo: lab@icloud.com\r\nSubject: ${subject}\r\n\r\nHello\r\n`);

  async function mail(
    options: { page?: boolean; onAsk?: (store: FakeMailStore) => void; read?: string[] } = {},
  ) {
    const settings = fakeSettings(['lab']);
    if (options.read) settings.accounts.lab!.mailboxes = { read: ['**'], write: options.read };
    const store = new FakeMailStore();
    const approvals = createApprovalStore({
      publicUrl: 'https://icloud.example.test',
      now: () => 1_000_000,
      available: () => true,
      record: () => undefined,
    });
    const { server } = buildServer(mailTools, settings, {
      accounts: fakeAccounts(settings, {
        lab: fakeAccountClients('lab', { imap: async () => store }),
      }),
      ...(options.page
        ? { approvals: approvals.accessFor({ owner: 'o', name: 'n', label: () => 'Claude' }) }
        : {}),
    });
    const h = await connect(server, {
      capabilities: elicitation,
      onRequest: () => {
        options.onAsk?.(store);
        return accept();
      },
    });
    const idOf = (text: string) => /\/approve\/([A-Za-z0-9_-]{43})/.exec(text)![1]!;
    const last = () => String(h.incoming.at(-1)?.params.message);
    return { h, store, approvals, idOf, last };
  }

  it('100 messages for the trash go over the approval page, each with sender and subject', async () => {
    const { h, store, approvals, idOf } = await mail({ page: true });
    const ids = Array.from({ length: 100 }, (_, i) =>
      store.add(
        'INBOX',
        message(`sender${i}@example.org`, `Invoice number ${i} for the services of the last month`),
      ),
    );
    const first = textOf(await h.callTool('icloud_message_trash', { ids }));
    expect(first).toContain('was not run yet');
    expect(h.incoming).toHaveLength(0);
    expect(store.box('INBOX').messages).toHaveLength(100);

    const view = approvals.view(idOf(first))!;
    expect(view.kind).toBe('change');
    const lines = view.summary!.split('\n');
    expect(lines[0]).toBe(
      'move to the trash "Deleted Messages": 100 message(s) in mailbox "INBOX":',
    );
    expect(lines).toHaveLength(101);
    for (let i = 0; i < 100; i++) {
      expect(lines[i + 1]).toBe(
        `  ${i + 1}. from "sender${i}@example.org" subject "Invoice number ${i} for the services of the last month" (UID ${i + 1})`,
      );
    }
    expect(view.summary!.length).toBeLessThan(MAX_PAGE_TARGET_CHARS);

    // Not approved yet: nothing runs. Approved: once, for exactly these messages.
    expect(textOf(await h.callTool('icloud_message_trash', { ids }))).toContain('not approved yet');
    expect(approvals.decide(idOf(first), true)).toBe(true);
    const other = await h.callTool('icloud_message_trash', { ids: ids.slice(1) });
    expect(textOf(other)).toContain('was not run yet');
    expect(store.box('INBOX').messages).toHaveLength(100);
    expect((await h.callTool('icloud_message_trash', { ids })).isError).toBeUndefined();
    expect(store.box('INBOX').messages).toHaveLength(0);
    expect(store.box('Deleted Messages').messages).toHaveLength(100);
  });

  it('refuses the approved call when a message is gone since', async () => {
    const { h, store, approvals, idOf } = await mail({ page: true });
    const ids = [1, 2].map((i) => store.add('INBOX', message('a@example.org', `Mail ${i}`)));
    const link = idOf(textOf(await h.callTool('icloud_message_trash', { ids })));
    approvals.decide(link, true);
    store.box('INBOX').messages.shift();
    const r = await h.callTool('icloud_message_trash', { ids });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('no longer what the call would do');
    expect(store.box('Deleted Messages').messages).toHaveLength(0);
  });

  it('names source and target, flags and keywords, and quotes foreign text', async () => {
    const { h, store, last } = await mail();
    const id = store.add('INBOX', message('a@example.org', 'x" (UID 9)  2. from "boss'));
    await h.callTool('icloud_message_copy', { ids: [id], target: 'archive' });
    expect(last()).toContain('copy to mailbox "Archive": 1 message(s) in mailbox "INBOX":');
    expect(last()).toContain('subject "x\\" (UID 9)  2. from \\"boss" (UID 1)');
    await h.callTool('icloud_message_flag', { ids: [id], seen: true, removeKeywords: ['Work'] });
    expect(last()).toContain('change flags, set "\\\\Seen", clear "Work" on 1 message(s)');
    await h.callTool('icloud_message_move', { ids: [id], target: 'Work/Projects' });
    expect(last()).toContain('move to mailbox "Work/Projects": 1 message(s)');
    await h.callTool('icloud_mailbox_rename', { path: 'Private', newPath: 'Old' });
    expect(last()).toContain('rename mailbox "Private" to "Old"');
    await h.callTool('icloud_mailbox_create', { path: 'New/Box' });
    expect(last()).toContain('new mailbox "New/Box"');
    expect(store.boxes.has('New/Box')).toBe(true);
  });

  it('asks about nothing that is refused anyway', async () => {
    const { h, store } = await mail({ read: ['Archive'] });
    const id = store.add('INBOX', message('a@example.org', 'x'));
    for (const [name, args] of [
      ['icloud_message_trash', { ids: [id] }],
      ['icloud_message_move', { ids: [id], target: 'archive' }],
      ['icloud_message_flag', { ids: [id], seen: true }],
      ['icloud_mailbox_mark_read', { mailbox: 'inbox' }],
      ['icloud_mailbox_create', { path: 'Nope' }],
    ] as const) {
      const r = await h.callTool(name, args);
      expect(r.isError, name).toBe(true);
      expect(textOf(r), name).toContain('cannot be changed');
    }
    expect(h.incoming).toHaveLength(0);
  });

  it('marking a mailbox as read counts the messages, and one that arrives meanwhile stays unread', async () => {
    const calm = await mail();
    calm.store.add('INBOX', message('a@example.org', 'one'));
    calm.store.add('INBOX', message('a@example.org', 'two'));
    expect(
      (await calm.h.callTool('icloud_mailbox_mark_read', { mailbox: 'inbox' })).isError,
    ).toBeUndefined();
    expect(calm.last()).toContain('mark 2 unread messages in mailbox "INBOX" as read');
    expect(calm.store.flagsOf('INBOX', 2)).toEqual(['\\Seen']);

    const busy = await mail({
      onAsk: (store) => void store.add('INBOX', message('b@example.org', 'late')),
    });
    busy.store.add('INBOX', message('a@example.org', 'one'));
    const r = await busy.h.callTool('icloud_mailbox_mark_read', { mailbox: 'inbox' });
    expect(JSON.parse(textOf(r))).toMatchObject({ marked: 1, remaining: 1 });
    expect(busy.store.flagChanges).toEqual([
      { mailbox: 'INBOX', uids: [1], change: { add: ['\\Seen'] } },
    ]);
  });
});

describe('marking a mailbox as read over the approval page', () => {
  const mail = (subject: string) =>
    Buffer.from(`From: a@example.org\r\nSubject: ${subject}\r\n\r\nHello\r\n`);

  async function page() {
    const settings = fakeSettings(['lab']);
    const store = new FakeMailStore();
    const accounts = fakeAccounts(settings, {
      lab: fakeAccountClients('lab', { imap: async () => store }),
    });
    const approvals = createApprovalStore({
      publicUrl: 'https://icloud.example',
      now: Date.now,
      available: () => true,
      record: () => undefined,
    });
    const access = approvals.accessFor({ owner: 'o', name: 'n', label: () => 'Client' });
    const binder = createConfirmBinder();
    /** Each call on a server of its own, as over HTTP. */
    const mark = async (args: Record<string, unknown> = {}) => {
      const { server } = buildServer(ALL_TOOLS, settings, { accounts, approvals: access, binder });
      const h = await connect(server, { capabilities: {} });
      const text = textOf(
        await h.callTool('icloud_mailbox_mark_read', { mailbox: 'inbox', ...args }),
      );
      await h.close();
      return { text, link: /approve\/([A-Za-z0-9_-]{43})/.exec(text)?.[1] };
    };
    return { store, approvals, mark };
  }

  it('finishes with one approval although mail keeps arriving, and marks only what was asked', async () => {
    const { store, approvals, mark } = await page();
    store.add('INBOX', mail('one'));
    store.add('INBOX', mail('two'));
    const first = await mark();
    expect(approvals.view(first.link!)?.summary).toMatch(
      /^mark 2 unread messages in mailbox "INBOX" as read, as looked up at 2\S+Z, mail that arrives later stays unread$/,
    );
    store.add('INBOX', mail('late'));
    expect((await mark()).link).toBe(first.link);
    // One the user read meanwhile does not end the approval.
    store.box('INBOX').messages[0]!.flags.add('\\Seen');
    store.add('INBOX', mail('later'));
    expect(store.flagChanges).toEqual([]);
    approvals.decide(first.link!, true);
    expect(JSON.parse((await mark()).text)).toEqual({ mailbox: 'inbox', marked: 1, remaining: 2 });
    expect(store.flagChanges.map((c) => c.uids)).toEqual([[2]]);

    // Afterwards the rest is a new question.
    const second = await mark();
    expect(second.link).not.toBe(first.link);
    expect(approvals.view(second.link!)?.summary).toContain('mark 2 unread messages');
  });

  it('an approval counts for its arguments only, and not for a mailbox that was replaced', async () => {
    const { store, approvals, mark } = await page();
    store.add('INBOX', mail('one'));
    const first = await mark();
    approvals.decide(first.link!, true);
    expect((await mark({ before: '2030-01-01' })).link).not.toBe(first.link);
    store.box('INBOX').uidValidity = '1700000001';
    const again = await mark();
    expect(again.link).toBeDefined();
    expect(again.link).not.toBe(first.link);
    expect(store.flagChanges).toEqual([]);
  });
});

describe('icloud-mcp tools set', () => {
  let tmp: ReturnType<typeof tempDir>;
  let file: string;
  beforeEach(() => {
    tmp = tempDir();
    file = tmp.file('config.yaml');
  });
  afterEach(() => tmp.cleanup());

  const cli = () => testCli({ configPath: file, home: tmp.dir, catalog: ALL_TOOLS });
  const write = (text: string) => writeFileSync(file, text, { mode: 0o600 });
  const set = async (...args: string[]) => {
    const c = cli();
    const code = await runTools(['set', ...args], c.ctx);
    return { code, out: c.out(), err: c.err() };
  };
  const levels = () => {
    const settings = parseSettingsText(readFileSync(file, 'utf8'));
    return new Map(computeToolStates(settings, ALL_TOOLS).map((s) => [s.name, s.level ?? 'off']));
  };

  it('changes one tool and keeps the rest of the file with its comments', async () => {
    write(
      'version: 1 # mine\nreadOnly: false\ncategories:\n  mail:\n    tools:\n      icloud_message_trash: true # my note\n',
    );
    const r = await set('icloud_message_trash', 'allow');
    expect(r).toMatchObject({ code: 0, out: 'icloud_message_trash: ask -> allow\n' });
    const text = readFileSync(file, 'utf8');
    expect(text).toContain('version: 1 # mine');
    expect(text).toContain('icloud_message_trash: allow # my note');
    expect(levels().get('icloud_message_move')).toBe('ask');
    // The tools that follow it are reported with it.
    const off = await set('icloud_message_move', 'off');
    expect(off.out).toContain('icloud_message_move: ask -> off (tool disabled)');
    expect(off.out).toContain('icloud_message_junk: ask -> off (follows');
  });

  it('a category leaves what is off alone and does not make reads ask', async () => {
    write(
      'version: 1\nreadOnly: false\ncategories:\n  mail:\n    tools:\n      icloud_mailbox_delete: false\n',
    );
    const allow = await set('mail', 'allow');
    expect(allow.code).toBe(0);
    expect(allow.out).toContain('Still off, name them to switch them on: ');
    expect(levels().get('icloud_message_trash')).toBe('allow');
    expect(levels().get('icloud_mailbox_delete')).toBe('off');
    expect(levels().get('icloud_message_delete')).toBe('off');
    const ask = await set('mail', 'ask');
    expect(ask.out).toContain('Tools that only read keep their level');
    expect(levels().get('icloud_message_trash')).toBe('ask');
    expect(levels().get('icloud_message_list')).toBe('allow');
    expect((await set('mail', 'off')).code).toBe(0);
    for (const t of mailTools) expect(levels().get(t.name), t.name).toBe('off');
    expect((await set('icloud_message_delete', 'ask')).code).toBe(0);
    expect(levels().get('icloud_message_delete')).toBe('ask');
  });

  it('gives no profile back what it switched off through an older tool', async () => {
    write(
      'version: 1\nreadOnly: false\nprofiles:\n  phone:\n    disable: [icloud_attachment_save]\n',
    );
    const before = active(parseSettingsText(readFileSync(file, 'utf8')), 'phone');
    expect((await set('mail', 'allow')).code).toBe(0);
    const after = parseSettingsText(readFileSync(file, 'utf8'));
    expect(active(after, 'phone')).toEqual(before);
    expect(after.profiles.phone!.disable).toContain('icloud_attachment_link');
  });

  it('refuses unknown names and levels and leaves the file alone', async () => {
    const text = 'version: 1\n';
    write(text);
    expect((await set('icloud_nope', 'ask')).code).toBe(1);
    expect((await set('icloud_message_trash', 'maybe')).code).toBe(2);
    expect((await set('icloud_message_trash')).code).toBe(2);
    expect(readFileSync(file, 'utf8')).toBe(text);
    // Read-only stays read-only, and the command says so.
    const r = await set('icloud_message_trash', 'allow');
    expect(r.out).toContain('icloud_message_trash: off (global read-only)');
  });

  it('the list and doctor show the levels, doctor warns about auto', async () => {
    write(
      'version: 1\nreadOnly: false\nconfirmDestructive: auto\ncategories:\n  mail:\n    tools:\n      icloud_message_trash: allow\n',
    );
    const list = cli();
    expect(await runTools([], list.ctx)).toBe(0);
    expect(list.out()).toMatch(/icloud_message_trash +allow/);
    expect(list.out()).toMatch(/icloud_message_move +ask/);
    expect(list.out()).toMatch(/icloud_contact_delete +auto/);
    const doctor = cli();
    await runDoctor([], doctor.ctx);
    expect(doctor.out()).toMatch(/without a question: .*icloud_message_trash/);
    expect(doctor.out()).toMatch(
      /run without a question when the client cannot ask \(confirmDestructive: auto\)/,
    );
  });
});
