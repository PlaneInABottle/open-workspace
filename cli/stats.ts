/** ow stats: DB-only day/model/agent aggregates over assistant messages.
 * One scan of session_message (type=assistant, optional --since window on
 * time_created); model/agent come from the message data itself (per-request
 * attribution, no session_v2 join). Token sums cover tokened rows only
 * (rows with a $.tokens.input); requests counts every assistant row in the
 * window. Rows without a model/agent contribute to the day totals only. */

import { Database } from "bun:sqlite"

import { DEFAULT_DB_PATH, maskText, type SinceWindow } from "./join"

export type StatsBucket = {
  requests: number
  promptTokens: number
  cacheRead: number
  cacheWrite: number
  cacheHitRate: number | null
  cost: number | null
  outputTokens: number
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
}

const newAcc = (): Acc => ({ requests: 0, promptTokens: 0, cacheRead: 0, cacheWrite: 0, costSum: 0, costSeen: false, outputTokens: 0 })

const round4 = (value: number): number => Number(value.toFixed(4))

const finish = (acc: Acc): StatsBucket => ({
  requests: acc.requests,
  promptTokens: acc.promptTokens,
  cacheRead: acc.cacheRead,
  cacheWrite: acc.cacheWrite,
  cacheHitRate: acc.promptTokens > 0 ? round4(acc.cacheRead / acc.promptTokens) : null,
  cost: acc.costSeen ? acc.costSum : null,
  outputTokens: acc.outputTokens,
})

const numOr = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null)

export type StatsResult =
  | { ok: true; rows: StatsRow[]; totals: StatsBucket }
  | { ok: false; reason: string | null }

export const statsOf = (options: { dbPath?: string; sinceMs?: number | null; now?: number } = {}): StatsResult => {
  let db: InstanceType<typeof Database>
  try {
    db = new Database(options.dbPath ?? DEFAULT_DB_PATH, { readonly: true })
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
  try {
    const now = options.now ?? Date.now()
    const cutoff = options.sinceMs ? now - options.sinceMs : null
    const where = cutoff !== null ? "WHERE type = 'assistant' AND time_created >= ?" : "WHERE type = 'assistant'"
    const args = cutoff !== null ? [cutoff] : []
    const sql = "SELECT time_created AS t, json_extract(data,'$.tokens.input') AS tin, json_extract(data,'$.tokens.output') AS tout, COALESCE(json_extract(data,'$.tokens.cache.read'), json_extract(data,'$.tokens.cacheRead'), 0) AS tread, COALESCE(json_extract(data,'$.tokens.cache.write'), json_extract(data,'$.tokens.cacheWrite'), 0) AS twrite, json_extract(data,'$.cost') AS mcost, json_extract(data,'$.model.id') AS modelId, json_extract(data,'$.agent') AS magent FROM session_message " + where + " ORDER BY time_created ASC"
    const rows = db.query(sql).all(...args) as { t: unknown; tin: unknown; tout: unknown; tread: unknown; twrite: unknown; mcost: unknown; modelId: unknown; magent: unknown }[]
    const days = new Map<string, { acc: Acc; byModel: Map<string, Acc>; byAgent: Map<string, Acc> }>()
    const totalsAcc = newAcc()
    const addTo = (acc: Acc, tin: number | null, tread: number, twrite: number, tout: number | null, mcost: number | null): void => {
      acc.requests += 1
      if (tin !== null) {
        acc.promptTokens += tin + tread + twrite
        acc.cacheRead += tread
        acc.cacheWrite += twrite
        acc.outputTokens += tout ?? 0
      }
      if (mcost !== null) { acc.costSum += mcost; acc.costSeen = true }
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
      addTo(day.acc, tin, tread, twrite, tout, mcost)
      addTo(totalsAcc, tin, tread, twrite, tout, mcost)
      if (typeof row.modelId === "string" && row.modelId) {
        const key = maskText(row.modelId)
        const acc = day.byModel.get(key) ?? newAcc()
        day.byModel.set(key, acc)
        addTo(acc, tin, tread, twrite, tout, mcost)
      }
      if (typeof row.magent === "string" && row.magent) {
        const key = maskText(row.magent)
        const acc = day.byAgent.get(key) ?? newAcc()
        day.byAgent.set(key, acc)
        addTo(acc, tin, tread, twrite, tout, mcost)
      }
    }
    const byKey = (a: [string, Acc], b: [string, Acc]): number => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)
    const outRows: StatsRow[] = [...days.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([date, day]) => ({
      date,
      ...finish(day.acc),
      byModel: Object.fromEntries([...day.byModel.entries()].sort(byKey).map(([k, acc]) => [k, finish(acc)])),
      byAgent: Object.fromEntries([...day.byAgent.entries()].sort(byKey).map(([k, acc]) => [k, finish(acc)])),
    }))
    return { ok: true, rows: outRows, totals: finish(totalsAcc) }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  } finally {
    db.close()
  }
}

export const toStatsJson = (result: Extract<StatsResult, { ok: true }>, window: SinceWindow | null): Record<string, unknown> => ({
  schema: 1,
  window,
  rows: result.rows,
  totals: result.totals,
})

const pctText = (value: number | null): string => (value === null ? "n/a" : `${(value * 100).toFixed(1)}%`)
const costText = (value: number | null): string => (value === null ? "n/a" : "$" + value.toFixed(4))
const bucketText = (label: string, b: StatsBucket): string => label + ": " + b.requests + " req · prompt " + b.promptTokens + " tok · hit " + pctText(b.cacheHitRate) + " · out " + b.outputTokens + " tok · cost " + costText(b.cost)

export const formatStats = (result: Extract<StatsResult, { ok: true }>, window: SinceWindow | null): string => {
  const lines: string[] = []
  lines.push(window === null ? "stats: window: all" : `stats: window: --since ${window.since} (cutoff ${window.cutoff})`)
  if (result.rows.length === 0) lines.push("  no assistant requests in window")
  for (const row of result.rows) lines.push("  " + bucketText(row.date, row))
  lines.push("  " + bucketText("total", result.totals))
  return lines.join("\n")
}
