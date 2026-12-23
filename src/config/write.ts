import { randomBytes } from 'node:crypto';
import { chmod, mkdir, open, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { Document, isMap, isScalar, isSeq, parseDocument, Scalar, visit, YAMLMap } from 'yaml';
import type { Node, Pair } from 'yaml';
import { ConfigError } from '../icloud/errors.js';
import { CATEGORIES } from '../server/registry.js';
import { followersToList } from './follows.js';
import { presetEntry, toolSwitch } from './levels.js';
import { allowedByPreset, presetOf, type ToolPreset } from './preset.js';
import {
  accessLetter,
  accountSchema,
  type AccountSettingsInput,
  type CatalogEntry,
  formatIssues,
} from './schema.js';
import {
  type AccountSettings,
  type Settings,
  TOOL_LEVELS,
  type ToolLevel,
  type ToolSwitch,
} from './types.js';

/** Where editors with the YAML language server find the JSON Schema of the settings file. */
export const SETTINGS_SCHEMA_URL =
  'https://raw.githubusercontent.com/Lejangt/icloud-mcp/main/config.schema.json';

const TO_STRING = { lineWidth: 0, indent: 2 } as const;

/**
 * Writes the settings file atomically (temp file in the same directory,
 * fsync, rename) with mode 0600. Missing parent directories are created with
 * mode 0700. Existing directories are left alone because the path may be
 * user chosen (for example a shared directory with its own permissions).
 */
export async function writeSettingsFile(filePath: string, text: string): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${path.basename(filePath)}.${randomBytes(6).toString('hex')}.tmp`);
  const handle = await open(tmp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(text, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (process.platform !== 'win32') await chmod(tmp, 0o600);
    await rename(tmp, filePath);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

/** A node for `value` with every list of scalars in flow style (`['*']`), as in the docs. */
function node(doc: Document, value: unknown): Node {
  const created = doc.createNode(value) as Node;
  visit(created, {
    Seq(_key, seq) {
      if (seq.items.every((item) => isScalar(item))) seq.flow = true;
    },
  });
  return created;
}

/** Sets a key with node key and value so comments can be attached to both. */
function put(doc: Document, map: YAMLMap, key: string, value: unknown): void {
  map.add(doc.createPair(key, value), true);
}

function findPair(map: YAMLMap, key: string): Pair<unknown, unknown> | undefined {
  return map.items.find((item) => {
    const k = item.key;
    return (isScalar(k) ? k.value : k) === key;
  }) as Pair<unknown, unknown> | undefined;
}

function keyNode(pair: Pair<unknown, unknown> | undefined): Scalar | undefined {
  return pair && isScalar(pair.key) ? pair.key : undefined;
}

function valueNode(pair: Pair<unknown, unknown> | undefined): Scalar | undefined {
  return pair && isScalar(pair.value) ? pair.value : undefined;
}

function commentBefore(map: YAMLMap, key: string, comment: string, spaceBefore = true): void {
  const k = keyNode(findPair(map, key));
  if (!k) return;
  k.commentBefore = comment
    .split('\n')
    .map((line) => (line ? ` ${line}` : ''))
    .join('\n');
  if (spaceBefore) k.spaceBefore = true;
}

/** Comment at the end of the line of `key`: on a scalar or flow value, else on the key. */
function inlineComment(map: YAMLMap, key: string, comment: string): void {
  const pair = findPair(map, key);
  if (!pair) return;
  const value = pair.value;
  if (isScalar(value) || (isSeq(value) && value.flow) || (isMap(value) && value.flow)) {
    (value as Node).comment = ` ${comment}`;
  } else {
    commentBefore(map, key, comment, false);
  }
}

function childMap(map: YAMLMap, key: string): YAMLMap | undefined {
  const value = findPair(map, key)?.value;
  return isMap(value) ? value : undefined;
}

function toolComment(tool: CatalogEntry, entry: unknown): string {
  // The one case where a file is written with `true`, see presetEntry.
  const note = entry === true && presetEntry(tool) === true;
  return `[${accessLetter(tool.access)}] ${tool.title}${note ? ' (true: allow, but ask for files from attachments.uploadDirs)' : ''}`;
}

function categoryComment(id: string): string {
  const info = CATEGORIES.find((c) => c.id === id);
  return info ? `${info.title}: ${info.description}` : id;
}

function accountToPlain(account: AccountSettings): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (account.description !== undefined) out.description = account.description;
  out.appleId = account.appleId;
  out.password = JSON.parse(JSON.stringify(account.password)) as unknown;
  out.readOnly = account.readOnly;
  out.calendars = { read: [...account.calendars.read], write: [...account.calendars.write] };
  out.mailboxes = { read: [...account.mailboxes.read], write: [...account.mailboxes.write] };
  const mail: Record<string, unknown> = {};
  if (account.mail.address !== undefined) mail.address = account.mail.address;
  if (account.mail.senders !== undefined) mail.senders = [...account.mail.senders];
  mail.recipients = [...account.mail.recipients];
  mail.saveToSent = account.mail.saveToSent;
  if (account.mail.imapUser !== undefined) mail.imapUser = account.mail.imapUser;
  out.mail = mail;
  out.timeoutSeconds = account.timeoutSeconds;
  if (account.endpoints !== undefined) {
    out.endpoints = JSON.parse(JSON.stringify(account.endpoints)) as unknown;
  }
  return out;
}

function commentAccount(map: YAMLMap): void {
  inlineComment(map, 'appleId', 'Apple ID, used for CalDAV and CardDAV');
  commentBefore(
    map,
    'password',
    'Where the app-specific password lives (appleid.apple.com > Sign-In and Security >\n' +
      'App-Specific Passwords). Never the password itself, never the Apple ID password.',
    false,
  );
  inlineComment(map, 'readOnly', 'per account, can only tighten the global value');
  inlineComment(map, 'timeoutSeconds', 'per request');
  const calendars = childMap(map, 'calendars');
  if (calendars) inlineComment(calendars, 'read', 'display names or calendar ids, glob patterns');
  const mailboxes = childMap(map, 'mailboxes');
  if (mailboxes) inlineComment(mailboxes, 'read', 'mailbox paths, glob patterns');
  const mail = childMap(map, 'mail');
  if (mail) {
    inlineComment(
      mail,
      'address',
      'iCloud Mail address, default appleId for icloud.com, me.com, mac.com',
    );
    inlineComment(mail, 'senders', 'allowed From addresses, default [address]');
    inlineComment(
      mail,
      'recipients',
      "allowed recipients of outbound mail, for example ['*@example.com']",
    );
    inlineComment(mail, 'saveToSent', 'append a copy of sent mail to the Sent mailbox');
  }
}

/**
 * The entry a tool gets when the file does not name it yet: `off` for what
 * a missing entry leaves off (OFF_WITHOUT_ENTRY, a model that is off in
 * `tools`, the entries the file had) and for what the preset of the file
 * does not allow, else the level of its model or its own preset. Never less
 * strict than the missing entry was.
 */
function missingSwitch(
  tool: CatalogEntry,
  preset: ToolPreset | undefined,
  tools: Readonly<Record<string, ToolSwitch>> | undefined,
): ToolSwitch {
  const state = toolSwitch(tools, tool.name);
  if (!state.on || !allowedByPreset(preset, tool)) return 'off';
  return state.level ?? presetEntry(tool);
}

/** Builds the categories map for every known category and tool. */
function buildCategories(
  doc: Document,
  settings: Pick<Settings, 'categories' | 'toolPreset'>,
  catalog: readonly CatalogEntry[],
): YAMLMap {
  const categories = new YAMLMap();
  let first = true;
  for (const category of CATEGORIES) {
    const current = settings.categories[category.id];
    const tools = new YAMLMap();
    const known = catalog.filter((t) => t.category === category.id);
    for (const tool of known) {
      const value =
        current?.tools[tool.name] ?? missingSwitch(tool, settings.toolPreset, current?.tools);
      put(doc, tools, tool.name, value);
      inlineComment(tools, tool.name, toolComment(tool, value));
    }
    // Keep entries the catalog does not know so nothing a user wrote is lost.
    for (const [name, value] of Object.entries(current?.tools ?? {})) {
      if (!known.some((t) => t.name === name)) put(doc, tools, name, value);
    }
    const entry = new YAMLMap();
    put(doc, entry, 'enabled', current?.enabled ?? true);
    put(doc, entry, 'tools', tools.items.length > 0 ? tools : doc.createNode({}));
    put(doc, categories, category.id, entry);
    commentBefore(categories, category.id, categoryComment(category.id), !first);
    first = false;
  }
  return categories;
}

function plainSection<T extends object>(value: T): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}

/**
 * Renders a complete, commented settings file. `catalog` lists every tool so
 * the file shows all categories and tools with their access level. A tool
 * the settings do not name gets the level it has without an entry
 * (missingSwitch), so writing it out switches nothing on.
 */
export function renderSettingsDocument(
  settings: Settings,
  catalog: readonly CatalogEntry[],
): string {
  const doc = new Document({});
  const root = doc.contents as YAMLMap;
  doc.commentBefore =
    ` yaml-language-server: $schema=${SETTINGS_SCHEMA_URL}\n` +
    ' Settings for icloud-mcp. Unknown keys are an error. This file never holds a password.\n' +
    ' Environment variables can only tighten these settings:\n' +
    ' ICLOUD_MCP_READ_ONLY=1 and ICLOUD_MCP_DISABLE=category,tool_name.';

  put(doc, root, 'version', 1);
  put(doc, root, 'readOnly', settings.readOnly);
  if (settings.toolPreset !== undefined) put(doc, root, 'toolPreset', settings.toolPreset);
  put(doc, root, 'confirmChanges', settings.confirmChanges);
  put(doc, root, 'confirmDestructive', settings.confirmDestructive);
  commentBefore(root, 'readOnly', 'Global safety switches.');
  inlineComment(root, 'readOnly', 'true: only read tools exist. Set to false to allow changes.');
  if (settings.toolPreset !== undefined) {
    inlineComment(
      root,
      'toolPreset',
      'drafts: only read tools and the mail draft tools can be active, whatever the switches say',
    );
  }
  commentBefore(
    root,
    'confirmChanges',
    'For tools below that are true or missing. ask and allow of a tool go before these switches.\n' +
      'always: refuse when nobody can be asked | auto: ask when the MCP client can, else run | never',
    false,
  );
  inlineComment(root, 'confirmChanges', 'changes that delete and send nothing');
  inlineComment(
    root,
    'confirmDestructive',
    'deletions, safety.outbound.confirm: mail and invitations',
  );

  if (settings.defaultAccount !== undefined) {
    put(doc, root, 'defaultAccount', settings.defaultAccount);
    commentBefore(root, 'defaultAccount', 'Account used when a tool call names no account.');
  }

  const accounts = new YAMLMap();
  for (const [alias, account] of Object.entries(settings.accounts)) {
    const map = node(doc, accountToPlain(account)) as YAMLMap;
    commentAccount(map);
    put(doc, accounts, alias, map);
  }
  put(doc, root, 'accounts', accounts.items.length > 0 ? accounts : doc.createNode({}));
  commentBefore(
    root,
    'accounts',
    'iCloud accounts. The alias (key) is what tools accept as `account`.\n' +
      'calendars, mailboxes and mail.recipients take glob patterns: * within a path element,\n' +
      '** across /, ? one character, case insensitive.',
  );

  const attachments = node(doc, plainSection(settings.attachments)) as YAMLMap;
  inlineComment(attachments, 'uploadDirs', 'empty: outbound attachments are refused');
  inlineComment(
    attachments,
    'keepDangerousExtensions',
    'false: exe, js, ps1 and similar get .blocked',
  );
  put(doc, root, 'attachments', attachments);
  commentBefore(root, 'attachments', 'Where attachments are saved and may be read from.');

  const safety = node(doc, plainSection(settings.safety)) as YAMLMap;
  const outbound = childMap(safety, 'outbound');
  if (outbound) {
    inlineComment(outbound, 'confirm', 'always | auto | never, for mail and invitations');
    inlineComment(
      outbound,
      'confirmAfterUntrustedContent',
      'a session that received third party content must ask',
    );
  }
  put(doc, root, 'safety', safety);
  commentBefore(
    root,
    'safety',
    'Defenses against instructions hidden in mail and calendar content.',
  );

  const audit = node(doc, plainSection(settings.audit)) as YAMLMap;
  inlineComment(audit, 'level', 'all | changes');
  put(doc, root, 'audit', audit);
  commentBefore(
    root,
    'audit',
    'JSONL audit log, default path: audit.jsonl next to this file. Never holds bodies or secrets.',
  );

  const limits = node(doc, plainSection(settings.limits)) as YAMLMap;
  inlineComment(limits, 'maxOutputChars', 'longer tool output is truncated with a note');
  put(doc, root, 'limits', limits);
  commentBefore(root, 'limits', 'Output and response size limits.');

  const http = node(doc, plainSection(settings.http)) as YAMLMap;
  inlineComment(
    http,
    'allowedHosts',
    'extra Host header values, bind address and localhost are always allowed',
  );
  inlineComment(
    http,
    'allowedOrigins',
    'browser origins, empty: requests with an Origin header are refused',
  );
  put(doc, root, 'http', http);
  commentBefore(
    root,
    'http',
    'Streamable HTTP transport (icloud-mcp http serve). Tokens are stored as sha256 hashes only.',
  );

  // The file names every tool below, a profile must not lose a follower through that.
  const written = new Set(catalog.map((t) => t.name));
  const profiles = Object.fromEntries(
    Object.entries(settings.profiles).map(([name, profile]) => {
      const more = followersToList(profile.disable ?? [], settings.categories, written);
      return [
        name,
        more.length > 0 ? { ...profile, disable: [...(profile.disable ?? []), ...more] } : profile,
      ];
    }),
  );
  put(doc, root, 'profiles', node(doc, plainSection(profiles)));
  commentBefore(
    root,
    'profiles',
    'Restrictions per HTTP token: readOnly, accounts, disable, ask (tools or categories that always\n' +
      'ask), confirmChanges, confirmDestructive, outboundConfirm.\n' +
      'A profile can only tighten the settings above. The name "default" means no restriction.',
  );

  put(doc, root, 'categories', buildCategories(doc, settings, catalog));
  commentBefore(
    root,
    'categories',
    'Every tool is off, ask (you confirm every call) or allow (no question). true: on with the preset\n' +
      'of the tool. Sharing and publishing a calendar always ask. Change them here or with\n' +
      'icloud-mcp tools set <tool or category> off|ask|allow.\n' +
      'Access: [R] read, [W] write, [D] destructive or outbound.',
  );

  return doc.toString(TO_STRING);
}

function parseExisting(text: string): Document.Parsed {
  const doc = parseDocument(text, { uniqueKeys: true, merge: false });
  if (doc.errors.length > 0) {
    throw new ConfigError(
      `settings file is not valid YAML: ${doc.errors[0]!.message.split('\n')[0]}`,
    );
  }
  if (!isMap(doc.contents)) {
    throw new ConfigError('settings file must contain a mapping at the top level');
  }
  return doc;
}

function ensureBlockMap(doc: Document, parent: YAMLMap, key: string): YAMLMap {
  const pair = findPair(parent, key);
  if (pair && isMap(pair.value)) {
    pair.value.flow = false;
    return pair.value;
  }
  if (pair && pair.value !== null && !(isScalar(pair.value) && pair.value.value === null)) {
    throw new ConfigError(`"${key}" must be a mapping`);
  }
  const map = doc.createNode({}) as YAMLMap;
  map.flow = false;
  if (pair) pair.value = map;
  else put(doc, parent, key, map);
  return map;
}

type Switches = Record<string, { tools: Record<string, ToolSwitch> }>;

/** The tool entries of a `categories` mapping, entries that are no switch left out. */
function switchesOf(categories: unknown): Switches {
  const out: Switches = {};
  for (const pair of isMap(categories) ? categories.items : []) {
    const tools: Record<string, ToolSwitch> = {};
    const map = isMap(pair.value) ? findPair(pair.value, 'tools')?.value : undefined;
    for (const item of isMap(map) ? map.items : []) {
      const value = isScalar(item.value) ? item.value.value : undefined;
      const known = typeof value === 'boolean' || TOOL_LEVELS.some((l) => l === value);
      if (isScalar(item.key) && known) tools[String(item.key.value)] = value as ToolSwitch;
    }
    if (isScalar(pair.key)) out[String(pair.key.value)] = { tools };
  }
  return out;
}

/** Adds the followers a profile would get back through entries for `written` (followersToList). */
function keepProfileBans(root: YAMLMap, doc: Document, before: Switches, written: Set<string>) {
  const added: string[] = [];
  const profiles = findPair(root, 'profiles')?.value;
  for (const pair of isMap(profiles) ? profiles.items : []) {
    const list = isMap(pair.value) ? findPair(pair.value, 'disable')?.value : undefined;
    if (!isSeq(list)) continue;
    const names = list.items.map((i) => (isScalar(i) ? String(i.value) : ''));
    for (const tool of followersToList(names, before, written)) {
      list.add(doc.createNode(tool));
      const name = isScalar(pair.key) ? String(pair.key.value) : '';
      added.push(`profiles.${name}.disable: ${tool}`);
    }
  }
  return added;
}

export interface SyncResult {
  text: string;
  /** Added entries as `category`, `category.tool` or `profiles.<name>.disable: tool`. */
  added: string[];
}

/**
 * Adds categories and tools from `catalog` that the file does not list yet.
 * Existing values, order and comments stay untouched. New tools are added
 * with their preset, or as `off` where a missing entry means off, so a sync
 * switches nothing on and lifts no question (missingSwitch). Where a tool
 * is off in a profile only until it has an entry, it is added to the list
 * of the profile.
 */
export function syncSettingsDocument(
  existingYamlText: string,
  catalog: readonly CatalogEntry[],
): SyncResult {
  const doc = parseExisting(existingYamlText);
  const root = doc.contents as YAMLMap;
  const presetNode = findPair(root, 'toolPreset')?.value;
  const preset = presetOf(isScalar(presetNode) ? presetNode.value : undefined);
  const added: string[] = [];
  const before = switchesOf(findPair(root, 'categories')?.value);
  const newTools = new Set<string>();
  const hadCategories = findPair(root, 'categories') !== undefined;
  const categories = ensureBlockMap(doc, root, 'categories');
  if (!hadCategories) {
    commentBefore(root, 'categories', 'Tool switches. [R] read, [W] write, [D] destructive.');
  }
  for (const category of CATEGORIES) {
    let entry = findPair(categories, category.id)?.value;
    if (!isMap(entry)) {
      if (entry !== undefined && entry !== null && !(isScalar(entry) && entry.value === null)) {
        throw new ConfigError(`categories.${category.id} must be a mapping`);
      }
      const fresh = doc.createNode({ enabled: true }) as YAMLMap;
      const pair = findPair(categories, category.id);
      if (pair) pair.value = fresh;
      else put(doc, categories, category.id, fresh);
      commentBefore(
        categories,
        category.id,
        categoryComment(category.id),
        categories.items.length > 1,
      );
      added.push(category.id);
      entry = fresh;
    }
    const entryMap = entry as YAMLMap;
    entryMap.flow = false;
    const tools = ensureBlockMap(doc, entryMap, 'tools');
    for (const tool of catalog.filter((t) => t.category === category.id)) {
      if (findPair(tools, tool.name)) continue;
      const value = missingSwitch(tool, preset, before[category.id]?.tools);
      put(doc, tools, tool.name, value);
      inlineComment(tools, tool.name, toolComment(tool, value));
      added.push(`${category.id}.${tool.name}`);
      newTools.add(tool.name);
    }
  }
  added.push(...keepProfileBans(root, doc, before, newTools));
  return { text: doc.toString(TO_STRING), added };
}

/**
 * Sets the level of tools and keeps the rest of the file. Tools the user did
 * not name one by one (`byCategory`) must not come back in a profile that
 * switched them off through an older tool, so its list gets them.
 */
export function setToolLevelsInDocument(
  existingYamlText: string,
  tools: readonly CatalogEntry[],
  level: ToolLevel,
  byCategory: boolean,
): string {
  const doc = parseExisting(existingYamlText);
  const root = doc.contents as YAMLMap;
  const before = switchesOf(findPair(root, 'categories')?.value);
  const categories = ensureBlockMap(doc, root, 'categories');
  for (const tool of tools) {
    const entry = ensureBlockMap(doc, categories, tool.category);
    const map = ensureBlockMap(doc, entry, 'tools');
    const value = valueNode(findPair(map, tool.name));
    if (value) {
      // A comment of the user stays, one this module wrote follows the value.
      const own = value.comment === ` ${toolComment(tool, value.value)}`;
      value.value = level;
      // A scalar keeps its source text and would be written as before.
      delete value.source;
      if (own) inlineComment(map, tool.name, toolComment(tool, level));
    } else {
      put(doc, map, tool.name, level);
      inlineComment(map, tool.name, toolComment(tool, level));
    }
  }
  if (byCategory) keepProfileBans(root, doc, before, new Set(tools.map((t) => t.name)));
  return doc.toString(TO_STRING);
}

/*
 * Updates `map` in place so that it holds `value`: scalars are changed in
 * place (keeping their comments), nested maps are merged recursively, keys
 * that are not in `value` are removed.
 */
function mergeInto(doc: Document, map: YAMLMap, value: Record<string, unknown>): void {
  for (const item of [...map.items]) {
    const key = isScalar(item.key) ? item.key.value : item.key;
    if (typeof key !== 'string' || !(key in value)) map.delete(item.key);
  }
  for (const [key, next] of Object.entries(value)) {
    const pair = findPair(map, key);
    const isPlainObject = typeof next === 'object' && next !== null && !Array.isArray(next);
    if (pair && isPlainObject && isMap(pair.value)) {
      mergeInto(doc, pair.value, next as Record<string, unknown>);
    } else if (pair && !isPlainObject && !Array.isArray(next) && isScalar(pair.value)) {
      pair.value.value = next;
    } else if (pair) {
      pair.value = node(doc, next);
    } else {
      put(doc, map, key, node(doc, next));
    }
  }
}

/**
 * Adds an account or replaces the values of an existing one. The account is
 * validated first. Comments on keys that keep existing stay in place.
 */
export function upsertAccountInDocument(
  existingYamlText: string,
  alias: string,
  account: AccountSettingsInput,
): string {
  const parsed = accountSchema.safeParse(account);
  if (!parsed.success) {
    throw new ConfigError(`account "${alias}" is invalid:\n${formatIssues(parsed.error)}`);
  }
  const doc = parseExisting(existingYamlText);
  const root = doc.contents as YAMLMap;
  const accounts = ensureBlockMap(doc, root, 'accounts');
  const plain = accountToPlain(parsed.data);
  const existing = findPair(accounts, alias);
  if (existing && isMap(existing.value)) {
    mergeInto(doc, existing.value, plain);
  } else {
    const map = node(doc, plain) as YAMLMap;
    commentAccount(map);
    put(doc, accounts, alias, map);
  }
  return doc.toString(TO_STRING);
}

/** Removes an account. When it was the default account, defaultAccount is removed too. */
export function removeAccountFromDocument(existingYamlText: string, alias: string): string {
  const doc = parseExisting(existingYamlText);
  const root = doc.contents as YAMLMap;
  const accounts = findPair(root, 'accounts')?.value;
  if (!isMap(accounts) || !findPair(accounts, alias)) {
    throw new ConfigError(`account "${alias}" is not defined`);
  }
  accounts.delete(alias);
  const defaultAccount = valueNode(findPair(root, 'defaultAccount'));
  if (defaultAccount?.value === alias) root.delete('defaultAccount');
  return doc.toString(TO_STRING);
}

/** Sets or (with undefined) removes defaultAccount. The alias must exist. */
export function setDefaultAccountInDocument(
  existingYamlText: string,
  alias: string | undefined,
): string {
  const doc = parseExisting(existingYamlText);
  const root = doc.contents as YAMLMap;
  if (alias === undefined) {
    root.delete('defaultAccount');
    return doc.toString(TO_STRING);
  }
  const accounts = findPair(root, 'accounts')?.value;
  if (!isMap(accounts) || !findPair(accounts, alias)) {
    throw new ConfigError(`account "${alias}" is not defined`);
  }
  const pair = findPair(root, 'defaultAccount');
  const value = valueNode(pair);
  if (value) value.value = alias;
  else put(doc, root, 'defaultAccount', alias);
  return doc.toString(TO_STRING);
}

/** What the settings file keeps of an HTTP token: its hash, never the token. */
export interface HttpTokenEntry {
  hash: string;
  profile?: string;
  expires?: string;
}

/**
 * Adds an HTTP token under http.tokens. An existing name is an error, so a
 * token is never replaced by accident (a replaced hash would lock out the
 * client that holds the old token without a word).
 */
export function addHttpTokenToDocument(
  existingYamlText: string,
  name: string,
  entry: HttpTokenEntry,
): string {
  if (!/^sha256:[0-9a-f]{64}$/.test(entry.hash)) {
    throw new ConfigError('an HTTP token is stored as sha256:<64 hex digits>');
  }
  const doc = parseExisting(existingYamlText);
  const root = doc.contents as YAMLMap;
  const http = ensureBlockMap(doc, root, 'http');
  const tokens = ensureBlockMap(doc, http, 'tokens');
  if (findPair(tokens, name)) throw new ConfigError(`token "${name}" already exists`);
  const plain: Record<string, unknown> = { hash: entry.hash };
  if (entry.profile !== undefined) plain.profile = entry.profile;
  if (entry.expires !== undefined) plain.expires = entry.expires;
  put(doc, tokens, name, node(doc, plain));
  return doc.toString(TO_STRING);
}

/** Removes an HTTP token. A missing name is an error. */
export function removeHttpTokenFromDocument(existingYamlText: string, name: string): string {
  const doc = parseExisting(existingYamlText);
  const root = doc.contents as YAMLMap;
  const http = findPair(root, 'http')?.value;
  const tokens = isMap(http) ? findPair(http, 'tokens')?.value : undefined;
  if (!isMap(tokens) || !findPair(tokens, name)) {
    throw new ConfigError(`token "${name}" is not defined`);
  }
  tokens.delete(name);
  return doc.toString(TO_STRING);
}
