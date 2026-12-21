/** ow stats: DB-only day/model/agent aggregates over assistant messages.
 * One scan of session_message (type=assistant, optional --since window on
 * time_created and optional --dir session_v2.directory prefix filter);
 * model/agent come from the message data itself (per-request
 * attribution, no session_v2 join). Token sums cover tokened rows only
 * (rows with a $.tokens.input); requests counts every assistant row in the
 * window. Rows without a model/agent contribute to the day totals only. */

import { readFile } from "node:fs/promises"

import { Database } from "bun:sqlite"

export const STATS_SCHEMA = 1

import { DEFAULT_DB_PATH, maskText, type SinceWindow } from "./join"

/** Per-request latency medians (ms) over assistant messages carrying
 * $.time.*; a metric is null when no row in the bucket carried it. */
export type StatsLatency = {
  requests: number
  ttftMsMed: number | null
  ttftMsP90: number | null
  streamMsMed: number | null
  totalMsMed: number | null
}

export type StatsBucket = {
  requests: number
  promptTokens: number
  cacheRead: number
  cacheWrite: number
  cacheHitRate: number | null
  cost: number | null
  outputTokens: number
  /** Assistant rows carrying a numeric $.cost. */
  costKnownRequests: number
  /** Of those, rows whose cost is exactly 0 (provider reports no price). */
  costZeroRequests: number
  /** Compaction messages in the window (day/total; byModel when the
   * compaction carries a model; byAgent stays 0: compactions carry no agent). */
  compactions: number
  latency: StatsLatency
}

export type StatsRow = StatsBucket & {
  date: string
  byModel: Record<string, StatsBucket>
  byAgent: Record<string, StatsBucket>
}

type Acc = {
  requests: number
  promptTokens: number
  cacheRead: number
  cacheWrite: number
  costSum: number
  costSeen: boolean
  outputTokens: number
  costKnownRequests: number
  costZeroRequests: number
  compactions: number
  latencyRequests: number
  ttftSamples: number[]
  streamSamples: number[]
  totalSamples: number[]
}

const newAcc = (): Acc => ({ requests: 0, promptTokens: 0, cacheRead: 0, cacheWrite: 0, costSum: 0, costSeen: false, outputTokens: 0, costKnownRequests: 0, costZeroRequests: 0, compactions: 0, latencyRequests: 0, ttftSamples: [], streamSamples: [], totalSamples: [] })

const round4 = (value: number): number => Number(value.toFixed(4))

const medianOf = (xs: number[]): number | null => {
  if (xs.length === 0) return null
  const sorted = [...xs].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

const p90Of = (xs: number[]): number | null => {
  if (xs.length === 0) return null
  const sorted = [...xs].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.ceil(0.9 * sorted.length) - 1)]
}

const finish = (acc: Acc): StatsBucket => ({
  requests: acc.requests,
  promptTokens: acc.promptTokens,
  cacheRead: acc.cacheRead,
  cacheWrite: acc.cacheWrite,
  cacheHitRate: acc.promptTokens > 0 ? round4(acc.cacheRead / acc.promptTokens) : null,
  cost: acc.costSeen ? acc.costSum : null,
  outputTokens: acc.outputTokens,
  costKnownRequests: acc.costKnownRequests,
  costZeroRequests: acc.costZeroRequests,
  compactions: acc.compactions,
  latency: {
    requests: acc.latencyRequests,
    ttftMsMed: medianOf(acc.ttftSamples),
    ttftMsP90: p90Of(acc.ttftSamples),
    streamMsMed: medianOf(acc.streamSamples),
    totalMsMed: medianOf(acc.totalSamples),
  },
})

const numOr = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null)

export type StatsResult =
  | { ok: true; rows: StatsRow[]; totals: StatsBucket; byModelTotals: Record<string, StatsBucket> }
  | { ok: false; reason: string | null }

export const statsOf = (options: { dbPath?: string; sinceMs?: number | null; now?: number; dir?: string } = {}): StatsResult => {
  let db: InstanceType<typeof Database>
  try {
    db = new Database(options.dbPath ?? DEFAULT_DB_PATH, { readonly: true })
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
  try {
    const now = options.now ?? Date.now()
    const cutoff = options.sinceMs ? now - options.sinceMs : null
    const dir = options.dir !== undefined ? options.dir : null
    const filters = ["type = 'assistant'"]
    const args: (number | string)[] = []
    if (cutoff !== null) { filters.push("time_created >= ?"); args.push(cutoff) }
    if (dir !== null) { filters.push("session_id IN (SELECT id FROM session_v2 WHERE substr(directory, 1, ?) = ?)"); args.push(dir.length, dir) }
    const where = "WHERE " + filters.join(" AND ")
    const sql = "SELECT time_created AS t, json_extract(data,'$.tokens.input') AS tin, json_extract(data,'$.tokens.output') AS tout, COALESCE(json_extract(data,'$.tokens.cache.read'), json_extract(data,'$.tokens.cacheRead'), 0) AS tread, COALESCE(json_extract(data,'$.tokens.cache.write'), json_extract(data,'$.tokens.cacheWrite'), 0) AS twrite, json_extract(data,'$.cost') AS mcost, json_extract(data,'$.model.id') AS modelId, json_extract(data,'$.agent') AS magent, json_extract(data,'$.time.created') AS tcCreated, json_extract(data,'$.time.firstToken') AS tcFirst, json_extract(data,'$.time.streamed') AS tcStreamed, json_extract(data,'$.time.completed') AS tcCompleted FROM session_message " + where + " ORDER BY time_created ASC"
    const rows = db.query(sql).all(...args) as { t: unknown; tin: unknown; tout: unknown; tread: unknown; twrite: unknown; mcost: unknown; modelId: unknown; magent: unknown; tcCreated: unknown; tcFirst: unknown; tcStreamed: unknown; tcCompleted: unknown }[]
    const days = new Map<string, { acc: Acc; byModel: Map<string, Acc>; byAgent: Map<string, Acc> }>()
    const totalsAcc = newAcc()
    const globalByModel = new Map<string, Acc>()
    const addTo = (acc: Acc, tin: number | null, tread: number, twrite: number, tout: number | null, mcost: number | null): void => {
      acc.requests += 1
      if (tin !== null) {
        acc.promptTokens += tin + tread + twrite
        acc.cacheRead += tread
        acc.cacheWrite += twrite
        acc.outputTokens += tout ?? 0
      }
      if (mcost !== null) { acc.costSum += mcost; acc.costSeen = true; acc.costKnownRequests += 1; if (mcost === 0) acc.costZeroRequests += 1 }
    }
    for (const row of rows) {
      const t = numOr(row.t)
      if (t === null) continue
      const date = new Date(t).toISOString().slice(0, 10)
      const day = days.get(date) ?? { acc: newAcc(), byModel: new Map<string, Acc>(), byAgent: new Map<string, Acc>() }
      days.set(date, day)
      const tin = numOr(row.tin)
      const tread = numOr(row.tread) ?? 0
      const twrite = numOr(row.twrite) ?? 0
      const tout = numOr(row.tout)
      const mcost = numOr(row.mcost)
      const spanOf = (from: unknown, to: unknown): number | null => { const a = numOr(from); const b = numOr(to); return a !== null && b !== null && b - a >= 0 ? b - a : null }
      const ttft = spanOf(row.tcCreated, row.tcFirst)
      const streamEnd = numOr(row.tcStreamed) ?? numOr(row.tcCompleted)
      const firstTok = numOr(row.tcFirst)
      const streamSpan = firstTok !== null && streamEnd !== null && streamEnd - firstTok >= 0 ? streamEnd - firstTok : null
      const totalSpan = spanOf(row.tcCreated, row.tcCompleted)
      const feed = (acc: Acc): void => {
        addTo(acc, tin, tread, twrite, tout, mcost)
        let anyLatency = false
        if (ttft !== null) { acc.ttftSamples.push(ttft); anyLatency = true }
        if (streamSpan !== null) { acc.streamSamples.push(streamSpan); anyLatency = true }
        if (totalSpan !== null) { acc.totalSamples.push(totalSpan); anyLatency = true }
        if (anyLatency) acc.latencyRequests += 1
      }
      feed(day.acc)
      feed(totalsAcc)
      if (typeof row.modelId === "string" && row.modelId) {
        const key = maskText(row.modelId)
        const acc = day.byModel.get(key) ?? newAcc()
        day.byModel.set(key, acc)
        feed(acc)
        const gacc = globalByModel.get(key) ?? newAcc()
        globalByModel.set(key, gacc)
        feed(gacc)
      }
      if (typeof row.magent === "string" && row.magent) {
        const key = maskText(row.magent)
        const acc = day.byAgent.get(key) ?? newAcc()
        day.byAgent.set(key, acc)
        feed(acc)
      }
    }
    // Compactions: one light scan (type=compaction in the same window); = (a: [string, Acc], b: [string, Acc]): number => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)
    // day attribution by time_created, model attribution when carried.
    try {
      const cParts = ["type = 'compaction'"]
      if (cutoff !== null) cParts.push("time_created >= ?")
      if (dir !== null) cParts.push("session_id IN (SELECT id FROM session_v2 WHERE substr(directory, 1, ?) = ?)")
      const cWhere = "WHERE " + cParts.join(" AND ")
      const cRows = db.query("SELECT time_created AS t, json_extract(data,'$.model.id') AS modelId, json_extract(data,'$.agent') AS magent FROM session_message " + cWhere).all(...args) as { t: unknown; modelId: unknown; magent: unknown }[]
      for (const row of cRows) {
        const t = numOr(row.t)
        if (t === null) continue
        const date = new Date(t).toISOString().slice(0, 10)
        const day = days.get(date) ?? { acc: newAcc(), byModel: new Map<string, Acc>(), byAgent: new Map<string, Acc>() }
        days.set(date, day)
        day.acc.compactions += 1
        totalsAcc.compactions += 1
        if (typeof row.modelId === "string" && row.modelId) {
          const key = maskText(row.modelId)
          const bacc = day.byModel.get(key) ?? newAcc()
          day.byModel.set(key, bacc)
          bacc.compactions += 1
          const gacc = globalByModel.get(key) ?? newAcc()
          globalByModel.set(key, gacc)
          gacc.compactions += 1
        }
        if (typeof row.magent === "string" && row.magent) {
          const key = maskText(row.magent)
          const bacc = day.byAgent.get(key) ?? newAcc()
          day.byAgent.set(key, bacc)
          bacc.compactions += 1
        }
      }
    } catch {
      // compaction scan is best-effort; the assistant scan above already proved the table
    }
    const byKey = (a: [string, Acc], b: [string, Acc]): number => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)
    const outRows: StatsRow[] = [...days.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([date, day]) => ({
      date,
      ...finish(day.acc),
      byModel: Object.fromEntries([...day.byModel.entries()].sort(byKey).map(([k, acc]) => [k, finish(acc)])),
      byAgent: Object.fromEntries([...day.byAgent.entries()].sort(byKey).map(([k, acc]) => [k, finish(acc)])),
    }))
    const byModelTotals: Record<string, StatsBucket> = Object.fromEntries([...globalByModel.entries()].sort(byKey).map(([k, acc]) => [k, finish(acc)]))
    return { ok: true, rows: outRows, totals: finish(totalsAcc), byModelTotals }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  } finally {
    db.close()
  }
}

export type StatsDeltaFields = { cost: number | null; cacheHitRate: number | null; requests: number | null; ttftMsMed: number | null }
export type StatsDelta = { totals: StatsDeltaFields; byModel: ({ model: string } & StatsDeltaFields)[] }
export type StatsBaseline = { path: string; delta: StatsDelta }

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null

const numAt = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null)

/** Read a previous stats --json file. Null means unreadable (I/O failure);
 * the caller distinguishes that from malformed/schema-mismatched JSON. */
export const readStatsBaselineFile = async (path: string): Promise<string | null> => {
  try {
    return await readFile(path, "utf8")
  } catch {
    return null
  }
}

/** Parse a baseline stats object; null when it is not a JSON object or its
 * schema is present and mismatched. Fields are read leniently so an older
 * snapshot yields absent deltas, not zeros. */
export const parseStatsBaseline = (text: string): Record<string, unknown> | null => {
  try {
    const record = asRecord(JSON.parse(text) as unknown)
    if (record !== null && "schema" in record && record.schema !== STATS_SCHEMA) return null
    return record
  } catch {
    return null
  }
}

const baselineModelsOf = (baseline: Record<string, unknown>): Map<string, StatsDeltaFields> => {
  const out = new Map<string, StatsDeltaFields>()
  const totalsRec = asRecord(baseline.byModelTotals)
  if (totalsRec !== null) {
    for (const [model, raw] of Object.entries(totalsRec)) {
      const b = asRecord(raw)
      if (!b) continue
      const lat = asRecord(b.latency)
      out.set(model, { cost: numAt(b.cost), cacheHitRate: numAt(b.cacheHitRate), requests: numAt(b.requests), ttftMsMed: lat !== null ? numAt(lat.ttftMsMed) : null })
    }
    return out
  }
  // Older snapshots carry only per-day byModel buckets: cost and requests
  // pool exactly, cacheHitRate pools from cacheRead/promptTokens, and
  // ttftMsMed stays absent (per-day medians cannot be pooled honestly).
  const pooled = new Map<string, { requests: number; cacheRead: number; promptTokens: number; costSum: number; costSeen: boolean }>()
  const rows = Array.isArray(baseline.rows) ? baseline.rows : []
  for (const rawRow of rows) {
    const row = asRecord(rawRow)
    const byM = row !== null ? asRecord(row.byModel) : null
    if (byM === null) continue
    for (const [model, raw] of Object.entries(byM)) {
      const b = asRecord(raw)
      if (!b) continue
      const cur = pooled.get(model) ?? { requests: 0, cacheRead: 0, promptTokens: 0, costSum: 0, costSeen: false }
      cur.requests += numAt(b.requests) ?? 0
      cur.cacheRead += numAt(b.cacheRead) ?? 0
      cur.promptTokens += numAt(b.promptTokens) ?? 0
      const c = numAt(b.cost)
      if (c !== null) { cur.costSum += c; cur.costSeen = true }
      pooled.set(model, cur)
    }
  }
  for (const [model, pooledBucket] of pooled) {
    out.set(model, { cost: pooledBucket.costSeen ? pooledBucket.costSum : null, cacheHitRate: pooledBucket.promptTokens > 0 ? round4(pooledBucket.cacheRead / pooledBucket.promptTokens) : null, requests: pooledBucket.requests, ttftMsMed: null })
  }
  return out
}

const diffFields = (cur: StatsDeltaFields, base: StatsDeltaFields | null): StatsDeltaFields => ({
  cost: cur.cost === null || base === null || base.cost === null ? null : cur.cost - base.cost,
  cacheHitRate: cur.cacheHitRate === null || base === null || base.cacheHitRate === null ? null : round4(cur.cacheHitRate - base.cacheHitRate),
  requests: cur.requests === null || base === null || base.requests === null ? null : cur.requests - base.requests,
  ttftMsMed: cur.ttftMsMed === null || base === null || base.ttftMsMed === null ? null : cur.ttftMsMed - base.ttftMsMed,
})

export const statsBaselineDelta = (current: Extract<StatsResult, { ok: true }>, baseline: Record<string, unknown>): StatsDelta => {
  const totalsRec = asRecord(baseline.totals)
  const totalsLat = totalsRec !== null ? asRecord(totalsRec.latency) : null
  const baseTotals: StatsDeltaFields | null = totalsRec === null ? null : {
    cost: numAt(totalsRec.cost),
    cacheHitRate: numAt(totalsRec.cacheHitRate),
    requests: numAt(totalsRec.requests),
    ttftMsMed: totalsLat !== null ? numAt(totalsLat.ttftMsMed) : null,
  }
  const totals = diffFields({ cost: current.totals.cost, cacheHitRate: current.totals.cacheHitRate, requests: current.totals.requests, ttftMsMed: current.totals.latency.ttftMsMed }, baseTotals)
  const baseModels = baselineModelsOf(baseline)
  const byModel = Object.entries(current.byModelTotals).map(([model, bucket]) => ({
    model,
    ...diffFields({ cost: bucket.cost, cacheHitRate: bucket.cacheHitRate, requests: bucket.requests, ttftMsMed: bucket.latency.ttftMsMed }, baseModels.get(model) ?? null),
  }))
  return { totals, byModel }
}

export const toStatsJson = (result: Extract<StatsResult, { ok: true }>, window: SinceWindow | null, baseline: StatsBaseline | null = null, dir: string | null = null): Record<string, unknown> => {
  const payload: Record<string, unknown> = {
    schema: STATS_SCHEMA,
    window,
    dir: dir === null ? null : maskText(dir),
    rows: result.rows,
    totals: result.totals,
    byModelTotals: result.byModelTotals,
  }
  if (baseline !== null) payload.baseline = baseline
  return payload
}

const pctText = (value: number | null): string => (value === null ? "n/a" : `${(value * 100).toFixed(1)}%`)
const costText = (value: number | null): string => (value === null ? "n/a" : "$" + value.toFixed(4))
const bucketText = (label: string, b: StatsBucket): string => label + ": " + b.requests + " req · prompt " + b.promptTokens + " tok · hit " + pctText(b.cacheHitRate) + " · out " + b.outputTokens + " tok · cost " + costText(b.cost)

export const formatStats = (result: Extract<StatsResult, { ok: true }>, window: SinceWindow | null, baseline: StatsBaseline | null = null, dir: string | null = null): string => {
  const lines: string[] = []
  lines.push((window === null ? "stats: window: all" : `stats: window: --since ${window.since} (cutoff ${window.cutoff})`) + (dir === null ? "" : ` \u00b7 dir: ${maskText(dir)}`))
  if (result.rows.length === 0) lines.push("  no assistant requests in window")
  for (const row of result.rows) lines.push("  " + bucketText(row.date, row))
  const totals = result.totals
  let totalLine = "  " + bucketText("total", totals)
  if (totals.latency.requests > 0 && totals.latency.ttftMsMed !== null) totalLine += " \u00b7 ttft med " + Math.round(totals.latency.ttftMsMed) + "ms"
  if (totals.requests > 0) totalLine += " \u00b7 cost known " + totals.costKnownRequests + "/" + totals.requests + " (zero " + totals.costZeroRequests + ")"
  totalLine += " \u00b7 compactions " + totals.compactions
  lines.push(totalLine)
  if (baseline !== null) {
    const dCost = (v: number | null): string => (v === null ? "absent" : (v >= 0 ? "+$" : "-$") + Math.abs(v).toFixed(4))
    const dRate = (v: number | null): string => (v === null ? "absent" : (v >= 0 ? "+" : "") + (v * 100).toFixed(1) + "%")
    const dNum = (v: number | null): string => (v === null ? "absent" : v >= 0 ? "+" + v : String(v))
    const dMs = (v: number | null): string => (v === null ? "absent" : (v >= 0 ? "+" : "-") + Math.round(Math.abs(v)) + "ms")
    const deltaText = (d: StatsDeltaFields): string => "cost " + dCost(d.cost) + " \u00b7 cache hit " + dRate(d.cacheHitRate) + " \u00b7 requests " + dNum(d.requests) + " \u00b7 ttft med " + dMs(d.ttftMsMed)
    lines.push("baseline: " + baseline.path)
    lines.push("  total: " + deltaText(baseline.delta.totals))
    for (const entry of baseline.delta.byModel) lines.push("  " + entry.model + ": " + deltaText(entry))
  }
  return lines.join("\n")
}
