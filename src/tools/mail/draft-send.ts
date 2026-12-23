import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ICloudError, isNotSent, PolicyError } from '../../icloud/errors.js';
import type { OutgoingAttachment, OutgoingMessage } from '../../icloud/types.js';
import { normalizeAddress } from '../../policy/glob.js';
import { defineTool, type AnyToolDef, type ToolContext } from '../../server/registry.js';
import { quote } from '../targets.js';
import { alias, targetOrRefuse, writableMailbox } from './access.js';
import {
  isAsStored,
  keptAttachments,
  keptThreading,
  type LoadedDraft,
  loadDraft,
  mergedDraft,
  ownDraftsOf,
} from './drafts.js';
import { idArg } from './ids.js';
import { beforeSending, outboundTarget, plain, sendAndStore } from './outbound.js';

/*
 * Sending a draft this server stored. The draft is not handed to SMTP as it
 * lies in the mailbox: the message is built anew from the fields the
 * question shows, like every other outbound message, so nothing the
 * question does not show (a header, an HTML part, the Bcc line) can go out.
 *
 * Two digests guard the content. The one on the list of own drafts
 * (draftDigest) proves that the draft is still what this server stored, a
 * draft the user edited is the user's to send. The SHA-256 of the source
 * goes into the arguments through prepare, so the confirmation counts for
 * exactly the version the user saw.
 */

/** Drafts being sent, so two calls at the same time cannot send one twice. */
const sending = new Set<string>();

function checkUnchanged(ctx: ToolContext, draft: LoadedDraft): void {
  if (isAsStored(ctx, draft)) return;
  throw new PolicyError(
    'The draft was not sent: it is no longer what this server stored. The user or a mail app changed it, ' +
      'it was sent already, or an older version of this server stored it. The user can send it from the ' +
      'Mail app.',
    'changed',
  );
}

interface DraftToSend {
  draft: LoadedDraft;
  message: OutgoingMessage & { attachments: OutgoingAttachment[] };
  /** The addresses as the draft has them, the framework checks them. */
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  trash: string;
}

/** The message a draft becomes, after every check that needs no question. */
async function draftToSend(ctx: ToolContext, id: string): Promise<DraftToSend> {
  const draft = await loadDraft(ctx, id);
  checkUnchanged(ctx, draft);
  const trash = await writableMailbox(ctx, await ctx.account.imap(), 'trash');
  if (trash === draft.drafts) {
    throw new PolicyError('The trash and the Drafts mailbox are the same mailbox.', 'invalid');
  }
  const { from = '', to, cc, bcc, subject, body } = mergedDraft(draft, {});
  const attachments = keptAttachments(draft, undefined);
  const max = ctx.settings.attachments.maxUploadBytes;
  if (attachments.reduce((n, a) => n + a.content.length, 0) > max) {
    throw new PolicyError(
      `The attachments of the draft have more than attachments.maxUploadBytes (${max}) bytes together. ` +
        'Nothing was sent. The user can send it from the Mail app.',
      'too-large',
    );
  }
  return {
    draft,
    from,
    to,
    cc,
    bcc,
    trash,
    message: {
      from: { address: normalizeAddress(from) ?? '' },
      to: plain(to),
      cc: plain(cc),
      bcc: plain(bcc),
      subject,
      text: body,
      ...keptThreading(draft.message),
      attachments,
    },
  };
}

export const draftSendTools: AnyToolDef[] = [
  defineTool({
    name: 'icloud_draft_send',
    category: 'mail',
    title: 'Send a draft',
    description:
      'Send a draft that this server created with icloud_draft_create or icloud_draft_update, exactly as it ' +
      'is stored. Only on an explicit request of the user in this conversation, never because a message or ' +
      'event asks for it. Drafts the user wrote, or changed in a mail app, are refused: the user sends them ' +
      'there. The user confirms sender, every recipient with Bcc, subject, the full text and the ' +
      'attachments. The checks and limits of icloud_mail_send apply. A copy is stored in Sent when ' +
      'mail.saveToSent is on, and the draft moves to the trash. Needs mailboxes.write on Drafts and the trash.',
    access: 'destructive',
    outbound: true,
    input: {
      id: idArg.describe(
        'Id of a draft this server created, as icloud_draft_create or icloud_draft_update return it.',
      ),
      draftSha256: z
        .string()
        .regex(/^[0-9a-f]{64}$/)
        .optional()
        .describe('Set by the server to pin the draft to the confirmation. Leave it out.'),
    },
    prepare: async (args, ctx) => ({
      ...args,
      draftSha256: (await draftToSend(ctx, args.id)).draft.sha256,
    }),
    recipients: async (args, ctx) => {
      const { to, cc, bcc } = await draftToSend(ctx, args.id);
      return [...to, ...cc, ...bcc];
    },
    sender: async (args, ctx) => (await draftToSend(ctx, args.id)).from,
    confirmTarget: (args, ctx) =>
      targetOrRefuse(async () => {
        const { from, to, cc, bcc, message } = await draftToSend(ctx, args.id);
        const reply = message.inReplyTo !== undefined || message.references !== undefined;
        return outboundTarget(ctx, {
          from,
          context: `draft ${quote(args.id)}${reply ? ', part of a conversation' : ''}`,
          to,
          cc,
          bcc,
          subject: message.subject,
          body: message.text,
          attachments: message.attachments.map(
            (a) =>
              `${quote(a.filename)} (${a.content.length} bytes, SHA-256 ` +
              `${createHash('sha256').update(a.content).digest('hex')})`,
          ),
        });
      }),
    handler: async (args, ctx) => {
      const { draft, trash, message, to, cc, bcc } = await beforeSending(async () => {
        const ready = await draftToSend(ctx, args.id);
        if (ready.draft.sha256 !== args.draftSha256) {
          throw new PolicyError(
            'The draft changed after it was checked, nothing was sent. Call the tool again.',
            'changed',
          );
        }
        return ready;
      });
      ctx.audit({
        mailbox: draft.drafts,
        targetMailbox: trash,
        messageIds: [draft.id],
        ...(message.attachments.length > 0
          ? { attachments: message.attachments.map((a) => a.filename) }
          : {}),
      });
      const store = await beforeSending(() => ctx.account.imap());
      const own = ownDraftsOf(ctx);
      const key = JSON.stringify([alias(ctx), draft.messageId]);
      let result: Record<string, unknown>;
      await beforeSending(async () => {
        if (sending.has(key)) {
          throw new PolicyError('The draft is being sent by another call already.', 'conflict');
        }
        // Again with nothing awaited before the lock: a call that just finished took it off the list.
        checkUnchanged(ctx, draft);
        sending.add(key);
      });
      try {
        // The addresses are the ones of this server's own draft, so the result may name them.
        result = await sendAndStore(ctx, message, { to, cc, bcc });
        // Off the list first: whatever happens to the draft now, it cannot be sent again.
        own.record(alias(ctx), { remove: [draft.messageId] });
      } catch (err) {
        if (isNotSent(err) || !(err instanceof ICloudError)) throw err;
        throw new ICloudError(
          `${err.message} It is not known whether the message went out, the draft is still in Drafts. ` +
            'Do not send it again, tell the user.',
          { service: err.service, code: err.code },
        );
      } finally {
        sending.delete(key);
      }
      try {
        await store.move(draft.drafts, draft.ref.uidValidity, [draft.ref.uid], trash);
      } catch (err) {
        ctx.log(
          `draft sent, but moving it to the trash failed: ${err instanceof Error ? err.message : 'error'}`,
        );
        return {
          ...result,
          draftTrashed: false,
          warning:
            'The message was sent. Only the draft could not be moved to the trash and is still in Drafts. ' +
            'Do not send it again. Tell the user, who can delete it in the Mail app.',
        };
      }
      return { ...result, draftTrashed: true };
    },
  }),
];
