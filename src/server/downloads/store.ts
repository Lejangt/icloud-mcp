import { createHash, randomBytes } from 'node:crypto';
import { PolicyError } from '../../icloud/errors.js';
import type { MessageRef } from '../../icloud/types.js';

/*
 * Download links for attachments, the counterpart of the upload links
 * (src/server/uploads/). icloud_attachment_link issues
 * `<publicUrl>/download/<token>` for one attachment, so an agent or the user
 * gets a file without its base64 passing through the model.
 *
 * The link is the credential: 32 random bytes, of which only the SHA-256 is
 * kept, good for one download within DOWNLOAD_LINK_MS. It is bound to the
 * principal that asked for it, whose access is checked again at the download
 * (src/server/http.ts). The entry names the message part, the content is
 * only read from iCloud when the link is used, and nothing is written to
 * disk: everything here lives in memory and ends with the process.
 */

export const DOWNLOAD_LINK_MS = 10 * 60_000;
/** Most open links per principal and in total. */
export const MAX_OPEN_DOWNLOADS_PER_PRINCIPAL = 20;
export const MAX_OPEN_DOWNLOADS = 100;
/** 32 random bytes in base64url without padding. */
export const DOWNLOAD_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
/** A used or expired link stays known this long after it expired, so a retry learns why. */
const LINK_GRACE_MS = 60 * 60_000;
const MAX_ENDED_LINKS = 400;

/** The principal a link belongs to, as src/server/http.ts knows it. */
export interface DownloadPrincipal {
  /** Token name or `oauth:<grant id>`, for the audit log. */
  name: string;
  profile: string;
  /** The OAuth grant, or the static token by name and hash. */
  owner: string;
}

export interface DownloadTarget {
  account: string;
  /** The message, its mailbox as the path of the server. */
  ref: MessageRef;
  partId: string;
  /** Sanitized name the file is offered under. */
  filename: string;
}

export interface IssuedDownload {
  downloadId: string;
  url: string;
  expiresAt: string;
}

/** What a tool call of one principal may do with download links, ToolContext.downloads. */
export interface DownloadAccess {
  /** Issues a link for this principal. Throws a PolicyError when there are too many open ones. */
  issue(target: DownloadTarget): IssuedDownload;
}

export interface DownloadLink extends DownloadTarget {
  /** `dl_` plus 16 random bytes in base64url. Not a secret, names the link in the audit log. */
  id: string;
  principal: DownloadPrincipal;
}

export type DownloadLookup =
  { kind: 'valid'; link: DownloadLink } | { kind: 'busy' | 'used' | 'expired' | 'unknown' };

export interface DownloadStore {
  /** The access of one principal, `publicUrl` is the origin the links point to. */
  accessFor(principal: DownloadPrincipal, publicUrl: string): DownloadAccess;
  lookup(token: string): DownloadLookup;
  /** Reserves the link for one request, others get `busy` until settle(). */
  claim(token: string): DownloadLookup;
  /** Ends a claim: `used` for good, or `open` again when nothing was delivered. */
  settle(token: string, state: 'used' | 'open'): void;
  /** Drops what has expired. */
  sweep(): void;
  /** Drops everything, at shutdown. */
  clear(): void;
}

interface Entry {
  link: DownloadLink;
  state: 'open' | 'busy' | 'used';
  expires: number;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function createDownloadStore(options: {
  now: () => number;
  /** A link was issued, for the audit log. Gets no token. */
  issued?(link: DownloadLink): void;
}): DownloadStore {
  const { now } = options;
  /** By the SHA-256 of the token, in the order of creation. */
  const entries = new Map<string, Entry>();

  const sweep = (): void => {
    const t = now();
    const ended: string[] = [];
    for (const [hash, e] of entries) {
      if (t >= e.expires + LINK_GRACE_MS) entries.delete(hash);
      else if (e.state === 'used' || t >= e.expires) ended.push(hash);
    }
    for (const hash of ended.slice(0, Math.max(0, ended.length - MAX_ENDED_LINKS))) {
      entries.delete(hash);
    }
  };

  const find = (token: string): { entry?: Entry; result: DownloadLookup } => {
    // Looked up by the SHA-256 of the token: how long it takes tells nothing about the token.
    const entry = DOWNLOAD_TOKEN_PATTERN.test(token) ? entries.get(sha256Hex(token)) : undefined;
    if (!entry) return { result: { kind: 'unknown' } };
    if (entry.state !== 'open') return { entry, result: { kind: entry.state } };
    if (now() >= entry.expires) return { entry, result: { kind: 'expired' } };
    return { entry, result: { kind: 'valid', link: entry.link } };
  };

  return {
    accessFor(principal, publicUrl) {
      const base = publicUrl.replace(/\/+$/, '');
      return {
        issue(target) {
          sweep();
          const t = now();
          const open = [...entries.values()].filter((e) => e.state !== 'used' && t < e.expires);
          const own = open.filter((e) => e.link.principal.owner === principal.owner);
          if (own.length >= MAX_OPEN_DOWNLOADS_PER_PRINCIPAL || open.length >= MAX_OPEN_DOWNLOADS) {
            throw new PolicyError(
              'No download link was issued: too many links are open. Use the ones you have, or wait ' +
                `until they expire (${DOWNLOAD_LINK_MS / 60_000} minutes after they were issued).`,
              'rate-limited',
            );
          }
          const token = randomBytes(32).toString('base64url');
          const link: DownloadLink = {
            ...target,
            ref: { ...target.ref },
            id: `dl_${randomBytes(16).toString('base64url')}`,
            principal: { ...principal },
          };
          const expires = t + DOWNLOAD_LINK_MS;
          entries.set(sha256Hex(token), { link, state: 'open', expires });
          options.issued?.(link);
          return {
            downloadId: link.id,
            url: `${base}/download/${token}`,
            expiresAt: new Date(expires).toISOString(),
          };
        },
      };
    },
    lookup: (token) => find(token).result,
    claim(token) {
      const { entry, result } = find(token);
      if (entry && result.kind === 'valid') entry.state = 'busy';
      return result;
    },
    settle(token, state) {
      const entry = entries.get(sha256Hex(token));
      if (entry?.state === 'busy') entry.state = state;
    },
    sweep,
    clear: () => entries.clear(),
  };
}
