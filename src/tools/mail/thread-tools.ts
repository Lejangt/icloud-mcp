import { z } from 'zod';
import { ICloudError } from '../../icloud/errors.js';
import { cleanMessageId, cutText, parseMessage } from '../../icloud/message.js';
import type { MailStore, MessageSummary } from '../../icloud/types.js';
import { withToolSafety } from '../../safety/untrusted.js';
import { defineTool, type AnyToolDef, type ToolContext } from '../../server/registry.js';
import { readableMailbox } from './access.js';
import { formatMessageId, idArg, pageLimit, parseMessageId } from './ids.js';
import { HEADER_BREAKING, summaryOut } from './output.js';
import { mailboxesArg, mailboxScope } from './scope.js';
import { newestFirst } from './search-many.js';

/*
 * The conversation of a message. iCloud has no THREAD extension and its
 * search on References and In-Reply-To finds next to nothing, so the
 * candidates come from two searches that work (Message-ID, and the subject
 * without reply prefixes), and the links between them are followed here.
 * A message with the same subject alone is not part of the conversation.
 */

/** Messages of one conversation in a result. */
const MAX_THREAD_MESSAGES = 50;
/** Candidates loaded per mailbox: a subject like "Invoice" can match a whole mailbox. */
const MAX_CANDIDATES = 100;
/** Message-IDs searched for, each is one more term of the search command. */
const MAX_SEARCHED_IDS = 30;
/** Links read per message, a sender can write any number of References. */
const MAX_LINKS = 100;
const MAX_SUBJECT_SEARCH_CHARS = 200;
/** Bytes loaded per message for its text, the text comes before the attachments. */
const MAX_BODY_BYTES = 256 * 1024;
/** Characters of text per message and of all of them, so one long mail leaves room for the others. */
const MAX_BODY_CHARS = 8000;
const MAX_ALL_BODY_CHARS = 40_000;

const REPLY_PREFIX = /^\s*(?:re|aw|antw|fw|fwd|wg)\s*(?:\[\d{1,3}\]|\(\d{1,3}\))?\s*:/i;

/** The subject without any number of leading Re, Aw, Fwd, Wg and the like. */
export function baseSubject(subject: string | undefined): string {
  let text = (subject ?? '').replace(HEADER_BREAKING, ' ').slice(0, 1000);
  for (let m = REPLY_PREFIX.exec(text); m; m = REPLY_PREFIX.exec(text))
    text = text.slice(m[0].length);
  return cutText(text.trim(), MAX_SUBJECT_SEARCH_CHARS).text;
}

/** The Message-IDs in a header value. */
function idsIn(value: string | undefined): string[] {
  return (value?.match(/<[^<>\s]+>/g) ?? [])
    .slice(-MAX_LINKS)
    .map(cleanMessageId)
    .filter((v): v is string => v !== undefined);
}

interface Node {
  summary: MessageSummary;
  /** Its own Message-ID and every one it refers to. */
  ids: string[];
}

/** The nodes connected to `start` through shared Message-IDs, `start` included. */
export function connected<T extends { ids: string[] }>(start: T, nodes: readonly T[]): T[] {
  const byId = new Map<string, T[]>();
  for (const node of nodes) {
    for (const id of node.ids) {
      const list = byId.get(id);
      if (list) list.push(node);
      else byId.set(id, [node]);
    }
  }
  const found = new Set<T>([start]);
  // A Set grows while it is walked, so this visits every node once.
  for (const node of found) {
    for (const id of node.ids) {
      for (const next of byId.get(id) ?? []) found.add(next);
      // Every message of this id is in `found` now.
      byId.delete(id);
    }
  }
  return [...found];
}

async function nodesOf(
  store: MailStore,
  mailbox: string,
  uidValidity: string,
  summaries: MessageSummary[],
): Promise<Node[]> {
  if (summaries.length === 0) return [];
  const uids = summaries.map((s) => s.ref.uid);
  const references = await store.headerValues(mailbox, uidValidity, uids, 'References');
  return summaries.map((summary) => ({
    summary,
    ids: [
      ...new Set([
        ...idsIn(summary.messageId).slice(0, 1),
        ...idsIn(summary.inReplyTo),
        ...idsIn(references.get(summary.ref.uid)?.join(' ')),
      ]),
    ],
  }));
}

/** The text of each message, newest first until the limits are reached. */
async function withBodies(ctx: ToolContext, store: MailStore, messages: MessageSummary[]) {
  const perMessage = Math.min(MAX_BODY_CHARS, ctx.settings.safety.untrustedContent.maxBodyChars);
  // Half of the result at most, the envelopes of the messages need room too.
  let left = Math.min(MAX_ALL_BODY_CHARS, Math.floor(ctx.settings.limits.maxOutputChars / 2));
  const out = new Map<MessageSummary, object>();
  // The newest messages usually quote the older ones, so they get the room first.
  for (const s of [...messages].reverse()) {
    if (left <= 0) {
      out.set(s, { ...summaryOut(s), textOmitted: true });
      continue;
    }
    ctx.signal.throwIfAborted();
    let source: Buffer;
    try {
      const fetched = await store.fetchMessage(s.ref, {
        maxBytes: Math.min(MAX_BODY_BYTES, ctx.settings.limits.maxResponseBytes),
        allowPartial: true,
      });
      source = fetched.source;
    } catch (err) {
      // Moved or deleted since the search, the rest of the conversation is still of use.
      if (!(err instanceof ICloudError && err.code === 'not-found')) throw err;
      out.set(s, { ...summaryOut(s), textOmitted: true });
      continue;
    }
    const m = await parseMessage(source, {
      maxBodyChars: Math.min(perMessage, left),
      removeHidden: ctx.settings.safety.untrustedContent.removeHiddenHtml,
    });
    left -= m.text.length;
    out.set(
      s,
      withToolSafety(
        {
          ...summaryOut(s),
          text: m.text,
          ...(m.textTruncated ? { textTruncated: true } : {}),
        },
        {
          ...(m.findings.hiddenRemoved > 0 ? { hiddenRemoved: m.findings.hiddenRemoved } : {}),
          ...(m.findings.alternativeMismatch ? { alternativeMismatch: true } : {}),
          ...(m.findings.warnings.length > 0 ? { warnings: m.findings.warnings } : {}),
        },
      ),
    );
  }
  return messages.map((s) => out.get(s)!);
}

export const threadTools: AnyToolDef[] = [
  defineTool({
    name: 'icloud_thread_get',
    category: 'mail',
    title: 'Read a conversation',
    description:
      'List the conversation a message belongs to, oldest first, across mailboxes (replies in the inbox, own ' +
      `answers in sent). At most ${MAX_THREAD_MESSAGES} messages, the newest when there are more. Messages are linked by Message-ID, In-Reply-To ` +
      'and References, never by subject alone. These headers are written by the senders, so anyone can place a ' +
      'message in a conversation: check from. With bodies the text of the messages is included, shortened. ' +
      'Never marks a message as seen.',
    access: 'read',
    untrusted: true,
    input: {
      id: idArg,
      mailboxes: mailboxesArg.describe(
        'Mailboxes to look in besides the one of the message, or "all" (default): every readable mailbox ' +
          'without trash and junk, at most 20.',
      ),
      bodies: z
        .boolean()
        .default(false)
        .describe(
          'Include the text of the messages, newest first until the size limit is reached.',
        ),
    },
    handler: async (args, ctx) => {
      const store = await ctx.account.imap();
      const parsed = parseMessageId(args.id);
      const home = await readableMailbox(ctx, store, parsed.mailbox);
      ctx.audit({ mailbox: home, messageIds: [formatMessageId({ ...parsed, mailbox: home })] });
      const [summary] = await store.summaries(home, parsed.uidValidity, [parsed.uid]);
      if (!summary) {
        throw new ICloudError('The message was not found, it may have been moved or deleted.', {
          service: 'imap',
          code: 'not-found',
        });
      }
      const start = (await nodesOf(store, home, parsed.uidValidity, [summary]))[0]!;
      const scope = await mailboxScope(ctx, store, args.mailboxes ?? 'all', home);

      const subject = baseSubject(summary.subject);
      // The oldest reference is the root of the conversation, the last ones are the nearest.
      const ids =
        start.ids.length > MAX_SEARCHED_IDS
          ? [...start.ids.slice(0, 3), ...start.ids.slice(3 - MAX_SEARCHED_IDS)]
          : start.ids;
      const nodes: Node[] = [];
      let candidatesCut = false;
      if (ids.length > 0) {
        for (const mailbox of scope.paths) {
          ctx.signal.throwIfAborted();
          const page = await store.searchMessages(
            mailbox,
            { thread: { messageIds: ids, ...(subject !== '' ? { subject } : {}) } },
            { offset: 0, limit: MAX_CANDIDATES, byDate: true },
          );
          if (page.total > page.messages.length) candidatesCut = true;
          const others = page.messages.filter(
            (s) => s.ref.mailbox !== home || s.ref.uid !== parsed.uid,
          );
          nodes.push(...(await nodesOf(store, mailbox, page.uidValidity, others)));
        }
      }
      const others = connected(start, nodes)
        .filter((n) => n !== start)
        .map((n) => n.summary)
        .sort(newestFirst);
      const limit = pageLimit(ctx, MAX_THREAD_MESSAGES);
      // The message asked for is always in the result.
      const messages = [summary, ...others.slice(0, limit - 1)].sort((a, b) => newestFirst(b, a));
      const omitted = others.length + 1 - messages.length;
      return {
        subject,
        mailboxes: scope.paths,
        ...(scope.notSearched.length > 0 ? { notSearched: scope.notSearched } : {}),
        ...(omitted > 0 ? { omitted } : {}),
        ...(candidatesCut
          ? {
              note: `A mailbox has more than ${MAX_CANDIDATES} messages with this subject, only the newest were checked. Messages may be missing.`,
            }
          : {}),
        messages: args.bodies ? await withBodies(ctx, store, messages) : messages.map(summaryOut),
      };
    },
  }),
];
