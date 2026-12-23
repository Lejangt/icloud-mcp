/*
 * Pages of the OAuth server: consent with sign-in, setup, client creation
 * and errors. Built
 * on the server, no script, one inline style block with the nonce of the
 * response's CSP, nothing loaded from elsewhere. Every value from a request,
 * a registration or the settings goes through esc().
 */

export function esc(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const STYLE = `
:root { color-scheme: light dark; --fg: #1d1d1f; --bg: #f5f5f7; --card: #ffffff; --muted: #6e6e73; --accent: #0071e3; --warn: #b25000; --err: #c4161c; --line: #d2d2d7; }
@media (prefers-color-scheme: dark) { :root { --fg: #f5f5f7; --bg: #000000; --card: #1c1c1e; --muted: #a1a1a6; --accent: #2997ff; --warn: #ff9f0a; --err: #ff453a; --line: #3a3a3c; } }
* { box-sizing: border-box; }
body { margin: 0; font: 16px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: var(--fg); background: var(--bg); }
main { max-width: 34rem; margin: 2rem auto; padding: 0 1rem; }
section { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 1.5rem; }
h1 { font-size: 1.4rem; margin: 0 0 1rem; }
h2 { font-size: 1.1rem; margin: 0 0 0.5rem; }
dl { margin: 0 0 1rem; }
dt { color: var(--muted); font-size: 0.9rem; }
dd { margin: 0 0 0.5rem; overflow-wrap: anywhere; }
pre { font: 0.9rem/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; white-space: pre-wrap; overflow-wrap: anywhere; background: var(--bg); border: 1px solid var(--line); border-radius: 8px; padding: 0.75rem; margin: 0 0 1rem; }
p { margin: 0 0 1rem; }
.muted { color: var(--muted); font-size: 0.9rem; }
.warn { color: var(--warn); }
.error { color: var(--err); font-weight: 600; }
label { display: block; font-weight: 600; margin: 0 0 0.25rem; }
input[type=password], input[type=text] { width: 100%; font: inherit; padding: 0.6rem 0.7rem; border: 1px solid var(--line); border-radius: 8px; background: var(--bg); color: var(--fg); margin: 0 0 1rem; }
.buttons { display: flex; gap: 0.75rem; flex-wrap: wrap; }
button { font: inherit; font-weight: 600; padding: 0.6rem 1.2rem; border-radius: 8px; border: 1px solid var(--accent); background: var(--accent); color: #ffffff; cursor: pointer; }
button.secondary { background: transparent; color: var(--accent); }
code, .key { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; word-break: break-all; }
.qr { display: flex; justify-content: center; margin: 0 0 1rem; }
.qr svg { width: 240px; height: 240px; max-width: 100%; }
`;

export function frame(title: string, nonce: string, body: string, lang = 'en'): string {
  return `<!doctype html>
<html lang="${esc(lang)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="same-origin">
<title>${esc(title)} - iCloud MCP</title>
<style nonce="${esc(nonce)}">${STYLE}</style>
</head>
<body>
<main>
<section>
${body}
</section>
</main>
</body>
</html>
`;
}

export function errorLine(message: string | undefined): string {
  return message === undefined ? '' : `<p class="error" role="alert">${esc(message)}</p>\n`;
}

export function hidden(fields: Record<string, string>): string {
  return Object.entries(fields)
    .map(([name, value]) => `<input type="hidden" name="${esc(name)}" value="${esc(value)}">`)
    .join('\n');
}

export function errorPage(nonce: string, title: string, message: string): string {
  return frame(title, nonce, `<h1>${esc(title)}</h1>\n<p>${esc(message)}</p>`);
}

/** Parameters the consent form sends back unchanged. */
export const CONSENT_FIELDS = [
  'response_type',
  'client_id',
  'redirect_uri',
  'code_challenge',
  'code_challenge_method',
  'state',
  'resource',
  'scope',
] as const;

export interface ConsentView {
  clientName: string;
  redirectHost: string;
  loopback: boolean;
  serverHost: string;
  profile: string;
  fields: Record<string, string>;
  csrf: string;
  error?: string;
}

export function consentPage(nonce: string, v: ConsentView): string {
  const loopback = v.loopback
    ? `<p class="warn">The answer goes to a program on your own computer (${esc(v.redirectHost)}).
Only allow this if you are connecting Claude Code or another local program yourself right now.
Any local program can claim this name.</p>\n`
    : '';
  return frame(
    'Allow access',
    nonce,
    `<h1>Allow access to iCloud?</h1>
<p><strong>${esc(v.clientName)}</strong> wants to use the iCloud MCP server at <strong>${esc(v.serverHost)}</strong>.</p>
<p>After you allow it, the answer goes to <strong>${esc(v.redirectHost)}</strong>.</p>
${loopback}<p class="warn"><strong>Only allow this if you are adding the connector yourself right now.</strong>
If someone sent you this link, choose Deny.</p>
<p class="muted">The client gets the rights of the profile <code>${esc(v.profile)}</code>.
End the access at any time on the server with <code>icloud-mcp http oauth revoke</code>.</p>
${errorLine(v.error)}<form method="post" action="/oauth/authorize">
${hidden({ ...v.fields, csrf: v.csrf })}
<label for="password">Password</label>
<input type="password" id="password" name="password" autocomplete="current-password" required maxlength="256">
<label for="totp">Code from the authenticator app</label>
<input type="text" id="totp" name="totp" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required>
<div class="buttons">
<button type="submit" name="decision" value="allow">Allow</button>
<button type="submit" name="decision" value="deny" class="secondary" formnovalidate>Deny</button>
</div>
</form>`,
  );
}

export function setupStartPage(
  nonce: string,
  v: { csrf: string; minChars: number; error?: string },
): string {
  return frame(
    'Set up sign-in',
    nonce,
    `<h1>Set up sign-in</h1>
<p>Enter the setup code that <code>icloud-mcp http oauth setup-code</code> printed on the server,
and choose the password for granting access to this server.</p>
${errorLine(v.error)}<form method="post" action="/oauth/setup">
${hidden({ step: 'password', csrf: v.csrf })}
<label for="code">Setup code</label>
<input type="text" id="code" name="code" autocomplete="off" autocapitalize="characters" spellcheck="false" required maxlength="64">
<label for="password">New password (at least ${v.minChars} characters)</label>
<input type="password" id="password" name="password" autocomplete="new-password" minlength="${v.minChars}" maxlength="256" required>
<label for="password2">Repeat the password</label>
<input type="password" id="password2" name="password2" autocomplete="new-password" minlength="${v.minChars}" maxlength="256" required>
<div class="buttons"><button type="submit">Continue</button></div>
</form>`,
  );
}

export function setupTotpPage(
  nonce: string,
  v: { csrf: string; code: string; secret: string; qr: string; error?: string },
): string {
  const grouped = v.secret.match(/.{1,4}/g)?.join(' ') ?? v.secret;
  return frame(
    'Set up the authenticator app',
    nonce,
    `<h1>Add the authenticator app</h1>
<p>Scan the QR code with your authenticator app, or type the key by hand
(time based, 6 digits, 30 seconds).</p>
<div class="qr">${v.qr}</div>
<p>Key: <span class="key">${esc(grouped)}</span></p>
<p>Then enter the code the app shows. Sign-in is active only after this step.</p>
${errorLine(v.error)}<form method="post" action="/oauth/setup">
${hidden({ step: 'verify', code: v.code, csrf: v.csrf })}
<label for="totp">Code from the authenticator app</label>
<input type="text" id="totp" name="totp" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required>
<div class="buttons"><button type="submit">Finish setup</button></div>
</form>`,
  );
}

/** Credentials of a new confidential client and where they go in claude.ai. Shown once. */
function clientCredentials(resource: string, client: { id: string; secret: string }): string {
  return `<p>Add the connector in claude.ai: Customize, Connectors, "+ Add", "Add custom connector".
Enter a name and this URL, then choose "Continue":</p>
<p><code>${esc(resource)}</code></p>
<p>Under "OAuth client" choose "Use your own OAuth client" and enter:</p>
<label for="client-id">Client ID</label>
<input type="text" id="client-id" readonly value="${esc(client.id)}" autocomplete="off" spellcheck="false">
<label for="client-secret">Client secret</label>
<input type="text" id="client-secret" readonly value="${esc(client.secret)}" autocomplete="off" spellcheck="false">
<p class="warn"><strong>The secret is shown only now.</strong> The server keeps only its hash.
If it gets lost, create another client with <code>icloud-mcp http oauth client-code</code>.</p>
<p class="muted">Remove a client with <code>icloud-mcp http oauth revoke ${esc(client.id)}</code>.</p>`;
}

export function setupDonePage(
  nonce: string,
  resource: string,
  client?: { id: string; secret: string },
): string {
  const next =
    client === undefined
      ? `<p>Add the connector in Claude with this URL:</p>
<p><code>${esc(resource)}</code></p>`
      : clientCredentials(resource, client);
  return frame(
    'Sign-in is set up',
    nonce,
    `<h1>Sign-in is set up</h1>
<p>Password and authenticator app are active. Every earlier grant was revoked.</p>
${next}`,
  );
}

export function clientCodePage(
  nonce: string,
  v: { csrf: string; code?: string; error?: string },
): string {
  return frame(
    'Create a client',
    nonce,
    `<h1>Create a client</h1>
<p>Enter the client code that <code>icloud-mcp http oauth client-code</code> printed on the server,
and sign in with password and authenticator app. The page then shows a new client ID and secret.</p>
${errorLine(v.error)}<form method="post" action="/oauth/client">
${hidden({ csrf: v.csrf })}
<label for="code">Client code</label>
<input type="text" id="code" name="code" autocomplete="off" autocapitalize="characters" spellcheck="false" required maxlength="64" value="${esc(v.code ?? '')}">
<label for="name">Name of the client (optional)</label>
<input type="text" id="name" name="name" autocomplete="off" maxlength="100" placeholder="claude.ai">
<label for="password">Password</label>
<input type="password" id="password" name="password" autocomplete="current-password" required maxlength="256">
<label for="totp">Code from the authenticator app</label>
<input type="text" id="totp" name="totp" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required>
<div class="buttons"><button type="submit">Create client</button></div>
</form>`,
  );
}

export function clientCreatedPage(
  nonce: string,
  resource: string,
  client: { id: string; secret: string; name: string },
): string {
  return frame(
    'Client created',
    nonce,
    `<h1>Client created</h1>
<p>The client <strong>${esc(client.name)}</strong> is ready.</p>
${clientCredentials(resource, client)}`,
  );
}
