# `ow` CLI (product-owned, bun-only)

`ow` is the shell-observer command line: session analysis
(`sessions/show/meta/reads/last/doctor`), shell-log aggregates
(`repeats/retries/digest`), DB-only context growth, skill-load rollups,
two-session comparison and day/model/agent aggregates
(`context`/`compare`/`stats`/`skills`) plus build identity (`version`).

Schema policy: if an existing field's meaning changes, the owning schema
(`DIGEST_SCHEMA`, context/stats envelopes) is bumped; additive fields
need no bump.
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
node port (no dual-runtime abstraction by design). `bun test cli/ test/`
is the behavioural gate. `pnpm ow:typecheck` (`tsc --noEmit` over the
non-test `cli/*.ts` via `tsconfig.json`; typescript/@types/node/@types/bun
are devDependencies) is a separate minimal gate and is deliberately NOT
chained into `pnpm ow:test`.

```sh
bun test cli/ test/     # CLI suites (unit + contract) + skill-pack suites
pnpm ow:build            # compile cli/cli.ts → cli/ow (+ cli/ow.build.json sidecar)
pnpm ow:test             # same as bun test cli/ test/
pnpm ow:typecheck        # tsc --noEmit over non-test cli/*.ts (separate gate, not in ow:test)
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
# day/model/agent totals over assistant messages (DB only, --since/--dir scoped)
./ow stats [--since 7d] [--dir /path] [--json]
# weekly loop: compare against last week's stats JSON (absent stays absent)
./ow stats --since 7d --baseline <state>/stats/2026-11-26.json
# skill tool-call loads per skill and per session (DB only; rows carry parentId/rootId)
./ow skills [--since 7d] [--dir /path] [--json]
# exact-session scope (no child expansion)
./ow skills <sessionID> [--json]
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

`sessions --json` rows also carry the stored session_v2 summary
(`parentId`, `forkSessionId`, `title`, `directory`, `idleOutcome`, `cost`,
`costReported`, `tokens{input,output,reasoning,cacheRead,cacheWrite}`, and the
additive lifecycle timestamps `createdAt`/`updatedAt`/`lastIdleAt`/`lastBusyAt`)
from one batched read (100 ids per query, columns picked by PRAGMA so minimal
stores degrade to nulls): a single export feeds graph joins without
per-session meta calls. The `meta`/`sessions`/`reads` JSON roots carry
additive `schema: 1`.

Lifecycle timestamps are ISO-8601 UTC strings converted from the stored
epoch-ms columns; a missing, non-positive or non-finite value (or a store
without the column) is `null`, never a guess. `createdAt`/`updatedAt` come from
`time_created`/`time_updated`; `lastIdleAt`/`lastBusyAt` come from `time_idle`/
`time_busy`. These are the timestamps of the LAST transition (the columns are
overwritten per turn), not accumulated durations: no duration field is emitted,
and none is derived by subtraction. The human `sessions` line appends
`| outcome: <idleOutcome> · last idle: <ISO>` only when those values are known.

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
when no tokened assistant exists). `meta.cacheWriteReported` is false when
no cache-write tokens were reported (the hit line then carries
`(write unreported)`), and `meta.fanOut` carries direct subagent children
plus ancestor depth from a bounded (32) `session_v2` parent walk.
Human output adds `cache: hit <x>%` and
`context: avg <n> tok, max <n> tok` lines only when the values are non-null.
Assistants without a token input are excluded, never counted as 0.

## Context and compare (DB only)

`ow context <session>` reads the intent DB only (no shell log) and reports
how the prompt context grew request by request. Per-request prompt tokens
are `input + cache.read + cache.write` (Q1); assistants without a token
input are excluded from every request count and level, never counted as 0.
The `--json` envelope (schema 1) is `{schema, sessionID, generatedAt, agent,
models[], parentId, forkSessionId, forkBoundarySeq, skillLoads[{id,count,bytes,afterLastCompaction}], reasoningNativeSession{bytes,chars,parts},
reasoningNativeActive{bytes,chars,parts}, reasoningNative{bytes,chars,parts} (legacy alias of the session scope),
fixedPrefix{entries[{key,chars,bytes,tokensEst}],totalChars,totalBytes,totalTokensEst,changedMidSession},
todos{writes,openAtEnd,maxPendingAgeMs}, fanOut{children,depth},
syntheticPrefixes[{hash,count,bytes}],
totals{assistantRequests,promptTokens,outputTokens,reasoningTokens,
cacheRead,cacheWrite,cost,cacheHitRate,cacheWriteReported,costReported,fixedPrefixCarriedTokens,fixedPrefixShareOfPrompt,reasoningPartsScanned,reasoningEmptyTextParts,
latency{requests,ttftMsMed,ttftMsP90,streamMsMed,totalMsMed},
toolOverflow{parts,truncatedParts,capHits,outputPaths}}, active{fromSeq,levelTokens,
composition[]}, compactions[], crossings[], bands[], series?, notes[],
warnings[]}`. `parentId`/`forkSessionId` are the session_v2 graph links
(null when absent). `agent` is the last assistant message's agent only, not
per-request attribution. `series` (one point per tokened request, with
per-request `cost` and `cacheWrite`) is emitted only with the opt-in
`--series` flag; no cache-write cost share is reported because the store
carries no per-request cost breakdown by cache class. Field definitions:

- `reasoningNativeSession` / `reasoningNativeActive`: encoded reasoning blobs on
  text-empty reasoning parts — session-wide vs active-window-only (the
  activeFrom is resolved before the part scan). `totals.reasoningPartsScanned`
  and `reasoningEmptyTextParts` say how many reasoning parts were scanned and
  how many were text-empty; scanned=0 reads unmeasurable in notes, never
  measured-empty. Human warning shows the ACTIVE count first.
- `fixedPrefix`: per-key lengths from `instruction_state` current values joined
  to `instruction_blob` (keys come from the state row, never hardcoded; text
  never emitted); `changedMidSession` is true when initial != current.
  A missing instruction table degrades to a warning plus empty entries.
- `totals.latency`: TTFT = firstToken-created, stream =
  (streamed ?? completed)-firstToken, total = completed-created, per
  assistant `$.time.*`; medians (and TTFT p90, nearest-rank) over messages
  carrying the fields, missing/negative samples excluded per metric.
- `totals.cacheWriteReported`: false when no assistant reports cache-write
  tokens (provider does not report writes).
- `totals.costReported`: false when cost is exactly 0 beside real token usage
  (same rule as `meta.costReported`): the provider reported no price, so a
  recorded 0 is not a free run. Human context output then prints
  `cost: not reported`.
- `totals.fixedPrefixCarriedTokens`: `fixedPrefix.totalTokensEst` x
  `assistantRequests` (tokened requests) — the estimated fixed-prefix tokens
  carried across the session. `totals.fixedPrefixShareOfPrompt` is that
  carried estimate divided by `promptTokens` (null when `promptTokens` is
  0); `tokensEst` stays the round(bytes/4) estimate it always was.
- `skillLoads[]`: `session_part` tool parts named `skill` grouped by
  `state.input.id`, over the whole part scan (session-wide, not the active
  window): `{id, count, bytes, afterLastCompaction}` with `bytes` the tool
  output text bytes (`state.output` plus summed `state.content` texts) and
  `afterLastCompaction` the count of those parts whose message `seq` is
  greater than the last compaction's `seq` (null when the session has no
  compaction). Skill text never leaves the store. This is separate from the
  composition `skill` bucket above, which stays empty in v1.
- `forkBoundarySeq`: the seq in the SOURCE session (`forkSessionId`) of
  `fork_boundary.messageID`; null when not a fork or unresolved
  (unresolved forks add a notes entry saying so).
- `totals.toolOverflow`: session_part tool parts with
  `state.metadata.truncated` true, output-text bytes > 51200, and an
  `outputPath` present (counts only; paths are never emitted).
- `todos`: todowrite snapshot writes, open items in the last snapshot, and
  `maxPendingAgeMs` — approximate by construction: identity is the exact
  content string hashed internally (never emitted), age spans first-to-last
  open appearance by part time, so reworded content resets the clock.
- `fanOut`: direct `session_v2` children plus ancestor depth (parent walk
  bounded at 32; null when exceeded, cyclic, or unavailable).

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
`reasoningNativeSession`/`reasoningNativeActive` sum `$.native` blobs
(`reasoningEncryptedContent`, `reasoningField`, `reasoningOpaque`) on
reasoning parts whose `$.text` is empty (a text-filled reasoning part never
falls into native) and are excluded from composition totals and shares
(the notes say so, and human output warns when the session scope is
non-zero), so the reasoning share understates encoded reasoning.
`syntheticPrefixes[]`
groups synthetic messages by sha256(first 80 chars)[:8] with count and
total bytes (top 10): a template-repetition proxy only, never claimed to be
skill identity, and synthetic message text is never emitted in any form —
only the hash prefix leaves the process. The hash is 32-bit (8 hex), the
slice is UTF-16 code-unit based, and it is unsalted: for predictable
templates anyone can verify membership by guessing the template, so treat
buckets as template fingerprints, not anonymised text (the envelope notes
carry the same threat note). Parts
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
from the parts. Each side also carries `cacheWriteReported` (per-side;
when the sides differ, human output warns once and the notes record that
hit rates saturate differently across providers) and `firstUserLength`
(per-side character length of the first user message). Each side also
carries `normalized` derived rates
(`costPerRequest`, `promptTokensPerRequest`, `reasoningShare` =
reasoning/promptTokens, `outputPerPrompt`, `cacheWritePerRequest` =
cacheWrite tokens per request), and `delta.normalized` carries
their b − a (null when a side is null). `sameTaskHint` is true only when
both sessions' first user message texts hash (sha256) identically AND
both `firstUserLength` values are at least 80 chars (below that a match
cannot distinguish tasks; the notes say so with the lengths on each side);
it is a hint, not proof of identical task.
A side whose meta carries `costReported: false` contributes null cost: its
`normalized.costPerRequest` and the `delta.cost` read null (never a fabricated
0), and the human cost line says `not reported`. A forked side carries
`forkSessionId`/`forkBoundarySeq` (the source-session seq of the fork
boundary); human output names that shared-history boundary for forked sides.
An unknown session exits 1 naming the side (`session a` / `session b`),
an unreadable DB exits 1 naming the side and the reason; a missing
second session is a usage error (2).

## Stats (DB only)

`ow stats [--since <window>] [--dir <path>] [--json]` aggregates assistant messages by day
(UTC, from `session_message.time_created`) in one scan: per day `requests`,
`promptTokens`, `cacheRead`, `cacheWrite`, `cacheHitRate`, `cost`,
`outputTokens`, `costKnownRequests` (rows carrying a numeric `$.cost`),
`costZeroRequests` (of those, exactly 0), `compactions`, and
`latency{requests,ttftMsMed,ttftMsP90,streamMsMed,totalMsMed}`, with per-model and per-agent buckets of the same shape
inside each day row (single level, no cartesian day×model×agent cube).
Model/agent are per-request from the message data (`$.model.id`, `$.agent`),
so a mid-session model switch attributes correctly; rows without a
model/agent contribute to the day totals only. `requests` counts every
assistant row in the window; token sums cover tokened rows only
(`$.tokens.input` present). `--dir <path>` scopes both assistant and compaction scans to sessions
whose `session_v2.directory` starts with that prefix (rows with missing directory are excluded);
JSON echoes the masked `dir` (`null` when absent) and human output appends `dir: <path>` to the
opening line. `--json` emits
`{schema: 1, window, dir, rows: [{date, ...bucket, byModel{}, byAgent{}}], totals, byModelTotals{}}`
plus, with `--baseline <file>`, `baseline{path, delta{totals, byModel[]}}`;
human output is one compact line per date plus a total line carrying the
latency/cost-known/compaction summary. Exits: 0 ok,
1 unreadable store or baseline file, 2 usage (a session positional, `--log`,
invalid or schema-mismatched baseline). A `--since`
window announces itself like every other reader.

Latency spans are per assistant `$.time.*`: TTFT = firstToken-created,
stream = (streamed ?? completed)-firstToken, total = completed-created;
medians (and TTFT p90, nearest-rank) pool over rows carrying the fields,
per metric, missing/negative samples excluded; a metric with no samples
reads null. `compactions` counts `type='compaction'` rows in the same
window by day (a second light scan), attributed to `byModel` when the
compaction carries a model (compactions carry no agent, so `byAgent`
compactions stay 0). `byModelTotals` pools the per-day model buckets
across the window (latency samples pooled, so its medians are real).
`--baseline <file>` reads a previous `stats --json` snapshot and deltas
totals plus pooled `byModel` on `cost`, `cacheHitRate`, `requests` and
`ttftMsMed`: a field either side lacks reads absent (null in JSON,
`absent` in human), never 0. Snapshots without `byModelTotals` pool their
per-day `byModel` rows for cost/requests/cacheHitRate and read TTFT
absent (per-day medians cannot be pooled honestly); a baseline whose
`schema` is present and not 1 exits 2. Snapshot weekly like digest:
`ow stats --json --since 7d > <state>/stats/<date>.json`, then
`ow stats --since 7d --baseline <state>/stats/<last-week>.json`.

## Skills (DB only)

`ow skills [session] [--since <window>] [--dir <path>] [--db <path>] [--json]`
reads the intent DB only (never the shell log) and rolls up OpenCode skill
tool-call loads. Source: `session_part` rows whose tool part is
`COALESCE(json_extract(data,'$.type'), type) = 'tool'` and
`json_extract(data,'$.name') = 'skill'` (the same identity predicate as
`context.skillLoads`); the skill id is `json_extract(data,'$.state.input.id')`.
The query selects only `session_id`, `time_created`, the skill id and
`state.status` — never `state.output` or `state.content` text — and opens
`opencode.db` read-only. No file or log is written.

Semantics: all sessions are included by default — root sessions and
subagent/child sessions — and nothing is rolled up twice; every emitted
session row carries `parentId` (the immediate `session_v2.parent_id`, null
when absent) and `rootId` (one `SELECT id, parent_id FROM session_v2` map
walked up to 32 ancestor steps; a root is its own `rootId`, and a missing
row, dangling parent, cycle or depth > 32 yields null; an absent
`parent_id` column or failed graph query also yields null without a
warning). Callers group rows by
`rootId`. A positional `<session>` scopes to that exact session id only
(no child expansion). `state.status='error'` calls still count in `calls`
and also count in `errors`; a missing or empty skill id groups under the
null bucket (human `<unknown>`, JSON `id: null`). Timestamps are ISO-8601
UTC from `session_part.time_created`; rows with a non-finite time or a
time outside the JS Date range (±8.64e15 ms) are skipped and reported in
`warnings`. Sorting is total: `skills[]` by `calls`
desc then `id` asc (null last); `sessions[]` by `lastAt` desc then
`sessionID` asc; inner `session.skills[]` by `calls` desc then `id` asc
(null last).

Filters and metadata: `--since 30m|3h|1d|1w` filters
`session_part.time_created >= now - parseSince` (inclusive boundary; the
same SINCE_READERS guard/help contract as other readers,
window notice on stderr). `--dir <path>` keeps only sessions whose raw
`session_v2.directory` starts with `<path>`; a missing directory is
excluded. `--db <path>` defaults to the OpenCode store. Session metadata
(`title`, `directory`, `agent`, `parent_id`) is read after the required
part query in batched `session_v2` lookups (100 ids per query) over columns
picked with `PRAGMA table_info`, so absent columns degrade to null. A
missing/unreadable `session_v2` without a positional session emits null
metadata plus the warning `session_v2 unavailable; metadata omitted:
<masked reason>` and exits 0 when skill rows matched; with zero skill rows
and no positional session the reader returns early with `warnings: []`
before metadata reads. With a positional session, `session_v2` must
be queryable (fail-closed exit 1 `skills unreadable` when it is not) and
the session must exist: an unknown session exits 1 with stderr
`ow: skills: session not in db: <masked id> (store: <masked db>)`; a known
session with zero calls exits 0 with the empty output below. A missing or
unreadable DB, or a `session_part`/query failure, exits 1 with no stdout
and stderr `ow: skills unreadable: <masked reason> (store: <masked db>)`.

Human output:

```text
skills: <calls> calls · <skills> skills · <sessions> sessions · <errors> errors · window: <--since <raw> (cutoff <ISO>) | all>
  227x  resai-testing  68 sessions  last <ISO>
  12x  <unknown>  3 sessions  last <ISO>  2 errors
sessions:
  <sessionID>  332 calls  <title|->  <agent|->  <directory|->  child of <parentId>
```
The `  N errors` suffix appears only when a skill's errors > 0; the
`sessions:` block is omitted when empty; `  child of <parentId>` appears
only when `parentId` is non-null. The empty output is exactly
`no skill calls (store: <masked db>; window: --since <raw> | all)`, with
`; dir: <masked dir>` before the closing parenthesis when `--dir` was
given (exit 0). A `--since` window announces itself on stderr only
(`window: --since <raw> (cutoff <ISO>)`); warnings go to stderr in both
modes so `--json` stdout stays parse-clean.

`--json` emits the additive schema-1 envelope on stdout:

```json
{
  "schema": 1,
  "window": { "since": "<masked raw>", "cutoff": "<ISO>" },
  "dir": "<masked dir> | null",
  "session": "<masked session> | null",
  "totals": { "calls": 0, "skills": 0, "sessions": 0, "errors": 0 },
  "skills": [{ "id": "resai-testing", "calls": 227, "sessions": 68, "errors": 0, "firstAt": "<ISO>", "lastAt": "<ISO>" }],
  "sessions": [{
    "sessionID": "<raw>", "title": "<masked> | null", "directory": "<masked> | null",
    "agent": "<masked> | null", "parentId": "<raw parent id> | null", "rootId": "<raw root id> | null",
    "firstAt": "<ISO>", "lastAt": "<ISO>", "calls": 332, "errors": 0,
    "skills": [{ "id": "resai-testing", "calls": 332, "errors": 0, "firstAt": "<ISO>", "lastAt": "<ISO>" }]
  }],
  "warnings": []
}
```
`window` is null without `--since`; `dir` and `session` are null when not
given. `totals.skills` is the distinct non-null id count plus one when the
null bucket is present, `totals.sessions` is the emitted session-row count,
and `totals.calls` is their call sum. Empty results keep the same envelope
with zero totals and empty `skills`/`sessions` arrays. Echoed filters
(`window.since`, `dir`, `session`), the store path in errors/empty lines,
warnings, skill ids, titles, directories and agents all pass through
`maskText` before grouping/output; session ids, `parentId` and `rootId`
stay raw. A skill id masks to the same text as another (for example two
provider-prefixed ids both becoming `***`), so masked-equal ids merge into
one group. Allowed flags are `--since`, `--dir`, `--db`, `--json`; other
flags (`--log`, `-n`, `--baseline`) exit 2 (`ow: <flag> cannot be used
with skills`); a second positional exits 2 via the standard parse error
`ow: unexpected argument: <arg>` plus the global help text.

Measured scan cost (live 3,693,068,288-byte store, 2026-12-18, including process
startup): all-session `ow skills --json` returned 1111 calls across 64
skills and 155 sessions (5 errors, 0 warnings) in 0.54 s wall;
`ow skills --since 7d --json` returned 121 calls across 37 skills and 24
sessions (1 error, 0 warnings) in 1.19 s wall. Both runs left
`opencode.db` and `shell-events.jsonl` mtime/size byte-identical.

## Size stats on shell records (legacy = null, never 0)

Current observer records carry `outputBytes` — the UTF-8 byte length of
the raw output TEXT on both shell and tool-call records (one extraction:
error message, else `result.output`, else `content[].text` joined),
never the JSON wrapper bytes — plus `outputChars` (that text's character
length), `tokensEst` (Math.round(outputBytes/4)) and `inputBytes`.
Stats bind to the raw-text extraction alone (an error tool-call with no
result is still sized from its error message); with no raw text the
stats fields are omitted, never a fabricated sized-0 (shell included).
`tokensEst` is an estimate shown with `~`, never a measured token
count, and it is deliberately not calibrated against DB prompt deltas:
a per-record honest join does not exist (a tool output's tokens surface
only inside the next prompt's unattributed input delta); a
strictly-filtered aggregate residual join (Δprompt − previous
outputTokens remainder) is possible in principle and is deferred.
`truncated` is decided per stored representation: shell compares raw
bytes to the excerpt bytes; tool-call compares TEXT char lengths (raw
text vs the text retained in the 500-char JSON clip, so the JSON wrapper
chars do not hide a truncation window). It is omitted when no stored
representation of the text exists (excerpts disabled/excluded; a
tool-call error message, which is not stored). Stats are measured before
clipping and shell stats are written even when excerpts are disabled. Readers treat an absent field as `null` per record, never
0; aggregates sum only sized records, so a group/digest with no sized
records reports 0 with `sizedRuns: 0`, no size suffix and an empty
`topOutput`. `repeats`/`retries` groups carry `outputBytes`,
`outputChars`, `inputBytes`, `tokensEst`, `sizedRuns`, `truncatedRuns`;
`show` grouped lines carry the `…Total` sums plus additive `logModels[]`
(the model ids the log records themselves carried, kept apart from the
DB-joined `models[]` which still wins the `model` field);
the human suffix is ` · ~<tok> tok (<size>)` (repeats) / ` · ~<tok> tok`
(show), printed only when `sizedRuns > 0`. `reads` per-path rows carry
`sizedRuns` plus `outputBytes`/`tokensEst`/`durationMs` sums over
sized/timed records only; with `sizedRuns: 0` the size sums read null
(unknown, never 0 \u2014 `sizedRuns` carries the distinction) and `durationMs`
reads null when no read was timed. `digest` metrics add
`outputBytes`, `outputChars`, `inputBytes`, `tokensEst`, `sizedRecords`,
`truncatedRecords` and root `topOutput[]` (outputBytes desc, cap 10),
`byModel[]` (per log-carried model; empty when no record carries one) and
`coverage{firstTimestamp,lastTimestamp,droppedRecords,sizedCoverage,modelKnownRecords,truncatedKnownRecords}`
(droppedRecords is the ring's running truncated-marker total,
sizedCoverage the fraction of rows carrying outputBytes;
modelKnownRecords / truncatedKnownRecords count, within sized records,
those carrying a model / a truncated flag — human output prints one
`coverage: sized X/Y · truncated-known A/B · model-known C/D · dropped <n>`
line (n/a for a zero denominator) and `models:`/`agents:` headers carry
their known fractions); `DIGEST_SCHEMA`
stays 1, so an old baseline simply lacks the new fields and its delta
reads absent.

`ow meta` reports cost honestly: a recorded cost of exactly 0 beside real
token usage prints `cost: not reported (0 recorded; <in>k in, <out> out)`
instead of `$0.0000`, and its `--json` meta object carries
`costReported: false` (`true` otherwise). The meta `--json` root is
`{schema: 1, meta, warning}`; meta also carries additive
`parentId`/`forkSessionId`, `idleOutcome` (succeeded/failed/interrupted;
null until the session goes idle), `sessionAgent` and `sessionModel` (the
session_v2 columns themselves, as opposed to the last assistant message's
agent/model), and `forkBoundarySeq` (the source-session seq of
`fork_boundary.messageID`; null when not a fork or unresolved, and an
unresolved boundary also returns a warning). Meta also carries additive
`createdAt`/`updatedAt`/`lastIdleAt`/`lastBusyAt` (ISO-8601 UTC, or null): the
lifecycle timestamps of the LAST transition, not durations. `time_busy` and
`time_idle` are epoch-millisecond timestamps of the last busy and idle
transitions, overwritten per turn, so durations are not derived: subtracting
them gives a last-segment value that is not a session total. Unknown stays null,
never 0. The human `meta` output adds `created:`, `updated:`, `last idle:` and
`last busy:` lines only for non-null values. When the DB cannot be opened at
all, meta warns `meta unreadable: <reason>` — distinct from `session not in db`.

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
failures/errors, retries, the sleep line, one coverage line
(`coverage: sized X/Y · truncated-known A/B · model-known C/D · dropped <n>`),
the sized-output line (only when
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
time, and the marker's `dropped` count when present. When the sidecar's
cumulative `pendingEvictions` counter (seeded at plugin startup from the
prior sidecar, so it survives restarts) is above zero, doctor adds an
informational `pendingEvictions` line naming the count; at zero there is
no such line. A newest record older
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
pnpm ow:typecheck   # separate minimal gate (tsc --noEmit, non-test cli/*.ts); not chained into ow:test
```
