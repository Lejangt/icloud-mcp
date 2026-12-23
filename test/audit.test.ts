import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createFileAuditLog, memoryAuditLog, type AuditEntry } from '../src/audit/audit.js';
import { ConfigError, ICloudError, PolicyError, SecretError } from '../src/icloud/errors.js';
import { ConfirmRefusal } from '../src/server/confirm.js';
import { defineTool } from '../src/server/registry.js';
import { fakeSettings } from './helpers/fixtures.js';
import {
  accept,
  brokenAuditLog,
  buildServer,
  elicitation,
  readTool,
  sendTool,
  writeTool,
} from './helpers/framework.js';
import { connect, textOf } from './helpers/mcp-harness.js';

const POSIX = process.platform !== 'win32';

let dir: string;
/*
 * File logs of the current test. The server writes a record after the call
 * returns, so every log is flushed before its directory is removed, or the
 * write races the removal (ENOTEMPTY, or a directory created again).
 */
let fileLogs: Array<ReturnType<typeof createFileAuditLog>>;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'icloud-mcp-audit-'));
  fileLogs = [];
});
afterEach(async () => {
  await Promise.all(fileLogs.map((l) => l.flush().catch(() => undefined)));
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function fileLog(options: Parameters<typeof createFileAuditLog>[0]) {
  const log = createFileAuditLog(options);
  fileLogs.push(log);
  return log;
}

function lines(file: string): AuditEntry[] {
  return readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as AuditEntry);
}

describe('audit log through the server', () => {
  it('rotates at maxBytes, keeps `keep` old files and the newest record in the current file', async () => {
    const file = path.join(dir, 'audit.jsonl');
    const audit = fileLog({ path: file, maxBytes: 600, keep: 2 });
    const get = readTool();
    const { server } = buildServer([get.tool], fakeSettings(['lab']), { audit });
    const h = await connect(server);
    for (let i = 0; i < 30; i++) await h.callTool('icloud_test_get', { query: `q${i}` });
    await audit.flush();
    expect(readdirSync(dir).sort()).toEqual(['audit.jsonl', 'audit.jsonl.1', 'audit.jsonl.2']);
    const current = lines(file);
    expect(current.length).toBeGreaterThan(0);
    expect(readFileSync(file).length).toBeLessThanOrEqual(600);
    // Every line in every file is a complete record.
    for (const name of readdirSync(dir)) {
      for (const e of lines(path.join(dir, name))) expect(e.tool).toBe('icloud_test_get');
    }
  });

  it('never records subjects, bodies, search texts or other free text, also not from errors', async () => {
    const file = path.join(dir, 'audit.jsonl');
    const audit = fileLog({ path: file, maxBytes: 1024 * 1024, keep: 1 });
    const search = defineTool({
      name: 'icloud_test_search',
      category: 'mail',
      title: 'Search',
      description: 'echoes its search text in an error',
      access: 'read',
      input: { text: z.string(), notes: z.array(z.string()).optional() },
      handler: async (a) => {
        throw new Error(`no match for "${a.text}" in ${JSON.stringify(a.notes)}\nsecond line`);
      },
    });
    const send = sendTool({
      onRun: () => {
        throw new Error('server refused message "Merger plans for ACME"');
      },
    });
    const settings = fakeSettings(['lab'], { safety: { outbound: { confirm: 'never' } } });
    const logs: string[] = [];
    const { server } = buildServer([search, send.tool], settings, {
      audit,
      log: (m) => logs.push(m),
    });
    const h = await connect(server, { capabilities: {} });
    await h.callTool('icloud_test_search', {
      text: 'salary of Jane Doe',
      notes: ['Private note with\nline break'],
    });
    await h.callTool('icloud_test_send', {
      to: ['bob@example.com'],
      subject: 'Merger plans for ACME',
      body: 'The price is 42 million',
    });
    await audit.flush();
    const text = readFileSync(file, 'utf8');
    for (const secret of [
      'salary of Jane Doe',
      'Private note',
      'line break',
      'Merger plans',
      '42 million',
    ]) {
      expect(text, secret).not.toContain(secret);
      expect(logs.join('\n'), secret).not.toContain(secret);
    }
    const [s, m] = lines(file);
    expect(s).toMatchObject({
      tool: 'icloud_test_search',
      args: ['notes', 'text'],
      result: 'error',
    });
    expect(m).toMatchObject({
      tool: 'icloud_test_send',
      args: ['body', 'subject', 'to'],
      target: { recipients: ['bob@example.com'] },
      result: 'error',
    });
  });
});

describe('audit error texts', () => {
  it('records a fixed text per error class and code, never a message of a library or server', async () => {
    const audit = memoryAuditLog();
    let fail: Error = new Error('x');
    const search = defineTool({
      name: 'icloud_test_search',
      category: 'mail',
      title: 'Search',
      description: 'fails with whatever the test sets',
      access: 'read',
      input: { text: z.string() },
      handler: async () => {
        throw fail;
      },
    });
    const { server, logs } = buildServer([search], fakeSettings(['lab']), { audit });
    const h = await connect(server, { capabilities: {} });
    const run = async (err: Error, text: string) => {
      fail = err;
      await h.callTool('icloud_test_search', { text });
      return audit.entries[audit.entries.length - 1]!.error;
    };
    // The server echoes the search text changed: upper cased, cut, or a value under 4 characters.
    expect(await run(new Error('NO [CANNOT] SEARCH "SALARY OF JANE"'), 'salary of Jane')).toBe(
      'unexpected error',
    );
    expect(await run(new Error('BAD Missing "Bob"'), 'Bob')).toBe('unexpected error');
    expect(
      await run(
        new ICloudError('IMAP said: no match for SALARY', { service: 'imap', code: 'server' }),
        'salary',
      ),
    ).toBe('imap error: server error');
    expect(
      await run(
        new ICloudError('calendar "Doctor" missing', {
          service: 'caldav',
          code: 'not-found',
          status: 404,
        }),
        'Doctor',
      ),
    ).toBe('caldav error: not found (HTTP 404)');
    expect(await run(new PolicyError('mailbox "Secret plans" not allowed'), 'x')).toBe(
      'refused by the policy: not allowed',
    );
    expect(await run(new ConfigError('no account "Jane"'), 'x')).toBe('configuration error');
    expect(await run(new SecretError('keyring entry "jane" locked'), 'x')).toBe('secret error');
    expect(JSON.stringify(audit.entries)).not.toMatch(/SALARY|Bob|Doctor|Secret plans|Jane|jane/);
    // stderr keeps the scrubbed message for the operator.
    expect(logs.some((l) => l.includes('NO [CANNOT] SEARCH'))).toBe(true);
  });

  it('a ConfirmRefusal of a confirmTarget is recorded with a fixed text', async () => {
    const audit = memoryAuditLog();
    const remove = defineTool({
      name: 'icloud_test_remove',
      category: 'calendar',
      title: 'Remove',
      description: 'refuses in its confirmTarget with looked up data',
      access: 'destructive',
      input: {},
      confirmTarget: () => {
        throw new ConfirmRefusal('event "Meeting with lawyer" has too many attendees to show');
      },
      handler: async () => ({}),
    });
    const { server } = buildServer([remove], fakeSettings(['lab']), { audit });
    const h = await connect(server, { capabilities: elicitation, onRequest: accept });
    const r = await h.callTool('icloud_test_remove', {});
    expect(textOf(r)).toContain('Meeting with lawyer');
    expect(audit.entries[0]).toMatchObject({ result: 'refused', error: 'refused by the tool' });
  });
});

describe('audit fail closed', () => {
  it('refuses write, destructive and outbound calls when the log cannot be written, reads go on', async () => {
    const audit = brokenAuditLog({ ok: false, reason: 'EACCES' });
    const write = writeTool();
    const get = readTool();
    const send = sendTool();
    const settings = fakeSettings(['lab'], { safety: { outbound: { confirm: 'never' } } });
    const { server, logs } = buildServer([write.tool, get.tool, send.tool], settings, { audit });
    const h = await connect(server, { capabilities: {} });

    const w = await h.callTool('icloud_test_write', {});
    expect(w.isError).toBe(true);
    expect(textOf(w)).toContain('audit log cannot be written (EACCES)');
    const s = await h.callTool('icloud_test_send', {
      to: ['a@b.de'],
      subject: 's',
      body: 'b',
    });
    expect(textOf(s)).toContain('audit log cannot be written');
    expect((await h.callTool('icloud_test_get', {})).isError).toBeUndefined();
    expect([write.runs(), send.runs(), get.runs()]).toEqual([0, 0, 1]);
    expect(logs.some((l) => l.includes('audit log not writable'))).toBe(true);
  });

  it('a read whose record cannot be written still returns its result with a warning in the log', async () => {
    const audit = brokenAuditLog({ ok: false, reason: 'ENOSPC' }, { throwOnRecord: true });
    const get = readTool();
    const { server, logs } = buildServer([get.tool], fakeSettings(['lab']), { audit });
    const h = await connect(server);
    const r = await h.callTool('icloud_test_get', {});
    expect(r.isError).toBeUndefined();
    expect(
      logs.some((l) => l.includes('audit record of icloud_test_get could not be written')),
    ).toBe(true);
  });

  it('a ready() that throws counts as not writable', async () => {
    const audit = brokenAuditLog({ ok: true });
    audit.ready = () => Promise.reject(new Error('boom'));
    const write = writeTool();
    const { server } = buildServer([write.tool], fakeSettings(['lab']), { audit });
    const h = await connect(server);
    expect(textOf(await h.callTool('icloud_test_write', {}))).toContain(
      'audit log cannot be written',
    );
    expect(write.runs()).toBe(0);
  });

  it('with a real file: refused while the directory is unusable, allowed again once it is fixed', async () => {
    const blocker = path.join(dir, 'logs');
    writeFileSync(blocker, 'not a directory');
    const audit = fileLog({
      path: path.join(blocker, 'audit.jsonl'),
      maxBytes: 1024 * 1024,
      keep: 1,
    });
    const write = writeTool();
    const settings = fakeSettings(['lab'], { confirmChanges: 'never' });
    const { server } = buildServer([write.tool], settings, { audit });
    const h = await connect(server);
    expect((await h.callTool('icloud_test_write', {})).isError).toBe(true);
    expect(write.runs()).toBe(0);
    rmSync(blocker);
    expect((await h.callTool('icloud_test_write', {})).isError).toBeUndefined();
    expect(write.runs()).toBe(1);
  });

  it.skipIf(!POSIX)('refuses changes when the log directory is writable by others', async () => {
    const shared = path.join(dir, 'shared');
    const audit = fileLog({
      path: path.join(shared, 'audit.jsonl'),
      maxBytes: 1024 * 1024,
      keep: 1,
    });
    await audit.ready();
    chmodSync(shared, 0o777);
    const write = writeTool();
    const { server } = buildServer([write.tool], fakeSettings(['lab']), { audit });
    const h = await connect(server);
    expect(textOf(await h.callTool('icloud_test_write', {}))).toContain(
      'audit log cannot be written',
    );
    expect(write.runs()).toBe(0);
  });
});
