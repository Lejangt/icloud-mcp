import { createHash, randomBytes } from 'node:crypto';
import type { ConfirmKind } from './confirm.js';

/*
 * Approvals on the page of the OAuth server, docs/architecture.md, "OAuth".
 *
 * A call that needs a confirmation which the client cannot show (no form
 * elicitation, a session of the older protocol, or a text longer than a form
 * carries) is kept here with the content the user has to see. The user signs in on
 * `<publicUrl>/approve/<id>` and approves or denies it, then the client
 * repeats the call. The repeated call is matched by its principal and by the
 * binding of src/server/confirm.ts (tool, account, prepared arguments, kind
 * and recipients), never by an id the client sends, so a decision cannot be
 * used for another call or by another client. The approval also keeps a
 * digest of the text the page shows: the server builds that text again
 * before it acts and refuses when it reads differently by then.
 *
 * A decision counts once and an approval ends APPROVAL_TTL_MS after it was
 * created, decided or not. Everything lives in memory only: the content
 * includes mail bodies, and a restart also ends the keys of the bindings.
 */

export const APPROVAL_TTL_MS = 15 * 60_000;
/** Most approvals kept per principal and in total, decided ones that were not used included. */
export const MAX_APPROVALS_PER_PRINCIPAL = 20;
export const MAX_APPROVALS = 100;
/** Path of the page of one approval, the id is 32 random bytes in base64url. */
export const APPROVE_PATH_PATTERN = /^\/approve\/([A-Za-z0-9_-]{43})$/;

export type ApprovalStatus = 'pending' | 'approved' | 'denied';

/** What the user decides about. Hidden and misleading characters are escaped by confirm.ts. */
export interface ApprovalContent {
  tool: string;
  account: string;
  kind: ConfirmKind;
  /** ToolDef.reversible, for the effect the page names. */
  reversible?: boolean;
  /** What the call affects: recipients, subject, attachments, or what is destroyed. */
  summary?: string;
  /** The text part, for example the whole mail body. */
  text?: string;
}

export interface ApprovalView extends ApprovalContent {
  /** Name of the client that made the call. */
  client: string;
  status: ApprovalStatus;
  expiresAt: number;
}

export interface ApprovalLink {
  url: string;
  expiresAt: number;
}

/** The approvals of one principal, for the calls it makes. */
export interface ApprovalAccess {
  /** False while nobody can sign in on the page, the call is then treated as if there was no page. */
  available(): boolean;
  /**
   * The approval of a call. A decided one is used up by this, the caller
   * must act on the answer.
   */
  take(binding: string): (ApprovalLink & { status: ApprovalStatus; shown: string }) | undefined;
  /**
   * Creates the approval of a call or answers the existing one. Undefined
   * when there are too many. `shown` is the digest of the text the user
   * decides about (ConfirmBinder.digest), take() returns it.
   */
  request(binding: string, content: ApprovalContent, shown: string): ApprovalLink | undefined;
  /** The user declined in the client: the approval ends without the page. */
  withdraw(binding: string): void;
}

export type ApprovalStep = 'created' | 'approved' | 'denied' | 'expired';

export interface ApprovalRecord {
  step: ApprovalStep;
  /** Token name or `oauth:<grant id>`. */
  client: string;
  tool: string;
  account: string;
  /** Start of the SHA-256 of the id, links the records of one approval without naming the link. */
  ref: string;
}

export interface ApprovalStore {
  accessFor(principal: { owner: string; name: string; label(): string }): ApprovalAccess;
  /** Undefined for an unknown, expired or used approval. */
  view(id: string): ApprovalView | undefined;
  /** Decides a pending approval. False when there is none. */
  decide(id: string, approve: boolean): boolean;
  /** Drops what has expired. */
  sweep(): void;
  /** Drops everything, at shutdown. */
  clear(): void;
}

interface Entry extends ApprovalView {
  id: string;
  owner: string;
  /** Client name of the audit log. */
  principal: string;
  binding: string;
  shown: string;
}

export function createApprovalStore(options: {
  /** Origin of the page, http.oauth.publicUrl. */
  publicUrl: string;
  now: () => number;
  available: () => boolean;
  /** Writes the audit record, never gets content. */
  record(entry: ApprovalRecord): void;
}): ApprovalStore {
  const { now } = options;
  /** By id, in the order of creation, so the first to expire comes first. */
  const entries = new Map<string, Entry>();

  const record = (step: ApprovalStep, e: Entry): void =>
    options.record({
      step,
      client: e.principal,
      tool: e.tool,
      account: e.account,
      ref: createHash('sha256').update(e.id).digest('hex').slice(0, 8),
    });

  const sweep = (): void => {
    const t = now();
    for (const e of [...entries.values()]) {
      if (e.expiresAt > t) continue;
      entries.delete(e.id);
      if (e.status !== 'denied') record('expired', e);
    }
  };

  const linkOf = (e: Entry): ApprovalLink => ({
    url: `${options.publicUrl}/approve/${e.id}`,
    expiresAt: e.expiresAt,
  });

  return {
    accessFor({ owner, name, label }) {
      const find = (binding: string): Entry | undefined => {
        sweep();
        for (const e of entries.values()) {
          if (e.owner === owner && e.binding === binding) return e;
        }
        return undefined;
      };
      return {
        available: options.available,
        take(binding) {
          const e = find(binding);
          if (!e) return undefined;
          if (e.status !== 'pending') entries.delete(e.id);
          return { ...linkOf(e), status: e.status, shown: e.shown };
        },
        request(binding, content, shown) {
          const existing = find(binding);
          if (existing) return linkOf(existing);
          const own = [...entries.values()].filter((e) => e.owner === owner).length;
          if (own >= MAX_APPROVALS_PER_PRINCIPAL || entries.size >= MAX_APPROVALS) return undefined;
          const e: Entry = {
            ...content,
            id: randomBytes(32).toString('base64url'),
            owner,
            principal: name,
            client: label(),
            binding,
            shown,
            status: 'pending',
            expiresAt: now() + APPROVAL_TTL_MS,
          };
          entries.set(e.id, e);
          record('created', e);
          return linkOf(e);
        },
        withdraw(binding) {
          const e = find(binding);
          if (!e) return;
          entries.delete(e.id);
          if (e.status !== 'denied') record('denied', e);
        },
      };
    },
    view(id) {
      sweep();
      const e = entries.get(id);
      if (!e) return undefined;
      return {
        tool: e.tool,
        account: e.account,
        kind: e.kind,
        ...(e.reversible !== undefined ? { reversible: e.reversible } : {}),
        ...(e.summary !== undefined ? { summary: e.summary } : {}),
        ...(e.text !== undefined ? { text: e.text } : {}),
        client: e.client,
        status: e.status,
        expiresAt: e.expiresAt,
      };
    },
    decide(id, approve) {
      sweep();
      const e = entries.get(id);
      if (e?.status !== 'pending') return false;
      e.status = approve ? 'approved' : 'denied';
      record(e.status, e);
      return true;
    },
    sweep,
    clear: () => entries.clear(),
  };
}
