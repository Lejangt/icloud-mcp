import { writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { run as runDoctor } from '../src/cli/doctor.js';
import { computeToolStates, renderToolStates } from '../src/cli/tools.js';
import { applyEnvTightening, parseSettingsText } from '../src/config/load.js';
import { FOLLOWS } from '../src/config/follows.js';
import type { SettingsInput } from '../src/config/schema.js';
import type { Settings } from '../src/config/types.js';
import { OFF_WITHOUT_ENTRY } from '../src/config/levels.js';
import { renderSettingsDocument, syncSettingsDocument } from '../src/config/write.js';
import { createPolicy } from '../src/policy/policy.js';
import { selectTools } from '../src/server/server.js';
import { ALL_TOOLS } from '../src/tools/catalog.js';
import { linkAvailable } from '../src/tools/mail/attachment-link.js';
import { tempDir, testCli } from './helpers/cli.js';
import { fakeContext, fakeSettings } from './helpers/fixtures.js';

/*
 * A settings file or profile from before a tool existed cannot name it. The
 * tool follows the switch of the older one with the same effect
 * (src/config/follows.ts), so an update gives no client more than before.
 */

const PAIRS: Array<[tool: string, model: string, category: string]> = [
  ['icloud_draft_send', 'icloud_mail_send', 'mail'],
  ['icloud_calendar_import', 'icloud_event_create', 'calendar'],
  ['icloud_event_attachment_add', 'icloud_event_update', 'calendar'],
  ['icloud_event_attachment_remove', 'icloud_event_update', 'calendar'],
  ['icloud_contact_import', 'icloud_contact_create', 'contacts'],
  ['icloud_contact_photo_set', 'icloud_contact_update', 'contacts'],
  ['icloud_message_junk', 'icloud_message_move', 'mail'],
  ['icloud_mailbox_mark_read', 'icloud_message_flag', 'mail'],
  ['icloud_attachment_link', 'icloud_attachment_save', 'mail'],
  ['icloud_attachment_get', 'icloud_attachment_save', 'mail'],
  ['icloud_thread_get', 'icloud_message_get', 'mail'],
  ['icloud_event_search', 'icloud_event_list', 'calendar'],
  ['icloud_invitation_list', 'icloud_event_list', 'calendar'],
  ['icloud_calendar_export', 'icloud_event_list', 'calendar'],
  ['icloud_calendar_changes', 'icloud_event_list', 'calendar'],
  ['icloud_event_attachment_get', 'icloud_event_get', 'calendar'],
  ['icloud_free_slots', 'icloud_freebusy', 'calendar'],
  ['icloud_contact_export', 'icloud_contact_list', 'contacts'],
  ['icloud_contact_birthdays', 'icloud_contact_list', 'contacts'],
  ['icloud_contact_duplicates', 'icloud_contact_list', 'contacts'],
  ['icloud_contact_changes', 'icloud_contact_list', 'contacts'],
  ['icloud_contact_photo_get', 'icloud_contact_get', 'contacts'],
];

/** Followers whose own entry in the categories also counts against the list of a profile. */
const OWN_ENTRY = ['icloud_attachment_link', 'icloud_attachment_get'];

/*
 * The tools of commit fb12797, the last state before tools were added that
 * an existing settings file cannot name. Never add a newer tool here: it
 * belongs in FOLLOWS or OFF_WITHOUT_ENTRY.
 */
const OLD_TOOLS: ReadonlySet<string> = new Set([
  'icloud_account_check',
  'icloud_accounts_list',
  'icloud_attachment_save',
  'icloud_calendar_create',
  'icloud_calendar_delete',
  'icloud_calendar_list',
  'icloud_calendar_update',
  'icloud_contact_create',
  'icloud_contact_delete',
  'icloud_contact_get',
  'icloud_contact_group_create',
  'icloud_contact_group_delete',
  'icloud_contact_group_list',
  'icloud_contact_group_update',
  'icloud_contact_list',
  'icloud_contact_search',
  'icloud_contact_update',
  'icloud_draft_create',
  'icloud_draft_delete',
  'icloud_draft_update',
  'icloud_draft_upload',
  'icloud_event_create',
  'icloud_event_delete',
  'icloud_event_get',
  'icloud_event_list',
  'icloud_event_move',
  'icloud_event_respond',
  'icloud_event_update',
  'icloud_freebusy',
  'icloud_mail_forward',
  'icloud_mail_reply',
  'icloud_mail_send',
  'icloud_mailbox_create',
  'icloud_mailbox_delete',
  'icloud_mailbox_list',
  'icloud_mailbox_rename',
  'icloud_message_copy',
  'icloud_message_delete',
  'icloud_message_flag',
  'icloud_message_get',
  'icloud_message_list',
  'icloud_message_move',
  'icloud_message_search',
  'icloud_message_trash',
  'icloud_policy',
  'icloud_reminder_create',
  'icloud_reminder_delete',
  'icloud_reminder_get',
  'icloud_reminder_list',
  'icloud_reminder_lists',
  'icloud_reminder_update',
]);

const active = (settings: Settings, profile?: string) =>
  selectTools(ALL_TOOLS, settings, createPolicy(settings, profile)).map((t) => t.name);
const withTools = (category: string, tools: Record<string, boolean>, more = {}) =>
  fakeSettings(['lab'], { categories: { [category]: { tools } }, ...more } as never);

describe('every tool newer than an existing settings file', () => {
  it('follows an older one or is off until it is switched on', () => {
    const newer = ALL_TOOLS.map((t) => t.name).filter((name) => !OLD_TOOLS.has(name));
    expect(newer.length).toBeGreaterThan(0);
    expect(newer.filter((n) => !FOLLOWS.has(n) && !OFF_WITHOUT_ENTRY.has(n))).toEqual([]);
  });

  it('follows a tool that such a file can name, and each pair is tested below', () => {
    expect([...FOLLOWS.values()].filter((model) => !OLD_TOOLS.has(model))).toEqual([]);
    expect(PAIRS.map(([tool, model]) => [tool, model])).toEqual([...FOLLOWS]);
  });
});

describe('a tool without an entry follows the older one', () => {
  for (const [tool, model, category] of PAIRS) {
    it(`${tool} follows ${model}`, () => {
      expect(ALL_TOOLS.find((t) => t.name === tool)?.category).toBe(category);
      expect(ALL_TOOLS.find((t) => t.name === model)?.category).toBe(category);
      expect(active(fakeSettings(['lab']))).toEqual(expect.arrayContaining([tool, model]));
      // In the categories, and an entry of its own wins.
      expect(active(withTools(category, { [model]: false }))).not.toContain(tool);
      expect(active(withTools(category, { [model]: false, [tool]: true }))).toContain(tool);
      expect(active(withTools(category, { [model]: true, [tool]: false }))).not.toContain(tool);
      // In a profile.
      const profiles = { p: { disable: [model] } };
      const plain = fakeSettings(['lab'], { profiles });
      expect(active(plain)).toContain(tool);
      expect(active(plain, 'p')).not.toContain(tool);
      // An entry in the categories does not lift what a profile takes away, except for link and get.
      expect(active(withTools(category, { [tool]: true }, { profiles }), 'p').includes(tool)).toBe(
        OWN_ENTRY.includes(tool),
      );
    });
  }

  it('says where the switch comes from in icloud_policy', () => {
    const settings = withTools(
      'mail',
      { icloud_mail_send: false },
      { profiles: { p: { disable: ['icloud_event_create'] } } },
    );
    expect(createPolicy(settings, 'p').summary()).toMatchObject({
      disabled: ['icloud_calendar_import', 'icloud_event_create'],
      disabledByOlderTool: [
        { tool: 'icloud_draft_send', follows: 'icloud_mail_send', in: 'categories' },
        { tool: 'icloud_calendar_import', follows: 'icloud_event_create', in: 'profile' },
      ],
    });
    expect(createPolicy(fakeSettings(['lab'])).summary().disabledByOlderTool).toEqual([]);
  });

  it('does not point at the link tool when it follows a disabled one', () => {
    const downloads = {} as never;
    const available = (settings: Settings) => linkAvailable(fakeContext(settings, { downloads }));
    expect(available(fakeSettings(['lab']))).toBe(true);
    expect(available(withTools('mail', { icloud_attachment_save: false }))).toBe(false);
  });

  it('follows ICLOUD_MCP_DISABLE, also when the file has an entry', () => {
    const env = { ICLOUD_MCP_DISABLE: 'icloud_mail_send,icloud_attachment_save' };
    const on = { icloud_draft_send: true, icloud_attachment_link: true };
    for (const settings of [fakeSettings(['lab']), withTools('mail', on)]) {
      expect(active(applyEnvTightening(settings, env, ALL_TOOLS))).not.toContain(
        'icloud_draft_send',
      );
    }
    expect(active(applyEnvTightening(withTools('mail', on), env, ALL_TOOLS))).toContain(
      'icloud_attachment_link',
    );
  });
});

describe('writing the entries out changes nothing that is active', () => {
  const variants: Array<Partial<SettingsInput>> = [
    {},
    ...PAIRS.map(([, model, category]) => ({
      categories: { [category]: { tools: { [model]: false } } } as never,
    })),
    { profiles: { p: { disable: PAIRS.map(([, model]) => model) } } },
    { profiles: { p: { disable: ['icloud_attachment_save', 'icloud_attachment_link'] } } },
    {
      categories: { mail: { tools: { icloud_attachment_get: true } } } as never,
      profiles: { p: { disable: ['icloud_attachment_save'] } },
    },
    {
      categories: { mail: { tools: { icloud_attachment_link: true } } } as never,
      profiles: { p: { disable: ['icloud_attachment_save'] } },
    },
    { toolPreset: 'drafts', profiles: { p: { disable: ['icloud_attachment_save'] } } },
  ];
  const yaml = (input: Partial<SettingsInput>) =>
    JSON.stringify({
      version: 1,
      readOnly: false,
      accounts: { lab: { appleId: 'lab@icloud.com', password: { source: 'keyring' } } },
      profiles: { p: {} },
      ...input,
    });

  it('config sync and a rendered file keep the tools of the server and of a profile', () => {
    for (const input of variants) {
      const before = parseSettingsText(yaml(input));
      const synced = syncSettingsDocument(yaml(input), ALL_TOOLS);
      const rendered = renderSettingsDocument(before, ALL_TOOLS);
      for (const after of [parseSettingsText(synced.text), parseSettingsText(rendered)]) {
        const what = JSON.stringify(input);
        expect(active(after), what).toEqual(active(before));
        expect(active(after, 'p'), what).toEqual(active(before, 'p'));
      }
      expect(syncSettingsDocument(synced.text, ALL_TOOLS).added).toEqual([]);
    }
  });

  it('sync writes a follower as off and adds link and get to the list of a profile', () => {
    const { text, added } = syncSettingsDocument(
      yaml({
        categories: { mail: { tools: { icloud_mail_send: false } } } as never,
        profiles: { p: { disable: ['icloud_attachment_save'] } },
      }),
      ALL_TOOLS,
    );
    const after = parseSettingsText(text);
    expect(after.categories.mail!.tools).toMatchObject({
      icloud_draft_send: 'off',
      icloud_attachment_link: 'allow',
      icloud_attachment_get: 'allow',
    });
    expect(after.profiles.p!.disable).toEqual(['icloud_attachment_save', ...OWN_ENTRY]);
    for (const tool of OWN_ENTRY) expect(added).toContain(`profiles.p.disable: ${tool}`);
  });
});

describe('the command line shows it', () => {
  let tmp: ReturnType<typeof tempDir>;
  beforeEach(() => {
    tmp = tempDir();
  });
  afterEach(() => tmp.cleanup());

  it('in tools and doctor', async () => {
    const settings = withTools('mail', { icloud_mail_send: false });
    const states = computeToolStates(settings, ALL_TOOLS);
    expect(states.filter((t) => t.active).map((t) => t.name)).toEqual(active(settings));
    expect(states.find((t) => t.name === 'icloud_draft_send')).toMatchObject({
      active: false,
      reason: 'older-tool',
      follows: 'icloud_mail_send',
    });
    const cli = testCli({ configPath: tmp.file('config.yaml'), home: tmp.dir, catalog: ALL_TOOLS });
    expect(renderToolStates(states, settings, cli.ctx.color)).toContain(
      'off (follows icloud_mail_send, which is disabled)',
    );
    writeFileSync(
      tmp.file('config.yaml'),
      JSON.stringify({
        version: 1,
        categories: { mail: { tools: { icloud_mail_send: false } } },
        profiles: { phone: { disable: ['icloud_event_create'] } },
      }),
      { mode: 0o600 },
    );
    await runDoctor([], cli.ctx);
    expect(cli.out()).toMatch(
      /off in categories without an entry.*icloud_draft_send \(icloud_mail_send\)/,
    );
    expect(cli.out()).toMatch(
      /off in profile phone without an entry.*icloud_calendar_import \(icloud_event_create\)/,
    );
  });
});
