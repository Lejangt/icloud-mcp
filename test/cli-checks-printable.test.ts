import { describe, expect, it, vi } from 'vitest';
import { probeAccount } from '../src/cli/checks.js';
import { validateSettings } from '../src/config/load.js';

/*
 * A secret source such as a command or a password manager can put terminal
 * escape sequences into its error text. The CLI prints the Password line
 * verbatim, so the text must be made printable like every other detail.
 */
vi.mock('../src/secrets/resolve.js', () => ({
  resolveSecret: async () => {
    throw new Error('helper failed \u001b[2J\u001b]0;owned\u0007 \u202eevil');
  },
}));

describe('probeAccount', () => {
  it('shows a failing password source without control or bidi characters', async () => {
    const settings = validateSettings({
      version: 1,
      accounts: { personal: { appleId: 'jane@icloud.com', password: { source: 'keyring' } } },
    });
    const probe = await probeAccount(
      {
        env: {},
        createAccounts: async () => {
          throw new Error('not reached');
        },
      },
      'personal',
      settings.accounts.personal!,
      { settings },
    );
    const line = probe.lines.find((l) => l.label === 'Password')!;
    expect(line.status).toBe('fail');
    expect(line.detail).toContain('helper failed');
    for (const ch of ['\u001b', '\u0007', '\u202e']) expect(line.detail).not.toContain(ch);
  });
});
