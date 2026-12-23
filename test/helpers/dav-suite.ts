import { afterAll, afterEach, beforeAll, beforeEach } from 'vitest';
import type { SettingsInput } from '../../src/config/schema.js';
import { clearRegisteredSecrets } from '../../src/icloud/errors.js';
import { createTestPki, type TestPki } from './certs.js';
import {
  CALENDARS,
  davSettings,
  open,
  seed,
  type Seeded,
  type Session,
  type SessionOptions,
} from './dav-tools.js';
import { startMockDav, type MockDav } from './mock-dav.js';
import { startServer, type Handler, type TestServer } from './server.js';

/*
 * The set-up of the tests for writing calendar and contact tools: the mock
 * DAV server with its seed, a server that stands in for gateway.icloud.com,
 * and sessions that are closed after each test. Call it once per file.
 */

export interface DavSuite {
  readonly dav: MockDav;
  readonly gateway: TestServer;
  readonly s: Seeded;
  readonly pki: TestPki;
  /** Answers requests to the stand-in of the gateway. Default 404, reset before each test. */
  onGateway: Handler;
  session(options?: SessionOptions & SuiteSettings): Promise<Session>;
}

export interface SuiteSettings {
  account?: Record<string, unknown>;
  settings?: Partial<SettingsInput>;
  /** Calendar ids or names added to calendars.read and .write. */
  allow?: string[];
}

export function davSuite(): DavSuite {
  let pki: TestPki;
  let dav: MockDav;
  let gateway: TestServer;
  let s: Seeded;
  const sessions: Session[] = [];
  const suite = {
    onGateway: undefined as unknown as Handler,
    get dav() {
      return dav;
    },
    get gateway() {
      return gateway;
    },
    get s() {
      return s;
    },
    get pki() {
      return pki;
    },
    async session(options: SessionOptions & SuiteSettings = {}) {
      const { account, settings, allow = [], registry, ...rest } = options;
      const calendars = {
        read: [...CALENDARS.read, ...allow],
        write: [...CALENDARS.write, ...allow],
      };
      const x = await open(davSettings(dav, pki, { calendars, ...account }, settings), {
        ...rest,
        registry: { gatewayOrigin: new URL(gateway.url), ...registry },
      });
      sessions.push(x);
      return x;
    },
  };
  beforeAll(async () => {
    pki = createTestPki();
    dav = await startMockDav(pki.leaf);
    gateway = await startServer(pki.leaf, (req, res) => suite.onGateway(req, res));
  });
  afterAll(async () => {
    await Promise.all([dav.close(), gateway.close()]);
    pki.cleanup();
  });
  beforeEach(() => {
    s = seed(dav);
    gateway.requests.length = 0;
    suite.onGateway = (_req, res) => {
      res.writeHead(404);
      res.end();
    };
  });
  afterEach(async () => {
    for (const x of sessions.splice(0)) {
      await x.h.close();
      await x.registry.close();
    }
    clearRegisteredSecrets();
  });
  return suite;
}

/** The confirmation questions a session received. */
export const questions = (x: Session) =>
  x.h.incoming
    .filter((i) => i.method === 'elicitation/create')
    .map((i) => String(i.params.message));

/** The stored text of the object with this id. */
export const storedText = (dav: MockDav, id: string) => {
  const path = new URL(id).pathname;
  for (const c of dav.calendars.values()) {
    const o = c.objects.get(path);
    if (o) return o.data;
  }
  return dav.cards.get(path)?.data;
};

/** A valid 1x1 PNG. */
export const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
