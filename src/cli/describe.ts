import { mailAddressOf } from '../config/schema.js';
import type { AccountSettings } from '../config/types.js';
import { resolveEndpoints } from '../icloud/endpoints.js';
import type { SecretRef } from '../secrets/types.js';
import { KEYRING_SERVICE } from '../secrets/providers/keyring.js';

/** Short, value free description of where a secret lives. */
export function describeSecretRef(ref: SecretRef, alias?: string): string {
  switch (ref.source) {
    case 'env':
      return `env ${ref.name}`;
    case 'file':
      return `file ${ref.path}`;
    case 'keyring': {
      const service = ref.service ?? KEYRING_SERVICE;
      const account = ref.account ?? alias ?? '(account alias)';
      return service === KEYRING_SERVICE && account === alias
        ? 'keyring'
        : `keyring ${service}/${account}`;
    }
    case 'bws':
      return `bws ${ref.secretId}`;
    case '1password':
      return `1password ${ref.ref}`;
    case 'vault':
      return `${ref.binary === 'bao' ? 'openbao' : 'vault'} ${ref.mount ? `${ref.mount}/` : ''}${ref.path}#${ref.field}`;
    case 'pass':
      return `pass ${ref.name}`;
    case 'command':
      return `command ${ref.command[0] ?? ''}`;
    default:
      return 'unknown';
  }
}

/** Value free description of an account, one line per item. */
export function describeAccount(alias: string, account: AccountSettings): string[] {
  const endpoints = resolveEndpoints(account);
  const mail = mailAddressOf(account);
  return [
    `Apple ID: ${account.appleId}`,
    `Mail: ${mail ?? 'not set (mail.address)'}`,
    `Password: ${describeSecretRef(account.password, alias)}`,
    `Servers: ${endpoints.apple ? 'iCloud' : endpoints.allowlist().join(', ')}`,
    `Read-only: ${account.readOnly ? 'yes' : 'no'}`,
    ...(account.description !== undefined ? [`Description: ${account.description}`] : []),
  ];
}

// C0 and C1 controls, and the bidi and zero width marks that can reorder or hide text.
const UNPRINTABLE = new RegExp(
  // eslint-disable-next-line no-control-regex
  '[\\u0000-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u2069\\ufeff]',
  'g',
);

/**
 * Makes text from a server (calendar names, mailbox paths, error texts) safe
 * for the terminal: control characters, escape sequences and bidi marks are
 * replaced by "?", so a crafted name cannot move the cursor, recolor or
 * reorder what the user reads. Long text is cut.
 */
export function printable(text: string, max = 200): string {
  const cleaned = text.replace(UNPRINTABLE, '?');
  return cleaned.length > max ? `${cleaned.slice(0, max)}...` : cleaned;
}
