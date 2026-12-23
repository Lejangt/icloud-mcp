import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

/*
 * Owner password with scrypt from node:crypto. Stored form:
 * scrypt$N$r$p$salt$hash with salt and hash in base64url. N = 2^15 and r = 8
 * need 32 MiB per call, so the routes run at most a few derivations at a
 * time (src/server/oauth/routes.ts).
 */

const N = 32_768;
const R = 8;
const P = 1;
const KEY_BYTES = 32;
const MAX_MEMORY = 64 * 1024 * 1024;

/** Code points, not UTF-16 units. 12 characters is the floor of NIST SP 800-63B for a chosen secret, plus margin. */
export const PASSWORD_MIN_CHARS = 12;
export const PASSWORD_MAX_CHARS = 256;

export function passwordLength(password: string): number {
  return [...password.normalize('NFC')].length;
}

function derive(
  password: string,
  salt: Buffer,
  n: number,
  r: number,
  p: number,
  length: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      password.normalize('NFC'),
      salt,
      length,
      { N: n, r, p, maxmem: MAX_MEMORY },
      (err, key) => (err ? reject(err) : resolve(key)),
    );
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await derive(password, salt, N, R, P, KEY_BYTES);
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64url')}$${hash.toString('base64url')}`;
}

function int(text: string | undefined, min: number, max: number): number | undefined {
  if (text === undefined || !/^[0-9]{1,8}$/.test(text)) return undefined;
  const n = Number(text);
  return n >= min && n <= max ? n : undefined;
}

/** True when `password` matches the stored form. Compared with timingSafeEqual. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const n = int(parts[1], 2, 1 << 20);
  const r = int(parts[2], 1, 32);
  const p = int(parts[3], 1, 16);
  if (n === undefined || r === undefined || p === undefined || (n & (n - 1)) !== 0) return false;
  const salt = Buffer.from(parts[4] ?? '', 'base64url');
  const expected = Buffer.from(parts[5] ?? '', 'base64url');
  if (salt.length < 16 || expected.length < 16) return false;
  const actual = await derive(password, salt, n, r, p, expected.length);
  return timingSafeEqual(actual, expected);
}

let dummy: Promise<string> | undefined;

/** Runs one derivation against a throwaway hash, so a refusal takes as long as a real check. */
export async function verifyAgainstDummy(password: string): Promise<false> {
  dummy ??= hashPassword(randomBytes(16).toString('hex'));
  await verifyPassword(password, await dummy);
  return false;
}
