import { open, readFile, stat } from "node:fs/promises"
import { dirname, join } from "node:path"
import { Database } from "bun:sqlite"

import { readOwnBuildSidecar, type UpBuildInfo } from "./build-info"
import { DEFAULT_DB_PATH, DEFAULT_LOG_PATH, maskText, readLogBounds } from "./join"

export { DEFAULT_DB_PATH, DEFAULT_LOG_PATH }

const isJsonLine = (line: string): boolean => {
  try {
    JSON.parse(line)
    return true
  } catch {
    return false
  }
}

export const RING_MAX_BYTES = 100 * 1024 * 1024
export const RING_MAX_LINES = 50_000
/** A shell log whose newest record is older than this is not flowing. */
export const STALE_LOG_MS = 24 * 60 * 60 * 1000

export type DoctorLine = { name: string; ok: boolean; detail: string }

/** Observer sidecar (`observer-state.json`, schema 1), written next to the log
 * by the plugin at start: the caps the RUNNING process actually enforces. */
export type ObserverState = {
  schema?: number
  pid?: number
  startedAt?: string
  maxBytes?: number
  maxLines?: number
  excerpts?: boolean
  excerptExcludedProjects?: number
  /** Cumulative pending-call evictions across processes (seeded at startup). */
  pendingEvictions?: number
}

/** Head `truncated` marker: what the ring discarded and the caps it applied. */
export type HeadMarker = { dropped?: number; at?: string; cap?: { bytes?: number; lines?: number } }

export type RingCaps = { maxBytes: number; maxLines: number; source: string }

const positive = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null

export const observerStatePath = (logPath: string): string => join(dirname(logPath), "observer-state.json")

/** Sidecar read: never throws (absent/unreadable -> null, an honest unknown). */
export const readObserverState = async (logPath: string): Promise<ObserverState | null> => {
  try {
    const parsed = JSON.parse(await readFile(observerStatePath(logPath), "utf8")) as unknown
    return typeof parsed === "object" && parsed !== null ? (parsed as ObserverState) : null
  } catch {
    return null
  }
}

/** The marker is the first line by construction; read the head window only and
 * accept the first parseable object carrying `kind: "truncated"`. */
export const readHeadMarker = async (logPath: string): Promise<HeadMarker | null> => {
  let handle: Awaited<ReturnType<typeof open>> | null = null
  try {
    handle = await open(logPath, "r")
    const { size } = await handle.stat()
    if (size === 0) return null
    const buffer = Buffer.alloc(Math.min(size, 64 * 1024))
    await handle.read(buffer, 0, buffer.length, 0)
    let parsedObjects = 0
    for (const line of buffer.toString("utf8").split("\n")) {
      if (!line.trim()) continue
      let value: unknown
      try {
        value = JSON.parse(line)
      } catch {
        continue
      }
      parsedObjects += 1
      if (typeof value === "object" && value !== null && (value as { kind?: unknown }).kind === "truncated") {
        return value as HeadMarker
      }
      if (parsedObjects >= 5) break
    }
    return null
  } catch {
    return null
  } finally {
    await handle?.close()
  }
}

/** Cap precedence: the running process's sidecar, then the head marker it wrote
 * when it rotated, then this build's defaults. The source is part of the fact:
 * a sidecar older than a config change reports what is actually enforced. */
export const resolveRingCaps = (state: ObserverState | null, marker: HeadMarker | null): RingCaps => {
  const stateBytes = positive(state?.maxBytes)
  const stateLines = positive(state?.maxLines)
  if (stateBytes !== null && stateLines !== null) {
    return { maxBytes: stateBytes, maxLines: stateLines, source: "sidecar observer-state.json" }
  }
  const markerBytes = positive(marker?.cap?.bytes)
  const markerLines = positive(marker?.cap?.lines)
  if (markerBytes !== null && markerLines !== null) {
    return { maxBytes: markerBytes, maxLines: markerLines, source: "head truncated marker" }
  }
  return { maxBytes: RING_MAX_BYTES, maxLines: RING_MAX_LINES, source: "built-in defaults" }
}

const formatBytes = (bytes: number): string =>
  bytes >= 1024 * 1024 ? `${Math.round(bytes / (1024 * 1024))}MB` : `${Math.round(bytes / 1024)}KB`
const formatLines = (lines: number): string => (lines >= 1000 ? `${Math.round(lines / 1000)}k` : String(lines))

/** Observer health: shell log growth, hook firing, ring buffer, intent DB. */
export const doctor = async (options: { logPath?: string; dbPath?: string; now?: number } = {}): Promise<DoctorLine[]> => {
  const lines: DoctorLine[] = []
  const logPath = options.logPath ?? DEFAULT_LOG_PATH
  const now = options.now ?? Date.now()
  try {
    const info = await stat(logPath)
    const text = await Bun.file(logPath).text()
    const rows = text.split("\n").filter((l) => l.trim().length > 0)
    const last = rows.length > 0 ? (() => { try { return (JSON.parse(rows[rows.length - 1]) as { timestamp?: unknown }).timestamp } catch { return null } })() : null
    const age = typeof last === "string" ? Math.max(0, Math.round((now - Date.parse(last)) / 1000)) : null
    const kinds = new Set<string>()
    for (const line of rows.slice(-500)) {
      try {
        const parsed = JSON.parse(line) as { kind?: unknown; command?: unknown }
        kinds.add(typeof parsed.kind === "string" ? parsed.kind : "shell")
      } catch {
        continue
      }
    }
    // Store facts a reader needs to judge coverage. Full scan of the log on
    // purpose: a single pass over ~75 MB measured ~160-200 ms, and a corrupt
    // line can sit anywhere (the live store has one mid-file), so head/tail
    // sampling would miss it. Bounds reuse readLogBounds (single source).
    const bounds = await readLogBounds(logPath)
    const newestMs = bounds === null ? null : bounds.lastMs
    const stale = newestMs !== null && now - newestMs > STALE_LOG_MS
    // A stale newest record means the hook stopped writing: that is a failing
    // health check (exit 1), not a quiet note.
    const hookDetail = kinds.size === 0
      ? "no records in last 500 lines"
      : stale
        ? `stale: newest record ${new Date(newestMs).toISOString()} (${Math.round((now - newestMs) / 3_600_000)}h ago, >24h); hook not flowing`
        : `flowing kinds: ${[...kinds].join(", ")}`
    lines.push({ name: "log", ok: true, detail: `growing: ${(info.size / 1024).toFixed(0)}KB/${rows.length} lines, last line ${age === null ? "unknown" : `${age}s ago`}` })
    lines.push({ name: "hook", ok: kinds.size > 0 && !stale, detail: hookDetail })
    const state = await readObserverState(logPath)
    const marker = await readHeadMarker(logPath)
    const caps = resolveRingCaps(state, marker)
    // Percent full is measured against what the RUNNING process enforces, never
    // against a constant this build happens to ship.
    const pctBytes = Math.min(99, Math.round((info.size / caps.maxBytes) * 100))
    const pctLines = Math.min(99, Math.round((rows.length / caps.maxLines) * 100))
    const pct = Math.max(pctBytes, pctLines)
    const corrupt = rows.length - rows.filter((l) => isJsonLine(l)).length
    const binding = pctLines >= pctBytes ? `line cap ${formatLines(caps.maxLines)}` : `byte cap ${formatBytes(caps.maxBytes)}`
    const span = bounds === null ? "span unknown" : `oldest ${new Date(bounds.firstMs).toISOString()}, newest ${new Date(bounds.lastMs).toISOString()}`
    const dropped = typeof marker?.dropped === "number" && Number.isFinite(marker.dropped) ? `; dropped ${marker.dropped} record(s) at the last rotation` : ""
    const observer = state === null
      ? ""
      : `; observer pid ${typeof state.pid === "number" ? state.pid : "?"} started ${typeof state.startedAt === "string" ? state.startedAt : "?"}`
    lines.push({
      name: "ring",
      ok: pct < 90,
      detail: `%${pct} full (${(info.size / 1024).toFixed(0)}KB/${rows.length} lines; cap ${formatBytes(caps.maxBytes)}/${formatLines(caps.maxLines)} from ${caps.source}); binding ${binding}; ${span}; ${corrupt} unparseable line(s)${dropped}${observer}`,
    })
    const pendingEvictions = typeof state?.pendingEvictions === "number" && Number.isFinite(state.pendingEvictions) && state.pendingEvictions > 0
      ? state.pendingEvictions
      : 0
    if (pendingEvictions > 0) {
      lines.push({ name: "pendingEvictions", ok: true, detail: `${pendingEvictions} pending call(s) evicted before their after-hook arrived (cumulative, observer-state.json)` })
    }
  } catch (error) {
    lines.push({ name: "log", ok: false, detail: `unreadable: ${maskText(String(error).slice(0, 120))}` })
    lines.push({ name: "hook", ok: false, detail: "no log" })
    lines.push({ name: "ring", ok: false, detail: "no log" })
  }
  try {
    const db = new Database(options.dbPath ?? DEFAULT_DB_PATH, { readonly: true })
    try {
      const tables = db.query("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('session_message','session_v2')").all() as { name: string }[]
      const names = tables.map((t) => t.name)
      const ok = names.includes("session_message") && names.includes("session_v2")
      lines.push({ name: "db", ok, detail: ok ? "session_message + session_v2 readable" : `missing tables (have: ${names.join(",") || "none"})` })
    } finally {
      db.close()
    }
  } catch (error) {
    lines.push({ name: "db", ok: false, detail: `cannot open: ${maskText(String(error).slice(0, 120))}` })
  }
  return lines
}

export const formatDoctor = (lines: DoctorLine[]): string =>
  lines.map((l) => `${l.ok ? "✓" : "✗"} ${l.name}: ${l.detail}`).join("\n")

/** `doctor --json` build identity (only short-8 forms reach the wire —
 * full sha/digest never emitted, no paths/execPath/secrets). */
export type DoctorIdentity = {
  installed: { sha8: string; dirty: boolean; time: string; binary8: string } | null
}

export const doctorIdentity = async (options: { installed?: UpBuildInfo | null } = {}): Promise<DoctorIdentity> => {
  const installed = options.installed !== undefined ? options.installed : await readOwnBuildSidecar()
  return {
    installed: installed === null ? null : { sha8: installed.sha.slice(0, 8), dirty: installed.dirty ?? false, time: installed.time, binary8: installed.digest.slice(0, 8) },
  }
}

/** Plain human identity line (printed outside `lines`, so the exit rule
 * in cli.ts never sees it). */
export const formatIdentity = (identity: DoctorIdentity): string[] => [
  identity.installed === null
    ? "identity: installed unknown (no sidecar)"
    : `identity: installed ${identity.installed.sha8} (binary ${identity.installed.binary8}, ${identity.installed.time}${identity.installed.dirty ? ", dirty" : ""})`,
]

if (import.meta.main) {
  const results = await doctor()
  console.log(formatDoctor(results))
  if (results.some((l) => !l.ok)) process.exit(1)
}
