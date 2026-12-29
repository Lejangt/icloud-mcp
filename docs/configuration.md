# Configuration

icloud-mcp reads one settings file in YAML. If no explicit path is given and the default file does not exist, it runs in env-only mode when `ICLOUD_APPLE_ID` is set (see [Env-only mode](#env-only-mode)).

The file can be written by hand or with the CLI. `icloud-mcp help` lists the commands: `secret set` stores an app-specific password, `config` (`path`, `validate`, `sync`, `edit`) works with the file, `tools` lists the tools and their state, `client-config` prints the snippet for an MCP client, and `http` serves over HTTP and manages client tokens. `--version` and `--help` print their text and exit.

## Location

The first source that is set wins:

1. `--config <path>` on the command line.
2. The environment variable `ICLOUD_MCP_CONFIG`. An empty value counts as not set.
3. The platform default:
   - Linux and macOS: `$XDG_CONFIG_HOME/icloud-mcp/config.yaml` if `XDG_CONFIG_HOME` is an absolute path, otherwise `~/.config/icloud-mcp/config.yaml`.
   - Windows: `%APPDATA%\icloud-mcp\config.yaml` if `APPDATA` is an absolute path, otherwise `<home>\AppData\Roaming\icloud-mcp\config.yaml`.

A leading `~` is replaced by the home directory in the path of option 1 or 2 and in the path fields of the file, for example `audit.path`, `attachments.downloadDir`, `attachments.uploadDirs`, `endpoints.tls.caFile`, `http.tls.certFile`, `http.tls.keyFile` and the `file` secret source. Other relative paths are resolved against the working directory of the server process.

If an explicit path (option 1 or 2) does not exist, startup fails. Without an explicit path, a missing default file leads to env-only mode when `ICLOUD_APPLE_ID` is set. Otherwise startup fails with `No settings found`.

## File rules

- The file is at most 1 MiB, must not be empty and must be valid YAML.
- Duplicate keys are errors. YAML merge keys (`<<`) are not expanded.
- Every object is strict. An unknown key is an error, so a misspelled key such as `readonly: true` stops startup instead of being ignored.
- Category IDs under `categories` must be one of the five IDs in [Categories and tool switches](#categories-and-tool-switches). Tool names under `tools` must exist in this version. Unknown names stop startup.
- Error messages name the field path and the rule. Secret values are never printed.

On Linux and macOS, whoever can change the settings file controls the server (accounts, tools, hosts and TLS trust), so startup fails when:

- the file is writable by group or others. Fix: `chmod go-w <file>`.
- the file is owned by a user other than the server user or root. Fix: copy it to a file you own, or `chown <your uid> <file>` as root.
- the directory that holds the file is writable by group or others without the sticky bit, so the file could be replaced. For a symlink this applies to the directory of the link and to the directory of the real file. Fix: `chmod go-w <directory>`, or move the file to a private directory.

The same write and owner rules apply to `endpoints.tls.caFile` (at most 4 MiB) and `http.tls.certFile`. `http.tls.keyFile` follows the rules of a secret file, see [secrets.md](secrets.md). These checks are skipped on Windows.

## Example

Two accounts: `personal` takes its app-specific password from the OS keyring and sends mail only to `example.com`. `family` takes its password from Bitwarden Secrets Manager and is read-only for this server. The reminders category is switched off, and the message delete tool is listed explicitly as off.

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
    timeoutSeconds: 30
  family:
    description: Family iCloud, read-only for this server
    appleId: family@icloud.com
    password:
      source: bws
      secretId: 00000000-0000-0000-0000-000000000000
    readOnly: true
categories:
  reminders:
    enabled: false
  mail:
    tools:
      icloud_message_delete: off
```

The secret sources are described in [secrets.md](secrets.md).

## Fields

### Top level

| Field | Type | Default | Meaning |
|---|---|---|---|
| `version` | `1` | required | Settings format version. Must be `1`. |
| `readOnly` | boolean | `true` | `true` removes every tool with access `write` or `destructive` for all accounts. A file that does not set it is read-only. Set `false` to allow writes. |
| `toolPreset` | `drafts` | none | Keeps only the tools a preset allows active, whatever the switches under `categories` say. `drafts`: every tool with access `read` and the mail draft tools (`icloud_draft_create`, `icloud_draft_update`, `icloud_draft_delete` and later mail tools with the same name prefix and without an outbound hook). `setup` writes it for the profile "Read and drafts". See [Tool preset](#tool-preset). |
| `confirmChanges` | `auto`, `always` or `never` | `always` | Confirmation policy for changes that delete and send nothing. Applies to tools that are on with `true` or have no entry. See [Change confirmation](#change-confirmation). |
| `confirmDestructive` | `auto`, `always` or `never` | `always` | Confirmation policy for destructive calls. See [Change confirmation](#change-confirmation). |
| `defaultAccount` | account alias | none | Account used when a tool call has no `account` argument. Must be a key under `accounts`. |
| `accounts` | map | `{}` | Account aliases mapped to account settings. |
| `attachments` | object | see [attachments](#attachments) | Download and upload of attachments. |
| `safety` | object | see [safety](#safety) | Untrusted content, outbound mail and the draft limits. |
| `audit` | object | see [audit](#audit) | Audit log. |
| `limits` | object | see [limits](#limits) | Output and response size limits. |
| `http` | object | see [http](#http) | Settings for `http serve`. |
| `profiles` | map | `{}` | Named restrictions that a client can be bound to. See [Profiles](#profiles). |
| `categories` | map | `{}` | Switches per category. See [Categories and tool switches](#categories-and-tool-switches). |

The account used for a call without `account` is `defaultAccount` if the session allows it. Otherwise it is the only account the session allows, if there is exactly one.

### Aliases and patterns

Keys under `accounts`, the value of `defaultAccount`, profile names and token names use lower case letters, digits, `_` and `-`. The first character is a letter or digit, and the alias is at most 32 characters long. The profile name `default` is reserved for the base settings.

Glob patterns (calendars, mailboxes, recipients) match case insensitively:

- `*` matches any run of characters except `/`.
- `**` matches any run of characters, including `/`.
- `?` matches exactly one character, and it never matches `/`.
- Everything else matches literally.

### `accounts.<alias>`

| Field | Type | Default | Meaning |
|---|---|---|---|
| `description` | string, max 500 characters | none | Shown by `icloud_accounts_list`. |
| `appleId` | mail address | required | Apple ID. Used for CalDAV and CardDAV, and for IMAP and SMTP unless `mail.imapUser` is set. |
| `password` | secret reference | required | App-specific password, never the Apple ID password. See [secrets.md](secrets.md). A plain string is an error. |
| `readOnly` | boolean | `false` | Removes write and destructive calls for this account. It cannot undo a top-level or profile `readOnly: true`. |
| `calendars` | object | see below | Calendar access. |
| `mailboxes` | object | see below | Mailbox access. |
| `mail` | object | see below | Mail settings. |
| `timeoutSeconds` | integer, 1 to 300 | `30` | Timeout for each request to this account. |
| `endpoints` | object | Apple's servers | Server addresses and TLS trust. See [endpoints](#endpoints). |

### `accounts.<alias>.calendars`

| Field | Type | Default | Meaning |
|---|---|---|---|
| `read` | list of patterns, max 500 | `['*']` | Calendars that can be read, by display name. |
| `write` | list of patterns, max 500 | `['*']` | Calendars that can be written, by display name. |

### `accounts.<alias>.mailboxes`

| Field | Type | Default | Meaning |
|---|---|---|---|
| `read` | list of patterns, max 500 | `['**']` | Mailbox paths that can be read. |
| `write` | list of patterns, max 500 | `['**']` | Mailbox paths that can be written. |

Mailbox paths have levels, so `*` stops at a `/` and would leave out every subfolder. The default `**` includes subfolders.

### `accounts.<alias>.mail`

| Field | Type | Default | Meaning |
|---|---|---|---|
| `address` | mail address | the Apple ID when its domain is `icloud.com`, `me.com` or `mac.com` | iCloud Mail address of the account. Without a known address, the mail tools cannot be used for the account. |
| `senders` | list of mail addresses, 1 to 50 | the mail address alone, or none if no mail address is known | Allowed From addresses. |
| `recipients` | list of patterns, max 500 | `['*']` | Allowed recipients of outbound mail. |
| `saveToSent` | boolean | `true` | Save a copy of sent mail in the Sent mailbox. |
| `imapUser` | string, max 254 characters | the Apple ID | Login name for IMAP when it differs from the Apple ID. |

### `accounts.<alias>.endpoints`

Without `endpoints`, the account uses Apple's servers: `https://caldav.icloud.com/`, `https://contacts.icloud.com/`, `imap.mail.me.com` on port 993, and `smtp.mail.me.com` on port 587 with STARTTLS. With `endpoints`, the URL fields and the `imap` and `smtp` objects keep Apple's values when they are left out.

| Field | Type | Default | Meaning |
|---|---|---|---|
| `caldavUrl` | https URL | `https://caldav.icloud.com/` | CalDAV server. No query and no fragment. |
| `carddavUrl` | https URL | `https://contacts.icloud.com/` | CardDAV server. No query and no fragment. |
| `imap` | object | Apple's server | IMAP server with implicit TLS. |
| `imap.host` | host name | required when `imap` is set | IMAP host. |
| `imap.port` | integer, 1 to 65535 | `993` | IMAP port. |
| `smtp` | object | Apple's server | SMTP server. |
| `smtp.host` | host name | required when `smtp` is set | SMTP host. |
| `smtp.port` | integer, 1 to 65535 | `587` with `starttls`, `465` with `tls` | SMTP port. |
| `smtp.security` | `starttls` or `tls` | `starttls` | How the SMTP connection is secured. |
| `allowHosts` | list of `host` or `host:port`, max 50 | `[]` | Extra hosts that CalDAV and CardDAV may connect to. |
| `tls.caFile` | path, max 4 MiB | none | PEM file with CA certificates. The server verifies with the system CAs plus this file. The minimum TLS version is 1.2. |

Host names are lower case. CalDAV and CardDAV connect to the configured URLs, to Apple's partition hosts (`pNN-caldav.icloud.com` and `pNN-contacts.icloud.com`) and to `allowHosts`.

### `attachments`

| Field | Type | Default | Meaning |
|---|---|---|---|
| `downloadDir` | path, max 4096 characters | `~/Downloads/icloud-mcp` | Attachments are written only into this directory. |
| `uploadDirs` | list of paths, max 50 | `[]` | Directories that outbound attachments may be read from. |
| `maxDownloadBytes` | integer, 1 to 1 GiB | `26214400` (25 MiB) | Largest attachment that is downloaded. |
| `maxUploadBytes` | integer, 1 to 1 GiB | `20971520` (20 MiB) | Largest file that is attached to outbound mail. |
| `keepDangerousExtensions` | boolean | `false` | When `false`, saved files with an extension that runs code, opens a program or a location on a double click, or an Office format that can carry macros (the macro enabled formats, the old binary formats such as `doc`, `xls` and `ppt`, `xlsb`, templates, add-ins, Visio, Publisher and Access files), and every type Outlook blocks as level 1, get `.blocked` appended. That also catches files that are usually harmless: certificates (`cer`, `crt`), Outlook data and theme files (`pst`, `theme`), temporary and data files (`tmp`, `mat`, `pcd`), every old Office format (`doc`, `xls`, `ppt`, `pub`, `vsd`), scripts (`py`, `pl`) and packages (`cab`, `deb`, `rpm`). Rename the saved file without `.blocked` to open it. Exactly the extensions in `DANGEROUS_EXTENSIONS` in `src/policy/attachments.ts` count. |

### `safety`

Untrusted content is text from outside the user, such as message bodies, event notes and contacts that were not created by this server.

`safety.untrustedContent`:

| Field | Type | Default | Meaning |
|---|---|---|---|
| `stripInvisible` | boolean | `true` | Remove invisible characters from untrusted text. |
| `removeHiddenHtml` | boolean | `true` | Remove hidden HTML elements from message bodies. |
| `detectInjection` | boolean | `true` | Flag text that looks like instructions to the model. |
| `maxBodyChars` | integer, 1000 to 1000000 | `20000` | Longer bodies are cut to this many characters. |

`safety.outbound`:

| Field | Type | Default | Meaning |
|---|---|---|---|
| `confirm` | `auto`, `always` or `never` | `always` | Confirmation for mail and invitations. See [Change confirmation](#change-confirmation). |
| `confirmAfterUntrustedContent` | boolean | `true` | After the client has received untrusted content, outbound actions ask for confirmation. See [Untrusted content marker](#untrusted-content-marker). |
| `maxPerHour` | integer, 1 to 10000 | `10` | Outbound actions per account over a sliding hour. Counted in memory per server process: a restart resets it, separate stdio processes count separately. |
| `maxRecipients` | integer, 1 to 1000 | `20` | Recipients of one message. |
| `flagUnknownRecipients` | boolean | `true` | Mark recipients that are not in the account's contacts in the confirmation. |

`safety.drafts`:

| Field | Type | Default | Meaning |
|---|---|---|---|
| `maxPerHour` | integer, 1 to 10000 | `30` | Drafts stored by `icloud_draft_create` and `icloud_draft_update` per account over a sliding hour. A refused call stores nothing. `icloud_draft_delete` is not counted. |
| `maxBytesPerHour` | integer, 1048576 to 68719476736 | `104857600` (100 MiB) | Bytes of the drafts stored per account over a sliding hour, measured as the stored message (attachments in base64 included). Attachments copied from other messages (`forwardAttachments`) count when they are downloaded, even when the draft is then not stored, and are downloaded only within what is left of the hour. A draft larger than this value is never stored. |

Both limits keep an agent in a loop from filling the iCloud storage with drafts. They are kept in memory only, per server process, and shared by every session of that process. They are not written to disk: stopping and starting the server (a crash, a restart by systemd, a client that starts the stdio server again) resets both to zero, and separate stdio processes count separately. For a hard limit across restarts, rely on the iCloud storage quota or restart the server rarely.

### Own drafts list

`icloud_draft_update` and `icloud_draft_delete` change only drafts this server stored, and without a question only while the content still matches what the server stored. The server keeps a list of them in `own-drafts.json`, in the same directory as `untrusted-state.json` (see below). Each entry holds the SHA-256 of the Message-ID of a draft with the account alias, the time it was stored, and a digest of the stored content, at most 2000 entries for at most 400 days, with mode 0600 and the same ownership and permission checks as the audit log. The drafts themselves carry no mark of the server. When a draft no longer matches its digest, because the user changed it in a mail app, or its entry has no digest because an older server version stored it, update and delete ask first and show the current content, whatever the level of the tool, even `allow`. When a draft is too large to be read here, `icloud_draft_delete` cannot check whether it still matches what the server stored, and asks with that reason. Without anyone to answer, the call is refused, which matters for scheduled runs. `icloud_draft_send` still refuses such drafts: it sends only drafts exactly as stored.

If the file is broken or fails the checks, no draft counts as stored by the server: update and delete refuse every draft, create still works and reports `recorded: false`. `icloud-mcp doctor` checks the file. Deleting it starts an empty list, the drafts recorded in it then count as the user's.

### Untrusted content marker

When a client has received untrusted content, the server marks that client for 24 hours. While the mark is set, outbound actions need confirmation if `safety.outbound.confirmAfterUntrustedContent` is `true`.

The mark is stored per client in `untrusted-state.json`. HTTP clients are keyed by token name, stdio is keyed as `stdio`, all OAuth grants share the key `oauth:owner`. The file lies in the directory of the audit log when `audit.enabled` is `true` and `audit.path` is set. Otherwise it lies in the directory of the settings file. In env-only mode it lies in the default configuration directory.

When the file cannot be written, the server leaves the trace file `untrusted-state.json.unsaved` next to it. While the trace exists, every client counts as marked for 24 hours, also after a restart or after the file was fixed or deleted. `icloud-mcp doctor` reports the trace file; deleting it ends the extra marks once the state file works again.

### `audit`

| Field | Type | Default | Meaning |
|---|---|---|---|
| `enabled` | boolean | `true` | Write the audit log. |
| `level` | `all` or `changes` | `all` | `changes` records only calls that write, plus outbound actions. |
| `path` | path, max 4096 characters | `audit.jsonl` next to the settings file | Audit log file. |
| `maxBytes` | integer, 64 KiB to 1 GiB | `10485760` (10 MiB) | The log is rotated when it reaches this size. |
| `keep` | integer, 0 to 100 | `5` | Number of old log files kept after rotation. |

### `limits`

| Field | Type | Default | Meaning |
|---|---|---|---|
| `maxOutputChars` | integer, 1000 to 10000000 | `60000` | Longer tool output is cut to this many characters. The injection heuristics scan at most twice this many characters per result. |
| `maxResponseBytes` | integer, 64 KiB to 1 GiB | `20971520` (20 MiB) | Largest response accepted from a server. |
| `maxItems` | integer, 1 to 10000 | `500` | Largest number of items a list tool returns. |

### `http`

Used by `icloud-mcp http serve` only. The server listens on plain HTTP unless `tls` is set.

| Field | Type | Default | Meaning |
|---|---|---|---|
| `host` | host name without port | `127.0.0.1` | Address to bind. |
| `port` | integer, 1 to 65535 | `7337` | Port to bind. |
| `path` | string | `/mcp` | URL path. A slash followed by up to 127 characters from `A-Z`, `a-z`, `0-9`, `.`, `_`, `~`, `/` and `-`. |
| `tls.certFile` | path, max 4096 characters | required with `tls` | Server certificate. |
| `tls.keyFile` | path, max 4096 characters | required with `tls` | Private key. |
| `allowedHosts` | list of `host` or `host:port`, max 50 | `[]` | Extra `Host` header values. An entry with a port must match the port exactly. |
| `allowedOrigins` | list of origins, max 50 | `[]` | Browser origins such as `https://app.example.com`. A request with an `Origin` header is refused unless its origin is listed. |
| `trustedProxies` | list of IP addresses, max 50 | `[]` | Peers whose `CF-Connecting-IP` header names the client. Only when the TCP peer is one of these addresses, the address in that header counts for the limits, `oauth.apiNetworks` and the audit log. Anything else in the header, or the header from any other peer, is ignored. |
| `maxSessions` | integer, 1 to 1000 | `16` | Concurrent sessions. With more than one token, one token may hold at most half of them (at least 1). |
| `sessionIdleMinutes` | integer, 1 to 1440 | `30` | Idle time after which a session is closed. |
| `tokens` | map | `{}` | Client tokens, keyed by token name. |
| `oauth` | object | none | Built in OAuth 2.1 authorization server, see below. |
| `uploads` | object | see below | Upload links for draft attachments, see below. |

Without TLS, a bind address that is not loopback makes the server start with a warning on stderr, and `doctor` reports it. A request is refused when its `Host` header is neither the bind address nor one of the allowed hosts. Loopback names are always allowed.

`http.tokens.<name>`:

| Field | Type | Default | Meaning |
|---|---|---|---|
| `hash` | `sha256:` followed by 64 hex digits | required | SHA-256 hash of the token. The token itself is never stored. |
| `profile` | profile name | none (base settings) | Profile that restricts this client. Must be `default` or a key under `profiles`. |
| `expires` | date `YYYY-MM-DD` | none | The token works until the end of this date (UTC) and is refused from the next day on. |

Create a token with `icloud-mcp http token add <name> [--profile <p>] [--expires <date>]`. The token is shown once, and the file keeps only its hash. `icloud-mcp http token list` shows the tokens without their hashes, and `icloud-mcp http token remove <name>` deletes one. A running server reads the tokens at start, restart it after a change.

`http.oauth`:

With `enabled: true` the server is also an OAuth 2.1 authorization server for one owner, for remote clients that require OAuth, such as custom connectors in claude.ai. Static tokens keep working next to it. Details in [architecture.md](architecture.md), section "OAuth".

| Field | Type | Default | Meaning |
|---|---|---|---|
| `enabled` | boolean | `false` | Switches the OAuth endpoints and pages on. |
| `publicUrl` | https origin | required with `enabled` | The address clients see, such as `https://icloud.example.com`, without path. It is the issuer, and with `http.path` appended the protected resource. `http://` only for `localhost`, `127.0.0.1` or `[::1]`. Its host is added to the allowed hosts and its origin to the allowed origins. |
| `profile` | profile name | `default` | Profile of every OAuth access token. Must be `default` or a key under `profiles`. |
| `accessTokenMinutes` | integer, 5 to 1440 | `60` | Lifetime of an access token. A stolen access token works until it expires, keep it short for a public connector (for example 15), see `apiNetworks`. |
| `refreshIdleDays` | integer, 1 to 3650 | `90` | A grant ends when it was not refreshed for this many days. Must not be larger than `refreshMaxDays`. |
| `refreshMaxDays` | integer, 1 to 3650 | `365` | A grant ends this many days after the consent, however often it is used. |
| `redirectUris` | list of URLs, 1 to 20 | the claude.ai and claude.com callbacks | Redirect URIs that clients may use. `https://` URLs match exactly. `http://localhost/*`, `http://127.0.0.1/*` and `http://[::1]/*` allow any port and path for local clients such as Claude Code, and only when listed here. |
| `registration` | `closed` or `open` | `closed` | `closed`: no dynamic client registration. Only confidential clients exist, created on the setup page or with `icloud-mcp http oauth client-code`, and they authenticate at the token endpoint with their secret (`client_secret_post` or `client_secret_basic`). `open`: clients register themselves (RFC 7591) as public clients without secret. See below. |
| `approvals` | any | ignored | Without effect, the approval page is gone. Older settings files may still name it with any value, the server loads them and warns once at start and in `icloud-mcp doctor`. Remove it. |
| `apiNetworks` | list of IPv4 or IPv6 networks (CIDR), max 50 | `[]` (no restriction) | When set, OAuth access tokens on the MCP path and requests to `/oauth/token` are accepted only from these networks, others get 403. The setup, sign-in and consent pages are not restricted, your browser opens them. Static tokens are not affected. This does not tie a token to you, see below. |

With OAuth configured, `http.path` must not lie under `/oauth` or `/.well-known`.

The state of the OAuth server (password hash, TOTP secret, the key of the device cookie, clients with the hashes of their secrets, grants, hashes of codes and tokens) lies in `oauth-state.json` next to the settings file, with mode 0600 and the same trust rules as the settings file. Set up the sign-in with `icloud-mcp http oauth setup-code`. `icloud-mcp http oauth list` shows clients and grants, `icloud-mcp http oauth revoke <id>` ends a grant or removes a client with its grants, `--all` ends every grant and voids the device cookies of earlier sign-ins. A new setup ends every grant and removes the earlier clients with a secret. A revoke takes effect for a running server at once.

Why `registration: closed` is the default: with open registration anyone can register a client named like yours and send you a link to the consent page. With `closed` only the clients you created exist, and a code is worth nothing without the client secret, which only your claude.ai connector holds. Use `open` for clients that cannot take a client ID and secret, for example Claude Code with `http://localhost/*` in `redirectUris`.

`apiNetworks` for claude.ai: Anthropic sends MCP and token requests from fixed networks, listed under "Outbound IP addresses" at https://platform.claude.com/docs/en/api/ip-addresses (as of November 2026 `160.79.104.0/21` and `153.61.208.0/20`). Check the list before you rely on it, it can change. With `apiNetworks` set, Claude Code or another client on your own computer can no longer use OAuth tokens, unless its network is listed too. Behind a tunnel the address comes from `CF-Connecting-IP`, so `trustedProxies` must name the tunnel connector, otherwise every request counts as coming from the connector and is refused.

`apiNetworks` is no protection for a stolen token. The same Anthropic networks carry the MCP connector of the Claude API, which every Anthropic customer can point at any server with any bearer token. A stolen access token therefore works through Anthropic's services, for any Anthropic customer, until it expires. Keep `accessTokenMinutes` short (for example 15) and `registration: closed`, so a stolen refresh token is useless without the client secret.

Example for a server behind a Cloudflare Tunnel, whose connector reaches the server from `192.0.2.10`:

```yaml
http:
  host: 0.0.0.0
  port: 7337
  trustedProxies: ['192.0.2.10']
  oauth:
    enabled: true
    publicUrl: https://icloud.example.com
    profile: connector
    registration: closed
    apiNetworks: ['160.79.104.0/21', '153.61.208.0/20']
profiles:
  connector:
    disable: ['icloud_message_delete']
```

#### Connect claude.ai

1. On the server: `icloud-mcp http oauth setup-code`. It prints a one time code, valid 15 minutes.
2. Open `<publicUrl>/oauth/setup` in your browser, enter the code and choose a password of at least 12 characters.
3. Scan the QR code with an authenticator app and confirm with a code from the app.
4. The last page shows the connector URL (`<publicUrl>` plus `http.path`), a client ID and a client secret. The secret is shown only this once.
5. In claude.ai: Customize, Connectors, "+ Add", "Add custom connector". Enter a name and the connector URL, choose "Continue". Under "OAuth client" choose "Use your own OAuth client" and enter the client ID and the client secret. Choose "Add".
6. claude.ai opens the consent page of the server. Enter password and authenticator code and choose Allow.

For one more client without a new setup, run `icloud-mcp http oauth client-code` and open `<publicUrl>/oauth/client`. The page asks for that code, the password and an authenticator code, then shows a new client ID and secret once. No command prints a client secret.

#### `http.uploads`

Upload links let an agent that runs in a sandbox of its own (for example a Claude Code cloud environment) attach files it built there without passing them as base64 through a tool call. `icloud_draft_upload` returns a one time link to `<publicUrl>/upload/<token>`, the agent uploads the file with `curl -T <file> <url>` (HTTP `PUT`), and `icloud_draft_create` or `icloud_draft_update` attach it with `uploads: ["<uploadId>"]`. Details in [architecture.md](architecture.md), section "Upload links".

Upload links exist only with `icloud-mcp http serve` and a public URL: `http.uploads.publicUrl`, else `http.oauth.publicUrl`. Over stdio, and without a public URL, the tool and the `uploads` argument are refused. Download links of `icloud_attachment_link` work with the same public URL and need no setting of their own.

When an access control stands before the server (for example Cloudflare Access), it must let `/download/` and `/upload/` through: the link routes carry their own credential (the link itself) and no bearer token, so a check that asks for one more login there blocks them.

| Field | Type | Default | Meaning |
|---|---|---|---|
| `publicUrl` | https origin | `http.oauth.publicUrl` | Origin the links point to, such as `https://icloud.example.com`, without path. `http://` only for `localhost`, `127.0.0.1` or `[::1]`. Its host is added to the allowed hosts. |
| `linkMinutes` | integer, 1 to 60 | `15` | A link works this many minutes after it was issued, and only once. The first upload uses it up, also when it fails. |
| `keepHours` | integer, 1 to 168 | `24` | An uploaded file can be attached to any number of drafts for this many hours after the upload. |
| `maxFileBytes` | integer, 1024 to 1 GiB | `10485760` (10 MiB) | Largest file. `attachments.maxUploadBytes` limits it as well, the smaller value counts. Must not be larger than `maxTotalBytes`. |
| `maxFiles` | integer, 1 to 1000 | `50` | Open links and kept uploads together. |
| `maxTotalBytes` | integer, 1 MiB to 16 GiB | `209715200` (200 MiB) | Bytes of the kept uploads and of the uploads in flight together. |

The link is the credential: it carries 256 random bits, the server keeps only its SHA-256, and no bearer token is needed for the upload. `oauth.apiNetworks` does not apply to it, because the addresses of a sandbox are not known. Only the OAuth grant or static token that asked for a link can attach its upload. Unknown, used and expired links count per client address, 10 in 5 minutes block further unknown links of that address for 15 minutes, a valid link is never blocked. With `http.path` under `/upload` the settings file is refused.

The state lies in `uploads.json` and the files in the directory `uploads`, both next to `own-drafts.json` (see [Untrusted content marker](#untrusted-content-marker) for the directory). `uploads.json` has mode 0600 and the trust checks of the other state files, the directory `uploads` must have mode 0700 and belong to the server user, its files have mode 0600. Expired links and uploads are removed at start and every 5 minutes. A broken `uploads.json` is never overwritten: no link is issued or accepted and no upload can be attached until it is fixed or deleted, deleting it drops every open link and upload.

For a Claude Code cloud environment set the network access to **Custom** and add the host of `publicUrl` under **Allowed domains**, otherwise the sandbox cannot reach the server ([Configure cloud environments](https://code.claude.com/docs/en/cloud-environments)). The tool calls themselves go through Anthropic's servers and need no entry.

### Profiles

A profile narrows the base settings for the clients that use it. A profile can only restrict.

| Field | Type | Default | Meaning |
|---|---|---|---|
| `readOnly` | boolean | none | `true` makes the session read-only. `false` changes nothing. |
| `accounts` | list of account aliases, max 100 | all accounts | Only these accounts are visible to the session. |
| `disable` | list of category IDs or tool names, max 200 | none | Categories and tools that are switched off for the session. Naming a tool that newer tools follow switches those off too (see [Categories and tool switches](#categories-and-tool-switches)), for example `icloud_mail_send` takes `icloud_draft_send` with it. |
| `ask` | list of category IDs or tool names, max 200 | none | Categories and tools that ask before every call of the session, followers included (see [Categories and tool switches](#categories-and-tool-switches)). Only tightens. |
| `confirmChanges` | `auto`, `always` or `never` | none | Stricter confirmation policy for plain changes of the session. |
| `confirmDestructive` | `auto`, `always` or `never` | none | Stricter confirmation policy for the session. |
| `outboundConfirm` | `auto`, `always` or `never` | none | Stricter confirmation policy for outbound actions of the session. |

## Categories and tool switches

Tools belong to one of these categories. The ID is the key under `categories`.

| ID | Title |
|---|---|
| `core` | Core |
| `calendar` | Calendar |
| `reminders` | Reminders |
| `contacts` | Contacts |
| `mail` | Mail |

Each category has these fields:

| Field | Type | Default | Meaning |
|---|---|---|---|
| `enabled` | boolean | `true` | `false` switches the whole category off. |
| `tools` | map of tool names to `off`, `ask` or `allow` | `{}` | Level per tool. Names look like `icloud_something`. `false` means `off`, `true` means on with the preset of the tool. |

Rules:

- A tool is active when its category is enabled and its own entry under `tools` is not `off` or `false`. Inactive tools are not offered to the MCP client.
- Each entry under `tools` sets the level of the tool:

| Level | Meaning |
|---|---|
| `off` | The tool does not exist for the client. `false` means the same. |
| `ask` | You confirm every call. A call nobody can be asked about is refused. |
| `allow` | No question. Three lower bounds stay: sharing or publishing a calendar always asks, sending after the client read third party content asks while `safety.outbound.confirmAfterUntrustedContent` is on, and changing or deleting an own draft the user edited in a mail app asks (see [Own drafts list](#own-drafts-list)). |

  `true` means on with the preset of the tool: reads and the own-draft tools run without a question, every other change asks. A missing entry counts like `true`, except for the four tools below. Change the level with `icloud-mcp tools set <tool|category> off|ask|allow`, see the state of every tool with `icloud-mcp tools`. A category name changes only the tools that change something for `ask`, and never switches on what is off.

```yaml
categories:
  mail:
    tools:
      icloud_message_delete: ask   # confirm every permanent deletion
      icloud_mail_send: allow      # send without a question
      icloud_message_get: off      # no access to message content
```

- The `core` category is always active. Its `enabled` switch has no effect. Single core tools can still be switched off with `tools`.
- Four tools are off without an entry of their own: `icloud_message_delete`, `icloud_calendar_share`, `icloud_calendar_unshare` and `icloud_calendar_publish`. A fresh file written by the CLI names them everywhere: `ask` for the profiles Full and Read only, `off` where the profile leaves them out (Everyday, Read and drafts). Files from before have no entry and stay off. An update alone never loosens a file.
- A tool that came later than an older tool with the same effect follows the switch of its model until it has an entry of its own (`src/config/follows.ts`, 22 pairs). Without an entry of its own the follower follows the model, with one the entry counts: an `ask` entry of the model makes the follower ask, an `off` or `false` entry switches it off. A profile `disable` entry or an `ICLOUD_MCP_DISABLE` entry that switches the model off switches the follower off too, whatever the categories say. Who switches the older tool off gets the newer one only with an entry of its own. The exception is `icloud_attachment_link` and `icloud_attachment_get` in profiles (`OWN_ENTRY_WINS` in `src/config/follows.ts`): a profile with its own entry keeps the link or the read on while saving stays off. `icloud_policy` names such tools as `disabledByOlderTool`, so the user sees why they are off, and `config sync` adds the follower to a profile list that names the model, so writing the entries out never changes what is active. A follower entry of `allow` never carries over: it was given for that tool only, so the follower asks or runs with its preset unless it has an entry of its own.

| Newer tool | Follows |
|---|---|
| `icloud_draft_send` | `icloud_mail_send` |
| `icloud_calendar_import` | `icloud_event_create` |
| `icloud_event_attachment_add` | `icloud_event_update` |
| `icloud_event_attachment_remove` | `icloud_event_update` |
| `icloud_contact_import` | `icloud_contact_create` |
| `icloud_contact_photo_set` | `icloud_contact_update` |
| `icloud_message_junk` | `icloud_message_move` |
| `icloud_mailbox_mark_read` | `icloud_message_flag` |
| `icloud_attachment_link` | `icloud_attachment_save` |
| `icloud_attachment_get` | `icloud_attachment_save` |
| `icloud_thread_get` | `icloud_message_get` |
| `icloud_event_search` | `icloud_event_list` |
| `icloud_invitation_list` | `icloud_event_list` |
| `icloud_calendar_export` | `icloud_event_list` |
| `icloud_calendar_changes` | `icloud_event_list` |
| `icloud_event_attachment_get` | `icloud_event_get` |
| `icloud_free_slots` | `icloud_freebusy` |
| `icloud_contact_export` | `icloud_contact_list` |
| `icloud_contact_birthdays` | `icloud_contact_list` |
| `icloud_contact_duplicates` | `icloud_contact_list` |
| `icloud_contact_changes` | `icloud_contact_list` |
| `icloud_contact_photo_get` | `icloud_contact_get` |

```yaml
categories:
  reminders:
    enabled: false
  mail:
    tools:
      icloud_message_delete: ask
```

### Tool preset

`toolPreset: drafts` is what `setup` writes for the profile "Read and drafts". The server evaluates it on every start, on top of the switches:

- Active can only be a tool with access `read` or a draft tool: a mail tool whose name has the prefix of `icloud_draft_create` up to `draft_` and that has no outbound hook (`DRAFT_TOOL_PREFIX` in `src/config/preset.ts`). Today these are `icloud_draft_create`, `icloud_draft_update`, `icloud_draft_delete` and `icloud_draft_upload`. `icloud_draft_send` has an outbound hook and stays off.
- A switch can turn such a tool off. A switch set to `true` or `allow` does not turn any other tool on.
- A tool of a later version that is not a read stays off, although the file does not name it. `icloud-mcp config sync` adds it as `off`, reads as `allow` and draft tools with their preset (`true` where local files ask, `allow` otherwise).
- `icloud-mcp tools` shows the tools the preset keeps off as "not in toolPreset".

Remove the line to manage every tool with the switches alone.

## Read-only

Read-only mode keeps tools with access `read` and removes tools with access `write` or `destructive`.

- Top-level `readOnly: true`, a profile with `readOnly: true`, or `ICLOUD_MCP_READ_ONLY` removes these tools for every account.
- If every account of the session is read-only, these tools are removed as well.
- If only some accounts are read-only, the tools stay available. A call that writes to a read-only account is refused with `Account "<alias>" is read-only, <tool> was not run. Use another account or change readOnly in the settings file.` The other accounts still accept writes.
- Read-only refers to iCloud. `icloud_attachment_save` has access `read` and stays available, it writes files into `attachments.downloadDir`. Switch it off with `disable` in the profile or `icloud_attachment_save: off` under `categories.mail.tools` if a client should not write local files.

## Change confirmation

Three switches decide whether a call asks the user. Each takes `always`, `auto` or `never`, and each defaults to `always`:

- `confirmChanges`: changes that delete and send nothing, for tools that are on with `true` or have no entry.
- `confirmDestructive`: deletions and calls that a tool flags for confirmation.
- `safety.outbound.confirm`: mail and invitations.

A tool with an entry of `ask` always asks, one with `allow` never does, whatever the switches say. A profile (`profiles.*.ask`, `profiles.*.confirmChanges`, `profiles.*.confirmDestructive`, `profiles.*.outboundConfirm`) can only tighten: it raises questions, never removes them.

- `always`: the user is asked if the client supports form elicitation. Without it, the call is refused, nothing is sent or changed, and the message suggests a client with elicitation support or a changed setting. In Claude it also suggests a new chat.
- `auto`: if the MCP client supports form elicitation, the user is asked to confirm. Without it, the call runs without a question from this server. What you give up with `auto`: then only the tool approval of the client stands between the call and the user. When the tool stands on "always allow" there, nobody asks at all. The audit log records such calls with `confirmation: unavailable`.
- `never`: the call runs without asking.

A session of protocol 2025-11-25 and earlier that is signed in with OAuth counts as a session the client cannot ask, even when the client declares elicitation, because Claude shows the question to nobody there. Static tokens and stdio keep the question in such sessions.

Sharing a calendar, ending the sharing and publishing always ask, whatever the switches say. After the client has received third party content, outbound actions ask while `safety.outbound.confirmAfterUntrustedContent` is on, also for tools with `allow`. A call that is not confirmed is refused and not run.

A file written by an older `setup` names `auto` explicitly. New files default to `always`, but an explicit `auto` stays `auto` until you change it: write `always` over it. `icloud-mcp doctor` warns while any switch still says `auto`.

A question over 4000 characters comes in up to 4 parts of at most 4000 characters each, at most 30 KiB together. Every part starts with `Part 2 of 3, icloud_mail_send on account "personal". It runs only when every part is allowed.` The call runs only when every part is allowed, an incomplete answer counts as not confirmed. A longer question is refused, nothing is cut. An answer counts once and for 10 minutes.

## Limits

- `limits.maxOutputChars` cuts long tool output.
- `limits.maxResponseBytes` caps the size of a single response from a server.
- `limits.maxItems` caps the number of items a list tool returns.

## Environment tightening

`ICLOUD_MCP_READ_ONLY` and `ICLOUD_MCP_DISABLE` work in file mode and in env-only mode. They can only make the settings stricter.

| Variable | Effect |
|---|---|
| `ICLOUD_MCP_READ_ONLY` | Boolean. True sets the top-level `readOnly` to true. False changes nothing. |
| `ICLOUD_MCP_DISABLE` | Comma-separated list of category IDs and tool names. A category ID sets `enabled: false` for that category. A tool name sets its switch to `off`. Unknown names stop startup. Naming `core` has no effect, because the core category stays active. |

The boolean variables accept `1`, `true`, `yes` or `on` as true, and `0`, `false`, `no`, `off` or an empty value as false. Case and surrounding spaces are ignored. Any other value stops startup with an error.

`ICLOUD_MCP_ALLOW_WRITE` is not a tightening switch. It is read in env-only mode only, see below.

## Env-only mode

Env-only mode is used when no explicit path is set (neither `--config` nor `ICLOUD_MCP_CONFIG`), the default file does not exist, and `ICLOUD_APPLE_ID` is set. It builds one account with the alias `default`, and that alias is also the `defaultAccount`.

| Variable | Required | Meaning |
|---|---|---|
| `ICLOUD_APPLE_ID` | yes | Same as `appleId`. |
| `ICLOUD_APP_PASSWORD` | one of the three password variables | The app-specific password itself. |
| `ICLOUD_APP_PASSWORD_FILE` | one of the three password variables | Path to a file with the app-specific password. The file rules are the ones for `source: file` in [secrets.md](secrets.md). |
| `ICLOUD_APP_SPECIFIC_PASSWORD` | one of the three password variables | Older name of the password variable. Still accepted, with a deprecation warning at startup. Use `ICLOUD_APP_PASSWORD` instead. |
| `ICLOUD_MAIL_ADDRESS` | no | Same as `mail.address`. |
| `ICLOUD_MCP_ALLOW_WRITE` | no | Boolean. Set to true to allow writes. Without it, env-only mode is read-only. |

Rules:

- Set exactly one of the three password variables. An empty value counts as not set.
- Env-only mode is read-only unless `ICLOUD_MCP_ALLOW_WRITE` is true. This is the only variable that loosens the settings.
- `icloud_message_delete`, `icloud_calendar_share`, `icloud_calendar_unshare` and `icloud_calendar_publish` are off, as in a fresh settings file.
- Settings without a variable (`timeoutSeconds`, `attachments`, `limits`, `audit`, `categories` and so on) keep their defaults.
- If a settings file is found (at the path from `--config`, `ICLOUD_MCP_CONFIG` or the default location), it wins. `ICLOUD_APPLE_ID` and the other account variables are then ignored, and a warning says so.

## Startup output

The server writes to stderr, prefixed with `[icloud-mcp]`. Among others it reports:

- a settings file that is present while `ICLOUD_APPLE_ID` is set (the account variables are ignored),
- the deprecated `ICLOUD_APP_SPECIFIC_PASSWORD`,
- plain HTTP on an address that is not loopback.

Invalid settings and failed file checks stop the server with the message and exit code 1.
