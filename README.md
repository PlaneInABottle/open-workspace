# OpenWorkspace

Keep your own coding agent. OpenWorkspace shows what it actually did — locally, without replacing your harness.

- **`ow` CLI** — read-only session observer and analyzer (`sessions`, `show`, `meta`, `reads`, `last`, `repeats`, `retries`, `digest`, `context`, `compare`, `stats`, `skills`, `doctor`, `version`).

**Source preview — no packaged release yet.** `ow` is bun-only and built manually. This is not a Node-free installer.

## Develop from source

Prerequisites: [bun](https://bun.sh) for the `ow` CLI; pnpm 11.24.0 for skill-pack generation; node (skill-pack script) and python3 (`pnpm ow:fresh` check) on PATH.

```sh
pnpm install --frozen-lockfile
pnpm ow:build     # compile cli/cli.ts -> cli/ow (bun)
```

Run package scripts **from this source directory**, never from an application checkout.

### The `ow` CLI

```sh
pnpm ow:build                         # build once (gitignored binary)
ln -sf "$PWD/cli/ow" ~/.local/bin/ow  # put it on PATH
ow doctor                             # health: log growing, hooks firing, db readable
ow sessions                           # what ran, where, how much
ow show <session> [--tree]            # grouped task view, incl. subagent sessions
ow context <session>                  # context growth, compactions, cache bands
ow stats --since 7d                   # day/model/agent totals / cost trend
ow skills --since 7d                  # skill tool-call loads per skill/session
ow show <session> --json              # stable machine output (English keys)
```

`ow` observes **OpenCode sessions** through the shell-observer plugin (`~/.config/opencode/opencode-plugins/shell-observer/`); other harnesses are not observed — an empty result means "not observed", never "nothing happened". Session analysis is read-only. The consumer skills in `skills/` are the operator guidance.

## Custom local configuration

`ow` keeps no local state: every verb reads the session store
(shell log + intent DB) and prints a view. Pass explicit
`--log`/`--db` paths to point at another store.

## What works

- **`ow` observer/analyzer:** session inventory, grouped task views with subagent trees, file reads, repeats/retries/digest aggregates, per-request context growth with compactions and cache bands, two-session comparison, day/model/agent and skill-load totals plus cost/tokens and JSON output — read-only over OpenCode's session store.
- **Consumer skills (3):** `ow`, `setup-ow`, `update`, snapshotted per client.

## Consumer skill distribution

`skills/<name>/SKILL.md` is the only hand-edited skill text. `pnpm build-skill-packs` snapshots each skill verbatim per client under `plugins/` with an `ow-` command-name prefix (OpenCode: `plugins/opencode/ow-<name>.md`). Install is a copy performed by your own agent through the `setup-ow` skill into project-local paths (OpenCode: `.opencode/commands/ow-<name>.md`), with human approval before every write. Pack files are self-contained — the copied file carries the full skill text, so no further install step is needed for content. An unprefixed or global binding (for example `~/.config/opencode/commands/ow.md`) is separate manual configuration, never written by the product; project-local-only is the rule unless the user explicitly asks for wider scope.

## Security boundary

The CLI reads OpenCode's session store (shell log + intent DB) and build sidecar read-only; it never writes application checkouts. Recorded commands may contain secret-shaped text, which readers mask everywhere by construction. Registration-style metadata may still be confidential; skill results are visible to your assistant and may be sent to its model provider. Test coverage is a baseline, not a security audit.

## Verify

```sh
bun test cli/ test/              # ow CLI suites (bun-only) + skill-pack suites
pnpm audit
```

Tests use owned temporary directories; they do not touch application repositories, read real credentials, install tools or start application services.
