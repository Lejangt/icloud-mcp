import { randomBytes } from 'node:crypto';
import type { StoredContacts, UntrustedStore } from './untrusted-state.js';

/*
 * Safety state, docs/architecture.md, "Untrusted content and prompt
 * injection", item 5. One SafetySession belongs to one MCP session (the
 * stdio connection, or one HTTP session).
 *
 * The untrusted mark never resets within a process: once third party
 * content reached the model it stays in its context, so every later
 * outbound call is confirmed (safety.outbound.confirmAfterUntrustedContent).
 * The model context outlives an MCP session: an HTTP client reconnects
 * after the idle timeout, a lost connection or a restart of its transport,
 * and continues the same conversation. So the mark is an UntrustedMark of
 * its own that several sessions can share. In HTTP mode src/server/http.ts
 * keeps one per token name (client) for the lifetime of the server process,
 * and every session of that client uses it. In stdio mode the process has
 * one session with the client `stdio`.
 *
 * The context also outlives the process (a crash, a restart by systemd, a
 * client that starts the stdio server again). With an UntrustedStore
 * (src/safety/untrusted-state.ts) the mark and the written contacts of a
 * client are kept in a state file and hold for 24 hours after the last
 * third party content, also in the next process. A state that cannot be
 * used marks every client, and so do marks lost by a process that could
 * not write them, for 24 hours.
 *
 * The outbound counters are informational and per session, the rate limit
 * itself is the process wide limiter in src/policy/ratelimit.ts, so a
 * client cannot reset it by opening a new session.
 */

/** Contacts a client created or changed in one account, see UntrustedMark.noteContact. */
export interface WrittenContacts {
  /** Card ids (URL.href). */
  readonly ids: ReadonlySet<string>;
  /** Lower case email addresses the client wrote into contacts. */
  readonly emails: ReadonlySet<string>;
  /** True once more than MAX_WRITTEN_CONTACTS were recorded, then no contact counts as known. */
  readonly overflow: boolean;
}

/** Most contact ids plus addresses recorded per account, beyond that every recipient is unknown. */
export const MAX_WRITTEN_CONTACTS = 10_000;

/**
 * Whether third party content reached a client, shared by all sessions of
 * that client. It also keeps the contacts the client created or changed:
 * a model that follows injected text can first add the attacker's address
 * to the contacts and then send to it, so these contacts do not make an
 * address "known" in confirmation questions (src/tools/targets.ts). Like
 * the mark, this lasts as long as the client's model context.
 */
export interface UntrustedMark {
  readonly seen: boolean;
  /** Number of results with third party content. */
  readonly count: number;
  mark(): void;
  /** Records a contact the client created or changed, with the addresses it wrote. */
  noteContact(account: string, id: string | undefined, emails: readonly string[]): void;
  contactsOf(account: string): WrittenContacts;
}

interface ContactState {
  ids: Set<string>;
  emails: Set<string>;
  overflow: boolean;
}

/** Where a mark keeps its state beyond the process: the store and the client's key in it. */
export interface PersistedMark {
  store: UntrustedStore;
  /** HTTP: the token name, stdio: `stdio`. */
  client: string;
}

/** The written contacts of a client whose state cannot be used: none counts as known. */
const UNKNOWN_CONTACTS: WrittenContacts = { ids: new Set(), emails: new Set(), overflow: true };

/** Adds the stored contacts to the state, fail closed past MAX_WRITTEN_CONTACTS. */
function absorb(state: ContactState, stored: StoredContacts | undefined): void {
  if (!stored || state.overflow) return;
  if (stored.overflow) state.overflow = true;
  for (const id of stored.ids) state.ids.add(id);
  for (const e of stored.emails) state.emails.add(e);
  if (state.overflow || state.ids.size + state.emails.size > MAX_WRITTEN_CONTACTS) {
    state.ids.clear();
    state.emails.clear();
    state.overflow = true;
  }
}

export function createUntrustedMark(persisted?: PersistedMark): UntrustedMark {
  let count = 0;
  const contacts = new Map<string, ContactState>();
  const stateOf = (account: string): ContactState => {
    let state = contacts.get(account);
    if (!state)
      contacts.set(account, (state = { ids: new Set(), emails: new Set(), overflow: false }));
    return state;
  };
  /*
   * The stored contacts are joined in on every use, not read once at the
   * start: a store that was closed then answers nothing, and after it
   * recovers, or after a write merged what another process of the same
   * client wrote, it knows more. Null while they are not known (the store
   * is closed, or changes were lost), undefined when nothing is stored.
   */
  const stored = (account: string): StoredContacts | undefined | null => {
    if (!persisted) return undefined;
    const all = persisted.store.contactsOf(persisted.client);
    return all === undefined ? null : all.get(account);
  };
  return {
    get seen() {
      return count > 0 || (persisted?.store.isMarked(persisted.client) ?? false);
    },
    get count() {
      return count;
    },
    mark() {
      count++;
      persisted?.store.mark(persisted.client);
    },
    noteContact(account, id, emails) {
      const state = stateOf(account);
      // The saved list replaces the stored one of this account, so it starts from it.
      const known = stored(account);
      if (known !== null) absorb(state, known);
      const save = (): void =>
        persisted?.store.saveContacts(persisted.client, account, {
          ids: [...state.ids],
          emails: [...state.emails],
          overflow: state.overflow,
        });
      if (state.overflow) {
        // Overflowed before or by the join: the store must know it too, or this contact is lost there.
        if (known?.overflow !== true) save();
        return;
      }
      const before = state.ids.size + state.emails.size;
      if (id !== undefined) state.ids.add(id);
      for (const e of emails) state.emails.add(e.trim().toLowerCase());
      // Fail closed: when the list gets too long it is dropped and nothing counts as known.
      if (state.ids.size + state.emails.size > MAX_WRITTEN_CONTACTS) {
        state.ids.clear();
        state.emails.clear();
        state.overflow = true;
      }
      if (state.overflow || state.ids.size + state.emails.size !== before) save();
    },
    contactsOf(account) {
      const known = stored(account);
      if (known === null) return UNKNOWN_CONTACTS;
      const state = contacts.get(account);
      if (known === undefined)
        return state ?? { ids: new Set(), emails: new Set(), overflow: false };
      const joined = stateOf(account);
      absorb(joined, known);
      return joined;
    },
  };
}

export interface SafetySession {
  /** Short random id, used in audit records. */
  readonly id: string;
  /** True once any tool result with third party content went to the client. */
  readonly hasUntrusted: boolean;
  /** Number of results with third party content the client received. */
  readonly untrustedResults: number;
  /** Marks that third party content reached the client. */
  markUntrusted(): void;
  /** Counts one outbound action of an account in this session. */
  recordOutbound(account: string): void;
  /**
   * Records a contact of an account the client created or changed (its id
   * when known) and the addresses written into it. Shared like the mark.
   */
  noteWrittenContact(account: string, id: string | undefined, emails: readonly string[]): void;
  /** Contacts of an account the client created or changed. */
  writtenContacts(account: string): WrittenContacts;
  /** Outbound actions of an account in this session. */
  outboundCount(account: string): number;
}

/**
 * A new session. Pass the client's UntrustedMark when the client can open
 * several sessions over the lifetime of the process (HTTP).
 */
export function createSafetySession(
  untrusted: UntrustedMark = createUntrustedMark(),
): SafetySession {
  const outbound = new Map<string, number>();
  return {
    id: randomBytes(4).toString('hex'),
    get hasUntrusted() {
      return untrusted.seen;
    },
    get untrustedResults() {
      return untrusted.count;
    },
    markUntrusted() {
      untrusted.mark();
    },
    recordOutbound(account) {
      outbound.set(account, (outbound.get(account) ?? 0) + 1);
    },
    noteWrittenContact(account, id, emails) {
      untrusted.noteContact(account, id, emails);
    },
    writtenContacts: (account) => untrusted.contactsOf(account),
    outboundCount: (account) => outbound.get(account) ?? 0,
  };
}
