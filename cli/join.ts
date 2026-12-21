import { open, readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { Database } from "bun:sqlite"

import { signature } from "./signature"
import { maskCommandText, maskSecrets, SECRET_WORD_PATTERN } from "./up-evidence"

export const DEFAULT_LOG_PATH = join(homedir(), ".local", "share", "opencode-shell-log", "shell-events.jsonl")
export const DEFAULT_DB_PATH = join(homedir(), ".local", "share", "opencode", "opencode.db")
export const MAX_MESSAGE_ROWS = 2_000
export const MAX_TEXT_CHARS = 500

type Dict = Record<string, unknown>

export type SidecarRecord = Dict & { sessionID?: unknown; messageID?: unknown }
export type EnrichedRecord = SidecarRecord & { intent: string | null; taskRef: string | null; model?: { id: string; provider: string } | null; logModel?: string | null }

const modelOf = (data: Dict): { id: string; provider: string } | null => {
  const model = asDict(data.model)
  if (model && typeof model.id === "string") {
    return { id: model.id, provider: typeof model.providerID === "string" ? model.providerID : "?" }
  }
  return null
}

const asDict = (value: unknown): Dict | undefined =>
  typeof value === "object" && value !== null ? (value as Dict) : undefined


/** Model id the log record itself carried (sidecar `model` string or {id}),
 * preserved separately: the DB join's model overwrites `model`, never this. */
const logModelOf = (record: SidecarRecord): string | null => {
  const value = record.model
  if (typeof value === "string" && value.length > 0) return value
  const dict = asDict(value)
  if (dict && typeof dict.id === "string" && dict.id.length > 0) return dict.id
  if (dict && typeof dict.modelID === "string" && dict.modelID.length > 0) return dict.modelID
  return null
}

const clip = (value: unknown): string | null => {
  if (typeof value !== "string" || value.trim().length === 0) return null
  const single = value.replace(/\s+/g, " ").trim()
  return single.length > MAX_TEXT_CHARS ? single.slice(0, MAX_TEXT_CHARS) : single
}

const textParts = (data: Dict): string[] => {
  const content = data.content
  if (!Array.isArray(content)) return []
  const out: string[] = []
  for (const part of content) {
    const text = asDict(part)?.text
    const clipped = clip(text)
    if (clipped) out.push(clipped)
  }
  return out
}

/** Nearest preceding user-row text (the task the command serves). */
const precedingUserText = (rows: { type: string; data: Dict }[], index: number): string | null => {
  for (let i = index - 1; i >= 0; i -= 1) {
    if (rows[i].type !== "user") continue
    const direct = clip(rows[i].data.text)
    if (direct) return direct
    return textParts(rows[i].data)[0] ?? null
  }
  return null
}

export type MessageRow = { id: string; type: string; data: Dict; seq: number }

/** THE rendering mask point. Every user-controlled string a reader prints or
 * serialises goes through this one function: credential assignments keep their
 * variable name (`GH_TOKEN=***`), secret-shaped values drop, references stay
 * re-runnable. `last`'s `maskCommand` is the same implementation. */
export const maskText = (value: string): string => maskCommandText(value)

/** Display mask for a string that may itself hold JSON (tool args, results):
 * parse, mask the VALUES, re-stringify — never a regex over serialized JSON.
 * Clipped JSON that no longer parses falls back to the text mask (over-masked
 * display only; the wire format is never rewritten). */
export const maskJsonText = (text: string): string => {
  const trimmed = text.trim()
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return maskText(text)
  try {
    return JSON.stringify(maskDeep(JSON.parse(text) as unknown))
  } catch {
    return maskText(text)
  }
}

const maskSecretSubtree = (item: unknown): unknown => {
  if (typeof item === "string") return item.length > 0 ? "***" : item
  if (Array.isArray(item)) return item.map((entry) => maskSecretSubtree(entry))
  if (typeof item === "object" && item !== null) {
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(item)) out[key] = maskSecretSubtree(entry)
    return out
  }
  return item
}

/** Deep value walk for `--json`/`--flat`: strings are masked, JSON shape and
 * key names are preserved — never a regex over serialized JSON. */
export const maskDeep = <T>(value: T): T => {
  if (typeof value === "string") return maskJsonText(value) as unknown as T
  if (Array.isArray(value)) return value.map((item) => maskDeep(item)) as unknown as T
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      // A value under a secret-named key is a secret whatever its shape (the
      // whitespace token walk alone can mistake a bare value ending in
      // "password" for a flag and leave it verbatim).
      out[key] = SECRET_WORD_PATTERN.test(key) ? maskSecretSubtree(item) : maskDeep(item)
    }
    return out as T
  }
  return value
}

/** A sidecar row a reader can render: a string command, or a structured kind
 * with its payload. Metadata markers (`truncated`, `observer-start`) are not
 * records; a session row matching neither is a producer-shape change the
 * readers must report instead of rendering it as an empty/unknown record. */
export const isRenderableRecord = (record: Dict): boolean => {
  if (typeof record.command === "string") return true
  const kind = record.kind
  if (kind === "file-edit") return typeof record.path === "string"
  if (kind === "tool-call") return typeof record.tool === "string"
  if (kind === "permission") return typeof record.action === "string"
  return false
}

/** Loud, shared shape warning (never a silent drop or a false "0 records"). */
export const unrenderableWarning = (count: number): string =>
  `unrecognized record shape: ${count} row(s) without a string command or known kind (producer contract changed?)`

export const attachIntent = (
  sidecar: SidecarRecord,
  rows: MessageRow[],
): EnrichedRecord => {
  const base = sidecar as EnrichedRecord
  const logModel = logModelOf(sidecar)
  const messageID = typeof sidecar.messageID === "string" ? sidecar.messageID : null
  if (!messageID) return { ...base, intent: null, taskRef: null, model: null, logModel }
  const index = rows.findIndex((row) => row.id === messageID)
  if (index < 0) return { ...base, intent: null, taskRef: null, model: null, logModel }
  const sameRow = textParts(rows[index].data)[0] ?? null
  const taskRef = precedingUserText(rows, index)
  return { ...base, intent: sameRow ?? taskRef, taskRef, model: modelOf(rows[index].data), logModel }
}

export const loadSessionMessages = (
  db: Database,
  sessionID: string,
  sinceMs?: number | null,
  now = Date.now(),
): MessageRow[] | null => {
  try {
    const tables = db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='session_message'").all()
    if (tables.length === 0) return null
    const where = sinceMs ? "WHERE session_id = ? AND time_created >= ?" : "WHERE session_id = ?"
    const args = sinceMs ? [sessionID, now - sinceMs] : [sessionID]
    // Newest-first with cap, then reverse to ascending: a head-cap would
    // silently drop the newest rows once the table outgrows the cap.
    const rawDesc = db
      .query(`SELECT id, type, data, seq FROM session_message ${where} ORDER BY seq DESC LIMIT ?`)
      .all(...args, MAX_MESSAGE_ROWS) as { id: unknown; type: unknown; data: unknown; seq: unknown }[]
    const raw = [...rawDesc].reverse()
    return raw.flatMap((row) => {
      if (typeof row.id !== "string" || typeof row.type !== "string" || typeof row.data !== "string" || typeof row.seq !== "number") return []
      try {
        const data = JSON.parse(row.data) as unknown
        const dict = asDict(data)
        if (!dict) return []
        return [{ id: row.id, type: row.type, data: dict, seq: row.seq }]
      } catch {
        return []
      }
    })
  } catch {
    return null
  }
}

/** Rows for explicit message ids (the join's pinned references), chunked so
 * a large window stays within the SQLite variable limit. Seq-tagged for
 * merge; never throws (empty on any failure). */
export const loadMessagesByIds = (db: Database, sessionID: string, ids: string[]): MessageRow[] => {
  const distinct = [...new Set(ids.filter((id) => id.length > 0))]
  if (distinct.length === 0) return []
  const out: MessageRow[] = []
  try {
    for (let i = 0; i < distinct.length; i += 400) {
      const batch = distinct.slice(i, i + 400)
      const placeholders = batch.map(() => "?").join(",")
      const rows = db
        .query(`SELECT id, type, data, seq FROM session_message WHERE session_id = ? AND id IN (${placeholders})`)
        .all(sessionID, ...batch) as { id: unknown; type: unknown; data: unknown; seq: unknown }[]
      for (const row of rows) {
        if (typeof row.id !== "string" || typeof row.type !== "string" || typeof row.data !== "string" || typeof row.seq !== "number") continue
        try {
          const dict = asDict(JSON.parse(row.data) as unknown)
          if (!dict) continue
          out.push({ id: row.id, type: row.type, data: dict, seq: row.seq })
        } catch {
          continue
        }
      }
    }
  } catch {
    // pinned rows are best-effort; the window still renders without them
  }
  return out
}

/** Newest user rows regardless of window: task context (preceding-user
 * lookup) is usually older than a narrow record window. Bounded, seq-tagged
 * for merge, never throws. */
export const loadRecentUserMessages = (db: Database, sessionID: string, limit = 500): MessageRow[] => {
  try {
    const rows = db
      .query("SELECT id, type, data, seq FROM session_message WHERE session_id = ? AND type = 'user' ORDER BY seq DESC LIMIT ?")
      .all(sessionID, limit) as { id: unknown; type: unknown; data: unknown; seq: unknown }[]
    return rows.flatMap((row) => {
      if (typeof row.id !== "string" || typeof row.type !== "string" || typeof row.data !== "string" || typeof row.seq !== "number") return []
      try {
        const dict = asDict(JSON.parse(row.data) as unknown)
        if (!dict) return []
        return [{ id: row.id, type: row.type, data: dict, seq: row.seq }]
      } catch {
        return []
      }
    })
  } catch {
    return []
  }
}

/** Merge seq-tagged row lists: dedup by id, ascending seq so index-based
 * intent lookup keeps working. */
export const mergeMessageRows = (...lists: MessageRow[][]): MessageRow[] => {
  const byId = new Map<string, MessageRow>()
  for (const list of lists) for (const row of list) byId.set(row.id, row)
  return [...byId.values()].sort((a, b) => a.seq - b.seq)
}

export const joinSession = async (options: {
  dbPath?: string
  logPath?: string
  sessionID: string
  sinceMs?: number | null
  now?: number
}): Promise<{ records: EnrichedRecord[]; warnings: string[]; logUnreadable: boolean; invalid: number }> => {
  const warnings: string[] = []
  const logPath = options.logPath ?? DEFAULT_LOG_PATH
  let logUnreadable = false
  let sidecar: SidecarRecord[] = []
  // Session-shaped rows this reader could not render (a producer-shape change).
  let invalid = 0
  try {
    const text = await readFile(logPath, "utf8")
    sidecar = text
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .flatMap((line) => {
        // Parse-cost prefilter only: JSON.parse runs solely on lines
        // carrying the `"sessionID"` key substring. The log is
        // interleaved append-only across sessions, so a positional tail
        // bound would drop file-head records of old sessions — instead
        // the FULL file is still read (completeness byte-identical) and
        // only the parse calls are skipped. The exact-match filter below
        // is unchanged, so id-as-substring rows (our id inside another
        // field's value, or a foreign id) still parse-then-reject exactly
        // as before; keyless/corrupt lines contributed nothing and skip.
        if (!line.includes('"sessionID"')) return []
        try {
          const parsed = JSON.parse(line) as unknown
          const dict = asDict(parsed)
          if (!dict || dict.sessionID !== options.sessionID) return []
          // Metadata rows (truncated/observer-start) and foreign shapes never
          // produce a record; an unrenderable session row is counted so the
          // caller can fail loudly instead of printing "0 records".
          if (!isRenderableRecord(dict)) {
            invalid += 1
            return []
          }
          return [dict]
        } catch {
          return []
        }
      })
  } catch (error) {
    logUnreadable = true
    warnings.push(`sidecar unreadable: ${maskText(String(error).slice(0, 160))}`)
  }
  if (invalid > 0) warnings.push(unrenderableWarning(invalid))
  let rows: MessageRow[] | null = null
  try {
    const db = new Database(options.dbPath ?? DEFAULT_DB_PATH, { readonly: true })
    try {
      const sinceMs = options.sinceMs ?? null
      rows = loadSessionMessages(db, options.sessionID, sinceMs, options.now ?? Date.now())
      // Sidecar records exist but the session is gone from the store (the DB
      // was pruned or replaced): task labels cannot be joined. Say so instead
      // of emitting untitled records as if the join had worked.
      try {
        const present = db.query("SELECT 1 AS present FROM session_v2 WHERE id = ?").get(options.sessionID)
        if (present === null && sidecar.length > 0) warnings.push("session not in db (pruned); task labels unavailable")
      } catch {
        // no session_v2 table in this store: nothing to compare against
      }
      // Narrow windows drop the messages a record's intent points at (intent
      // time vs execution time differ by hours on long sessions). Pin the
      // referenced rows plus recent user context so the join survives any
      // window; merge stays seq-ordered for index-based lookup.
      if (rows && sinceMs !== null) {
        const referenced = sidecar.map((record) => record.messageID).filter((id): id is string => typeof id === "string")
        rows = mergeMessageRows(rows, loadMessagesByIds(db, options.sessionID, referenced), loadRecentUserMessages(db, options.sessionID))
      }
    } finally {
      db.close()
    }
  } catch (error) {
    warnings.push(`opencode.db unreadable: ${maskText(String(error).slice(0, 160))}`)
  }
  if (!rows) {
    warnings.push("message table unavailable — records emitted without intent")
    return { records: sidecar.map((record) => ({ ...record, intent: null, taskRef: null, model: null, logModel: logModelOf(record) })), warnings, logUnreadable, invalid }
  }
  return { records: sidecar.map((record) => attachIntent(record, rows)), warnings, logUnreadable, invalid }
}

export type GroupedLine = {
  ref: number
  signature: string
  outcome: string
  runs: number
  agents: string[]
  sessions: string[]
  models: string[]
  /** Model ids carried by the log records themselves (logModel), kept apart from the DB-joined models above. */
  logModels: string[]
  failReason: string | null
  /** Distinct reasons beyond the first (cap 2 stored; see failReasonCount). */
  failReasons: string[]
  /** Distinct reasons observed across merged records (may exceed stored). */
  failReasonCount: number
  /** Provenance of the reasons; null when no reason was observed. */
  failReasonSource: string | null
  variants: string[]
  excerpts: string[]
  results: string[]
  intents: string[]
  messageIDs: string[]
  /** Sum of recorded durationMs across merged records (0 when none recorded). */
  durationTotalMs: number
  /** Largest recorded duration in the group. */
  durationMaxMs: number
  /** How many merged records actually carried a duration. */
  timedRuns: number
  /** Sum of non-null outputBytes across merged records (0 when none sized). */
  outputBytesTotal: number
  /** Sum of non-null tokensEst (estimate) across merged records. */
  tokensEstTotal: number
  /** Sum of non-null outputChars across merged records (0 when none sized). */
  outputCharsTotal: number
  /** Sum of non-null inputBytes across merged records (0 when none sized). */
  inputBytesTotal: number
  sizedRuns: number
  truncatedRuns: number
}

const MAX_STORED_VARIANTS = 50
const MAX_SHOWN_VARIANTS = 3

/** Human duration from recorded milliseconds; never invented when absent. */
export const formatDuration = (ms: number): string => {
  if (!Number.isFinite(ms) || ms <= 0) return "0ms"
  if (ms < 1000) return `${Math.round(ms)}ms`
  const seconds = ms / 1000
  if (seconds < 60) return `${seconds.toFixed(1)}s`
  const minutes = Math.floor(seconds / 60)
  const rest = Math.round(seconds % 60)
  return `${minutes}m ${String(rest).padStart(2, "0")}s`
}

const durationOf = (record: EnrichedRecord): number | null => {
  const value = record.durationMs
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null
}

const sizeOf = (record: EnrichedRecord, field: "outputBytes" | "outputChars" | "inputBytes" | "tokensEst"): number | null => {
  const value = record[field]
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null
}

export type TaskGroup = {
  taskRef: string
  runs: number
  fails: number
  lines: GroupedLine[]
}

const outcomeOf = (record: EnrichedRecord): string => {
  if (record.kind === "permission") return typeof record.effect === "string" ? record.effect : "unknown"
  return typeof record.outcome === "string" ? record.outcome : "unknown"
}

const rawCommandOf = (record: EnrichedRecord): string | null => {
  if (typeof record.command === "string") return record.command
  const obj = typeof record.command === "object" && record.command !== null ? record.command as Dict : null
  const name = obj && typeof obj.command === "string" ? obj.command : null
  if (!name) return null
  const flags = Array.isArray(obj?.flags) ? (obj.flags as unknown[]).filter((f): f is string => typeof f === "string") : []
  return [name, ...flags].join(" ")
}

/** Display copy of one record: shell commands go through the text mask,
 * tool args/results are parsed and value-masked (keys stay), and structured
 * kinds rebuild their `tool argument` shape so the line stays readable. */
const shownRecordText = (record: EnrichedRecord, full: string): string => {
  if (record.kind === "tool-call" && typeof record.tool === "string") {
    const args = typeof record.args === "string" && record.args.length > 0 ? ` ${maskJsonText(record.args)}` : ""
    return `${maskText(record.tool)}${args}`
  }
  if (record.kind === "file-edit" && typeof record.path === "string") return `edit ${maskText(record.path)}`
  if (record.kind === "permission" && typeof record.action === "string") return `permit ${maskText(record.action)}`
  return maskText(full)
}

const stripEnvPrefix = (command: string): string =>
  command.replace(/^([A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)+/, "")

/** Shared `<amount><unit>` core for the duration/size parsers below. Each
 * parser passes its own anchored pattern and unit map, so unit sets never
 * merge: `--since` has no seconds, `--bytes` has no time units, `--wait`
 * keeps its own range rule on top. Matching quirks (trimming, case,
 * optional unit) live in each caller's pattern, exactly as before. */
export const parseAmountUnit = (
  value: string | undefined,
  pattern: RegExp,
  mults: Record<string, number>,
): number | null => {
  if (!value) return null
  const m = value.trim().match(pattern)
  if (!m) return null
  const mult = mults[(m[2] ?? "").toLowerCase()]
  if (mult === undefined) return null
  return Number(m[1]) * mult
}

/** Parse --since windows like 30m, 3h, 2d into milliseconds. */
export const parseSince = (value: string | undefined): number | null => {
  const ms = parseAmountUnit(value, /^(\d+)\s*([mhdw])$/i, { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 })
  if (ms === null || ms <= 0 || !Number.isFinite(ms) || ms > 8_640_000_000_000_000) return null
  return ms
}

/** Shared `--since` example tokens (single source for help + invalid
 * messages; doc==code greps pin them). The grammar accepts any
 * `<amount>m|h|d|w` — these are the canonical examples, not the limit. */
export const SINCE_TOKENS = "30m|3h|1d|1w"

/** Additive `--since` window envelope: raw flag echo + frozen cutoff ISO.
 * Null when no window was requested (never a vacuous object). */
export type SinceWindow = { since: string; cutoff: string }

/** Freeze a requested window against `now` (injectable for determinism). */
export const sinceWindow = (raw: string | undefined, windowMs: number | null | undefined, now: number): SinceWindow | null => {
  if (raw === undefined || windowMs === null || windowMs === undefined || windowMs <= 0 || !Number.isFinite(windowMs) || !Number.isFinite(now)) return null
  const cutoff = new Date(now - windowMs)
  if (Number.isNaN(cutoff.getTime())) return null
  return { since: raw, cutoff: cutoff.toISOString() }
}

/** Human-only stderr notice naming the applied window (stdout stays clean). */
export const windowNotice = (window: SinceWindow): string => `window: --since ${window.since} (cutoff ${window.cutoff})`

/** Honest-empty scope chip: names the searched store + the applied window
 * (`all` when unwindowed). Composes with existing suffixes, never replaces. */
export const storeWindow = (store: string, window: SinceWindow | null): string =>
  `(store: ${maskText(store)}; window: ${window?.since ?? "all"})`

export const filterSince = (records: EnrichedRecord[], windowMs: number | null, now = Date.now()): EnrichedRecord[] => {
  if (!windowMs) return [...records].sort((a, b) => timeOf(a) - timeOf(b))
  const cutoff = now - windowMs
  return records.filter((record) => timeOf(record) >= cutoff).sort((a, b) => timeOf(a) - timeOf(b))
}

/** kind: shell (no kind field or command present), file-edit, tool-call. tool: case-insensitive substring over tool name or signature. */
export const filterTools = (records: EnrichedRecord[], kind?: string, toolSub?: string): EnrichedRecord[] => {
  const sub = toolSub?.toLowerCase()
  return records.filter((record) => {
    const k = typeof record.kind === "string" ? record.kind : (typeof record.command === "string" ? "shell" : "unknown")
    if (kind && k !== kind) return false
    if (sub) {
      const tool = typeof record.tool === "string" ? record.tool.toLowerCase() : ""
      const cmd = typeof record.command === "string" ? record.command.toLowerCase() : ""
      if (!tool.includes(sub) && !cmd.includes(sub)) return false
    }
    return true
  })
}

const timeOf = (record: EnrichedRecord): number => {
  const parsed = Date.parse(typeof record.timestamp === "string" ? record.timestamp : "")
  return Number.isFinite(parsed) ? parsed : 0
}

const agentOf = (record: EnrichedRecord): string | null =>
  typeof record.agent === "string" && record.agent.length > 0 ? record.agent : null

/** First machine-readable failure reason in a script body: raise X('reason'). */
export const failReason = (command: string): string | null => {
  const scan = command.length > 20_000 ? command.slice(0, 20_000) : command
  const m = scan.match(/raise\s+(?:SystemExit|RuntimeError|AssertionError|ValueError)\(\s*['"]([^'"\n)]{1,80})/)
  return m ? m[1] : null
}

/** Provenance tag for command-text reasons (wire + drill-down). */
export const FAIL_REASON_SOURCE = "command-text"

/** Outcome-gated failure reason: only failure/error records with a command
 * contribute; masked before emit (command text may carry secrets). */
const recordFailReason = (outcome: string, record: EnrichedRecord): string | null => {
  if (outcome !== "failure" && outcome !== "error") return null
  if (typeof record.command !== "string") return null
  const reason = failReason(record.command)
  return reason === null ? null : maskSecrets(reason)
}

/** Latest sessionID from the sidecar tail (newest record wins). */
export const latestSession = async (logPath: string): Promise<string | null> => {
  try {
    const { readFile } = await import("node:fs/promises")
    const text = await readFile(logPath, "utf8")
    const lines = text.split("\n").filter((line) => line.trim().length > 0)
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const parsed = JSON.parse(lines[i]) as unknown
        const dict = asDict(parsed)
        if (dict && typeof dict.sessionID === "string") return dict.sessionID
      } catch {
        continue
      }
    }
    return null
  } catch {
    return null
  }
}

/** Session inventory from the sidecar: id, command/file-edit counts, time span, workdir. */
export type SessionInfo = {
  sessionID: string
  commands: number
  fileEdits: number
  fails: number
  first: string | null
  last: string | null
  workdir: string | null
  /** session_v2 graph links (null when absent/no DB row). */
  parentId: string | null
  forkSessionId: string | null
  /** session_v2 title (masked); null when absent. */
  title: string | null
  /** session_v2 directory (masked); null when absent. Distinct from the
   * log-carried workdir above (the stored directory is authoritative). */
  directory: string | null
  /** session_v2 idle_outcome (succeeded/failed/interrupted); null when the
   * session has not gone idle or the store carries none. */
  idleOutcome: string | null
  /** session_v2 lifecycle timestamps (ISO-8601 UTC); null when absent. time_busy/time_idle
   * are the LAST busy/idle transition (overwritten per turn), not durations. */
  createdAt: string | null
  updatedAt: string | null
  lastIdleAt: string | null
  lastBusyAt: string | null
  cost: number | null
  /** False when cost 0 beside real tokens (provider reports no price). */
  costReported: boolean
  tokens: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number } | null
}

/** Epoch-ms column to ISO-8601 UTC; null for missing, non-finite, <=0 or unrepresentable values. */
export const epochIso = (value: unknown): string | null => {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

/** Outcome and last-idle suffix for human session/tree lines; empty when neither is known. */
export const formatLifecycle = (s: { idleOutcome: string | null; lastIdleAt: string | null }): string => {
  const parts: string[] = []
  if (s.idleOutcome) parts.push(`outcome: ${s.idleOutcome}`)
  if (s.lastIdleAt) parts.push(`last idle: ${s.lastIdleAt}`)
  return parts.length > 0 ? ` | ${parts.join(" · ")}` : ""
}

export type SessionLifecycle = {
  idleOutcome: string | null
  createdAt: string | null
  updatedAt: string | null
  lastIdleAt: string | null
  lastBusyAt: string | null
}

/** Batched session_v2 lifecycle read for a set of ids (100 per query, never per node). Columns come from PRAGMA, so stores without them degrade to absent (null) entries; a missing DB yields an empty map. */
export const readSessionLifecycle = (ids: string[], dbPath?: string): Map<string, SessionLifecycle> => {
  const out = new Map<string, SessionLifecycle>()
  if (ids.length === 0) return out
  try {
    const db = new Database(dbPath ?? DEFAULT_DB_PATH, { readonly: true })
    try {
      const present = new Set((db.query("PRAGMA table_info(session_v2)").all() as { name: unknown }[]).flatMap((r) => (typeof r.name === "string" ? [r.name] : [])))
      const cols = ["idle_outcome", "time_created", "time_updated", "time_busy", "time_idle"].filter((c) => present.has(c))
      if (cols.length > 0) {
        for (let i = 0; i < ids.length; i += 100) {
          const batch = ids.slice(i, i + 100)
          const rows = db.query("SELECT id, " + cols.join(", ") + " FROM session_v2 WHERE id IN (" + batch.map(() => "?").join(",") + ")").all(...batch) as Record<string, unknown>[]
          for (const row of rows) {
            if (typeof row.id !== "string") continue
            out.set(row.id, {
              idleOutcome: typeof row.idle_outcome === "string" && row.idle_outcome.length > 0 ? maskText(row.idle_outcome) : null,
              createdAt: epochIso(row.time_created),
              updatedAt: epochIso(row.time_updated),
              lastBusyAt: epochIso(row.time_busy),
              lastIdleAt: epochIso(row.time_idle),
            })
          }
        }
      }
    } finally {
      db.close()
    }
  } catch {
    // lifecycle is best-effort: nodes render without it
  }
  return out
}

export const listSessions = async (options: {
  logPath?: string
  dbPath?: string
  sinceMs?: number | null
  dir?: string
  now?: number
  /** Caller-owned sink: an unreadable log is reported here instead of
   * silently rendering as an empty inventory. */
  warnings?: string[]
}): Promise<SessionInfo[]> => {
  const { readFile } = await import("node:fs/promises")
  const now = options.now ?? Date.now()
  let text: string
  try {
    text = await readFile(options.logPath ?? DEFAULT_LOG_PATH, "utf8")
  } catch (error) {
    const logPath = options.logPath ?? DEFAULT_LOG_PATH
    options.warnings?.push(`shell log unreadable (${maskText(logPath)}): ${maskText(String(error).slice(0, 160))}`)
    return []
  }
  const by = new Map<string, { commands: number; fileEdits: number; fails: number; first: string | null; last: string | null; workdir: string | null; parentId: string | null; forkSessionId: string | null; title: string | null; directory: string | null; idleOutcome: string | null; createdAt: string | null; updatedAt: string | null; lastIdleAt: string | null; lastBusyAt: string | null; cost: number | null; costReported: boolean; tokens: SessionInfo["tokens"] }>()
  let invalid = 0
  for (const line of text.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let record: Dict
    try {
      const parsed = JSON.parse(trimmed) as unknown
      const dict = asDict(parsed)
      if (!dict) continue
      record = dict
    } catch {
      continue
    }
    if (typeof record.sessionID !== "string") continue
    // A session row in no known shape carries no facts: count it, never let it
    // add an empty session entry (the contract test renames `command` to prove
    // this fails loudly instead of listing an empty inventory).
    if (!isRenderableRecord(record)) {
      invalid += 1
      continue
    }
    const ts = typeof record.timestamp === "string" ? record.timestamp : null
    if (options.sinceMs && (!ts || Date.parse(ts) < now - options.sinceMs)) continue
    if (options.dir && typeof record.workdir === "string" && !record.workdir.startsWith(options.dir)) continue
    if (options.dir && typeof record.workdir !== "string" && record.kind === "file-edit") continue
    const entry = by.get(record.sessionID) ?? { commands: 0, fileEdits: 0, fails: 0, first: null, last: null, workdir: null, parentId: null, forkSessionId: null, title: null, directory: null, idleOutcome: null, createdAt: null, updatedAt: null, lastIdleAt: null, lastBusyAt: null, cost: null, costReported: true, tokens: null }
    if (record.kind === "file-edit") entry.fileEdits += 1
    else entry.commands += 1
    if (record.outcome === "failure" || record.outcome === "error") entry.fails += 1
    if (ts && (!entry.first || ts < entry.first)) entry.first = ts
    if (ts && (!entry.last || ts > entry.last)) entry.last = ts
    if (!entry.workdir && typeof record.workdir === "string") entry.workdir = record.workdir
    by.set(record.sessionID, entry)
  }
  if (invalid > 0) options.warnings?.push(unrenderableWarning(invalid))
  // One batched session_v2 read (100 ids per query, never N+1) fills stored
  // directories (tool-call rows carry no workdir) and the additive summary
  // the --json export carries. Columns are picked from PRAGMA so minimal
  // stores without the newer columns degrade to nulls, not failures.
  const ids = [...by.keys()]
  if (ids.length > 0) {
    try {
      const db = new Database(options.dbPath ?? DEFAULT_DB_PATH, { readonly: true })
      try {
        const wanted = ["directory", "parent_id", "fork_session_id", "title", "idle_outcome", "time_created", "time_updated", "time_busy", "time_idle", "cost", "tokens_input", "tokens_output", "tokens_reasoning", "tokens_cache_read", "tokens_cache_write"]
        const present = new Set((db.query("PRAGMA table_info(session_v2)").all() as { name: unknown }[]).flatMap((r) => (typeof r.name === "string" ? [r.name] : [])))
        const selected = wanted.filter((c) => present.has(c))
        const selectList = ["id", ...selected].join(", ")
        const numOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null)
        for (let i = 0; i < ids.length; i += 100) {
          const batch = ids.slice(i, i + 100)
          const placeholders = batch.map(() => "?").join(",")
          const rows = db.query("SELECT " + selectList + " FROM session_v2 WHERE id IN (" + placeholders + ") LIMIT 100").all(...batch) as Record<string, unknown>[]
          for (const row of rows) {
            if (typeof row.id !== "string") continue
            const entry = by.get(row.id)
            if (!entry) continue
            if (typeof row.directory === "string" && row.directory.length > 0) {
              if (!entry.workdir) entry.workdir = row.directory
              entry.directory = row.directory
            }
            if (typeof row.parent_id === "string" && row.parent_id.length > 0) entry.parentId = row.parent_id
            if (typeof row.fork_session_id === "string" && row.fork_session_id.length > 0) entry.forkSessionId = row.fork_session_id
            if (typeof row.title === "string" && row.title.length > 0) entry.title = row.title
            if (typeof row.idle_outcome === "string" && row.idle_outcome.length > 0) entry.idleOutcome = row.idle_outcome
            entry.createdAt = epochIso(row.time_created)
            entry.updatedAt = epochIso(row.time_updated)
            entry.lastBusyAt = epochIso(row.time_busy)
            entry.lastIdleAt = epochIso(row.time_idle)
            entry.cost = numOrNull(row.cost)
            if (selected.some((c) => c.startsWith("tokens_"))) {
              entry.tokens = {
                input: numOrNull(row.tokens_input) ?? 0, output: numOrNull(row.tokens_output) ?? 0,
                reasoning: numOrNull(row.tokens_reasoning) ?? 0, cacheRead: numOrNull(row.tokens_cache_read) ?? 0,
                cacheWrite: numOrNull(row.tokens_cache_write) ?? 0,
              }
            }
            entry.costReported = costReported({ cost: entry.cost, tokens: entry.tokens })
          }
        }
      } finally {
        db.close()
      }
    } catch {
      // the stored summary is best-effort; rows render without it
    }
  }
  return [...by.entries()]
    .map(([sessionID, info]) => ({ sessionID, ...info }))
    .filter((entry) => !options.dir || (typeof entry.workdir === "string" && entry.workdir.startsWith(options.dir)))
    .map((entry) => ({ ...entry, workdir: entry.workdir === null ? null : maskText(entry.workdir), directory: entry.directory === null ? null : maskText(entry.directory), title: entry.title === null ? null : maskText(entry.title) }))
    .sort((a, b) => (b.last ?? "").localeCompare(a.last ?? ""))
}

/** Read digest: which files were read most, by whom, which line ranges. */
export type ReadStat = {
  path: string
  reads: number
  agents: string[]
  ranges: string[]
  /** Records carrying outputBytes (the sized denominator). */
  sizedRuns: number
  /** Sum of outputBytes over sized records; null when sizedRuns is 0
   * (unknown is never a fabricated 0; sizedRuns carries the distinction). */
  outputBytes: number | null
  /** Sum of tokensEst (estimate, bytes/4 at the producer) over sized
   * records; null when no sized record carried one. */
  tokensEst: number | null
  /** Sum of recorded durationMs over timed records; null when none timed. */
  durationMs: number | null
}

export const readDigest = (records: EnrichedRecord[]): ReadStat[] => {
  const by = new Map<string, { reads: number; agents: Set<string>; ranges: Set<string>; sizedRuns: number; outputBytes: number; tokensEst: number; tokensSeen: boolean; durationMs: number; timedRuns: number }>()
  for (const record of records) {
    if (record.kind !== "tool-call" || record.tool !== "read") continue
    let path: string | null = null
    let range: string | null = null
    if (typeof record.args === "string") {
      try {
        const args = JSON.parse(record.args) as unknown
        const dict = asDict(args)
        if (dict && typeof dict.path === "string") {
          path = dict.path
          const offset = typeof dict.offset === "number" ? dict.offset : null
          const limit = typeof dict.limit === "number" ? dict.limit : null
          if (offset !== null) range = limit !== null ? `${offset}-${offset + limit}` : `${offset}-`
        }
      } catch {
        continue
      }
    }
    if (!path) continue
    const entry = by.get(path) ?? { reads: 0, agents: new Set<string>(), ranges: new Set<string>(), sizedRuns: 0, outputBytes: 0, tokensEst: 0, tokensSeen: false, durationMs: 0, timedRuns: 0 }
    entry.reads += 1
    const agent = agentOf(record)
    if (agent) entry.agents.add(agent)
    if (range) entry.ranges.add(range)
    const sizedBytes = sizeOf(record, "outputBytes")
    if (sizedBytes !== null) {
      entry.sizedRuns += 1
      entry.outputBytes += sizedBytes
      const sizedTokens = sizeOf(record, "tokensEst")
      if (sizedTokens !== null) { entry.tokensEst += sizedTokens; entry.tokensSeen = true }
    }
    const duration = durationOf(record)
    if (duration !== null) { entry.durationMs += duration; entry.timedRuns += 1 }
    by.set(path, entry)
  }
  return [...by.entries()]
    .map(([path, info]) => ({ path: maskText(path), reads: info.reads, agents: [...info.agents], ranges: [...info.ranges].slice(0, 5), sizedRuns: info.sizedRuns, outputBytes: info.sizedRuns > 0 ? info.outputBytes : null, tokensEst: info.sizedRuns > 0 && info.tokensSeen ? info.tokensEst : null, durationMs: info.timedRuns > 0 ? info.durationMs : null }))
    .sort((a, b) => b.reads - a.reads)
}

/** Test-runner signatures get a verdict line (their last output line). */
const TEST_RUNNER_HINTS = ["pytest", "tsx --test", "pnpm test", "npm test", "go test", "cargo test", "jest", "vitest", "mocha", "tsc ", "typecheck"]

export const verdictLine = (signatureText: string, excerpt: string | null): string | null => {
  if (!excerpt) return null
  if (!TEST_RUNNER_HINTS.some((hint) => signatureText.includes(hint))) return null
  const lines = excerpt.split("\n").map((l) => l.trim()).filter((l) => l.length > 0)
  if (lines.length === 0) return null
  const last = lines[lines.length - 1]
  return last.length > 120 ? last.slice(0, 120) : last
}

/** Session meta from opencode.db: title, cost, tokens, line-change summary, turn counts. */
export type SessionMeta = {
  sessionID: string
  title: string | null
  directory: string | null
  cost: number | null
  /** False when the store recorded cost 0 while real tokens were spent (the
   * provider reports no price): `cost` is not a trustworthy $0. */
  costReported: boolean
  tokens: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number } | null
  additions: number | null
  deletions: number | null
  files: number | null
  userTurns: number
  assistantTurns: number
  compactions: number
  lastWord: string | null
  models: string[]
  /** Mean per-request prompt tokens over assistants carrying tokens. */
  avgContextTokens: number | null
  maxContextTokens: number | null
  /** cacheRead / (input+cacheRead+cacheWrite) summed over tokened assistants. */
  cacheHitRate: number | null
  /** False when no cache-write tokens were reported (provider does not
   * report writes); the cache hit rate then has no write side. */
  cacheWriteReported: boolean
  /** Direct subagent children + ancestor depth (bounded parent walk). */
  fanOut: { children: number; depth: number | null }
  /** session_v2 parent_id (spawn tree link); null when absent/no parent. */
  parentId: string | null
  /** session_v2 fork_session_id (fork source); null when absent/not a fork. */
  forkSessionId: string | null
  /** session_v2 idle_outcome (succeeded/failed/interrupted); null when the
   * session has not gone idle. The sibling time_busy/time_idle columns are
   * epoch-ms timestamps of the LAST busy/idle transition (overwritten per
   * turn, verified live), not accumulated durations, so no busy/idle
   * duration is emitted: a total cannot be derived from them honestly. */
  idleOutcome: string | null
  /** session_v2 lifecycle timestamps (ISO-8601 UTC); null when absent. Last transitions, not durations. */
  createdAt: string | null
  updatedAt: string | null
  lastIdleAt: string | null
  lastBusyAt: string | null
  /** session_v2 agent column (the session agent itself, as opposed to the
   * last assistant message agent); null when absent. */
  sessionAgent: string | null
  /** session_v2 model column parsed to its model id; null when absent. */
  sessionModel: string | null
  /** Seq in the SOURCE session of the fork boundary message
   * (fork_boundary.messageID); null when not a fork or unresolved. */
  forkBoundarySeq: number | null
}

export const sessionMeta = async (options: { dbPath?: string; sessionID: string }): Promise<{ meta: SessionMeta | null; warning: string | null }> => {
  const empty: SessionMeta = {
    sessionID: options.sessionID, title: null, directory: null, cost: null, costReported: true,
    tokens: null, additions: null, deletions: null, files: null, userTurns: 0, assistantTurns: 0, compactions: 0, lastWord: null, models: [],
    avgContextTokens: null, maxContextTokens: null, cacheHitRate: null, cacheWriteReported: false, fanOut: { children: 0, depth: null }, parentId: null, forkSessionId: null, idleOutcome: null, createdAt: null, updatedAt: null, lastIdleAt: null, lastBusyAt: null, sessionAgent: null, sessionModel: null, forkBoundarySeq: null,
  }
  try {
    const { Database } = await import("bun:sqlite")
    const db = new Database(options.dbPath ?? DEFAULT_DB_PATH, { readonly: true })
    try {
      const row = db.query("SELECT title, directory, cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write, summary_additions, summary_deletions, summary_files FROM session_v2 WHERE id = ?").get(options.sessionID) as Dict | null
      if (!row) return { meta: null, warning: "session not in db" }
      const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null)
      const meta: SessionMeta = {
        ...empty,
        title: typeof row.title === "string" ? maskText(row.title) : null,
        directory: typeof row.directory === "string" ? maskText(row.directory) : null,
        cost: num(row.cost),
        tokens: {
          input: num(row.tokens_input) ?? 0, output: num(row.tokens_output) ?? 0,
          reasoning: num(row.tokens_reasoning) ?? 0, cacheRead: num(row.tokens_cache_read) ?? 0,
          cacheWrite: num(row.tokens_cache_write) ?? 0,
        },
        additions: num(row.summary_additions), deletions: num(row.summary_deletions), files: num(row.summary_files),
      }
      meta.costReported = costReported(meta)
      let forkNote: string | null = null
      meta.cacheWriteReported = (meta.tokens?.cacheWrite ?? 0) > 0
      try {
        const counts = db.query("SELECT type, COUNT(*) AS n FROM session_message WHERE session_id = ? GROUP BY type").all(options.sessionID) as { type: unknown; n: unknown }[]
        for (const c of counts) {
          if (c.type === "user" && typeof c.n === "number") meta.userTurns = c.n
          if (c.type === "assistant" && typeof c.n === "number") meta.assistantTurns = c.n
          if (c.type === "compaction" && typeof c.n === "number") meta.compactions = c.n
        }
      } catch {
        // turn counts are best-effort
      }
      try {
        const promptExpr = "COALESCE(json_extract(data,'$.tokens.input'),0) + COALESCE(json_extract(data,'$.tokens.cache.read'), json_extract(data,'$.tokens.cacheRead'), 0) + COALESCE(json_extract(data,'$.tokens.cache.write'), json_extract(data,'$.tokens.cacheWrite'), 0)"
        const agg = db.query(`SELECT COUNT(*) AS n, AVG(${promptExpr}) AS avgPrompt, MAX(${promptExpr}) AS maxPrompt, SUM(COALESCE(json_extract(data,'$.tokens.input'),0)) AS inSum, SUM(COALESCE(json_extract(data,'$.tokens.cache.read'), json_extract(data,'$.tokens.cacheRead'), 0)) AS readSum, COALESCE(SUM(COALESCE(json_extract(data,'$.tokens.cache.write'), json_extract(data,'$.tokens.cacheWrite'), 0)), 0) AS writeSum FROM session_message WHERE session_id = ? AND type = 'assistant' AND json_extract(data,'$.tokens.input') IS NOT NULL`).get(options.sessionID) as Dict | null
        if (agg && typeof agg.n === "number" && agg.n > 0) {
          if (typeof agg.avgPrompt === "number" && Number.isFinite(agg.avgPrompt)) meta.avgContextTokens = Math.round(agg.avgPrompt)
          if (typeof agg.maxPrompt === "number" && Number.isFinite(agg.maxPrompt)) meta.maxContextTokens = agg.maxPrompt
          const inSum = typeof agg.inSum === "number" ? agg.inSum : 0
          const readSum = typeof agg.readSum === "number" ? agg.readSum : 0
          const writeSum = typeof agg.writeSum === "number" ? agg.writeSum : 0
          const denom = inSum + readSum + writeSum
          meta.cacheHitRate = denom > 0 ? Number((readSum / denom).toFixed(4)) : null
          if (typeof writeSum === "number" && writeSum > 0) meta.cacheWriteReported = true
        }
      } catch {
        // context aggregates are best-effort
      }
      try {
        const lastRows = db.query("SELECT data FROM session_message WHERE session_id = ? AND type = 'assistant' ORDER BY seq DESC LIMIT 5").all(options.sessionID) as { data: unknown }[]
        for (const row of lastRows) {
          if (typeof row.data !== "string") continue
          try {
            const data = JSON.parse(row.data) as unknown
            const content = asDict(data)?.content
            if (Array.isArray(content)) {
              for (const part of content) {
                const text = asDict(part)?.text
                if (typeof text === "string" && text.trim().length > 0) {
                  const single = text.replace(/\s+/g, " ").trim()
                  const maskedSingle = maskText(single)
                  meta.lastWord = maskedSingle.length > 500 ? maskedSingle.slice(0, 500) : maskedSingle
                  break
                }
              }
            }
          } catch {
            continue
          }
          if (meta.lastWord) break
        }
      } catch {
        // last word is best-effort
      }
      try {
        const modelRows = db.query("SELECT DISTINCT json_extract(data,'$.model.id') AS m FROM session_message WHERE session_id = ? AND type = 'assistant' AND m IS NOT NULL LIMIT 10").all(options.sessionID) as { m: unknown }[]
        for (const row of modelRows) {
          if (typeof row.m === "string" && !meta.models.includes(maskText(row.m))) meta.models.push(maskText(row.m))
        }
      } catch {
        // models are best-effort
      }
      try {
        const graph = db.query("SELECT parent_id AS parentId, fork_session_id AS forkSessionId FROM session_v2 WHERE id = ?").get(options.sessionID) as Dict | null
        if (graph) {
          if (typeof graph.parentId === "string" && graph.parentId.length > 0) meta.parentId = graph.parentId
          if (typeof graph.forkSessionId === "string" && graph.forkSessionId.length > 0) meta.forkSessionId = graph.forkSessionId
        }
      } catch {
        // parent/fork columns are best-effort (older/minimal stores lack them)
      }
      try {
        const extraCols = (db.query("PRAGMA table_info(session_v2)").all() as { name: unknown }[]).flatMap((r) => (typeof r.name === "string" ? [r.name] : []))
        const wanted = ["agent", "model", "idle_outcome", "fork_boundary", "time_created", "time_updated", "time_busy", "time_idle"].filter((c) => extraCols.includes(c))
        if (wanted.length > 0) {
          const extra = db.query("SELECT " + wanted.join(", ") + " FROM session_v2 WHERE id = ?").get(options.sessionID) as Dict | null
          if (extra) {
            if (typeof extra.agent === "string" && extra.agent.length > 0) meta.sessionAgent = maskText(extra.agent)
            if (typeof extra.idle_outcome === "string" && extra.idle_outcome.length > 0) meta.idleOutcome = maskText(extra.idle_outcome)
            meta.createdAt = epochIso(extra.time_created)
            meta.updatedAt = epochIso(extra.time_updated)
            meta.lastBusyAt = epochIso(extra.time_busy)
            meta.lastIdleAt = epochIso(extra.time_idle)
            if (typeof extra.model === "string" && extra.model.length > 0) {
              let modelId: string | null = null
              try {
                const parsed = asDict(JSON.parse(extra.model) as unknown)
                if (parsed && typeof parsed.id === "string" && parsed.id.length > 0) modelId = parsed.id
              } catch {
                modelId = extra.model
              }
              meta.sessionModel = modelId !== null && modelId.length > 0 ? maskText(modelId) : maskText(extra.model)
            }
            if (typeof extra.fork_boundary === "string" && extra.fork_boundary.length > 0) {
              let boundaryID: string | null = null
              try {
                const parsed = asDict(JSON.parse(extra.fork_boundary) as unknown)
                if (parsed && typeof parsed.messageID === "string" && parsed.messageID.length > 0) boundaryID = parsed.messageID
              } catch {
                boundaryID = null
              }
              const sourceID = meta.forkSessionId ?? options.sessionID
              const seqRow = boundaryID !== null ? db.query("SELECT seq AS seq FROM session_message WHERE session_id = ? AND id = ?").get(sourceID, boundaryID) as Dict | null : null
              if (seqRow && typeof seqRow.seq === "number" && Number.isFinite(seqRow.seq)) meta.forkBoundarySeq = seqRow.seq
              else forkNote = "fork boundary unresolved: messageID not found in source session; forkBoundarySeq unavailable"
            }
          }
        }
      } catch {
        // agent/model/outcome/fork-boundary columns are best-effort (older/minimal stores lack them)
      }
      try {
        const childRow = db.query("SELECT COUNT(*) AS n FROM session_v2 WHERE parent_id = ?").get(options.sessionID) as Dict | null
        const childCount = typeof childRow?.n === "number" && Number.isFinite(childRow.n) ? childRow.n : 0
        meta.fanOut = { children: childCount, depth: null }
        if (meta.parentId === null) {
          meta.fanOut.depth = 0
        } else {
          let cur: string | null = meta.parentId
          let steps = 0
          let ok = true
          const seen = new Set<string>([options.sessionID])
          while (cur !== null) {
            if (seen.has(cur)) { ok = false; break }
            seen.add(cur)
            steps += 1
            if (steps > 32) { ok = false; break }
            const prow = db.query("SELECT parent_id AS p FROM session_v2 WHERE id = ?").get(cur) as Dict | null
            if (prow === null) { ok = false; break }
            cur = typeof prow.p === "string" && prow.p.length > 0 ? prow.p : null
          }
          meta.fanOut.depth = ok ? steps : null
        }
      } catch {
        // fan-out is best-effort (older/minimal stores lack the graph columns)
      }
      return { meta, warning: forkNote }
    } finally {
      db.close()
    }
  } catch (error) {
    return { meta: null, warning: `meta unreadable: ${maskText(String(error).slice(0, 120))}` }
  }
}

/** A recorded cost of exactly 0 beside real token usage means the provider
 * reported no price, not a free run. Single source for the human line and the
 * `costReported` JSON field. */
export const costReported = (meta: { cost: number | null; tokens: SessionMeta["tokens"] }): boolean => {
  if (meta.cost !== 0) return true
  if (meta.tokens === null) return true
  return meta.tokens.input + meta.tokens.output + meta.tokens.reasoning === 0
}

export type TokenCounts = {
  input?: number | null
  cacheRead?: number | null
  cacheWrite?: number | null
  cache?: { read?: number | null; write?: number | null } | null
}

/** Per-request prompt tokens: input + cache.read + cache.write (Q1). Null
 * when the row carries no token input — absent is never counted as 0. */
export const promptOf = (tokens: TokenCounts | null | undefined): number | null => {
  if (!tokens || tokens.input === null || tokens.input === undefined) return null
  const read = tokens.cacheRead ?? tokens.cache?.read ?? 0
  const write = tokens.cacheWrite ?? tokens.cache?.write ?? 0
  return tokens.input + read + write
}

/** cacheRead / (input+cacheRead+cacheWrite); null when the denominator is 0. */
export const cacheHitRateOf = (tokens: TokenCounts | null | undefined): number | null => {
  const prompt = promptOf(tokens)
  if (prompt === null || prompt <= 0) return null
  return (tokens?.cacheRead ?? tokens?.cache?.read ?? 0) / prompt
}

/** Token counts in thousands for the cost line: 12500 -> `12.5k`, 900 -> `900`. */
const tokensK = (value: number): string => (value >= 1000 ? `${(value / 1000).toFixed(1).replace(/\.0$/, "")}k` : String(value))

export const formatMeta = (meta: SessionMeta): string => {
  const out = [`session: ${meta.sessionID}`]
  if (meta.title) out.push(`title: ${meta.title}`)
  if (meta.directory) out.push(`dir: ${meta.directory}`)
  if (meta.cost !== null) {
    const tokens = meta.tokens
    out.push(
      costReported(meta)
        ? `cost: $${meta.cost.toFixed(4)}`
        : `cost: not reported (0 recorded; ${tokensK(tokens?.input ?? 0)} in, ${tokensK(tokens?.output ?? 0)} out)`,
    )
  }
  if (meta.tokens) out.push(`token: in=${meta.tokens.input} out=${meta.tokens.output} reason=${meta.tokens.reasoning} cache=${meta.tokens.cacheRead}/${meta.tokens.cacheWrite}`)
  if (meta.cacheHitRate !== null) out.push(`cache: hit ${(meta.cacheHitRate * 100).toFixed(1)}%${meta.cacheWriteReported ? "" : " (write unreported)"}`)
  if (meta.avgContextTokens !== null || meta.maxContextTokens !== null) out.push(`context: avg ${meta.avgContextTokens ?? "?"} tok, max ${meta.maxContextTokens ?? "?"} tok`)
  if (meta.additions !== null || meta.deletions !== null) out.push(`changes: +${meta.additions ?? "?"} -${meta.deletions ?? "?"} (${meta.files ?? "?"} files)`)
  out.push(`turns: ${meta.userTurns} user / ${meta.assistantTurns} assistant${meta.compactions > 0 ? ` / ${meta.compactions} compaction` : ""}`)
  if (meta.idleOutcome) out.push(`outcome: ${meta.idleOutcome}`)
  if (meta.createdAt) out.push(`created: ${meta.createdAt}`)
  if (meta.updatedAt) out.push(`updated: ${meta.updatedAt}`)
  if (meta.lastIdleAt) out.push(`last idle: ${meta.lastIdleAt}`)
  if (meta.lastBusyAt) out.push(`last busy: ${meta.lastBusyAt}`)
  if (meta.sessionAgent) out.push(`agent: ${meta.sessionAgent}`)
  if (meta.sessionModel) out.push(`session model: ${meta.sessionModel}`)
  if (meta.lastWord) out.push(`last word: ${meta.lastWord}`)
  if (meta.parentId) out.push(`parent: ${meta.parentId}`)
  if (meta.forkSessionId) out.push(`fork: ${meta.forkSessionId}${meta.forkBoundarySeq !== null && meta.forkBoundarySeq !== undefined ? " · boundary seq " + meta.forkBoundarySeq : ""}`)
  if (meta.fanOut.children > 0) out.push(`fan-out: ${meta.fanOut.children} children${meta.fanOut.depth !== null ? ` · depth ${meta.fanOut.depth}` : ""}`)
  if (meta.models.length > 0) out.push(`models: ${meta.models.join(", ")}`)
  return out.join("\n")
}

export const formatReads = (stats: ReadStat[]): string =>
  stats
    .map((s) => `${s.reads}x ${s.path}${s.agents.length > 0 ? ` (${s.agents.join("+")})` : ""}${s.ranges.length > 0 ? ` [lines: ${s.ranges.join(", ")}]` : ""}${s.sizedRuns > 0 && s.tokensEst !== null ? " · ~" + s.tokensEst + " tok" : ""}`)
    .join("\n")

export const formatSessions = (sessions: SessionInfo[]): string => {
  const byDir = new Map<string, SessionInfo[]>()
  for (const s of sessions) {
    const key = s.workdir ?? "(no dir)"
    const list = byDir.get(key) ?? []
    list.push(s)
    byDir.set(key, list)
  }
  const out: string[] = []
  for (const [dir, list] of byDir) {
    out.push(`## ${maskText(dir)}`)
    for (const s of list) {
      out.push(`${s.sessionID} — ${s.commands} commands${s.fileEdits > 0 ? ` + ${s.fileEdits} files` : ""}${s.fails > 0 ? `, ${s.fails} failed` : ""} | ${s.first ?? "?"} → ${s.last ?? "?"}${formatLifecycle(s)}`)
    }
  }
  return out.join("\n")
}

/** Child sessions via parent_id (subagent work), bounded. */
export const childSessions = async (options: { dbPath?: string; sessionID: string }): Promise<string[]> => {
  try {
    const { Database } = await import("bun:sqlite")
    const db = new Database(options.dbPath ?? DEFAULT_DB_PATH, { readonly: true })
    try {
      const found: string[] = []
      let frontier = [options.sessionID]
      for (let depth = 0; depth < 5 && frontier.length > 0 && found.length < 20; depth += 1) {
        const placeholders = frontier.map(() => "?").join(",")
        const rows = db.query(`SELECT id FROM session_v2 WHERE parent_id IN (${placeholders}) LIMIT 20`).all(...frontier) as { id: unknown }[]
        frontier = []
        for (const row of rows) {
          if (typeof row.id === "string" && row.id !== options.sessionID && !found.includes(row.id)) {
            found.push(row.id)
            frontier.push(row.id)
          }
        }
      }
      return found
    } finally {
      db.close()
    }
  } catch {
    return []
  }
}
export const groupByTask = (records: EnrichedRecord[]): TaskGroup[] => {
  const groups = new Map<string, EnrichedRecord[]>()
  for (const record of records) {
    const key = typeof record.taskRef === "string" && record.taskRef.length > 0 ? record.taskRef : "(no task)"
    const list = groups.get(key) ?? []
    list.push(record)
    groups.set(key, list)
  }
  const output = [...groups.entries()].reverse().map(([taskRef, list]) => {
    const seen = new Map<string, GroupedLine>()
    const lines: GroupedLine[] = []
    for (const record of list) {
      const permCmd =
        record.kind === "permission" && typeof record.action === "string" ? `permit ${record.action}` : null
      const toolCallCmd =
        record.kind === "tool-call" && typeof record.tool === "string"
          ? `${record.tool}${typeof record.args === "string" && record.args.length > 0 ? ` ${record.args}` : ""}`
          : null
      const fileEditCmd =
        record.kind === "file-edit" && typeof record.path === "string" ? `edit ${record.path}` : null
      const raw = permCmd ?? toolCallCmd ?? fileEditCmd ?? (typeof record.command === "string" ? record.command : null)
      // Raw text feeds the signature (heredoc stripping needs newlines) and the
      // dedupe key; only the display copy is masked, so masking can never split
      // or merge a group.
      const full = raw ? raw.replace(/\s+/g, " ").trim() : "unknown"
      const shown = shownRecordText(record, full)
      const sig = signature(raw ?? full)
      const outcome = outcomeOf(record)
      const dupKey = `${sig}\n${outcome}`
      const existing = seen.get(dupKey)
      const intent = typeof record.intent === "string" && record.intent.length > 0 ? record.intent : null
      const messageID = typeof record.messageID === "string" ? record.messageID : null
      const agent = agentOf(record)
      const sess = typeof record.sessionID === "string" ? record.sessionID.slice(0, 13) : null
      const model = record.model && typeof record.model.id === "string" ? record.model.id : null
      const logModel = typeof record.logModel === "string" && record.logModel.length > 0 ? maskText(record.logModel) : null
      const excerpt = typeof record.excerpt === "string" && record.excerpt.length > 0 ? record.excerpt : null
      const result = typeof record.result === "string" && record.result.length > 0 ? record.result : null
      if (existing) {
        existing.runs += 1
        const mergedDuration = durationOf(record)
        if (mergedDuration !== null) {
          existing.durationTotalMs += mergedDuration
          existing.durationMaxMs = Math.max(existing.durationMaxMs, mergedDuration)
          existing.timedRuns += 1
        }
        const mergedBytes = sizeOf(record, "outputBytes")
        if (mergedBytes !== null) {
          existing.outputBytesTotal += mergedBytes
          existing.sizedRuns += 1
        }
        const mergedTokens = sizeOf(record, "tokensEst")
        if (mergedTokens !== null) existing.tokensEstTotal += mergedTokens
        const mergedChars = sizeOf(record, "outputChars")
        if (mergedChars !== null) existing.outputCharsTotal += mergedChars
        const mergedInput = sizeOf(record, "inputBytes")
        if (mergedInput !== null) existing.inputBytesTotal += mergedInput
        if (record.truncated === true) existing.truncatedRuns += 1
        if (agent && !existing.agents.includes(agent) && existing.agents.length < 3) existing.agents.push(agent)
        if (sess && !existing.sessions.includes(sess) && existing.sessions.length < 5) existing.sessions.push(sess)
        if (model && !existing.models.includes(model) && existing.models.length < 3) existing.models.push(model)
        if (logModel && !existing.logModels.includes(logModel) && existing.logModels.length < 3) existing.logModels.push(logModel)
        if (!existing.variants.includes(shown) && existing.variants.length < MAX_STORED_VARIANTS) existing.variants.push(shown)
        const shownExcerpt = excerpt ? maskText(excerpt) : null
        const shownResult = result ? maskJsonText(result) : null
        const shownIntent = intent ? maskText(intent) : null
        if (shownExcerpt !== null && !existing.excerpts.includes(shownExcerpt) && existing.excerpts.length < 2) existing.excerpts.push(shownExcerpt)
        if (shownResult !== null && !existing.results.includes(shownResult) && existing.results.length < 2) existing.results.push(shownResult)
        if (shownIntent !== null && !existing.intents.includes(shownIntent) && existing.intents.length < 2) existing.intents.push(shownIntent)
        if (messageID && !existing.messageIDs.includes(messageID) && existing.messageIDs.length < 5) existing.messageIDs.push(messageID)
        const mergeReason = recordFailReason(outcome, record)
        if (mergeReason !== null && !existing.failReasons.includes(mergeReason)) {
          if (existing.failReasons.length < 2) existing.failReasons.push(mergeReason)
          existing.failReasonCount += 1
        }
        if (existing.failReason === null && mergeReason !== null) {
          existing.failReason = mergeReason
          existing.failReasonSource = FAIL_REASON_SOURCE
        }
        continue
      }
      const reason = recordFailReason(outcome, record)
      const duration = durationOf(record)
      const line: GroupedLine = {
        ref: 0,
        signature: maskText(sig),
        outcome,
        runs: 1,
        agents: agent ? [agent] : [],
        sessions: sess ? [sess] : [],
        models: model ? [model] : [],
        logModels: logModel ? [logModel] : [],
        failReason: reason,
        failReasons: reason === null ? [] : [reason],
        failReasonCount: reason === null ? 0 : 1,
        failReasonSource: reason === null ? null : FAIL_REASON_SOURCE,
        variants: [shown],
        excerpts: excerpt ? [maskText(excerpt)] : [],
        results: result ? [maskJsonText(result)] : [],
        intents: intent ? [maskText(intent)] : [],
        messageIDs: messageID ? [messageID] : [],
        durationTotalMs: duration ?? 0,
        durationMaxMs: duration ?? 0,
        timedRuns: duration === null ? 0 : 1,
        outputBytesTotal: sizeOf(record, "outputBytes") ?? 0,
        tokensEstTotal: sizeOf(record, "tokensEst") ?? 0,
        outputCharsTotal: sizeOf(record, "outputChars") ?? 0,
        inputBytesTotal: sizeOf(record, "inputBytes") ?? 0,
        sizedRuns: sizeOf(record, "outputBytes") === null ? 0 : 1,
        truncatedRuns: record.truncated === true ? 1 : 0,
      }
      seen.set(dupKey, line)
      lines.push(line)
    }
    return {
      taskRef: maskText(taskRef),
      runs: list.length,
      fails: list.filter((record) => outcomeOf(record) === "failure" || outcomeOf(record) === "error").length,
      lines: lines.reverse(),
    }
  })
  // Refs follow the rendered order across every task group: a per-group
  // counter made `--show 1` ambiguous (every group had its own [1]).
  let nextRef = 1
  for (const group of output) {
    for (const line of group.lines) {
      line.ref = nextRef
      nextRef += 1
    }
  }
  return output
}

export const formatGrouped = (groups: TaskGroup[], full = false, withSession = false, sectionBudget?: number): string => {
  const clipText = (text: string, limit: number): string => {
    const stripped = stripEnvPrefix(text.replace(/\s+/g, " ").trim())
    const cap = sectionBudget ?? limit
    return stripped.length > cap ? stripped.slice(0, cap) : stripped
  }
  const out: string[] = []
  for (const group of groups) {
    out.push(`task: ${group.taskRef} (${group.runs} records${group.fails > 0 ? `, ${group.fails} failed` : ""})`)
    for (const line of group.lines) {
      const repeat = line.runs > 1 ? ` x${line.runs}` : ""
      const who = line.agents.length > 0 ? ` (${line.agents.join("+")})` : ""
      const reason =
        (line.outcome === "failure" || line.outcome === "error") && line.failReason
          ? line.failReasonCount > 1
            ? ` (reason: ${line.failReason}; +${line.failReasonCount - 1} more)`
            : ` (reason: ${line.failReason})`
          : ""
      const where = withSession && line.sessions.length > 0 ? ` [${line.sessions.join(",")}]` : ""
      const timing =
        line.timedRuns > 0
          ? ` · ${formatDuration(line.durationTotalMs)} (max ${formatDuration(line.durationMaxMs)})`
          : ""
      const size = line.sizedRuns > 0 ? ` · ~${line.tokensEstTotal} tok` : ""
      out.push(`  [${line.ref}]${who} ${line.signature} — ${line.outcome}${repeat}${reason}${where}${timing}${size}`)
      const rawMode = full && !sectionBudget
      for (const variant of line.variants.slice(0, full ? line.variants.length : MAX_SHOWN_VARIANTS)) {
        out.push(`      record: ${rawMode ? variant : clipText(variant, 130)}`)
      }
      if (!full && line.variants.length > MAX_SHOWN_VARIANTS) out.push(`      (+${line.variants.length - MAX_SHOWN_VARIANTS} more records --show ${line.ref})`)
      for (const intent of line.intents) out.push(`      intent: ${rawMode ? intent : clipText(intent, 160)}`)
      if ((line.outcome === "failure" || line.outcome === "error") && line.excerpts.length > 0) {
        const clip = line.excerpts[0].replace(/\s+/g, " ").trim()
        out.push(`      output: ${rawMode ? clip : clipText(clip, 300)}`)
      } else if (line.excerpts.length > 0) {
        const verdict = verdictLine(line.signature, line.excerpts[0])
        if (verdict) out.push(`      result: ${verdict}`)
      }
    }
  }
  return out.join("\n")
}

/** Parse byte budgets like 512, 1k, 4k, 1m. */
export const parseBytes = (value: string | undefined): number | null => {
  const bytes = parseAmountUnit(value, /^(\d+)\s*([km]?)$/i, { "": 1, k: 1024, m: 1024 * 1024 })
  if (bytes === null || bytes < 1 || !Number.isFinite(bytes)) return null
  return bytes
}

/** Full drill-down for one collapsed line: every stored variant, unclipped unless budgeted. */
export const showLine = (groups: TaskGroup[], ref: number, sectionBudget?: number): string => {
  const clipBody = (text: string): string => {
    const stripped = stripEnvPrefix(text.replace(/\s+/g, " ").trim())
    if (!sectionBudget || stripped.length <= sectionBudget) return stripped
    return stripped.slice(0, sectionBudget) + `\n…[+${stripped.length - sectionBudget} more chars]…`
  }
  const showBody = (text: string): string => (sectionBudget ? clipBody(text) : text)
  for (const group of groups) {
    const line = group.lines.find((l) => l.ref === ref)
    if (!line) continue
    const out: string[] = [
      `[${line.ref}] ${line.signature} — ${line.outcome} x${line.runs} (${group.taskRef})`,
    ]
    line.variants.forEach((variant, i) => {
      out.push(`--- record ${i + 1}/${line.variants.length} ---`)
      out.push(showBody(variant))
    })
    if ((line.outcome === "failure" || line.outcome === "error") && line.failReasons.length > 0) {
      out.push(`--- reasons (from command text) ---`)
      for (const item of line.failReasons) out.push(`- ${item}`)
      if (line.failReasonCount > line.failReasons.length) out.push(`(+${line.failReasonCount - line.failReasons.length} more)`)
    }
    if (line.intents.length > 0) {
      out.push(`--- intents ---`)
      for (const intent of line.intents) out.push(`- ${intent}`)
    }
    if (line.excerpts.length > 0) {
      line.excerpts.forEach((excerpt, i) => {
        out.push(`--- output ${i + 1}/${line.excerpts.length} ---`)
        out.push(showBody(excerpt))
      })
    }
    if (line.results.length > 0) {
      line.results.forEach((res, i) => {
        out.push(`--- result ${i + 1}/${line.results.length} ---`)
        out.push(showBody(res))
      })
    }
    if (line.messageIDs.length > 0) out.push(`messageIDs: ${line.messageIDs.join(",")}`)
    if (line.models.length > 0) out.push(`models: ${line.models.join(", ")}`)
    return out.join("\n")
  }
  return `line not found: ${ref}`
}


/** Total and worst recorded duration across the visible groups; null when nothing was timed. */
export const timedSummary = (groups: TaskGroup[]): string | null => {
  let total = 0
  let max = 0
  let runs = 0
  for (const group of groups) {
    for (const line of group.lines) {
      if (line.timedRuns === 0) continue
      total += line.durationTotalMs
      max = Math.max(max, line.durationMaxMs)
      runs += line.timedRuns
    }
  }
  if (runs === 0) return null
  return `time: ${formatDuration(total)} recorded across ${runs} records (max ${formatDuration(max)})`
}

/** Coverage of the store for a requested window: `pruned` means the window starts before the oldest record kept. */
export const logCoverage = (
  bounds: { firstMs: number; lastMs: number } | null,
  windowMs: number | null,
  now: number,
): { firstTimestamp: string; lastTimestamp: string; pruned: boolean } | null => {
  if (bounds === null) return null
  const cutoff = windowMs === null ? null : now - windowMs
  return {
    firstTimestamp: new Date(bounds.firstMs).toISOString(),
    lastTimestamp: new Date(bounds.lastMs).toISOString(),
    pruned: cutoff !== null && bounds.firstMs > cutoff,
  }
}

/**
 * First and last record timestamps still present in the log. The store keeps only the newest
 * rows under its byte/line cap, so a window older than `firstMs` lost records silently.
 */
export const readLogBounds = async (logPath: string): Promise<{ firstMs: number; lastMs: number } | null> => {
  let handle: Awaited<ReturnType<typeof open>> | null = null
  try {
    handle = await open(logPath, "r")
    const { size } = await handle.stat()
    if (size === 0) return null
    const window = 64 * 1024
    const head = Buffer.alloc(Math.min(size, window))
    await handle.read(head, 0, head.length, 0)
    const tailLength = Math.min(size, window)
    const tail = Buffer.alloc(tailLength)
    await handle.read(tail, 0, tailLength, size - tailLength)
    const tsOf = (line: string | undefined): number | null => {
      if (!line) return null
      try {
        const value = JSON.parse(line) as { timestamp?: unknown }
        const ms = typeof value.timestamp === "string" ? Date.parse(value.timestamp) : Number.NaN
        return Number.isFinite(ms) ? ms : null
      } catch {
        return null
      }
    }
    // Skip unparseable lines (a corrupt NUL run is possible at either edge),
    // so one bad boundary line cannot erase the coverage facts.
    const headLines = head.toString("utf8").split("\n")
    const tailLines = tail.toString("utf8").split("\n").filter((line) => line.trim().length > 0)
    const firstMs = headLines.map(tsOf).find((ms) => ms !== null) ?? null
    const lastMs = [...tailLines].reverse().map(tsOf).find((ms) => ms !== null) ?? null
    return firstMs !== null && lastMs !== null ? { firstMs, lastMs } : null
  } catch {
    return null
  } finally {
    await handle?.close()
  }
}
