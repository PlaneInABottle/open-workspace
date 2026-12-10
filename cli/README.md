# `ow` CLI (product-owned, bun-only)

`ow` is the shell-observer command line: session analysis
(`sessions/show/meta/reads/last/doctor`), shell-log aggregates
(`repeats/retries/digest`), DB-only context growth and two-session
comparison (`context`/`compare`) plus build identity (`version`).
Read-only, non-interactive; it supervises nothing — compose owns
runtime now. The observer hooks that feed it live in the opencode plugin directory
(`~/.config/opencode/opencode-plugins/shell-observer/` — `index.ts` +
`shell-observer-core.ts` only); every other CLI source lives here.

Agent skill entry point: `skills/ow/SKILL.md` — the single authored source.
The user-global copy `~/.agents/skills/ow/SKILL.md` is produced from it by
`pnpm ow:skill-install` (never edit that copy by hand); generated client packs
live under `plugins/` (`pnpm build-skill-packs`).

## Bun-only

`cli/` runs **only** under bun. Sources use `bun:sqlite`,
`Bun.spawn`, `Bun.file`/`Bun.serve`, and `bun:test` irreducibly — no
node port (no dual-runtime abstraction by design). There is no typecheck
gate for `cli/`; `bun test cli/ test/` is the gate.

```sh
bun test cli/ test/     # CLI suites (unit + contract) + skill-pack suites
pnpm ow:build            # compile cli/cli.ts → cli/ow (+ cli/ow.build.json sidecar)
pnpm ow:test             # same as bun test cli/ test/
pnpm ow:fresh            # fresh/stale check for the built binary
pnpm ow:skill-install    # copy skills/ow/SKILL.md → ~/.agents/skills/ow/SKILL.md (--check: report stale)
pnpm ow:parity           # scripts/check-ow-parity.sh [<old> <new>] (migration gate; default: pinned baseline vs cli/ow)
```

## Build / symlink / freshness

- Build output `cli/ow` (plus sidecar `cli/ow.build.json`) is
  gitignored (`/cli/ow*`) — never commit the binary.
- `~/.local/bin/ow` symlinks to `<product>/cli/ow`. Rebuilds are manual
  (`pnpm ow:build`), matching the previous binary discipline.
- `pnpm ow:fresh` compares the sidecar `{sha,dirty}` against current `HEAD`
  + worktree: `fresh` (0), `stale (sources changed, rebuild)` (1),
  sidecar/binary missing (2).
- Migration gate: `scripts/check-ow-parity.sh` replays `sessions --json`
  on the committed fixture log (byte-compared; the additive
  `window`/`coverage`/`warnings` keys are asserted on the new side and
  stripped), `doctor --json` by envelope keys + exit code only (wall-clock
  fields vary by construction), and `--help` structurally: both exit 0, the
  usage/general/exit invariants must match, every baseline command name and
  baseline `--since`/`--json` enumeration entry must still be listed, and
  the two enumeration lines are normalized before a diff in which any
  **removed or rewritten** baseline line fails (additions are expected).
  `version --json` is checked by exit code and envelope keys (build identity
  differs by construction). The nine retired supervision verbs must exit 2 with
  the usage text on stdout and an empty stderr. Fixtures:
  `cli/parity-fixtures/` (hand-written synthetic fixture, all record
  kinds; no real-store bytes in this repo; the reader contract is pinned
  by `cli/schema-contract.test.ts`). Not covered: build identity
  values, the `show`/`meta`/`reads`/`last`/`tree` surfaces, and
  real-store output.
  Default run (`pnpm ow:parity`) compares against a pinned pre-coverage
  commit built offline by `scripts/build-ow-baseline.sh`; pass `<old> <new>`
  to compare other binaries.

## Self-documentation (`version`, `--help`)

- `ow --version` / `ow version [--json]` prints the installed build
  identity from the running binary's sidecar (`ow <version> (build
  <sha8>, <time>[, dirty])`; `--json` mirrors `{version,sha,time,dirty,sidecar}`).
  A missing sidecar reads `ow (no build sidecar — rebuild with pnpm ow:build)`
  — never a guessed version. Unrelated flags refuse (exit 2).
- Per-verb help: `ow <command> --help` (and `ow help <command>`) renders
  that verb's usage line, flags, exits and one example. The full
  command list stays on `ow --help`; the global list is the single usage
  source the verb help derives from (help-coverage test).

## Intent join (session-end pipeline)

The sidecar record carries `messageID` (null for old rows), which keys into OpenCode's local `opencode.db` (`session_message` table, row id == hook messageID). The join script attaches the agent's sentence to each command:

```sh
# health first: is the log growing, are hooks firing, db readable?
./ow doctor
# session inventory: id, counts, time span, workdir — filter by window/dir
./ow sessions [--since 1d] [--dir /path/to/project]
# grouped human view (default): one taskRef header, repeats collapsed with xN refs
./ow show <sessionID> [--since 3h]
# whole task tree: parent session plus child (subagent) sessions, hierarchical
./ow show <sessionID> --tree [--since 1d]
# full text for a window / one line / all failures
./ow show <sessionID> --since 3h --full
./ow show <sessionID> --show <ref>
./ow show <sessionID> --show-fails
# tool slices: shell, file edits, MCP/code-mode/read/...
./ow show <sessionID> --kind tool-call --tool mcp
# newest successful command matching a pattern (cwd + re-runnable text; secrets masked)
./ow last <pattern> [-n K] [--failed] [--since 1d] [--dir /path]
# what repeats: one group per exact command text (across worktrees), by recorded time
./ow repeats [--since 5d] [--dir /path] [-n 10]
# what failed and later succeeded: fail→success transitions per command text
./ow retries [--since 5d] [-n 3]
# machine output for either verb (window, dir, totals, groups)
./ow repeats --json --since 1d
# one measured window summary: time, failures, retries, sleep share, top sinks
./ow digest [--since 7d] [--dir /path]
# weekly loop: compare against last week's digest JSON (absent baseline field = absent)
./ow digest --since 7d --baseline <state>/digest/2026-11-26.json
# machine output (schema 1: metrics, top, optional baseline delta)
./ow digest --json --since 7d
# session account / reads
./ow meta <sessionID>
# per-request context growth, compaction windows, level crossings, cache bands (DB only)
./ow context <sessionID> [--levels 50k,200k] [--series]
# two-session delta (b - a), aligned by level crossings (DB only)
./ow compare <sessionA> <sessionB>
./ow reads <sessionID> [--since 1d]
# machine output (stable English keys) for show/meta/sessions/reads
./ow show <sessionID> --json
# exit codes: 0 ok, 1 structural failure, 2 usage error; always non-interactive
```

`ow` is compiled for the host machine by `scripts/build-ow.sh`
(`bun build --compile ./cli/cli.ts --outfile cli/ow`), so the binary
matches the build host's OS/architecture — rebuild on each host.
There is no `bun join.ts` fallback: `join.ts` has no main entry and
cannot be run directly. Direct `bun doctor.ts` remains possible but
runs defaults-only: it calls `doctor()` with the default paths (no
`--log`/`--db` flags) and prints the doctor checks.

`join.ts` is fail-soft for the intent join: an unreadable DB or a missing message table yields records with `intent: null` plus a stderr warning, never a crash. Sidecar records for a session that is no longer in the store (pruned or replaced DB) are still rendered, with the explicit warning `session not in db (pruned); task labels unavailable`. An unreadable shell log is not a degrade: `sessions`/`reads` exit 1, print the warning to stderr, and carry it in the additive `warnings` array of their `--json` envelopes (stdout stays parse-clean). The DB schema is OpenCode-internal; if a future version moves the table, only intent attachment degrades — shell logging is unaffected.

Grouped `show` counts records, not commands: the task header
`(N records, M failed)` sums every joined row (shell commands, file
edits, tool calls alike), and `Σruns` over groups always reconciles to
the input row count. Repeated commands group by signature key.
`--since` windows
announce themselves (`window: --since <raw> (cutoff <ISO>)` on stderr,
human only) and ride `--json` as the additive `window: {since, cutoff}`
(or null); empty renders stay honest and are never a silent blank or a
false empty: `sessions` prints the plain line `no sessions` and `reads`
prints `no read records` (no store naming; each prints nothing on
stdout when warnings were emitted), while `show`, `repeats`, `retries`
and `digest` render `no … (store: …; window: …)` naming the searched
store.

`sessions --json` also carries the additive `coverage` object (or null when
the log has no readable bounds):

```json
"coverage": { "firstTimestamp": "<ISO>", "lastTimestamp": "<ISO>", "pruned": false }
```

`firstTimestamp`/`lastTimestamp` are the oldest and newest records still in
the store. `pruned` is `true` only when a `--since` window starts before
`firstTimestamp` (records older than the window may have been dropped by the
ring cap); it is `false` without a window. Human output prints the same fact
as a stderr line `log starts at <ISO>; older records were pruned by the ring cap`.

`sessions --json` and `reads --json` also carry the additive
`warnings: []` array. A non-empty array accompanies exit 1 when the shell log
cannot be read (an unreadable intent DB remains a warning only: shell records
still render with `intent: null`).

## Repeats and retries (shell log only)

Both verbs read the shell log (`--log`, default
`~/.local/share/opencode-shell-log/shell-events.jsonl`) and nothing else:
no intent DB, no session store, so they work while `opencode.db` is locked
or missing. Records without a string `command` or `workdir` are skipped (the
truncation marker, file-edit and tool-call rows), and `ow` self-invocations are
skipped by the same command-position rule `last` uses.

**Grouping key: the exact raw command text, never the directory.** The same
command run from `/repo` and from `/repo-worktrees/<task>/web` is one group;
a per-directory key would split the repeat into one-off groups and hide it.
The directory facts are aggregated per group instead, and `--dir` is only a
filter (records whose workdir is under that path).

Per group, `repeats` reports `count`, `failures` (numeric exit code ≠ 0),
`errors` (`outcome: "error"`), `durationMs` (sum of recorded durations),
`untimed` (records without a `durationMs`), `workdirs` (distinct count),
`primaryWorkdir` (most frequent; a tie goes to the lexicographically smallest),
`firstSeen`/`lastSeen` (ISO, from record timestamps) and `sessionCount`.
Ordering is total recorded time (desc), then count (desc), then command (asc).

`retries` keeps only groups with at least one failure followed by a later
success, ordered by `transitions` (desc), then `failures` (desc), then command
(asc). Transitions are computed within the command group regardless of
directory: timestamps order the rows, equal timestamps keep log order, and a
row without a numeric exit code is unclassifiable — it never breaks a run.
Each group adds `failures`, `successes`, `transitions` (each maximal failure
run closed by a success), `firstFailureAt` and `firstSuccessAfterAt`.

A `--since` window that reaches past the records the ring cap still retains
prints `log starts at <ISO>; older records were pruned by the ring cap` on
stderr, so a partial aggregate is never read as full shell history.

`-n` is the rendered group count (default 10, max 100; a larger request is
clamped and reported on stderr). Human output is one header line
(`repeats: <records> records, <groups> groups · window: <--since … | all>`)
then one block per group:

```
3x  600ms  fail 1  /repo/main +1 dirs
git status --short
```

`<dur>` is the summed recorded duration; a group whose records carry no
`durationMs` reads `untimed` (never a fabricated `0ms`). The second line is
the command through `maskCommand` (credential assignments
keep their name and drop a literal value, `GH_TOKEN=***`; references like
`"$(gh auth token)"` stay re-runnable). Masking is display-only: grouping and
ordering use the raw text, so masking never merges or splits a group and never
prints an unmasked credential.

`--json` emits `{ window, dir, totals: { records, groups }, groups: [...] }`
on stdout only (the `window:` notice stays on stderr); `totals` covers the
whole scope while `groups` is the limited list. A group in `--json` carries
the masked `command` beside the same fields in the key order above. Exits:
0 ok, 1 unreadable log, 2 usage (bad `-n`, unknown flag, a session positional,
`--db`). An empty result states the store and the window.

`ow meta` also reports per-request context aggregates over the assistants
that carry tokens (`avgContextTokens`, `maxContextTokens`, `cacheHitRate` =
cacheRead / (input+cacheRead+cacheWrite), summed; 4-decimal in JSON, `null`
when no tokened assistant exists). Human output adds `cache: hit <x>%` and
`context: avg <n> tok, max <n> tok` lines only when the values are non-null.
Assistants without a token input are excluded, never counted as 0.

## Context and compare (DB only)

`ow context <session>` reads the intent DB only (no shell log) and reports
how the prompt context grew request by request. Per-request prompt tokens
are `input + cache.read + cache.write` (Q1); assistants without a token
input are excluded from every request count and level, never counted as 0.
The `--json` envelope (schema 1) is `{schema, sessionID, generatedAt, agent,
models[], parentId, forkSessionId, reasoningNative{bytes,chars,parts},
syntheticPrefixes[{hash,count,bytes}],
totals{assistantRequests,promptTokens,outputTokens,reasoningTokens,
cacheRead,cacheWrite,cost,cacheHitRate}, active{fromSeq,levelTokens,
composition[]}, compactions[], crossings[], bands[], series?, notes[],
warnings[]}`. `parentId`/`forkSessionId` are the session_v2 graph links
(null when absent). `agent` is the last assistant message's agent only, not
per-request attribution. `series` (one point per tokened request, with
per-request `cost` and `cacheWrite`) is emitted only with the opt-in
`--series` flag; no cache-write cost share is reported because the store
carries no per-request cost breakdown by cache class.

- `compactions[]`: one entry per compaction message with `seq`, `at`,
  `reason`, `keepSeq` (the seq of `metadata.keepID`), `summaryBytes`, a
  `before` snapshot (last tokened assistant before the compaction plus the
  window active at that point) and an `after` snapshot (first tokened
  assistant after it, over `[keepSeq, compactionSeq)` plus the summary),
  and `deltaTokens` (after − before) plus `reductionPct` ((before−after)/before
× 100 on prompt levels, null when before is not > 0 or after is unknown) and
`effective` (reductionPct ≥ 50). Verified on a live 25-compaction
  session: the post-compaction level is below the pre-compaction level in
  25/25 cases.
- `crossings[]`: for each level threshold (`--levels 50k,200k`, default
  50k/100k/150k/200k/300k/400k) the first tokened assistant whose prompt
  reaches it: `threshold`, `seq`, `requestsToReach` (1-based among tokened
  requests), `levelTokens` and the composition of the window active there.
  All null when the level is never reached.
- `bands[]`: the threshold intervals; per band the request count, the mean
  prompt tokens and the mean per-request cache hit rate (`null` when a band
  holds no usable request).
- `active`: the window after the last compaction (every message from its
  `keepSeq`, or the whole session when there was no compaction) with the
  last tokened request's level.

Composition entries are `{category, bytes, chars, share}` (tool entries add a
top-10 `byTool[]` breakdown with the same fields). Categories: `user`,
`system`, `skill`, `synthetic`, `compaction`, `tool`, `reasoning`, `text`,
`other`. The skill
bucket is empty in v1 and the envelope's `notes` say so: the store has no
`session_message` type `skill` (skill instructions ride inside
system/synthetic messages). `bytes` are true UTF-8 byte lengths
(`length(cast(x as blob))`) of the stored text fields; `chars` alongside is
the sqlite `length()` character count of the same text (they differ outside
ASCII): message text/summary, part `$.text` for text/reasoning, and for
tools the byte/char lengths of `state.output` plus the summed
`state.content` texts. Encoded reasoning is reported separately:
`reasoningNative{bytes,chars,parts}` sums `$.native` blobs on reasoning
parts whose `$.text` is empty and is excluded from composition totals and
shares (the notes say so, and human output warns when it is non-zero), so
the reasoning share understates encoded reasoning. `syntheticPrefixes[]`
groups synthetic messages by sha256(first 80 chars)[:8] with count and
total bytes (top 10): a template-repetition proxy only, never claimed to be
skill identity, and synthetic message text is never emitted in any form —
only the hash prefix leaves the process. Parts
are pulled once per session joined to their message seq (the part table has
no seq column); assistants with no stored parts fall back to their inline
message content. A missing/empty `session_part` degrades to a `warnings`
entry plus message-text-only composition (exit stays 0). A session with no
messages in the DB exits 1 (`session not in db`); a DB that cannot be
opened or queried exits 1 as `unreadable: <reason>` instead — the two are
never conflated. Human output: two summary lines, the active
composition as percentage bars, one line per compaction
(`before → after (Δ …)` with reduction % and a `*` marker plus legend when
a compaction's reduction is below 50%), the encoded-reasoning warning and
synthetic-template lines when present, then crossing and band lines.

`ow compare <sessionA> <sessionB>` (the only verb taking a second
positional) builds both analyses plus `sessionMeta` per side and emits
`{schema: 1, a{sessionID,meta,totals,active,compactions:int,crossings[],
topToolOutput[]}, b{...}, delta{cost,promptTokens,cacheHitRate,
avgContextTokens,assistantRequests,compactions}, levelDelta[]}`. Deltas are
b − a; a null side makes the delta null (never a fabricated 0).
`levelDelta[]` aligns the sides by threshold: requests-to-reach per side.
`topToolOutput[]` is the top-10 tool byte totals (`tool`, `bytes`, `runs`)
from the parts. Each side also carries `normalized` derived rates
(`costPerRequest`, `promptTokensPerRequest`, `reasoningShare` =
reasoning/promptTokens, `outputPerPrompt`, `cacheWritePerRequest` =
cacheWrite tokens per request), and `delta.normalized` carries
their b − a (null when a side is null). `sameTaskHint` is true when both
sessions' first user message texts hash (sha256) identically, with a
`notes[]` entry saying so; it is a hint, not proof of identical task.
An unknown session exits 1 naming the side (`session a` / `session b`),
an unreadable DB exits 1 naming the side and the reason; a missing
second session is a usage error (2).

## Size stats on shell records (legacy = null, never 0)

Current observer records carry `outputBytes` — the UTF-8 byte length of
the raw output TEXT on both shell and tool-call records (the same
extraction: `result.output`, else `content[].text` joined), never the
JSON wrapper bytes — plus `outputChars` (that text's character length),
`tokensEst` (Math.round(outputBytes/4) — an estimate shown with `~`,
never a measured token count; it is deliberately not calibrated against
DB prompt deltas, because a tool output's tokens surface only inside the
next prompt's unattributed input delta, so no honest per-tool join
exists) and `inputBytes`. `truncated` has one definition: raw text bytes
larger than the stored representation's bytes (excerpt for shell, the
500-char-clipped `result` for tool-call), and it is omitted when no
stored representation exists (excerpts disabled/excluded, or a tool-call
result with no text at all, which also omits the other stats). Stats are
measured before clipping and shell stats are written even when excerpts
are disabled. Readers treat an absent field as `null` per record, never
0; aggregates sum only sized records, so a group/digest with no sized
records reports 0 with `sizedRuns: 0`, no size suffix and an empty
`topOutput`. `repeats`/`retries` groups carry `outputBytes`,
`outputChars`, `inputBytes`, `tokensEst`, `sizedRuns`, `truncatedRuns`;
`show` grouped lines carry the `…Total` sums plus additive `logModels[]`
(the model ids the log records themselves carried, kept apart from the
DB-joined `models[]` which still wins the `model` field);
the human suffix is ` · ~<tok> tok (<size>)` (repeats) / ` · ~<tok> tok`
(show), printed only when `sizedRuns > 0`. `digest` metrics add
`outputBytes`, `outputChars`, `inputBytes`, `tokensEst`, `sizedRecords`,
`truncatedRecords` and root `topOutput[]` (outputBytes desc, cap 10),
`byModel[]` (per log-carried model; empty when no record carries one) and
`coverage{firstTimestamp,lastTimestamp,droppedRecords,sizedCoverage}`
(droppedRecords is the ring's running truncated-marker total,
sizedCoverage the fraction of rows carrying outputBytes); `DIGEST_SCHEMA`
stays 1, so an old baseline simply lacks the new fields and its delta
reads absent.

`ow meta` reports cost honestly: a recorded cost of exactly 0 beside real
token usage prints `cost: not reported (0 recorded; <in>k in, <out> out)`
instead of `$0.0000`, and its `--json` meta object carries
`costReported: false` (`true` otherwise). The `{meta, warning}` envelope is
unchanged; meta also carries additive `parentId`/`forkSessionId` from
session_v2 (null when absent). When the DB cannot be opened at all, meta
warns `meta unreadable: <reason>` — distinct from `session not in db`.

## Masking (single point)

Every user-controlled string a reader prints or serialises goes through one
function in `join.ts` (`maskText`, implemented on `up-evidence.ts`'s
`maskCommandText`): command text, variants, excerpts, results, intents, task
labels, tree labels, read paths and session dirs. Credential assignments keep
their variable name and drop a literal value (`GH_TOKEN=***`); references like
`"$(gh auth token)"` stay re-runnable; ordinary text is byte-identical.
JSON-bearing values (tool `args`/`result`) are parsed, their **values**
masked and re-stringified, so keys and structure survive — never a regex over
serialized JSON. `show --json`/`reads --json` inherit the masked values, and
`show --flat` (a debug escape hatch) still walks each record through the same
mask, so secrets never reach stdout on any verb.

## Digest (measured window + baseline delta)

`ow digest` reads the same log and groups it the same way as `repeats`
(exact command text, never the directory), so its numbers always reconcile
with `ow repeats` for the same window. It reports only measured facts:
`records`, `distinctCommands`/`groups` (the same count by construction),
`totalDurationMs` and `untimed` (records with no numeric `durationMs`),
`failures` (numeric exit ≠ 0) and `errors` (`outcome: "error"`), `retries`
(command groups with a fail→success transition) and `retryTransitions`,
`sleepMs`/`sleepRecords` (the command's **first word** is `sleep`, e.g.
`sleep 30` or `sleep 0.5`; `timeout 5 sleep 30` is not counted) with
`sleepShare` of the recorded time (`null` when nothing was timed), and
`top` — up to 10 groups by recorded time with `command` (masked), `count`,
`durationMs`, `untimed`, `failures`, `transitions`, `workdirs`,
`primaryWorkdir`.

Human output: one block with the window, record/group totals, recorded time,
failures/errors, retries, the sleep line, the sized-output line (only when
sized records exist), the per-agent and per-model blocks (only when
agent/model-tagged records exist), and the top list in the `repeats` line
format. The root `byAgent[]` (per agent: `records`, `failures`,
`sizedRecords`, `outputBytes`, `outputChars`, `inputBytes`, `tokensEst`,
`totalDurationMs`; records without an agent are excluded) and `byModel[]`
(same shape per log-carried model; records without a model are excluded,
so it is legitimately empty until the producer records models) join their
baseline deltas the same way (`baseline field absent`, never 0). `--baseline <file>` reads a previous `digest --json` object and
prints a delta block (records, groups, total time, failures, retries,
transitions, sleep, and per-top-command count/duration matched by masked
command text). A field the baseline does not carry prints
`baseline field absent` — never a fabricated 0.

`--json` emits `{ schema: 1, generatedAt, window, dir, metrics, top,
topOutput, byAgent, byModel, coverage, baseline?: { path, delta } }` on
stdout only (the `window:` notice stays on stderr). Exits: 0 ok, 1 unreadable log or baseline file, 2 usage (bad
`--since`, a session positional, `--db`, invalid baseline JSON). A `--since`
window older than the retained store prints the ring-cap notice, and a log
where every session row is an unknown shape fails loudly instead of reporting
zeros.

## Observer health (`doctor`) and build identity

`ow doctor` reports shell-log growth, hook firing, ring-buffer fill and
intent-DB readability (`log/hook/ring/db`); exit 1 on any failing check,
exit 0 when all pass. The caps it reports come from the running process, in
precedence order: `observer-state.json` beside the log (schema 1, written by
the plugin at start), else the head `truncated` marker's `cap`, else the
built-in defaults — the `ring` line names which source was used
(`cap 100MB/50k from sidecar observer-state.json`) plus the observer pid/start
time, and the marker's `dropped` count when present. A newest record older
than 24 h fails the `hook` line (`stale: newest record … ; hook not flowing`)
with exit 1: a silent hook is not a healthy one. Extra facts stay in `detail`
strings, so the `doctor --json` `{checks, identity}` shape is unchanged. The `ring` line also states what the store can and
cannot tell you: `binding line cap 50k` or `binding byte cap 100MB` (whichever
fill is higher), the `oldest`/`newest` record timestamps actually present, and
the count of `unparseable line(s)` (corrupt lines are skipped by every reader).
Reading the bounds reads only the head and tail 64 KiB windows of the
log: the first timestamp comes from the head window and the last from
the tail window (unparseable boundary lines are skipped). `ow doctor --json` adds the build `identity`
envelope beside `checks`: `installed` (the running binary's sidecar:
short-8 `sha8`/`binary8`, `dirty`, `time` — null with no sidecar).
Human output prints plain `identity:` lines outside the check lines, so
the exit rule never sees them. Full sha/digest values never reach the
wire — shorts only. Free-text error detail is secret-masked by
construction (`up-evidence.ts`, single source).

## Change discipline (evidence before code)

No addition lands on the strength of an idea. Every change must show,
in order:

1. The problem on real log data (a concrete row, not a scenario).
2. Precision on the same data (no false positives — e.g. a loose rule
   flagging 7 healthy families out of 9 gets tightened or dropped).
3. Live verification in a real session that the code does what it claims.

If it doesn't prove useful, it doesn't ship.

## Validation

From the product repo root:

```sh
bun test cli/ test/
```
