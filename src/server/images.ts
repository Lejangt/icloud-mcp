/*
 * Images in tool results. A tool attaches the bytes with withToolImage, the
 * framework (server.ts) checks them and adds them as MCP image content next
 * to the untrusted data envelope, with a note that the picture is third
 * party content as well: a picture can show text with instructions, and no
 * scan of this server reads it. Only tools with `untrusted: true` may
 * return one, so every image also marks the session.
 */

/**
 * Largest image returned to the client. Base64 adds a third, and the whole
 * result travels in one JSON message and stays in the context of the model.
 */
export const MAX_IMAGE_BYTES = 1024 * 1024;

export type ImageType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

/**
 * The image type by the signature of the content, never by a name or a
 * declared type, both are chosen by the sender. SVG has no signature and is
 * never an image here: it is a document that can carry script and links.
 */
export function sniffImage(content: Buffer): ImageType | undefined {
  const ascii = (start: number, end: number) => content.toString('latin1', start, end);
  if (ascii(0, 8) === '\x89PNG\r\n\x1a\n') return 'image/png';
  if (ascii(0, 3) === '\xff\xd8\xff') return 'image/jpeg';
  if (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a') return 'image/gif';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  return undefined;
}

/** A symbol like TOOL_SAFETY, so no parsed content can set it. */
const TOOL_IMAGE: unique symbol = Symbol('icloud-mcp.toolImage');

/**
 * A copy of the result object that carries an image for the client. Only
 * the top level object of a result is looked at, one image per call.
 */
export function withToolImage<T extends object>(result: T, content: Buffer): T {
  return { ...result, [TOOL_IMAGE]: content };
}

/** The image a tool attached to its result, undefined for none. */
export function toolImageOf(result: unknown): Buffer | undefined {
  if (result === null || typeof result !== 'object') return undefined;
  const content = (result as Record<PropertyKey, unknown>)[TOOL_IMAGE];
  return Buffer.isBuffer(content) ? content : undefined;
}
