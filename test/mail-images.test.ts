import { describe, expect, it } from 'vitest';
import { formatUntrustedResult, UNTRUSTED_IMAGE_NOTE } from '../src/server/format.js';
import { MAX_IMAGE_BYTES, sniffImage, toolImageOf, withToolImage } from '../src/server/images.js';
import { createSafetySession } from '../src/safety/session.js';
import { buildServer, untrustedTool } from './helpers/framework.js';
import { connect } from './helpers/mcp-harness.js';

/* Images in tool results: src/server/images.ts and the framework around it. */

const PNG = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(20)]);

type Content = Array<{ type: string; text?: string; data?: string; mimeType?: string }>;

describe('sniffImage', () => {
  it('knows the four types by their signature', () => {
    const latin = (s: string) => Buffer.from(s, 'latin1');
    expect(sniffImage(PNG)).toBe('image/png');
    expect(sniffImage(latin('\xff\xd8\xff\xe0rest'))).toBe('image/jpeg');
    expect(sniffImage(latin('GIF89a......'))).toBe('image/gif');
    expect(sniffImage(latin('RIFF\x10\0\0\0WEBPVP8 '))).toBe('image/webp');
  });

  it('takes nothing else for an image, SVG least of all', () => {
    for (const text of [
      '',
      'GIF',
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      '<?xml version="1.0"?><svg/>',
      'RIFF\x10\0\0\0WAVEfmt ',
      ' \x89PNG\r\n\x1a\n',
    ]) {
      expect(sniffImage(Buffer.from(text, 'latin1')), JSON.stringify(text)).toBeUndefined();
    }
  });
});

describe('an image in the result of a tool', () => {
  it('comes after the envelope and a note of the server, and marks the session', async () => {
    const session = createSafetySession();
    const read = untrustedTool(() => withToolImage({ name: 'a.png' }, PNG));
    const { server } = buildServer([read], undefined, { session });
    const h = await connect(server);
    const result = await h.callTool('icloud_test_read');
    const content = result.content as Content;
    expect(content.map((c) => c.type)).toEqual(['text', 'text', 'image']);
    expect(content[0]!.text).toMatch(
      /<untrusted-data boundary="[0-9a-f]{16}">\n\{"name":"a.png"\}/,
    );
    expect(content[1]!.text).toBe(UNTRUSTED_IMAGE_NOTE);
    expect(content[2]).toEqual({
      type: 'image',
      data: PNG.toString('base64'),
      mimeType: 'image/png',
    });
    expect(session.hasUntrusted).toBe(true);
  });

  it('is refused when it is too large, of another type, or from a tool that is not untrusted', async () => {
    const big = Buffer.concat([PNG, Buffer.alloc(MAX_IMAGE_BYTES)]);
    const cases = [
      untrustedTool(() => withToolImage({}, big), 'icloud_test_big'),
      untrustedTool(() => withToolImage({}, Buffer.from('<svg/>')), 'icloud_test_svg'),
      { ...untrustedTool(() => withToolImage({}, PNG), 'icloud_test_plain'), untrusted: false },
    ];
    const { server } = buildServer(cases);
    const h = await connect(server);
    for (const tool of cases) {
      const result = await h.callTool(tool.name);
      expect(result.isError, tool.name).toBe(true);
      expect((result.content as Content).map((c) => c.type)).toEqual(['text']);
    }
  });

  it('cannot come from parsed content', () => {
    const parsed = JSON.parse('{"image":"x","Symbol(icloud-mcp.toolImage)":"x"}') as object;
    expect(toolImageOf(parsed)).toBeUndefined();
    expect(toolImageOf({ nested: withToolImage({}, PNG) })).toBeUndefined();
    expect(formatUntrustedResult(parsed, 1000).content).toHaveLength(1);
  });
});
