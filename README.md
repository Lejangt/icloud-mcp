<p align="center">
  <img src="https://raw.githubusercontent.com/Lejangt/icloud-mcp/main/docs/assets/logo.svg" alt="iCloud MCP logo" width="120">
</p>

<h1 align="center">iCloud MCP</h1>

<p align="center">MCP server for iCloud Calendar, Reminders, Contacts and Mail over CalDAV, CardDAV, IMAP and SMTP.</p>

<p align="center">
  <a href="https://github.com/Lejangt/icloud-mcp/actions/workflows/ci.yml"><img src="https://github.com/Lejangt/icloud-mcp/actions/workflows/ci.yml/badge.svg" alt="CI status"></a>
  <a href="https://www.npmjs.com/package/@lejangt/icloud-mcp"><img src="https://img.shields.io/npm/v/@lejangt%2Ficloud-mcp" alt="npm version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/Lejangt/icloud-mcp" alt="License"></a>
</p>

iCloud MCP connects an MCP client to iCloud Calendar, Reminders, Contacts and Mail. It talks to Apple's CalDAV, CardDAV, IMAP and SMTP services and signs in with an app-specific password. The Apple ID password is never requested or stored.

## What you can do with it

Ask your assistant in plain words, for example:

- "What meetings do I have next week, and what is still unanswered?"
- "Move my dentist appointment on Friday to next Monday morning."
- "Find the mail from Jane about the invoice and reply that I paid it."
- "Find free hours next week and draft a reply that offers them."

## Confirmation

Reading runs without a question by default. A fresh settings file is read-only.

Once changes are allowed, every change asks by default. When the client supports MCP elicitation, the question appears directly in the chat (for connectors in claude.ai with protocol 2026-07-28). One tap is enough, and the client names the buttons.

When the client cannot ask, the call is refused. Only over Streamable HTTP with `http.oauth` enabled does the server return a link to the approval page instead, where the owner signs in with password and authenticator code. The same link is used for confirmation texts over 4000 characters. The screenshot shows the page with sample data, the page itself shows the real question:

<p align="center">
  <img src="https://raw.githubusercontent.com/Lejangt/icloud-mcp/main/docs/assets/approval.png" alt="Approval page with sample data" width="420">
</p>

Each tool can be set to `off`, `ask` or `allow` with `icloud-mcp tools set <tool> off|ask|allow`. Draft tools that only touch drafts the assistant created through the server and that the user did not change run without a question by default. See [Change confirmation](docs/configuration.md#change-confirmation).

## Highlights

- 76 tools in 5 categories: core (3), calendar (24), reminders (6), contacts (17) and mail (26).
- Read-only by default, with switches per category and per tool.
- Allowlists for calendars, mailboxes, mail senders and mail recipients.
- Per-tool levels (`off`, `ask`, `allow`) and confirmation of changes, deletions, outbound mail and invitations (`confirmChanges`, `confirmDestructive`, `safety.outbound.confirm`).
- Several Apple accounts in one settings file, with a default account.
- Two transports: stdio (default) and Streamable HTTP with one token per client.
- Confirmations over form elicitation when the client can ask, otherwise over the approval page (`<publicUrl>/approve/<id>`). A session of protocol 2025-11-25 and earlier always gets the page link while the page is on, because Claude shows no question there.
- Events with attachments, contact photos, import and export of calendars and contacts, conversations across mailboxes, changes since a sync token, and calendar sharing and publishing (off unless enabled).
- Setup assistant (`setup`), client snippets (`client-config`) and a check of the whole setup (`doctor`).

## Not included

The server does not use the undocumented iCloud web API, so it does not cover:

- iCloud Drive, Photos, Find My, Notes or Hide My Email
- New-style Reminders
- Account and device data

It cannot create reminder lists, and free and busy times of other people do not work with iCloud. It also has no raw IMAP or WebDAV tool. Tools return small images (PNG, JPEG, GIF, WebP) as image content and load contact photos and managed event attachments from `gateway.icloud.com`, but no tool opens other URLs or loads remote images from mail or event content.

## Requirements

- Node.js 22.12 or newer.
- An app-specific password for your Apple ID. Create it at appleid.apple.com under Sign-In and Security, then App-Specific Passwords. The Apple ID password does not work here and must not be stored.

## Quick start

1. Run the setup assistant. It explains the app-specific password, asks for the account and the profile (read only, read and drafts, everyday or full), checks the logins and writes the settings file. Read and drafts is stored as `toolPreset: drafts`, so tools of later versions that are not reads stay off.

   ```sh
   npx @lejangt/icloud-mcp setup
   ```

2. Connect your MCP client. For Claude Code, run:

   ```sh
   claude mcp add --transport stdio icloud -- npx -y @lejangt/icloud-mcp
   ```

   For the other clients see [Connect your client](#connect-your-client), or run `npx @lejangt/icloud-mcp client-config <client>`.

3. Check the setup:

   ```sh
   npx @lejangt/icloud-mcp doctor
   ```

   `doctor` checks the settings, the secrets, the login of each account, the policy, the audit log and the HTTP settings.

## Install from source

Run it from a clone. This needs Node.js 22.12 or newer and git.

```sh
git clone https://github.com/Lejangt/icloud-mcp.git
cd icloud-mcp
npm ci --ignore-scripts
npm run build
node dist/index.js setup
```

The same commands work in PowerShell. `setup` ends with a snippet for your MCP client. Run from a clone, `setup` and `client-config` print the absolute path of your Node binary and of `dist/index.js` instead of `npx`, for example on Windows:

```json
{
  "mcpServers": {
    "icloud": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": ["C:\\Users\\you\\icloud-mcp\\dist\\index.js"]
    }
  }
}
```

Paste the snippet into the file the output names, then restart the client. Run `node dist/index.js client-config <client>` any time to print it again. Add `--npx` to force the `npx -y @lejangt/icloud-mcp` form instead of local paths.

To update, pull and build again. The snippet stays valid because the paths do not change:

```sh
git pull
npm ci --ignore-scripts
npm run build
```

## Connect your client

`npx @lejangt/icloud-mcp client-config <client>` prints the snippet for a client and says where it goes. The clients are `claude-code`, `claude-desktop`, `cursor`, `vscode`, `codex` and `windsurf`. The server name is `icloud` unless you pass `--name <name>`. The snippet uses the path of your own installation when you run from a clone or a global install, and `npx` when it runs from the npx cache. `--npx` forces the `npx` form.

| Client         | Where the snippet goes                                                                                                                                                                       |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code    | The `claude mcp add` command from the quick start. Add `--scope user` before the name to use the server in every project.                                                                    |
| Claude Desktop | `~/.config/Claude/claude_desktop_config.json` on Linux, `~/Library/Application Support/Claude/claude_desktop_config.json` on macOS, `%APPDATA%\Claude\claude_desktop_config.json` on Windows |
| Cursor         | `~/.cursor/mcp.json` for all projects, or `.cursor/mcp.json` for one project                                                                                                                 |
| VS Code        | `.vscode/mcp.json` in the workspace, with the key `servers`                                                                                                                                  |
| Codex          | `~/.codex/config.toml`, or run `codex mcp add icloud -- npx -y @lejangt/icloud-mcp`                                                                                                          |
| Windsurf       | `~/.codeium/windsurf/mcp_config.json`                                                                                                                                                        |

For Claude Desktop and Windsurf the entry looks like this. If the file already has other servers, add only the `icloud` entry. Cursor and VS Code entries also set `"type": "stdio"`.

```json
{
  "mcpServers": {
    "icloud": { "command": "npx", "args": ["-y", "@lejangt/icloud-mcp"] }
  }
}
```

## Configuration

The settings file is YAML. Its default location is:

- Linux and macOS: `~/.config/icloud-mcp/config.yaml`, or below `$XDG_CONFIG_HOME` when that is set.
- Windows: `%APPDATA%\icloud-mcp\config.yaml`.

Use `--config <path>` or `ICLOUD_MCP_CONFIG` to choose another file. The file holds references to secret sources and SHA-256 hashes of HTTP tokens, never the values. Unknown keys are an error, so a typo cannot silently weaken a switch.

```yaml
version: 1
readOnly: false
confirmChanges: always
confirmDestructive: always
defaultAccount: personal
accounts:
  personal:
    description: Personal iCloud
    appleId: jane@icloud.com
    password:
      source: keyring
    calendars:
      read: ['*']
      write: ['Work', 'Family']
    mailboxes:
      read: ['**']
      write: ['INBOX', 'Archive', 'Drafts']
    mail:
      senders: ['jane@icloud.com']
      recipients: ['*@example.com']
categories:
  reminders:
    enabled: false
  mail:
    tools:
      icloud_message_delete: ask
```

An inactive tool is not offered to the MCP client. The `core` category cannot be switched off. `icloud_message_delete` stays off unless the file names it. `ICLOUD_MCP_READ_ONLY=1` and `ICLOUD_MCP_DISABLE` (a comma separated list of category ids and tool names) can only make the settings stricter.

Full reference: [docs/configuration.md](docs/configuration.md).

## Secrets

Each account reads its app-specific password from the source set by `password.source`. The value is looked up on the first request that needs it and kept in memory for the life of the process. It is never written to logs, tool output, audit records or error messages. A failed lookup is not kept, so fixing the source needs no restart.

`npx @lejangt/icloud-mcp secret set <alias>` stores the password in the OS keychain, asking for it at a hidden prompt. With `--stdin` it reads the first line of standard input. By default the entry uses the service `icloud-mcp` and the alias as account.

| Source      | The password comes from                                                                       |
| ----------- | --------------------------------------------------------------------------------------------- |
| `keyring`   | The OS keychain                                                                               |
| `env`       | An environment variable of the server process                                                 |
| `file`      | A regular file of at most 64 KiB, owned by you or by root, without group or other permissions |
| `bws`       | Bitwarden Secrets Manager, read with `bws secret get`                                         |
| `1password` | 1Password, read with `op read`                                                                |
| `vault`     | HashiCorp Vault, read with `vault kv get`                                                     |
| `pass`      | The `pass` password store, read with `pass show`                                              |
| `command`   | A command of your choice, started without a shell                                             |

An app-specific password has the form `xxxx-xxxx-xxxx-xxxx`. `setup` and `doctor` warn when a resolved value does not look like one.

Details and examples: [docs/secrets.md](docs/secrets.md).

## Safety

- **Read-only by default:** `readOnly` is `true` when the key is missing. In read-only mode the write and destructive tools are not registered at all. `ICLOUD_MCP_READ_ONLY=1` forces read-only mode for every account.
- **Allowlists:** calendars, mailboxes, mail senders and mail recipients are limited by patterns. A calendar outside `calendars.read` is not listed and cannot be reached by its id.
- **Confirmation:** `confirmChanges`, `confirmDestructive` and `safety.outbound.confirm` are `always`, `auto` or `never`, default `always`. With `always`, the user is asked when the MCP client supports form elicitation, and a call is refused when the client cannot ask, or gets the approval page link when the page is on. With `auto`, the call runs without a question when the client cannot ask. A tool set to `ask` always asks, one set to `allow` never does except sharing or publishing a calendar, sending after third party content while `safety.outbound.confirmAfterUntrustedContent` is on, and changing or deleting an own draft the user edited. A session of protocol 2025-11-25 and earlier always gets the page link while the page is on, even when the client declares elicitation.
- **Saved attachments:** `icloud_attachment_save` writes only into `attachments.downloadDir` and never overwrites. A file whose extension may run code or that Outlook blocks gets `.blocked` appended, also certificates, Outlook data files, old Office formats such as `doc` and `xls`, scripts and packages. Rename the file to open it, or set `attachments.keepDangerousExtensions` (see [docs/configuration.md](docs/configuration.md)).
- **Outbound rules:** by default at most 10 outbound actions per account per hour and 20 recipients per message. Outbound attachments can only be read from `attachments.uploadDirs`, which is empty by default. Drafts can also carry attachments given as content in the call or copied from other messages of the account, without a confirmation, and refuse file names with an extension that can run code as well as web pages, SVG images, XML and mail messages. The draft tools change and delete only drafts this server created (kept as hashed Message-IDs in `own-drafts.json`, nothing is added to the draft), never the user's own, and store at most 30 drafts or 100 MiB per account and hour (`safety.drafts`). After a client has received third party content, outbound actions ask for confirmation for 24 hours (`confirmAfterUntrustedContent`).
- **Third party content:** mail, invitations, shared calendars and contact notes are returned inside an `<untrusted-data>` envelope with a random boundary. Invisible characters are removed and hidden HTML is dropped. Heuristics for injected instructions only add a warning.
- **Audit log:** each call is recorded as a JSONL line with the account, the tool, the access level, identifiers of the target, the confirmation and the result. `audit.level` is `all` (default) or `changes`. Message bodies, subjects and passwords are not written. Writes, destructive calls and outbound calls are refused while the audit log cannot be written.

The threat model and the known risks are in [SECURITY.md](SECURITY.md).

## Tools

| Category                | Tools | Examples                                                                              |
| ----------------------- | ----- | ------------------------------------------------------------------------------------- |
| Core (`core`)           | 3     | `icloud_accounts_list`, `icloud_account_check`, `icloud_policy`                       |
| Calendar (`calendar`)   | 24    | `icloud_calendar_list`, `icloud_event_list`, `icloud_event_create`, `icloud_freebusy` |
| Reminders (`reminders`) | 6     | `icloud_reminder_lists`, `icloud_reminder_create`                                     |
| Contacts (`contacts`)   | 17    | `icloud_contact_search`, `icloud_contact_group_list`                                  |
| Mail (`mail`)           | 26    | `icloud_message_search`, `icloud_message_get`, `icloud_mail_send`                     |

Each tool has an access level: `R` (read), `W` (write), `D` (destructive) or `O` (outbound). Each active tool also has a level: `off`, `ask`, `auto` or `allow`, shown by `icloud-mcp tools` and changed with `icloud-mcp tools set`. Outbound actions such as sending mail and invitations follow `safety.outbound`. Tools that never contact iCloud, `icloud_accounts_list` and `icloud_policy`, take no `account` argument.

The parameters of every tool are in [docs/tools.md](docs/tools.md). What iCloud actually supports with an app-specific password was measured live and is written down in [docs/icloud-behavior.md](docs/icloud-behavior.md).

## Transports

### stdio

stdio is the default. The MCP client starts the server with the command from `client-config` and talks to it over standard input and output.

### Streamable HTTP

```sh
npx @lejangt/icloud-mcp http token add laptop
npx @lejangt/icloud-mcp http serve
```

`http serve` listens on `127.0.0.1` port `7337` at the path `/mcp`. Use `--host` and `--port` to change the address.

- `http token add <name>` creates a token for one client and shows it once. Tokens start with `icmcp_`. The settings file keeps only their SHA-256 hash. The client sends the token as `Authorization: Bearer <token>`.
- `--profile <name>` limits a token to a profile from the `profiles` section. A profile can only restrict. A token without a profile gets the base settings.
- `--expires <date>` sets the last day in the form `YYYY-MM-DD`. The token works until the end of that day in UTC.
- `http token list` shows the tokens with their profile and expiry. `http token remove <name>` deletes a token, and the change takes effect after the server restarts.
- The `Host` and `Origin` headers are checked. Browser origins must be listed in `allowedOrigins`, and the server sends no CORS headers.
- TLS uses `http.tls.certFile` and `http.tls.keyFile`. Without TLS, a bind address other than loopback makes the server warn, and `doctor` reports it.

### Remote connector with OAuth

claude.ai custom connectors (also used by Claude Desktop and scheduled tasks in Claude) need OAuth. With `http.oauth` the server brings its own OAuth 2.1 authorization server for one owner. Static tokens keep working next to it.

**On the server.** Put the server behind HTTPS, for example a Cloudflare Tunnel that forwards `https://icloud.example.com` to `http://<server address>:7337`. Then add to the settings file:

```yaml
http:
  host: 0.0.0.0 # or the address the tunnel connector reaches
  trustedProxies: ['192.0.2.10'] # address of the tunnel connector, for CF-Connecting-IP
  oauth:
    enabled: true
    publicUrl: https://icloud.example.com
    profile: connector # what the connector may do, see profiles
    registration: closed # default: no dynamic registration, clients with a secret
    # Optional: OAuth tokens only from Anthropic's outbound networks, see docs/configuration.md
    apiNetworks: ['160.79.104.0/21', '153.61.208.0/20']
profiles:
  connector:
    disable: ['icloud_message_delete']
```

Start the server with `icloud-mcp http serve` and create a setup code on the server:

```sh
icloud-mcp http oauth setup-code
```

Open `https://icloud.example.com/oauth/setup` in a browser, enter the code (valid 15 minutes), choose a password of at least 12 characters, scan the QR code with an authenticator app (or type the key shown below it) and confirm with a code from the app. Only then the sign-in is active. The last page shows the connector URL, a client ID and a client secret. Copy them now, the secret is shown only once.

**In claude.ai.** Customize, Connectors, "+ Add", "Add custom connector". Enter a name and the URL `https://icloud.example.com/mcp`, choose "Continue". Under "OAuth client" choose "Use your own OAuth client" and enter the client ID and the client secret, then "Add". Claude opens the consent page of the server: enter password and code and choose Allow.

- One more client (another workspace, or after a lost secret): `icloud-mcp http oauth client-code`, then open `https://icloud.example.com/oauth/client` and enter that code, the password and an authenticator code. The page shows the new client ID and secret once.
- `http oauth list` shows clients and grants, `http oauth revoke <id>` ends a grant or removes a client, `--all` ends every grant and voids the device cookies of earlier sign-ins.
- With `apiNetworks` set, Claude Code on your own computer cannot use OAuth tokens. Leave it out, or list your own network too. `apiNetworks` does not protect a stolen access token: every Anthropic customer can send it through the MCP connector of the Claude API. Keep `accessTokenMinutes` short, for example 15.
- Access tokens live one hour, refresh tokens rotate. A grant ends after 90 days without use and 365 days after the consent at the latest (`accessTokenMinutes`, `refreshIdleDays`, `refreshMaxDays`).
- A new setup code replaces password and authenticator app once its setup is finished, revokes every grant and removes the earlier clients with a secret.
- For Claude Code with OAuth, add `http://localhost/*` to `http.oauth.redirectUris` and set `registration: open`, Claude Code registers itself. Only allow access on the consent page while you are connecting a client yourself.

**Confirmations in claude.ai.** claude.ai shows confirmation forms and links only over protocol version 2026-07-28. With an older version there are no questions in the client, and confirmations run over the approval page instead.

**Files from a sandbox.** An agent that runs in a sandbox of its own, such as a Claude Code cloud environment, can attach files it built there without passing them as base64 through the tool call. `icloud_draft_upload` returns a one time link (`https://icloud.example.com/upload/<token>`, valid 15 minutes) and a `curl -T` command. The agent uploads the file with it and then passes the returned `uploadId` in `uploads` of `icloud_draft_create` or `icloud_draft_update`. One upload can go into several drafts for 24 hours, only through the same connector grant or token that asked for the link.

- The sandbox must reach your server directly. The connector traffic of the tool calls goes through Anthropic's servers, the upload does not. In a Claude Code cloud environment set the network access to **Custom** and add your host (for example `icloud.example.com`) under **Allowed domains**, see [Configure cloud environments](https://code.claude.com/docs/en/cloud-environments). Without it the agent falls back to `attachmentContent`.
- The links use `http.oauth.publicUrl`, or `http.uploads.publicUrl` when it is set. The link itself is the credential: no bearer token, `apiNetworks` does not apply. It works once, only its hash is stored, and only the client that asked for it can attach the upload.
- Limits and lifetimes are under `http.uploads` (default 10 MiB per file, 50 links and uploads, 200 MiB together), see [docs/configuration.md](docs/configuration.md#httpuploads).

Details in [docs/configuration.md](docs/configuration.md) and [SECURITY.md](SECURITY.md).

To run the server as a systemd service with a sandbox, see [docs/systemd.md](docs/systemd.md) and the example unit [deploy/icloud-mcp.service](deploy/icloud-mcp.service).

## Environment-only mode

For containers and quick tests. When neither `--config` nor `ICLOUD_MCP_CONFIG` is set, the default settings file does not exist and `ICLOUD_APPLE_ID` is set, the server builds one account with the alias `default`. It is read-only unless `ICLOUD_MCP_ALLOW_WRITE=1` is set.

| Variable                   | Meaning                                                                                                                  |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `ICLOUD_APPLE_ID`          | The Apple ID of the account                                                                                              |
| `ICLOUD_APP_PASSWORD`      | The app-specific password. Set one password variable: this one or `ICLOUD_APP_PASSWORD_FILE`.                            |
| `ICLOUD_APP_PASSWORD_FILE` | A file with the app-specific password, under the same rules as the `file` source                                         |
| `ICLOUD_MAIL_ADDRESS`      | The mail address, the same as `mail.address`                                                                             |
| `ICLOUD_MCP_ALLOW_WRITE`   | Set to `1` to allow changes. It is the only variable that loosens the read-only default, and it works only in this mode. |

The name `ICLOUD_APP_SPECIFIC_PASSWORD` from version 0.1 is still accepted, with a deprecation warning at startup.

## Docker

The repository contains a `Dockerfile` based on `node:22-slim`. The image runs as user `node` and has no OS keychain, so the `keyring` source does not work in a container. Pass the password as a file:

```sh
docker build -t icloud-mcp .
docker run -i --rm \
  -e ICLOUD_APPLE_ID=jane@icloud.com \
  -e ICLOUD_APP_PASSWORD_FILE=/run/secrets/icloud-app-password \
  -v /path/to/icloud-app-password:/run/secrets/icloud-app-password:ro \
  icloud-mcp
```

To use a settings file instead, mount it (it is not copied into the image) and set `ICLOUD_MCP_CONFIG` to its path inside the container. Secret sources other than `keyring` work there.

## Contributing

Contributions are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) before opening an issue or a pull request.

## Security

To report a vulnerability, follow the instructions in [SECURITY.md](SECURITY.md). Do not open a public issue for security problems.

## License

MIT. See [LICENSE](LICENSE).

This project is not from Apple and is not affiliated with Apple. iCloud and Apple are trademarks of Apple Inc.
