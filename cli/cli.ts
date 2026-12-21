import {
  DEFAULT_DB_PATH,
  DEFAULT_LOG_PATH,
  filterSince,
  filterTools,
  formatGrouped,
  formatMeta,
  formatReads,
  formatSessions,
  groupByTask,
  joinSession,
  latestSession,
  listSessions,
  logCoverage,
  maskDeep,
  maskText,
  parseBytes,
  parseSince,
  readDigest,
  readLogBounds,
  readSessionLifecycle,
  sessionMeta,
  showLine,
  timedSummary,
  SINCE_TOKENS,
  sinceWindow,
  storeWindow,
  unrenderableWarning,
  windowNotice,
  type EnrichedRecord,
  type SinceWindow,
} from "./join"
import { doctor, formatDoctor, formatIdentity, doctorIdentity } from "./doctor"
import { findLast, formatLast, readLog } from "./last"
import {
  DEFAULT_GROUP_LIMIT,
  formatRepeats,
  formatRetries,
  MAX_GROUP_LIMIT,
  parseShellLog,
  repeats,
  retries,
  toGroupsJson,
} from "./repeats"
import {
  baselineLabel,
  digestDelta,
  digestOf,
  formatDigest,
  parseDigestBaseline,
  readDigestBaselineFile,
  toDigestJson,
} from "./digest"
import { buildTree, formatTree, loadTreeRecords, treeIds, treeIdsWithStatus, type TreeStatusIds } from "./tree"
import { analyzeSessionDetailed, formatContext, parseLevels, toContextJson } from "./context"
import { buildCompare, formatCompare } from "./compare"
import { formatStats, parseStatsBaseline, readStatsBaselineFile, statsBaselineDelta, statsOf, toStatsJson } from "./stats"
import { formatSkills, skillsOf, toSkillsJson } from "./skills"

export const COMMANDS = ["doctor", "sessions", "show", "meta", "reads", "last", "repeats", "retries", "digest", "context", "compare", "stats", "skills", "version"] as const
export type Command = (typeof COMMANDS)[number]

/** The `--since` readers (single source for help + the fail-loud cross-verb
 * guard below; the help-coverage test derives from this). */
export const SINCE_READERS = ["sessions", "show", "reads", "last", "repeats", "retries", "digest", "stats", "skills"] as const
const ALIASES: Record<string, Command> = { list: "sessions" }

const VALUE_FLAGS = new Set(["--db", "--log", "--since", "--dir", "--kind", "--tool", "--show", "--bytes", "--baseline", "-n", "--levels"])
const BOOL_FLAGS = new Set(["--failed", "--json", "--full", "--tree", "--flat", "--show-fails", "--help", "-h", "--version", "--series"])

export type ParsedArgs = {
  command: Command | null
  sessionID: string | undefined
  second: string | undefined
  /** Every value flag holds a single string. */
  flags: Record<string, string | boolean | string[]>
  error: string | null
  /** No command takes a second positional: any extra is a usage error. */
  extra: string[]
}

export const helpText = (): string =>
  [
    "ow — shell-observer CLI (read-only, non-interactive)",
    "",
    "usage: ow <command> [session] [options]",
    "",
    "commands:",
    "  doctor                        health: log/hook/ring/db",
    "  sessions [--since] [--dir]    session list (id, count, range, dir)",
    "  show [session] [--since] [--full] [--bytes] [--tree] [--kind ..] [--tool ..] [--show N] [--show-fails]",
    "                                task summary; --tree shows the subtask tree",
    "  meta [session]                cost/token/changes/turns",
    "  reads [session] [--since]     read summary",
    "  last <pattern> [-n K] [--failed] [--since] [--dir]",
    "                                latest successful command matching <pattern> (re-runnable)",
    "  repeats [--since] [--dir] [-n K]   repeated commands: groups by exact command text, ordered by recorded time",
    "  retries [--since] [--dir] [-n K]   command groups that failed and later succeeded (fail→success)",
    "  digest [--since] [--dir] [--baseline <file>]   measured window totals: time, failures, retries, sleep share, top sinks",
    "  context [session] [--levels 50k,200k] [--series] [--json]",
    "                                context growth by request: compaction before/after, level crossings, cache bands (DB only)",
    "  compare <sessionA> <sessionB> [--levels 50k,200k] [--json]",
    "                                two-session delta (b - a), aligned by level crossings (DB only)",
    "  stats [--since 1d] [--dir] [--json]  DB-only day/model/agent totals: requests, prompt/cache tokens, hit rate, cost, output (no session argument)",
    "  skills [session] [--since] [--dir] [--json]   DB-only skill tool-call loads: per-skill and per-session rollups, errors, root grouping",
    "  version [--json]  installed build identity: version + sidecar sha/time (read-only)",
    "",
    "general: --db <path> --log <path> --json --help --version",
    `  --since  window: ${SINCE_TOKENS} (${SINCE_READERS.join("/")})`,
    "  --json  machine output (English keys): doctor/show/meta/sessions/reads/repeats/retries/digest/context/compare/stats/skills/version",
    "exit: 0 ok, 1 structural error, 2 usage error",
    "",
    "example: ow show <session> --tree --since 1d",
  ].join("\n")

/** Per-verb help bodies for `ow <command> --help` / `ow help <command>`.
 * Usage lines are NOT duplicated here: `verbHelpText` derives them from
 * `helpText()` (single source). Each entry adds only flags, exits and one
 * example. Keys cover every COMMANDS entry;
 * the help-coverage test derives from COMMANDS. */
export const VERB_HELP: Record<string, string[]> = {
  doctor: [
    "checks: shell log growth, hook firing, ring buffer, intent DB",
    "flags: --db <path>  intent DB (default OpenCode store)",
    "       --log <path>  shell log (default opencode-shell-log)",
    "exits: 0 ok, 1 failing check, 2 usage",
    "example: ow doctor --json",
  ],
  sessions: [
    "flags: --since 30m|3h|1d|1w, --dir <path>, --json; alias: ow list",
    "exits: 0 ok, 1 unreadable store, 2 usage",
    "example: ow sessions --since 1d --json",
  ],
  show: [
    "flags: --since, --full, --bytes 512|1k|4k|1m, --tree (subagent tree), --flat, --kind/--tool <v>,",
    "       --show <line>, --show-fails, --json",
    "exits: 0 ok, 1 structural, 2 usage",
    "example: ow show <session> --tree --since 1d",
  ],
  meta: [
    "flags: --json",
    "exits: 0 ok, 1 no account for the session, 2 usage",
    "example: ow meta <session> --json",
  ],
  reads: [
    "flags: --since, --json",
    "exits: 0 ok, 1 structural, 2 usage",
    "example: ow reads <session> --since 1d",
  ],
  last: [
    "prints cwd + the recorded command (secret values masked, names kept) for the newest exit-0 shell",
    "command whose text contains <pattern> (case-insensitive substring); identical command+cwd pairs collapse",
    "flags: -n <K> newest distinct matches (default 1), --failed (non-zero exits instead; adds exit code),",
    "       --since 30m|3h|1d|1w, --dir <path> (cwd prefix), --log <path>",
    "exits: 0 match, 1 no match / unreadable log, 2 usage",
    "example: ow last 'docker compose' -n 3",
  ],
  repeats: [
    "the log only (no DB): groups shell records by the exact command text, across worktrees and directories",
    "prints one block per group: Nx  <dur>  fail <f>  <primaryWorkdir>[ +N dirs] and the masked command below it (untimed when no duration was recorded)",
    "ordered by recorded time total (desc), then count (desc), then command (asc)",
    "flags: -n <K> groups (default 10, max 100), --since 30m|3h|1d|1w, --dir <path> (workdir filter), --log <path>, --json",
    "exits: 0 ok, 1 unreadable log, 2 usage",
    "example: ow repeats --since 5d -n 5",
  ],
  retries: [
    "command groups with at least one failure followed by a later success (timestamps; equal timestamps keep log order)",
    "prints the same block shape plus a recovered line: transitions (fail→success), failures, successes, first failure, first success after",
    "ordered by transitions (desc), then failures (desc), then command (asc)",
    "flags: -n <K> groups (default 10, max 100), --since 30m|3h|1d|1w, --dir <path> (workdir filter), --log <path>, --json",
    "exits: 0 ok, 1 unreadable log, 2 usage",
    "example: ow retries --since 5d -n 3",
  ],
  digest: [
    "the log only (no DB): one measured block - records/groups, recorded time, failures/errors, retries, sleep share, top time sinks",
    "top lists up to 10 command groups by recorded time (same order as repeats); commands are masked, never estimated",
    "flags: --since 30m|3h|1d|1w, --dir <path> (workdir filter), --baseline <file> (previous digest JSON; prints deltas), --log <path>, --json",
    "--baseline compares the same schema; a field it lacks reads 'baseline field absent', never 0",
    "exits: 0 ok, 1 unreadable log or baseline file, 2 usage (bad --since, invalid baseline JSON)",
    "example: ow digest --since 7d --baseline <state>/digest/previous.json",
  ],
  context: [
    "per-request context growth from the DB only: prompt-token level per assistant request, compaction before/after windows, level crossings and cache-hit bands",
    "flags: --db <path>, --levels 50k,200k (default 50k,100k,150k,200k,300k,400k), --series (per-request series, opt-in), --json",
    "exits: 0 ok, 1 no such session in db, 2 usage",
    "example: ow context <session> --levels 50k,200k --json",
  ],
  compare: [
    "two sessions from the DB only: totals/cost/cache delta (b - a) aligned by level crossings (requests to reach each level) plus top tool output per side",
    "flags: --db <path>, --levels 50k,200k, --json",
    "exits: 0 ok, 1 unknown session (names the side), 2 usage",
    "example: ow compare <sessionA> <sessionB>",
  ],
  stats: [
    "DB only: one scan of assistant messages grouped by day (UTC) with per-model and per-agent buckets inside each day row",
    "flags: --since 30m|3h|1d|1w (window on message time_created), --dir <path> (session_v2.directory prefix filter; missing directory excluded), --db <path>, --json, --baseline <file> (previous stats --json; prints total + byModel deltas)",
    "requests counts every assistant row in the window; token sums cover tokened rows only; model/agent are per-request from message data",
    "--baseline compares the same schema; a field it lacks reads 'absent', never 0; schema mismatch exits 2",
    "exits: 0 ok, 1 unreadable store or baseline file, 2 usage",
    "example: ow stats --since 7d --json",
  ],
  skills: [
    "DB only: skill tool-call loads (session_part tool parts named skill, same identity predicate as context skillLoads) with per-skill and per-session rollups",
    "calls counts every skill tool part including state.status='error' (also counted in errors); missing/empty skill id groups under <unknown> (JSON id null)",
    "sessions include root and child (subagent) sessions without roll-up double counting; rows carry parentId and rootId (bounded 32-step session_v2 ancestor walk) so callers roll up by rootId; a positional <session> scopes to that exact session only",
    "flags: --since 30m|3h|1d|1w (session_part.time_created window), --dir <path> (session_v2.directory prefix filter; missing directory excluded), --db <path>, --json",
    "exits: 0 ok, 1 unreadable store or session_part / unknown <session>, 2 usage",
    "example: ow skills --since 7d --json",
  ],
  version: [
    "flags: --json",
    "prints the sidecar identity of the running binary (version + sha8/time/dirty); no sidecar -> rebuild hint",
    "exits: 0 ok, 2 usage",
    "example: ow version --json",
  ],
}

/** Usage lines derived from `helpText()` for one key (continuation lines are
 * the 32-space-indented follow-ups of the global list). */
export const usageLinesFor = (key: string): string[] => {
  const lines = helpText().split("\n")
  const out: string[] = []
  let collecting = false
  for (const line of lines) {
    if (line.startsWith(" ".repeat(32))) {
      if (collecting) out.push(line.trim())
      continue
    }
    collecting = line.trim() === key || line.trim().startsWith(`${key} `)
    if (collecting) out.push(line.trim())
  }
  return out
}

/** `ow <command> [subverb] --help`: verb-scoped usage + flags + exits (the
 * full command list stays reachable via `ow --help`). */
export const verbHelpText = (command: string, sub?: string): string => {
  const key = sub !== undefined && VERB_HELP[`${command} ${sub}`] !== undefined ? `${command} ${sub}` : command
  const usage = usageLinesFor(key)
  const detail = VERB_HELP[key] ?? ["no per-verb help yet — run `ow --help` for the full command list"]
  const head = usage.length > 0 ? [`usage: ow ${usage[0]}`, ...usage.slice(1).map((line) => `       ${line}`)] : []
  return [`ow ${key}`, ...head, "", ...detail, "", "run `ow --help` for the full command list (all verbs, global flags, exits)"].join("\n")
}

/** `ow version` / `ow --version`: installed build identity. The version
 * string comes from the build sidecar (written by `pnpm ow:build` from
 * package.json), never hardcoded here; a missing sidecar reads as an honest
 * rebuild hint instead of a guessed number. */
export const versionIdentity = async (): Promise<{ line: string; payload: Record<string, unknown> }> => {
  const { readOwnBuildSidecar } = await import("./build-info")
  const sidecar = await readOwnBuildSidecar()
  if (sidecar === null) {
    return {
      line: "ow (no build sidecar — rebuild with pnpm ow:build)",
      payload: { version: null, sha: null, time: null, dirty: null, sidecar: false },
    }
  }
  const version = sidecar.version ?? "unknown"
  return {
    line: `ow ${version} (build ${sidecar.sha.slice(0, 8)}, ${sidecar.time}${sidecar.dirty === true ? ", dirty" : ""})`,
    payload: {
      version: sidecar.version ?? null,
      sha: sidecar.sha.slice(0, 8),
      time: sidecar.time,
      dirty: sidecar.dirty ?? null,
      sidecar: true,
    },
  }
}

export const parseArgs = (argv: string[]): ParsedArgs => {
  const flags: Record<string, string | boolean | string[]> = {}
  let command: Command | null = null
  let sessionID: string | undefined
  let second: string | undefined
  const extra: string[] = []
  const fail = (error: string): ParsedArgs => ({ command, sessionID, second, flags, error: maskText(error), extra })
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--help" || arg === "-h") {
      flags["--help"] = true
      continue
    }
    if (arg.startsWith("--") || arg === "-n") {
      if (VALUE_FLAGS.has(arg)) {
        const value = argv[i + 1]
        if (value === undefined || value.startsWith("--")) return fail(`value expected: ${arg}`)
        flags[arg] = value
        i += 1
        continue
      }
      if (BOOL_FLAGS.has(arg)) {
        flags[arg] = true
        continue
      }
      return fail(`unknown option: ${arg}`)
    }
    if (!command && (COMMANDS as readonly string[]).includes(arg)) {
      command = arg as Command
      continue
    }
    if (!command && ALIASES[arg]) {
      command = ALIASES[arg]
      continue
    }
    if (command && sessionID === undefined) {
      sessionID = arg
      continue
    }
    // Only compare takes a second positional; every other extra is a
    // usage error, never a silent no-op.
    if (command === "compare" && second === undefined) {
      second = arg
      continue
    }
    return fail(`unexpected argument: ${arg}`)
  }
  if (flags["--help"]) return { command, sessionID, second, flags, error: null, extra }
  if (!command) return fail(`command expected: ${COMMANDS.join("|")} (--help)`)
  const since = typeof flags["--since"] === "string" ? parseSince(flags["--since"]) : undefined
  if (typeof flags["--since"] === "string" && since === null) return fail(`invalid --since: ${flags["--since"]} (${SINCE_TOKENS})`)
  const bytes = typeof flags["--bytes"] === "string" ? parseBytes(flags["--bytes"]) : undefined
  if (typeof flags["--bytes"] === "string" && bytes === null) return fail(`invalid --bytes: ${flags["--bytes"]} (512|1k|4k|1m)`)
  if (typeof flags["--show"] === "string" && (!/^\d+$/.test(String(flags["--show"])) || Number(flags["--show"]) < 1 || !Number.isFinite(Number(flags["--show"])))) {
    return fail(`invalid --show: ${flags["--show"]} (line number expected)`)
  }
  return { command, sessionID, second, flags, error: null, extra }
}

// --json envelopes: stable English keys; human views keep plain English labels.
// `window` is the additive `--since` envelope ({since, cutoff} or null).
// `coverage` is the additive store-coverage object ({firstTimestamp, lastTimestamp, pruned} or null).
export const toSessionsJson = (
  sessions: Awaited<ReturnType<typeof listSessions>>,
  window: SinceWindow | null = null,
  coverage: ReturnType<typeof logCoverage> = null,
  warnings: string[] = [],
) => ({ schema: 1, sessions, window, coverage, warnings })
export const toShowJson = (
  sessionID: string,
  warnings: string[],
  groups: ReturnType<typeof groupByTask>,
  tree?: TreeStatusIds,
  window: SinceWindow | null = null,
) => (tree ? { session: sessionID, warnings, groups, tree, window } : { session: sessionID, warnings, groups, window })

/** `doctor` exit rule: every failing check fails (observer health only). */
export const doctorFails = (lines: { name: string; ok: boolean }[]): boolean =>
  lines.some((l) => !l.ok)

const flag = (flags: Record<string, string | boolean | string[]>, name: string): string | undefined =>
  typeof flags[name] === "string" ? (flags[name] as string) : undefined

const resolveSession = async (
  positional: string | undefined,
  logPath: string,
): Promise<string | null> => positional ?? (await latestSession(logPath))

export const run = async (argv: string[]): Promise<number> => {
  // `ow help [command]` is the same request as `ow [command] --help`.
  if (argv[0] === "help") argv = [...argv.slice(1), "--help"]
  const parsed = parseArgs(argv)
  if (parsed.flags["--version"] === true) {
    const identity = await versionIdentity()
    if (parsed.flags["--json"] === true) console.log(JSON.stringify(identity.payload))
    else console.log(identity.line)
    return 0
  }
  if (parsed.flags["--help"] || parsed.command === null) {
    if (parsed.command !== null) {
      console.log(verbHelpText(parsed.command, parsed.sessionID))
      return 0
    }
    console.log(helpText())
    return parsed.flags["--help"] ? 0 : 2
  }
  if (parsed.error) {
    console.error(`ow: ${parsed.error}`)
    console.error(helpText())
    return 2
  }
  const { command, sessionID: positional, flags } = parsed
  // second positional is consumed by compare dispatch below
  // No command takes a second positional: any extra is a usage error
  // (exit 2), never a silent no-op.
  // `--since` outside the readers refuses (exit 2), never a silent
  // no-op on any command (single source: SINCE_READERS drives this guard
  // and the help line above).
  if (flags["--since"] !== undefined && !(SINCE_READERS as readonly string[]).includes(command)) {
    console.error(`ow: --since can only be used with ${SINCE_READERS.join(", ")}`)
    return 2
  }
  if (parsed.extra.length > 0) {
    console.error(`ow: unexpected argument: ${maskText(parsed.extra[0])}`)
    console.error(helpText())
    return 2
  }
  const dbPath = flag(flags, "--db") ?? DEFAULT_DB_PATH
  const logPath = flag(flags, "--log") ?? DEFAULT_LOG_PATH
  const json = flags["--json"] === true
  // Warnings stay on stderr in every mode (stdout stays parse-clean for
  // --json); suppressing them in JSON mode hid unreadable-store facts.
  const warn = (message: string): void => {
    console.error(message)
  }
  const warnPruned = (firstTimestamp: string): void => warn(`log starts at ${firstTimestamp}; older records were pruned by the ring cap`)

  if (command === "doctor") {
    if (positional !== undefined) {
      console.error("ow: doctor takes no <session> argument (usage: ow doctor [--log <path>] [--db <path>] [--json])")
      return 2
    }
    for (const key of Object.keys(flags)) {
      if (!["--json", "--db", "--log"].includes(key)) {
        console.error(`ow: ${maskText(key)} cannot be used with doctor`)
        return 2
      }
    }
    const lines = await doctor({ logPath, dbPath })
    const identity = await doctorIdentity()
    if (json) {
      console.log(JSON.stringify({ checks: lines, identity }))
    } else {
      console.log(formatDoctor(lines))
      for (const line of formatIdentity(identity)) console.log(line)
    }
    return doctorFails(lines) ? 1 : 0
  }

  if (command === "version") {
    if (positional !== undefined) {
      console.error("ow: version takes no <session> argument (usage: ow version [--json])")
      return 2
    }
    for (const key of Object.keys(flags)) {
      if (!["--json", "--help"].includes(key)) {
        console.error(`ow: ${maskText(key)} cannot be used with version`)
        return 2
      }
    }
    const identity = await versionIdentity()
    if (json) console.log(JSON.stringify(identity.payload))
    else console.log(identity.line)
    return 0
  }

  if (command === "sessions") {
    if (positional !== undefined) {
      console.error("ow: sessions takes no <session> argument (usage: ow sessions [--since <window>] [--dir <path>] [--json])")
      return 2
    }
    for (const key of Object.keys(flags)) {
      if (!["--since", "--dir", "--json", "--db", "--log"].includes(key)) {
        console.error(`ow: ${maskText(key)} cannot be used with sessions`)
        return 2
      }
    }
    const sinceRaw = flag(flags, "--since")
    const sinceMs = parseSince(sinceRaw)
    const window = sinceWindow(sinceRaw, sinceMs, Date.now())
    if (window !== null) warn(windowNotice(window))
    const coverage = logCoverage(await readLogBounds(logPath), sinceMs, Date.now())
    if (coverage?.pruned) warnPruned(coverage.firstTimestamp)
    const sessionWarnings: string[] = []
    const sessions = await listSessions({
      logPath,
      dbPath: flag(flags, "--db"),
      sinceMs,
      dir: flag(flags, "--dir"),
      warnings: sessionWarnings,
    })
    for (const message of sessionWarnings) warn(`warn: ${message}`)
    if (json) {
      console.log(JSON.stringify(toSessionsJson(sessions, window, coverage, sessionWarnings)))
    } else if (sessions.length > 0) {
      console.log(formatSessions(sessions))
    } else if (sessionWarnings.length === 0) {
      console.log("no sessions")
    }
    return sessionWarnings.length > 0 ? 1 : 0
  }

  if (command === "last") {
    for (const key of Object.keys(flags)) {
      if (!["-n", "--failed", "--since", "--dir", "--log"].includes(key)) {
        console.error(`ow: ${maskText(key)} cannot be used with last`)
        return 2
      }
    }
    if (positional === undefined || positional.length === 0) {
      console.error("ow: last needs a <pattern> (usage: ow last <pattern> [-n K] [--failed])")
      return 2
    }
    const countRaw = flag(flags, "-n") ?? "1"
    const count = Number(countRaw)
    if (!/^\d+$/.test(countRaw) || count < 1) {
      console.error(`ow: invalid -n: ${maskText(countRaw)} (positive integer expected)`)
      return 2
    }
    const text = await readLog(logPath)
    if (text === null) {
      console.error(`ow: shell log unreadable (store: ${maskText(logPath)})`)
      return 1
    }
    const failed = flags["--failed"] === true
    const sinceRaw = flag(flags, "--since")
    const sinceMs = parseSince(sinceRaw)
    const now = Date.now()
    const window = sinceWindow(sinceRaw, sinceMs, now)
    if (window !== null) {
      warn(windowNotice(window))
      const coverage = logCoverage(await readLogBounds(logPath), sinceMs, now)
      if (coverage?.pruned) warnPruned(coverage.firstTimestamp)
    }
    const matches = findLast(text, { pattern: positional, count, failed, sinceMs, dir: flag(flags, "--dir") })
    if (matches.length === 0) {
      console.error(`ow: no ${failed ? "failing" : "successful"} command matching "${maskText(positional)}" ${storeWindow(logPath, window)}`)
      return 1
    }
    console.log(formatLast(matches, failed))
    return 0
  }

  // repeats/retries read the shell log only (no intent DB, no session store):
  // dispatch happens before session resolution so a missing store can never
  // fail them.
  if (command === "repeats" || command === "retries") {
    for (const key of Object.keys(flags)) {
      if (!["-n", "--since", "--dir", "--json", "--log"].includes(key)) {
        console.error(`ow: ${maskText(key)} cannot be used with ${command}`)
        return 2
      }
    }
    if (positional !== undefined) {
      console.error(`ow: ${command} takes no <session> argument (usage: ow ${command} [--since] [--dir] [-n K])`)
      return 2
    }
    const countRaw = flag(flags, "-n") ?? String(DEFAULT_GROUP_LIMIT)
    const count = Number(countRaw)
    if (!/^\d+$/.test(countRaw) || count < 1) {
      console.error(`ow: invalid -n: ${maskText(countRaw)} (positive integer expected)`)
      return 2
    }
    // Rendered list cap: asking for more is honored as far as the cap allows,
    // and the clamp is stated on stderr (never a silent no-op).
    const limit = Math.min(count, MAX_GROUP_LIMIT)
    if (count > MAX_GROUP_LIMIT) warn(`-n ${count} capped to ${MAX_GROUP_LIMIT} (max groups)`)
    const text = await readLog(logPath)
    if (text === null) {
      console.error(`ow: shell log unreadable (store: ${maskText(logPath)})`)
      return 1
    }
    const sinceRaw = flag(flags, "--since")
    const sinceMs = parseSince(sinceRaw)
    const now = Date.now()
    const window = sinceWindow(sinceRaw, sinceMs, now)
    if (window !== null) {
      warn(windowNotice(window))
      // A window reaching past the retained store would read as "no repeats"
      // when the ring cap, not the shell history, is the limit.
      const coverage = logCoverage(await readLogBounds(logPath), sinceMs, now)
      if (coverage?.pruned) warnPruned(coverage.firstTimestamp)
    }
    const dir = flag(flags, "--dir")
    const parsed = parseShellLog(text, { sinceMs, dir, now })
    if (parsed.rows.length === 0 && parsed.invalid > 0) {
      console.error(`ow: ${unrenderableWarning(parsed.invalid)}`)
      return 1
    }
    if (parsed.invalid > 0) warn(`warn: ${unrenderableWarning(parsed.invalid)}`)
    if (command === "repeats") {
      const result = repeats(parsed.rows, limit)
      if (json) console.log(JSON.stringify(toGroupsJson(result, window, dir ?? null)))
      else console.log(formatRepeats(result, window, logPath))
    } else {
      const result = retries(parsed.rows, limit)
      if (json) console.log(JSON.stringify(toGroupsJson(result, window, dir ?? null)))
      else console.log(formatRetries(result, window, logPath))
    }
    return 0
  }

  // digest: the log only (no DB), like repeats/retries, plus an optional
  // baseline file for the delta block.
  if (command === "digest") {
    for (const key of Object.keys(flags)) {
      if (!["--since", "--dir", "--baseline", "--json", "--log"].includes(key)) {
        console.error(`ow: ${maskText(key)} cannot be used with digest`)
        return 2
      }
    }
    if (positional !== undefined) {
      console.error("ow: digest takes no <session> argument (usage: ow digest [--since] [--dir] [--baseline <file>])")
      return 2
    }
    const baselinePath = flag(flags, "--baseline")
    let baselineRecord: Record<string, unknown> | null = null
    if (baselinePath !== undefined) {
      const baselineText = await readDigestBaselineFile(baselinePath)
      // Unreadable file = environment problem (1); a readable file that is not
      // a digest object = bad flag value (2).
      if (baselineText === null) {
        console.error(`ow: baseline unreadable (store: ${baselineLabel(baselinePath)})`)
        return 1
      }
      baselineRecord = parseDigestBaseline(baselineText)
      if (baselineRecord === null) {
        console.error(`ow: invalid baseline JSON: ${baselineLabel(baselinePath)} (a digest --json object expected)`)
        return 2
      }
    }
    const text = await readLog(logPath)
    if (text === null) {
      console.error(`ow: shell log unreadable (store: ${maskText(logPath)})`)
      return 1
    }
    const sinceRaw = flag(flags, "--since")
    const sinceMs = parseSince(sinceRaw)
    const now = Date.now()
    const window = sinceWindow(sinceRaw, sinceMs, now)
    if (window !== null) {
      warn(windowNotice(window))
      const coverage = logCoverage(await readLogBounds(logPath), sinceMs, now)
      if (coverage?.pruned) warnPruned(coverage.firstTimestamp)
    }
    const dir = flag(flags, "--dir")
    const parsed = parseShellLog(text, { sinceMs, dir, now })
    if (parsed.rows.length === 0 && parsed.invalid > 0) {
      console.error(`ow: ${unrenderableWarning(parsed.invalid)}`)
      return 1
    }
    if (parsed.invalid > 0) warn(`warn: ${unrenderableWarning(parsed.invalid)}`)
    const digest = digestOf(parsed.rows, undefined, { droppedRecords: parsed.droppedRecords })
    const baseline = baselineRecord === null || baselinePath === undefined
      ? null
      : { path: baselineLabel(baselinePath), delta: digestDelta(digest, baselineRecord) }
    if (json) {
      console.log(JSON.stringify(toDigestJson(digest, { window, dir: dir ?? null, generatedAt: new Date(now).toISOString(), baseline })))
    } else {
      console.log(formatDigest(digest, window, logPath, baseline))
    }
    return 0
  }

  // context: DB only (no shell log): per-request growth, compaction
  // windows, level crossings and cache bands for one session.
  if (command === "context") {
    for (const key of Object.keys(flags)) {
      if (!["--json", "--db", "--levels", "--series"].includes(key)) {
        console.error(`ow: ${maskText(key)} cannot be used with context`)
        return 2
      }
    }
    if (parsed.second !== undefined) {
      console.error(`ow: unexpected argument: ${maskText(parsed.second)} (usage: ow context <session> [--levels 50k,200k] [--series] [--json])`)
      return 2
    }
    if (positional === undefined || positional.length === 0) {
      console.error("ow: context needs a <session> (usage: ow context <session> [--levels 50k,200k] [--series] [--json])")
      return 2
    }
    const levelsRaw = flag(flags, "--levels")
    const levels = parseLevels(levelsRaw)
    if (levelsRaw !== undefined && levels === null) {
      console.error(`ow: invalid --levels: ${maskText(levelsRaw)} (expected e.g. 50k,200k)`)
      return 2
    }
    const result = analyzeSessionDetailed({ dbPath, sessionID: positional, levels: levels ?? undefined, series: flags["--series"] === true })
    if (result.ok === false) {
      if (result.kind === "unreadable") console.error(`ow: unreadable: ${maskText(result.reason ?? "unknown error")} (store: ${maskText(dbPath)})`)
      else console.error(`ow: session not in db: ${maskText(positional)} (store: ${maskText(dbPath)})`)
      return 1
    }
    const analysis = result.analysis
    for (const w of analysis.warnings) warn(`warn: ${w}`)
    if (json) console.log(JSON.stringify(toContextJson(analysis, new Date().toISOString())))
    else console.log(formatContext(analysis))
    return 0
  }

  // stats: DB only (no shell log, no session argument): day/model/agent
  // aggregates over assistant messages in an optional --since window.
  if (command === "stats") {
    for (const key of Object.keys(flags)) {
      if (!["--since", "--dir", "--db", "--json", "--baseline"].includes(key)) {
        console.error(`ow: ${maskText(key)} cannot be used with stats`)
        return 2
      }
    }
    if (positional !== undefined) {
      console.error("ow: stats takes no <session> argument (usage: ow stats [--since <window>] [--dir <path>] [--json])")
      return 2
    }
    const sinceRaw = flag(flags, "--since")
    const sinceMs = parseSince(sinceRaw)
    const now = Date.now()
    const window = sinceWindow(sinceRaw, sinceMs, now)
    if (window !== null) warn(windowNotice(window))
    const dir = flag(flags, "--dir")
    const result = statsOf({ dbPath, sinceMs, now, dir })
    const baselinePath = flag(flags, "--baseline")
    let baselineRecord: Record<string, unknown> | null = null
    if (baselinePath !== undefined) {
      const baselineText = await readStatsBaselineFile(baselinePath)
      if (baselineText === null) {
        console.error(`ow: baseline unreadable (store: ${baselineLabel(baselinePath)})`)
        return 1
      }
      baselineRecord = parseStatsBaseline(baselineText)
      if (baselineRecord === null) {
        console.error(`ow: invalid baseline JSON: ${baselineLabel(baselinePath)} (a stats --json object expected)`)
        return 2
      }
    }
    if (result.ok === false) {
      console.error(`ow: stats unreadable: ${maskText(result.reason ?? "unknown error")} (store: ${maskText(dbPath)})`)
      return 1
    }
    const baseline = baselineRecord === null || baselinePath === undefined ? null : { path: baselineLabel(baselinePath), delta: statsBaselineDelta(result, baselineRecord) }
    if (json) console.log(JSON.stringify(toStatsJson(result, window, baseline, dir ?? null)))
    else console.log(formatStats(result, window, baseline, dir ?? null))
    return 0
  }

  // skills: DB only (no shell log), read-only skill tool-call loads across
  // sessions (root + child) with per-skill and per-session rollups.
  if (command === "skills") {
    for (const key of Object.keys(flags)) {
      if (!["--since", "--dir", "--db", "--json"].includes(key)) {
        console.error(`ow: ${maskText(key)} cannot be used with skills`)
        return 2
      }
    }
    const sinceRaw = flag(flags, "--since")
    const sinceMs = parseSince(sinceRaw)
    const now = Date.now()
    const window = sinceWindow(sinceRaw, sinceMs, now)
    if (window !== null) warn(windowNotice({ since: maskText(window.since), cutoff: window.cutoff }))
    const dir = flag(flags, "--dir")
    const result = skillsOf({ dbPath, sessionID: positional, sinceMs, now, dir })
    if (result.ok === false) {
      if (result.kind === "unreadable") console.error(`ow: skills unreadable: ${maskText(result.reason ?? "unknown error")} (store: ${maskText(dbPath)})`)
      else console.error(`ow: skills: session not in db: ${maskText(positional ?? "")} (store: ${maskText(dbPath)})`)
      return 1
    }
    for (const w of result.warnings) warn(`warn: ${maskText(w)}`)
    if (json) console.log(JSON.stringify(toSkillsJson(result, window, dir ?? null, positional ?? null)))
    else console.log(formatSkills(result, { dbPath, window, dir: dir ?? null }))
    return 0
  }

  // compare: DB only, two sessions (the one verb taking a second
  // positional). Alignment is by level crossing.
  if (command === "compare") {
    for (const key of Object.keys(flags)) {
      if (!["--json", "--db", "--levels"].includes(key)) {
        console.error(`ow: ${maskText(key)} cannot be used with compare`)
        return 2
      }
    }
    if (positional === undefined || parsed.second === undefined) {
      console.error("ow: compare needs two sessions (usage: ow compare <sessionA> <sessionB> [--levels 50k,200k] [--json])")
      return 2
    }
    const levelsRaw = flag(flags, "--levels")
    const levels = parseLevels(levelsRaw)
    if (levelsRaw !== undefined && levels === null) {
      console.error(`ow: invalid --levels: ${maskText(levelsRaw)} (expected e.g. 50k,200k)`)
      return 2
    }
    const aResult = analyzeSessionDetailed({ dbPath, sessionID: positional, levels: levels ?? undefined })
    if (aResult.ok === false) {
      if (aResult.kind === "unreadable") console.error(`ow: compare: session a unreadable: ${maskText(aResult.reason ?? "unknown error")} (store: ${maskText(dbPath)})`)
      else console.error(`ow: compare: session a not in db: ${maskText(positional)} (store: ${maskText(dbPath)})`)
      return 1
    }
    const aAnalysis = aResult.analysis
    const bId = parsed.second
    const bResult = analyzeSessionDetailed({ dbPath, sessionID: bId, levels: levels ?? undefined })
    if (bResult.ok === false) {
      if (bResult.kind === "unreadable") console.error(`ow: compare: session b unreadable: ${maskText(bResult.reason ?? "unknown error")} (store: ${maskText(dbPath)})`)
      else console.error(`ow: compare: session b not in db: ${maskText(bId)} (store: ${maskText(dbPath)})`)
      return 1
    }
    const bAnalysis = bResult.analysis
    for (const w of [...aAnalysis.warnings, ...bAnalysis.warnings]) warn(`warn: ${w}`)
    const aMeta = (await sessionMeta({ dbPath, sessionID: positional })).meta
    const bMeta = (await sessionMeta({ dbPath, sessionID: bId })).meta
    const payload = buildCompare(aAnalysis, bAnalysis, aMeta, bMeta)
    console.log(json ? JSON.stringify(payload) : formatCompare(payload))
    return 0
  }

  const sid = await resolveSession(positional, logPath)
  if (!sid) {
    console.error("session not found")
    return 2
  }

  if (command === "meta") {
    for (const key of Object.keys(flags)) {
      if (!["--json", "--db", "--log"].includes(key)) {
        console.error(`ow: ${maskText(key)} cannot be used with meta`)
        return 2
      }
    }
    const result = await sessionMeta({ dbPath, sessionID: sid })
    if (result.warning) warn(`warn: ${result.warning}`)
    if (!result.meta) return 1
    console.log(json ? JSON.stringify({ schema: 1, meta: result.meta, warning: result.warning }) : formatMeta(result.meta))
    return 0
  }

  if (command === "reads") {
    for (const key of Object.keys(flags)) {
      if (!["--since", "--json", "--db", "--log"].includes(key)) {
        console.error(`ow: ${maskText(key)} cannot be used with reads`)
        return 2
      }
    }
  }

  if (command === "show") {
    for (const key of Object.keys(flags)) {
      if (!["--since", "--full", "--bytes", "--tree", "--flat", "--kind", "--tool", "--show", "--show-fails", "--json", "--db", "--log"].includes(key)) {
        console.error(`ow: ${maskText(key)} cannot be used with show`)
        return 2
      }
    }
  }

  const treeMode = flags["--tree"] === true
  const windowMs = parseSince(flag(flags, "--since"))
  // One per-verb cutoff notice for the joined readers (human only via
  // warn; show/reads share this region).
  const window = sinceWindow(flag(flags, "--since"), windowMs, Date.now())
  if (window !== null) warn(windowNotice(window))
  if (windowMs !== null) {
    const coverage = logCoverage(await readLogBounds(logPath), windowMs, Date.now())
    if (coverage?.pruned) warnPruned(coverage.firstTimestamp)
  }

  // show + reads share the joined records
  let by: Map<string, EnrichedRecord[]>
  let warnings: string[]
  let logUnreadable = false
  let invalid = 0
  if (treeMode) {
    const { by: loaded, warnings: treeWarnings, childCount, invalid: treeInvalid } = await loadTreeRecords({ dbPath: flag(flags, "--db"), logPath, sessionID: sid, sinceMs: windowMs })
    if (childCount > 0) warn(`tree: ${childCount + 1} sessions (${childCount} children)`)
    by = loaded
    warnings = treeWarnings
    invalid = treeInvalid
  } else {
    const r = await joinSession({ sessionID: sid, dbPath: flag(flags, "--db"), logPath, sinceMs: windowMs })
    by = new Map([[sid, r.records]])
    warnings = r.warnings
    logUnreadable = r.logUnreadable
    invalid = r.invalid
  }
  for (const w of warnings) warn(`warn: ${w}`)
  // Every session row was an unknown shape: the producer contract broke. Fail
  // loudly (warning above + exit 1) instead of printing a false "0 records".
  if (invalid > 0 && [...by.values()].every((records) => records.length === 0)) return 1
  const kind = flag(flags, "--kind")
  const tool = flag(flags, "--tool")
  const filtered = new Map<string, EnrichedRecord[]>()
  for (const [id, recs] of by) filtered.set(id, filterTools(filterSince(recs, windowMs), kind, tool))
  const merged = [...filtered.values()].flat()

  if (command === "reads") {
    const stats = readDigest(merged)
    if (json) {
      console.log(JSON.stringify({ schema: 1, session: sid, reads: stats, window, warnings }))
    } else {
      const text = formatReads(stats)
      if (text.length > 0) console.log(text)
      else if (warnings.length === 0) console.log("no read records")
    }
    return logUnreadable ? 1 : 0
  }

  // show
  const full = flags["--full"] === true
  const sectionBudget = parseBytes(flag(flags, "--bytes")) ?? undefined
  const showRef = flag(flags, "--show")
  const showFails = flags["--show-fails"] === true
  const flat = flags["--flat"] === true
  const groups = groupByTask(merged)

  if (showRef) {
    const text = showLine(groups, Number(showRef), sectionBudget)
    console.log(json ? JSON.stringify({ session: sid, detail: text }) : text)
    return 0
  }
  if (showFails) {
    const out: string[] = []
    for (const group of groups) {
      for (const line of group.lines) {
        if (line.outcome !== "failure" && line.outcome !== "error") continue
        out.push(showLine([group], line.ref, sectionBudget))
      }
    }
    if (out.length > 0) {
      const text = out.join("\n")
      console.log(json ? JSON.stringify({ session: sid, detail: text }) : text)
    } else {
      if (json) console.log(JSON.stringify({ session: sid, detail: "" }))
      warn("no failed lines")
    }
    return 0
  }
  if (flat) {
    // Debug escape hatch, still masked: values walk through the shared mask,
    // keys and JSON shape stay intact (never a regex over serialized JSON).
    for (const record of merged) console.log(JSON.stringify(maskDeep(record)))
    return 0
  }
  if (treeMode) {
    // One batched session_v2 lifecycle read for every node (never per node).
    const status = readSessionLifecycle([...filtered.keys()], flag(flags, "--db"))
    if (json) {
      console.log(JSON.stringify(toShowJson(sid, warnings, groups, treeIdsWithStatus(buildTree(sid, filtered), status), window)))
    } else {
      const text = formatTree(buildTree(sid, filtered), filtered, { full, sectionBudget, status })
      // Honest empty (grouped/tree only — --flat streams records, never a line).
      if (text.length > 0) console.log(text)
      else console.log(`no records ${storeWindow(logPath, window)}`)
      if (full) warn(`(full text: ${text.length} chars)`)
    }
    return 0
  }
  const text = formatGrouped(groups, full, false, sectionBudget)
  if (json) {
    console.log(JSON.stringify(toShowJson(sid, warnings, groups, undefined, window)))
  } else {
    const timings = timedSummary(groups)
    if (timings !== null) console.log(timings)
    if (text.length > 0) console.log(text)
    else console.log(`no records ${storeWindow(logPath, window)}`)
    if (full) warn(`(full text: ${text.length} chars)`)
  }
  return 0
}

if (import.meta.main) {
  const code = await run(process.argv.slice(2))
  process.exit(code)
}
