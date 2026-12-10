/** `ow digest`: one measured window summary plus an optional baseline delta.
 * Pure aggregation over the shared reader (`parseShellLog` in repeats.ts), so
 * the numbers can never drift from `repeats`/`retries`. Every value here is
 * measured; a field the baseline does not carry reads "absent", never 0.
 * Schema policy: if an existing field's meaning changes, DIGEST_SCHEMA is
 * bumped; additive fields need no bump. */

import { readFile } from "node:fs/promises"

import { formatDuration, maskText, storeWindow, windowNotice, type SinceWindow } from "./join"
import { aggregateCommands, byRecordedTime, formatByteSize, formatGroupBlock, type ShellRow } from "./repeats"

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
  /** Sum of non-null outputBytes over sized records (0 when none sized). */
  outputBytes: number
  /** Sum of non-null outputChars over sized records (0 when none sized). */
  outputChars: number
  /** Sum of non-null inputBytes over sized records (0 when none sized). */
  inputBytes: number
  /** Sum of non-null tokensEst (estimate, bytes/4 at the producer). */
  tokensEst: number
  sizedRecords: number
  truncatedRecords: number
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
  outputBytes: number
  outputChars: number
  inputBytes: number
  tokensEst: number
  sizedRuns: number
  truncatedRuns: number
}

export type DigestTopOutputEntry = {
  command: string
  count: number
  outputBytes: number
  outputChars: number
  inputBytes: number
  tokensEst: number
  truncatedRuns: number
}

export type DigestByAgent = {
  agent: string
  records: number
  failures: number
  sizedRecords: number
  outputBytes: number
  outputChars: number
  inputBytes: number
  tokensEst: number
  totalDurationMs: number
}

export type DigestByModel = {
  model: string
  records: number
  failures: number
  sizedRecords: number
  outputBytes: number
  outputChars: number
  inputBytes: number
  tokensEst: number
  totalDurationMs: number
}

/** Store coverage for the digested rows: first/last record timestamps among
 * the rows (null when none carried one), the ring dropped total, and the
 * fraction of rows carrying outputBytes (null when there are no rows). */
export type DigestCoverage = {
  firstTimestamp: string | null
  lastTimestamp: string | null
  droppedRecords: number
  sizedCoverage: number | null
  /** Sized records carrying a model (contribute to byModel sized sums). */
  modelKnownRecords: number
  /** Sized records carrying a truncated flag (known true/false). */
  truncatedKnownRecords: number
}

/** Keys of T whose values are numbers (for baseline-delta arithmetic). */
export type NumericKey<T> = { [K in keyof T]: T[K] extends number ? K : never }[keyof T]

export type Digest = { metrics: DigestMetrics; top: DigestTopEntry[]; topOutput: DigestTopOutputEntry[]; byAgent: DigestByAgent[]; byModel: DigestByModel[]; coverage: DigestCoverage }

/** First word is exactly `sleep` (`sleep 30`, `sleep 0.5`); wrappers such as
 * `timeout 5 sleep 30` are not counted, by the stated rule. */
export const isSleepCommand = (command: string): boolean => /^sleep(?:\s|$)/.test(command.trimStart())

export const digestOf = (rows: ShellRow[], topLimit = DIGEST_TOP_LIMIT, extra: { droppedRecords?: number } = {}): Digest => {
  const aggregates = aggregateCommands(rows)
  let totalDurationMs = 0
  let untimed = 0
  let failures = 0
  let errors = 0
  let retries = 0
  let retryTransitions = 0
  let outputBytes = 0
  let outputChars = 0
  let inputBytes = 0
  let tokensEst = 0
  let sizedRecords = 0
  let truncatedRecords = 0
  for (const group of aggregates) {
    totalDurationMs += group.durationMs
    untimed += group.untimed
    failures += group.failures
    errors += group.errors
    outputBytes += group.outputBytes
    outputChars += group.outputChars
    inputBytes += group.inputBytes
    tokensEst += group.tokensEst
    sizedRecords += group.sizedRuns
    truncatedRecords += group.truncatedRuns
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
      outputBytes: group.outputBytes,
      outputChars: group.outputChars,
      inputBytes: group.inputBytes,
      tokensEst: group.tokensEst,
      sizedRuns: group.sizedRuns,
      truncatedRuns: group.truncatedRuns,
    }))
  const byAgentMap = new Map<string, DigestByAgent>()
  for (const row of rows) {
    const agent = row.agent
    if (agent === null || agent === undefined) continue
    const entry = byAgentMap.get(agent) ?? { agent: maskText(agent), records: 0, failures: 0, sizedRecords: 0, outputBytes: 0, outputChars: 0, inputBytes: 0, tokensEst: 0, totalDurationMs: 0 }
    entry.records += 1
    if (row.exitCode !== null && row.exitCode !== 0) entry.failures += 1
    if (row.outputBytes != null) { entry.sizedRecords += 1; entry.outputBytes += row.outputBytes }
    if (row.outputChars != null) entry.outputChars += row.outputChars
    if (row.inputBytes != null) entry.inputBytes += row.inputBytes
    if (row.tokensEst != null) entry.tokensEst += row.tokensEst
    if (row.durationMs !== null) entry.totalDurationMs += row.durationMs
    byAgentMap.set(agent, entry)
  }
  const byAgent: DigestByAgent[] = [...byAgentMap.values()].sort((a, b) => b.records - a.records || b.totalDurationMs - a.totalDurationMs || (a.agent < b.agent ? -1 : a.agent > b.agent ? 1 : 0))
  const byModelMap = new Map<string, DigestByModel>()
  for (const row of rows) {
    const model = row.model
    if (model === null || model === undefined) continue
    const entry = byModelMap.get(model) ?? { model: maskText(model), records: 0, failures: 0, sizedRecords: 0, outputBytes: 0, outputChars: 0, inputBytes: 0, tokensEst: 0, totalDurationMs: 0 }
    entry.records += 1
    if (row.exitCode !== null && row.exitCode !== 0) entry.failures += 1
    if (row.outputBytes != null) { entry.sizedRecords += 1; entry.outputBytes += row.outputBytes }
    if (row.outputChars != null) entry.outputChars += row.outputChars
    if (row.inputBytes != null) entry.inputBytes += row.inputBytes
    if (row.tokensEst != null) entry.tokensEst += row.tokensEst
    if (row.durationMs !== null) entry.totalDurationMs += row.durationMs
    byModelMap.set(model, entry)
  }
  const byModel: DigestByModel[] = [...byModelMap.values()].sort((a, b) => b.records - a.records || b.totalDurationMs - a.totalDurationMs || (a.model < b.model ? -1 : a.model > b.model ? 1 : 0))
  const topOutput: DigestTopOutputEntry[] = [...aggregates]
    .filter((group) => group.sizedRuns > 0)
    .sort((a, b) => b.outputBytes - a.outputBytes || b.count - a.count || (a.command < b.command ? -1 : a.command > b.command ? 1 : 0))
    .slice(0, topLimit)
    .map((group): DigestTopOutputEntry => ({
      command: group.command,
      count: group.count,
      outputBytes: group.outputBytes,
      outputChars: group.outputChars,
      inputBytes: group.inputBytes,
      tokensEst: group.tokensEst,
      truncatedRuns: group.truncatedRuns,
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
      outputBytes,
      outputChars,
      inputBytes,
      tokensEst,
      sizedRecords,
      truncatedRecords,
    },
    top,
    topOutput,
    byAgent,
    byModel,
    coverage: {
      firstTimestamp: (() => { let m = Number.POSITIVE_INFINITY; for (const r of rows) if (Number.isFinite(r.at)) m = Math.min(m, r.at); return m === Number.POSITIVE_INFINITY ? null : new Date(m).toISOString() })(),
      lastTimestamp: (() => { let m = Number.NEGATIVE_INFINITY; for (const r of rows) if (Number.isFinite(r.at)) m = Math.max(m, r.at); return m === Number.NEGATIVE_INFINITY ? null : new Date(m).toISOString() })(),
      droppedRecords: extra.droppedRecords ?? 0,
      sizedCoverage: rows.length > 0 ? Number((sizedRecords / rows.length).toFixed(4)) : null,
      modelKnownRecords: rows.reduce((sum, row) => sum + (row.outputBytes != null && row.model !== null ? 1 : 0), 0),
      truncatedKnownRecords: rows.reduce((sum, row) => sum + (row.outputBytes != null && row.truncated !== null ? 1 : 0), 0),
    },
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
  outputBytes: number | null
  outputChars: number | null
  inputBytes: number | null
  tokensEst: number | null
  sizedRecords: number | null
  truncatedRecords: number | null
  top: { command: string; count: number | null; durationMs: number | null }[]
  topOutput: { command: string; outputBytes: number | null }[]
  byAgent: { agent: string; records: number | null; failures: number | null; sizedRecords: number | null; outputBytes: number | null; outputChars: number | null; inputBytes: number | null; tokensEst: number | null; totalDurationMs: number | null }[]
  byModel: { model: string; records: number | null; failures: number | null; sizedRecords: number | null; outputBytes: number | null; outputChars: number | null; inputBytes: number | null; tokensEst: number | null; totalDurationMs: number | null }[]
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
  const baseTopOutput = Array.isArray(baseline.topOutput)
    ? baseline.topOutput.map((entry) => asRecord(entry)).filter((entry): entry is Record<string, unknown> => entry !== null)
    : []
  const topOutput = current.topOutput.map((entry) => {
    const match = baseTopOutput.find((candidate) => candidate.command === entry.command)
    const baseBytes = match ? numAt(match.outputBytes) : null
    return { command: entry.command, outputBytes: baseBytes === null ? null : entry.outputBytes - baseBytes }
  })
  return {
    records: diff("records"),
    groups: diff("groups"),
    totalDurationMs: diff("totalDurationMs"),
    failures: diff("failures"),
    retries: diff("retries"),
    retryTransitions: diff("retryTransitions"),
    sleepMs: diff("sleepMs"),
    outputBytes: diff("outputBytes"),
    outputChars: diff("outputChars"),
    inputBytes: diff("inputBytes"),
    tokensEst: diff("tokensEst"),
    sizedRecords: diff("sizedRecords"),
    truncatedRecords: diff("truncatedRecords"),
    top,
    topOutput,
    byAgent: (() => {
      const baseList = Array.isArray(baseline.byAgent) ? baseline.byAgent.map((e) => asRecord(e)).filter((e): e is Record<string, unknown> => e !== null) : []
      return current.byAgent.map((entry) => {
        const match = baseList.find((c) => c.agent === entry.agent)
        const d = (key: NumericKey<DigestByAgent>): number | null => { const v = match ? numAt(match[key]) : null; return v === null ? null : entry[key] - v }
        return { agent: entry.agent, records: d("records"), failures: d("failures"), sizedRecords: d("sizedRecords"), outputBytes: d("outputBytes"), outputChars: d("outputChars"), inputBytes: d("inputBytes"), tokensEst: d("tokensEst"), totalDurationMs: d("totalDurationMs") }
      })
    })(),
    byModel: (() => {
      const baseList = Array.isArray(baseline.byModel) ? baseline.byModel.map((e) => asRecord(e)).filter((e): e is Record<string, unknown> => e !== null) : []
      return current.byModel.map((entry) => {
        const match = baseList.find((c) => c.model === entry.model)
        const d = (key: NumericKey<DigestByModel>): number | null => { const v = match ? numAt(match[key]) : null; return v === null ? null : entry[key] - v }
        return { model: entry.model, records: d("records"), failures: d("failures"), sizedRecords: d("sizedRecords"), outputBytes: d("outputBytes"), outputChars: d("outputChars"), inputBytes: d("inputBytes"), tokensEst: d("tokensEst"), totalDurationMs: d("totalDurationMs") }
      })
    })(),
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
  const cov = digest.coverage
  const sizedText = m.records > 0 ? `${m.sizedRecords}/${m.records}` : "n/a"
  const truncatedKnownText = m.sizedRecords > 0 ? `${cov.truncatedKnownRecords}/${m.sizedRecords}` : "n/a"
  const modelKnownText = m.records > 0 ? `${cov.modelKnownRecords}/${m.records}` : "n/a"
  lines.push(`coverage: sized ${sizedText} · truncated-known ${truncatedKnownText} · model-known ${modelKnownText} · dropped ${cov.droppedRecords}`)
  if (m.sizedRecords > 0) {
    lines.push(`output: ~${m.tokensEst} tok (${formatByteSize(m.outputBytes)}) across ${m.sizedRecords} sized records (${m.truncatedRecords} truncated)`)
  }
  if (digest.byAgent.length > 0) {
    const agentKnown = digest.byAgent.reduce((sum, entry) => sum + entry.records, 0)
    lines.push(`agents: (agent-known ${m.records > 0 ? `${agentKnown}/${m.records}` : "n/a"})`)
    for (const entry of digest.byAgent) {
      const size = entry.sizedRecords > 0 ? ` · ~${entry.tokensEst} tok (${formatByteSize(entry.outputBytes)})` : ""
      lines.push(`  ${entry.agent}: ${entry.records} records, fail ${entry.failures}, ${entry.totalDurationMs > 0 ? formatDuration(entry.totalDurationMs) : "untimed"}${size}`)
    }
  }
  if (digest.byModel.length > 0) {
    lines.push(`models: (model-known ${modelKnownText})`)
    for (const entry of digest.byModel) {
      const size = entry.sizedRecords > 0 ? ` · ~${entry.tokensEst} tok (${formatByteSize(entry.outputBytes)})` : ""
      lines.push(`  ${entry.model}: ${entry.records} records, fail ${entry.failures}, ${entry.totalDurationMs > 0 ? formatDuration(entry.totalDurationMs) : "untimed"}${size}`)
    }
  }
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
    lines.push(`  output bytes: ${signed(m.outputBytes, baseline.delta.outputBytes)}`)
    lines.push(`  output est tokens: ${signed(m.tokensEst, baseline.delta.tokensEst)}`)
    if (baseline.delta.topOutput.length > 0) {
      lines.push("  top output:")
      for (const entry of baseline.delta.topOutput) {
        lines.push(`    ${entry.command}: ${entry.outputBytes === null ? "baseline field absent" : deltaText(entry.outputBytes) + " bytes"}`)
      }
    }
    if (baseline.delta.byAgent.length > 0) {
      lines.push("  agents:")
      for (const entry of baseline.delta.byAgent) {
        lines.push(`    ${entry.agent}: ${entry.records === null ? "baseline field absent" : deltaText(entry.records) + " records"}`)
      }
    }
    if (baseline.delta.byModel.length > 0) {
      lines.push("  models:")
      for (const entry of baseline.delta.byModel) {
        lines.push(`    ${entry.model}: ${entry.records === null ? "baseline field absent" : deltaText(entry.records) + " records"}`)
      }
    }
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
    topOutput: digest.topOutput,
    byAgent: digest.byAgent,
    byModel: digest.byModel,
    coverage: digest.coverage,
  }
  if (options.baseline) payload.baseline = options.baseline
  return payload
}

/** Baseline path echoed in output: masked like every rendered path. */
export const baselineLabel = (path: string): string => maskText(path)

