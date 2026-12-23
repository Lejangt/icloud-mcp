import https from 'node:https';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import type { LookupFunction } from 'node:net';
import type { Transform } from 'node:stream';
import zlib from 'node:zlib';
import { ICloudError, type ICloudService, libraryFailure, originOf } from './errors.js';
import { clientTlsOptions, isCertificateError, systemCertificates } from './tls.js';

/*
 * DavHttp is the only HTTPS client for CalDAV and CardDAV, see
 * docs/architecture.md, "DavHttp and WebDAV":
 *
 * - Basic auth with the Apple ID and the app-specific password, sent only to
 *   hosts on the account's allowlist. A request to any other URL is refused
 *   before a connection is opened.
 * - TLS verified (system CAs plus an optional CA file), minimum TLS 1.2, no
 *   way to switch verification off.
 * - Redirects 301, 302, 307 and 308 are followed at most 3 times, only to
 *   https URLs on the allowlist, keeping method and body.
 * - A timeout per request, a limit on the response size, and gzip, deflate
 *   and br decoded with the same limit on the decoded size.
 * - Errors name the method, the origin and a reason, never the path, the
 *   query, a header or the password.
 */

export interface DavHttpOptions {
  /** Used in error messages. */
  service?: ICloudService;
  /** Apple ID. */
  username: string;
  /** Resolves the app-specific password, called on the first request. */
  password: () => Promise<string>;
  /** Allowlist check, see ResolvedEndpoints.isAllowed. */
  isAllowed(url: URL): boolean;
  /** Extra CA certificates (PEM) trusted next to the system CAs. */
  ca?: string;
  timeoutMs: number;
  maxResponseBytes: number;
  /** At most 3, the default. */
  maxRedirects?: number;
  userAgent?: string;
  /** Only for tests: resolves host names, so a test can map a name to 127.0.0.1. */
  lookup?: LookupFunction;
}

export interface DavRequest {
  method: string;
  url: URL | string;
  /** Extra headers. Authorization, Host, Content-Length and Accept-Encoding are set by DavHttp. */
  headers?: Record<string, string>;
  body?: string | Buffer;
  signal?: AbortSignal;
}

export interface DavResponse {
  status: number;
  /** Final URL after redirects. */
  url: URL;
  headers: IncomingHttpHeaders;
  /** Decoded body. */
  body: Buffer;
  text(): string;
}

const REDIRECTS = new Set([301, 302, 307, 308]);
const RESERVED_HEADERS = new Set([
  'authorization',
  'host',
  'content-length',
  'accept-encoding',
  'transfer-encoding',
  'connection',
  'cookie',
]);
const METHOD = /^[A-Z]{3,16}$/;
// eslint-disable-next-line no-control-regex
const HEADER_VALUE_FORBIDDEN = /[\u0000-\u0008\u000a-\u001f\u007f]/;

/** The error of a request whose signal was aborted, before or while it ran. */
function cancelledRequest(): Error {
  const err = new Error('The request was cancelled.');
  err.name = 'AbortError';
  return err;
}

export class DavHttp {
  private readonly agent: https.Agent;
  private readonly service: ICloudService;
  private readonly maxRedirects: number;
  private readonly ca: string[] | undefined;
  private authHeader: Promise<string> | undefined;

  constructor(private readonly options: DavHttpOptions) {
    this.service = options.service ?? 'dav';
    this.maxRedirects = Math.min(options.maxRedirects ?? 3, 3);
    this.ca = options.ca !== undefined ? [...systemCertificates(), options.ca] : undefined;
    this.agent = new https.Agent({
      keepAlive: true,
      maxSockets: 4,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
      ...(this.ca !== undefined ? { ca: this.ca } : {}),
    });
  }

  /** Closes idle keep-alive sockets. */
  close(): void {
    this.agent.destroy();
  }

  private fail(
    message: string,
    code: ConstructorParameters<typeof ICloudError>[1]['code'],
    status?: number,
  ) {
    return new ICloudError(message, {
      service: this.service,
      code,
      ...(status !== undefined ? { status } : {}),
    });
  }

  private auth(): Promise<string> {
    this.authHeader ??= this.options.password().then(
      (password) =>
        `Basic ${Buffer.from(`${this.options.username}:${password}`, 'utf8').toString('base64')}`,
      (err: unknown) => {
        this.authHeader = undefined;
        throw err;
      },
    );
    return this.authHeader;
  }

  /**
   * Sends a request and follows allowed redirects. Any HTTP status is
   * returned as a response, only transport problems, refused URLs and
   * limits throw ICloudError.
   */
  async request(req: DavRequest): Promise<DavResponse> {
    if (!METHOD.test(req.method)) {
      throw this.fail('invalid HTTP method', 'invalid');
    }
    let url = this.checkUrl(req.url);
    const body = req.body === undefined ? undefined : Buffer.from(req.body);
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(req.headers ?? {})) {
      const lower = key.toLowerCase();
      if (RESERVED_HEADERS.has(lower)) continue;
      if (!/^[A-Za-z0-9-]{1,64}$/.test(key) || HEADER_VALUE_FORBIDDEN.test(value)) {
        throw this.fail(`invalid request header ${JSON.stringify(key.slice(0, 64))}`, 'invalid');
      }
      headers[key] = value;
    }
    for (let hop = 0; ; hop++) {
      const response = await this.once(req.method, url, headers, body, req.signal);
      if (!REDIRECTS.has(response.status)) return response;
      const location = response.headers.location;
      if (typeof location !== 'string' || location === '') {
        throw this.fail(
          `${req.method} ${originOf(url)} answered with redirect ${response.status} without a Location`,
          'redirect',
          response.status,
        );
      }
      if (hop >= this.maxRedirects) {
        throw this.fail(
          `${req.method} ${originOf(url)}: more than ${this.maxRedirects} redirects`,
          'redirect',
        );
      }
      let next: URL;
      try {
        next = new URL(location, url);
      } catch {
        throw this.fail(`${req.method} ${originOf(url)} redirected to an invalid URL`, 'redirect');
      }
      if (!this.options.isAllowed(next)) {
        throw this.fail(
          `${req.method} ${originOf(url)} redirected to ${originOf(next)}, which is not on the allowlist of this account. Nothing was sent there.`,
          'redirect',
        );
      }
      url = next;
    }
  }

  private checkUrl(input: URL | string): URL {
    let url: URL;
    try {
      url = typeof input === 'string' ? new URL(input) : new URL(input.href);
    } catch {
      throw this.fail('invalid request URL', 'invalid');
    }
    if (!this.options.isAllowed(url)) {
      throw this.fail(
        `refused to send a request to ${originOf(url)}: only https URLs on the allowlist of this account receive the credentials`,
        'not-allowed',
      );
    }
    return url;
  }

  private async once(
    method: string,
    url: URL,
    extra: Record<string, string>,
    body: Buffer | undefined,
    signal: AbortSignal | undefined,
  ): Promise<DavResponse> {
    // Checked again for every hop: the allowlist is the only gate for the credentials.
    if (!this.options.isAllowed(url)) {
      throw this.fail(`refused to send a request to ${originOf(url)}`, 'not-allowed');
    }
    const authorization = await this.auth();
    const where = `${method} ${originOf(url)}`;
    const limit = this.options.maxResponseBytes;
    // Before a request exists: destroying one without an error handler ends the process.
    if (signal?.aborted) throw cancelledRequest();

    return new Promise<DavResponse>((resolve, reject) => {
      let settled = false;
      const finish = (err: Error | undefined, value?: DavResponse) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (err) reject(err);
        else resolve(value!);
      };

      const request = https.request(
        {
          protocol: 'https:',
          hostname: url.hostname.replace(/^\[|\]$/g, ''),
          port: url.port || 443,
          path: `${url.pathname}${url.search}`,
          method,
          agent: this.agent,
          ...clientTlsOptions(url.hostname),
          ...(this.ca !== undefined ? { ca: this.ca } : {}),
          ...(this.options.lookup ? { lookup: this.options.lookup } : {}),
          headers: {
            ...extra,
            Authorization: authorization,
            'Accept-Encoding': 'gzip, deflate, br',
            'User-Agent': this.options.userAgent ?? 'icloud-mcp',
            ...(body !== undefined ? { 'Content-Length': String(body.length) } : {}),
          },
        },
        (res) => {
          this.readBody(res, where, limit).then(
            (data) =>
              finish(undefined, {
                status: res.statusCode ?? 0,
                url,
                headers: res.headers,
                body: data,
                text: () => data.toString('utf8'),
              }),
            (err: Error) => {
              request.destroy();
              finish(err);
            },
          );
        },
      );

      const timer = setTimeout(() => {
        request.destroy();
        finish(this.fail(`${where} timed out after ${this.options.timeoutMs} ms`, 'timeout'));
      }, this.options.timeoutMs);
      timer.unref?.();

      const onAbort = () => {
        request.destroy();
        finish(cancelledRequest());
      };

      // Before anything that can destroy the request: it then emits an error (socket hang up).
      request.on('error', (err: NodeJS.ErrnoException) => {
        if (isCertificateError(err)) {
          finish(
            this.fail(
              `${where}: the TLS certificate was not accepted (${err.code}). The connection was closed before the credentials were sent.`,
              'tls',
            ),
          );
          return;
        }
        // The code only: a message of the socket layer is not needed to tell the kind of failure.
        const library = libraryFailure(err.code);
        finish(
          this.fail(
            `${where} failed: ${library?.text ?? 'network error'}`,
            library?.code === 'protocol' ? 'connection' : (library?.code ?? 'connection'),
          ),
        );
      });
      signal?.addEventListener('abort', onAbort, { once: true });
      request.end(body);
    });
  }

  /** Reads and decodes a response body, both sizes limited to `limit` bytes. */
  private readBody(res: IncomingMessage, where: string, limit: number): Promise<Buffer> {
    const declared = Number(res.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
      res.destroy();
      return Promise.reject(this.tooLarge(where, limit));
    }
    const encoding = String(res.headers['content-encoding'] ?? 'identity')
      .trim()
      .toLowerCase();
    let decoder: Transform | undefined;
    switch (encoding) {
      case '':
      case 'identity':
        break;
      case 'gzip':
      case 'x-gzip':
        decoder = zlib.createGunzip();
        break;
      case 'deflate':
        decoder = zlib.createInflate();
        break;
      case 'br':
        decoder = zlib.createBrotliDecompress();
        break;
      default:
        res.destroy();
        return Promise.reject(
          this.fail(`${where}: unsupported content encoding of the response`, 'protocol'),
        );
    }

    return new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let raw = 0;
      let decoded = 0;
      let done = false;
      const stop = (err?: Error) => {
        if (done) return;
        done = true;
        if (err) {
          res.destroy();
          decoder?.destroy();
          reject(err);
        } else {
          resolve(Buffer.concat(chunks));
        }
      };
      const collect = (chunk: Buffer) => {
        if (done) return;
        decoded += chunk.length;
        if (decoded > limit) {
          stop(this.tooLarge(where, limit));
          return;
        }
        chunks.push(chunk);
      };
      res.on('data', (chunk: Buffer) => {
        if (done) return;
        raw += chunk.length;
        if (raw > limit) {
          stop(this.tooLarge(where, limit));
          return;
        }
        if (decoder) decoder.write(chunk);
        else collect(chunk);
      });
      res.on('error', () =>
        stop(this.fail(`${where}: the response was interrupted`, 'connection')),
      );
      res.on('aborted', () =>
        stop(this.fail(`${where}: the response was interrupted`, 'connection')),
      );
      if (decoder) {
        decoder.on('data', collect);
        decoder.on('error', () =>
          stop(this.fail(`${where}: the compressed response is corrupt`, 'protocol')),
        );
        decoder.on('end', () => stop());
        res.on('end', () => decoder.end());
      } else {
        res.on('end', () => stop());
      }
    });
  }

  private tooLarge(where: string, limit: number): ICloudError {
    return this.fail(
      `${where}: the response is larger than limits.maxResponseBytes (${limit} bytes)`,
      'too-large',
    );
  }
}
