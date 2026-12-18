---
name: ow-learn-from-mistake
description: On explicit invocation, turn reusable session lessons into direct skill and AGENTS.md updates. Never runs automatically.
---

# Learn from a mistake

Use only when the user explicitly invokes this skill. It never runs automatically at session end or after a correction. Review available evidence, keep only guidance that would help someone on a different task, and write it directly to the relevant skill and instruction file. This is not an incident log.

No lesson becomes a prompt or skill update before the evidence pass below. When the project is `ow`-observed, measure the project's shell/tool use with `ow` first; transcript impressions alone do not earn a durable rule.

## Review evidence

1. Review the visible session transcript for surprises, retries, denials, and user corrections. Never search for or mine transcript files on disk. Never mine your shell history directly — `ow` summaries are the shell-history channel.
2. **Measure first with `ow`** (when the repo is `ow`-observed; command signatures are owned by the `ow` skill — check it and `ow <command> --help`, never guess a flag):
   - `ow doctor` — observer health first; if it fails, say so and fall back to transcript-only evidence instead of inventing numbers.
   - `ow sessions --since <narrow-window> --dir <project-root>` — find the sessions that actually ran here. Keep the window narrow; widen only with a stated reason.
   - Per relevant session, as the question needs: `ow show <session>` (add `--show-fails` for failures), `ow meta <session>`, `ow context <session>` (context growth, compaction windows, `fixedPrefix` share), `ow reads <session>`, `ow skills <session>` (skill loads).
   - For repetition, failure-then-success, and window shape: `ow repeats`, `ow retries`, `ow digest` (all with the same `--since`/`--dir` scoping).
   - Your own active session's rows land about 5s after it ends and are incomplete while it runs. Label any reading of it a lower bound, never proof that nothing else failed.
3. Calibrate every candidate with: **Would this help someone who never saw this failure, on a different task?** If not, skip it. Record reusable patterns, not one-off flukes or incident narratives.

## Numbers come from `ow`, verbatim

- Every number that enters a lesson (tokens, bytes, counts, durations, percentages) is copied from `ow` output, cited with the command, the `--since` window, and the session or group it came from. No estimating, rounding into a claim, or "around" figures.
- `tokensEst` is an estimate (`~`, round(bytes/4) per the `ow` skill), never a measurement. Write it with `~` and say it is estimated. Measured bytes are `outputBytes`/`outputChars`; a missing duration is unknown, never zero.
- A repeat is not proven waste. Do not write "wasted" or "redundant" without matching input, revision, and target — see **Measurement limits** in the `ow` skill; follow it, do not copy it here.
- Cite evidence by session ID, timestamp, or test name only; never copy command or output content. If a transcript-only correction has no such reference, skip the citation; never invent one.
- If the repo is not `ow`-observed or `ow` is unavailable, state that explicitly and keep the lesson number-free. An honest transcript-only lesson beats a fabricated measurement.

## Classify the home (per finding)

Decide where each finding belongs before writing anything:

- **Global prompt rule** — it holds in every project. In a prompts repo, write it in the global-instructions source template (not a generated file); when that repo is outside the active project, it needs explicit user authorization.
- **Project `AGENTS.md` rule** — it holds only in this project. It is written in that repo's own instructions; do not promote it to the global prompt.
- **Skill fix** — the failure came from a procedure: a wrong command form, a stale recipe, a missing step. Fix the relevant existing skill section where the procedure lives.
- **Code fix** — the `ow`/tool behaviour itself is wrong. Do not patch around it in a prompt. Record the evidence (session, command, observed vs expected) in your report and leave it as separate work.
- **One-off** — keep it in the lesson note only. No durable file changes.

When the home is unclear, default to the narrower home (project `AGENTS.md` or one-off) over the global prompt.

## Write durable guidance directly

1. Treat the repository/project currently being worked in as the active project; sibling roots are separate. If its root is unclear, ask before editing. Keep all skill and instruction edits inside it, except an explicitly authorized global-template edit in the configs repo. Update its applicable skill, or create `<skills-root>/<skill-name>/SKILL.md` using the target tree's layout and frontmatter conventions. Never edit a shared skill outside the active project without explicit user authorization; if that is the only suitable skill, refuse that edit and report the boundary.
2. Record the durable rule in the home classified above, in the nearest existing `AGENTS.md`, `CLAUDE.md`, or `GEMINI.md` inside the active project. If none applies, add a concise section to the project-root `AGENTS.md`. A shared ancestor outside the project requires explicit user authorization; without it, do not edit there and report that the rule could not be recorded.
3. Writing discipline: **replace or compress before adding.** In a skill, fix the existing section and remove text it contradicts; do not append a parallel rule. In a global prompt, an addition is about one sentence, justified by the fixed-prefix cost every future session pays — if the point fits an existing sentence, rewrite that sentence instead.
4. In both destinations, keep each entry short: **rule** and **when it applies**, with a source reference when one exists (the `ow` citation from above, or a session ID/timestamp/test name). Never copy evidence content into the rule.
5. Add or change no more than **5 rules per invocation**. Prefer the most reusable patterns; leave one-off or lower-value observations out. Fixes to earlier rules count toward the cap.
6. The written rule files are the record — there is no separate lesson index. Later invocations resurface them by reading the same files when nearby work repeats a failure; fix the rule text if it no longer applies, or remove the rule if it was wrong.
7. Orphan guidance goes with its feature's files: lessons whose feature no longer exists never linger as orphan guidance.

Write only patterns. Never record secrets, literal credentials, absolute user paths or path values, customer data, SQL literals, URLs containing credentials, or log/transcript content. Do not create a draft, quarantine file, or separate learning store. Do not modify product code, global configuration, or unrelated instruction files as a side effect.

## Verify before the lesson counts as written

Run the checks the changed files require, from the stated base directory, and record the outcome with the lesson's source reference. A failed check means the lesson is not written yet — fix or revert, do not report it done.

- Prompt files changed → regenerate every system and confirm nothing is stale. In the configs repository, from the repository root: `python3 scripts/generate_prompts.py global`, `python3 scripts/generate_prompts.py agents`, then `--check` for both (every line `OK`).
- Skill files changed → run the project's skill/prompt validation: in the configs repository, from the repository root, `./scripts/validate-prompts.sh`.
- Other projects: run that project's own documented prompt/skill check from its root, and name the command and result.

## Worked example (template — copy the shape, not the numbers)

Pattern: repeated one-line-JSON dumps bounded only by `head -N`, which does not limit a single-line output.

1. **Measure.** `ow doctor` is healthy. `ow sessions --since <window> --dir <project-root>` names the sessions; `ow show <session>` and `ow repeats --since <window> --dir <project-root>` show the same `... --json | head -N` shape recurring, and `ow digest` for the window reports its `outputBytes` share. The lesson cites those fields verbatim, e.g. "outputBytes per `ow repeats` group, `ow repeats --since <window> --dir <project-root>`, <session ID>"; any token figure is `~`-labelled `tokensEst`. Because the inputs differ between runs, the finding is "output not bounded", not "wasted work".
2. **Classify.** The shape appears across projects, so the home is a **global prompt rule** — one sentence, written by compressing the existing output-bounding instruction in the global source template (not by appending a new paragraph), then regenerated and `--check`-verified. Had it appeared only in this repo's scripts, the home would be this project's `AGENTS.md`; had `ow` misreported the bytes, the home would be a reported code fix, not a prompt patch.
3. **Write.** Rule + when-it-applies + the `ow` citation, in the classified home only. One-off residue from the same sessions (a single stray dump) stays out of every file.