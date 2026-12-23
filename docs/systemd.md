# Running the HTTP server with systemd

[`deploy/icloud-mcp.service`](../deploy/icloud-mcp.service) is an example unit for `icloud-mcp http serve` on a Linux server, for example behind a Cloudflare Tunnel for a claude.ai connector (see "Remote connector with OAuth" in the [README](../README.md)). It runs the server as an unprivileged system user with a strict systemd sandbox.

## Layout

| Path | Owner and mode | Content |
|---|---|---|
| `/opt/icloud-mcp/releases/<version>` | `root:root`, files `0644`, directories `0755` | `dist`, `package.json`, `package-lock.json`, `LICENSE`, `config.schema.json` and `node_modules` |
| `/opt/icloud-mcp/current` | `root:root` symlink | points to the active release |
| `/etc/icloud-mcp` | `icloud-mcp:icloud-mcp 0700` | settings directory. The server writes `oauth-state.json` here, next to the settings file. |
| `/etc/icloud-mcp/config.yaml` | `icloud-mcp:icloud-mcp 0400` | settings file |
| `/etc/icloud-mcp/secrets` | `icloud-mcp:icloud-mcp 0500` | password files of the `file` source |
| `/etc/icloud-mcp/secrets/<name>` | `icloud-mcp:icloud-mcp 0400` | app-specific password |
| `/var/lib/icloud-mcp` | `icloud-mcp:icloud-mcp 0700` | audit log, `untrusted-state.json`, `own-drafts.json`, `uploads.json` and the directory `uploads` of the upload links |

The settings file and the state files must belong to the server user or root and must not be writable by group or others. A password file of the `file` source must have no group or other bits at all, so a file owned by root with mode `0600` cannot be read by the service user: give it to the service user. Inside the sandbox of the unit, the settings file and the secrets directory are read only mounts, so the running server can change neither.

In the settings file, put the audit log under `/var/lib/icloud-mcp` (`audit.path: /var/lib/icloud-mcp/audit.jsonl`), and set `attachments.downloadDir` to a directory below it or switch `icloud_attachment_save` off.

## Install

```sh
# Build on a machine with the dev dependencies: npm ci && npm run build
sudo useradd --system --user-group --home-dir /var/lib/icloud-mcp --no-create-home \
  --shell /usr/sbin/nologin icloud-mcp
sudo install -d -o root -g root -m 0755 /opt/icloud-mcp/releases/0.2.0
# Copy dist (without *.map), package.json, package-lock.json, LICENSE and
# config.schema.json into the release directory, then:
cd /opt/icloud-mcp/releases/0.2.0
sudo npm ci --omit=dev --omit=optional --ignore-scripts
sudo ln -sfn /opt/icloud-mcp/releases/0.2.0 /opt/icloud-mcp/current
sudo install -d -o icloud-mcp -g icloud-mcp -m 0700 /etc/icloud-mcp /var/lib/icloud-mcp
sudo install -d -o icloud-mcp -g icloud-mcp -m 0500 /etc/icloud-mcp/secrets
sudo install -m 0644 deploy/icloud-mcp.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now icloud-mcp
```

Put the settings file and the password file in place with the owners and modes from the table before the first start. `--omit=optional` leaves out `@napi-rs/keyring`, the `keyring` source then does not work, which is fine on a server.

Run the CLI as the service user, so that the files it writes belong to that user:

```sh
sudo runuser -u icloud-mcp -- /usr/bin/node /opt/icloud-mcp/current/dist/index.js doctor --config /etc/icloud-mcp/config.yaml
sudo runuser -u icloud-mcp -- /usr/bin/node /opt/icloud-mcp/current/dist/index.js http oauth setup-code --config /etc/icloud-mcp/config.yaml
```

## Network

The unit binds to `http.host` and `http.port` from the settings file. Without `http.tls` the hop from the proxy or tunnel connector to the server is plain HTTP, so allow the port only from the connector address, for example with nftables, and list that address in `http.trustedProxies`. If the server address comes from DHCP, reserve it, because the bind address is fixed in the settings file.

## Limit outgoing connections

The server only talks to Apple: CalDAV, IMAP and SMTP over TCP 443, 993 and 587, plus DNS for the resolver. This nftables example holds the service user `icloud-mcp` to that, everything else from that user is dropped:

```nft
table inet filter {
  chain output {
    type filter hook output priority 0; policy accept;
    meta skuid "icloud-mcp" oif "lo" accept
    meta skuid "icloud-mcp" ct state established,related accept
    meta skuid "icloud-mcp" udp dport 53 accept
    meta skuid "icloud-mcp" tcp dport 53 accept
    meta skuid "icloud-mcp" tcp dport { 443, 993, 587 } ip daddr 17.0.0.0/8 accept
    meta skuid "icloud-mcp" tcp dport { 443, 993, 587 } ip6 daddr { 2a01:b740::/32, 2620:149::/32, 2403:300::/32 } accept
    meta skuid "icloud-mcp" reject
  }
}
```

Narrow the DNS rules to the address of the own resolver when it is fixed. Apple changes its networks over time, so check the ranges when logins start failing. A reverse proxy or tunnel in front must let the paths `/approve/`, `/upload/` and `/download/` through, otherwise the approval page and the file and download links break.

## Checks

- `systemd-analyze security icloud-mcp` rates the sandbox. The unit leaves out `MemoryDenyWriteExecute`, because Node.js needs writable executable memory for its JIT. In an unprivileged container some options may not take effect, check `NoNewPrivs`, `Seccomp` and `CapBnd` in `/proc/<pid>/status` of the running server.
- `journalctl -u icloud-mcp` shows the start messages, including the warning about HTTP without TLS on an address other than loopback.
