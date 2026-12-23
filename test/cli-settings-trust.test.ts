import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { run as runAccount } from '../src/cli/account.js';
import { run as runConfig } from '../src/cli/config.js';
import { run as runSetup } from '../src/cli/setup.js';
import { readConfigText } from '../src/cli/settings-file.js';
import { validateSettings } from '../src/config/load.js';
import { renderSettingsDocument } from '../src/config/write.js';
import { clearRegisteredSecrets } from '../src/icloud/errors.js';
import { tempDir, testCli, TEST_CATALOG } from './helpers/cli.js';

/*
 * The CLI rewrites the settings file with mode 0600. If it read a file that
 * another user can change, the rewrite would make that foreign content
 * trusted for the server, and a login test could already run a foreign
 * `command` secret source. Every read must apply the trust checks of
 * src/config/load.ts.
 */
const POSIX = process.platform !== 'win32';

let tmp: ReturnType<typeof tempDir>;
let file: string;
let marker: string;

function writeSettings(mode: number): string {
  const settings = validateSettings({
    version: 1,
    defaultAccount: 'personal',
    accounts: {
      personal: {
        appleId: 'jane@icloud.com',
        // Would leave a marker file if the CLI ever ran it.
        password: { source: 'command', command: ['/usr/bin/touch', marker] },
      },
    },
  });
  const text = renderSettingsDocument(settings, TEST_CATALOG);
  writeFileSync(file, text, { mode: 0o600 });
  chmodSync(file, mode);
  return text;
}

beforeEach(() => {
  tmp = tempDir();
  chmodSync(tmp.dir, 0o700);
  file = tmp.file('config.yaml');
  marker = tmp.file('command-ran');
});
afterEach(() => {
  tmp.cleanup();
  clearRegisteredSecrets();
});

describe.skipIf(!POSIX)('CLI reads of the settings file use the server trust checks', () => {
  it('account edit refuses a group or world writable file, runs nothing, keeps the mode', async () => {
    const original = writeSettings(0o666);
    const cli = testCli({
      configPath: file,
      interactive: true,
      answers: ['test', 'readOnly', true, 'save'],
    });
    expect(await runAccount(['edit', 'personal'], cli.ctx)).toBe(1);
    expect(cli.err()).toMatch(/writable by group or others/);
    expect(cli.err()).toContain('Nothing was read or changed.');
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe(original);
    expect(statSync(file).mode & 0o777).toBe(0o666);
  });

  it('account remove and add refuse the file as well', async () => {
    const original = writeSettings(0o666);
    const remove = testCli({ configPath: file });
    expect(await runAccount(['remove', 'personal', '--yes'], remove.ctx)).toBe(1);
    expect(remove.err()).toMatch(/writable by group or others/);

    const add = testCli({ configPath: file, interactive: true, answers: [] });
    expect(await runAccount(['add'], add.ctx)).toBe(1);
    expect(add.err()).toMatch(/writable by group or others/);

    expect(readFileSync(file, 'utf8')).toBe(original);
    expect(statSync(file).mode & 0o777).toBe(0o666);
  });

  it('setup refuses the file before asking anything', async () => {
    writeSettings(0o664);
    const cli = testCli({ configPath: file, interactive: true, answers: [] });
    expect(await runSetup([], cli.ctx)).toBe(1);
    expect(cli.err()).toMatch(/writable by group or others/);
    expect(statSync(file).mode & 0o777).toBe(0o664);
  });

  it('refuses a directory through which the file could be replaced', async () => {
    writeSettings(0o600);
    chmodSync(tmp.dir, 0o777);
    try {
      await expect(readConfigText(file)).rejects.toThrow(
        /directory .* writable by group or others/,
      );
      const cli = testCli({ configPath: file });
      expect(await runConfig(['sync'], cli.ctx)).toBe(1);
      expect(cli.err()).toMatch(/without the sticky bit/);
    } finally {
      chmodSync(tmp.dir, 0o700);
    }
  });

  it('still reads a private file and reports a missing one', async () => {
    const text = writeSettings(0o600);
    expect(await readConfigText(file)).toBe(text);
    expect(await readConfigText(tmp.file('missing.yaml'))).toBeUndefined();
    const cli = testCli({ configPath: tmp.file('missing.yaml') });
    expect(await runConfig(['path'], cli.ctx)).toBe(0);
    expect(cli.err()).toContain('does not exist yet');
  });

  it('config path still prints the path of an untrusted file', async () => {
    writeSettings(0o666);
    const cli = testCli({ configPath: file });
    expect(await runConfig(['path'], cli.ctx)).toBe(0);
    expect(cli.out()).toContain(file);
  });
});
