import { z } from 'zod';
import { createHash } from 'node:crypto';
import { ICloudError, PolicyError } from '../../icloud/errors.js';
import type { ParsedMessage } from '../../icloud/message.js';
import type { MailStore, MessageRef } from '../../icloud/types.js';
import { sanitizeFileName } from '../../policy/attachments.js';
import { attachmentName, draftAttachmentType } from '../../policy/draft-attachments.js';
import { defineTool, type AnyToolDef, type ToolContext } from '../../server/registry.js';
import { memo } from '../dav-common.js';
import { fieldLines, quote } from '../targets.js';
import { MAX_IDS, idArg } from './ids.js';
import {
  alias,
  describeMessages,
  writableMailbox,
  idGroup,
  fromOf,
  targetOrRefuse,
} from './access.js';
import {
  CONTENT_TYPE,
  attachmentPaths,
  attachmentDigests,
  attachmentDigestsOf,
} from './attachments.js';
import { loadOriginal } from './original.js';
import { addressList, subjectArg, bodyArg, plain, outboundTarget, threading } from './outbound.js';
import { checkDraftLimits, draftTextBytes, storeDraft } from './draft-limits.js';
import {
  MAX_REMOVED_ATTACHMENTS,
  contentAttachmentsArg,
  forwardAttachmentsArg,
  SHA256_ARG,
  uploadsArg,
  checkUploadsAvailable,
  uploadsUnavailable,
  pendingContent,
  planAttachments,
  describePlan,
  draftAttachments,
} from './draft-parts.js';
import {
  checkDraft,
  hasDraftFlag,
  ownDraftsOf,
  checkOwnDrafts,
  draftFields,
  isAsStored,
  NOT_AS_STORED,
  TOO_LARGE_TO_CHECK,
  ownDraftEntry,
  readDraft,
  NOT_RECORDED,
  notADraft,
  loadDraft,
  mergedDraft,
  keptAttachments,
  removedParts,
  keptThreading,
  lostInRebuild,
  draftIdOf,
} from './drafts.js';

/*
 * Tools for drafts: upload links, create, update, delete. Nothing here sends,
 * icloud_draft_send is in draft-send.ts.
 */

/** Name and type of an upload after the rules for attachments. */
function uploadFile(args: { filename: string; contentType?: string | undefined }) {
  const label = `The attachment ${quote(sanitizeFileName(args.filename))}`;
  const filename = attachmentName(args.filename, label);
  return { filename, contentType: draftAttachmentType(args.contentType, filename, label) };
}

const changedArg = z
  .string()
  .regex(/^[0-9a-f]{64}$/)
  .optional()
  .describe(
    'Set by the server when a draft is no longer what it stored: the user is asked then. Leave it out.',
  );

/** Why a call with a draft that is not as stored, or cannot be checked, asks. False for any other call. */
function asksForChanged(args: {
  changedSha256?: string | undefined;
  tooLarge?: true | undefined;
}): string | false {
  const reasons = [
    ...(args.changedSha256 !== undefined ? [NOT_AS_STORED] : []),
    ...(args.tooLarge !== undefined ? [TOO_LARGE_TO_CHECK] : []),
  ];
  if (reasons.length === 0) return false;
  return `a draft is not touched without the user when ${reasons.join(', or when ')}`;
}

/** A draft of a delete call that is not as this server stored it, or too large to tell. */
interface ChangedDraft {
  id: string;
  /** Digest and content, undefined for a draft too large to be read. */
  digest?: string;
  content?: { message: ParsedMessage; sizes: Map<string, number> };
}

/** The drafts that are not known to be as stored. Read one after the other, only what a question shows is kept. */
async function changedDrafts(
  ctx: ToolContext,
  store: MailStore,
  refs: Array<{ id: string; ref: MessageRef; messageId: string }>,
): Promise<ChangedDraft[]> {
  const out: ChangedDraft[] = [];
  for (const { id, ref, messageId } of refs) {
    ctx.signal.throwIfAborted();
    try {
      const { message, contents, digest } = await readDraft(ctx, store, ref);
      if (isAsStored(ctx, { messageId, digest })) continue;
      const sizes = new Map([...contents].map(([part, content]) => [part, content.length]));
      out.push({ id, digest, content: { message, sizes } });
    } catch (err) {
      if (!(err instanceof ICloudError) || err.code !== 'too-large') throw err;
      out.push({ id });
    }
  }
  return out;
}

/** The drafts of a delete call, each one stored by this server, everything checked. Once per call. */
function draftDeletePlan(ctx: ToolContext, ids: string[]) {
  return memo(ctx, 'draft-delete', () => planDraftDelete(ctx, ids));
}

async function planDraftDelete(ctx: ToolContext, ids: string[]) {
  const store = await ctx.account.imap();
  const group = await idGroup(ctx, store, ids);
  const drafts = await writableMailbox(ctx, store, 'drafts');
  if (group.mailbox !== drafts) throw notADraft(group.ids[0]!);
  const trash = await writableMailbox(ctx, store, 'trash');
  if (trash === drafts) {
    throw new PolicyError('The trash and the Drafts mailbox are the same mailbox.', 'invalid');
  }
  const found = await store.summaries(drafts, group.uidValidity, group.uids);
  const byUid = new Map(found.map((s) => [s.ref.uid, s]));
  for (const [i, uid] of group.uids.entries()) {
    const s = byUid.get(uid);
    if (!s) {
      throw new PolicyError(
        `Draft ${quote(group.ids[i]!)} was not found, it may have been sent, moved or deleted. Nothing was moved, list the drafts again.`,
        'not-found',
      );
    }
    if (!hasDraftFlag(s.flags)) throw notADraft(group.ids[i]!);
  }
  const messageIds = await checkOwnDrafts(
    ctx,
    store,
    drafts,
    group.uidValidity,
    group.uids,
    group.ids,
  );
  const changed = await changedDrafts(
    ctx,
    store,
    group.uids.map((uid, i) => ({
      id: group.ids[i]!,
      ref: { mailbox: drafts, uidValidity: group.uidValidity, uid },
      messageId: messageIds[i]!,
    })),
  );
  return { store, group, drafts, trash, messageIds, changed };
}

/** The changed drafts of a delete call in full, the text of a single one at the end of the question. */
function describeChanged(changed: ChangedDraft[]): string {
  if (changed.length === 0) return '';
  const blocks = changed.map(({ id, content }) => {
    if (!content) return `\ndraft ${quote(id)}: ${TOO_LARGE_TO_CHECK}. Its content is not shown`;
    const lines = fieldLines(
      draftFields(content.message, (part) => content.sizes.get(part) ?? 0),
      changed.length > 1,
    );
    return `\nnow in draft ${quote(id)}, ${NOT_AS_STORED}:\n${lines}`;
  });
  return blocks.join('');
}

export const draftTools: AnyToolDef[] = [
  defineTool({
    name: 'icloud_draft_upload',
    category: 'mail',
    title: 'Get an upload link for a draft attachment',
    description:
      'Get a one time link to upload a file for a draft attachment with HTTP PUT, instead of passing its ' +
      'content as base64 in attachmentContent. Use it for files that exist in your own environment (a PDF ' +
      'you built, for example): base64 in a call costs many tokens and is slow. Your environment must reach ' +
      'the host of the link over HTTPS (in a sandbox, its network allowlist must include that host). If ' +
      'it cannot, use attachmentContent, or forwardAttachments for files that arrived by mail. Steps: call ' +
      'this tool with the file name, run the returned command (curl -T <file> <url>), then pass the ' +
      'uploadId in uploads of icloud_draft_create or icloud_draft_update. The link works once and expires ' +
      'after a few minutes (expiresAt), a failed upload needs a new link. The upload can be attached to ' +
      'several drafts until it expires (hours, http.uploads.keepHours), only by this client. Give sha256 ' +
      'and bytes when you know them, the server then refuses a different file. The same name and type ' +
      'rules as for attachmentContent apply, a PDF must start with %PDF-. Works only over the HTTP ' +
      'transport of a server with a public URL. Nothing is stored in iCloud and nothing is sent.',
    // Write, not read: it lets a client put files on the server, and links only make sense where
    // drafts can be stored, so read-only mode and read-only profiles do not offer it. Local: an
    // upload belongs to the client, not to an account, the draft tools check the account.
    access: 'write',
    local: true,
    input: {
      filename: z
        .string()
        .min(1)
        .max(255)
        .describe(
          'File name the attachment gets, for example "cover-letter.pdf". The same rules as for ' +
            'attachmentContent: names that can run code, web pages, SVG, XML and mail messages are refused.',
        ),
      contentType: z
        .string()
        .regex(CONTENT_TYPE)
        .optional()
        .describe('MIME type such as application/pdf. Default: derived from the file name.'),
      sha256: z
        .string()
        .regex(SHA256_ARG)
        .optional()
        .describe('SHA-256 of the file in hex (sha256sum). The upload is refused when it differs.'),
      bytes: z
        .number()
        .int()
        .min(1)
        .max(1024 ** 3)
        .optional()
        .describe('Size of the file in bytes. The upload is refused when it differs.'),
    },
    confirmTarget: (args, ctx) =>
      targetOrRefuse(async () => {
        if (!ctx.uploads) throw uploadsUnavailable();
        const { filename, contentType } = uploadFile(args);
        return (
          `a link to upload the file ${quote(filename)} (${quote(contentType)}` +
          `${args.bytes !== undefined ? `, ${args.bytes} bytes` : ''}) to this server for a draft`
        );
      }),
    handler: async (args, ctx) => {
      const access = ctx.uploads;
      if (!access) throw uploadsUnavailable();
      const { filename, contentType } = uploadFile(args);
      const link = access.issue({
        filename,
        contentType,
        ...(args.sha256 !== undefined ? { sha256: args.sha256.toLowerCase() } : {}),
        ...(args.bytes !== undefined ? { bytes: args.bytes } : {}),
      });
      // The id only: the link is the credential and never reaches the audit log.
      ctx.audit({ uploadIds: [link.uploadId], attachments: [filename] });
      const shellName = filename.replace(/'/g, `'\\''`);
      return {
        uploadId: link.uploadId,
        url: link.url,
        method: 'PUT',
        expiresAt: link.expiresAt,
        maxBytes: link.maxBytes,
        filename,
        contentType,
        command: `curl --fail-with-body -sS -T '${shellName}' '${link.url}'`,
        note:
          `Replace '${shellName}' in command with the path of the file. The link works once, until ` +
          `expiresAt. The answer of the upload is JSON with uploadId, bytes and sha256. Then call ` +
          `icloud_draft_create or icloud_draft_update with uploads: ["${link.uploadId}"]. The upload ` +
          `can be attached for ${access.keepHours} hours.`,
      };
    },
  }),

  defineTool({
    name: 'icloud_draft_create',
    category: 'mail',
    title: 'Create a draft',
    description:
      'Store a new plain text draft in the Drafts mailbox, nothing is sent. The user reviews and sends it in ' +
      'the Mail app. Returns the id of the draft. To fix a draft created before, use icloud_draft_update ' +
      'instead of creating another one. The From address must be one of mail.senders, the recipients must ' +
      'be allowed by mail.recipients. Attachments: content given in the call (attachmentContent), files ' +
      'uploaded over a link of icloud_draft_upload (uploads, best for files on your own disk), ' +
      'attachments of messages in the mailboxes (forwardAttachments), or files from attachments.uploadDirs ' +
      '(attachments, only these make the user confirm the draft). Web pages, SVG images, XML and mail ' +
      'messages (eml, msg, message/*) are refused as ' +
      'attachments. The server records the draft as one it created (in a list on the server, nothing is ' +
      'added to the draft), only such drafts can be changed or deleted with icloud_draft_update and ' +
      'icloud_draft_delete. Stored drafts per hour are limited by safety.drafts.',
    access: 'write',
    input: {
      to: addressList.default([]),
      cc: addressList.optional(),
      bcc: addressList.optional(),
      from: z
        .string()
        .max(320)
        .optional()
        .describe('From address, default the account mail address.'),
      subject: subjectArg,
      body: bodyArg,
      inReplyTo: idArg
        .optional()
        .describe('Id of a message this draft answers, for the threading headers.'),
      attachments: attachmentPaths,
      attachmentSha256: attachmentDigests,
      attachmentContent: contentAttachmentsArg,
      forwardAttachments: forwardAttachmentsArg,
      uploads: uploadsArg,
    },
    prepare: async (args, ctx) => {
      // Refused drafts are refused before a question, and the digests pin the files to it.
      checkDraft(ctx, args);
      pendingContent(args.attachmentContent);
      checkUploadsAvailable(ctx, args);
      const rest = { ...args };
      delete rest.attachmentSha256;
      const digests = await attachmentDigestsOf(ctx, args.attachments);
      return { ...rest, ...(digests !== undefined ? { attachmentSha256: digests } : {}) };
    },
    // Files leave the upload directories into the mailbox, from where any client can send them.
    // Content of the call and attachments of other messages are in the account or the call already.
    needsConfirmation: (args) => (args.attachments?.length ?? 0) > 0,
    // Stores one more draft, which the user can delete.
    reversible: true,
    confirmTarget: (args, ctx) =>
      targetOrRefuse(async () => {
        checkDraft(ctx, args);
        checkDraftLimits(ctx);
        const plan = await planAttachments(ctx, args, draftTextBytes(args));
        return outboundTarget(ctx, {
          from: fromOf(ctx, args.from),
          context: 'draft in the Drafts mailbox, nothing is sent',
          to: args.to,
          ...(args.cc ? { cc: args.cc } : {}),
          ...(args.bcc ? { bcc: args.bcc } : {}),
          subject: args.subject,
          body: args.body,
          attachments: describePlan(plan),
        });
      }),
    handler: async (args, ctx) => {
      const sender = checkDraft(ctx, args);
      checkDraftLimits(ctx);
      const store = await ctx.account.imap();
      const drafts = await writableMailbox(ctx, store, 'drafts');
      const threadingHeaders = args.inReplyTo
        ? threading((await loadOriginal(ctx, args.inReplyTo)).message)
        : {};
      const plan = await planAttachments(ctx, args, draftTextBytes(args));
      const attachments = await draftAttachments(ctx, plan, args);
      const sources = [...new Set(plan.forwarded.map((a) => a.from))];
      ctx.audit({
        mailbox: drafts,
        sender,
        ...(sources.length > 0 ? { messageIds: sources } : {}),
        ...(attachments.length > 0 ? { attachments: attachments.map((a) => a.filename) } : {}),
      });
      const source = await (
        await ctx.account.smtp()
      ).build(
        {
          from: { address: sender },
          to: plain(args.to),
          cc: plain(args.cc ?? []),
          bcc: plain(args.bcc ?? []),
          subject: args.subject,
          text: args.body,
          ...threadingHeaders,
          attachments,
        },
        { keepBcc: true },
      );
      const entry = await ownDraftEntry(source);
      const res = await storeDraft(ctx, store, drafts, source);
      const recorded = ownDraftsOf(ctx).record(alias(ctx), entry);
      const id = draftIdOf(res);
      // The alias, the server's name of the drafts mailbox is text from iCloud.
      return {
        stored: true,
        mailbox: 'drafts',
        ...(id !== undefined ? { id } : {}),
        attachments: attachments.length,
        ...(recorded ? {} : { recorded: false, recordNote: NOT_RECORDED }),
      };
    },
  }),

  defineTool({
    name: 'icloud_draft_update',
    category: 'mail',
    title: 'Change a draft',
    description:
      'Change a draft that this server created (icloud_draft_create or an earlier update): recipients, ' +
      'sender, subject, text or attachments. Use it to correct such a draft instead of creating a new one ' +
      'and leaving the old one behind. Drafts the user wrote are refused, the user edits them in the Mail ' +
      'app. Every argument is optional, what is left out keeps the value of the old draft, and the ' +
      'attachments of the old draft stay unless removeAttachments names them. IMAP cannot edit a message, ' +
      'so a new draft is stored and the old one is moved to the trash, where the user can restore it: the ' +
      'result has the new id, use it for further changes. The new version keeps addresses, subject, plain ' +
      'text, threading and attachments only: the result lists in lost what it no longer has (display ' +
      'names, Reply-To, other headers, inline parts that became normal attachments, HTML formatting), tell ' +
      'the user about it. A draft with formatted (HTML) text needs the complete new text in body. Nothing ' +
      'is sent. Attachments as for icloud_draft_create (attachmentContent, uploads, forwardAttachments, ' +
      'attachments). The same checks and limits as for icloud_draft_create apply. The user confirms only ' +
      'files from attachments.uploadDirs and the change of a draft that is no longer what this server ' +
      'stored, because the user edited it in a mail app: without anyone to ask that is refused. Needs ' +
      'mailboxes.write on Drafts and the trash.',
    access: 'write',
    input: {
      id: idArg.describe(
        'Id of a draft this server created, as icloud_draft_create, icloud_draft_update or ' +
          'icloud_message_list return it.',
      ),
      to: addressList
        .optional()
        .describe('New To addresses, replacing the old ones. [] removes all.'),
      cc: addressList
        .optional()
        .describe('New Cc addresses, replacing the old ones. [] removes all.'),
      bcc: addressList
        .optional()
        .describe('New Bcc addresses, replacing the old ones. [] removes all.'),
      from: z.string().max(320).optional().describe('New From address, one of mail.senders.'),
      subject: subjectArg.optional().describe('New subject.'),
      body: bodyArg.optional().describe('New plain text body, replacing the whole old text.'),
      inReplyTo: idArg
        .optional()
        .describe(
          'Id of a message this draft answers, replaces the threading headers of the old draft.',
        ),
      removeAttachments: z
        .array(z.string().min(1).max(255))
        .max(MAX_REMOVED_ATTACHMENTS)
        .optional()
        .describe(
          'Attachments of the old draft to leave out, each by partId or file name as icloud_message_get lists them.',
        ),
      attachments: attachmentPaths,
      attachmentSha256: attachmentDigests,
      attachmentContent: contentAttachmentsArg,
      forwardAttachments: forwardAttachmentsArg,
      uploads: uploadsArg,
      changedSha256: changedArg,
    },
    prepare: async (args, ctx) => {
      pendingContent(args.attachmentContent);
      checkUploadsAvailable(ctx, args);
      const rest = { ...args };
      delete rest.attachmentSha256;
      delete rest.changedSha256;
      const digests = await attachmentDigestsOf(ctx, args.attachments);
      const draft = await loadDraft(ctx, args.id);
      return {
        ...rest,
        ...(digests !== undefined ? { attachmentSha256: digests } : {}),
        ...(isAsStored(ctx, draft) ? {} : { changedSha256: draft.sha256 }),
      };
    },
    alwaysConfirm: asksForChanged,
    // The old draft goes to the trash as it is.
    reversible: true,
    // As for icloud_draft_create: only files of the upload directories leave the machine.
    needsConfirmation: (args) => (args.attachments?.length ?? 0) > 0,
    confirmTarget: (args, ctx) =>
      targetOrRefuse(async () => {
        checkDraftLimits(ctx);
        const draft = await loadDraft(ctx, args.id);
        const fields = mergedDraft(draft, args);
        checkDraft(ctx, fields);
        const plan = await planAttachments(
          ctx,
          args,
          draftTextBytes(fields),
          keptAttachments(draft, args.removeAttachments),
        );
        let old = '';
        if (args.changedSha256 !== undefined) {
          const lost = lostInRebuild(draft, args, removedParts(draft, args.removeAttachments));
          const now = draftFields(draft.message, (part) => draft.contents.get(part)?.length ?? 0);
          old =
            `replace draft ${quote(args.id)}, ${NOT_AS_STORED}. It holds now:\n${fieldLines(now, true)}\n` +
            (lost.length > 0 ? `the new version loses: ${lost.join(', ')}\n` : '') +
            'the new version:\n';
        }
        const target = await outboundTarget(ctx, {
          from: fromOf(ctx, fields.from),
          context: `new version of draft ${quote(args.id)}, the old one goes to the trash, nothing is sent`,
          to: fields.to,
          cc: fields.cc,
          bcc: fields.bcc,
          subject: fields.subject,
          body: fields.body,
          attachments: describePlan(plan),
        });
        return old + target;
      }),
    handler: async (args, ctx) => {
      checkDraftLimits(ctx);
      const store = await ctx.account.imap();
      const draft = await loadDraft(ctx, args.id);
      const trash = await writableMailbox(ctx, store, 'trash');
      if (trash === draft.drafts) {
        throw new PolicyError('The trash and the Drafts mailbox are the same mailbox.', 'invalid');
      }
      const fields = mergedDraft(draft, args);
      const sender = checkDraft(ctx, fields);
      const threadingHeaders = args.inReplyTo
        ? threading((await loadOriginal(ctx, args.inReplyTo)).message)
        : keptThreading(draft.message);
      const kept = keptAttachments(draft, args.removeAttachments);
      const plan = await planAttachments(ctx, args, draftTextBytes(fields), kept);
      const attachments = await draftAttachments(ctx, plan, args);
      const sources = [...new Set(plan.forwarded.map((a) => a.from))];
      const lost = lostInRebuild(draft, args, removedParts(draft, args.removeAttachments));
      ctx.audit({
        mailbox: draft.drafts,
        targetMailbox: trash,
        sender,
        messageIds: [draft.id, ...sources],
        ...(attachments.length > 0 ? { attachments: attachments.map((a) => a.filename) } : {}),
      });
      const source = await (
        await ctx.account.smtp()
      ).build(
        {
          from: { address: sender },
          to: plain(fields.to),
          cc: plain(fields.cc),
          bcc: plain(fields.bcc),
          subject: fields.subject,
          text: fields.body,
          ...threadingHeaders,
          attachments,
        },
        { keepBcc: true },
      );
      const entry = await ownDraftEntry(source);
      const res = await storeDraft(ctx, store, draft.drafts, source);
      const id = draftIdOf(res);
      const own = ownDraftsOf(ctx);
      const result = {
        updated: true,
        mailbox: 'drafts',
        ...(id !== undefined
          ? { id }
          : {
              note: 'The server did not report the id of the new draft, list the drafts mailbox for it.',
            }),
        previousId: args.id,
        attachments: attachments.length,
        ...(lost.length > 0 ? { lost } : {}),
      };
      try {
        await store.move(draft.drafts, draft.ref.uidValidity, [draft.ref.uid], trash);
      } catch (err) {
        ctx.log(
          `draft stored, but moving the old draft to the trash failed: ${err instanceof Error ? err.message : 'error'}`,
        );
        // The old draft stays on the list, so icloud_draft_delete can still trash it.
        const recorded = own.record(alias(ctx), entry);
        return {
          ...result,
          ...(recorded ? {} : { recorded: false, recordNote: NOT_RECORDED }),
          previousTrashed: false,
          warning:
            'The new draft is stored, but the old draft could not be moved to the trash, so both exist now. ' +
            'Remove the old one with icloud_draft_delete and previousId. Do not call icloud_draft_update ' +
            'for it again, that would store a third version.',
        };
      }
      // The new version takes the place of the old one on the list.
      const recorded = own.record(alias(ctx), { ...entry, remove: [draft.messageId] });
      return {
        ...result,
        ...(recorded ? {} : { recorded: false, recordNote: NOT_RECORDED }),
        previousTrashed: true,
        trash: 'trash',
      };
    },
  }),

  defineTool({
    name: 'icloud_draft_delete',
    category: 'mail',
    title: 'Delete drafts',
    description:
      'Move drafts that this server created to the trash (Deleted Messages), where the user can restore ' +
      'them, for example a draft you created by mistake or that is no longer needed. Only messages in the ' +
      'Drafts mailbox with the \\Draft flag that icloud_draft_create or icloud_draft_update stored: drafts ' +
      'the user wrote are refused. Never deletes permanently and never touches other messages: if any id ' +
      'is refused, nothing is moved. When a draft is no longer what this server stored, because the user ' +
      'edited it in a mail app, the user is asked, without anyone to ask the call is refused: delete the ' +
      'other drafts without it. Needs mailboxes.write on Drafts and the trash.',
    // Write, not destructive: like icloud_message_trash the drafts only move to the trash, from
    // where the user restores them, nothing is lost. Allowed by preset (src/config/levels.ts): an
    // unattended agent that cleans up its own drafts has nobody to ask.
    access: 'write',
    input: {
      ids: z
        .array(idArg)
        .min(1)
        .max(MAX_IDS)
        .describe(
          'Ids of drafts this server created, as icloud_draft_create, icloud_draft_update or ' +
            'icloud_message_list on drafts return them.',
        ),
      changedSha256: changedArg,
      tooLarge: z
        .literal(true)
        .optional()
        .describe(
          'Set by the server when a draft is too large to check whether it changed: the user is asked then. ' +
            'Leave it out.',
        ),
    },
    prepare: async (args, ctx) => {
      const { changed } = await draftDeletePlan(ctx, args.ids);
      const rest = { ...args };
      delete rest.changedSha256;
      delete rest.tooLarge;
      const edited = changed.filter((d) => d.digest !== undefined);
      const state = JSON.stringify(edited.map((d) => [d.id, d.digest]));
      return {
        ...rest,
        ...(edited.length > 0
          ? { changedSha256: createHash('sha256').update(state).digest('hex') }
          : {}),
        ...(edited.length < changed.length ? { tooLarge: true as const } : {}),
      };
    },
    alwaysConfirm: asksForChanged,
    reversible: true,
    confirmTarget: (args, ctx) =>
      targetOrRefuse(async () => {
        const { trash, changed } = await draftDeletePlan(ctx, args.ids);
        return (
          `move drafts to the trash ${quote(trash)}: ${await describeMessages(ctx, args.ids)}` +
          describeChanged(changed)
        );
      }),
    handler: async (args, ctx) => {
      const { store, group, drafts, trash, messageIds } = await draftDeletePlan(ctx, args.ids);
      ctx.audit({ mailbox: drafts, targetMailbox: trash, messageIds: group.ids });
      await store.move(drafts, group.uidValidity, group.uids, trash);
      // Trashed drafts leave the list. A failed write only leaves entries that expire.
      ownDraftsOf(ctx).record(alias(ctx), { remove: messageIds });
      // The alias, the server's name of the trash is text from iCloud.
      return { trashed: group.ids, trash: 'trash' };
    },
  }),
];
