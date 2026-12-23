import type { ServerResponse } from 'node:http';
import zlib from 'node:zlib';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { settingsSchema } from '../src/config/schema.js';
import { dav, NS, qname, WebDav } from '../src/icloud/dav.js';
import { resolveEndpoints } from '../src/icloud/endpoints.js';
import { ChangedMeanwhileError, ICloudError, isNotSent } from '../src/icloud/errors.js';
import { DavHttp } from '../src/icloud/http.js';
import { createTestPki, type TestPki } from './helpers/certs.js';
import { FAKE_PASSWORD } from './helpers/fixtures.js';
import { startServer, type RecordedRequest, type TestServer } from './helpers/server.js';

type Route = (req: RecordedRequest, res: ServerResponse) => void;

let pki: TestPki;
let main: TestServer;
let foreign: TestServer;
let untrusted: TestServer;
let route: Route = (_req, res) => res.end();

beforeAll(async () => {
  pki = createTestPki();
  main = await startServer(pki.leaf, (req, res) => route(req, res));
  foreign = await startServer(pki.leaf, (_req, res) => {
    res.writeHead(200);
    res.end('foreign');
  });
  untrusted = await startServer(pki.selfSigned, (_req, res) => res.end('x'));
});
afterAll(async () => {
  await Promise.all([main.close(), foreign.close(), untrusted.close()]);
  pki.cleanup();
});
afterEach(() => {
  route = (_req, res) => res.end();
  main.requests.length = 0;
  foreign.requests.length = 0;
});

function endpoints() {
  const s = settingsSchema.parse({
    version: 1,
    accounts: {
      a: {
        appleId: 'jane@icloud.com',
        password: { source: 'keyring' },
        endpoints: { caldavUrl: `${main.url}/`, carddavUrl: `${main.url}/` },
      },
    },
  });
  return resolveEndpoints(s.accounts.a!);
}

function client(extra: Partial<ConstructorParameters<typeof DavHttp>[0]> = {}): DavHttp {
  return new DavHttp({
    service: 'caldav',
    username: 'jane@icloud.com',
    password: async () => FAKE_PASSWORD,
    isAllowed: endpoints().isAllowed,
    ca: pki.caPem,
    timeoutMs: 2000,
    maxResponseBytes: 64 * 1024,
    ...extra,
  });
}

const BASIC = `Basic ${Buffer.from(`jane@icloud.com:${FAKE_PASSWORD}`).toString('base64')}`;

async function failure(p: Promise<unknown>): Promise<ICloudError> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ICloudError);
  const e = err as ICloudError;
  expect(e.message).not.toContain(FAKE_PASSWORD);
  expect(e.message).not.toContain(
    Buffer.from(`jane@icloud.com:${FAKE_PASSWORD}`).toString('base64'),
  );
  return e;
}

describe('DavHttp', () => {
  it('sends Basic auth to an allowlisted host over verified TLS', async () => {
    route = (_req, res) => {
      res.writeHead(207, { 'Content-Type': 'application/xml' });
      res.end('<ok/>');
    };
    const http = client();
    const res = await http.request({
      method: 'PROPFIND',
      url: `${main.url}/dav/`,
      headers: { Depth: '0', Authorization: 'Bearer stolen', Host: 'evil.example' },
      body: '<x/>',
    });
    expect(res.status).toBe(207);
    expect(res.text()).toBe('<ok/>');
    const req = main.requests[0]!;
    expect(req.method).toBe('PROPFIND');
    expect(req.url).toBe('/dav/');
    expect(req.headers.authorization).toBe(BASIC);
    expect(req.headers.host).toBe(`127.0.0.1:${main.port}`);
    expect(req.headers.depth).toBe('0');
    expect(req.body).toBe('<x/>');
    http.close();
  });

  it('refuses URLs off the allowlist before connecting', async () => {
    const before = foreign.tcpConnections;
    const http = client();
    for (const url of [
      `${foreign.url}/x`,
      `http://127.0.0.1:${main.port}/x`,
      `https://localhost:${main.port}/x`,
    ]) {
      const err = await failure(http.request({ method: 'GET', url }));
      expect(err.code).toBe('not-allowed');
    }
    expect(foreign.tcpConnections).toBe(before);
    expect(main.requests).toHaveLength(0);
    http.close();
  });

  it('ends a cancelled call without an unhandled error, whenever the signal is aborted', async () => {
    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => uncaught.push(err);
    process.on('uncaughtException', onUncaught);
    const http = client();
    // The server never answers, only the signal ends the last request.
    route = () => undefined;
    try {
      const before = new AbortController();
      before.abort();
      await expect(
        http.request({ method: 'GET', url: `${main.url}/x`, signal: before.signal }),
      ).rejects.toMatchObject({ name: 'AbortError' });

      // Aborted while the password is resolved, before the request exists.
      const during = new AbortController();
      const slow = client({
        password: async () => {
          during.abort();
          return FAKE_PASSWORD;
        },
      });
      await expect(
        slow.request({ method: 'GET', url: `${main.url}/x`, signal: during.signal }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      slow.close();
      expect(main.requests).toHaveLength(0);

      const running = new AbortController();
      const pending = http.request({
        method: 'GET',
        url: `${main.url}/x`,
        signal: running.signal,
      });
      setTimeout(() => running.abort(), 50);
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      // A socket error would arrive in a later turn of the event loop.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(uncaught).toEqual([]);
    } finally {
      process.off('uncaughtException', onUncaught);
      http.close();
    }
  });

  it('follows 301, 302, 307 and 308 on the allowlist, keeping method and body', async () => {
    let hop = 0;
    const codes = [301, 302, 307, 308];
    route = (req, res) => {
      if (hop < codes.length - 1) {
        res.writeHead(codes[hop++]!, { Location: `/hop${hop}/` });
        res.end();
        return;
      }
      res.writeHead(201);
      res.end('done');
    };
    // Three redirects are allowed, four are not.
    const http = client();
    const res = await http.request({ method: 'PUT', url: `${main.url}/start/`, body: 'BODY' });
    expect(res.status).toBe(201);
    expect(res.url.pathname).toBe('/hop3/');
    expect(main.requests.map((r) => [r.method, r.url, r.body])).toEqual([
      ['PUT', '/start/', 'BODY'],
      ['PUT', '/hop1/', 'BODY'],
      ['PUT', '/hop2/', 'BODY'],
      ['PUT', '/hop3/', 'BODY'],
    ]);
    expect(main.requests.every((r) => r.headers.authorization === BASIC)).toBe(true);

    hop = 0;
    route = (_req, res) => {
      res.writeHead(307, { Location: `/loop${++hop}/` });
      res.end();
    };
    const err = await failure(http.request({ method: 'GET', url: `${main.url}/x` }));
    expect(err.message).toMatch(/more than 3 redirects/);
    http.close();
  });

  it('refuses a redirect to a host off the allowlist, credentials never reach it', async () => {
    const before = foreign.tcpConnections;
    route = (_req, res) => {
      res.writeHead(302, { Location: `${foreign.url}/collect?pw=1` });
      res.end();
    };
    const http = client();
    const err = await failure(http.request({ method: 'PROPFIND', url: `${main.url}/x` }));
    expect(err.code).toBe('redirect');
    expect(err.message).toContain('not on the allowlist');
    expect(err.message).not.toContain('collect');
    expect(foreign.requests).toHaveLength(0);
    expect(foreign.tcpConnections).toBe(before);

    route = (_req, res) => {
      res.writeHead(301, { Location: `http://127.0.0.1:${main.port}/plain` });
      res.end();
    };
    expect((await failure(http.request({ method: 'GET', url: `${main.url}/x` }))).code).toBe(
      'redirect',
    );
    http.close();
  });

  it('refuses a server whose certificate does not verify, before sending anything', async () => {
    const http = client({
      isAllowed: (u) => u.host === `127.0.0.1:${untrusted.port}`,
    });
    const err = await failure(http.request({ method: 'GET', url: `${untrusted.url}/` }));
    expect(err.code).toBe('tls');
    expect(untrusted.requests).toHaveLength(0);
    // Without the test CA the leaf certificate does not verify either.
    const noCa = client({ ca: undefined });
    expect((await failure(noCa.request({ method: 'GET', url: `${main.url}/` }))).code).toBe('tls');
    expect(main.requests).toHaveLength(0);
    http.close();
    noCa.close();
  });

  it('limits the response size, declared and streamed', async () => {
    const http = client({ maxResponseBytes: 1000 });
    route = (_req, res) => {
      res.writeHead(200, { 'Content-Length': '5000' });
      res.end('x'.repeat(5000));
    };
    expect((await failure(http.request({ method: 'GET', url: `${main.url}/` }))).code).toBe(
      'too-large',
    );
    route = (_req, res) => {
      res.writeHead(200);
      res.write('x'.repeat(800));
      res.end('y'.repeat(800));
    };
    const err = await failure(http.request({ method: 'GET', url: `${main.url}/` }));
    expect(err.message).toContain('limits.maxResponseBytes');
    http.close();
  });

  it('decodes gzip, deflate and br, and limits the decoded size', async () => {
    const http = client({ maxResponseBytes: 10_000 });
    const body = '<multistatus xmlns="DAV:"/>';
    for (const [encoding, encode] of [
      ['gzip', zlib.gzipSync],
      ['deflate', zlib.deflateSync],
      ['br', zlib.brotliCompressSync],
    ] as const) {
      route = (req, res) => {
        expect(req.headers['accept-encoding']).toBe('gzip, deflate, br');
        res.writeHead(200, { 'Content-Encoding': encoding });
        res.end(encode(Buffer.from(body)));
      };
      expect((await http.request({ method: 'GET', url: `${main.url}/` })).text()).toBe(body);
    }
    // A compression bomb: small on the wire, far above the limit when decoded.
    const bomb = zlib.gzipSync(Buffer.alloc(5_000_000, 0x61));
    expect(bomb.length).toBeLessThan(10_000);
    route = (_req, res) => {
      res.writeHead(200, { 'Content-Encoding': 'gzip' });
      res.end(bomb);
    };
    expect((await failure(http.request({ method: 'GET', url: `${main.url}/` }))).code).toBe(
      'too-large',
    );
    route = (_req, res) => {
      res.writeHead(200, { 'Content-Encoding': 'compress' });
      res.end('x');
    };
    expect((await failure(http.request({ method: 'GET', url: `${main.url}/` }))).code).toBe(
      'protocol',
    );
    route = (_req, res) => {
      res.writeHead(200, { 'Content-Encoding': 'gzip' });
      res.end('not gzip at all');
    };
    expect((await failure(http.request({ method: 'GET', url: `${main.url}/` }))).code).toBe(
      'protocol',
    );
    http.close();
  });

  it('times out and never shows the path, query or password in errors', async () => {
    route = () => undefined;
    const http = client({ timeoutMs: 200 });
    const err = await failure(
      http.request({ method: 'REPORT', url: `${main.url}/123456/calendars/private/?token=abc` }),
    );
    expect(err.code).toBe('timeout');
    expect(err.message).toBe(`REPORT https://127.0.0.1:${main.port} timed out after 200 ms`);
    http.close();
  });

  it('names a DNS failure as a connection failure with its code', async () => {
    const http = client({
      isAllowed: (u: URL) => u.hostname === 'dav.example.com',
      lookup: ((_host: string, _opts: unknown, cb: (err: Error) => void) =>
        cb(Object.assign(new Error('getaddrinfo EAI_AGAIN host'), { code: 'EAI_AGAIN' }))) as never,
    });
    const err = await failure(
      http.request({ method: 'PROPFIND', url: 'https://dav.example.com/' }),
    );
    expect(err.code).toBe('connection');
    expect(err.message).toBe(
      'PROPFIND https://dav.example.com failed: the connection failed (EAI_AGAIN)',
    );
    http.close();
  });

  it('resolves the password once and retries a failed resolution', async () => {
    let calls = 0;
    const http = client({
      password: async () => {
        calls++;
        if (calls === 1) throw new Error('keychain locked');
        return FAKE_PASSWORD;
      },
    });
    await expect(http.request({ method: 'GET', url: `${main.url}/` })).rejects.toThrow(
      /keychain locked/,
    );
    expect(main.requests).toHaveLength(0);
    await http.request({ method: 'GET', url: `${main.url}/` });
    await http.request({ method: 'GET', url: `${main.url}/` });
    expect(calls).toBe(2);
    http.close();
  });

  it('refuses invalid methods and header injection', async () => {
    const http = client();
    expect((await failure(http.request({ method: 'GET /x', url: `${main.url}/` }))).code).toBe(
      'invalid',
    );
    expect(
      (
        await failure(
          http.request({ method: 'GET', url: `${main.url}/`, headers: { 'X-A': 'a\r\nX-B: b' } }),
        )
      ).code,
    ).toBe('invalid');
    expect(main.requests).toHaveLength(0);
    http.close();
  });
});

describe('WebDav over DavHttp', () => {
  function webdav() {
    const e = endpoints();
    return new WebDav(client(), { service: 'caldav', isAllowed: e.isAllowed });
  }

  it('parses a multistatus with unusual prefixes and drops hrefs off the allowlist', async () => {
    route = (req, res) => {
      res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
      res.end(
        `<?xml version="1.0"?><ns9:multistatus xmlns:ns9="DAV:" xmlns:cal="${NS.CALDAV}">` +
          `<ns9:response><ns9:href>/principal/</ns9:href><ns9:propstat><ns9:prop>` +
          `<ns9:current-user-principal><ns9:href>/123/principal/</ns9:href></ns9:current-user-principal>` +
          `<cal:calendar-home-set><ns9:href>/123/calendars/</ns9:href></cal:calendar-home-set>` +
          `</ns9:prop><ns9:status>HTTP/1.1 200 OK</ns9:status></ns9:propstat></ns9:response>` +
          `<ns9:response><ns9:href>https://evil.example/x/</ns9:href><ns9:status>HTTP/1.1 200 OK</ns9:status></ns9:response>` +
          `</ns9:multistatus>`,
      );
      expect(req.headers.depth).toBe('0');
      expect(req.headers['content-type']).toBe('application/xml; charset=utf-8');
    };
    const w = webdav();
    const ms = await w.propfind(
      new URL(`${main.url}/principal/`),
      [dav('current-user-principal'), qname(NS.CALDAV, 'calendar-home-set')],
      '0',
    );
    expect(ms.rejected).toBe(1);
    expect(ms.resources).toHaveLength(1);
    expect(ms.resources[0]!.props.has(dav('current-user-principal'))).toBe(true);
    expect(ms.resources[0]!.props.has(qname(NS.CALDAV, 'calendar-home-set'))).toBe(true);
    expect(main.requests[0]!.body).toContain('<d:current-user-principal/>');
  });

  it('refuses a response with a DOCTYPE', async () => {
    route = (_req, res) => {
      res.writeHead(207);
      res.end(
        '<?xml version="1.0"?><!DOCTYPE lol [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;">]><multistatus xmlns="DAV:">&b;</multistatus>',
      );
    };
    await expect(
      webdav().propfind(new URL(`${main.url}/`), [dav('displayname')], '1'),
    ).rejects.toThrow(/DOCTYPE/);
  });

  it('maps statuses: 401 login, 404, 412 changed meanwhile, 5xx', async () => {
    const w = webdav();
    const url = new URL(`${main.url}/123/calendars/home/1.ics`);
    route = (_req, res) => {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="x"' });
      res.end('detail with user data');
    };
    const auth = await failure(w.get(url));
    expect(auth.code).toBe('auth');
    expect(auth.message).toContain('app-specific password');
    expect(auth.message).not.toContain('user data');
    route = (_req, res) => {
      res.writeHead(404);
      res.end();
    };
    expect((await failure(w.get(url))).code).toBe('not-found');
    route = (_req, res) => {
      res.writeHead(412);
      res.end();
    };
    const changed = await failure(
      w.put(url, 'BEGIN:VCALENDAR', 'text/calendar', { ifMatch: '"1"' }),
    );
    expect(changed).toBeInstanceOf(ChangedMeanwhileError);
    expect(changed.message).toMatch(/changed meanwhile/);
    route = (_req, res) => {
      res.writeHead(503);
      res.end();
    };
    expect((await failure(w.delete(url))).code).toBe('server');
  });

  it('sends preconditions on PUT and DELETE and returns the new etag', async () => {
    route = (req, res) => {
      res.writeHead(
        req.method === 'PUT' ? 201 : 204,
        req.method === 'PUT' ? { ETag: '"new"' } : {},
      );
      res.end();
    };
    const w = webdav();
    const url = new URL(`${main.url}/123/calendars/home/new.ics`);
    expect(await w.put(url, 'X', 'text/calendar; charset=utf-8', { ifNoneMatch: '*' })).toEqual({
      etag: '"new"',
    });
    await w.put(url, 'Y', 'text/calendar; charset=utf-8', { ifMatch: '"old"' });
    await w.delete(url, { ifMatch: '"new"' });
    expect(
      main.requests.map((r) => [r.method, r.headers['if-none-match'], r.headers['if-match']]),
    ).toEqual([
      ['PUT', '*', undefined],
      ['PUT', undefined, '"old"'],
      ['DELETE', undefined, '"new"'],
    ]);
    main.requests.length = 0;
    await expect(w.delete(url, { ifMatch: '"x"\r\nX-Evil: 1' })).rejects.toThrow(/Invalid etag/);
    expect(main.requests).toHaveLength(0);
  });

  it('stores no text with a single CR or LF or another control character', async () => {
    route = (_req, res) => {
      res.writeHead(201, { ETag: '"new"' });
      res.end();
    };
    const w = webdav();
    const url = new URL(`${main.url}/123/calendars/home/new.ics`);
    const put = (text: string, type = 'text/calendar') =>
      w.put(url, text, type, { ifMatch: '"1"' });
    const bad = ['\r', '\n', '\r\r\n', '\n\r\n', '\u0000', '\u000b', '\u000c', '\u007f', '\u0085'];
    for (const type of ['text/calendar', 'text/vcard']) {
      for (const c of bad) {
        const err = await failure(put(`URL:x${c}ATTENDEE:mailto:v@example.com\r\n`, type));
        expect(err.code, JSON.stringify(c)).toBe('invalid');
        expect(err.message).not.toContain('v@example.com');
        expect(isNotSent(err)).toBe(true);
      }
    }
    expect(main.requests).toHaveLength(0);
    await put('SUMMARY:a\tb \u00e9\u{1F600}\r\n folded\r\n');
    expect(main.requests).toHaveLength(1);
  });

  it('reports properties a PROPPATCH could not set', async () => {
    route = (_req, res) => {
      res.writeHead(207);
      res.end(
        '<multistatus xmlns="DAV:"><response><href>/123/calendars/home/</href>' +
          '<propstat><prop><displayname/></prop><status>HTTP/1.1 200 OK</status></propstat>' +
          '<propstat><prop><x:calendar-color xmlns:x="http://apple.com/ns/ical/"/></prop><status>HTTP/1.1 403 Forbidden</status></propstat>' +
          '</response></multistatus>',
      );
    };
    const failed = await webdav().proppatch(new URL(`${main.url}/123/calendars/home/`), {
      set: { [dav('displayname')]: 'Home', [qname(NS.APPLE_ICAL, 'calendar-color')]: '#FF0000' },
    });
    expect(failed).toEqual([qname(NS.APPLE_ICAL, 'calendar-color')]);
  });
});
