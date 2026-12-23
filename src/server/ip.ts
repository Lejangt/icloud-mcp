import { isIP } from 'node:net';

/*
 * IP address helpers for the HTTP limits and http.oauth.apiNetworks.
 *
 * One IPv6 host usually owns a whole /64 (SLAAC, privacy addresses), so a
 * limit per single IPv6 address would let it pick a fresh address for every
 * attempt. addressKey() therefore counts IPv6 clients per /64 and IPv4
 * clients per address.
 *
 * No imports from the rest of the server, the settings schema uses
 * parseCidr() to validate entries.
 */

/** The 4 (IPv4) or 16 (IPv6) bytes of an address, undefined when it is none. */
export function ipBytes(raw: string): Uint8Array | undefined {
  const address = raw.trim().toLowerCase().replace(/%.*$/, '');
  const family = isIP(address);
  if (family === 4) return ipv4Bytes(address);
  if (family !== 6) return undefined;
  let text = address;
  // An IPv4 suffix such as ::ffff:192.0.2.1 stands for the last two groups.
  const lastColon = text.lastIndexOf(':');
  if (text.slice(lastColon + 1).includes('.')) {
    const v4 = ipv4Bytes(text.slice(lastColon + 1));
    if (!v4) return undefined;
    const hi = ((v4[0]! << 8) | v4[1]!).toString(16);
    const lo = ((v4[2]! << 8) | v4[3]!).toString(16);
    text = `${text.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return undefined;
  const groups = (part: string): number[] =>
    part === ''
      ? []
      : part.split(':').map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : -1));
  const head = groups(halves[0]!);
  const rest = halves.length === 2 ? groups(halves[1]!) : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return undefined;
  const all = [...head, ...new Array<number>(missing).fill(0), ...rest];
  if (all.length !== 8 || all.some((g) => !Number.isInteger(g) || g < 0 || g > 0xffff)) {
    return undefined;
  }
  const out = new Uint8Array(16);
  all.forEach((g, i) => {
    out[2 * i] = g >> 8;
    out[2 * i + 1] = g & 0xff;
  });
  return out;
}

function ipv4Bytes(text: string): Uint8Array | undefined {
  if (isIP(text) !== 4) return undefined;
  return Uint8Array.from(text.split('.').map(Number));
}

/**
 * The key a client address is counted under in the limits: the address
 * itself for IPv4 (and for anything that is not an IP address), the /64
 * prefix for IPv6.
 */
export function addressKey(address: string): string {
  if (isIP(address) !== 6) return address;
  const bytes = ipBytes(address);
  if (!bytes) return address;
  const groups: string[] = [];
  for (let i = 0; i < 8; i += 2) groups.push(((bytes[i]! << 8) | bytes[i + 1]!).toString(16));
  return `${groups.join(':')}::/64`;
}

export interface Network {
  bytes: Uint8Array;
  prefix: number;
}

/** `192.0.2.0/24`, `2001:db8::/32` or a single address. Undefined when invalid. */
export function parseCidr(raw: string): Network | undefined {
  const text = raw.trim();
  const slash = text.indexOf('/');
  const address = slash < 0 ? text : text.slice(0, slash);
  if (address.includes('%')) return undefined;
  const bytes = ipBytes(address);
  if (!bytes) return undefined;
  const max = bytes.length * 8;
  let prefix = max;
  if (slash >= 0) {
    const p = text.slice(slash + 1);
    if (!/^[0-9]{1,3}$/.test(p) || Number(p) > max) return undefined;
    prefix = Number(p);
  }
  return { bytes, prefix };
}

/** True when `address` lies in `network`. Different families never match. */
export function networkContains(network: Network, address: string): boolean {
  const bytes = ipBytes(address);
  if (!bytes || bytes.length !== network.bytes.length) return false;
  let bits = network.prefix;
  for (let i = 0; i < bytes.length && bits > 0; i++, bits -= 8) {
    const mask = bits >= 8 ? 0xff : (0xff << (8 - bits)) & 0xff;
    if ((bytes[i]! & mask) !== (network.bytes[i]! & mask)) return false;
  }
  return true;
}
