# Secrets

Each account needs one secret: its app-specific password for iCloud. The
settings file names where the password comes from in the `password` key of an
account and never holds the value. A plain string in `password` is rejected.

For the rest of the settings file see [configuration.md](configuration.md).

Use an app-specific password, never the Apple ID password. Create one at
appleid.apple.com > Sign-In and Security > App-Specific Passwords. The Apple ID
password does not work and must not be stored.

## Principles

- The settings file holds a reference, never the value.
- Secrets are resolved per account on the first request that needs them, not at
  startup. An account whose password cannot be read fails on its first request
  and does not affect the other accounts.
- A successful lookup is kept in memory only, for the lifetime of the process,
  and registered for redaction. A failed lookup is not kept, so fixing the
  source needs no restart.
- Errors name the account and the source, never the value. Known secret values
  are removed from error text.

## Sources

| `source` | The value comes from | Keys |
|---|---|---|
| `env` | an environment variable of the server process | `name` |
| `file` | a file | `path` |
| `keyring` | the OS keychain | `service`, `account` |
| `1password` | the 1Password CLI, `op read` | `ref`, `account`, `binary` |
| `bws` | the Bitwarden Secrets Manager CLI, `bws secret get` | `secretId`, `accessToken`, `serverUrl`, `binary` |
| `vault` | the Vault CLI, `vault kv get` | `address`, `path`, `field`, `mount`, `token`, `namespace`, `binary` |
| `pass` | the `pass` password store, `pass show` | `name`, `binary` |
| `command` | a command you name, started without a shell | `command`, `timeoutSeconds` |

`binary` is an executable name looked up in PATH, or an absolute path. Each
example below is the value of `password` for one account, written under
`accounts.<alias>`. The values are placeholders.

### env

```yaml
password:
  source: env
  name: ICLOUD_PERSONAL_PASSWORD
```

Reads the variable `name`, trimmed. An empty value is an error. The name
consists of letters, digits and underscores, does not start with a digit, and
is at most 128 characters long.

In env-only mode, `ICLOUD_APP_PASSWORD` becomes an `env` reference to that
variable, and `ICLOUD_APP_PASSWORD_FILE` becomes a `file` reference. The value
is not copied into the settings.

### file

```yaml
password:
  source: file
  path: ~/.config/icloud-mcp/personal-password
```

Reads the file at `path`, with a leading `~` expanded, and uses its trimmed
content. Rules:

- The file is a regular file of at most 64 KiB and must not be empty.
- The file must be owned by the current user or by root.
- A symlink is followed only when the link itself is owned by the current user
  or by root. A dangling symlink is an error.
- On POSIX systems, group and other permission bits must be 0. Run
  `chmod 600 <path>`. The exception is a root-owned file under `/run/secrets/`,
  where both the path and its real target are not writable by group or others.
  Container secrets, as Docker and Kubernetes mount them, are accepted there.
- The owner and permission checks are skipped on Windows.

### keyring

```yaml
password:
  source: keyring
  service: icloud-mcp
  account: personal
```

Reads the entry for `service` and `account`. `service` defaults to
`icloud-mcp` and `account` to the account alias. This source needs the optional
package `@napi-rs/keyring`. Without it, the error starts with "the OS keychain
is not available". Storing the password is described in
[Storing the password in the keychain](#storing-the-password-in-the-keychain).

### 1password

```yaml
password:
  source: 1password
  ref: op://Private/icloud-personal/app-password
  account: example.1password.com
```

Runs `op [--account <account>] read --no-newline <ref>`. The `--account` option
is added when `account` is set. `ref` must start with `op://` and must not
contain whitespace. These variables are passed on to `op` when they are set in
the server process: `OP_SERVICE_ACCOUNT_TOKEN`, `OP_CONNECT_HOST`,
`OP_CONNECT_TOKEN`, `OP_ACCOUNT`, `OP_CONFIG_DIR`,
`OP_BIOMETRIC_UNLOCK_ENABLED`, and every variable whose name starts with
`OP_SESSION_`.

### bws

```yaml
password:
  source: bws
  secretId: 00000000-0000-0000-0000-000000000000
  serverUrl: https://secrets.example.com
```

Runs `bws secret get <secretId> --output json --color no` and uses the `value`
field of the result, trimmed. `secretId` must be a UUID. The access token comes
from the nested reference `accessToken`, or else from the variable
`BWS_ACCESS_TOKEN` of the server process. It is passed to `bws` as an
environment variable, never as an argument. `serverUrl` must be an https URL
without credentials and is passed to `bws` as `BWS_SERVER_URL`. The variables
`BWS_CONFIG_FILE`, `BWS_PROFILE`, `SSL_CERT_FILE` and `SSL_CERT_DIR` are passed
on when they are set in the server process.

With the access token taken from a reference:

```yaml
password:
  source: bws
  secretId: 00000000-0000-0000-0000-000000000000
  accessToken:
    source: env
    name: ICLOUD_BWS_ACCESS_TOKEN
```

### vault

```yaml
password:
  source: vault
  address: https://vault.example.com:8200
  path: icloud/personal
  field: app_password
  mount: secret
  token:
    source: env
    name: ICLOUD_VAULT_TOKEN
```

Runs `vault kv get [-mount=<mount>] -field=<field> <path>`. `path` must not
start with `-`. `address` must be an https URL, or an http URL to `localhost`,
`127.0.0.1` or `[::1]`. It is passed as `VAULT_ADDR` and `BAO_ADDR`, and
`namespace` as `VAULT_NAMESPACE` and `BAO_NAMESPACE`. The nested reference
`token` is passed as `VAULT_TOKEN` and `BAO_TOKEN`. Where the settings name no
`address`, `namespace` or `token`, the matching variables of the server process
are passed on. The variables `CACERT`, `CAPATH`, `CLIENT_CERT`, `CLIENT_KEY`,
`TLS_SERVER_NAME` and `CONFIG_PATH`, each with the prefix `VAULT_` or `BAO_`,
are passed on when they are set in the server process. `VAULT_SKIP_VERIFY` and
`BAO_SKIP_VERIFY` are never passed on.

### pass

```yaml
password:
  source: pass
  name: icloud/personal
```

Runs `pass show <name>` and uses the first line of the output, trimmed. `name`
must not start with `-` and must not contain `.` or `..` segments. An empty
first line is an error.

### command

```yaml
password:
  source: command
  command: [example-cli, get, icloud-personal]
  timeoutSeconds: 10
```

Runs the program named in `command` with the remaining items as arguments. The
list has 1 to 64 items, and the first item must not be empty. The command is
started directly, never through a shell. The trimmed standard output is the
value. Empty output is an error. `timeoutSeconds` is from 1 to 300 and defaults
to 30 seconds.

## Nested references

Two fields take a reference of their own: `bws.accessToken` and `vault.token`.
They accept the sources `env`, `file`, `keyring` (with `account` required),
`1password`, `pass` and `command`. A nested reference cannot be `bws` or
`vault`, so references never nest further.

## Storing the password in the keychain

1. Create an app-specific password at appleid.apple.com > Sign-In and Security >
   App-Specific Passwords. The Apple ID password does not work and must not be
   stored.
2. Run `icloud-mcp secret set personal` and type the password at the hidden
   prompt. With `--stdin`, the password is read as the first line of standard
   input instead. It is never accepted as an argument, because arguments end up
   in the shell history and in the process list.
3. The entry is the one named by `service` and `account` of a `keyring`
   reference. For any other source it is `icloud-mcp` with the account alias.
4. `--use-keyring` switches the account to the keychain when it uses another
   source.

`secret set` needs the optional package `@napi-rs/keyring`, like the `keyring`
source.

## How secrets are handled

- Every child process (`op`, `bws`, `vault`, `pass` and the `command` source)
  is started without a shell and with its standard input not connected.
- A child process gets a fixed set of base variables plus the variables its
  provider needs. On Linux and macOS the base set is `PATH`, `HOME`, `USER`,
  `LOGNAME`, `LANG`, `LC_ALL`, `LC_CTYPE`, `TMPDIR`, `XDG_CONFIG_HOME`,
  `XDG_DATA_HOME`, `XDG_CACHE_HOME` and `XDG_RUNTIME_DIR`. On Windows it is a set
  of Windows variables such as `PATH`, `SYSTEMROOT` and `USERPROFILE`. Nothing
  else from the server environment is passed on.
- Every child process has a timeout. The default is 30 seconds, and the
  `command` source sets its own with `timeoutSeconds`. On POSIX systems the whole
  process group is killed when the timeout expires.
- The standard output of a child process is limited to 1 MiB. Error text from a
  failing command is cut to 300 characters. Every line the command printed on
  standard output is removed from that text, and known secret values are removed
  as well.
- Secret values are not put on the command line. `bws` and `vault` receive their
  tokens through environment variables.
