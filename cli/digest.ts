/** `ow digest`: one measured window summary plus an optional baseline delta.
 * Pure aggregation over the shared reader (`parseShellLog` in repeats.ts), so
 * the numbers can never drift from `repeats`/`retries`. Every value here is
 * measured; a field the baseline does not carry reads "absent", never 0. */

import { readFile } from "node:fs/promises"

import { formatDuration, maskText, storeWindow, windowNotice, type SinceWindow } from "./join"
import { aggregateCommands, byRecordedTime, formatGroupBlock, type ShellRow } from "./repeats"

export const DIGEST_SCHEMA = 1
export const DIGEST_TOP_LIMIT = 10

export type DigestMetrics = {
  records: number
  distinctCommands: number
  groups: number
  totalDurationMs: number
  untimed: number
  failures: number
  errors: number
  retries: number
  retryTransitions: number
  sleepMs: number
  sleepRecords: number
  /** sleepMs / totalDurationMs; null when nothing carried a duration. */
  sleepShare: number | null
}

export type DigestTopEntry = {
  command: string
  count: number
  durationMs: number
  /** Records in the group with no numeric durationMs (the line says `untimed`
   * for an all-untimed group instead of a fabricated `0ms`). */
  untimed: number
  failures: number
  transitions: number
  workdirs: number
  primaryWorkdir: string
}

export type Digest = { metrics: DigestMetrics; top: DigestTopEntry[] }

/** First word is exactly `sleep` (`sleep 30`, `sleep 0.5`); wrappers such as
 * `timeout 5 sleep 30` are not counted, by the stated rule. */
export const isSleepCommand = (command: string): boolean => /^sleep(?:\s|$)/.test(command.trimStart())

export const digestOf = (rows: ShellRow[], topLimit = DIGEST_TOP_LIMIT): Digest => {
  const aggregates = aggregateCommands(rows)
  let totalDurationMs = 0
  let untimed = 0
  let failures = 0
  let errors = 0
  let retries = 0
  let retryTransitions = 0
  for (const group of aggregates) {
    totalDurationMs += group.durationMs
    untimed += group.untimed
    failures += group.failures
    errors += group.errors
    if (group.transitions > 0) {
      retries += 1
      retryTransitions += group.transitions
    }
  }
  let sleepMs = 0
  let sleepRecords = 0
  for (const row of rows) {
    if (!isSleepCommand(row.command)) continue
    sleepRecords += 1
    if (row.durationMs !== null) sleepMs += row.durationMs
  }
  const top = [...aggregates]
    .sort(byRecordedTime)
    .slice(0, topLimit)
    .map((group): DigestTopEntry => ({
      command: group.command,
      count: group.count,
      durationMs: group.durationMs,
      untimed: group.untimed,
      failures: group.failures,
      transitions: group.transitions,
      workdirs: group.workdirs,
      primaryWorkdir: group.primaryWorkdir,
    }))
  return {
    metrics: {
      records: rows.length,
      // The grouping key is the exact command text, so distinct commands and
      // groups are the same measured number (kept as two keys by contract).
      distinctCommands: aggregates.length,
      groups: aggregates.length,
      totalDurationMs,
      untimed,
      failures,
      errors,
      retries,
      retryTransitions,
      sleepMs,
      sleepRecords,
      sleepShare: totalDurationMs > 0 ? sleepMs / totalDurationMs : null,
    },
    top,
  }
}

/** Baseline delta fields: a number when both sides carry it, null when the
 * baseline lacks the field (rendered as "baseline field absent"). */
export type DigestDelta = {
  records: number | null
  groups: number | null
  totalDurationMs: number | null
  failures: number | null
  retries: number | null
  retryTransitions: number | null
  sleepMs: number | null
  top: { command: string; count: number | null; durationMs: number | null }[]
}

export type DigestBaseline = { path: string; delta: DigestDelta }

const numAt = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null

/** Read a previous digest file. Null means unreadable (an I/O failure); the
 * caller distinguishes that from malformed JSON. */
export const readDigestBaselineFile = async (path: string): Promise<string | null> => {
  try {
    return await readFile(path, "utf8")
  } catch {
    return null
  }
}

/** Parse a baseline digest; null when it is not a JSON object. Fields are
 * read leniently on purpose so an older digest yields "absent", not zeros. */
export const parseDigestBaseline = (text: string): Record<string, unknown> | null => {
  try {
    const record = asRecord(JSON.parse(text) as unknown)
    if (record !== null && "schema" in record && record.schema !== DIGEST_SCHEMA) return null
    return record
  } catch {
    return null
  }
}

export const digestDelta = (current: Digest, baseline: Record<string, unknown>): DigestDelta => {
  const metrics = asRecord(baseline.metrics)
  const diff = (key: keyof DigestMetrics): number | null => {
    const base = metrics === null ? null : numAt(metrics[key])
    const now = current.metrics[key]
    return base === null || typeof now !== "number" ? null : now - base
  }
  const baseTop = Array.isArray(baseline.top)
    ? baseline.top.map((entry) => asRecord(entry)).filter((entry): entry is Record<string, unknown> => entry !== null)
    : []
  const top = current.top.map((entry) => {
    const match = baseTop.find((candidate) => candidate.command === entry.command)
    const baseCount = match ? numAt(match.count) : null
    const baseDuration = match ? numAt(match.durationMs) : null
    return {
      command: entry.command,
      count: baseCount === null ? null : entry.count - baseCount,
      durationMs: baseDuration === null ? null : entry.durationMs - baseDuration,
    }
  })
  return {
    records: diff("records"),
    groups: diff("groups"),
    totalDurationMs: diff("totalDurationMs"),
    failures: diff("failures"),
    retries: diff("retries"),
    retryTransitions: diff("retryTransitions"),
    sleepMs: diff("sleepMs"),
    top,
  }
}

const windowLabel = (window: SinceWindow | null): string => (window === null ? "window: all" : windowNotice(window))

const percent = (value: number | null): string => (value === null ? "no recorded time" : `${(value * 100).toFixed(1)}%`)

export const formatDigest = (digest: Digest, window: SinceWindow | null, store: string, baseline: DigestBaseline | null = null): string => {
  const m = digest.metrics
  const lines = [
    `digest: ${m.records} records, ${m.groups} groups · ${windowLabel(window)}`,
    `time: ${formatDuration(m.totalDurationMs)} recorded across ${m.records - m.untimed} records (${m.untimed} untimed)`,
    `failures: ${m.failures} · errors ${m.errors}`,
    `retries: ${m.retries} groups, ${m.retryTransitions} transitions`,
    `sleep: ${formatDuration(m.sleepMs)} in ${m.sleepRecords} records (${percent(m.sleepShare)} of recorded time)`,
  ]
  if (digest.top.length === 0) {
    lines.push(`no command groups ${storeWindow(store, window)}`)
  } else {
    lines.push(`top ${digest.top.length} by recorded time:`)
    for (const entry of digest.top) lines.push(...formatGroupBlock(entry))
  }
  if (baseline !== null) {
    lines.push(`baseline: ${baseline.path}`)
    lines.push(`  records: ${signed(m.records, baseline.delta.records)}`)
    lines.push(`  groups: ${signed(m.groups, baseline.delta.groups)}`)
    lines.push(`  total time: ${signedDuration(m.totalDurationMs, baseline.delta.totalDurationMs)}`)
    lines.push(`  failures: ${signed(m.failures, baseline.delta.failures)}`)
    lines.push(`  retries: ${signed(m.retries, baseline.delta.retries)}`)
    lines.push(`  transitions: ${signed(m.retryTransitions, baseline.delta.retryTransitions)}`)
    lines.push(`  sleep: ${signedDuration(m.sleepMs, baseline.delta.sleepMs)}`)
    if (baseline.delta.top.length > 0) {
      lines.push("  top:")
      for (const entry of baseline.delta.top) {
        const count = entry.count === null ? "baseline field absent" : deltaText(entry.count)
        const duration = entry.durationMs === null ? "baseline field absent" : deltaDurationText(entry.durationMs)
        const counts = entry.count === null && entry.durationMs === null ? "" : `count ${count}, duration ${duration}`
        lines.push(`    ${entry.command}: ${counts || "baseline field absent (count and duration)"}`)
      }
    }
  }
  return lines.join("\n")
}

/** `current (+delta)`; a null delta states the absence instead of a 0. */
const signed = (current: number, delta: number | null): string =>
  delta === null ? `${current} (baseline field absent)` : `${current} (${deltaText(delta)})`

const deltaText = (delta: number): string => (delta >= 0 ? `+${delta}` : `${delta}`)

const deltaDurationText = (delta: number): string =>
  `${delta >= 0 ? "+" : "-"}${formatDuration(Math.abs(delta))}`

const signedDuration = (current: number, delta: number | null): string =>
  delta === null ? `${formatDuration(current)} (baseline field absent)` : `${formatDuration(current)} (${deltaDurationText(delta)})`

/** `--json` envelope: schema, generation time, window/dir echo, metrics, top,
 * and (with --baseline) the delta. Nothing else on stdout. */
export const toDigestJson = (
  digest: Digest,
  options: { window: SinceWindow | null; dir: string | null; generatedAt: string; baseline?: DigestBaseline | null },
): Record<string, unknown> => {
  const payload: Record<string, unknown> = {
    schema: DIGEST_SCHEMA,
    generatedAt: options.generatedAt,
    window: options.window,
    dir: options.dir === null ? null : maskText(options.dir),
    metrics: digest.metrics,
    top: digest.top,
  }
  if (options.baseline) payload.baseline = options.baseline
  return payload
}

/** Baseline path echoed in output: masked like every rendered path. */
export const baselineLabel = (path: string): string => maskText(path)

