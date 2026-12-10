
/** ow context: per-request context growth from the intent DB only.
 * Composition bytes are UTF-8 byte lengths of the stored text fields
 * (sqlite length(cast(x as blob))); chars alongside is the sqlite length()
 * character count. Parts use $.text (tool bytes are state.output plus
 * state.content texts). Encoded reasoning blobs under $.native when $.text
 * is empty are reported separately as reasoningNative and excluded from
 * composition totals and shares.
 * Level tokens are real prompt tokens (input+cache.read+cache.write, Q1);
 * composition and level are separate measures and never mixed. */

import { createHash } from "node:crypto"

import { Database } from "bun:sqlite"

import { DEFAULT_DB_PATH, maskText, promptOf, cacheHitRateOf } from "./join"

export const DEFAULT_LEVELS = [50_000, 100_000, 150_000, 200_000, 300_000, 400_000]

export const CATEGORIES = ["user", "system", "skill", "synthetic", "compaction", "tool", "reasoning", "text", "other"] as const
export type Category = (typeof CATEGORIES)[number]

export type CompositionEntry = {
  category: Category
  /** UTF-8 byte length of the composed text in this category. */
  bytes: number
  /** Character count (sqlite length()) of the same text. */
  chars: number
  share: number
  byTool?: { tool: string; bytes: number; chars: number; share: number }[]
}

export type LevelSnapshot = { seq: number | null; levelTokens: number | null; composition: CompositionEntry[] }

export type CompactionInfo = {
  seq: number
  at: string | null
  reason: string | null
  keepSeq: number | null
  summaryBytes: number
  before: LevelSnapshot
  after: LevelSnapshot
  deltaTokens: number | null
  /** (before-after)/before*100 on prompt levels; null when before is not >0 or after is unknown. */
  reductionPct: number | null
  /** reductionPct >= 50 (false when reductionPct is null). */
  effective: boolean
}

export type Crossing = {
  threshold: number
  seq: number | null
  requestsToReach: number | null
  levelTokens: number | null
  composition: CompositionEntry[]
}

export type Band = {
  from: number
  to: number | null
  requests: number
  avgCacheHitRate: number | null
  avgPromptTokens: number | null
}

export type SeriesPoint = {
  seq: number
  at: string | null
  promptTokens: number
  cacheHitRate: number | null
  outputTokens: number | null
  reasoningTokens: number | null
  /** Per-request $.cost when the message carries one; null otherwise. */
  cost: number | null
  /** Per-request cache-write tokens. */
  cacheWrite: number | null
}

export type ToolOutputTotal = { tool: string; bytes: number; runs: number }

export type SessionAnalysis = {
  sessionID: string
  agent: string | null
  models: string[]
  totals: {
    assistantRequests: number
    promptTokens: number
    outputTokens: number
    reasoningTokens: number
    cacheRead: number
    cacheWrite: number
    cost: number | null
    cacheHitRate: number | null
  }
  active: { fromSeq: number; levelTokens: number | null; composition: CompositionEntry[] }
  compactions: CompactionInfo[]
  crossings: Crossing[]
  bands: Band[]
  series?: SeriesPoint[]
  notes: string[]
  warnings: string[]
  /** session_v2 parent/fork links (graph readiness); null when absent. */
  parentId: string | null
  forkSessionId: string | null
  /** Encoded reasoning blobs excluded from composition (see notes). */
  reasoningNative: { bytes: number; chars: number; parts: number }
  /** Synthetic-message template buckets by first-80-char hash (text never emitted). */
  syntheticPrefixes: { hash: string; count: number; bytes: number }[]
  /** Internal (compare only; not serialized by toContextJson). */
  toolOutput: ToolOutputTotal[]
  /** Internal (compare only): sha256 hex of the first user message text. */
  firstUserSha256: string | null
}

/** Level thresholds from --levels ("50k,200k", "1m", plain numbers). */
export const parseLevels = (raw: string | undefined): number[] | null => {
  if (raw === undefined) return [...DEFAULT_LEVELS]
  const out: number[] = []
  for (const part of raw.split(",")) {
    const m = part.trim().match(/^(\d+(?:\.\d+)?)([kKmM]?)$/)
    if (!m) return null
    const mult = m[2].toLowerCase() === "k" ? 1_000 : m[2].toLowerCase() === "m" ? 1_000_000 : 1
    const value = Number(m[1]) * mult
    if (!Number.isFinite(value) || value <= 0) return null
    out.push(Math.round(value))
  }
  if (out.length === 0) return null
  return [...new Set(out)].sort((a, b) => a - b)
}

const round4 = (value: number): number => Number(value.toFixed(4))
const isoAt = (value: unknown): string | null =>
  typeof value === "number" && Number.isFinite(value) ? new Date(value).toISOString() : null
const numOr = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null)

type MsgRow = {
  seq: number; type: string; id: string; time_created: unknown
  tin: unknown; tout: unknown; treason: unknown; tread: unknown; twrite: unknown
  textLen: unknown; textBytes: unknown; summaryLen: unknown; summaryBytes: unknown; keepID: unknown; modelId: unknown
  agent: unknown; reason: unknown; mcost: unknown
}

type Entry = { seq: number; category: Category; bytes: number; chars: number; tool?: string }

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 160)

const CATEGORY_ORDER: Category[] = [...CATEGORIES]

export type AnalyzeResult =
  | { ok: true; analysis: SessionAnalysis }
  | { ok: false; kind: "missing" | "unreadable"; reason: string | null }

export const analyzeSessionDetailed = (options: {
  dbPath?: string
  sessionID: string
  levels?: number[]
  series?: boolean
  generatedAt?: string
}): AnalyzeResult => {
  let db: InstanceType<typeof Database>
  try {
    db = new Database(options.dbPath ?? DEFAULT_DB_PATH, { readonly: true })
  } catch (error) {
    return { ok: false, kind: "unreadable", reason: reasonOf(error) }
  }
  try {
    let msgs: MsgRow[]
    try {
      msgs = db.query(`
        SELECT seq, type, id, time_created,
          json_extract(data,'$.tokens.input') AS tin,
          json_extract(data,'$.tokens.output') AS tout,
          json_extract(data,'$.tokens.reasoning') AS treason,
          COALESCE(json_extract(data,'$.tokens.cache.read'), json_extract(data,'$.tokens.cacheRead'), 0) AS tread,
          COALESCE(json_extract(data,'$.tokens.cache.write'), json_extract(data,'$.tokens.cacheWrite'), 0) AS twrite,
          length(json_extract(data,'$.text')) AS textLen,
          length(cast(json_extract(data,'$.text') as blob)) AS textBytes,
          length(json_extract(data,'$.summary')) AS summaryLen,
          length(cast(json_extract(data,'$.summary') as blob)) AS summaryBytes,
          json_extract(data,'$.metadata.keepID') AS keepID,
          json_extract(data,'$.model.id') AS modelId,
          json_extract(data,'$.agent') AS agent,
          json_extract(data,'$.reason') AS reason,
          json_extract(data,'$.cost') AS mcost
        FROM session_message WHERE session_id = ? ORDER BY seq ASC`).all(options.sessionID) as MsgRow[]
    } catch (error) {
      return { ok: false, kind: "unreadable", reason: reasonOf(error) }
    }
    if (msgs.length === 0) return { ok: false, kind: "missing", reason: null }

    const warnings: string[] = []
    const notes: string[] = [
      "skill bucket is empty in v1: the store has no session_message type 'skill'; skill instructions ride inside system/synthetic messages",
      "composition bytes are UTF-8 byte lengths (sqlite length(cast(x as blob)) of stored text fields); chars is the sqlite length() character count of the same text; reasoning counts $.text only",
      "reasoningNative reports encoded reasoning blobs ($.native.reasoningEncryptedContent / $.native.reasoningField) on reasoning parts whose $.text is empty; it is excluded from composition totals and shares, so the reasoning share understates encoded reasoning",
      "levelTokens are measured prompt tokens (input+cache.read+cache.write); composition shares are byte-based and approximate",
      "skill text rides inside synthetic/system messages in this store; their composition share is the v1 proxy for instruction cost (no separate skill accounting)",
      "syntheticPrefixes groups synthetic messages by sha256(first 80 chars) prefix (8 hex) with count and total UTF-8 bytes: a template-repetition proxy only, not claimed to be skill identity; message text is never emitted",
      "series cost is per-request $.cost when present; no cache-write cost share is reported because the store carries no per-request cost breakdown by cache class",
    ]
    const idToSeq = new Map<string, number>()
    for (const m of msgs) if (typeof m.id === "string") idToSeq.set(m.id, m.seq)
    const firstSeq = msgs[0].seq
    const lastSeq = msgs[msgs.length - 1].seq

    const entries: Entry[] = []
    const push = (seq: number, category: Category, bytes: number | null, chars: number | null, tool?: string) => {
      if (bytes === null || bytes <= 0) return
      entries.push({ seq, category, bytes, chars: chars ?? bytes, ...(tool ? { tool } : {}) })
    }
    const reasoningNative = { bytes: 0, chars: 0, parts: 0 }
    const countNative = (bytes: number | null, chars: number | null) => {
      if (bytes === null || bytes <= 0) return
      reasoningNative.bytes += bytes
      reasoningNative.chars += chars ?? bytes
      reasoningNative.parts += 1
    }
    for (const m of msgs) {
      if (m.type === "user" || m.type === "system" || m.type === "synthetic") push(m.seq, m.type, numOr(m.textBytes), numOr(m.textLen))
      else if (m.type === "compaction") push(m.seq, "compaction", numOr(m.summaryBytes), numOr(m.summaryLen))
    }

    // Parts: one ordered pull per session (seq via the message join; the
    // part table carries no seq column of its own).
    let partSeqs = new Set<number>()
    let partRows = 0
    try {
      const rows = db.query(`
        SELECT m.seq AS seq, p.ordinal AS ord,
          COALESCE(json_extract(p.data,'$.type'), p.type) AS ptype,
          length(json_extract(p.data,'$.text')) AS textLen,
          length(cast(json_extract(p.data,'$.text') as blob)) AS textBytes,
          length(json_extract(p.data,'$.state.output')) AS outLen,
          length(cast(json_extract(p.data,'$.state.output') as blob)) AS outBytes,
          CASE WHEN json_type(p.data,'$.state.content') = 'array'
            THEN COALESCE((SELECT SUM(length(json_extract(value,'$.text'))) FROM json_each(json_extract(p.data,'$.state.content'))), 0)
            ELSE 0 END AS contentLen,
          CASE WHEN json_type(p.data,'$.state.content') = 'array'
            THEN COALESCE((SELECT SUM(length(cast(json_extract(value,'$.text') as blob))) FROM json_each(json_extract(p.data,'$.state.content'))), 0)
            ELSE 0 END AS contentBytes,
          COALESCE(length(cast(json_extract(p.data,'$.native.reasoningEncryptedContent') as blob)), 0) + COALESCE(length(cast(json_extract(p.data,'$.native.reasoningField') as blob)), 0) + CASE WHEN json_type(p.data,'$.native') = 'text' THEN length(cast(json_extract(p.data,'$.native') as blob)) ELSE 0 END AS nativeBytes,
          COALESCE(length(json_extract(p.data,'$.native.reasoningEncryptedContent')), 0) + COALESCE(length(json_extract(p.data,'$.native.reasoningField')), 0) + CASE WHEN json_type(p.data,'$.native') = 'text' THEN length(json_extract(p.data,'$.native')) ELSE 0 END AS nativeChars,
          json_extract(p.data,'$.name') AS toolName
        FROM session_part p JOIN session_message m ON m.id = p.message_id
        WHERE p.session_id = ? ORDER BY m.seq ASC, p.ordinal ASC`).all(options.sessionID) as {
        seq: number; ptype: unknown; textLen: unknown; textBytes: unknown; outLen: unknown; outBytes: unknown; contentLen: unknown; contentBytes: unknown; nativeBytes: unknown; nativeChars: unknown; toolName: unknown
      }[]
      partRows = rows.length
      for (const r of rows) {
        partSeqs.add(r.seq)
        const bytes = numOr(r.textBytes) ?? 0
        const chars = numOr(r.textLen) ?? 0
        if (r.ptype === "text") push(r.seq, "text", bytes, chars)
        else if (r.ptype === "reasoning") {
          push(r.seq, "reasoning", bytes, chars)
          if (chars <= 0) countNative(numOr(r.nativeBytes), numOr(r.nativeChars))
        }
        else if (r.ptype === "tool") push(r.seq, "tool", (numOr(r.outBytes) ?? 0) + (numOr(r.contentBytes) ?? 0), (numOr(r.outLen) ?? 0) + (numOr(r.contentLen) ?? 0), typeof r.toolName === "string" && r.toolName ? maskText(r.toolName) : "unknown")
        else push(r.seq, "other", bytes, chars)
      }
    } catch {
      warnings.push("session_part unavailable; composition covers message text and inline assistant content only")
    }
    if (partRows === 0 && !warnings.some((w) => w.startsWith("session_part"))) {
      warnings.push("session_part has no rows for this session; composition covers message text and inline assistant content only")
    }

    // Fallback: assistants whose parts were never stored carry their
    // content inline in the message row (observed live for early seqs).
    try {
      const rows = db.query(`
        SELECT m.seq AS seq,
          json_extract(jt.value,'$.type') AS ctype,
          length(json_extract(jt.value,'$.text')) AS textLen,
          length(cast(json_extract(jt.value,'$.text') as blob)) AS textBytes,
          length(json_extract(jt.value,'$.state.output')) AS outLen,
          length(cast(json_extract(jt.value,'$.state.output') as blob)) AS outBytes,
          CASE WHEN json_type(jt.value,'$.state.content') = 'array'
            THEN COALESCE((SELECT SUM(length(json_extract(je.value,'$.text'))) FROM json_each(json_extract(jt.value,'$.state.content')) AS je), 0)
            ELSE 0 END AS contentLen,
          CASE WHEN json_type(jt.value,'$.state.content') = 'array'
            THEN COALESCE((SELECT SUM(length(cast(json_extract(je.value,'$.text') as blob))) FROM json_each(json_extract(jt.value,'$.state.content')) AS je), 0)
            ELSE 0 END AS contentBytes,
          COALESCE(length(cast(json_extract(jt.value,'$.native.reasoningEncryptedContent') as blob)), 0) + COALESCE(length(cast(json_extract(jt.value,'$.native.reasoningField') as blob)), 0) + CASE WHEN json_type(jt.value,'$.native') = 'text' THEN length(cast(json_extract(jt.value,'$.native') as blob)) ELSE 0 END AS nativeBytes,
          COALESCE(length(json_extract(jt.value,'$.native.reasoningEncryptedContent')), 0) + COALESCE(length(json_extract(jt.value,'$.native.reasoningField')), 0) + CASE WHEN json_type(jt.value,'$.native') = 'text' THEN length(json_extract(jt.value,'$.native')) ELSE 0 END AS nativeChars,
          json_extract(jt.value,'$.name') AS toolName
        FROM session_message m, json_each(m.data,'$.content') jt
        WHERE m.session_id = ? AND m.type = 'assistant' AND json_type(m.data,'$.content') = 'array'`).all(options.sessionID) as {
        seq: number; ctype: unknown; textLen: unknown; textBytes: unknown; outLen: unknown; outBytes: unknown; contentLen: unknown; contentBytes: unknown; nativeBytes: unknown; nativeChars: unknown; toolName: unknown
      }[]
      for (const r of rows) {
        if (partSeqs.has(r.seq)) continue
        const bytes = numOr(r.textBytes) ?? 0
        const chars = numOr(r.textLen) ?? 0
        if (r.ctype === "text") push(r.seq, "text", bytes, chars)
        else if (r.ctype === "reasoning") {
          push(r.seq, "reasoning", bytes, chars)
          if (chars <= 0) countNative(numOr(r.nativeBytes), numOr(r.nativeChars))
        }
        else if (r.ctype === "tool") push(r.seq, "tool", (numOr(r.outBytes) ?? 0) + (numOr(r.contentBytes) ?? 0), (numOr(r.outLen) ?? 0) + (numOr(r.contentLen) ?? 0), typeof r.toolName === "string" && r.toolName ? maskText(r.toolName) : "unknown")
      }
    } catch {
      // inline fallback is best-effort
    }

    entries.sort((a, b) => a.seq - b.seq)

    // Prefix checkpoints per distinct seq: snapshot(from,to) is a diff of
    // two checkpoint totals, so any window costs one binary search.
    type Checkpoint = { seq: number; totals: Record<Category, number>; charTotals: Record<Category, number>; byTool: Record<string, number>; byToolChars: Record<string, number> }
    const checkpoints: Checkpoint[] = []
    {
      const totals = Object.fromEntries(CATEGORIES.map((c) => [c, 0])) as Record<Category, number>
      const charTotals = Object.fromEntries(CATEGORIES.map((c) => [c, 0])) as Record<Category, number>
      const byTool: Record<string, number> = {}
      const byToolChars: Record<string, number> = {}
      let currentSeq: number | null = null
      const flush = () => { if (currentSeq !== null) checkpoints.push({ seq: currentSeq, totals: { ...totals }, charTotals: { ...charTotals }, byTool: { ...byTool }, byToolChars: { ...byToolChars } }) }
      for (const e of entries) {
        if (currentSeq === null) currentSeq = e.seq
        else if (e.seq !== currentSeq) { flush(); currentSeq = e.seq }
        totals[e.category] += e.bytes
        charTotals[e.category] += e.chars
        if (e.category === "tool" && e.tool) { byTool[e.tool] = (byTool[e.tool] ?? 0) + e.bytes; byToolChars[e.tool] = (byToolChars[e.tool] ?? 0) + e.chars }
      }
      flush()
    }
    const cumAt = (seq: number): Checkpoint => {
      let lo = 0
      let hi = checkpoints.length - 1
      let best = -1
      while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2)
        if (checkpoints[mid].seq <= seq) { best = mid; lo = mid + 1 } else hi = mid - 1
      }
      if (best < 0) return { seq, totals: Object.fromEntries(CATEGORIES.map((c) => [c, 0])) as Record<Category, number>, charTotals: Object.fromEntries(CATEGORIES.map((c) => [c, 0])) as Record<Category, number>, byTool: {}, byToolChars: {} }
      return checkpoints[best]
    }
    const compositionOf = (fromSeq: number, toSeq: number, extra?: { category: Category; bytes: number; chars: number }): CompositionEntry[] => {
      const hi = cumAt(toSeq)
      const lo = cumAt(fromSeq - 1)
      const diff = new Map<Category, number>()
      const diffChars = new Map<Category, number>()
      let total = 0
      for (const c of CATEGORY_ORDER) {
        let v = hi.totals[c] - lo.totals[c]
        let vc = hi.charTotals[c] - lo.charTotals[c]
        if (extra && extra.category === c) { v += extra.bytes; vc += extra.chars }
        if (v > 0) { diff.set(c, v); diffChars.set(c, vc); total += v }
      }
      if (total <= 0) return []
      const toolDiff = new Map<string, number>()
      const toolDiffChars = new Map<string, number>()
      for (const [tool, bytes] of Object.entries(hi.byTool)) {
        const v = bytes - (lo.byTool[tool] ?? 0)
        if (v > 0) { toolDiff.set(tool, v); toolDiffChars.set(tool, (hi.byToolChars[tool] ?? 0) - (lo.byToolChars[tool] ?? 0)) }
      }
      return [...diff.entries()].map(([category, bytes]) => {
        const entry: CompositionEntry = { category, bytes, chars: diffChars.get(category) ?? 0, share: round4(bytes / total) }
        if (category === "tool" && toolDiff.size > 0) {
          entry.byTool = [...toolDiff.entries()]
            .map(([tool, b]) => ({ tool, bytes: b, chars: toolDiffChars.get(tool) ?? 0, share: round4(b / total) }))
            .sort((a, b) => b.bytes - a.bytes)
            .slice(0, 10)
        }
        return entry
      })
    }

    type Assistant = { seq: number; at: string | null; prompt: number | null; input: number | null; output: number | null; reasoning: number | null; read: number; write: number; hit: number | null; cost: number | null }
    const assistants: Assistant[] = []
    const models: string[] = []
    let agent: string | null = null
    for (const m of msgs) {
      if (typeof m.modelId === "string" && m.modelId && !models.includes(maskText(m.modelId))) models.push(maskText(m.modelId))
      if (m.type === "assistant" && typeof m.agent === "string" && m.agent) agent = maskText(m.agent)
      if (m.type !== "assistant") continue
      const input = numOr(m.tin)
      const read = numOr(m.tread) ?? 0
      const write = numOr(m.twrite) ?? 0
      const prompt = promptOf({ input, cacheRead: read, cacheWrite: write })
      assistants.push({
        seq: m.seq, at: isoAt(m.time_created), prompt, input,
        output: numOr(m.tout), reasoning: numOr(m.treason), read, write,
        hit: cacheHitRateOf({ input, cacheRead: read, cacheWrite: write }),
        cost: numOr(m.mcost),
      })
    }
    const tokened = assistants.filter((a) => a.prompt !== null)
    const promptTokens = tokened.reduce((s, a) => s + (a.prompt ?? 0), 0)
    const cacheReadTotal = tokened.reduce((s, a) => s + a.read, 0)
    const cacheWriteTotal = tokened.reduce((s, a) => s + a.write, 0)

    let cost: number | null = null
    let parentId: string | null = null
    let forkSessionId: string | null = null
    try {
      const row = db.query("SELECT cost FROM session_v2 WHERE id = ?").get(options.sessionID) as { cost: unknown } | null
      if (row && typeof row.cost === "number" && Number.isFinite(row.cost)) cost = row.cost
    } catch {
      // no session_v2 in this store: message costs below
    }
    try {
      const graph = db.query("SELECT parent_id AS parentId, fork_session_id AS forkSessionId FROM session_v2 WHERE id = ?").get(options.sessionID) as { parentId: unknown; forkSessionId: unknown } | null
      if (graph) {
        if (typeof graph.parentId === "string" && graph.parentId.length > 0) parentId = graph.parentId
        if (typeof graph.forkSessionId === "string" && graph.forkSessionId.length > 0) forkSessionId = graph.forkSessionId
      }
    } catch {
      // parent/fork columns are best-effort (older/minimal stores lack them)
    }
    if (cost === null) {
      let sum = 0
      let seen = false
      for (const m of msgs) { const c = numOr(m.mcost); if (c !== null) { sum += c; seen = true } }
      cost = seen ? sum : null
    }

    const compactionMsgs = msgs.filter((m) => m.type === "compaction")
    const keepSeqOf = (m: MsgRow): number | null => (typeof m.keepID === "string" ? idToSeq.get(m.keepID) ?? null : null)
    const windowStartBefore = (seq: number): number => {
      // start of the window active just before seq: the latest compaction
      // strictly before seq contributes its keepSeq (or its own seq).
      let start = firstSeq
      for (const c of compactionMsgs) {
        if (c.seq >= seq) break
        start = keepSeqOf(c) ?? c.seq
      }
      return start
    }

    const compactions: CompactionInfo[] = compactionMsgs.map((c, idx) => {
      const keepSeq = keepSeqOf(c)
      if (keepSeq === null) warnings.push(`compaction at seq ${c.seq}: keepID not found; after window is the summary only`)
      const beforeA = [...tokened].reverse().find((a) => a.seq < c.seq) ?? null
      const afterA = tokened.find((a) => a.seq > c.seq) ?? null
      const prevComp = idx > 0 ? compactionMsgs[idx - 1] : null
      const fromSeq = prevComp ? (keepSeqOf(prevComp) ?? prevComp.seq) : firstSeq
      const beforeComp = beforeA ? compositionOf(fromSeq, beforeA.seq) : []
      const summaryBytes = numOr(c.summaryBytes) ?? 0
      const summaryChars = numOr(c.summaryLen) ?? 0
      const afterComp = keepSeq !== null
        ? compositionOf(keepSeq, c.seq - 1, { category: "compaction", bytes: summaryBytes, chars: summaryChars })
        : compositionOf(c.seq, c.seq - 1, { category: "compaction", bytes: summaryBytes, chars: summaryChars })
      const beforeLevel = beforeA?.prompt ?? null
      const afterLevel = afterA?.prompt ?? null
      const reductionPct = beforeLevel !== null && beforeLevel > 0 && afterLevel !== null ? Number((((beforeLevel - afterLevel) / beforeLevel) * 100).toFixed(2)) : null
      return {
        seq: c.seq,
        at: isoAt(c.time_created),
        reason: typeof c.reason === "string" && c.reason ? maskText(c.reason) : null,
        keepSeq,
        summaryBytes,
        before: { seq: beforeA?.seq ?? null, levelTokens: beforeLevel, composition: beforeComp },
        after: { seq: afterA?.seq ?? null, levelTokens: afterLevel, composition: afterComp },
        deltaTokens: beforeLevel !== null && afterLevel !== null ? afterLevel - beforeLevel : null,
        reductionPct,
        effective: reductionPct !== null && reductionPct >= 50,
      }
    })

    const levels = options.levels ?? [...DEFAULT_LEVELS]
    const crossings: Crossing[] = levels.map((threshold) => {
      const idx = tokened.findIndex((a) => (a.prompt ?? 0) >= threshold)
      if (idx < 0) return { threshold, seq: null, requestsToReach: null, levelTokens: null, composition: [] }
      const hit = tokened[idx]
      return {
        threshold,
        seq: hit.seq,
        requestsToReach: idx + 1,
        levelTokens: hit.prompt,
        composition: compositionOf(windowStartBefore(hit.seq), hit.seq),
      }
    })

    const bands: Band[] = []
    for (let i = 0; i <= levels.length; i += 1) {
      const from = i === 0 ? 0 : levels[i - 1]
      const to = i < levels.length ? levels[i] : null
      const members = tokened.filter((a) => a.prompt !== null && a.prompt >= from && (to === null || a.prompt < to))
      const hits = members.map((a) => a.hit).filter((h): h is number => h !== null)
      bands.push({
        from,
        to,
        requests: members.length,
        avgCacheHitRate: hits.length > 0 ? round4(hits.reduce((s, h) => s + h, 0) / hits.length) : null,
        avgPromptTokens: members.length > 0 ? Math.round(members.reduce((s, a) => s + (a.prompt ?? 0), 0) / members.length) : null,
      })
    }

    const lastComp = compactionMsgs.length > 0 ? compactionMsgs[compactionMsgs.length - 1] : null
    const activeFrom = lastComp ? (keepSeqOf(lastComp) ?? lastComp.seq) : firstSeq
    const lastTokened = tokened.length > 0 ? tokened[tokened.length - 1] : null
    const active = {
      fromSeq: activeFrom,
      levelTokens: lastTokened?.prompt ?? null,
      composition: compositionOf(activeFrom, lastSeq),
    }

    // Synthetic template buckets: group by sha256(first 80 chars)[:8].
    // Only hash+count+bytes leave this function; text never enters JSON.
    const syntheticMap = new Map<string, { hash: string; count: number; bytes: number }>()
    try {
      const rows = db.query("SELECT json_extract(data,'$.text') AS txt FROM session_message WHERE session_id = ? AND type = 'synthetic'").all(options.sessionID) as { txt: unknown }[]
      for (const r of rows) {
        if (typeof r.txt !== "string") continue
        const hash = createHash("sha256").update(r.txt.slice(0, 80), "utf8").digest("hex").slice(0, 8)
        const cur = syntheticMap.get(hash) ?? { hash, count: 0, bytes: 0 }
        cur.count += 1
        cur.bytes += Buffer.byteLength(r.txt, "utf8")
        syntheticMap.set(hash, cur)
      }
    } catch {
      // synthetic texts are best-effort
    }
    const syntheticPrefixes = [...syntheticMap.values()].sort((a, b) => b.bytes - a.bytes || b.count - a.count || (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0)).slice(0, 10)

    let firstUserSha256: string | null = null
    try {
      const row = db.query("SELECT json_extract(data,'$.text') AS txt FROM session_message WHERE session_id = ? AND type = 'user' ORDER BY seq ASC LIMIT 1").get(options.sessionID) as { txt: unknown } | null
      let firstText = row && typeof row.txt === "string" ? row.txt : null
      if (firstText === null) {
        try {
          const crow = db.query("SELECT json_extract(data,'$.content[0].text') AS txt FROM session_message WHERE session_id = ? AND type = 'user' ORDER BY seq ASC LIMIT 1").get(options.sessionID) as { txt: unknown } | null
          if (crow && typeof crow.txt === "string") firstText = crow.txt
        } catch {
          // content-shaped first user text is best-effort
        }
      }
      if (firstText !== null) firstUserSha256 = createHash("sha256").update(firstText, "utf8").digest("hex")
    } catch {
      // first-user hash is best-effort (compare hints only)
    }

    const toolTotals = new Map<string, { bytes: number; runs: number }>()
    for (const e of entries) {
      if (e.category !== "tool" || !e.tool) continue
      const cur = toolTotals.get(e.tool) ?? { bytes: 0, runs: 0 }
      cur.bytes += e.bytes
      cur.runs += 1
      toolTotals.set(e.tool, cur)
    }
    const toolOutput: ToolOutputTotal[] = [...toolTotals.entries()]
      .map(([tool, v]) => ({ tool, bytes: v.bytes, runs: v.runs }))
      .sort((a, b) => b.bytes - a.bytes || a.tool.localeCompare(b.tool))
      .slice(0, 10)

    const analysis: SessionAnalysis = {
      sessionID: options.sessionID,
      agent,
      models,
      totals: {
        assistantRequests: tokened.length,
        promptTokens,
        outputTokens: tokened.reduce((s, a) => s + (a.output ?? 0), 0),
        reasoningTokens: tokened.reduce((s, a) => s + (a.reasoning ?? 0), 0),
        cacheRead: cacheReadTotal,
        cacheWrite: cacheWriteTotal,
        cost,
        cacheHitRate: promptTokens > 0 ? round4(cacheReadTotal / promptTokens) : null,
      },
      active,
      compactions,
      crossings,
      bands,
      ...(options.series ? {
        series: tokened.map((a) => ({
          seq: a.seq, at: a.at, promptTokens: a.prompt ?? 0,
          cacheHitRate: a.hit === null ? null : round4(a.hit),
          outputTokens: a.output, reasoningTokens: a.reasoning,
          cost: a.cost, cacheWrite: a.write,
        })),
      } : {}),
      notes,
      warnings: [...new Set(warnings)],
      parentId,
      forkSessionId,
      reasoningNative,
      syntheticPrefixes,
      toolOutput,
      firstUserSha256,
    }
    return { ok: true, analysis }
  } finally {
    db.close()
  }
}

/** Back-compat wrapper: analysis or null (missing and unreadable both null).
 * CLI dispatch uses analyzeSessionDetailed to tell them apart. */
export const analyzeSession = (options: {
  dbPath?: string
  sessionID: string
  levels?: number[]
  series?: boolean
  generatedAt?: string
}): SessionAnalysis | null => {
  const result = analyzeSessionDetailed(options)
  return result.ok ? result.analysis : null
}

/** The §4.3 JSON envelope (schema 1). toolOutput/firstUserSha256 stay internal. */
export const toContextJson = (analysis: SessionAnalysis, generatedAt: string): Record<string, unknown> => {
  const payload: Record<string, unknown> = {
    schema: 1,
    sessionID: analysis.sessionID,
    generatedAt,
    agent: analysis.agent,
    models: analysis.models,
    parentId: analysis.parentId,
    forkSessionId: analysis.forkSessionId,
    reasoningNative: analysis.reasoningNative,
    syntheticPrefixes: analysis.syntheticPrefixes,
    totals: analysis.totals,
    active: analysis.active,
    compactions: analysis.compactions,
    crossings: analysis.crossings,
    bands: analysis.bands,
  }
  if (analysis.series) payload.series = analysis.series
  payload.notes = analysis.notes
  payload.warnings = analysis.warnings
  return payload
}

const pct = (share: number): string => `${(share * 100).toFixed(1)}%`
const bar = (share: number): string => "█".repeat(Math.max(share > 0 ? 1 : 0, Math.round(share * 20)))
const tokText = (value: number | null): string => (value === null ? "n/a" : `${value} tok`)

export const formatContext = (analysis: SessionAnalysis): string => {
  const t = analysis.totals
  const lines: string[] = [
    `context: ${analysis.sessionID} · ${t.assistantRequests} requests · prompt ${t.promptTokens} tok · cache write ${t.cacheWrite} tok${t.cacheHitRate !== null ? ` · cache hit ${pct(t.cacheHitRate)}` : ""}`,
    `active: from seq ${analysis.active.fromSeq} · level ${tokText(analysis.active.levelTokens)}${analysis.agent ? ` · agent ${analysis.agent}` : ""}${analysis.models.length > 0 ? ` · models ${analysis.models.join(", ")}` : ""}${analysis.parentId ? ` · parent ${analysis.parentId}` : ""}${analysis.forkSessionId ? ` · fork ${analysis.forkSessionId}` : ""}`,
  ]
  lines.push("active composition:")
  if (analysis.active.composition.length === 0) {
    lines.push("  (no composition bytes recorded)")
  } else {
    for (const e of [...analysis.active.composition].sort((a, b) => b.bytes - a.bytes)) {
      lines.push(`  ${bar(e.share)} ${e.category} ${pct(e.share)} (${e.bytes})`)
    }
  }
  for (const c of analysis.compactions) {
    lines.push(`compaction seq ${c.seq}${c.reason ? ` (${c.reason})` : ""}: ${tokText(c.before.levelTokens)} → ${tokText(c.after.levelTokens)}${c.deltaTokens !== null ? ` (Δ ${c.deltaTokens})` : ""}${c.reductionPct !== null ? ` (${c.reductionPct.toFixed(1)}% reduction${c.effective ? "" : "*"})` : ""}`)
  }
  if (analysis.compactions.some((c) => c.reductionPct !== null && !c.effective)) {
    lines.push("* reduction below 50% (low-effectiveness compaction)")
  }
  if (analysis.reasoningNative.parts > 0) {
    lines.push(`warn: encoded reasoning not counted in composition (${analysis.reasoningNative.bytes} bytes in ${analysis.reasoningNative.parts} native parts; reasoning share understated)`)
  }
  if (analysis.syntheticPrefixes.length > 0) {
    const top = analysis.syntheticPrefixes[0]
    lines.push(`synthetic templates: top ${top.hash}×${top.count} (${top.bytes} bytes)`)
  }
  for (const x of analysis.crossings) {
    lines.push(x.seq === null
      ? `level ${x.threshold}: not reached`
      : `level ${x.threshold}: request ${x.requestsToReach} (seq ${x.seq}, ${tokText(x.levelTokens)})`)
  }
  for (const b of analysis.bands) {
    lines.push(`band ${b.from}–${b.to ?? "∞"}: ${b.requests} requests · avg ${tokText(b.avgPromptTokens)} · cache hit ${b.avgCacheHitRate !== null ? pct(b.avgCacheHitRate) : "n/a"}`)
  }
  return lines.join("\n")
}
