import type { ApprovalView } from '../approvals.js';
import type { ConfirmKind } from '../confirm.js';
import { APPROVE_TEXTS, type ApproveLanguage, type ApproveTexts } from './approve-texts.js';
import { errorLine, esc, frame, hidden } from './pages.js';

/*
 * The approval page, on the frame of the other pages of the OAuth server.
 * Before the sign-in it says nothing about the request, not even whether
 * there is one.
 */

export type ApproveMessage =
  'approved' | 'denied' | 'gone' | 'form' | 'invalid' | 'tooMany' | 'busy' | 'unavailable';

export function approveSignInPage(
  nonce: string,
  lang: ApproveLanguage,
  v: { path: string; csrf: string; failed: boolean },
): string {
  const t = APPROVE_TEXTS[lang];
  return frame(
    t.signInTitle,
    nonce,
    `<h1>${esc(t.signInTitle)}</h1>
<p>${esc(t.signInIntro)}</p>
${errorLine(v.failed ? t.signInFailed : undefined)}<form method="post" action="${esc(v.path)}">
${hidden({ step: 'sign-in', csrf: v.csrf })}
<label for="password">${esc(t.password)}</label>
<input type="password" id="password" name="password" autocomplete="current-password" required maxlength="256">
<label for="totp">${esc(t.totp)}</label>
<input type="text" id="totp" name="totp" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required>
<div class="buttons"><button type="submit">${esc(t.signIn)}</button></div>
</form>`,
    lang,
  );
}

const EFFECT = {
  outbound: 'effectOutbound',
  destructive: 'effectDestructive',
  change: 'effectChange',
  read: 'effectRead',
} as const satisfies Record<ConfirmKind, keyof ApproveTexts>;

function effectOf(a: ApprovalView): keyof ApproveTexts {
  return a.kind === 'destructive' && a.reversible === true ? 'effectReversible' : EFFECT[a.kind];
}

export function approvePage(
  nonce: string,
  lang: ApproveLanguage,
  v: { path: string; csrf: string; approval: ApprovalView; now: number },
): string {
  const t = APPROVE_TEXTS[lang];
  const a = v.approval;
  const minutes = Math.max(1, Math.ceil((a.expiresAt - v.now) / 60_000));
  const time = new Intl.NumberFormat(lang, {
    style: 'unit',
    unit: 'minute',
    unitDisplay: 'long',
  }).format(minutes);
  const rows: [string, string][] = [
    [t.client, a.client],
    [t.tool, a.tool],
    [t.account, a.account],
    [t.effect, t[effectOf(a)]],
  ];
  const content = [a.summary, a.text].filter((c): c is string => c !== undefined);
  return frame(
    t.title,
    nonce,
    `<h1>${esc(t.title)}</h1>
<p class="warn"><strong>${esc(t.warning)}</strong></p>
<dl>
${rows.map(([name, value]) => `<dt>${esc(name)}</dt><dd>${esc(value)}</dd>`).join('\n')}
</dl>
<h2>${esc(t.content)}</h2>
${content.map((c) => `<pre>${esc(c)}</pre>`).join('\n')}
<p class="muted">${esc(t.escapes)}</p>
<p class="muted">${esc(t.validity.replace('{time}', time))}</p>
<form method="post" action="${esc(v.path)}">
${hidden({ csrf: v.csrf })}
<div class="buttons">
<button type="submit" name="decision" value="approve">${esc(t.approve)}</button>
<button type="submit" name="decision" value="deny" class="secondary">${esc(t.deny)}</button>
</div>
</form>`,
    lang,
  );
}

export function approveMessagePage(
  nonce: string,
  lang: ApproveLanguage,
  message: ApproveMessage,
): string {
  const t: ApproveTexts = APPROVE_TEXTS[lang];
  const title = t[`${message}Title`];
  return frame(title, nonce, `<h1>${esc(title)}</h1>\n<p>${esc(t[`${message}Text`])}</p>`, lang);
}
