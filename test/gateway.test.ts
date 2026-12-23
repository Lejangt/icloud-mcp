import { describe, expect, it } from 'vitest';
import { createAccountRegistry } from '../src/icloud/accounts.js';
import { GATEWAY_MAX_BYTES, gatewayUrl } from '../src/icloud/gateway.js';
import { davSuite, PNG } from './helpers/dav-suite.js';
import { davSettings, PASSWORD_ENV } from './helpers/dav-tools.js';
import { FAKE_PASSWORD } from './helpers/fixtures.js';

/* src/icloud/gateway.ts: the login of the account reaches exactly one more host. */

const suite = davSuite();
const FILE = 'https://gateway.icloud.com/contacts/abc?x=1';
const BASIC = `Basic ${Buffer.from(`lab@icloud.com:${FAKE_PASSWORD}`).toString('base64')}`;

async function client() {
  const x = await suite.session();
  return (await x.registry.get('lab')).gateway!();
}

describe('gatewayUrl', () => {
  it('takes only https URLs of exactly this host on the default port', () => {
    expect(gatewayUrl(FILE)?.href).toBe(FILE);
    expect(gatewayUrl('https://gateway.icloud.com:443/a')?.href).toBe(
      'https://gateway.icloud.com/a',
    );
    for (const url of [
      'http://gateway.icloud.com/a',
      'https://gateway.icloud.com:8443/a',
      'https://gateway.icloud.com./a',
      'https://gateway.icloud.com.evil.example/a',
      'https://evil.gateway.icloud.com/a',
      'https://evilgateway.icloud.com/a',
      'https://gateway.icloud.com@evil.example/a',
      'https://user:pw@gateway.icloud.com/a',
      'https://evil.example/https://gateway.icloud.com/a',
      'https://evil.example\\@gateway.icloud.com/a',
      'https://gateway.icloud.com\\.evil.example/a',
      'https://gateway.icloud。com.evil.example/a',
      'https://gateway.\ticloud.com/a',
      '//gateway.icloud.com/a',
      'webcal://gateway.icloud.com/a',
      'file:///etc/passwd',
      'data:image/png;base64,AAAA',
      'https://caldav.icloud.com/a',
      `https://gateway.icloud.com/${'a'.repeat(5000)}`,
      '',
    ]) {
      expect(gatewayUrl(url), url).toBeUndefined();
    }
  });
});

describe('GatewayClient', () => {
  it('reads with GET and the login of the account', async () => {
    suite.onGateway = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(PNG);
    };
    const file = await (await client()).get(FILE);
    expect(file.content.equals(PNG)).toBe(true);
    expect(suite.gateway.requests).toHaveLength(1);
    expect(suite.gateway.requests[0]).toMatchObject({ method: 'GET', url: '/contacts/abc?x=1' });
    expect(suite.gateway.requests[0]!.headers.authorization).toBe(BASIC);
  });

  it('sends nothing for any other URL', async () => {
    const connections = suite.gateway.tcpConnections;
    const c = await client();
    for (const url of [`${suite.dav.url}/x`, 'https://evil.example/a', `${suite.gateway.url}/x`]) {
      await expect(c.get(url)).rejects.toMatchObject({ name: 'PolicyError' });
    }
    expect(suite.gateway.tcpConnections).toBe(connections);
    expect(suite.dav.requests).toHaveLength(0);
  });

  it('follows no redirect, not even to the same host', async () => {
    const c = await client();
    for (const target of [`${suite.dav.url}/stolen`, '/contacts/other']) {
      suite.onGateway = (_req, res) => {
        res.writeHead(302, { Location: target });
        res.end();
      };
      await expect(c.get(FILE)).rejects.toMatchObject({ code: 'redirect' });
    }
    expect(suite.gateway.requests).toHaveLength(2);
    expect(suite.dav.requests).toHaveLength(0);
  });

  it('limits the size and names no URL in an error', async () => {
    const c = await client();
    suite.onGateway = (_req, res) => {
      res.writeHead(200);
      res.end(Buffer.alloc(GATEWAY_MAX_BYTES + 1));
    };
    await expect(c.get(FILE)).rejects.toMatchObject({ code: 'too-large' });
    suite.onGateway = (_req, res) => {
      res.writeHead(401);
      res.end();
    };
    const err = await c.get(FILE).catch((e: unknown) => e as Error);
    expect(String(err)).toContain('HTTP 401');
    expect(String(err)).not.toContain('/contacts/');
  });

  it('is not there for an account on another server, its password must not go to Apple', async () => {
    const registry = createAccountRegistry(davSettings(suite.dav, suite.pki), {
      env: { [PASSWORD_ENV]: FAKE_PASSWORD },
    });
    await expect((await registry.get('lab')).gateway!()).rejects.toMatchObject({
      name: 'PolicyError',
    });
    await registry.close();
  });
});
