import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import pc from 'picocolors';
import type { CatalogEntry } from '../../src/config/schema.js';
import type { Settings } from '../../src/config/types.js';
import { createAccountRegistry, type AccountRegistryOptions } from '../../src/icloud/accounts.js';
import type { CliContext } from '../../src/cli/context.js';
import type { KeyringOps } from '../../src/cli/keyring.js';
import type { MailSender, MailStore } from '../../src/icloud/types.js';
import type { Prompter, Spinner } from '../../src/cli/prompts.js';

export const TEST_CATALOG: CatalogEntry[] = [
  { name: 'icloud_accounts_list', category: 'core', access: 'read', title: 'List iCloud accounts' },
  { name: 'icloud_mailbox_list', category: 'mail', access: 'read', title: 'List mailboxes' },
  { name: 'icloud_message_flag', category: 'mail', access: 'write', title: 'Flag messages' },
  {
    name: 'icloud_message_delete',
    category: 'mail',
    access: 'destructive',
    title: 'Permanently delete messages',
  },
];

export interface FakeKeyring extends KeyringOps {
  entries: Map<string, string>;
  isAvailable: boolean;
}

export function fakeKeyring(available = true): FakeKeyring {
  const entries = new Map<string, string>();
  return {
    entries,
    isAvailable: available,
    async available() {
      return this.isAvailable;
    },
    async set(service, account, value) {
      entries.set(`${service}/${account}`, value);
    },
    async delete(service, account) {
      return entries.delete(`${service}/${account}`);
    },
  };
}

/** Prompter that answers from a queue and fails on any unexpected prompt. */
export function scriptedPrompter(answers: unknown[]): Prompter & { messages: string[] } {
  const messages: string[] = [];
  const next = (kind: string, message: string) => {
    messages.push(`${kind}: ${message}`);
    if (answers.length === 0) throw new Error(`unexpected prompt (${kind}): ${message}`);
    return answers.shift();
  };
  const spinner = (): Spinner => ({
    start: (m) => messages.push(`spin: ${m}`),
    stop: (m) => messages.push(`spin ok: ${m}`),
    error: (m) => messages.push(`spin error: ${m}`),
  });
  return {
    messages,
    intro: (m) => messages.push(`intro: ${m}`),
    outro: (m) => messages.push(`outro: ${m}`),
    note: (m, t) => messages.push(`note ${t ?? ''}: ${m}`),
    info: (m) => messages.push(`info: ${m}`),
    success: (m) => messages.push(`success: ${m}`),
    warn: (m) => messages.push(`warn: ${m}`),
    error: (m) => messages.push(`error: ${m}`),
    step: (m) => messages.push(`step: ${m}`),
    text: async (o) => String(next('text', o.message)),
    password: async (o) => String(next('password', o.message)),
    select: async <T>(o: { message: string }) => next('select', o.message) as T,
    confirm: async (o) => Boolean(next('confirm', o.message)),
    spinner,
  };
}

export interface TestCli {
  ctx: CliContext;
  out(): string;
  err(): string;
  keyring: FakeKeyring;
  prompter: ReturnType<typeof scriptedPrompter>;
}

export function testCli(
  options: {
    configPath?: string;
    env?: NodeJS.ProcessEnv;
    interactive?: boolean;
    answers?: unknown[];
    stdin?: string | (Readable & { isTTY?: boolean });
    catalog?: readonly CatalogEntry[];
    keyring?: FakeKeyring;
    platform?: NodeJS.Platform;
    home?: string;
    createAccounts?: CliContext['createAccounts'];
    launcher?: CliContext['launcher'];
  } = {},
): TestCli {
  let out = '';
  let err = '';
  const keyring = options.keyring ?? fakeKeyring();
  const prompter = scriptedPrompter(options.answers ?? []);
  const stdin =
    typeof options.stdin === 'string'
      ? Readable.from([Buffer.from(options.stdin)])
      : (options.stdin ?? Readable.from([]));
  const ctx: CliContext = {
    env: options.env ?? {},
    platform: options.platform ?? 'linux',
    home: options.home ?? '/home/test',
    // Default to a run from the npx cache, so snippets do not depend on the test runner.
    launcher: options.launcher ?? {
      scriptPath: '/home/test/.npm/_npx/abc123/node_modules/@lejangt/icloud-mcp/dist/index.js',
      execPath: '/usr/bin/node',
    },
    stdout: (t) => {
      out += t;
    },
    stderr: (t) => {
      err += t;
    },
    stdin,
    interactive: options.interactive ?? false,
    color: pc.createColors(false),
    prompter,
    keyring,
    catalog: async () => options.catalog ?? TEST_CATALOG,
    createAccounts:
      options.createAccounts ??
      (async (settings: Settings, opts: AccountRegistryOptions) =>
        createAccountRegistry(settings, opts)),
    ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
  };
  return { ctx, out: () => out, err: () => err, keyring, prompter };
}

export function tempDir(): { dir: string; file(name: string): string; cleanup(): void } {
  const dir = mkdtempSync(path.join(tmpdir(), 'icloud-mcp-cli-'));
  return {
    dir,
    file: (name) => path.join(dir, name),
    cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  };
}

/**
 * Account registry factory for setup, account test and doctor: every
 * account is pointed at a local DAV server (the mock of mock-dav.ts or a
 * failing one) and gets the given fakes for IMAP and SMTP, so login checks
 * run without network. `seen` records the settings and the environment each
 * registry was built with.
 */
export function mockAccounts(options: {
  davUrl: string;
  caFile: string;
  store: () => MailStore;
  sender: () => MailSender;
}): CliContext['createAccounts'] & {
  seen: Array<{ settings: Settings; env: NodeJS.ProcessEnv | undefined }>;
} {
  const seen: Array<{ settings: Settings; env: NodeJS.ProcessEnv | undefined }> = [];
  const factory = async (settings: Settings, opts: AccountRegistryOptions) => {
    seen.push({ settings, env: opts.env });
    const accounts = Object.fromEntries(
      Object.entries(settings.accounts).map(([alias, account]) => [
        alias,
        {
          ...account,
          endpoints: {
            caldavUrl: `${options.davUrl}/caldav/`,
            carddavUrl: `${options.davUrl}/carddav/`,
            allowHosts: [],
            tls: { caFile: options.caFile },
          },
        },
      ]),
    );
    return createAccountRegistry(
      { ...settings, accounts },
      { ...opts, services: { mailStore: options.store, mailSender: options.sender } },
    );
  };
  return Object.assign(factory, { seen });
}
