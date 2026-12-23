import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/*
 * TOTP after RFC 6238 with the defaults every authenticator app knows:
 * HMAC-SHA1, 30 second steps, 6 digits. node:crypto only.
 */

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export const TOTP_PERIOD_S = 30;
export const TOTP_DIGITS = 6;

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text: string): Buffer | undefined {
  const clean = text.replace(/[\s=]/g, '').toUpperCase();
  if (clean.length === 0) return undefined;
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const c of clean) {
    const i = ALPHABET.indexOf(c);
    if (i < 0) return undefined;
    value = ((value << 5) | i) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** A new secret: 20 random bytes (160 bits, RFC 4226 section 4) in base32. */
export function newTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

export function hotp(secret: Buffer, counter: number, digits = TOTP_DIGITS): string {
  const c = Buffer.alloc(8);
  c.writeBigUInt64BE(BigInt(counter));
  const h = createHmac('sha1', secret).update(c).digest();
  const offset = (h[h.length - 1] ?? 0) & 0x0f;
  const binary = h.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 10 ** digits).padStart(digits, '0');
}

export function totpStep(nowMs: number): number {
  return Math.floor(nowMs / 1000 / TOTP_PERIOD_S);
}

/** The code of `secret` at `nowMs`, for tests and the setup check. */
export function totpCode(secretBase32: string, nowMs: number): string {
  const secret = base32Decode(secretBase32);
  if (secret === undefined) throw new Error('invalid TOTP secret');
  return hotp(secret, totpStep(nowMs));
}

/**
 * Checks a code with one step of tolerance either way and answers the step
 * it matched, or undefined. A step that is not larger than `lastStep` does
 * not count, so a code that was seen once (shoulder, proxy log, phishing
 * page) cannot be used a second time. Every candidate is compared, also
 * after a match, so the time taken does not tell which step matched.
 */
export function verifyTotp(
  secretBase32: string,
  code: string,
  nowMs: number,
  lastStep: number | undefined,
): number | undefined {
  if (!/^[0-9]{6}$/.test(code)) return undefined;
  const secret = base32Decode(secretBase32);
  if (secret === undefined || secret.length < 10) return undefined;
  const now = totpStep(nowMs);
  let match: number | undefined;
  for (const delta of [-1, 0, 1]) {
    const step = now + delta;
    if (step < 0 || (lastStep !== undefined && step <= lastStep)) continue;
    if (timingSafeEqual(Buffer.from(hotp(secret, step)), Buffer.from(code))) match = step;
  }
  return match;
}

/** The otpauth:// URI an authenticator app reads from the QR code. */
export function otpauthUri(issuer: string, account: string, secretBase32: string): string {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  const params = new URLSearchParams({
    secret: secretBase32,
    issuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_S),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}
