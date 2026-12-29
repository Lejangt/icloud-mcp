# Changelog

All notable changes to this project are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
Releases are cut with release-please: it keeps a release PR up to date, and
merging it creates the tag and the GitHub release.

## [0.3.0](https://github.com/Lejangt/icloud-mcp/compare/v0.2.1...v0.3.0) (2026-12-29)


### ⚠ BREAKING CHANGES

* `always` refuses instead of linking to the removed page, `auto` runs the call. Lists the page alone could show of up to 100000 characters are refused. `http.oauth.approvals` has no effect and the key is only read for a warning at start and in `icloud-mcp doctor`, so remove it. Remove a proxy exception for `/approve/` too.

### Features

* remove approval page, confirm only in chat ([#6](https://github.com/Lejangt/icloud-mcp/issues/6)) ([45d53b8](https://github.com/Lejangt/icloud-mcp/commit/45d53b82bece4ed5c878047853108e743d79cfe1))

## [0.2.1](https://github.com/Lejangt/icloud-mcp/compare/v0.2.0...v0.2.1) (2026-12-23)


### Bug Fixes

* quote args in Windows commands shown by client-config and setup ([#4](https://github.com/Lejangt/icloud-mcp/issues/4)) ([81217e8](https://github.com/Lejangt/icloud-mcp/commit/81217e8b18015e881955f183d81febeae64ed454))

## [0.2.0] - 2026-12-23

Complete rewrite compared to 0.1.0. The breaking changes come first.

### Breaking changes

- Settings file: a new YAML file, `$XDG_CONFIG_HOME/icloud-mcp/config.yaml` (fallback `~/.config/icloud-mcp/config.yaml`), on Windows `%APPDATA%\icloud-mcp\config.yaml`. Override with `--config <path>` or `ICLOUD_MCP_CONFIG`. Unknown keys are an error. A fresh file is read-only.
- Only official protocols: CalDAV, CardDAV, IMAP and SMTP, each with an app-specific password. The undocumented iCloud web API is not used, so iCloud Drive, Photos, Find My, Notes and the new style Reminders are not available.

### Deprecated

- The environment variable `ICLOUD_APP_SPECIFIC_PASSWORD` is still read, but it prints a deprecation warning. Use `ICLOUD_APP_PASSWORD` or `ICLOUD_APP_PASSWORD_FILE` instead.

### Added

- MCP server for iCloud Calendar, Reminders, Contacts and Mail, with 76 tools in five categories:
  - `core`: 3 tools (accounts, account check, policy)
  - `calendar`: 24 tools
  - `reminders`: 6 tools (VTODO over CalDAV)
  - `contacts`: 17 tools
  - `mail`: 26 tools
- Several Apple accounts at once, with a default account.
- Settings file with tool categories and per-tool switches. `icloud-mcp setup` writes a complete file, and `icloud-mcp config sync` adds tools from newer versions without touching existing values.
- Levels `off`, `ask` and `allow` for every tool under `categories.<category>.tools` (`false` is `off`, `true` is on with the preset of the tool). Reads and own-draft tools run without a question by default, every other change asks. Change the level with `icloud-mcp tools set <tool|category> off|ask|allow`, see every level with `icloud-mcp tools` and in `doctor`.
- Confirmation switches `confirmChanges` (default `always`, like `confirmDestructive` and `safety.outbound.confirm`) for changes that delete and send nothing. `profiles.*.ask` and `profiles.*.confirmChanges` only tighten.
- Environment-only mode for containers and quick tests: one account, read-only unless `ICLOUD_MCP_ALLOW_WRITE=1` is set.
- Secret references resolved from `env`, `file`, `keyring`, `bws`, `1password`, `vault`, `pass` and `command`. App-specific passwords are resolved on first use, kept in memory and never written to logs, tool output or audit records.
- Access control: read-only mode globally, per account and per HTTP profile. Allowlists for calendars, mailboxes, mail senders and recipients. Permanent deletion of mail (`icloud_message_delete`) is switched off in a fresh settings file.
- Confirmation of destructive and outbound actions (`confirmDestructive`, `safety.outbound.confirm`), with a rate limit and a recipient limit for outbound mail.
- Protection against prompt injection from mail and calendar content: third party text is wrapped in an untrusted-data envelope, invisible characters and hidden HTML are removed, and injection phrases are reported as warnings. Clients that received third party content must confirm outbound actions for 24 hours. Details in [SECURITY.md](SECURITY.md).
- Attachment download and upload directories with size limits. Files with dangerous extensions get a `.blocked` suffix unless `keepDangerousExtensions` is set.
- Bounded calendar reads for event lists, free/busy and reminder lists, with per-calendar and per-call request and time limits. Objects that fail alone are skipped and listed as unreadable with the reason.
- JSONL audit log of every tool call, without message bodies, subjects or other free text, with rotation.
- Streamable HTTP transport with one bearer token per client (stored as SHA-256 hashes), optional expiry dates, and profiles that only restrict. Host and Origin checks, TLS support, and a rate limit for failed logins.
- Built in OAuth 2.1 authorization server for one owner (`http.oauth`), so the HTTP transport works as a custom connector in claude.ai, Claude Desktop and their scheduled tasks. Sign-in needs a password and a TOTP code, set up with a one time code from `icloud-mcp http oauth setup-code`. Grants end after 90 days without use and 365 days after the consent at the latest. Static tokens keep working. Details in [docs/configuration.md](docs/configuration.md) and [SECURITY.md](SECURITY.md).
- `http.oauth.registration`: `closed` (default) offers no dynamic registration. The setup page creates a confidential client for claude.ai ("Use your own OAuth client") and shows its ID and secret once, `icloud-mcp http oauth client-code` with `/oauth/client` creates more. Secrets are stored as SHA-256 and accepted as `client_secret_post` and `client_secret_basic`. `open` keeps dynamic registration of public clients.
- `http.oauth.apiNetworks`: OAuth access tokens and the token endpoint only from the listed networks, for example Anthropic's outbound networks. It does not bind a token to the owner, so keep `accessTokenMinutes` short. Details in [SECURITY.md](SECURITY.md).
- OAuth hardening for a server behind a shared tunnel address: token and sign-in limits that tell strangers and the owner apart, refresh token rotation with reuse detection, and setup and revoke semantics that keep scheduled tasks alive. Details in [SECURITY.md](SECURITY.md).
- `http.trustedProxies`: the client address for the failed login limits and the audit log comes from `CF-Connecting-IP` when the connection comes from a listed peer, such as a Cloudflare Tunnel connector.
- CLI: `setup`, `account`, `secret`, `tools`, `config`, `doctor`, `client-config`, `http serve` / `http token` and `http oauth setup-code|client-code|list|revoke`.
- `client-config` and the end of `setup` print the absolute path of the running Node binary and of `dist/index.js` when the CLI runs from a clone or a global install, so a source install works without npm. Run from the npx cache they keep `npx -y @lejangt/icloud-mcp`, and `client-config --npx` forces that form.
- Draft tools for an agent that prepares replies the user sends from the Mail app: `icloud_draft_create`, `icloud_draft_update` and `icloud_draft_delete`. They only take drafts this server recorded in `own-drafts.json`, refuse drafts the user wrote and never delete permanently. Details in [docs/configuration.md](docs/configuration.md).
- Own drafts are bound to their content: update and delete ask first, even with `allow`, when a draft differs from what the server stored, and `icloud_draft_send` only sends drafts exactly as stored.
- Draft attachments given as content in the call (`attachmentContent`) or copied from messages in readable mailboxes (`forwardAttachments`). Executable types, web pages, SVG images, XML and mail messages are refused, and all attachments of a draft together are limited by `attachments.maxUploadBytes`. Details in [docs/configuration.md](docs/configuration.md).
- `setup` profiles: read only, read and drafts, everyday and full. Read and drafts keeps reads and the mail draft tools on and switches off every other tool that is not a read. Stored as `toolPreset: drafts` and evaluated at run time.
- Upload links for draft attachments (`icloud_draft_upload`, `http.uploads`): over the HTTP transport an agent in a sandbox of its own gets a one time link, uploads a file with `curl -T` and attaches it with `uploads: ["<uploadId>"]` instead of passing base64 through the tool call. Single use links with short lifetimes and per-file and total limits. Details in [docs/configuration.md](docs/configuration.md).
- `safety.drafts.maxPerHour` (default 30) and `safety.drafts.maxBytesPerHour` (default 100 MiB) limit the drafts stored per account and hour, so an agent in a loop cannot fill the iCloud storage. The planned size is checked before attachments of other messages are downloaded, and every download counts at once. The limits live in memory per server process, a restart resets them.
- Calendar tools: event search across calendars, unanswered invitation list, free slots with daily windows and buffers, calendar export and import, managed event attachments, and calendar sharing, unsharing and publishing (off by default, always with a question). Moves between calendars use WebDAV MOVE, a calendar counts as published only with a `publish-url` that carries an href, and event search runs locally. Details in [docs/icloud-behavior.md](docs/icloud-behavior.md).
- Contact tools: export as vCard text, upcoming birthdays, likely duplicates, changes since a sync token, vCard import, and reading and setting contact photos.
- Imports drop fields they cannot carry such as organizer and attendees and report it, with object and size limits. Exports use LF line endings and sync tokens stay opaque.
- Mail tools: conversations linked locally by Message-ID, attachments read directly or shared over a one time download link, junk handling, mailbox mark-read snapshots, and sending of drafts this server created. Search across mailboxes runs on the IMAP server and can cover several mailboxes at once. Only conversations are linked locally by Message-ID, In-Reply-To and References, because server side search in these headers is unreliable. Details in [docs/icloud-behavior.md](docs/icloud-behavior.md).
- Mail authenticity from the iCloud Received and Authentication-Results block below the second Received line, covering SPF, DKIM and DMARC. Details in [docs/icloud-behavior.md](docs/icloud-behavior.md).
- Small pictures in results arrive as MCP image content, contact photos and managed event attachments load from `gateway.icloud.com`.
- Stateless Streamable HTTP next to the session based transports, speaking MCP 2026-07-28 with `server/discover`, with at most 16 concurrent requests per client.
- Approval page (`<publicUrl>/approve/<id>`) for calls the client cannot confirm itself and for confirmation texts over 4000 characters. Sign-in needs password and TOTP, an approval is good once for 15 minutes and bound to client, tool, account, arguments and shown text. Details in [docs/configuration.md](docs/configuration.md) and [SECURITY.md](SECURITY.md).
- Tools that came later follow the switch of the tool with the same effect until they get an entry of their own, so an update never widens rights (22 pairs in `src/config/follows.ts`, the table is in `docs/configuration.md`: `icloud_draft_send` follows `icloud_mail_send`, and read tools follow their reads, for example `icloud_thread_get` follows `icloud_message_get`). `icloud_policy` shows such tools as `disabledByOlderTool`, and `config sync` adds missing profile entries without touching existing values.
- Node.js 22.12 or newer is required (`engines`).

### Security

- `http.oauth.apiNetworks` does not apply to download and upload links, and the upload link needs no bearer token at all. An access guard in front must let `/download/`, `/upload/` and `/approve/` through, and the links stay single use with short lifetimes.
- A client that answers confirmation forms itself cannot be told apart from its user, so the approval page adds no protection there. The server has to trust the client to really show the forms to the user.
- iCloud does not remove forged Authentication-Results and Received lines, and mails between iCloud accounts carry no iCloud results at all. The authenticity check only trusts the block below the second Received line and reports nothing otherwise.
