---
name: ow-ow
description: "Observe past shell-command history with the ow CLI (sessions/show/meta/reads/last/repeats/retries/digest/context/compare/doctor): what ran, failed, repeats, cost, context growth. Read-only."
---

# ow — shell-history observer

`ow` reads back past shell commands from OpenCode's session store: what ran,
what failed, and what it cost. It is read-only and runs as `ow` from anywhere.
It observes opencode sessions only; a harness it does not observe has no rows,
which says nothing about what happened there.

## Use

```sh
ow doctor                  # health first, and whenever results look wrong
ow sessions --since 1d     # find a session
ow show <session>          # what ran; add --show-fails for failures
ow last <pattern>          # newest successful command matching <pattern>
ow repeats --since 5d      # what repeats most (exact command text, any worktree)
ow retries --since 1d      # what failed then later succeeded
ow digest --since 7d       # measured window summary + top time sinks
ow context <session>       # context growth per request: compaction windows, level crossings, cache bands
ow compare <A> <B>         # two-session delta (b - a) aligned by level crossings
```

No ID known: last sidecar line, or bare for latest. Exits: 0 ok, 1 failure, 2 usage
error; non-interactive. Usage, flags, labels and `--json` shapes: `ow --help` and
`ow <command> --help`. Sidecar rows land ~5s after session end. Report only what
the output shows; keep `--since` narrow and open failures repeats-first.

## Reuse a command that already worked

Before reconstructing a build/test/compose invocation, run `ow last <pattern>`
(case-insensitive substring over the command text). It prints the newest
exit-0 match as `# cwd:` + the recorded command; `-n K` lists K distinct
matches, `--failed` shows the newest failing one with its exit code. Exit 1
= no match. Credential assignments (`*_TOKEN=`, `*_PASSWORD=`, `*_KEY=`,
`*_SECRET=`) print as `NAME=***`; supply the value yourself, never guess it.
Commands where the pattern is the command itself (start, or after `;`, `&&`,
`|`, `(`, an env prefix or `timeout N`) win over mere mentions; `ow`'s own runs
never match. The output is a record, not a promise it still works — check the
cwd and paths.

Self-documentation (all read-only):

```sh
ow --version | ow version [--json]   # installed build identity (sha8/time/dirty from the sidecar)
ow <command> --help | ow help <cmd>  # verb-scoped usage/flags/exits
```

`ow <command> --help` never dumps the full list — the global list stays on
`ow --help`.

Output labels (English, quoted verbatim): `task:` task header
(`N records, M failed` — every joined row counts, not just commands),
`record:` real command, `intent:` agent sentence, `(reason:)` /
`(output:)` on failures (several distinct reasons collapse to
`(reason: <first>; +N more)`, drilled down as
`--- reasons (from command text) ---` under `--show N`). Budgets: success excerpts 2KB stored and
300 chars shown, failures up to 16KB; 3h of history runs about 150KB.
Recorded durations show as `time: <total> recorded across N records (max …)`
plus per-group `· <total> (max <max>)`; a record without a duration claims no time.
A `--since` window that starts before the oldest record is flagged as pruned
(`log starts at <ISO>; older records were pruned by the ring cap`): the store drops old rows silently.

## `--json` keys (single table, additive)

English human lines; stable English `--json` keys (old keys never change, new keys only add):

| command | envelope |
|---|---|
| `sessions --json` | `{sessions[], window, coverage, warnings}` (`coverage`: `{firstTimestamp, lastTimestamp, pruned}` or null) |
| `show --json` | `{session, warnings, groups, tree?, window}` |
| `meta --json` | `{meta, warning}` (`meta` also carries `avgContextTokens`, `maxContextTokens`, `cacheHitRate` — null when no tokened assistant) |
| `reads --json` | `{session, reads, window, warnings}` |
| `doctor --json` | `{checks[] ({name, ok, detail}), identity: {installed {sha8, dirty, time, binary8}\|null}}` |
| `repeats --json` | `{window, dir, totals{records,groups}, groups[]}` (`command` masked, `workdirs`, `primaryWorkdir`, `count`, `durationMs`, `untimed`, `outputBytes`, `outputChars`, `inputBytes`, `tokensEst`, `sizedRuns`, `truncatedRuns`, `failures`, `errors`, `firstSeen`, `lastSeen`, `sessionCount`) |
| `retries --json` | `{window, dir, totals{records,groups}, groups[]}` (same block + `successes`, `transitions`, `firstFailureAt`, `firstSuccessAfterAt`) |
| `context --json` | `{schema: 1, sessionID, generatedAt, agent, models[], parentId, forkSessionId, reasoningNative{bytes,chars,parts}, syntheticPrefixes[{hash,count,bytes}], totals{assistantRequests,promptTokens,outputTokens,reasoningTokens,cacheRead,cacheWrite,cost,cacheHitRate}, active{fromSeq,levelTokens,composition[]}, compactions[], crossings[], bands[], series? (cost+cacheWrite per point; only with --series), notes[], warnings[]}` — DB only; the skill bucket is empty in v1 (no `skill` message type in the store; see `notes`); composition `bytes` are UTF-8 bytes with additive `chars`; `reasoningNative` (encoded reasoning blobs) is excluded from composition shares; `agent` is the last assistant message's agent only |
| `compare --json` | `{schema: 1, a{sessionID,meta,totals,active,compactions,crossings[],topToolOutput[],normalized{costPerRequest,promptTokensPerRequest,reasoningShare,outputPerPrompt,cacheWritePerRequest}}, b{...}, delta{cost,promptTokens,cacheHitRate,avgContextTokens,assistantRequests,compactions,normalized{...same keys}}, levelDelta[], sameTaskHint, notes[]}` — deltas are b − a, null when a side is null; `sameTaskHint` is true only when both first user prompts are identical (a hint, not proof of identical task) |
| `digest --json` | `{schema: 1, generatedAt, window, dir, metrics{records,distinctCommands,groups,totalDurationMs,untimed,failures,errors,retries,retryTransitions,sleepMs,sleepRecords,sleepShare,outputBytes,outputChars,inputBytes,tokensEst,sizedRecords,truncatedRecords}, top[], topOutput[], byAgent[], byModel[], coverage{firstTimestamp,lastTimestamp,droppedRecords,sizedCoverage}}` + `baseline{path,delta}` with `--baseline` (schema stays 1; new fields read absent on old baselines; `byModel` is empty until records carry a log model) |
| `version --json` | `{version, sha, time, dirty, sidecar}` |

Full behavior: `ow --help` and `ow <command> --help` (verified against
the installed build; past writeups may describe removed commands).

## Questions this output answers

- Which session fills its context fastest? `ow context <session>` —
  `crossings[].requestsToReach` per level (e.g. requests to 150k); the
  envelope `agent` is only the last assistant message's agent, not
  per-request attribution. `ow compare` aligns two sessions on the same
  fields (`levelDelta`).
- How much does a compaction buy? `ow context` —
  `compactions[].deltaTokens` (after − before level), `reductionPct` /
  `effective` (level reduction ≥ 50%), and the before/after compositions.
- At which context level does the cache hit rate fall? `ow context` —
  `bands[].avgCacheHitRate` per prompt-token band.
- How much room do skills/instructions take? `ow context` active
  composition: the `synthetic` + `system` share is the v1 proxy (no
  separate skill bucket exists in the store — see the envelope `notes`).
- What does the same work cost on two sessions/models? `ow compare` —
  `delta` plus normalized `costPerRequest` / `promptTokensPerRequest` /
  `reasoningShare` / `outputPerPrompt` per side.
- Which agent produced the repeats, failures and output volume?
  `ow digest` — `byAgent[]` (records, failures, sized output, duration)
  and `byModel[]` (same per log-carried model; empty when records carry none);
  `ow repeats` group `tokensEst` is the `~` output estimate per command.

## Weekly loop (make the number move)

The ring keeps 500 MiB / 350k lines (the repository-configured caps; the
built-in default is 100 MiB / 50k lines) — finite retention either way:
once a cap binds, older rows drop silently and an older comparison window
starts at the oldest retained row, so a weekly snapshot is the only
durable baseline. Keep the snapshots in one state directory,
one file per week, using the same base directory for every command below.

```sh
ow digest --json --since 7d > <state>/digest/$(date -u +%F).json   # snapshot
ow digest --since 7d --baseline <state>/digest/<last-week>.json     # compare
```

Pick ONE item from the digest — the top time sink, the top retry group, or the
sleep share — and turn it into a durable rule or script (a wrapper replacing a
poll loop, a narrower check, a documented wait bound). Next week's digest must
show that number moved; if it did not, drop the rule instead of keeping a
ritual. A field the baseline marks `absent` is not a zero and never becomes a
claim.

## Reading friction out of a session

To judge how much avoidable work a session cost, read its counts rather than its
narrative: `ow sessions --since 1d` gives commands, files and failures per
session, `ow retries --since 1d` lists the command groups that failed and later
succeeded (the post-task check), and `ow show <session> --show-fails` opens the
failures, reasons first. A command retried several times with small edits is a
detour even when it finally succeeded; a repeat is not proven waste without
matching inputs, revision and target.

Your own session is still open while you work, so its rows are incomplete and
the newest land about 5s after it ends. Treat a reading of the active session as
a lower bound, never as proof that nothing else failed.

## Measurement limits

- Never type a secret into a command. The observer stores command text verbatim (only readers mask it), so
  `export TOKEN=…` or `echo KEY=… >> file` lands in the store in clear text. The stored output excerpt is
  verbatim too — never print a secret to stdout either (output lands in the excerpt in clear text).
  Write secrets with a file editor or a secret store instead, and reference them as `$NAME` in commands.

- Deduplicate sessions by full canonical ID; prefixes and suffixes can name the same session.
- Use `sessions` for command totals and `reads` for file-read counts; `show` row multiplicity
  is not an independent execution count.
- Claim durations only from explicit timings or tool-reported elapsed values: `ow show`'s
  `time:` line is such a timing, and a record without a duration is unknown, never zero.
- `tokensEst` is an estimate (round(outputBytes/4), shown with `~`), never a
  measured token count. Legacy records without size stats read as null per
  record — absent is never 0 bytes; group/digest aggregates sum only sized
  records and show 0 with `sizedRuns: 0` and no size suffix. A shell record
  whose excerpt was disabled carries no `truncated` flag (null): there is
  no stored representation to compare against. Context
  `levelTokens` are measured; composition shares are byte-based estimates.
  Counts, token totals and gaps do not measure model latency; label sampled extrapolations as estimates.
- A repeated command is not proven wasted work without matching inputs, revision and target.
  Check which findings a review produced before treating it as discarded or redundant.

## Handoff (between agents/sessions)

Hand over readings, never handles: the session ID, the `ow show` /
`ow doctor` output observed, and the log/DB paths used. Never hand
over log contents or env values. The next agent re-verifies with
`ow doctor` and `ow show <session>` before acting.
