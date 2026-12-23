import { createHash } from 'node:crypto';
import { z } from 'zod';
import { PolicyError } from '../../icloud/errors.js';
import type { OutgoingAttachment } from '../../icloud/types.js';
import {
  type AttachmentStore,
  createAttachmentStore,
  protectedFilesOf,
} from '../../policy/attachments.js';
import type { ToolContext } from '../../server/registry.js';
import { quote } from '../targets.js';

/*
 * Attachments from local files (attachments.uploadDirs), for sent messages and drafts.
 */

const MAX_ATTACHMENTS = 10;

export const CONTENT_TYPE = /^[a-z0-9!#$&^_.+-]{1,64}\/[a-z0-9!#$&^_.+-]{1,64}$/i;

export function attachmentStore(ctx: ToolContext): AttachmentStore {
  // Without the registry's store (test fakes) the files the settings protect stay protected.
  return (
    ctx.account.attachments?.() ??
    createAttachmentStore(ctx.settings.attachments, {
      protectedFiles: protectedFilesOf(ctx.settings),
    })
  );
}

export const attachmentPaths = z
  .array(z.string().min(1).max(4096))
  .max(MAX_ATTACHMENTS)
  .optional()
  .describe(
    'Absolute paths of local files to attach. Only files inside attachments.uploadDirs of the settings are allowed.',
  );

export const attachmentDigests = z
  .array(z.string().regex(/^[0-9a-f]{64}$/))
  .max(MAX_ATTACHMENTS)
  .optional()
  .describe('Set by the server to pin the attachment content to the confirmation. Leave it out.');

function sha256(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function tooLargeTogether(ctx: ToolContext): PolicyError {
  return new PolicyError(
    `The attachments have more than attachments.maxUploadBytes (${ctx.settings.attachments.maxUploadBytes}) bytes together.`,
    'too-large',
  );
}

/**
 * Checks and reads the attachments, the digests pin their content for the
 * confirmation. Every path is checked before any file is read, so a refused
 * or too large set costs no reading.
 */
export async function attachmentDigestsOf(ctx: ToolContext, paths: string[] | undefined) {
  if (!paths || paths.length === 0) return undefined;
  const store = attachmentStore(ctx);
  let total = 0;
  for (const p of paths) total += (await store.resolveUploadFile(p)).size;
  if (total > ctx.settings.attachments.maxUploadBytes) throw tooLargeTogether(ctx);
  const out: string[] = [];
  for (const p of paths) out.push(sha256((await store.readUploadFile(p)).content));
  return out;
}

/**
 * Reads the attachments for sending. Every failure here happens before
 * anything is sent, so it is marked to give the rate limit slot back.
 */
export async function readAttachments(
  ctx: ToolContext,
  paths: string[] | undefined,
  digests: string[] | undefined,
): Promise<OutgoingAttachment[]> {
  if (!paths || paths.length === 0) return [];
  const store = attachmentStore(ctx);
  const out: OutgoingAttachment[] = [];
  let total = 0;
  for (const [i, p] of paths.entries()) {
    const file = await store.readUploadFile(p);
    if (digests !== undefined && digests[i] !== sha256(file.content)) {
      throw new PolicyError(
        'An attachment changed after it was checked, nothing was sent. Call the tool again.',
        'changed',
      );
    }
    total += file.size;
    if (total > ctx.settings.attachments.maxUploadBytes) throw tooLargeTogether(ctx);
    out.push({ filename: file.name, content: file.content });
  }
  return out;
}

export async function describeUploads(
  ctx: ToolContext,
  paths: string[] | undefined,
): Promise<string[]> {
  if (!paths || paths.length === 0) return [];
  const store = attachmentStore(ctx);
  const lines: string[] = [];
  for (const p of paths) {
    // The real path, symlinks resolved, is the file that is read, the name alone could hide which one.
    const file = await store.resolveUploadFile(p);
    lines.push(`${quote(file.name)} from ${quote(file.path)} (${file.size} bytes)`);
  }
  return lines;
}
