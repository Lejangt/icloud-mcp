import type { ToolSwitch } from './types.js';

/*
 * Tools that came later than an older tool with the same effect. A settings
 * file or a profile written before them switches the older one off and
 * cannot name the new one, so the new one follows the switch of its model
 * until it has an entry of its own. Otherwise an update alone would give a
 * client back what the user took away: sending with icloud_draft_send where
 * icloud_mail_send is off, or reading mail with icloud_thread_get where
 * icloud_message_get is off. The same holds for a model that asks: the new
 * tool then asks as well. A model is always one of the older tools, never a
 * follower itself.
 */

export const FOLLOWS: ReadonlyMap<string, string> = new Map([
  ['icloud_draft_send', 'icloud_mail_send'],
  ['icloud_calendar_import', 'icloud_event_create'],
  ['icloud_event_attachment_add', 'icloud_event_update'],
  ['icloud_event_attachment_remove', 'icloud_event_update'],
  ['icloud_contact_import', 'icloud_contact_create'],
  ['icloud_contact_photo_set', 'icloud_contact_update'],
  ['icloud_message_junk', 'icloud_message_move'],
  ['icloud_mailbox_mark_read', 'icloud_message_flag'],
  ['icloud_attachment_link', 'icloud_attachment_save'],
  ['icloud_attachment_get', 'icloud_attachment_save'],
  ['icloud_thread_get', 'icloud_message_get'],
  ['icloud_event_search', 'icloud_event_list'],
  ['icloud_invitation_list', 'icloud_event_list'],
  ['icloud_calendar_export', 'icloud_event_list'],
  ['icloud_calendar_changes', 'icloud_event_list'],
  ['icloud_event_attachment_get', 'icloud_event_get'],
  ['icloud_free_slots', 'icloud_freebusy'],
  ['icloud_contact_export', 'icloud_contact_list'],
  ['icloud_contact_birthdays', 'icloud_contact_list'],
  ['icloud_contact_duplicates', 'icloud_contact_list'],
  ['icloud_contact_changes', 'icloud_contact_list'],
  ['icloud_contact_photo_get', 'icloud_contact_get'],
]);

/**
 * Followers whose entry under `categories` also counts for a profile and
 * for ICLOUD_MCP_DISABLE. A link or the content in the result is the way to
 * a file where saving one on the server is of no use, so "save off, link or
 * get on" must be possible there. A profile has no way to say "on": for every other follower its ban
 * of the model holds whatever the categories say.
 */
const OWN_ENTRY_WINS: ReadonlySet<string> = new Set([
  'icloud_attachment_link',
  'icloud_attachment_get',
]);

/** A tool without an own entry that is off because its model is. */
export interface Follower {
  tool: string;
  /** The older tool whose switch applies. */
  follows: string;
}

type Entries = Readonly<Record<string, ToolSwitch>>;
type Switches = Readonly<Record<string, { tools: Entries }>>;

export function isOff(entry: ToolSwitch | undefined): boolean {
  return entry === false || entry === 'off';
}

/** The entry of the model of `tool`, undefined when `tool` has an entry of its own. */
function modelEntry(
  tools: Entries | undefined,
  tool: string,
): { model: string; entry: ToolSwitch } | undefined {
  if (tools === undefined || Object.hasOwn(tools, tool)) return undefined;
  const model = FOLLOWS.get(tool);
  return model !== undefined && Object.hasOwn(tools, model)
    ? { model, entry: tools[model]! }
    : undefined;
}

/** The model of `tool` when it is switched off there and `tool` has no own entry. */
export function modelOff(tools: Entries | undefined, tool: string): string | undefined {
  const found = modelEntry(tools, tool);
  return found !== undefined && isOff(found.entry) ? found.model : undefined;
}

/** The model of `tool` when its entry is `ask` and `tool` has no own entry. */
export function modelAsks(tools: Entries | undefined, tool: string): string | undefined {
  const found = modelEntry(tools, tool);
  return found?.entry === 'ask' ? found.model : undefined;
}

/** Every follower that is off through `categories`. */
export function followersOff(categories: Switches): Follower[] {
  return [...FOLLOWS.keys()].flatMap((tool) =>
    Object.values(categories).flatMap((c) => {
      const follows = modelOff(c.tools, tool);
      return follows === undefined ? [] : [{ tool, follows }];
    }),
  );
}

/**
 * The followers a list of disabled tools (a profile, ICLOUD_MCP_DISABLE)
 * switches off without naming them.
 */
export function followersOfList(disable: readonly string[], categories: Switches): Follower[] {
  const listed = new Set(disable);
  const hasEntry = (tool: string) =>
    Object.values(categories).some((c) => Object.hasOwn(c.tools, tool));
  return [...FOLLOWS].flatMap(([tool, follows]) =>
    listed.has(follows) && !listed.has(tool) && !(OWN_ENTRY_WINS.has(tool) && hasEntry(tool))
      ? [{ tool, follows }]
      : [],
  );
}

/**
 * The followers of a list of tools that ask (`ask` of a profile). An entry
 * under `categories` never lifts the question, also not for OWN_ENTRY_WINS.
 */
export function followersOfAsk(ask: readonly string[]): string[] {
  const listed = new Set(ask);
  return [...FOLLOWS].flatMap(([tool, follows]) => (listed.has(follows) ? [tool] : []));
}

/**
 * The followers that a profile with this list would switch back on once
 * `categories` gets an entry for each of `added`: writing the entries out
 * has to add these to the list, so it never changes what is active.
 */
export function followersToList(
  disable: readonly string[],
  categories: Switches,
  added: ReadonlySet<string>,
): string[] {
  return followersOfList(disable, categories)
    .map((f) => f.tool)
    .filter((tool) => OWN_ENTRY_WINS.has(tool) && added.has(tool));
}
