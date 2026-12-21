---
name: ow-ow
description: "Observe shell history and skill loads with the ow CLI (sessions/show/meta/reads/last/repeats/retries/digest/context/compare/stats/skills/doctor): what ran, failed, repeats, cost, context. Read-only."
---

# ow — shell-history observer

`ow` reads past OpenCode shell history and session DB: what ran, failed and cost. Read-only, runs as `ow` anywhere; unobserved sessions have no rows, which says nothing about what happened there.

## Use

```sh
ow doctor                  # health first, and whenever results look wrong
ow sessions --since 1d     # find a session (outcome + lifecycle timestamps in --json)
ow show <session>          # what ran; add --show-fails for failures, --tree for subtask/status tree
ow last <pattern>          # newest successful command matching <pattern>
ow repeats --since 5d      # what repeats most (exact command text, any worktree)
ow retries --since 1d      # failed then later succeeded
ow digest --since 7d       # measured window summary + top time sinks
ow context <session>       # context growth: compactions, crossings, cache bands
ow compare <A> <B>         # two-session delta (b - a), aligned by level crossings
ow stats --since 7d        # DB-only day/model/agent totals (requests, tokens, cache, cost)
ow skills [--since 7d]     # skill tool-call loads per skill/session (DB only; parentId/rootId)
```

No ID: last sidecar line, or bare for latest. Exits: 0 ok, 1 failure, 2 usage; non-interactive. Help, flags, labels: `ow --help`, `ow <command> --help`. Sidecar rows land ~5s after session end. Report only what output shows; keep `--since` narrow; open failures repeats-first.

## Reuse a command that already worked

Before reconstructing a build/test/compose invocation, run `ow last <pattern>` (case-insensitive substring over command text). It prints the newest exit-0 match as `# cwd:` + command; `-n K` lists K distinct matches; `--failed` shows the newest failing one with its exit code; exit 1 = no match. Credential assignments (`*_TOKEN=`, `*_PASSWORD=`, `*_KEY=`, `*_SECRET=`) print as `NAME=***`; supply the value yourself, never guess it. Commands where the pattern is the command itself (start/after `;|&&(`, env prefix, `timeout N`) beat mentions; `ow` runs never match. A record, not a promise it still works — check cwd/paths.

Self-documentation (read-only): `ow --version` / `ow version [--json]` (build identity from sidecar); `ow <command> --help`; `ow help <cmd>`. Per-verb help is scoped; full list stays on `ow --help`.

Output labels (English, verbatim): `task:` header (`N records, M failed` — every joined row), `record:` command, `intent:` agent sentence, `(reason:)`/`(output:)` on failures (`(reason: <first>; +N more)`, drill via `--show N`). Budgets: success 2KB/300 chars, failures 16KB. Durations: `time: <total> … (max …)`; no duration = no time claimed. A `--since` window starting before the oldest record warns that the store pruned old rows; the store drops them silently.

## `--json` keys (single table, additive)

English human lines; stable English `--json` keys (old keys never change, new keys only add):

| command | envelope |
|---|---|
| `sessions --json` | `{schema:1,sessions[],window,coverage,warnings}` (rows: stored `parentId,forkSessionId,title,directory,idleOutcome,cost,costReported,tokens{}`; additive `createdAt,updatedAt,lastIdleAt,lastBusyAt` = ISO-8601 or null, last transitions not durations) |
| `show --json` | `{session,warnings,groups,tree?,window}` (with `--tree`, each node keeps `sessionID`/`children` and adds `idleOutcome`/`lastIdleAt`, null when absent; last transitions, not durations) |
| `meta --json` | `{schema:1,meta,warning}` (meta adds avg/max context, cacheHitRate, cacheWriteReported, fanOut, idleOutcome, sessionAgent, sessionModel, forkBoundarySeq, createdAt, updatedAt, lastIdleAt, lastBusyAt; timestamps are last transitions, never durations) |
| `reads --json` | `{schema:1,session,reads[],window,warnings}` (reads add sizedRuns, outputBytes, tokensEst, durationMs; null unsized) |
| `doctor --json` | `{checks[] ({name,ok,detail}),identity:{installed{sha8,dirty,time,binary8}\|null}}` |
| `repeats --json` | `{window,dir,totals{records,groups},groups[]}` (`command` masked,`workdirs`,`primaryWorkdir`,`count`,`durationMs`,`untimed`,`outputBytes`,`outputChars`,`inputBytes`,`tokensEst`,`sizedRuns`,`truncatedRuns`,`failures`,`errors`,`firstSeen`,`lastSeen`,`sessionCount`) |
| `retries --json` | `{window,dir,totals{records,groups},groups[]}` (same block + `successes`,`transitions`,`firstFailureAt`,`firstSuccessAfterAt`) |
| `context --json` | `{schema:1,sessionID,generatedAt,agent,models[],parentId,forkSessionId,forkBoundarySeq,skillLoads[{id,count,bytes,afterLastCompaction}],reasoningNativeSession{bytes,chars,parts},reasoningNativeActive{bytes,chars,parts},reasoningNative(legacy),fixedPrefix{entries[{key,chars,bytes,tokensEst}],totalChars,totalBytes,totalTokensEst,changedMidSession},todos{writes,openAtEnd,maxPendingAgeMs},fanOut{children,depth},syntheticPrefixes[{hash,count,bytes}],totals{assistantRequests,promptTokens,outputTokens,reasoningTokens,cacheRead,cacheWrite,cost,cacheHitRate,cacheWriteReported,costReported,fixedPrefixCarriedTokens,fixedPrefixShareOfPrompt,reasoningPartsScanned,reasoningEmptyTextParts,latency{requests,ttftMsMed,ttftMsP90,streamMsMed,totalMsMed},toolOverflow{parts,truncatedParts,capHits,outputPaths}},active{fromSeq,levelTokens,composition[]},compactions[],crossings[],bands[],series? (--series; cost+cacheWrite per point),notes[],warnings[]}` |
| `compare --json` | `{schema:1,a{sessionID,meta,cacheWriteReported,forkSessionId,forkBoundarySeq,firstUserLength,totals,active,compactions,crossings[],topToolOutput[],normalized{costPerRequest,promptTokensPerRequest,reasoningShare,outputPerPrompt,cacheWritePerRequest}},b{...},delta{cost,promptTokens,cacheHitRate,avgContextTokens,assistantRequests,compactions,normalized{...same keys}},levelDelta[],sameTaskHint,notes[]}` — deltas b-a; null side -> null; sameTaskHint needs identical >=80-char prompts; costReported:false -> null cost deltas; forks named |
| `stats --json` | `{schema:1,window,dir,rows[{date,requests,promptTokens,cacheRead,cacheWrite,cacheHitRate,cost,outputTokens,costKnownRequests,costZeroRequests,compactions,latency{requests,ttftMsMed,ttftMsP90,streamMsMed,totalMsMed},byModel{},byAgent{}}],totals,byModelTotals{}}` + `baseline{path,delta{totals,byModel[]}}` with --baseline (absent stays absent; schema mismatch exits 2) |
| `skills --json` | `{schema:1,window,dir,session,totals{calls,skills,sessions,errors},skills[{id,calls,sessions,errors,firstAt,lastAt}],sessions[{sessionID,title,directory,agent,parentId,rootId,firstAt,lastAt,calls,errors,skills[{id,calls,errors,firstAt,lastAt}]}],warnings[]}` (root+child rows, no double count; roll up by `rootId`; null id = `<unknown>`; ids/titles/dirs/agents masked) |
| `digest --json` | `{schema:1,generatedAt,window,dir,metrics{records,distinctCommands,groups,totalDurationMs,untimed,failures,errors,retries,retryTransitions,sleepMs,sleepRecords,sleepShare,outputBytes,outputChars,inputBytes,tokensEst,sizedRecords,truncatedRecords},top[],topOutput[],byAgent[],byModel[],coverage{firstTimestamp,lastTimestamp,droppedRecords,sizedCoverage,modelKnownRecords,truncatedKnownRecords}} (human: one `coverage:` line; denominators n/a never 0)` + `baseline{path,delta}` with `--baseline` (schema 1; absent stays absent; `byModel` empty until records carry a log model) |
| `version --json` | `{version,sha,time,dirty,sidecar}` |

Full behavior: `ow --help`, `ow <command> --help` (verified on the installed build; past writeups may describe removed commands).

## Questions this output answers

- Which session fills context fastest? `ow context <session>` `crossings[].requestsToReach` per level; `agent` is only the last assistant's agent; `ow compare` aligns on `levelDelta`.
- How much does a compaction buy? `ow context` `compactions[].at` (when), `deltaTokens`, `reductionPct`/`effective` (≥50%) and before/after compositions.
- Where does cache hit rate fall? `ow context` `bands[].avgCacheHitRate` per prompt-token band.
- How much room do skills/instructions take? `ow context` active composition: `synthetic` + `system` share is the v1 proxy (no separate skill bucket; see `notes`).
- Same work on two sessions/models? `ow compare` normalized `costPerRequest`/`promptTokensPerRequest`/`reasoningShare`/`outputPerPrompt` per side.
- Fixed prefix, latency, todos, overflow? `ow context` `fixedPrefix` (by key; text never emitted; `changedMidSession`), `totals.latency`, `todos`, `toolOverflow`.
- Cost trend? `ow stats` per-day `byModel`/`byAgent` buckets (`--since`/`--dir` narrow); `stats` `compactions` per day.
- Skill loads / reload? `ow context` `skillLoads[]` (`afterLastCompaction` = parts after the last compaction `seq`; null when none); `ow skills [--since 7d]` lists per-skill and per-session loads with `parentId`/`rootId`, errors and first/last timestamps (`ow skills <session>` scopes one exact session).
- Repeats/output volume by agent? `ow digest` `byAgent[]`/`byModel[]`; `ow repeats` group `tokensEst` is the `~` output estimate per command.
- When did sessions/subagents finish or go idle? `ow sessions --json` and `ow meta <session> --json` carry `idleOutcome` plus `createdAt`/`updatedAt`/`lastIdleAt`/`lastBusyAt`; `ow show <session> --tree --json` adds `idleOutcome`/`lastIdleAt` per node. `lastBusyAt`/`lastIdleAt` are the LAST transitions (overwritten per turn), not durations or a guaranteed first finish time; `updatedAt` is not completion.
- Success/waste, TTFT? `idleOutcome` (meta, sessions rows); `latency.ttftMsMed` + pooled `byModelTotals` with `--baseline` deltas.

## Weekly loop (make the number move)

The ring has finite retention (repo caps 500 MiB/350k lines; default 100 MiB/50k): once a cap binds, older rows drop silently, so a weekly snapshot in one state directory (same base dir below) is the durable baseline.

```sh
ow digest --json --since 7d > <state>/digest/$(date -u +%F).json   # snapshot
ow digest --since 7d --baseline <state>/digest/<last-week>.json     # compare
```

Pick ONE digest item (top sink/retry/sleep share) and turn it into a durable rule or script. Next week it must move, or drop it. `absent` is never 0.

## Reading friction out of a session

Read counts, not narrative: `sessions` (commands/files/failures), `retries` (fail→success groups), `show --show-fails` (reasons first). Repeated small edits are a detour; a repeat is not proven waste without matching inputs. Your own session is still open while you work, so its rows are incomplete and the newest land ~5s after it ends; treat that reading as a lower bound, never proof nothing else failed.

## Measurement limits

- Never type a secret into a command: the observer stores command text and output excerpts verbatim (readers mask, the store does not). Use a file editor/secret store; reference `$NAME`.
- Deduplicate sessions by full canonical ID; prefixes/suffixes can name the same session.
- Use `sessions` for command totals and `reads` for file-read counts; `show` row multiplicity is not an independent execution count.
- Claim durations only from explicit timings or tool-reported elapsed values: `ow show` `time:` is such a timing; absent duration is unknown, never zero.
- `tokensEst` is an estimate (round(bytes/4), `~`), never measured. No honest per-record DB join exists; a strictly-filtered aggregate residual join (Δprompt − previous outputTokens) is possible and deferred. Absent sizes read null, never 0; aggregates sum sized records only; no excerpt = no `truncated` flag.
- `syntheticPrefixes` hashes are unsalted 32-bit: predictable templates are membership-verifiable by guessing — fingerprints, not anonymisation.
- A repeated command is not proven wasted work without matching inputs, revision and target. Check which findings a review produced before treating it as discarded or redundant.

## Handoff (between agents/sessions)

Hand over readings, never handles: session ID, observed `ow show`/`ow doctor` output, log/DB paths — never log contents or env values. Re-verify with `ow doctor` + `ow show` before acting.
