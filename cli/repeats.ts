/** Shell-log aggregates: what repeats (`repeats`) and what failed then
 * recovered (`retries`). Pure functions over one log read; dispatch stays thin.
 *
 * Grouping key: the exact raw command text, never the directory. One command
 * runs from many paths (git worktrees) and a per-directory key would split the
 * repeat into one-off groups and hide it. The directory facts are aggregated
 * per group instead (`workdirs`, `primaryWorkdir`); `--dir` is only a filter.
 * Masking (`maskCommand`) runs when a group is built for output (human and
 * --json alike), never on the grouping key. */

import { formatDuration, isRenderableRecord, maskText, storeWindow, windowNotice, type SinceWindow } from "./join"
import { atCommandPosition, maskCommand } from "./last"

export const DEFAULT_GROUP_LIMIT = 10
export const MAX_GROUP_LIMIT = 100

export type ShellRow = {
  /** Raw command text; the grouping key. */
  command: string
  workdir: string
  /** Parsed timestamp in ms; NaN when absent or unparseable. */
  at: number
  /** Position in the log: the tie-break for equal or missing timestamps. */
  order: number
  sessionID: string | null
  /** Numeric exit code only; null when the record carries none. */
  exitCode: number | null
  outcome: string | null
  /** Numeric duration only (>= 0); null when the record is untimed. */
  durationMs: number | null
  /** Full raw-output size in UTF-8 bytes; null on legacy records (never 0). */
  outputBytes: number | null
  /** Full raw-output character length; null when the record carries none. */
  outputChars: number | null
  /** Estimated output tokens (bytes/4); null when the record carries none. */
  tokensEst: number | null
  /** Byte length of the command (shell) or redacted args (tool-call). */
  inputBytes: number | null
  truncated: boolean | null
  agent: string | null
  model: string | null
}

const numeric = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null

const durationOf = (value: unknown): number | null => {
  const ms = numeric(value)
  return ms !== null && ms >= 0 ? ms : null
}

const sizeOf = (value: unknown): number | null => {
  const n = numeric(value)
  return n !== null && n >= 0 ? n : null
}

const boolOf = (value: unknown): boolean | null => (typeof value === "boolean" ? value : null)

/** Human byte size for the size suffix; integers stay exact under 1 KiB. */
export const formatByteSize = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace(/\.0$/, "")} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "")} MiB`
}

/** One log parse: the repeatable shell rows plus the count of session-shaped
 * rows this reader could not render (a producer-shape change), and the ring's
 * running dropped total from the first truncated marker (the newest trim
 * rewrites the file head, so the first marker supersedes any older one;
 * 0 when the log carries no marker). */
export type ShellLogParse = { rows: ShellRow[]; invalid: number; droppedRecords: number }

/** Shell records from the log: string command + string workdir only, `ow`
 * self-invocations skipped (the same command-position check `last` uses), then
 * the optional `--dir` prefix filter and `--since` cutoff. A `--since` window
 * drops records without a parseable timestamp: the window cannot be proven. */
export const parseShellLog = (
  logText: string,
  options: { sinceMs?: number | null; dir?: string; now?: number } = {},
): ShellLogParse => {
  const cutoff = options.sinceMs ? (options.now ?? Date.now()) - options.sinceMs : null
  const rows: ShellRow[] = []
  let invalid = 0
  let droppedRecords = 0
  let order = 0
  for (const line of logText.split("\n")) {
    if (!line.trim()) continue
    let record: Record<string, unknown>
    try {
      const parsed = JSON.parse(line) as unknown
      if (typeof parsed !== "object" || parsed === null) continue
      record = parsed as Record<string, unknown>
    } catch {
      continue
    }
    if (record.kind === "truncated" && droppedRecords === 0) {
      const dropped = numeric(record.dropped)
      if (dropped !== null && dropped >= 0) droppedRecords = dropped
    }
    // A session row in no known shape is counted, not silently dropped: the
    // CLI fails loudly when nothing renderable is left.
    if (typeof record.sessionID === "string" && !isRenderableRecord(record)) {
      invalid += 1
      continue
    }
    const { command, workdir } = record
    if (typeof command !== "string" || typeof workdir !== "string") continue
    if (atCommandPosition(command, "ow")) continue
    if (options.dir && !workdir.startsWith(options.dir)) continue
    const timestamp = typeof record.timestamp === "string" ? record.timestamp : null
    const at = timestamp === null ? Number.NaN : Date.parse(timestamp)
    if (cutoff !== null && !(at >= cutoff)) continue
    order += 1
    rows.push({
      command,
      workdir,
      at,
      order,
      sessionID: typeof record.sessionID === "string" && record.sessionID.length > 0 ? record.sessionID : null,
      exitCode: numeric(record.exitCode),
      outcome: typeof record.outcome === "string" ? record.outcome : null,
      durationMs: durationOf(record.durationMs),
      outputBytes: sizeOf(record.outputBytes),
      outputChars: sizeOf(record.outputChars),
      tokensEst: sizeOf(record.tokensEst),
      inputBytes: sizeOf(record.inputBytes),
      truncated: boolOf(record.truncated),
      agent: typeof record.agent === "string" && record.agent.length > 0 ? record.agent : null,
      model: typeof record.model === "string" && record.model.length > 0 ? record.model : null,
    })
  }
  return { rows, invalid, droppedRecords }
}

/** Row-only view for callers that do not need the shape count (tests). */
export const parseShellRows = (
  logText: string,
  options: { sinceMs?: number | null; dir?: string; now?: number } = {},
): ShellRow[] => parseShellLog(logText, options).rows

/** Chronological order: timestamps first, log order for equal or missing ones. */
const byTime = (a: ShellRow, b: ShellRow): number => {
  const comparable = Number.isFinite(a.at) && Number.isFinite(b.at) && a.at !== b.at
  return comparable ? a.at - b.at : a.order - b.order
}

const isoOf = (row: ShellRow): string | null =>
  Number.isFinite(row.at) ? new Date(row.at).toISOString() : null

/** Most frequent workdir wins; ties go to the lexicographically smallest. */
const dirStats = (rows: ShellRow[]): { workdirs: number; primaryWorkdir: string } => {
  const counts = new Map<string, number>()
  for (const row of rows) counts.set(row.workdir, (counts.get(row.workdir) ?? 0) + 1)
  let primaryWorkdir = ""
  let best = -1
  for (const [dir, count] of counts) {
    if (count > best || (count === best && dir < primaryWorkdir)) {
      primaryWorkdir = dir
      best = count
    }
  }
  return { workdirs: counts.size, primaryWorkdir }
}

type Base = {
  command: string
  workdirs: number
  primaryWorkdir: string
  count: number
  durationMs: number
  untimed: number
  /** Sum of non-null outputBytes; legacy records contribute nothing. */
  outputBytes: number
  /** Sum of non-null outputChars; legacy records contribute nothing. */
  outputChars: number
  /** Sum of non-null inputBytes (command/args bytes); 0 when none carried. */
  inputBytes: number
  /** Sum of non-null tokensEst (an estimate, bytes/4 at the producer). */
  tokensEst: number
  sizedRuns: number
  truncatedRuns: number
}

const baseOf = (raw: string, rows: ShellRow[]): Base => {
  let durationMs = 0
  let untimed = 0
  let outputBytes = 0
  let outputChars = 0
  let inputBytes = 0
  let tokensEst = 0
  let sizedRuns = 0
  let truncatedRuns = 0
  for (const row of rows) {
    if (row.durationMs === null) untimed += 1
    else durationMs += row.durationMs
    if (row.outputBytes != null) {
      sizedRuns += 1
      outputBytes += row.outputBytes
    }
    if (row.outputChars != null) outputChars += row.outputChars
    if (row.inputBytes != null) inputBytes += row.inputBytes
    if (row.tokensEst != null) tokensEst += row.tokensEst
    if (row.truncated === true) truncatedRuns += 1
  }
  const stats = dirStats(rows)
  return { command: maskCommand(raw), ...stats, primaryWorkdir: maskText(stats.primaryWorkdir), count: rows.length, durationMs, untimed, outputBytes, outputChars, inputBytes, tokensEst, sizedRuns, truncatedRuns }
}

const byCommand = (rows: ShellRow[]): [string, ShellRow[]][] => {
  const groups = new Map<string, ShellRow[]>()
  for (const row of rows) {
    const list = groups.get(row.command)
    if (list) list.push(row)
    else groups.set(row.command, [row])
  }
  return [...groups.entries()]
}

/** Codepoint comparison: deterministic regardless of host locale. */
const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

/** Tie-break: the displayed command, then the primary dir. */
const byCommandText = (a: { command: string; primaryWorkdir: string }, b: { command: string; primaryWorkdir: string }): number =>
  compareText(a.command, b.command) || compareText(a.primaryWorkdir, b.primaryWorkdir)

export type CommandAggregate = Base & {
  failures: number
  errors: number
  successes: number
  /** Fail→success recoveries: each maximal failure run closed by a success. */
  transitions: number
  firstFailureAt: string | null
  firstSuccessAfterAt: string | null
  firstSeen: string | null
  lastSeen: string | null
  sessionCount: number
}

/** One pass over the grouped rows: every per-command fact `repeats`, `retries`
 * and `digest` report (single source, so the verbs can never disagree).
 * Chronology for the transition walk uses timestamps, then log order. */
export const aggregateCommands = (rows: ShellRow[]): CommandAggregate[] =>
  byCommand(rows).map(([raw, list]): CommandAggregate => {
    let failures = 0
    let errors = 0
    let successes = 0
    let firstMs = Number.POSITIVE_INFINITY
    let lastMs = Number.NEGATIVE_INFINITY
    const sessions = new Set<string>()
    for (const row of list) {
      if (row.exitCode !== null) {
        if (row.exitCode === 0) successes += 1
        else failures += 1
      }
      if (row.outcome === "error") errors += 1
      if (row.sessionID !== null) sessions.add(row.sessionID)
      if (Number.isFinite(row.at)) {
        firstMs = Math.min(firstMs, row.at)
        lastMs = Math.max(lastMs, row.at)
      }
    }
    let transitions = 0
    let run = 0
    let firstFailureAt: string | null = null
    let firstSuccessAfterAt: string | null = null
    for (const row of [...list].sort(byTime)) {
      if (row.exitCode === null) continue
      if (row.exitCode !== 0) {
        run += 1
        if (firstFailureAt === null) firstFailureAt = isoOf(row)
        continue
      }
      if (run > 0) {
        transitions += 1
        if (firstSuccessAfterAt === null) firstSuccessAfterAt = isoOf(row)
        run = 0
      }
    }
    return {
      ...baseOf(raw, list),
      failures,
      errors,
      successes,
      transitions,
      firstFailureAt,
      firstSuccessAfterAt,
      firstSeen: firstMs === Number.POSITIVE_INFINITY ? null : new Date(firstMs).toISOString(),
      lastSeen: lastMs === Number.NEGATIVE_INFINITY ? null : new Date(lastMs).toISOString(),
      sessionCount: sessions.size,
    }
  })

/** `repeats` order: recorded time desc, count desc, command asc (single
 * source; digest reuses it so its top list stays consistent). */
export const byRecordedTime = (a: Base, b: Base): number =>
  b.durationMs - a.durationMs || b.count - a.count || byCommandText(a, b)

export type RepeatsGroup = Base & {
  failures: number
  errors: number
  firstSeen: string | null
  lastSeen: string | null
  sessionCount: number
}

export type RepeatsResult = {
  totals: { records: number; groups: number }
  groups: RepeatsGroup[]
}

/** Every command group, ordered by recorded time desc, then count desc, then
 * command asc; `limit` slices the rendered list while `totals` keep the full
 * group count. */
export const repeats = (rows: ShellRow[], limit = DEFAULT_GROUP_LIMIT): RepeatsResult => {
  const groups = aggregateCommands(rows).map((group): RepeatsGroup => ({
    command: group.command,
    workdirs: group.workdirs,
    primaryWorkdir: group.primaryWorkdir,
    count: group.count,
    durationMs: group.durationMs,
    untimed: group.untimed,
    outputBytes: group.outputBytes,
    outputChars: group.outputChars,
    inputBytes: group.inputBytes,
    tokensEst: group.tokensEst,
    sizedRuns: group.sizedRuns,
    truncatedRuns: group.truncatedRuns,
    failures: group.failures,
    errors: group.errors,
    firstSeen: group.firstSeen,
    lastSeen: group.lastSeen,
    sessionCount: group.sessionCount,
  }))
  groups.sort(byRecordedTime)
  return { totals: { records: rows.length, groups: groups.length }, groups: groups.slice(0, limit) }
}

export type RetriesGroup = Base & {
  failures: number
  successes: number
  transitions: number
  firstFailureAt: string | null
  firstSuccessAfterAt: string | null
}

export type RetriesResult = {
  totals: { records: number; groups: number }
  groups: RetriesGroup[]
}

/** Command groups with at least one recovery: a failure (numeric non-zero exit)
 * followed by a later success in the same command group, regardless of the
 * directory. Rows without a numeric exit code are unclassifiable and never
 * break a run. */
export const retries = (rows: ShellRow[], limit = DEFAULT_GROUP_LIMIT): RetriesResult => {
  const groups = aggregateCommands(rows)
    .filter((group) => group.transitions > 0)
    .map((group): RetriesGroup => ({
      command: group.command,
      workdirs: group.workdirs,
      primaryWorkdir: group.primaryWorkdir,
      count: group.count,
      durationMs: group.durationMs,
      untimed: group.untimed,
      outputBytes: group.outputBytes,
      outputChars: group.outputChars,
      inputBytes: group.inputBytes,
      tokensEst: group.tokensEst,
      sizedRuns: group.sizedRuns,
      truncatedRuns: group.truncatedRuns,
      failures: group.failures,
      successes: group.successes,
      transitions: group.transitions,
      firstFailureAt: group.firstFailureAt,
      firstSuccessAfterAt: group.firstSuccessAfterAt,
    }))
  groups.sort((a, b) => b.transitions - a.transitions || b.failures - a.failures || byCommandText(a, b))
  return { totals: { records: rows.length, groups: groups.length }, groups: groups.slice(0, limit) }
}

const windowLabel = (window: SinceWindow | null): string => (window === null ? "window: all" : windowNotice(window))

const headerOf = (verb: string, totals: { records: number; groups: number }, window: SinceWindow | null): string =>
  `${verb}: ${totals.records} records, ${totals.groups} groups · ${windowLabel(window)}`

/** One group line (shared with digest): counts, duration, failures, dir. A
 * group with no recorded duration says `untimed`, never a fabricated `0ms`. */
export const formatGroupBlock = (group: Base & { failures: number }): string[] => {
  const duration = group.untimed === group.count ? "untimed" : formatDuration(group.durationMs)
  const size = group.sizedRuns > 0 ? ` · ~${group.tokensEst} tok (${formatByteSize(group.outputBytes)})` : ""
  const head = `${group.count}x  ${duration}  fail ${group.failures}  ${group.primaryWorkdir}${group.workdirs > 1 ? ` +${group.workdirs - 1} dirs` : ""}${size}`
  return [head, group.command]
}

export const formatRepeats = (result: RepeatsResult, window: SinceWindow | null, store: string): string => {
  const lines = [headerOf("repeats", result.totals, window)]
  if (result.groups.length === 0) {
    lines.push(`no command groups ${storeWindow(store, window)}`)
    return lines.join("\n")
  }
  for (const group of result.groups) lines.push(...formatGroupBlock(group))
  return lines.join("\n")
}

export const formatRetries = (result: RetriesResult, window: SinceWindow | null, store: string): string => {
  const lines = [headerOf("retries", result.totals, window)]
  if (result.groups.length === 0) {
    lines.push(`no fail→success command groups ${storeWindow(store, window)}`)
    return lines.join("\n")
  }
  for (const group of result.groups) {
    lines.push(...formatGroupBlock(group))
    lines.push(
      `  recovered: ${group.transitions} transitions (fail→success), ${group.failures} failures, ${group.successes} successes` +
        `; first failure ${group.firstFailureAt ?? "?"}; first success after ${group.firstSuccessAfterAt ?? "?"}`,
    )
  }
  return lines.join("\n")
}

/** Shared `--json` envelope for both verbs: window, echoed --dir filter, the
 * full totals and the rendered (limited) groups. Nothing else on stdout. */
export const toGroupsJson = (
  result: RepeatsResult | RetriesResult,
  window: SinceWindow | null,
  dir: string | null,
): { window: SinceWindow | null; dir: string | null; totals: { records: number; groups: number }; groups: RepeatsGroup[] | RetriesGroup[] } => ({
  window,
  dir: dir === null ? null : maskText(dir),
  totals: result.totals,
  groups: result.groups,
})
