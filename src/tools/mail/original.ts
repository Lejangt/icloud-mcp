import { type ParsedMessage, parseMessageWithAttachments } from '../../icloud/message.js';
import type { MessageRef } from '../../icloud/types.js';
import type { ToolContext } from '../../server/registry.js';
import { formatMessageId, parseMessageId } from './ids.js';
import { readableMailbox, maxFetchBytes } from './access.js';

export interface Original {
  ref: MessageRef;
  id: string;
  message: ParsedMessage;
  contents: Map<string, Buffer>;
}

/*
 * The hooks of one call (recipients, sender, confirmTarget, handler) share
 * the original message, loaded once per call context. A message never
 * changes under its UID and UIDVALIDITY, so the confirmation question and
 * the handler see the same recipients and text.
 */
const originals = new WeakMap<ToolContext, Map<string, Promise<Original>>>();

export function loadOriginal(ctx: ToolContext, id: string): Promise<Original> {
  let perCall = originals.get(ctx);
  if (!perCall) {
    perCall = new Map();
    originals.set(ctx, perCall);
  }
  let pending = perCall.get(id);
  if (!pending) {
    pending = (async () => {
      const store = await ctx.account.imap();
      const parsed = parseMessageId(id);
      const mailbox = await readableMailbox(ctx, store, parsed.mailbox);
      const ref = { ...parsed, mailbox };
      const fetched = await store.fetchMessage(ref, { maxBytes: maxFetchBytes(ctx) });
      const { message, contents } = await parseMessageWithAttachments(fetched.source, {
        // Outgoing text is shown in full in the question, so it is not cut here.
        maxBodyChars: Number.MAX_SAFE_INTEGER,
        removeHidden: ctx.settings.safety.untrustedContent.removeHiddenHtml,
      });
      return { ref, id: formatMessageId(ref), message, contents };
    })();
    perCall.set(id, pending);
  }
  return pending;
}
