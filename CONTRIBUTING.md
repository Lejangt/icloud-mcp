# Contributing to iCloud MCP

Thank you for your interest in contributing.

This file covers setup, the project layout and the rules for changes. The design is in [docs/architecture.md](docs/architecture.md). The framework (settings file, secrets, tool registry, confirmation and CLI) follows proxmox-ve-mcp by the same author, so both servers behave alike.

## Before you start

- For bug fixes and small changes, open a pull request directly.
- For larger changes, open an issue first and describe the problem and the proposed approach. This avoids work on a change that may not be accepted.
- Do not report security vulnerabilities as issues. Follow [SECURITY.md](SECURITY.md) instead.

## Setup

Use Node.js 22.12 or newer. CI runs Node 22 and 24. Files use LF line endings (`* text=auto eol=lf` in `.gitattributes`).

```sh
npm ci
npm run typecheck
npm run lint
npm test
npm run build
npx prettier --check src test
npm run generate -- --check
gitleaks dir . --redact
```

`npm run generate` writes [docs/tools.md](docs/tools.md) and `config.schema.json` from the tool catalog. `npm run generate -- --check` writes nothing and exits with 1 when one of these files is missing or out of date. CI runs that check, so run `npm run generate` after every change to a tool.

## Layout

The full layout is in [docs/architecture.md](docs/architecture.md#layout). In short:

- `src/index.ts`: entry point, starts the server or runs a CLI command.
- `src/cli/`: setup wizard, accounts, secrets, tools, config, doctor, client config and HTTP tokens.
- `src/config/`: settings schema, loading and writing.
- `src/secrets/`: secret references and providers.
- `src/icloud/`: CalDAV, CardDAV, IMAP and SMTP clients, accounts and endpoints.
- `src/policy/`: effective policy of a call, allowlist matching, attachment directories and the outbound rate limiter.
- `src/safety/`: untrusted content, HTML to text, prompt injection heuristics and session state.
- `src/audit/`: JSONL audit log.
- `src/server/`: MCP server, tool registry, confirmation, output formatting and the HTTP transport.
- `src/tools/`: one file per category. `catalog.ts` collects all tools.
- `test/`: vitest tests without network access. Helpers are in `test/helpers/`.

## Adding a tool

1. Add a `defineTool({ ... })` to the array of its category in `src/tools/<category>.ts`. The categories are `core`, `calendar`, `reminders`, `contacts` and `mail`. Set `name` (snake_case with the prefix `icloud_`), `category`, `title`, `description` (written for an agent: what the tool does, when to call it, notable parameters), `access`, `input` and `handler`.
2. Set `access` honestly. Use `read` for tools that only read, `write` for changes and `destructive` for operations that lose data or cut off access. Tools that can send mail or invitations set `outbound`. The framework is described under [Tool framework](docs/architecture.md#tool-framework).
3. Add a row to the table [Categories and tools](docs/architecture.md#categories-and-tools) in `docs/architecture.md`. The row has the category, the tool name, the access and the purpose. Access is `R`, `W` or `D`. `W/O` marks a write tool with an outbound function, `O` an outbound tool with destructive access. `test/catalog.test.ts` reads this table and fails when a tool is missing, when category or access differ, or when the outbound marking differs.
4. A destructive tool, an outbound tool and a tool with `needsConfirmation` need a `confirmTarget(args, ctx)` that names the concrete target. The helpers in `src/tools/targets.ts` build that text. `test/catalog.test.ts` fails without it.
5. `src/tools/catalog.ts` needs a change only for a new category file, because it spreads the arrays of the category files into `ALL_TOOLS`.
6. Add a test next to the existing ones, for example `test/mail-tools.test.ts`, and use the fakes in `test/helpers/`.
7. Run `npm run generate` and include the updated [docs/tools.md](docs/tools.md) and `config.schema.json` in the change.

## Tests

- The suite has no network access. CalDAV and CardDAV run against a local HTTPS mock server with a test CA (`test/helpers/mock-dav.ts`, `test/helpers/certs.ts`).
- Mail tools run against a fake `MailStore` and `MailSender` (`test/helpers/mail.ts`). Message parsing uses `.eml` files in `test/fixtures/mail/`.
- No test uses a real iCloud account.

## Live checks

`npm run live-check` only reads, `npm run live-tools` plays every tool on test objects it creates itself and deletes them again. Mail goes only to the own address. Both run by hand against a real account with an app-specific password, they are not part of the npm package. Last run on 22 December 2026: 71 steps ok, 0 failed, 1 skipped (`icloud_attachment_link` needs HTTP with a public URL), no leftovers.

## Commits and pull request titles

Commit messages and pull request titles follow the [Conventional Commits](https://www.conventionalcommits.org/) specification. The type and the short description tell a reader what changed.

Examples:

```text
feat: add support for custom output formats
fix: handle empty input without crashing
docs: describe the configuration file keys
```

## Pull requests

- Keep each pull request to one topic.
- Add or update tests for every behavior change.
- Update the documentation when behavior, configuration or usage changes.
- Do not include unrelated formatting or refactoring changes.
- Pull requests are merged with squash merge. The pull request title becomes the commit message on the main branch.

## Releases

Releases are cut with release-please. It keeps a release PR up to date from the commit history, and merging it creates the tag and the GitHub release. The `release.yml` workflow then builds, checks and publishes the package to npm with npm Trusted Publishing (OIDC, environment `npm`). There is no npm token. Only maintainers of the project publish releases.

## License of contributions

By contributing, you agree that your contributions are licensed under the same license as the project, MIT.

## Security-relevant changes

Changes to the safety layer (`src/safety/`), outbound mail and invitations, secrets (`src/secrets/`) and policy (`src/policy/`) need tests that fail without the change. Such a test must fail on the code from before the change. Examples are a hidden HTML element that must be removed, a sender or recipient outside the allowlist, a secret value that would reach an error message, and a mailbox outside `mailboxes.write`. Existing tests for these areas are in `test/safety*.test.ts`, `test/outbound.test.ts`, `test/secrets.test.ts` and `test/policy.test.ts`.

## Reporting security gaps

Do not report security gaps as public issues. Report them as described in [SECURITY.md](SECURITY.md).

## Style

Code, comments and docs are in English. Use ASCII quotes, and avoid em dashes and semicolons in running text.
