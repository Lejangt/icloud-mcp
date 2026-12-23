import { type AnyToolDef, mayBeOutbound } from '../../src/server/registry.js';

/**
 * Hooks every tool of a kind must declare and combinations that are not
 * allowed, docs/architecture.md, "Tool framework": confirmTarget for
 * every tool that is not a read (each can stand on ask), recipients for outbound tools
 * (the framework checks mail.recipients and maxRecipients with it), sender
 * for outbound mail tools (the framework checks mail.senders with it,
 * invitations of the calendar go out from the account itself). An outbound
 * tool must neither have access read nor be local. Returns
 * `<tool>: <problem>` per problem.
 */
export function missingHooks(tools: readonly AnyToolDef[]): string[] {
  const problems: string[] = [];
  for (const t of tools) {
    const outbound = mayBeOutbound(t);
    const confirms = t.access !== 'read' || t.needsConfirmation !== undefined || outbound;
    if (confirms && t.confirmTarget === undefined) problems.push(`${t.name}: confirmTarget`);
    if (outbound && t.recipients === undefined) problems.push(`${t.name}: recipients`);
    if (outbound && t.category === 'mail' && t.sender === undefined) {
      problems.push(`${t.name}: sender`);
    }
    if (outbound && t.access === 'read') problems.push(`${t.name}: outbound with access read`);
    if (outbound && t.local === true) problems.push(`${t.name}: outbound and local`);
  }
  return problems;
}
