/** ow skills: DB-only skill tool-call loads across sessions.
 * One scan of session_part tool parts named skill (same identity predicate
 * as context.skillLoads: tool part + $.state.input.id), joined to session_v2
 * metadata (title/directory/agent/parent_id) in batched reads. Output text
 * and content are never selected or emitted; skill ids, titles, directories
 * and agents are masked before grouping/output. Read-only database. */

import { Database } from "bun:sqlite"

import { DEFAULT_DB_PATH, maskText, type SinceWindow } from "./join"

export const SKILLS_SCHEMA = 1
const MAX_ANCESTOR_STEPS = 32

export type SkillSummary = {
  id: string | null
  calls: number
  sessions: number
  errors: number
  firstAt: string
  lastAt: string
}

export type SessionSkillSummary = {
  id: string | null
  calls: number
  errors: number
  firstAt: string
  lastAt: string
}

export type SkillSessionRow = {
  sessionID: string
  title: string | null
  directory: string | null
  agent: string | null
  parentId: string | null
  rootId: string | null
  firstAt: string
  lastAt: string
  calls: number
  errors: number
  skills: SessionSkillSummary[]
}

export type SkillsTotals = {
  calls: number
  skills: number
  sessions: number
  errors: number
}

export type SkillsOk = {
  skills: SkillSummary[]
  sessions: SkillSessionRow[]
  totals: SkillsTotals
  warnings: string[]
}

export type SkillsResult =
  | ({ ok: true } & SkillsOk)
  | { ok: false; kind: "missing" | "unreadable"; reason: string | null }

type SkillAcc = { calls: number; errors: number; first: number; last: number }
type SessionAcc = {
  sessionID: string
  calls: number
  errors: number
  first: number
  last: number
  skills: Map<string | null, SkillAcc>
}
type SessionMetaRow = {
  title: string | null
  directory: string | null
  agent: string | null
  parentId: string | null
}

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 160)
/** Largest integral millisecond value a JS Date can represent (±8.64e15 ms). */
const MAX_DATE_MS = 8_640_000_000_000_000
const asTimeMs = (value: unknown): number | null => {
  if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > MAX_DATE_MS) return null
  return Number.isFinite(new Date(value).getTime()) ? value : null
}
const isoAt = (ms: number): string => new Date(ms).toISOString()
const nonEmptyString = (value: unknown): string | null => (typeof value === "string" && value.length > 0 ? value : null)

const compareSkill = (a: { id: string | null; calls: number }, b: { id: string | null; calls: number }): number => {
  if (a.calls !== b.calls) return b.calls - a.calls
  if (a.id === b.id) return 0
  if (a.id === null) return 1
  if (b.id === null) return -1
  return a.id < b.id ? -1 : 1
}

const compareSessions = (a: SkillSessionRow, b: SkillSessionRow): number => {
  if (a.lastAt !== b.lastAt) return a.lastAt < b.lastAt ? 1 : -1
  return a.sessionID < b.sessionID ? -1 : a.sessionID > b.sessionID ? 1 : 0
}

/** Bounded ancestor walk over the session_v2 graph; null on a missing row,
 * dangling parent, cycle or depth > 32. A root session returns its own id. */
export const rootIdOf = (sessionID: string, graph: Map<string, string | null> | null): string | null => {
  if (graph === null || !graph.has(sessionID)) return null
  let current = sessionID
  const seen = new Set<string>([current])
  let steps = 0
  for (;;) {
    const parent = graph.get(current)
    if (parent === null) return current
    if (parent === undefined) return null
    if (seen.has(parent)) return null
    if (!graph.has(parent)) return null
    if (steps >= MAX_ANCESTOR_STEPS) return null
    steps += 1
    seen.add(parent)
    current = parent
  }
}

export const skillsOf = (options: {
  dbPath?: string
  sessionID?: string
  sinceMs?: number | null
  now?: number
  dir?: string
} = {}): SkillsResult => {
  let db: InstanceType<typeof Database>
  try {
    db = new Database(options.dbPath ?? DEFAULT_DB_PATH, { readonly: true })
  } catch (error) {
    return { ok: false, kind: "unreadable", reason: reasonOf(error) }
  }
  try {
    const now = options.now ?? Date.now()
    const sinceMs = typeof options.sinceMs === "number" && Number.isFinite(options.sinceMs) && options.sinceMs > 0 ? options.sinceMs : null
    const cutoff = sinceMs !== null ? now - sinceMs : null
    const clauses = [
      "COALESCE(json_extract(p.data,'$.type'), p.type) = 'tool'",
      "json_extract(p.data,'$.name') = 'skill'",
    ]
    const args: (string | number)[] = []
    if (options.sessionID !== undefined) {
      clauses.push("p.session_id = ?")
      args.push(options.sessionID)
    }
    if (cutoff !== null) {
      clauses.push("p.time_created >= ?")
      args.push(cutoff)
    }
    let partRows: { sessionID: unknown; partTime: unknown; skillId: unknown; status: unknown }[]
    try {
      partRows = db.query(
        "SELECT p.session_id AS sessionID, p.time_created AS partTime, json_extract(p.data,'$.state.input.id') AS skillId, json_extract(p.data,'$.state.status') AS status " +
        "FROM session_part p WHERE " + clauses.join(" AND "),
      ).all(...args) as { sessionID: unknown; partTime: unknown; skillId: unknown; status: unknown }[]
    } catch (error) {
      return { ok: false, kind: "unreadable", reason: reasonOf(error) }
    }

    const warnings: string[] = []
    let skipped = 0
    const sessionsMap = new Map<string, SessionAcc>()
    for (const row of partRows) {
      if (typeof row.sessionID !== "string" || row.sessionID.length === 0) continue
      const t = asTimeMs(row.partTime)
      if (t === null) { skipped += 1; continue }
      const skillId = nonEmptyString(row.skillId)
      const skillKey = skillId === null ? null : maskText(skillId)
      const isError = row.status === "error"
      const session = sessionsMap.get(row.sessionID) ?? {
        sessionID: row.sessionID,
        calls: 0,
        errors: 0,
        first: t,
        last: t,
        skills: new Map<string | null, SkillAcc>(),
      }
      session.calls += 1
      if (isError) session.errors += 1
      if (t < session.first) session.first = t
      if (t > session.last) session.last = t
      sessionsMap.set(row.sessionID, session)
      const skill = session.skills.get(skillKey) ?? { calls: 0, errors: 0, first: t, last: t }
      skill.calls += 1
      if (isError) skill.errors += 1
      if (t < skill.first) skill.first = t
      if (t > skill.last) skill.last = t
      session.skills.set(skillKey, skill)
    }
    if (skipped > 0) warnings.push(`skipped ${skipped} skill call row(s) with non-finite time_created`)

    const requestedIDs = new Set<string>(sessionsMap.keys())
    if (options.sessionID !== undefined) requestedIDs.add(options.sessionID)
    if (requestedIDs.size === 0) {
      return { ok: true, skills: [], sessions: [], totals: { calls: 0, skills: 0, sessions: 0, errors: 0 }, warnings }
    }

    const metaById = new Map<string, SessionMetaRow>()
    try {
      const info = db.query("PRAGMA table_info(session_v2)").all() as { name: unknown }[]
      const present = new Set(info.flatMap((r) => (typeof r.name === "string" ? [r.name] : [])))
      const wanted = ["title", "directory", "agent", "parent_id"]
      const selected = wanted.filter((c) => present.has(c))
      const selectList = ["id", ...selected].join(", ")
      const ids = [...requestedIDs]
      for (let i = 0; i < ids.length; i += 100) {
        const batch = ids.slice(i, i + 100)
        const placeholders = batch.map(() => "?").join(",")
        const rows = db.query(
          "SELECT " + selectList + " FROM session_v2 WHERE id IN (" + placeholders + ") LIMIT 100",
        ).all(...batch) as Record<string, unknown>[]
        for (const row of rows) {
          if (typeof row.id !== "string") continue
          metaById.set(row.id, {
            title: nonEmptyString(row.title),
            directory: nonEmptyString(row.directory),
            agent: nonEmptyString(row.agent),
            parentId: nonEmptyString(row.parent_id),
          })
        }
      }
    } catch (error) {
      const reason = reasonOf(error)
      if (options.sessionID !== undefined) return { ok: false, kind: "unreadable", reason }
      warnings.push(`session_v2 unavailable; metadata omitted: ${maskText(reason)}`)
    }
    if (options.sessionID !== undefined && !metaById.has(options.sessionID)) {
      return { ok: false, kind: "missing", reason: null }
    }

    const kept: SessionAcc[] = []
    for (const session of sessionsMap.values()) {
      const rawDirectory = metaById.get(session.sessionID)?.directory ?? null
      if (options.dir !== undefined && (rawDirectory === null || !rawDirectory.startsWith(options.dir))) continue
      kept.push(session)
    }

    let graph: Map<string, string | null> | null = null
    if (kept.length > 0) {
      try {
        const rows = db.query("SELECT id, parent_id FROM session_v2").all() as { id: unknown; parent_id: unknown }[]
        const map = new Map<string, string | null>()
        for (const row of rows) {
          if (typeof row.id !== "string" || row.id.length === 0) continue
          map.set(row.id, nonEmptyString(row.parent_id))
        }
        graph = map
      } catch {
        graph = null
      }
    }

    const sessionRows: SkillSessionRow[] = kept.map((session) => {
      const meta = metaById.get(session.sessionID)
      const directoryRaw = meta?.directory ?? null
      const inner = [...session.skills.entries()]
        .map(([id, acc]) => ({
          id,
          calls: acc.calls,
          errors: acc.errors,
          firstAt: isoAt(acc.first),
          lastAt: isoAt(acc.last),
        }))
        .sort(compareSkill)
      return {
        sessionID: session.sessionID,
        title: meta?.title != null ? maskText(meta.title) : null,
        directory: directoryRaw !== null ? maskText(directoryRaw) : null,
        agent: meta?.agent != null ? maskText(meta.agent) : null,
        parentId: meta?.parentId ?? null,
        rootId: rootIdOf(session.sessionID, graph),
        firstAt: isoAt(session.first),
        lastAt: isoAt(session.last),
        calls: session.calls,
        errors: session.errors,
        skills: inner,
      }
    }).sort(compareSessions)

    const globalSkills = new Map<string | null, { calls: number; errors: number; sessions: number; first: number; last: number }>()
    for (const session of kept) {
      for (const [id, acc] of session.skills) {
        const entry = globalSkills.get(id) ?? { calls: 0, errors: 0, sessions: 0, first: acc.first, last: acc.last }
        entry.calls += acc.calls
        entry.errors += acc.errors
        entry.sessions += 1
        if (acc.first < entry.first) entry.first = acc.first
        if (acc.last > entry.last) entry.last = acc.last
        globalSkills.set(id, entry)
      }
    }
    const skills: SkillSummary[] = [...globalSkills.entries()]
      .map(([id, entry]) => ({
        id,
        calls: entry.calls,
        sessions: entry.sessions,
        errors: entry.errors,
        firstAt: isoAt(entry.first),
        lastAt: isoAt(entry.last),
      }))
      .sort(compareSkill)

    const calls = sessionRows.reduce((sum, row) => sum + row.calls, 0)
    const errors = sessionRows.reduce((sum, row) => sum + row.errors, 0)
    return {
      ok: true,
      skills,
      sessions: sessionRows,
      totals: { calls, skills: skills.length, sessions: sessionRows.length, errors },
      warnings,
    }
  } catch (error) {
    return { ok: false, kind: "unreadable", reason: reasonOf(error) }
  } finally {
    db.close()
  }
}

/** Additive schema-1 envelope; echoed filters and store facts are masked. */
export const toSkillsJson = (
  result: SkillsOk,
  window: SinceWindow | null = null,
  dir: string | null = null,
  session: string | null = null,
): Record<string, unknown> => ({
  schema: SKILLS_SCHEMA,
  window: window === null ? null : { since: maskText(window.since), cutoff: window.cutoff },
  dir: dir === null ? null : maskText(dir),
  session: session === null ? null : maskText(session),
  totals: result.totals,
  skills: result.skills,
  sessions: result.sessions,
  warnings: result.warnings,
})

const windowText = (window: SinceWindow | null): string =>
  window === null ? "all" : `--since ${maskText(window.since)} (cutoff ${window.cutoff})`

export const formatSkills = (
  result: SkillsOk,
  options: { dbPath?: string; window?: SinceWindow | null; dir?: string | null } = {},
): string => {
  const window = options.window ?? null
  const dir = options.dir ?? null
  if (result.sessions.length === 0) {
    const store = maskText(options.dbPath ?? DEFAULT_DB_PATH)
    const dirPart = dir !== null ? `; dir: ${maskText(dir)}` : ""
    return `no skill calls (store: ${store}; window: ${window === null ? "all" : `--since ${maskText(window.since)}`}${dirPart})`
  }
  const t = result.totals
  const lines: string[] = [
    `skills: ${t.calls} calls · ${t.skills} skills · ${t.sessions} sessions · ${t.errors} errors · window: ${windowText(window)}`,
  ]
  for (const skill of result.skills) {
    const id = skill.id === null ? "<unknown>" : skill.id
    const errors = skill.errors > 0 ? `  ${skill.errors} errors` : ""
    lines.push(`  ${skill.calls}x  ${id}  ${skill.sessions} sessions  last ${skill.lastAt}${errors}`)
  }
  lines.push("sessions:")
  for (const session of result.sessions) {
    const parent = session.parentId !== null ? `  child of ${session.parentId}` : ""
    lines.push(
      `  ${session.sessionID}  ${session.calls} calls  ${session.title ?? "-"}  ${session.agent ?? "-"}  ${session.directory ?? "-"}${parent}`,
    )
  }
  return lines.join("\n")
}
