import type { AnyToolDef } from '../server/registry.js';
import { attachmentLinkTools } from './mail/attachment-link.js';
import { attachmentTools } from './mail/attachment-tools.js';
import { draftSendTools } from './mail/draft-send.js';
import { draftTools } from './mail/draft-tools.js';
import { mailboxTools } from './mail/mailbox-tools.js';
import { organizeTools } from './mail/organize-tools.js';
import { readTools } from './mail/read-tools.js';
import { sendTools } from './mail/send-tools.js';
import { threadTools } from './mail/thread-tools.js';
import { triageTools } from './mail/triage-tools.js';

/*
 * Mail tools, docs/architecture.md, "Categories and tools", over the
 * MailStore and MailSender of the account (src/icloud/types.ts).
 *
 * Policy as in "Access control": a mailbox outside mailboxes.read is
 * invisible (not listed, and every call that names it gets the answer a
 * missing mailbox gets). Flagging, moving out of, deleting in and appending
 * to a mailbox needs mailboxes.write on it, moving needs it on source and
 * target. The framework checks sender, recipients, rate limit and the
 * confirmation of the outbound tools (src/server/server.ts).
 *
 * Message ids are `<mailbox path>/<uidvalidity>:<uid>`. Message content is
 * third party content: the reading tools are `untrusted`, so the framework
 * wraps and scans their results. Findings about one message (hidden HTML,
 * a plain part that differs from the HTML part) are attached with
 * withToolSafety.
 *
 * This file only puts the tools together. Each group of tools is a module of
 * its own in src/tools/mail/, next to the modules they share.
 */

export { formatMessageId, parseMessageId } from './mail/ids.js';
export { forwardText, replyRecipients, threading } from './mail/outbound.js';

/** In the order the server lists them. */
export const mailTools: AnyToolDef[] = [
  ...mailboxTools,
  ...readTools,
  ...threadTools,
  ...attachmentTools,
  ...attachmentLinkTools,
  ...organizeTools,
  ...triageTools,
  ...draftTools,
  ...draftSendTools,
  ...sendTools,
];
