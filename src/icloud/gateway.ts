import { ICloudError, PolicyError } from './errors.js';
import type { DavHttp } from './http.js';

/*
 * Files iCloud keeps outside the calendar and the address book: photos of
 * contacts and managed attachments of events (RFC 8607). The cards and
 * events name them by a URL on gateway.icloud.com, which needs the login of
 * the account. Those URLs are content that other people can write (an
 * invitation, a shared calendar, an imported card), so this is the only
 * place that requests one, and only when it names exactly this host: https,
 * the default port, no user info. It can only read (GET), follows no
 * redirect and limits the size. The host is not on the allowlist of the
 * CalDAV and CardDAV clients.
 */

export const GATEWAY_HOST = 'gateway.icloud.com';
/** Largest file read, the largest image a tool returns (src/server/images.ts). */
export const GATEWAY_MAX_BYTES = 1024 * 1024;
const GATEWAY_MAX_URL_CHARS = 4096;

/** True when the credentials may be sent to `url`, checked on the parsed URL. */
export function isGatewayUrl(url: URL): boolean {
  return (
    url.protocol === 'https:' &&
    url.hostname === GATEWAY_HOST &&
    url.port === '' &&
    url.username === '' &&
    url.password === ''
  );
}

/** `raw` as a URL of the gateway, undefined for anything else. */
export function gatewayUrl(raw: string): URL | undefined {
  // The URL parser drops tabs and line breaks and reads a backslash as a slash. The host is
  // checked after parsing, but a value with them was not written by iCloud.
  // eslint-disable-next-line no-control-regex
  if (raw.length > GATEWAY_MAX_URL_CHARS || /[\u0000- \u007f-\u009f\\]/.test(raw)) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  return isGatewayUrl(url) ? url : undefined;
}

export interface GatewayFile {
  content: Buffer;
  /** Content-Type as sent, only a hint. */
  contentType?: string;
}

export class GatewayClient {
  /**
   * `http` must allow the gateway only, follow no redirect and limit the
   * response to GATEWAY_MAX_BYTES (createAccountRegistry). `connect` is
   * only for tests, the origin that stands in for the gateway.
   */
  constructor(
    private readonly http: DavHttp,
    private readonly connect?: URL,
  ) {}

  /**
   * Reads the file at `raw`, a URL from a card or an event. Throws a
   * PolicyError without any request when it is not a URL of the gateway,
   * and an ICloudError with code `too-large` above GATEWAY_MAX_BYTES.
   */
  async get(raw: string, options: { signal?: AbortSignal } = {}): Promise<GatewayFile> {
    const url = gatewayUrl(raw);
    if (!url) {
      throw new PolicyError(
        `The file is not stored on ${GATEWAY_HOST}, it was not loaded: the login of the account is sent ` +
          'to no other host.',
      );
    }
    const target = this.connect ? new URL(`${url.pathname}${url.search}`, this.connect) : url;
    let res;
    try {
      res = await this.http.request({
        method: 'GET',
        url: target,
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (err) {
      if (err instanceof ICloudError && err.code === 'redirect') {
        throw this.fail('answered with a redirect, which is not followed', 'redirect');
      }
      if (err instanceof ICloudError && err.code === 'too-large') {
        throw this.fail(`sent more than ${GATEWAY_MAX_BYTES} bytes`, 'too-large');
      }
      throw err;
    }
    if (res.status !== 200) {
      const code =
        res.status === 404 || res.status === 410
          ? 'not-found'
          : res.status === 401 || res.status === 403
            ? 'forbidden'
            : res.status === 429
              ? 'rate-limited'
              : res.status >= 500
                ? 'server'
                : 'protocol';
      throw this.fail(`answered with HTTP ${res.status}`, code, res.status);
    }
    const type = res.headers['content-type'];
    return { content: res.body, ...(typeof type === 'string' ? { contentType: type } : {}) };
  }

  close(): void {
    this.http.close();
  }

  private fail(what: string, code: ICloudError['code'], status?: number): ICloudError {
    return new ICloudError(`${GATEWAY_HOST} ${what}, the file was not loaded.`, {
      service: 'dav',
      code,
      ...(status !== undefined ? { status } : {}),
    });
  }
}
