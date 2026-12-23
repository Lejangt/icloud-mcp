import type { IncomingMessage, ServerResponse } from 'node:http';
import { ICloudError } from '../../icloud/errors.js';
import { addressKey } from '../ip.js';
import { type FailureCounter, UPLOAD_BLOCK_MS } from '../uploads/route.js';
import type { DownloadLink, DownloadLookup, DownloadStore } from './store.js';

/*
 * GET /download/<token>, the counterpart of PUT /upload/<token>.
 *
 * The link token is the only credential, no bearer token is read and
 * http.oauth.apiNetworks does not apply, as for uploads. Unknown, used and
 * expired tokens count as failures per address with the limits of the
 * upload links, a valid link is never blocked.
 *
 * A link is used up when its content starts to go out. A failed read from
 * iCloud, or a client that left before, leaves it open. HEAD and requests
 * that only want a preview (chat apps, mail scanners that say so, prefetch,
 * a picture or frame in a page) neither use it up nor get content.
 *
 * The content was written by a third party and is served from the origin of
 * the OAuth pages. So it is always a download of the type
 * application/octet-stream, with nosniff, an empty sandbox as its CSP and no
 * use by other sites, whatever the message says about its type.
 * Neither the token nor the content or the file name reaches a log.
 */

export const DOWNLOAD_PATH_PREFIX = '/download/';
/** Downloads in flight at the same time, more get 503. Each holds one attachment in memory. */
export const MAX_PARALLEL_DOWNLOADS = 4;
/** A client that has not taken the whole file by then is cut off. */
export const DOWNLOAD_DEADLINE_MS = 10 * 60_000;

const HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
};

/** The access of the principal ended, or no longer covers the message. */
export class DownloadDenied extends Error {
  override name = 'DownloadDenied';
}

export interface DownloadRouteOptions {
  store: DownloadStore;
  failures: FailureCounter;
  /**
   * Checks the access of the link's principal again and reads the
   * attachment. Throws DownloadDenied when the access is gone.
   */
  load(link: DownloadLink): Promise<Buffer>;
  /** Audit record of a download. `detail` holds no token, name or content. */
  record(result: 'ok' | 'refused' | 'error', detail: string, link?: DownloadLink): void;
  log(message: string): void;
}

export interface DownloadRoute {
  handles(pathname: string): boolean;
  handle(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
    address: string,
  ): Promise<void>;
}

/**
 * Content-Disposition for a file name (RFC 6266): an ASCII form in quotes
 * without characters that could end or escape it, and the full name as
 * filename* (RFC 8187), every byte outside its safe set percent encoded.
 */
export function contentDisposition(filename: string): string {
  const ascii = filename
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[^\x20-\x7e]|["\\%]/gu, '_');
  let encoded = '';
  for (const byte of Buffer.from(filename, 'utf8')) {
    const ch = String.fromCharCode(byte);
    encoded += /[A-Za-z0-9._~-]/.test(ch)
      ? ch
      : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

const PREVIEW_AGENTS =
  /bot\b|crawler|spider|preview|externalhit|whatsapp|slack|discord|telegram|skype|linkedin|embedly|iframely|mattermost|bingpreview|google-safety|prefetch/i;

/** True for a request that wants to show or scan the link, not to download the file. */
export function isPreviewRequest(headers: IncomingMessage['headers']): boolean {
  const value = (name: string): string => {
    const v = headers[name];
    return (Array.isArray(v) ? v.join(',') : (v ?? '')).toLowerCase();
  };
  if (
    ['purpose', 'x-purpose', 'sec-purpose', 'x-moz'].some((h) =>
      /prefetch|prerender|preview/.test(value(h)),
    )
  ) {
    return true;
  }
  // Browsers name what a request is for: a navigation or fetch(), else a part of a page.
  const dest = value('sec-fetch-dest');
  if (dest !== '' && dest !== 'document' && dest !== 'empty') return true;
  return PREVIEW_AGENTS.test(value('user-agent'));
}

function send(
  res: ServerResponse,
  status: number,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    ...HEADERS,
    'Content-Type': 'application/json',
    'Content-Length': String(Buffer.byteLength(text)),
    ...headers,
  });
  res.end(text);
}

export function createDownloadRoute(options: DownloadRouteOptions): DownloadRoute {
  const { store, failures } = options;
  let parallel = 0;

  const notValid = (
    res: ServerResponse,
    address: string,
    kind: Exclude<DownloadLookup['kind'], 'valid'>,
  ): void => {
    if (kind === 'busy') {
      send(res, 409, { error: 'This file is being downloaded already.' }, { 'Retry-After': '5' });
      return;
    }
    const key = addressKey(address);
    // Only links that are not valid meet the blocklist, see uploads/route.ts.
    const blockedMs = failures.blockedFor(key);
    if (blockedMs > 0) {
      send(
        res,
        429,
        { error: 'Too many unknown download links from this address, try again later.' },
        { 'Retry-After': String(Math.ceil(blockedMs / 1000)) },
      );
      return;
    }
    options.record('refused', `remote ${address} reason ${kind}`);
    if (failures.fail(key)) {
      const minutes = UPLOAD_BLOCK_MS / 60_000;
      options.record('refused', `remote ${address} reason blocked-for-${minutes}-minutes`);
      options.log(`http: ${address} is blocked for download links for ${minutes} minutes`);
    }
    if (kind === 'unknown') {
      send(res, 404, { error: 'Unknown download link.' });
      return;
    }
    send(res, 410, {
      error:
        `This download link ${kind === 'used' ? 'was used already' : 'has expired'}. ` +
        'Request a new link with icloud_attachment_link.',
    });
  };

  /** Reads the attachment of a claimed link and sends it. */
  const deliver = async (
    req: IncomingMessage,
    res: ServerResponse,
    token: string,
    link: DownloadLink,
    address: string,
  ): Promise<void> => {
    const about = `${link.id} remote ${address}`;
    let content: Buffer;
    try {
      content = await options.load(link);
    } catch (err) {
      const code = err instanceof ICloudError ? err.code : undefined;
      const gone = code === 'not-found' || code === 'changed';
      if (err instanceof DownloadDenied || gone || code === 'too-large') {
        // Trying again changes nothing, the link ends.
        store.settle(token, 'used');
        const reason = gone ? 'gone' : code === 'too-large' ? 'too-large' : 'access';
        options.record('refused', `${about} reason ${reason}`, link);
        send(res, code === 'too-large' ? 413 : 410, {
          error:
            code === 'too-large'
              ? 'The attachment is larger than the server hands out (attachments.maxDownloadBytes).'
              : 'This download link is no longer valid. Request a new link with icloud_attachment_link.',
        });
        return;
      }
      store.settle(token, 'open');
      options.record('error', `${about} reason ${code ?? 'error'}`, link);
      options.log(`http: download ${link.id} failed (${code ?? 'error'})`);
      send(
        res,
        502,
        { error: 'The attachment could not be read from iCloud, the link still works.' },
        { 'Retry-After': '10' },
      );
      return;
    }
    if (req.destroyed || res.destroyed) {
      store.settle(token, 'open');
      return;
    }
    store.settle(token, 'used');
    options.record('ok', `${about} bytes ${content.length}`, link);
    res.writeHead(200, {
      ...HEADERS,
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(content.length),
      'Content-Disposition': contentDisposition(link.filename),
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; sandbox",
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Accept-Ranges': 'none',
    });
    await new Promise<void>((resolve) => {
      const deadline = setTimeout(() => res.destroy(), DOWNLOAD_DEADLINE_MS);
      deadline.unref();
      res.once('close', () => {
        clearTimeout(deadline);
        resolve();
      });
      res.end(content);
    });
  };

  return {
    handles: (pathname) => pathname.startsWith(DOWNLOAD_PATH_PREFIX) || pathname === '/download',

    async handle(req, res, pathname, address) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        send(res, 405, { error: 'Method not allowed, download with GET.' }, { Allow: 'GET, HEAD' });
        return;
      }
      const token = pathname.slice(DOWNLOAD_PATH_PREFIX.length);
      const found = store.lookup(token);
      if (found.kind !== 'valid') {
        notValid(res, address, found.kind);
        return;
      }
      if (req.method === 'HEAD') {
        res.writeHead(200, { ...HEADERS, 'Content-Type': 'application/octet-stream' });
        res.end();
        return;
      }
      if (isPreviewRequest(req.headers)) {
        send(res, 403, { error: 'This link is for one download, there is no preview of it.' });
        return;
      }
      if (parallel >= MAX_PARALLEL_DOWNLOADS) {
        send(
          res,
          503,
          { error: 'Too many downloads at the same time, try again in a moment.' },
          { 'Retry-After': '5' },
        );
        return;
      }
      // No await since lookup(), so the link is still valid.
      store.claim(token);
      parallel++;
      try {
        await deliver(req, res, token, found.link, address);
      } finally {
        parallel--;
      }
    },
  };
}
