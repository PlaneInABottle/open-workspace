---
name: ow-ow
description: "Observe shell history and skill loads with the ow CLI (sessions/show/meta/reads/last/repeats/retries/digest/context/compare/stats/skills/doctor): what ran, failed, repeats, cost, context. Read-only."
---

# ow — shell-history observer

`ow` reads past OpenCode shell history: what ran, failed and cost. It is
read-only and runs as `ow` from anywhere; unobserved sessions have no rows,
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
ow stats --since 7d        # DB-only day/model/agent totals (requests, tokens, cache, cost)
ow skills [--since 7d]     # skill tool-call loads per skill/session (DB only; parentId/rootId)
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
Commands where the pattern is the command itself (start/after `;|&&(`, env prefix, `timeout N`) beat mentions; `ow` runs never match. A record, not a promise it still works — check cwd/paths.

Self-documentation (all read-only):

```sh
ow --version | ow version [--json]   # installed build identity (sha8/time/dirty from the sidecar)
ow <command> --help | ow help <cmd>  # verb-scoped usage/flags/exits
```

`ow <command> --help` is scoped; the full list stays on `ow --help`.

Output labels (English, quoted verbatim): `task:` header (`N records, M failed` — every joined row counts), `record:` command, `intent:` agent sentence, `(reason:)`/`(output:)` on failures (distinct reasons collapse to `(reason: <first>; +N more)`, drill via `--show N`). Budgets: success excerpts 2KB/300 chars, failures 16KB. Durations: `time: <total> … (max …)`; no duration = no time claimed.
A `--since` window that starts before the oldest record is flagged as pruned
(`log starts at <ISO>; older records were pruned by the ring cap`): the store drops old rows silently.

## `--json` keys (single table, additive)

English human lines; stable English `--json` keys (old keys never change, new keys only add):

| command | envelope |
|---|---|
| `sessions --json` | `{schema: 1, sessions[], window, coverage, warnings}` (rows carry stored `parentId,forkSessionId,title,directory,idleOutcome,cost,costReported,tokens{}`) |
| `show --json` | `{session, warnings, groups, tree?, window}` |
| `meta --json` | `{schema: 1, meta, warning}` (meta adds avg/max context, cacheHitRate, cacheWriteReported, fanOut, idleOutcome, sessionAgent, sessionModel, forkBoundarySeq) |
| `reads --json` | `{schema: 1, session, reads[], window, warnings}` (reads add sizedRuns, outputBytes, tokensEst, durationMs; null unsized) |
| `doctor --json` | `{checks[] ({name, ok, detail}), identity: {installed {sha8, dirty, time, binary8}\|null}}` |
| `repeats --json` | `{window, dir, totals{records,groups}, groups[]}` (`command` masked, `workdirs`, `primaryWorkdir`, `count`, `durationMs`, `untimed`, `outputBytes`, `outputChars`, `inputBytes`, `tokensEst`, `sizedRuns`, `truncatedRuns`, `failures`, `errors`, `firstSeen`, `lastSeen`, `sessionCount`) |
| `retries --json` | `{window, dir, totals{records,groups}, groups[]}` (same block + `successes`, `transitions`, `firstFailureAt`, `firstSuccessAfterAt`) |
| `context --json` | `{schema: 1, sessionID, generatedAt, agent, models[], parentId, forkSessionId, forkBoundarySeq, skillLoads[{id,count,bytes}], reasoningNativeSession{bytes,chars,parts}, reasoningNativeActive{bytes,chars,parts}, reasoningNative (legacy alias), fixedPrefix{entries[{key,chars,bytes,tokensEst}],totalChars,totalBytes,totalTokensEst,changedMidSession}, todos{writes,openAtEnd,maxPendingAgeMs}, fanOut{children,depth}, syntheticPrefixes[{hash,count,bytes}], totals{assistantRequests,promptTokens,outputTokens,reasoningTokens,cacheRead,cacheWrite,cost,cacheHitRate,cacheWriteReported,costReported,fixedPrefixCarriedTokens,fixedPrefixShareOfPrompt,reasoningPartsScanned,reasoningEmptyTextParts,latency{requests,ttftMsMed,ttftMsP90,streamMsMed,totalMsMed},toolOverflow{parts,truncatedParts,capHits,outputPaths}}, active{fromSeq,levelTokens,composition[]}, compactions[], crossings[], bands[], series? (--series; per point cost+cacheWrite), notes[], warnings[]}` |
| `compare --json` | `{schema: 1, a{sessionID,meta,cacheWriteReported,forkSessionId,forkBoundarySeq,firstUserLength,totals,active,compactions,crossings[],topToolOutput[],normalized{costPerRequest,promptTokensPerRequest,reasoningShare,outputPerPrompt,cacheWritePerRequest}}, b{...}, delta{cost,promptTokens,cacheHitRate,avgContextTokens,assistantRequests,compactions,normalized{...same keys}}, levelDelta[], sameTaskHint, notes[]}` — deltas b-a; null side -> null; sameTaskHint needs identical >=80-char prompts; costReported:false -> null cost deltas; forks named |
| `stats --json` | `{schema: 1, window, rows[{date,requests,promptTokens,cacheRead,cacheWrite,cacheHitRate,cost,outputTokens,costKnownRequests,costZeroRequests,compactions,latency{requests,ttftMsMed,ttftMsP90,streamMsMed,totalMsMed},byModel{},byAgent{}}], totals, byModelTotals{}}` + `baseline{path,delta{totals,byModel[]}}` with --baseline (absent stays absent; schema mismatch exits 2) |
| `skills --json` | `{schema: 1, window, dir, session, totals{calls,skills,sessions,errors}, skills[{id,calls,sessions,errors,firstAt,lastAt}], sessions[{sessionID,title,directory,agent,parentId,rootId,firstAt,lastAt,calls,errors,skills[{id,calls,errors,firstAt,lastAt}]}], warnings[]}` (root+child rows, no double count; roll up by `rootId`; null id = `<unknown>`; ids/titles/dirs/agents masked) |
| `digest --json` | `{schema: 1, generatedAt, window, dir, metrics{records,distinctCommands,groups,totalDurationMs,untimed,failures,errors,retries,retryTransitions,sleepMs,sleepRecords,sleepShare,outputBytes,outputChars,inputBytes,tokensEst,sizedRecords,truncatedRecords}, top[], topOutput[], byAgent[], byModel[], coverage{firstTimestamp,lastTimestamp,droppedRecords,sizedCoverage,modelKnownRecords,truncatedKnownRecords}} (human: one `coverage:` line; denominators n/a never 0)` + `baseline{path,delta}` with `--baseline` (schema 1; absent stays absent; `byModel` empty until records carry a log model) |
| `version --json` | `{version, sha, time, dirty, sidecar}` |

Full behavior: `ow --help` and `ow <command> --help` (verified against
the installed build; past writeups may describe removed commands).

## Questions this output answers

- Which session fills context fastest? `ow context <session>` `crossings[].requestsToReach` per level; envelope `agent` is only the last assistant's agent; `ow compare` aligns on `levelDelta`.
- How much does a compaction buy? `ow context` `compactions[].deltaTokens`, `reductionPct`/`effective` (≥50%) and before/after compositions.
- At which context level does the cache hit rate fall? `ow context` —
  `bands[].avgCacheHitRate` per prompt-token band.
- How much room do skills/instructions take? `ow context` active composition: `synthetic` + `system` share is the v1 proxy (no separate skill bucket; see `notes`).
- What does the same work cost on two sessions/models? `ow compare` —
  `delta` plus normalized `costPerRequest` / `promptTokensPerRequest` /
  `reasoningShare` / `outputPerPrompt` per side.
- Fixed prefix per request? `ow context` `fixedPrefix` (by key; text never emitted; `changedMidSession`). Latency/todos/overflow? Same envelope: `totals.latency`, `todos` (approx age), `toolOverflow`.
- Day/model/agent cost trend? `ow stats` per-day `byModel`/`byAgent` buckets (`--since` narrows).
- Which agent produced the repeats, failures and output volume?
  `ow digest` — `byAgent[]` (records, failures, sized output, duration)
  and `byModel[]` (same per log-carried model; empty when records carry none);
  `ow repeats` group `tokensEst` is the `~` output estimate per command.

- Success rate / interrupted waste? `idleOutcome` (meta, sessions rows). No busy/idle durations (last-transition stamps, not durations — README).
- TTFT trend per model? `latency.ttftMsMed` + pooled `byModelTotals`; `--baseline` deltas.
- Compaction pressure? `stats` `compactions` per day.
- Skill loads? `context` `skillLoads[]`; `ow skills [--since 7d]` lists per-skill and per-session skill tool-call loads with `parentId`/`rootId` (root vs child), errors and first/last timestamps (`ow skills <session>` scopes one exact session).
- Fixed-prefix amortised share? `context` `totals.fixedPrefixShareOfPrompt`.

## Weekly loop (make the number move)

The ring has finite retention (repo caps 500 MiB/350k lines; default
100 MiB/50k): once a cap binds, older rows drop silently, so a weekly
snapshot in one state directory (same base dir below) is the durable baseline.

```sh
ow digest --json --since 7d > <state>/digest/$(date -u +%F).json   # snapshot
ow digest --since 7d --baseline <state>/digest/<last-week>.json     # compare
```

Pick ONE digest item (top sink/retry/sleep share) and turn it into a durable
rule or script. Next week it must move, or drop it. `absent` is never 0.

## Reading friction out of a session

Read counts, not narrative: `sessions` (commands/files/failures), `retries`
(fail→success groups), `show --show-fails` (reasons first). Repeated small
edits are a detour; a repeat is not proven waste without matching inputs.

Your own session is still open while you work, so its rows are incomplete and
the newest land about 5s after it ends. Treat a reading of the active session as
a lower bound, never as proof that nothing else failed.

## Measurement limits

- Never type a secret into a command: the observer stores command text and output excerpts verbatim (readers mask, the store does not). Use a file editor/secret store; reference `$NAME`.

- Deduplicate sessions by full canonical ID; prefixes and suffixes can name the same session.
- Use `sessions` for command totals and `reads` for file-read counts; `show` row multiplicity
  is not an independent execution count.
- Claim durations only from explicit timings or tool-reported elapsed values: `ow show`'s
  `time:` line is such a timing, and a record without a duration is unknown, never zero.
- `tokensEst` is an estimate (round(bytes/4), `~`), never measured. No honest per-record DB join exists; a strictly-filtered aggregate residual join (Δprompt − previous outputTokens) is possible and deferred. Absent sizes read null, never 0; aggregates sum sized records only; no excerpt = no `truncated` flag.

- `syntheticPrefixes` hashes are unsalted 32-bit: predictable templates are membership-verifiable by guessing — fingerprints, not anonymisation.
- A repeated command is not proven wasted work without matching inputs, revision and target.
  Check which findings a review produced before treating it as discarded or redundant.

## Handoff (between agents/sessions)

Hand over readings, never handles: session ID, observed `ow show`/`ow doctor` output, log/DB paths — never log contents or env values. Re-verify with `ow doctor` + `ow show` before acting.
