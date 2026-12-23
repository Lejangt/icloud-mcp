import { describe, expect, it } from 'vitest';
import { settingsSchema } from '../src/config/schema.js';
import {
  checkEtag,
  dav,
  decodeXmlText,
  findChild,
  mkcolBody,
  NS,
  parseMultistatus,
  parseXml,
  propfindBody,
  proppatchBody,
  qname,
  resolveHref,
  textContent,
} from '../src/icloud/dav.js';
import { isAppleDavHost, resolveEndpoints } from '../src/icloud/endpoints.js';

const apple = resolveEndpoints({});
const rules = { isAllowed: apple.isAllowed };
const base = new URL('https://caldav.icloud.com/123456/calendars/');

function endpointsOf(endpoints: Record<string, unknown>) {
  const s = settingsSchema.parse({
    version: 1,
    accounts: { a: { appleId: 'a@icloud.com', password: { source: 'keyring' }, endpoints } },
  });
  return resolveEndpoints(s.accounts.a!);
}

describe('endpoints and allowlist', () => {
  it('uses Apple defaults', () => {
    expect(apple.caldavUrl.href).toBe('https://caldav.icloud.com/');
    expect(apple.carddavUrl.href).toBe('https://contacts.icloud.com/');
    expect(apple.imap).toEqual({ host: 'imap.mail.me.com', port: 993 });
    expect(apple.smtp).toEqual({ host: 'smtp.mail.me.com', port: 587, security: 'starttls' });
    expect(apple.apple).toBe(true);
  });

  it('allows Apple DAV hosts and partition hosts on 443 only', () => {
    const ok = (u: string) => apple.isAllowed(new URL(u));
    expect(ok('https://caldav.icloud.com/x')).toBe(true);
    expect(ok('https://contacts.icloud.com/x')).toBe(true);
    expect(ok('https://p42-caldav.icloud.com/123/')).toBe(true);
    expect(ok('https://p123-contacts.icloud.com/123/')).toBe(true);
    expect(ok('https://P07-CALDAV.icloud.com/')).toBe(true);
    expect(ok('https://p1234-caldav.icloud.com/')).toBe(false);
    expect(ok('https://px-caldav.icloud.com/')).toBe(false);
    expect(ok('https://p42-mail.icloud.com/')).toBe(false);
    expect(ok('https://p42-caldav.icloud.com.evil.net/')).toBe(false);
    expect(ok('https://evil.net/p42-caldav.icloud.com')).toBe(false);
    expect(ok('https://caldav.icloud.com:8443/')).toBe(false);
    expect(ok('http://caldav.icloud.com/')).toBe(false);
    expect(ok('https://user:pw@caldav.icloud.com/')).toBe(false);
    expect(ok('https://www.icloud.com/')).toBe(false);
    expect(isAppleDavHost('caldav.icloud.com.')).toBe(true);
  });

  it('with endpoints allows the given hosts plus allowHosts, with their ports', () => {
    const e = endpointsOf({
      caldavUrl: 'https://dav.example.com:8443/dav/',
      carddavUrl: 'https://dav.example.com:8443/card/',
      allowHosts: ['shard.example.com', 'other.example.com:9443'],
    });
    const ok = (u: string) => e.isAllowed(new URL(u));
    expect(ok('https://dav.example.com:8443/x')).toBe(true);
    expect(ok('https://dav.example.com/x')).toBe(false);
    expect(ok('https://shard.example.com/x')).toBe(true);
    expect(ok('https://other.example.com:9443/x')).toBe(true);
    expect(ok('https://caldav.icloud.com/')).toBe(false);
    expect(e.apple).toBe(false);
    expect(e.allowlist()).toEqual([
      'dav.example.com:8443',
      'shard.example.com',
      'other.example.com:9443',
    ]);
  });

  it('keeps the Apple hosts when only one DAV URL is overridden', () => {
    const e = endpointsOf({ caldavUrl: 'https://127.0.0.1:8443/' });
    expect(e.isAllowed(new URL('https://127.0.0.1:8443/a'))).toBe(true);
    expect(e.isAllowed(new URL('https://contacts.icloud.com/a'))).toBe(true);
    expect(e.carddavUrl.href).toBe('https://contacts.icloud.com/');
  });
});

describe('XML parsing', () => {
  it('resolves namespaces by declaration, whatever the prefixes are', () => {
    const doc = parseXml(
      '<?xml version="1.0"?><Z:multistatus xmlns:Z="DAV:" xmlns:q="urn:ietf:params:xml:ns:caldav">' +
        '<Z:response><Z:href>/a/</Z:href><q:calendar-data>BEGIN</q:calendar-data></Z:response></Z:multistatus>',
    );
    expect(doc.name).toBe(dav('multistatus'));
    const response = findChild(doc, dav('response'))!;
    expect(textContent(findChild(response, dav('href')))).toBe('/a/');
    expect(findChild(response, qname(NS.CALDAV, 'calendar-data'))?.text).toBe('BEGIN');
  });

  it('handles default namespaces, redeclarations and no namespace', () => {
    const doc = parseXml(
      '<multistatus xmlns="DAV:"><response><x:prop xmlns:x="DAV:"><color xmlns="http://apple.com/ns/ical/">#FF0000</color><plain xmlns="">p</plain></x:prop></response></multistatus>',
    );
    const prop = findChild(findChild(doc, dav('response')), dav('prop'))!;
    expect(prop.children.map((c) => c.name)).toEqual([qname(NS.APPLE_ICAL, 'color'), 'plain']);
  });

  it('does not guess: a familiar prefix bound to another namespace stays foreign', () => {
    const doc = parseXml('<d:multistatus xmlns:d="urn:not-dav"/>');
    expect(doc.name).toBe('{urn:not-dav}multistatus');
    expect(() => parseMultistatus('<d:multistatus xmlns:d="urn:not-dav"/>', base, rules)).toThrow(
      /DAV:multistatus/,
    );
  });

  it('refuses undeclared prefixes, DOCTYPE, entities and malformed XML', () => {
    expect(() => parseXml('<d:multistatus/>')).toThrow(/not declared/);
    expect(() =>
      parseXml('<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "b">]><x xmlns="DAV:">&a;</x>'),
    ).toThrow(/DOCTYPE/);
    expect(() => parseXml('<!doctype x><x/>')).toThrow(/DOCTYPE/);
    expect(() => parseXml('<x xmlns="DAV:">&custom;</x>')).toThrow(/entit/);
    expect(() => parseXml('<x><y></x>')).toThrow(/well formed/);
    expect(() => parseXml('<a/><b/>')).toThrow();
  });

  it('decodes the predefined entities and character references only', () => {
    expect(decodeXmlText('a &lt;b&gt; &amp; &quot;c&quot; &apos;d&apos; &#65;&#x42;')).toBe(
      'a <b> & "c" \'d\' AB',
    );
    expect(() => decodeXmlText('&#0;')).toThrow(/invalid character/);
    expect(() => decodeXmlText('&#x110000;')).toThrow();
    const doc = parseXml('<x xmlns="DAV:"><![CDATA[a &amp; <b>]]></x>');
    expect(doc.text).toBe('a &amp; <b>');
  });

  it('limits nesting depth', () => {
    const deep = `${'<a>'.repeat(100)}${'</a>'.repeat(100)}`;
    expect(() => parseXml(deep)).toThrow(/nested too deeply/);
  });
});

describe('hrefs', () => {
  const ok = (href: string, within?: URL) =>
    resolveHref(href, base, { ...rules, ...(within ? { within } : {}) }).href;

  it('resolves relative and absolute hrefs on allowlisted hosts', () => {
    expect(ok('/123456/calendars/home/')).toBe('https://caldav.icloud.com/123456/calendars/home/');
    expect(ok('home/')).toBe('https://caldav.icloud.com/123456/calendars/home/');
    expect(ok('https://p42-caldav.icloud.com/123456/calendars/')).toBe(
      'https://p42-caldav.icloud.com/123456/calendars/',
    );
    expect(ok('/123456/calendars/home/event%20one.ics')).toBe(
      'https://caldav.icloud.com/123456/calendars/home/event%20one.ics',
    );
  });

  it('refuses dot segments, queries, fragments, control characters and foreign hosts', () => {
    for (const bad of [
      '/123456/calendars/../../other/',
      '/123456/calendars/%2e%2e/x/',
      '/123456/calendars/.%2E/x/',
      '/123456/./calendars/',
      '/a/b?x=1',
      '/a/b#frag',
      '/a/b%0a/',
      '/a/\u0001b/',
      '/a/b%2Fc/',
      '/a\\b/',
      '/a/%zz/',
      'https://evil.example/123456/',
      'http://caldav.icloud.com/123456/',
      '//evil.example/x',
      'https://user:pw@caldav.icloud.com/x',
      '',
      `/${'a'.repeat(3000)}`,
    ]) {
      expect(() => ok(bad), JSON.stringify(bad)).toThrow(/Invalid resource id or href/);
    }
  });

  it('enforces that an href stays below a given collection on the same origin', () => {
    const home = new URL('https://p42-caldav.icloud.com/123456/calendars/');
    expect(ok('https://p42-caldav.icloud.com/123456/calendars/work/1.ics', home)).toBe(
      'https://p42-caldav.icloud.com/123456/calendars/work/1.ics',
    );
    expect(ok('https://p42-caldav.icloud.com/123456/calendars', home)).toBe(
      'https://p42-caldav.icloud.com/123456/calendars',
    );
    expect(() => ok('https://p42-caldav.icloud.com/999999/calendars/', home)).toThrow(/outside/);
    expect(() => ok('https://p42-caldav.icloud.com/123456/calendarsX/', home)).toThrow(/outside/);
    expect(() => ok('https://caldav.icloud.com/123456/calendars/work/', home)).toThrow(/outside/);
  });
});

describe('multistatus', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<multistatus xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:A="http://apple.com/ns/ical/">
  <response>
    <href>/123456/calendars/work/</href>
    <propstat>
      <prop><displayname>Work &amp; Life</displayname><A:calendar-color>#00FF00</A:calendar-color></prop>
      <status>HTTP/1.1 200 OK</status>
    </propstat>
    <propstat>
      <prop><C:calendar-description/></prop>
      <status>HTTP/1.1 404 Not Found</status>
    </propstat>
  </response>
  <response>
    <href>https://evil.example/steal/</href>
    <propstat><prop><displayname>x</displayname></prop><status>HTTP/1.1 200 OK</status></propstat>
  </response>
  <response>
    <href>/123456/calendars/../../escape/</href>
    <status>HTTP/1.1 200 OK</status>
  </response>
  <response>
    <href>/123456/calendars/gone.ics</href>
    <status>HTTP/1.1 404 Not Found</status>
  </response>
  <sync-token>https://caldav.icloud.com/sync/42</sync-token>
</multistatus>`;

  it('returns properties by status, drops responses with bad hrefs and reads the sync token', () => {
    const ms = parseMultistatus(xml, base, rules);
    expect(ms.rejected).toBe(2);
    expect(ms.syncToken).toBe('https://caldav.icloud.com/sync/42');
    expect(ms.resources.map((r) => r.href)).toEqual([
      'https://caldav.icloud.com/123456/calendars/work/',
      'https://caldav.icloud.com/123456/calendars/gone.ics',
    ]);
    const work = ms.resources[0]!;
    expect(textContent(work.props.get(dav('displayname')))).toBe('Work & Life');
    expect(work.props.get(qname(NS.APPLE_ICAL, 'calendar-color'))?.text).toBe('#00FF00');
    expect(work.failed.get(qname(NS.CALDAV, 'calendar-description'))).toBe(404);
    expect(ms.resources[1]!.status).toBe(404);
  });

  it('applies the within rule to every response', () => {
    const ms = parseMultistatus(xml, base, {
      ...rules,
      within: new URL('https://caldav.icloud.com/123456/calendars/work/'),
    });
    expect(ms.resources.map((r) => r.href)).toEqual([
      'https://caldav.icloud.com/123456/calendars/work/',
    ]);
    expect(ms.rejected).toBe(3);
  });
});

describe('request bodies', () => {
  it('builds PROPFIND bodies with declared prefixes', () => {
    const body = propfindBody([
      dav('displayname'),
      qname(NS.CALDAV, 'calendar-home-set'),
      qname(NS.APPLE_ICAL, 'calendar-color'),
    ]);
    expect(body).toContain('xmlns:d="DAV:"');
    expect(body).toContain('xmlns:n0="urn:ietf:params:xml:ns:caldav"');
    expect(body).toContain('<n0:calendar-home-set/>');
    const parsed = parseXml(body);
    const prop = findChild(parsed, dav('prop'))!;
    expect(prop.children.map((c) => c.name)).toEqual([
      dav('displayname'),
      qname(NS.CALDAV, 'calendar-home-set'),
      qname(NS.APPLE_ICAL, 'calendar-color'),
    ]);
  });

  it('escapes text values so they cannot inject XML', () => {
    const body = proppatchBody({ [dav('displayname')]: '</d:displayname><d:evil/>&' }, [
      qname(NS.CALDAV, 'calendar-description'),
    ]);
    const parsed = parseXml(body);
    const set = findChild(findChild(parsed, dav('set')), dav('prop'))!;
    expect(set.children).toHaveLength(1);
    expect(textContent(set.children[0])).toBe('</d:displayname><d:evil/>&');
    expect(findChild(findChild(parsed, dav('remove')), dav('prop'))!.children).toHaveLength(1);
    const mk = parseXml(mkcolBody(qname(NS.CALDAV, 'mkcalendar'), { [dav('displayname')]: 'X' }));
    expect(mk.name).toBe(qname(NS.CALDAV, 'mkcalendar'));
  });

  it('rejects invalid property names and etags', () => {
    expect(() => propfindBody(['displayname'])).toThrow(/invalid property name/);
    expect(() => propfindBody(['{DAV:}a b'])).toThrow(/invalid property name/);
    expect(checkEtag('"abc"')).toBe('"abc"');
    expect(checkEtag('W/"abc"')).toBe('W/"abc"');
    for (const bad of ['abc', '"a"b"', '"a\r\nX-Evil: 1"', '*']) {
      expect(() => checkEtag(bad), bad).toThrow(/Invalid etag/);
    }
  });
});
