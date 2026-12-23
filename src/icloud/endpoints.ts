import type { AccountSettings, SmtpSecurity } from '../config/types.js';

/*
 * Apple's default endpoints and the host allowlist for CalDAV and CardDAV,
 * docs/architecture.md, "Accounts and endpoints".
 *
 * Without `endpoints` in the account settings the allowlist is
 * caldav.icloud.com, contacts.icloud.com and the partition hosts
 * pNN-caldav.icloud.com and pNN-contacts.icloud.com, all on port 443.
 * With `endpoints` it is the hosts (and ports) of the given URLs plus
 * `allowHosts`. When only one of the two DAV URLs is overridden, the other
 * keeps Apple's default and the Apple hosts stay on the list as well.
 */

export const APPLE_CALDAV_URL = 'https://caldav.icloud.com/';
export const APPLE_CARDDAV_URL = 'https://contacts.icloud.com/';
export const APPLE_IMAP = { host: 'imap.mail.me.com', port: 993 } as const;
export const APPLE_SMTP = { host: 'smtp.mail.me.com', port: 587, security: 'starttls' } as const;

const APPLE_DAV_HOSTS = new Set(['caldav.icloud.com', 'contacts.icloud.com']);
const APPLE_PARTITION_HOST = /^p[0-9]{1,3}-(caldav|contacts)\.icloud\.com$/;

/** True for Apple's CalDAV and CardDAV hosts, partition hosts included. */
export function isAppleDavHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return APPLE_DAV_HOSTS.has(host) || APPLE_PARTITION_HOST.test(host);
}

export interface ResolvedEndpoints {
  caldavUrl: URL;
  carddavUrl: URL;
  imap: { host: string; port: number };
  smtp: { host: string; port: number; security: SmtpSecurity };
  /** Extra CA certificate file trusted next to the system CAs. */
  caFile?: string;
  /** True when every endpoint is Apple's. */
  apple: boolean;
  /**
   * True when the URL may receive the credentials: https, no user info, and
   * host and port on the allowlist.
   */
  isAllowed(url: URL): boolean;
  /** The allowlist in readable form, for messages and the policy summary. */
  allowlist(): string[];
}

function effectivePort(url: URL): string {
  return url.port || '443';
}

/** `host:port` with the default port written out. */
function hostPort(url: URL): string {
  return `${url.hostname.toLowerCase()}:${effectivePort(url)}`;
}

function parseAllowHost(entry: string): string {
  const url = new URL(`https://${entry}/`);
  return hostPort(url);
}

/** Resolves the endpoints of an account, Apple's defaults where nothing is set. */
export function resolveEndpoints(account: Pick<AccountSettings, 'endpoints'>): ResolvedEndpoints {
  const e = account.endpoints;
  const caldavUrl = new URL(e?.caldavUrl ?? APPLE_CALDAV_URL);
  const carddavUrl = new URL(e?.carddavUrl ?? APPLE_CARDDAV_URL);
  const imap = e?.imap ?? { ...APPLE_IMAP };
  const smtp = e?.smtp ?? { ...APPLE_SMTP };
  const appleDav = e?.caldavUrl === undefined || e?.carddavUrl === undefined;
  const extra = new Set<string>();
  if (e?.caldavUrl !== undefined) extra.add(hostPort(caldavUrl));
  if (e?.carddavUrl !== undefined) extra.add(hostPort(carddavUrl));
  for (const entry of e?.allowHosts ?? []) extra.add(parseAllowHost(entry));

  const isAllowed = (url: URL): boolean => {
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return false;
    if (appleDav && isAppleDavHost(url.hostname) && effectivePort(url) === '443') return true;
    return extra.has(hostPort(url));
  };

  return {
    caldavUrl,
    carddavUrl,
    imap: { host: imap.host, port: imap.port },
    smtp: { host: smtp.host, port: smtp.port, security: smtp.security },
    ...(e?.tls.caFile !== undefined ? { caFile: e.tls.caFile } : {}),
    apple:
      e === undefined ||
      (e.caldavUrl === undefined &&
        e.carddavUrl === undefined &&
        e.imap === undefined &&
        e.smtp === undefined &&
        e.allowHosts.length === 0),
    isAllowed,
    allowlist: () => [
      ...(appleDav
        ? [
            'caldav.icloud.com',
            'contacts.icloud.com',
            'pNNN-caldav.icloud.com',
            'pNNN-contacts.icloud.com',
          ]
        : []),
      ...[...extra].map((h) => (h.endsWith(':443') ? h.slice(0, -4) : h)),
    ],
  };
}
