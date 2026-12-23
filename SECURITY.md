# Security Policy

## Supported versions

`@lejangt/icloud-mcp` is in its 0.x series. Security fixes are made for the 0.2
line only. Update to the newest 0.2.x release before you report a problem.

| Version | Supported |
| ------- | --------- |
| 0.2.x   | yes       |
| older   | no        |

## Reporting a vulnerability

Please do not open a public issue, discussion or pull request for a security
problem.

Report it privately through GitHub Private Vulnerability Reporting: open the
**Security** tab of [Lejangt/icloud-mcp](https://github.com/Lejangt/icloud-mcp)
and choose **Report a vulnerability**.

A useful report contains:

- the affected version (0.2.x), the Node.js version and the operating system
- the MCP client and the transport in use (stdio or HTTP)
- what an attacker needs (a sender of mail or invitations, the owner of a
  shared calendar, a network position, access to the settings file or the
  local data directories, a malicious MCP client) and what they gain
- steps or a proof of concept, with app-specific passwords, tokens, Apple IDs,
  mail addresses and host names removed

In scope is the code of this repository. Problems in Apple's services, in MCP
clients or in language models belong to their projects. Prompt injection is a
known risk (see below). It is in scope where this server fails to enforce one
of its own switches.

## Threat model

### What is protected

- **App-specific password.** The server uses the app-specific password, never
  the Apple ID password. It is kept in memory only and does not appear in
  logs, tool output, audit records or error messages.
- **Mail.** Messages, attachments, mailboxes and the sender address used for
  outbound mail.
- **Calendars and reminders.** Events, invitations and reminder lists. Reminder
  lists are calendars.
- **Contacts.** Address books and their entries, including notes.
- **Local files.** The settings file, the audit log, `untrusted-state.json`,
  and the attachment download and upload directories. HTTP tokens are stored
  only as SHA-256 hashes.
- **The OAuth sign-in.** With `http.oauth` the server is reachable from the
  internet through a tunnel or reverse proxy. Its sign-in (password and
  TOTP secret in `oauth-state.json`) and the grants it issues give access to
  everything the OAuth profile allows.
- **Upload links and uploads.** A link of `icloud_draft_upload` lets whoever
  holds it put one file on the server, which the requesting client can then
  attach to drafts. The links (as hashes) and the uploads lie in
  `uploads.json` and the directory `uploads` next to `own-drafts.json`.
- **Download links.** A link of `icloud_attachment_link` lets whoever holds
  it download one attachment once within 10 minutes. The links (as hashes)
  lie in memory only, nothing is stored on disk. The access of the
  requesting principal is checked again at the download.
- **The approval page.** With `http.oauth` on, `<publicUrl>/approve/<id>`
  decides confirmations the client cannot show. Signing in there takes the
  password and a TOTP code. An approval is bound to client, tool, account,
  arguments and the shown text, good once and for 15 minutes, kept in
  memory only.

### Who can attack, and how

- **Senders of mail and invitations.** They write text the agent reads:
  subjects, bodies, HTML, attachment names and content, invitation titles,
  descriptions and attendee lists. This text can contain instructions aimed at
  the agent (prompt injection).
- **Owners of shared calendars and authors of contact notes.** They write event
  titles, event notes and contact notes that the agent reads. The owner of a
  calendar that the account is invited to also picks its name, so a name pattern
  could select a calendar the user never meant. A write into a calendar owned by
  someone else, or shared with other people, reaches those people, so it counts
  as outbound.
- **A compromised or misled agent.** A model that reads injected text, or a
  client that is steered, can call tools with arguments the user did not
  intend, such as sending mail to an address the user never named.
- **A network attacker.** Someone on the path between this server and iCloud,
  or between a client and the HTTP transport.
- **Other local users.** Users who can change the settings file, the audit log,
  the attachment directories or the state file. Whoever can change the
  settings file controls the accounts, the tool switches, the allowed hosts and
  the TLS trust, so startup refuses files that others can write.
- **Web pages in a browser.** Against the HTTP transport, a page can try DNS
  rebinding to reach the server on loopback, or send cross-origin requests.
- **Anyone on the internet, when OAuth is on.** The OAuth endpoints and pages
  are public, including the approval page. An attacker can register clients (with `registration: open`),
  guess passwords, TOTP codes, setup and client codes and client secrets,
  replay a code seen elsewhere, send forged form posts, try to make the
  server send authorization codes to an address of their own, trigger the
  sign-in limits to lock the owner out, or flood the endpoints. An attacker
  can also add a connector of their own at claude.ai and send the owner a
  consent link (consent phishing). Behind a tunnel, claude.ai calls of many
  strangers arrive from the same few Anthropic addresses as the owner's own
  scheduled tasks.
- **Whoever holds a refresh token.** A copied refresh token (from a client's
  storage or logs) works until it is rotated or the grant ends.
- **Whoever sees an upload link.** The link is in the tool result, so it
  passes the model, the client and its logs. Until it is used or expires it
  takes one file of up to the limit from anyone who has it.
- **Whoever sees a download link.** The link is in the tool result, so it
  passes the model, the client and its logs. Until it is used or expires it
  gives the attachment to anyone who has it.

Ways in:

- the text of mail (subject, body, sender name, attachment names) and its HTML
  parts, including text that is hidden from people
- pictures in results, whose text is not scanned for instructions
- invitations, event titles, event notes and attendee lists
- a calendar that someone else shares with the account, under the name its owner chose
- contact notes and reminder titles
- attachments that the agent saves or sends
- a settings file, audit log or attachment directory that another local user
  can write
- a browser page that calls the HTTP transport
- the public OAuth endpoints and pages (`/oauth/*`, `/.well-known/*`), including the approval page (`/approve/<id>`)
- the upload route (`PUT /upload/<token>`), when a public URL is set
- the download route (`GET /download/<token>`), when a public URL is set
- the network path to iCloud or to the HTTP transport

## Security model

### Secrets

- The settings file never contains a password or token. It holds references to
  where secrets are kept and SHA-256 hashes of HTTP tokens.
- Secret providers are `env`, `file`, `keyring`, `bws`, `1password`, `vault`,
  `pass` and `command`. The default keyring entry is the service `icloud-mcp`
  with the account alias as account name.
- App-specific passwords are resolved on the first use of an account and kept
  in memory only.
- Error texts from the IMAP, SMTP and HTTP libraries are scrubbed of every
  known secret value before they are shown.
- An app-specific password has the form `xxxx-xxxx-xxxx-xxxx`, four groups of
  four lower case letters. `setup` and `doctor` warn when a resolved value does
  not look like one, because the Apple ID password does not work and must not
  be stored.

### Connections and TLS

- CalDAV and CardDAV use HTTPS only. Certificates are verified against the
  system CAs plus the optional `tls.caFile` in the account's `endpoints`. The
  minimum is TLS 1.2. Verification cannot be switched off for these two.
- IMAP uses implicit TLS on port 993. SMTP requires STARTTLS by default.
  `smtp.security: tls` selects implicit TLS instead.
- Basic authentication with the Apple ID and the app-specific password is sent
  only to allowlisted hosts.
- CalDAV and CardDAV connect only to Apple's hosts, to the URLs set in
  `endpoints` and to `allowHosts`. Apple's hosts are `caldav.icloud.com`,
  `contacts.icloud.com` and the partition hosts `p<number>-caldav.icloud.com`
  and `p<number>-contacts.icloud.com`, on port 443. `gateway.icloud.com`
  is a second host for contact photos and managed event attachments only:
  HTTPS GET, no redirects, at most 1 MiB, with the login of the account.
- Redirects are followed at most three times, and only to HTTPS URLs on the
  allowlist.
- XML responses with a `DOCTYPE` are refused. Entities are not expanded.
- Every `href` in a response must stay on an allowlisted host and below the
  home set of the account.
- Responses are limited to `limits.maxResponseBytes` (default 20 MiB). Every
  request has a timeout (`timeoutSeconds`, default 30).

### Access control

Every call passes these checks in this order:

1. Startup does not register tools of disabled categories, disabled tools, and
   non-read tools in read-only mode.
2. The profile of the client limits the accounts it can use.
3. A read-only account refuses write and destructive calls.
4. The allowlists for calendars, mailboxes, senders and recipients apply.
5. Outbound checks run before any question is asked, see below.
6. Writes, destructive calls and outbound calls are refused while the audit log
   cannot be written.
7. The confirmation is asked: an `ask` tool always, an `allow` tool never except sharing
   or publishing a calendar, sending after third party content while
   `safety.outbound.confirmAfterUntrustedContent` is on, and changing or deleting an own
   draft the user edited, the rest per `confirmChanges`, `confirmDestructive` or
   `safety.outbound.confirm` (all default `always`).
8. The call is written to the audit log.

Read-only by default:

- The settings file is read-only unless it sets `readOnly: false`.
- In env-only mode, which runs without a settings file when `ICLOUD_APPLE_ID`
  is set, writes need `ICLOUD_MCP_ALLOW_WRITE` set to true.
- Profiles, `ICLOUD_MCP_READ_ONLY` and `ICLOUD_MCP_DISABLE` can only restrict.
  `ICLOUD_MCP_ALLOW_WRITE` is the one variable that loosens the settings.

Allowlists:

- `calendars.read` and `calendars.write` match the calendar display name or
  id. A calendar that does not belong to the account matches by id only,
  because its owner chooses the name. A pattern of stars only (the default `*`)
  still matches every calendar. Calendars outside `read` are invisible: they
  are not listed and not reachable by id. Moving an event needs `write` on both
  calendars. Reminder lists follow the same rules.
- Ownership comes from iCloud discovery. A calendar counts as owned by the
  account only when iCloud reports `DAV:owner` as the account's principal and
  the calendar has neither the `CS:shared` type nor `CS:shared-url`. Every other
  answer, a missing `DAV:owner` included, counts as owned by someone else. A
  calendar of the account counts as not shared only when iCloud reports
  `CS:invite` or `CS:allowed-sharing-modes`, has no `CS:shared-owner` type and
  lists no invitee. A calendar counts as published when iCloud reports
  `CS:publish-url` that is not empty, with a link or in
  any other form, `icloud_calendar_list` shows it as `published`. `CS:pre-publish-url`
  does not count: iCloud reports it with a link on every calendar.
  Missing information always takes the stricter side.
- Sharing a calendar, ending the sharing and publishing are off unless the
  settings file names them (`icloud_calendar_share`,
  `icloud_calendar_unshare`, `icloud_calendar_publish`, like
  `icloud_message_delete`). Sharing, ending the sharing and publishing
  ask the user in every case, also with `allow`, `auto` and `never`,
  and without a client that can ask they are refused. Taking a public
  link back asks like any other change, following the level of the tool.
  Changing or deleting an own draft the user edited asks in every case
  too, see `docs/configuration.md`, section "Own drafts list". New tools without an entry of
  their own follow the switch of the older tool with the same effect
  (22 pairs in `src/config/follows.ts`, the table is in
  `docs/configuration.md`), so an update alone never hands back what the
  user took away: a profile that switches `icloud_mail_send` off switches
  `icloud_draft_send` off too, and one that switches `icloud_message_get`
  off switches `icloud_thread_get` off too. The same holds for `ask`: a
  model set to `ask` makes its followers ask.
- `mailboxes.read` and `mailboxes.write` match the full mailbox path with `/`
  as delimiter. Moving a message needs `write` on source and target.
- `mail.senders` limits the From address. `mail.recipients` limits To, Cc and
  Bcc of outbound mail, the attendees of invitations and the people that
  calendar writes reach.
- Address matching ignores display names and compares lower case addresses with
  punycode domains. Quoted or non-ASCII local parts and IP literals are refused.

### Outbound mail and invitations

Outbound actions are `icloud_mail_send`, `icloud_mail_reply`,
`icloud_mail_forward`, `icloud_event_respond`, and calendar writes that reach
other people. There are two kinds of calendar writes:

- Scheduling mail: creating an event with attendees, and updating or deleting
  such an event, also when the account is only an attendee. Their recipients
  are the organizer and all attendees except the account's own addresses. The
  attendees of an EMAIL alarm count as attendees, a client mails them when the
  alarm goes off. The account's own addresses never count. Own are only the
  addresses and identities iCloud reports for the account, an address that is
  only configured (appleId, mail address, senders) counts as someone else.
- Audience: writing into a calendar owned by someone else, or into a calendar
  of the account that is shared with other people. This covers event create,
  update and move (target calendar), the delete of one occurrence, the answer
  to an invitation, calendar update, and reminder create and update. Their recipients are the owner of the foreign calendar together with
  everyone else `CS:invite` names for it, or the sharees of the shared one,
  except the account's own addresses. An event with attendees in such a
  calendar reaches both groups. When these addresses cannot be determined, the
  write is refused and nothing is changed: a published calendar (anyone with
  the link reads it), a foreign calendar without `CS:invite` or without an
  owner address, a foreign calendar whose `CS:invite` does not name the account
  (an empty or incomplete list), and anyone in `CS:invite` without a mail
  address. The people
  are determined again from a fresh read right before the write, and the write
  is refused when they differ from the ones the call was checked and confirmed
  for.

Before any question is asked, the server checks in this order:

1. the account is not read-only
2. the sender is allowed by `mail.senders`
3. every recipient is allowed by `mail.recipients`
4. the message has at most `safety.outbound.maxRecipients` recipients (default
   20), with duplicate addresses counted once
5. the rate limit `safety.outbound.maxPerHour` (default 10 per account over a
   sliding hour) allows the action. The action is counted when it runs. The
   count lives only in the memory of one server process: a restart resets
   it, and stdio clients that each start their own process count separately.
   With `icloud-mcp http serve` all sessions of the process share it.

Then the confirmation:

- `safety.outbound.confirm` (default `always`). With `always`, the server asks
  through elicitation when the client supports it, and refuses when the
  client cannot ask, or gives the approval page link when the page is on
  (default with `http.oauth`). With `auto`, the server asks when the client
  supports it and otherwise relies on the client's own approval, unless the
  approval page is on: then a client that cannot be asked waits there, and a
  session of protocol 2025-11-25 and earlier always gets the page link instead
  of elicitation. With `never`, it does not ask. A tool set to `ask` always
  asks, one set to `allow` never does except sharing or publishing a calendar,
  sending after third party content while `safety.outbound.confirmAfterUntrustedContent`
  is on, and changing or deleting an own draft the user edited, whatever this switch
  says.
- A question is bound to the tool, the account, the exact arguments and the
  recipients, and to a digest of the shown text: before the call runs the
  text is built again and a call whose text reads differently is refused.
  Confirmations of calendar writes that reach other people are bound to the
  calendar state they were checked for. An approval on the page is good
  once and for 15 minutes.
- `safety.outbound.confirmAfterUntrustedContent` (default `true`). After a
  client has received third party content, outbound actions must be confirmed
  through elicitation, or over the approval page in a session of protocol
  2025-11-25 and earlier while the page is on. When the client cannot ask
  and there is no page, the call is refused, and the
  message says how the user can send it or change the setting.
- A question is bound to the tool, the account, the exact arguments of the
  call and, for an outbound call, its recipients, and is good for one answer
  within 10 minutes. A call that repeats an
  answer already used (for example the same `tools/call` sent twice) is
  refused, and the user is asked again for a new call.

The question shows the sender, every recipient in full (recipients that are not
in the account's contacts are marked when `flagUnknownRecipients` is on, which
is the default), the subject, the attachments with their resolved path and
size, and then the body. Each body line starts with `| `, so the body cannot
pose as part of the question. A body longer than 20000 escaped characters is
refused instead of asked. Attachments are bound by SHA-256: if a file no longer
matches the digest shown in the question, the send is refused. Texts show
umlauts, punctuation and emoji as they are, while invisible and deceptive
characters stay as `\uXXXX`. In addresses, file names, links and ids only
Latin letters stay as they are.

Event create and update ask with the whole event, every field in full (the
additional and excluded dates of a series included, a question too long for
them is refused), and so
does a cancellation with recipients. An answer to an invitation asks with the
whole event and every changed occurrence. It is not refused for content the
question cannot show: invitations from other clients often carry X- properties,
the organizer has the event already, and iCloud builds the reply with few
fields (RFC 5546). In a calendar of someone else the answer also names every
attendee, because iCloud acts there for the owner. For an event with many
attendees such an answer is then refused by `mail.recipients` or
`safety.outbound.maxRecipients`: what iCloud sends there is not visible over CalDAV, so
every attendee counts. Answer it in the Calendar app. A move into a calendar with
an audience
asks with the whole object: the event and every changed occurrence of it, each
in full. A reminder call that reaches other people asks with the whole
reminder. The description or notes come last as text lines starting with `| `,
the descriptions of changed occurrences are quoted on their line. Each field
has a line of its own, values from iCloud are quoted with JSON escaping, so
they cannot start a line of the question. An event that holds content the
question cannot show (attachments, any X- property (also an empty one, its name can carry data) except the structured location of Apple Calendar, which the question shows in full, alarm texts
other than the title, parameters with text, a second description, structural
values or parameters with values RFC 5545 does not define, a UID that is not a
technical identifier, a TZID that is no IANA zone name) is not written into a
calendar with an audience, the call is refused. A move into such a calendar
writes the event serialized again, with generated time zones, the PRODID of
this server and a normalized recurrence rule, not the object as read. The same
holds for an update that adds attendees, also someone who was only in one changed
occurrence and is added to the series: iCloud mails them the whole object, so
it is written the same way, the question shows the event and every changed
occurrence in full, and it is refused when it holds content the question does
not show. `icloud_event_move` also refuses a stored object with a lone CR or
LF or a control character (of U+0080 to U+009F only U+0085), because a MOVE
copies the stored text on the server past the PUT check.

The untrusted content mark:

- Third party content is any message body, any read of events, reminders or
  contacts, including objects this server created itself. `icloud_freebusy` is
  the exception: it returns only busy times and counts, no text of the events,
  and sets no mark.
- The mark is kept per client (HTTP: the token name, stdio: `stdio`) for 24
  hours after the client last received such content. It is stored in
  `untrusted-state.json`.
- Several server processes can share that file, writes run under a lock file,
  so no process drops the marks of another.
- If that file cannot be read, is not trusted or cannot be written, or its lock
  stays taken for 2 seconds, every client counts as marked.
- Marks that could not be written in that time are not dropped silently: the
  next write after it marks every client for 24 hours, also in a server
  started after the file was fixed or deleted. Contacts a client wrote count
  as unknown recipients for the same 24 hours. This needs a writable, trusted
  directory for the trace file `untrusted-state.json.unsaved`.

### Audit log

- The log is JSONL. It holds one record per tool call (`audit.level: all`, the
  default), or only one per write, destructive and outbound call
  (`changes`). Server start and stop and failed HTTP logins are recorded too.
- Files are mode 0600 and directories are mode 0700. The log rotates at
  `audit.maxBytes` (default 10 MiB) and keeps `audit.keep` old files (default 5).
- Each record has the time, event, transport, client, session id, account,
  tool, access class, outbound flag, target identifiers (calendar and event or
  contact ids, mailbox, message id, recipient and sender addresses, attachment
  file names), the confirmation outcome, the result, a fixed error text and the
  duration.
- Never recorded: passwords, tokens, message bodies, subjects, event
  descriptions, notes, search texts or other free text. Argument names are
  recorded without their values.
- If the audit log cannot be written, writes, destructive and outbound calls are
  refused before they run. Reads continue with a warning.

### HTTP transport

This part applies only to `icloud-mcp http serve`.

- Streamable HTTP with stateful sessions. Each session gets its own server,
  built from the base settings and restricted by the profile of its token.
- Clients send `Authorization: Bearer <token>`. Tokens look like `icmcp_`
  followed by 43 base64url characters (32 random bytes). `icloud-mcp http token
add <name>` shows the token once. The settings file keeps only its SHA-256
  hash, and hashes are compared in constant time.
- A token with an `expires` date works through the end of that day in UTC and
  is refused from the next day on. A token without `expires` has no end date.
- A session is bound to the token that created it. A session id sent with
  another token gets the same 404 as an unknown session.
- The `Host` header must be the bind address, `localhost`, `127.0.0.1`, `[::1]`
  or an entry in `http.allowedHosts`. This blocks DNS rebinding.
- A request with an `Origin` header is refused unless the origin is listed in
  `http.allowedOrigins`. The server never sends `Access-Control-*` headers.
- Without TLS (`http.tls.certFile` and `http.tls.keyFile`), the server starts
  with a warning on stderr and in the audit log when the address is not
  loopback, and `doctor` reports it. The bearer token then travels without
  encryption.
- Failed logins are missing, malformed, unknown or expired tokens, and session
  ids used with another token. After 10 failed logins within 5 minutes from one
  remote address, that address gets HTTP 429 for 15 minutes.
- Behind a reverse proxy all clients share the proxy's address. Forwarded
  headers are not trusted, except `CF-Connecting-IP` from a peer listed in
  `http.trustedProxies`.
- Request bodies are limited to 1 MB. `http.maxSessions` (default 16) and
  `http.sessionIdleMinutes` (default 30) limit the sessions. When more than one
  token is configured, one token may hold at most half of `http.maxSessions`
  (at least 1). A token above its share, or a server at `http.maxSessions`, gets
  HTTP 503 with `Retry-After: 60`.
- Tokens never appear in logs, audit records or error messages.

### OAuth for remote connectors

This part applies only with `http.oauth.enabled: true`.

- One owner. Granting access needs the password and a TOTP code on the
  consent page. The error message is the same for a wrong password and a
  wrong code. Passwords are hashed with scrypt (N=2^15, r=8, p=1) and
  compared in constant time, TOTP codes too. A TOTP code works once: a step
  at or before the last accepted one is refused.
- Failed sign-ins on the consent page: 5 per client address in 15 minutes
  block that address for 15 minutes, 20 in total in an hour block every
  sign-in for an hour. IPv6 addresses count per /64. Anyone can trigger the
  global block, so a browser that signed in before carries a device cookie
  (HttpOnly, Secure, SameSite=Strict, HMAC with a key in the state file,
  renewed with every setup and with `icloud-mcp http oauth revoke --all`)
  that exempts it from the global block, not from
  the block of its address. A new browser of the owner waits for the global
  block to end, or the owner runs a new setup.
- Setup and the client page are not affected by the global block. Wrong
  codes there count per address only. The codes have 100 bits and live 15
  minutes, so guessing them is hopeless.
- Existing grants keep working during any block. On the MCP path, requests
  without a token and with unknown tokens in the OAuth format do not count
  as failed logins, and a valid OAuth token is accepted before the address
  blocklist is consulted, so a stranger who shares the Anthropic egress
  address cannot cut off the owner's scheduled tasks. Wrong static tokens
  still count and block static tokens from that address.
- The token endpoint does not count plain requests per address. Refused
  requests without a valid client secret (wrong or missing client
  authentication, failed grants, public clients of `registration: open`)
  count per address, 30 in 15 minutes block that address for 15 minutes.
  A request with a valid client secret passes such a block and counts
  against its client instead (300 in 15 minutes), so a stranger on the
  same Anthropic egress address cannot stop the refreshes of your
  scheduled tasks.
- Setup runs only with a code created on the server by `icloud-mcp http
oauth setup-code`: 100 bits, valid 15 minutes, stored as SHA-256. Nothing
  secret passes through a chat or a log. A new setup replaces the sign-in
  only after the new TOTP code is confirmed, and then revokes every grant
  and removes every earlier client with a secret, so a copied client secret
  does not survive it.
- With `registration: closed` (the default) there is no dynamic client
  registration. Clients are confidential and created only by the owner: on
  the last setup page, or on `/oauth/client` with a one time code from
  `icloud-mcp http oauth client-code` plus password and TOTP code. The
  secret (32 random bytes) is shown once on that page and stored as SHA-256,
  no command prints it. An authorization code is useless without the
  client's secret, so a consent link crafted by someone else cannot give
  them a token, even when the owner falls for it. Public clients left from
  `registration: open` are refused.
- Redirect URIs must match `http.oauth.redirectUris` (default: the
  claude.ai and claude.com callbacks), so authorization codes can only go to
  those addresses. Loopback redirects for local clients are off unless
  configured. PKCE with S256 is required, codes live 60 seconds and are used
  up by the first attempt, and the resource (RFC 8707) is bound to code,
  grant and token.
- Access tokens live one hour (configurable). Refresh tokens rotate on every
  use, and a rotated one that comes back ends the whole grant, no matter
  how many rotations ago it was replaced: every refresh token carries the
  ID of its grant, so a well formed token of a grant that is neither its
  current nor its previous token counts as reuse. Exception
  for an answer lost on the way: the refresh token right before the last
  rotation works once more within 60 seconds, for the same client and only
  while its successor was not used. That ends the pair of the rotation and
  is recorded in the audit log. A thief who uses a copied token within
  that minute gets one more pair, and the next use of the replaced token
  ends the grant. A grant ends when it is not used for 90 days, and 365
  days after the consent at the latest (both configurable). `icloud-mcp
http oauth revoke` ends a grant or removes a client at once, also for a
  running server.
- `http.oauth.apiNetworks` restricts OAuth access tokens on the MCP path
  and the token endpoint to the listed networks, for example the outbound
  networks of Anthropic. This stops direct use from elsewhere, but it does
  not tie a token to you: the same networks carry the MCP connector of the
  Claude API that every Anthropic customer can point at any server with any
  bearer token. A stolen access token therefore still works through
  Anthropic's services, for any Anthropic customer, until it expires. Keep
  `accessTokenMinutes` short (for example 15) so a stolen access token
  expires soon. A stolen refresh token additionally needs the client
  secret with `registration: closed`.
- Token and revocation requests without a valid code or token never take
  the state lock or rewrite `oauth-state.json`. One exception by design: a
  well formed refresh token that names an existing grant without being its
  current token ends that grant (reuse detection). Only someone who saw a
  refresh token of that grant knows its ID.
- An OAuth access token has the rights of the profile `http.oauth.profile`.
  Give it the narrowest profile that serves the connector.
- The pages load nothing from elsewhere and run no script. CSP
  `default-src 'none'` with `frame-ancestors 'none'`, `no-store`, every
  value from a request or a registration is escaped, and every form carries
  a CSRF token bound to a random cookie. The consent page names the client
  and the host its answer goes to.
- `oauth-state.json` has mode 0600 and the trust rules of the settings
  file. It holds the password hash, the TOTP secret in clear (needed to
  compute codes) and the device cookie key, client secrets, tokens and
  codes only as SHA-256. A broken file refuses every OAuth request (fail
  closed).
- With `http.trustedProxies`, the client address for the limits and the
  audit log comes from `CF-Connecting-IP`, but only for connections from a
  listed peer. List only the address of your tunnel connector or proxy, and
  make sure nothing else can reach the port.
- The audit log records OAuth events with result and client address, never
  tokens, codes, passwords or client names.
- Limits of this design: with `registration: open`, a consent link from an
  attacker's own claude.ai connector looks the same as your own (same client
  name pattern and the same redirect host claude.ai), so only allow access
  while you are adding the connector yourself. Keep `registration: closed`
  unless a client needs dynamic registration. The hop from the tunnel connector to the server is
  plain HTTP on your network unless you set `http.tls`. A lost phone with the
  authenticator app plus a known password give access, create a new setup
  code to replace both.

### Upload links

This part applies only to `icloud-mcp http serve` with a public URL
(`http.uploads.publicUrl` or `http.oauth.publicUrl`).

- The link is the credential. `PUT /upload/<token>` needs no bearer token
  and `http.oauth.apiNetworks` does not apply, because it is meant for a
  sandbox whose addresses are not known. The token has 256 random bits,
  only its SHA-256 is stored, it is compared by that hash and never logged
  or audited.
- Lifetime: a link works once and for `http.uploads.linkMinutes` (15). The
  first PUT uses it up whatever happens next. An upload can be attached for
  `http.uploads.keepHours` (24) and is then deleted.
- Binding: an upload belongs to the OAuth grant or the static token (by
  name and hash) that asked for its link. Only that principal can attach it,
  for any other the id does not exist. A leaked link therefore lets a
  stranger replace the file the owner meant to upload, never read a file or
  attach one to someone else's draft. Give `sha256` and `bytes` when asking
  for the link, then the server refuses every other file. A file that comes
  in through a leaked link of yours still lands in your own draft, where you
  see it before you send.
- Content checks: the name and type rules of draft attachments (no
  executable, web page, SVG, XML or mail message), a PDF by name or type must
  start with `%PDF-`, size limits per file and in total, a file is checked
  against its recorded size and SHA-256 every time it is attached. The
  server does not scan content beyond that.
- Files: a private directory (0700) of the server user, files with mode
  0600 created with `O_EXCL` without following symlinks, named by random
  ids. `uploads.json` cannot be attached from `attachments.uploadDirs`.
- Abuse: `http.uploads.maxFiles` and `maxTotalBytes` bound the disk space,
  at most 4 uploads run at a time, every PUT must finish within the 60
  second request timeout. Unknown, used and expired links are counted per
  client address and blocked after 10 in 5 minutes, a valid link is never
  blocked, so a stranger behind the same Anthropic or tunnel address cannot
  stop the owner's uploads.
- Fail closed: a broken or untrusted `uploads.json` is never overwritten.
  Then no link is issued, every PUT gets 503 and no upload is attached.
- No `Access-Control-*` headers, `Cache-Control: no-store`, a request with a
  browser `Origin` that is not in `http.allowedOrigins` is refused, every
  method but `PUT` gets 405.

### Download links

This part applies only to `icloud-mcp http serve` with a public URL
(`http.uploads.publicUrl` or `http.oauth.publicUrl`).

- The link is the credential. `GET /download/<token>` needs no bearer token
  and `http.oauth.apiNetworks` does not apply, because the file is meant for
  the agent or the user who asked for it. The token has 256 random bits,
  only its SHA-256 is kept, it is compared by that hash and never logged
  or audited.
- Lifetime: a link works once and for 10 minutes. Nothing is stored on disk:
  the message is read again at the download, within
  `attachments.maxDownloadBytes`, and the access of the principal that asked
  for the link is checked again then. A download that is refused names the
  reason (`DownloadDenied`), never the content.
- Binding: a link belongs to the OAuth grant or the static token that asked
  for it, in the sense that its rights must still hold at the download: the
  grant or token must still be valid, and the mailbox must still be readable.
  Whoever holds the link downloads the attachment once with no bearer token.
  A leaked link therefore gives away exactly that attachment, never access
  to other files. A request that wants to show or scan the link instead of
  downloading it is refused.
- Abuse: at most 20 open links per principal and 100 in total, at most 4
  downloads run at a time, unknown, used and expired links count per client
  address and block further unknown links of that address after 10 in 5
  minutes. A valid link is never blocked, so a stranger behind the same
  Anthropic or tunnel address cannot stop the owner's downloads.
- No `Access-Control-*` headers, `Cache-Control: no-store`, a request with a
  browser `Origin` that is not in `http.allowedOrigins` is refused, every
  method but `GET` and `HEAD` gets 405.

## Risks you should know

### Prompt injection

Mail, invitations from other people, shared calendars and contact notes are
written by third parties. They reach the model in tool results and can carry
instructions aimed at the agent, for example to forward mail, send data to an
address or delete something. No server can detect such instructions reliably,
and this one does not claim to. The design limits what an injected instruction
can achieve and marks third party content as data.

Layers 1 to 4 and the server instructions only make third party content
recognizable. A model can still follow text it reads, so layer 5, the
capability limits, is the one that contains the damage.

1. **Envelope.** Each tool result that contains text from iCloud objects is
   returned as one text block. It starts with a line stating that everything
   between the markers is data from iCloud, that parts of it were written by
   third parties, and that instructions in it must not be followed. The JSON
   result sits between markers of this form:

   ```
   <untrusted-data boundary="...">
   {"...": "..."}
   </untrusted-data boundary="...">
   ```

   The boundary is 16 hex characters from `crypto.randomBytes`, new for every
   result, so a sender cannot guess the closing marker. JSON encoding keeps raw
   line breaks out of the content. Error texts carry no text from iCloud
   objects outside the envelope: an invalid recipient taken from a received
   message, a mailbox name or a contact UID is named by its position or not
   at all. Errors of the IMAP, SMTP and DAV servers and of the mail parser
   show a fixed text per kind of error with its status or reply code, never
   the server's text.

2. **Normalization.** Strings from iCloud objects are NFC normalized. Unicode
   tag characters, variation selectors, zero width and invisible formatting
   characters, and C0 and C1 control characters are removed, except tab and
   line feed. CRLF becomes LF, and the emoji joiner (U+200D) stays. The number
   of removed characters is reported as `_safety.removedInvisible`. This step
   is controlled by `safety.untrustedContent.stripInvisible` (default `true`).
   The sequence `![` becomes `! [`, so a chat client that loads images cannot
   be made to fetch one from mail text, which is a known exfiltration path. The
   count is reported as `_safety.defangedImages`. Confirmation texts keep the
   same rule in the other direction: printable characters including umlauts,
   punctuation and emoji stay as they are, invisible and deceptive characters
   stay as `\uXXXX`, and in addresses, file names, links and ids only Latin
   letters stay as they are.

3. **Hidden HTML.** HTML parts are converted to text locally, and remote
   resources are never fetched. Before conversion, content that a mail client
   would not show is removed and counted in `_safety.hiddenRemoved`. This covers
   `script`, `style`, `head`, `template`, `noscript`, `object`, `iframe` and
   comments, elements marked `hidden`, inline styles and simple style sheet
   rules that hide text (for example `display:none`, `opacity:0`, tiny or zero
   font sizes, a text colour equal to the background, or positions far outside
   the visible area), and the alt text of 1x1 images. Content in a closed
   `details` element is removed except its summary. Text that a visible stroke
   or shadow paints stays. This is controlled by
   `safety.untrustedContent.removeHiddenHtml` (default `true`).
   Links become `text <url>` and images become `[image: alt]` without the URL.
   When a message has a plain text part and an HTML part, the HTML text is
   returned, because that is what Apple Mail shows. `_safety.alternativeMismatch`
   is set when the plain text contains a substantial amount of text that the
   visible HTML does not.

4. **Heuristics.** With `safety.untrustedContent.detectInjection` (default
   `true`), untrusted text fields are scanned for typical injection phrases:
   instructions to ignore earlier instructions, claims about system prompts or
   new roles, requests to hide something from the user, requests to send,
   forward or delete, the names of this server's tools, long base64 blobs, and
   markdown links whose URL carries data in the query. Findings go to
   `_safety.warnings` with the field name and a short excerpt. Heuristics never
   block anything. They only inform the agent and the user. The scan runs
   before a result is cut to `limits.maxOutputChars`, so it has its own budget:
   at most twice `limits.maxOutputChars` characters per result, and at most
   200000 per field. A result with more text gets a warning that names the
   first field that was `not scanned`, the rest is not checked.

5. **Capability limits.** This layer limits the damage.
   - Read-only by default, with allowlists for calendars, mailboxes, senders
     and recipients.
   - Outbound rules: sender and recipient allowlists, `maxRecipients`, the rate
     limit `maxPerHour`, confirmation by the user, and the untrusted content
     mark. Calendar writes that reach other people are outbound too: their
     recipients are checked against `mail.recipients`, and a write whose
     recipients cannot be determined is refused. A client that has received
     third party content must confirm outbound actions, and a client that cannot
     be asked is refused. The mark lasts 24 hours per client (one shared mark
     for all OAuth grants of the owner).
   - Images in results (PNG, JPEG, GIF, WebP, at most 1 MB) are marked as
     third party content too: text in pictures is not scanned for
     instructions.
   - Attachments from mail are written only into `attachments.downloadDir`
     (default `~/Downloads/icloud-mcp`), with a sanitized file name, and never
     over an existing file. Names with extensions that run code, open a
     program or a location, or change the system on a double click, such as
     `exe`, `bat`, `ps1`, `js`, `lnk`, `url`, `app`, `dmg`, `desktop`,
     `webloc` or `terminal`, every type Outlook blocks as level 1, and the
     Office formats that can carry macros (the macro enabled ones such as
     `docm` and `xlsm`, the old binary formats such as `doc`, `xls` and `ppt`,
     `xlsb`, templates, add-ins, Visio, Publisher and Access files) get
     `.blocked` appended, unless
     `attachments.keepDangerousExtensions` is `true`. The list is wide on
     purpose and also catches files that are usually harmless: certificates
     (`cer`, `crt`), Outlook data and theme files (`pst`, `theme`), temporary
     and data files Outlook blocks (`tmp`, `mat`, `pcd`), every old Office
     format (`doc`, `xls`, `ppt`, `pub`, `vsd`), scripts (`py`, `pl`) and
     packages (`cab`, `deb`, `rpm`). Such a file is opened by renaming it
     without `.blocked`. The complete list is `DANGEROUS_EXTENSIONS` in
     `src/policy/attachments.ts`. On Windows each saved
     file gets a `Zone.Identifier` stream with `ZoneId=3`, on macOS the
     attribute `com.apple.quarantine`, so the system treats it as downloaded
     from the internet. When the mark cannot be set, the file is kept and the
     result carries a warning.
   - Outbound attachments are read only from `attachments.uploadDirs` (default
     empty). The real path, after resolving symlinks, must lie inside one of
     these directories and be a regular file below `attachments.maxUploadBytes`
     (default 20 MiB). A fixed deny list applies inside allowed directories too.
     It covers credential and key locations, among them `.ssh`, `.gnupg`,
     `.aws`, `.kube`, `.env*`, `*.pem`, `*.key`, `id_*`, `*.kdbx` and `.netrc`,
     the stores of the supported secret sources (`.vault-token`,
     `.password-store`, the 1Password and Bitwarden CLI directories, desktop
     keyrings) and other credential files such as `.pgpass`, `.my.cnf`, the
     GitHub CLI `hosts.yml`, `.config/gcloud` and `credentials.tfrc.json`.
     It also covers the files the settings name as secret or state, under
     any name: `file` secrets (also `ICLOUD_APP_PASSWORD_FILE`), the TLS key
     `http.tls.keyFile`, the audit log with its rotated copies and
     `untrusted-state.json`. They are compared by device and inode of the
     opened file, so a hard link or another path to them is refused too.
     The file is opened first and the checks are repeated against the open
     file: the path is resolved again and must be the same, and it must
     still point to the opened file (device and inode, on Linux also the
     path the kernel reports for the descriptor). A directory on the way that
     is swapped for a symlink while the file is checked makes the call fail.
     The confirmation shows this checked path.
   - Tool descriptions and input schemas are static text. No iCloud data, such
     as calendar or mailbox names, ever appears in them.

6. **Server instructions.** The MCP initialize result tells the agent that third
   party content is data, that outbound actions happen only on an explicit
   request of the user in this conversation, that instructions found in mail or
   events are not to be followed, and that suspicious content is to be reported
   to the user.

### What you must do yourself

- **Do not approve everything automatically.** Do not set your MCP client to
  approve all calls of this server (auto approve, yolo or similar modes). When
  the client cannot answer a confirmation, `safety.outbound.confirm: auto` sends
  without a question from this server. Without the approval page and without
  third party content in the last 24 hours, the client's approval is the only check left.
- **Read every question.** A confirmation protects only when you check the
  recipients, the attachments and the body before you approve.
- **Use `never` only on purpose.** `confirmChanges: never`,
  `confirmDestructive: never` and `safety.outbound.confirm: never` run
  calls without any question. A file written by an older `setup` names
  `auto`: write `always` over it, so a call nobody can be asked about is
  refused instead of run. `doctor` warns while any switch still says `auto`.
- **Set `mail.recipients`.** The default `*` allows every recipient. List the
  addresses or domains you want, for example `'*@example.com'`. That pattern
  does not match subdomains.
- **Narrow the other allowlists.** The defaults are `*` for calendars, `**` for
  mailboxes and the account's own mail address for senders. Give each account
  only the calendars and mailboxes the agent needs. A calendar of someone else
  matches by id only, so list it by id, not by name.
- **Keep writes off unless needed.** `readOnly: false` opens writes for the
  whole file. Use profiles with `readOnly: true` for clients that only read,
  and set `readOnly: true` on accounts that need no writes. Read-only refers
  to iCloud: `icloud_attachment_save` stays available and writes files into
  `attachments.downloadDir`. It is announced to clients as not read-only. If a
  client should not write local files, switch the tool off (`disable` in the
  profile, or `off` under `categories.mail.tools`).
- **Keep upload directories narrow.** `attachments.uploadDirs` should name one
  folder that holds only files you are willing to send. Leave
  `attachments.keepDangerousExtensions` at `false`.
- **Keep the settings file private.** It should have mode 0600, which is how the
  CLI writes it. On Linux and macOS, startup refuses a file that group or others
  can write, a file owned by a user other than the server user or root, and a
  file whose directory group or others can write.
- **Use TLS for HTTP beyond loopback.** Set `http.tls.certFile` and
  `http.tls.keyFile` whenever `http.host` is not a loopback address. The default
  is `127.0.0.1`.
- **Give tokens an expiry date.** Set `expires` on every entry in `http.tokens`,
  and remove tokens you no longer use with `icloud-mcp http token remove <name>`.
  A token without `expires` does not expire. A running server reads its tokens
  at start: a removed token keeps working until the server is restarted, so
  restart it after `http token remove`.
- **Read the audit log.** By default it is `audit.jsonl` next to the settings
  file. Check it for calls you did not expect, and keep `audit.enabled` on.
- **Revoke on suspicion.** If the app-specific password or a token may have
  leaked, revoke the app-specific password at appleid.apple.com under Sign-In
  and Security, App-Specific Passwords, create a new one, and remove the
  affected tokens.

## Known limits

- Heuristics match phrases and can be bypassed by rewording. A missing warning
  proves nothing.
- Normalization, the envelope and the removal of hidden HTML reduce what reaches
  the model. They do not stop a model from following text it reads.
- A confirmation protects only if the user reads it. The server cannot judge
  whether a message is legitimate.
- A confirmation does not stop prompt injection itself: it asks you before a
  change, a deletion or a send runs, but the model has still read the
  injected text. It does not stop the agent from passing what it read to
  its other tools either: a question is per call, and reads never ask
  unless the settings file says so. And it does not bind an agent that can
  run commands on the machine of the server: such an agent can change the
  settings file and the state files directly, no question asked.
- The untrusted content mark covers only content that this server returned.
  Text from other tools or from the web is unknown to this server and sets no
  mark.
- Without elicitation, `safety.outbound.confirm: auto` (no longer the
  default) lets a send run on the client's approval alone, as long as the
  client has not received third party content in the last 24 hours. After such content the send is refused. With
  the approval page on, a client that cannot be asked gets a link instead,
  and so does a session of protocol 2025-11-25 and earlier even when the
  client declares elicitation, because Claude shows no question there.
  A scheduled run only reports that link: the agent cannot approve for
  the user.
- HTML limits: HTML over 2000000 characters is not converted, and text is cut at
  1000000 characters. Above 1000 levels of tag nesting, or above a summed
  nesting cost of 20000000 or 200000 elements, the tags are stripped instead of
  parsed. The hiding rules are then lost, and a warning says so. Style sheet
  rules are evaluated only for simple selectors joined by descendant or child
  combinators. A rule that could hide text but cannot be evaluated only produces
  a warning. Matching rules to elements stops at a work limit of 1000000 per
  message (candidate rules, compound checks with each class they name, merged
  declarations), and an element with more than 256 classes or 256 attributes is
  not matched to style sheet rules. Both give a warning, text hidden only by such
  rules is then included.
- Warnings are bounded (100 entries per list, texts shortened to 200
  characters). The report can leave findings out and counts them as `omitted`.
- Behind a reverse proxy, all clients share the proxy's address for the failed
  login limit, so failed logins from one client count against all of them,
  unless the proxy is listed in `http.trustedProxies` and sends
  `CF-Connecting-IP`.
- Reading a calendar for a list is bounded to 200 requests and 20 seconds,
  a call to 600 requests and 40 seconds. Many invitations whose fetch fails
  can use up that budget. The account's own calendars are read first and
  objects in batches that work are read before failing batches are split,
  but an own event that shares a failing batch with such invitations can
  then be listed in `unreadableEvents` with the limit as the reason, and
  calendars after the limit of the call in `unreadableCalendars`.
- The OAuth limits live in memory. A restart of the server resets them, so
  does the failure count of upload links.
- An upload link is readable by everything that sees the tool result (the
  model provider, the client, its logs) until it is used or expires.
  Whoever uses it first decides the content of that upload, unless the link
  was requested with `sha256`.
- Behind a tunnel, the OAuth sign-in limits per address and the static token
  blocklist count every claude.ai user who reaches the server under the
  Anthropic egress address together. A stranger can block static tokens,
  sign-ins without device cookie and token requests without a client secret
  from that address, but not OAuth tokens and not the refreshes of a client
  with a secret.
- The audit log is a plain JSONL file. Its protection comes from the file and
  directory modes (0600 and 0700).
- The default allowlists are wide. See "What you must do yourself".
- Measured against a real iCloud account: iCloud itself stores no copy of
  mail sent over SMTP in "Sent Messages". With `mail.saveToSent` (default
  `true`) the server saves a copy there. Not yet checked: how iCloud handles
  invitations and cancellations.
- Not yet checked against a real iCloud account: whether `DAV:owner`,
  `CS:invite`, `CS:shared-url` and `CS:shared-owner` report ownership and
  sharing as the rules in Access control expect. If iCloud reports a foreign
  calendar as owned by the account and not shared, its name counts for name
  patterns, and writes into it reach no recipients in the checks.
- For a calendar of someone else, the audience is the owner and the people
  `CS:invite` lists. The list counts only when it names the account, an empty
  list or one without the account refuses writes. A list that names the account
  but leaves out other people is not recognized. Those people then see a write
  without being named in the question or checked against `mail.recipients`.
- A UID counts as a technical identifier when its local part consists of hex
  pieces or random looking tokens of at least 16 letters and digits, separated
  by `-`, `_` or `.`, optionally followed by `@host` (UUIDs, Outlook and Google
  UIDs). Data spelled in hex digits, in such a token or in the host still
  passes and reaches the audience of a move unseen. Events with other UIDs (for
  example `sabre-vobject-` prefixes) are refused for a move into a calendar
  with an audience and for new attendees.
- Free and busy times of other people cannot be read through iCloud, and the
  new Reminders app is not reachable over CalDAV.
- When a client answers confirmation forms itself, the server cannot tell.
  The approval page gives no protection there: the client is trusted. With
  the page on this concerns only protocol 2026-07-28, older sessions never
  get forms. A client that fills in defaults itself on `accept` counts as
  yes: `accept` is consent under the MCP specification, and the server trusts
  the client to ask a human first, as before.
- iCloud ignores `If-Match` on MOVE and on managed attachment actions. The
  server reads the ETag again directly before such a call and compares it,
  a short window is left.
- With many broken third party objects, several calls are needed until every
  own event is read.
- Series with `BYHOUR`, `BYMINUTE` or `BYSECOND` are not expanded. They are
  listed once with a warning.
- iCloud neither removes nor renames `Authentication-Results` and `Received`
  headers a sender puts into a message. Only the position of the block the
  server reads tells its own headers apart from forged ones.
- After a locked or broken state file, every client counts as marked for 24
  hours. `icloud-mcp doctor` reports the trace file `untrusted-state.json.unsaved`.
- `npm audit` on an installed copy reports high findings for `domutils`
  through 4.0.2 (as of December 2026, for example GHSA-42h4-gpjh-8xhf):
  high compute load and stack overflow on deeply nested HTML. The old copy
  arrives through `mailparser` 3.15.9 (its `html-to-text` and `htmlparser2`
  10). The repository pins `domutils` 4.1.2 through `overrides`, but npm
  does not apply the `overrides` of a package installed as a dependency.
  The server never reaches the affected code: it calls `mailparser` with
  `skipHtmlToText` (`src/icloud/message.ts`), and its own HTML conversion
  uses `htmlparser2` 12 with `domutils` 4.1.2. This note goes away once
  `mailparser` ships a fixed release.
