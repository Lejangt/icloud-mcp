import { PolicyError } from '../../icloud/errors.js';
import type { MailStore, MessageSearch, MessageSummary } from '../../icloud/types.js';
import type { ToolContext } from '../../server/registry.js';
import { summaryOut } from './output.js';
import type { MailboxScope } from './scope.js';

/*
 * One search over several mailboxes, the matches merged by date.
 */

/**
 * Deepest offset plus limit of a merged search: to know the order, that many
 * matches have to be loaded from every mailbox.
 */
const MAX_MERGED_WINDOW = 200;

export function newestFirst(a: MessageSummary, b: MessageSummary): number {
  const time = (s: MessageSummary) => (s.received ?? s.date)?.getTime() ?? 0;
  return time(b) - time(a);
}

export async function searchMany(
  ctx: ToolContext,
  store: MailStore,
  scope: MailboxScope,
  search: MessageSearch,
  page: { offset: number; limit: number },
) {
  const window = page.offset + page.limit;
  if (window > MAX_MERGED_WINDOW) {
    throw new PolicyError(
      `A search over several mailboxes shows at most the newest ${MAX_MERGED_WINDOW} matches (offset plus limit). Narrow the criteria or search one mailbox.`,
      'invalid',
    );
  }
  let total = 0;
  const found: MessageSummary[] = [];
  for (const mailbox of scope.paths) {
    ctx.signal.throwIfAborted();
    const res = await store.searchMessages(mailbox, search, {
      offset: 0,
      limit: window,
      byDate: true,
    });
    total += res.total;
    found.push(...res.messages);
  }
  const shown = found.sort(newestFirst).slice(page.offset, window);
  // Previews need the start of each message, so they are loaded for this page only.
  const previews = new Map<MessageSummary, string>();
  for (const mailbox of new Set(shown.map((s) => s.ref.mailbox))) {
    ctx.signal.throwIfAborted();
    const here = shown.filter((s) => s.ref.mailbox === mailbox);
    const loaded = await store.summaries(
      mailbox,
      here[0]!.ref.uidValidity,
      here.map((s) => s.ref.uid),
      { preview: true },
    );
    const byUid = new Map(loaded.map((s) => [s.ref.uid, s.preview]));
    for (const s of here) {
      const preview = byUid.get(s.ref.uid);
      if (preview !== undefined) previews.set(s, preview);
    }
  }
  return {
    mailboxes: scope.paths,
    ...(scope.notSearched.length > 0 ? { notSearched: scope.notSearched } : {}),
    total,
    offset: page.offset,
    messages: shown.map((s) => {
      const preview = previews.get(s);
      return summaryOut(preview !== undefined ? { ...s, preview } : s);
    }),
  };
}
