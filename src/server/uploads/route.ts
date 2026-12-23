import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { PolicyError } from '../../icloud/errors.js';
import { addressKey } from '../ip.js';
import {
  hasPdfMagic,
  needsPdfMagic,
  type PendingLink,
  UPLOAD_TOKEN_PATTERN,
  type UploadStore,
} from './store.js';

/*
 * PUT /upload/<token>, docs/architecture.md, "Upload links".
 *
 * Runs before the MCP path and its 1 MiB body limit, with limits of its own:
 * the link names the largest file (its expected size, else
 * UploadStore.maxBytes) and the kept uploads with the ones in flight must
 * stay within http.uploads.maxTotalBytes. A declared Content-Length above
 * the limit is refused before a byte is read, a body that grows past it
 * while it arrives is cut off, both with 413 and a closed connection. The
 * body is streamed into a partial file in the staging directory (0600,
 * O_EXCL, no symlinks followed) while its SHA-256 is computed, and renamed
 * to its final name only when every check passed: expected size and
 * SHA-256 when the link names them, the PDF signature for a .pdf name or
 * the type application/pdf, an empty body is refused.
 *
 * The link token is the only credential, no bearer token is read and
 * http.oauth.apiNetworks does not apply: the link is meant for a sandbox
 * whose addresses are not known. A valid link is accepted whatever the
 * failure count of the address says, so strangers behind the same egress
 * address (Anthropic's networks, a tunnel) cannot lock out the owner.
 * Unknown, used and expired tokens count as failures per address
 * (UPLOAD_FAILURE_LIMIT in UPLOAD_FAILURE_WINDOW_MS, then 429 for
 * UPLOAD_BLOCK_MS for such tokens only).
 *
 * Answers carry no Access-Control header and Cache-Control: no-store.
 * Neither the token nor the content reaches the log or the audit log, the
 * audit records the upload id, the size and the result.
 */

export const UPLOAD_PATH_PREFIX = '/upload/';
export const UPLOAD_FAILURE_LIMIT = 10;
export const UPLOAD_FAILURE_WINDOW_MS = 5 * 60_000;
export const UPLOAD_BLOCK_MS = 15 * 60_000;
/** PUTs in flight at the same time, more get 503. */
export const MAX_PARALLEL_UPLOADS = 4;
const DRAIN_GRACE_MS = 2_000;
const POSIX = process.platform !== 'win32';
const NOFOLLOW = POSIX ? (constants.O_NOFOLLOW ?? 0) : 0;

export interface FailureCounter {
  blockedFor(address: string): number;
  fail(address: string): boolean;
}

export interface UploadRouteOptions {
  store: UploadStore;
  failures: FailureCounter;
  /** Audit record of an upload event. `detail` holds no token and no content. */
  record(result: 'ok' | 'refused' | 'error', detail: string): void;
  log(message: string): void;
}

export interface UploadRoute {
  handles(pathname: string): boolean;
  handle(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
    address: string,
  ): Promise<void>;
}

const HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
};

function send(
  res: ServerResponse,
  status: number,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  const text = JSON.stringify(body);
  res.writeHead(status, {
    ...HEADERS,
    'Content-Type': 'application/json',
    'Content-Length': String(Buffer.byteLength(text)),
    ...headers,
  });
  res.end(text);
}

/** Answers and closes the connection after a moment, the rest of the body is not read. */
function sendAndClose(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  body: Record<string, unknown>,
): void {
  const socket = req.socket;
  res.once('finish', () => {
    req.resume();
    socket.end();
    setTimeout(() => socket.destroy(), DRAIN_GRACE_MS).unref();
  });
  send(res, status, body, { Connection: 'close' });
}

class UploadRefusal extends Error {
  constructor(
    readonly status: number,
    readonly reason: string,
    message: string,
  ) {
    super(message);
  }
}

interface Received {
  bytes: number;
  sha256: string;
}

/**
 * Streams the body into `file`, at most `limit` bytes. Rejects with an
 * UploadRefusal (413) as soon as more arrive, with the request still
 * attached, so the caller can answer before closing.
 */
async function receive(
  req: IncomingMessage,
  handle: FileHandle,
  limit: number,
  pdf: boolean,
  progress: (bytes: number) => void,
): Promise<Received> {
  const hash = createHash('sha256');
  let bytes = 0;
  let head = Buffer.alloc(0);
  return new Promise<Received>((resolve, reject) => {
    let done = false;
    let writing = Promise.resolve();
    const finish = (err?: Error): void => {
      if (done) return;
      done = true;
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('close', onClose);
      if (err) reject(err);
      else resolve({ bytes, sha256: hash.digest('hex') });
    };
    const onData = (chunk: Buffer): void => {
      bytes += chunk.length;
      if (bytes > limit) {
        finish(new UploadRefusal(413, 'too-large', `The file is larger than ${limit} bytes.`));
        return;
      }
      if (pdf && head.length < 5) head = Buffer.concat([head, chunk.subarray(0, 5 - head.length)]);
      if (pdf && head.length >= 5 && !hasPdfMagic(head)) {
        finish(
          new UploadRefusal(
            415,
            'not-pdf',
            'The file does not start with %PDF-, it is not a PDF document.',
          ),
        );
        return;
      }
      hash.update(chunk);
      progress(bytes);
      req.pause();
      writing = writing
        .then(async () => {
          let written = 0;
          while (written < chunk.length) {
            const r = await handle.write(chunk, written, chunk.length - written);
            written += r.bytesWritten;
          }
        })
        .then(
          () => {
            if (!done) req.resume();
          },
          (err: unknown) => finish(err as Error),
        );
    };
    const onEnd = (): void => {
      void writing.then(() => {
        if (pdf && !hasPdfMagic(head) && bytes > 0) {
          finish(
            new UploadRefusal(
              415,
              'not-pdf',
              'The file does not start with %PDF-, it is not a PDF document.',
            ),
          );
          return;
        }
        finish();
      });
    };
    const onError = (err: Error): void => finish(err);
    // A request that closes before its end arrived was cut off by the client or a timeout.
    const onClose = (): void => {
      if (!req.complete) finish(new Error('the client went away'));
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('close', onClose);
  });
}

export function createUploadRoute(options: UploadRouteOptions): UploadRoute {
  const { store, failures } = options;
  let parallel = 0;

  const failed = (
    res: ServerResponse,
    address: string,
    kind: 'malformed' | 'unknown' | 'used' | 'expired',
  ): void => {
    const key = addressKey(address);
    const blocked = failures.fail(key);
    options.record('refused', `remote ${address} reason ${kind}`);
    if (blocked) {
      options.record(
        'refused',
        `remote ${address} reason blocked-for-${UPLOAD_BLOCK_MS / 60_000}-minutes`,
      );
      options.log(
        `http: ${address} is blocked for upload links for ${UPLOAD_BLOCK_MS / 60_000} minutes after ` +
          `${UPLOAD_FAILURE_LIMIT} unknown links`,
      );
    }
    if (kind === 'used') {
      send(res, 410, {
        error: 'This upload link was used already. Request a new link with icloud_draft_upload.',
      });
    } else if (kind === 'expired') {
      send(res, 410, {
        error: 'This upload link has expired. Request a new link with icloud_draft_upload.',
      });
    } else {
      send(res, 404, { error: 'Unknown upload link.' });
    }
  };

  const stateBroken = (res: ServerResponse): void => {
    send(res, 503, {
      error: 'The upload state of the server cannot be used, see the server log.',
    });
  };

  const route: UploadRoute = {
    handles: (pathname) => pathname.startsWith(UPLOAD_PATH_PREFIX) || pathname === '/upload',

    async handle(req, res, pathname, address) {
      if (req.method !== 'PUT') {
        send(res, 405, { error: 'Method not allowed, upload with PUT.' }, { Allow: 'PUT' });
        return;
      }
      const token = pathname.slice(UPLOAD_PATH_PREFIX.length);
      const key = addressKey(address);
      if (!UPLOAD_TOKEN_PATTERN.test(token)) {
        const blockedMs = failures.blockedFor(key);
        if (blockedMs > 0) {
          send(
            res,
            429,
            { error: 'Too many unknown upload links from this address, try again later.' },
            { 'Retry-After': String(Math.ceil(blockedMs / 1000)) },
          );
          return;
        }
        failed(res, address, 'malformed');
        return;
      }
      let found;
      try {
        found = store.lookup(token);
      } catch (err) {
        options.log(`http: upload state cannot be read: ${(err as Error).message}`);
        stateBroken(res);
        return;
      }
      if (found.kind !== 'valid') {
        // A valid link is never blocked, see above. Only invalid ones meet the blocklist.
        const blockedMs = failures.blockedFor(key);
        if (blockedMs > 0) {
          send(
            res,
            429,
            { error: 'Too many unknown upload links from this address, try again later.' },
            { 'Retry-After': String(Math.ceil(blockedMs / 1000)) },
          );
          return;
        }
        failed(res, address, found.kind);
        return;
      }
      if (parallel >= MAX_PARALLEL_UPLOADS) {
        send(
          res,
          503,
          { error: 'Too many uploads at the same time, try again in a moment.' },
          { 'Retry-After': '5' },
        );
        return;
      }
      parallel++;
      try {
        await receiveInto(req, res, token, address);
      } finally {
        parallel--;
      }
    },
  };

  return route;

  /** Claims the link and stores the body, after the token was found valid. */
  async function receiveInto(
    req: IncomingMessage,
    res: ServerResponse,
    token: string,
    address: string,
  ): Promise<void> {
    let claimed;
    try {
      claimed = store.claim(token);
    } catch (err) {
      options.log(`http: upload state cannot be written: ${(err as Error).message}`);
      stateBroken(res);
      return;
    }
    if (claimed.kind !== 'valid') {
      // Another request took the link between lookup and claim.
      failed(res, address, claimed.kind);
      return;
    }
    const link: PendingLink = claimed.link;
    const limit = link.bytes ?? store.maxBytes;
    const refuse = (err: UploadRefusal, partial?: string): void => {
      store.abandon(link.id, partial);
      options.record('refused', `upload ${link.id} remote ${address} reason ${err.reason}`);
      sendAndClose(req, res, err.status, { error: err.message, uploadId: link.id });
    };

    const declared = req.headers['content-length'];
    if (declared !== undefined) {
      const n = Number(declared);
      if (!Number.isSafeInteger(n) || n < 0) {
        refuse(new UploadRefusal(400, 'bad-length', 'Invalid Content-Length.'));
        return;
      }
      if (n > limit) {
        refuse(
          new UploadRefusal(
            413,
            'too-large',
            link.bytes !== undefined
              ? `The file has ${n} bytes, the link expects ${link.bytes}.`
              : `The file has ${n} bytes, an upload may have at most ${limit}.`,
          ),
        );
        return;
      }
    }
    let room: number;
    try {
      room = Math.max(0, store.maxTotalBytes - store.usedBytes());
    } catch {
      store.abandon(link.id);
      stateBroken(res);
      return;
    }
    if (declared !== undefined && Number(declared) > room) {
      refuse(
        new UploadRefusal(
          507,
          'staging-full',
          'The server keeps too many uploaded bytes (http.uploads.maxTotalBytes), try again later.',
        ),
      );
      return;
    }

    const partial = store.partialPath(link);
    let handle: FileHandle;
    try {
      handle = await open(
        partial,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW,
        0o600,
      );
    } catch (err) {
      store.abandon(link.id);
      options.log(
        `http: upload file cannot be created (${(err as NodeJS.ErrnoException).code ?? 'error'})`,
      );
      options.record('error', `upload ${link.id} remote ${address} reason io`);
      send(res, 500, { error: 'The upload could not be stored.' });
      return;
    }
    let received: Received;
    try {
      try {
        received = await receive(
          req,
          handle,
          Math.min(limit, room),
          needsPdfMagic(link.filename, link.contentType),
          (bytes) => store.progress(link.id, bytes),
        );
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch (err) {
      if (err instanceof UploadRefusal) {
        if (err.status === 413 && limit > room) {
          refuse(
            new UploadRefusal(
              507,
              'staging-full',
              'The server keeps too many uploaded bytes (http.uploads.maxTotalBytes), try again later.',
            ),
            partial,
          );
          return;
        }
        refuse(err, partial);
        return;
      }
      store.abandon(link.id, partial);
      options.record('error', `upload ${link.id} remote ${address} reason aborted`);
      send(res, 400, { error: 'The upload did not complete.' });
      return;
    }

    const mismatch =
      received.bytes === 0
        ? new UploadRefusal(400, 'empty', 'The file is empty.')
        : link.bytes !== undefined && received.bytes !== link.bytes
          ? new UploadRefusal(
              400,
              'size-mismatch',
              `The file has ${received.bytes} bytes, the link expects ${link.bytes}.`,
            )
          : link.sha256 !== undefined && received.sha256 !== link.sha256
            ? new UploadRefusal(
                400,
                'sha256-mismatch',
                'The SHA-256 of the file differs from the one given for the link.',
              )
            : undefined;
    if (mismatch) {
      refuse(mismatch, partial);
      return;
    }
    let expires: number;
    try {
      expires = store.commit(link, partial, received.bytes, received.sha256).expires;
    } catch (err) {
      if (err instanceof PolicyError) {
        refuse(
          new UploadRefusal(507, 'staging-full', `The upload was not kept: ${err.message}.`),
          partial,
        );
        return;
      }
      store.abandon(link.id, partial);
      options.log(`http: upload ${link.id} cannot be recorded: ${(err as Error).message}`);
      options.record('error', `upload ${link.id} remote ${address} reason state`);
      stateBroken(res);
      return;
    }
    options.record('ok', `upload ${link.id} bytes ${received.bytes} remote ${address}`);
    send(res, 201, {
      uploadId: link.id,
      bytes: received.bytes,
      sha256: received.sha256,
      filename: link.filename,
      expiresAt: new Date(expires).toISOString(),
      next: `Attach it with uploads: ["${link.id}"] in icloud_draft_create or icloud_draft_update.`,
    });
  }
}
