/** ow skills: DB-only skill tool-call loads, per-skill/per-session
 * rollups, session graph roots, filters, masking and fail-closed reads. */

import { describe, expect, test } from "bun:test"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Database } from "bun:sqlite"

import { run } from "./cli"
import { skillsOf } from "./skills"

const H = 3_600_000
const M = 60_000

const V2_FULL = "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, slug TEXT NOT NULL, directory TEXT, version TEXT, title TEXT, agent TEXT, parent_id TEXT, fork_session_id TEXT, time_created INTEGER)"
const PART = "CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL, call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)"

const captureRun = async (argv: string[]): Promise<{ code: number; out: string; err: string }> => {
  const out: string[] = []
  const err: string[] = []
  const savedLog = console.log
  const savedError = console.error
  console.log = (...args: unknown[]): void => void out.push(args.map(String).join(" "))
  console.error = (...args: unknown[]): void => void err.push(args.map(String).join(" "))
  try {
    const code = await run(argv)
    return { code, out: out.join("\n"), err: err.join("\n") }
  } finally {
    console.log = savedLog
    console.error = savedError
  }
}

const newDb = async (prefix: string, schema: string[]): Promise<{ db: Database; dbPath: string; dir: string }> => {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  const dbPath = join(dir, "opencode.db")
  const db = new Database(dbPath)
  for (const sql of schema) db.run(sql)
  return { db, dbPath, dir }
}

const insertSession = (
  db: Database,
  s: { id: string; directory?: string | null; title?: string | null; agent?: string | null; parentId?: string | null },
): void => {
  db.prepare("INSERT INTO session_v2 (id, project_id, slug, directory, version, title, agent, parent_id) VALUES (?, 'p', 's', ?, 'v', ?, ?, ?)")
    .run(s.id, s.directory ?? null, s.title ?? null, s.agent ?? null, s.parentId ?? null)
}

const skillData = (
  id: string | undefined,
  status = "completed",
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  type: "tool",
  name: "skill",
  state: {
    status,
    ...(id === undefined ? {} : { input: id === null ? {} : { id } }),
    ...extra,
  },
})

const insertPart = (db: Database, sessionID: string, ordinal: number, time: unknown, data: Record<string, unknown>): void => {
  db.prepare("INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(`m_${sessionID}_${ordinal}`, sessionID, ordinal, typeof data.type === "string" ? data.type : "tool", null, time, 0, JSON.stringify(data))
}

type MainFixture = {
  dbPath: string
  t: { root1: number; root2: number; root3: number; root4: number; child1: number; child2: number; orphan: number; grand1: number }
}

const buildMainDb = async (): Promise<MainFixture> => {
  const { db, dbPath } = await newDb("ow-skills-", [V2_FULL, PART])
  const now = Date.now()
  const t = {
    root1: now - 5 * H,
    root2: now - 4 * H,
    root3: now - 3 * H,
    root4: now - 3 * H + M,
    child1: now - 2 * H,
    child2: now - H,
    orphan: now - 150 * M,
    grand1: now - 30 * M,
  }
  insertSession(db, { id: "ses_root", directory: "/repo/app", title: "Root task", agent: "build" })
  insertSession(db, { id: "ses_child", directory: "/repo/app/sub", title: "Child task", agent: "explore", parentId: "ses_root" })
  insertSession(db, { id: "ses_grand", directory: "/other/proj", title: null, agent: null, parentId: "ses_child" })
  insertSession(db, { id: "ses_empty", directory: "/repo/app", title: "Empty task", agent: "build" })
  insertPart(db, "ses_root", 0, t.root1, skillData("resai-testing", "completed"))
  insertPart(db, "ses_root", 1, t.root2, skillData("resai-testing", "error"))
  insertPart(db, "ses_root", 2, t.root3, skillData("", "completed"))
  insertPart(db, "ses_root", 3, t.root4, skillData(undefined, "completed"))
  insertPart(db, "ses_child", 0, t.child1, skillData("resai-testing", "completed"))
  insertPart(db, "ses_child", 1, t.child2, skillData("other-skill", "completed"))
  insertPart(db, "ses_child", 2, now - 5 * M, { type: "tool", name: "bash", state: { status: "completed", input: { command: "echo hi" }, output: "ignored" } })
  insertPart(db, "ses_child", 3, now - 4 * M, { type: "text", name: "skill", state: { input: { id: "should-ignore" } } })
  insertPart(db, "ses_grand", 0, t.grand1, skillData("other-skill", "error"))
  insertPart(db, "ses_orphan", 0, t.orphan, skillData("orphan-skill", "completed"))
  db.close()
  return { dbPath, t }
}

const iso = (ms: number): string => new Date(ms).toISOString()

describe("ow skills", () => {
  test("JSON envelope: root+child sessions, null bucket, error status, ordering, ignores non-skill/non-tool", async () => {
    const { dbPath, t } = await buildMainDb()
    const res = await captureRun(["skills", "--db", dbPath, "--json"])
    expect(res.code).toBe(0)
    expect(res.err).toBe("")
    const payload = JSON.parse(res.out) as Record<string, any>
    expect(Object.keys(payload)).toEqual(["schema", "window", "dir", "session", "totals", "skills", "sessions", "warnings"])
    expect(payload.schema).toBe(1)
    expect(payload.window).toBeNull()
    expect(payload.dir).toBeNull()
    expect(payload.session).toBeNull()
    expect(payload.warnings).toEqual([])
    expect(payload.totals).toEqual({ calls: 8, skills: 4, sessions: 4, errors: 2 })
    expect(payload.skills).toEqual([
      { id: "resai-testing", calls: 3, sessions: 2, errors: 1, firstAt: iso(t.root1), lastAt: iso(t.child1) },
      { id: "other-skill", calls: 2, sessions: 2, errors: 1, firstAt: iso(t.child2), lastAt: iso(t.grand1) },
      { id: null, calls: 2, sessions: 1, errors: 0, firstAt: iso(t.root3), lastAt: iso(t.root4) },
      { id: "orphan-skill", calls: 1, sessions: 1, errors: 0, firstAt: iso(t.orphan), lastAt: iso(t.orphan) },
    ])
    expect(payload.skills.map((s: any) => s.id)).not.toContain("should-ignore")
    expect(Object.keys(payload.skills[0])).toEqual(["id", "calls", "sessions", "errors", "firstAt", "lastAt"])
    expect(payload.sessions.map((s: any) => s.sessionID)).toEqual(["ses_grand", "ses_child", "ses_orphan", "ses_root"])
    const grand = payload.sessions[0]
    expect(Object.keys(grand)).toEqual(["sessionID", "title", "directory", "agent", "parentId", "rootId", "firstAt", "lastAt", "calls", "errors", "skills"])
    expect(grand).toMatchObject({
      sessionID: "ses_grand",
      title: null,
      directory: "/other/proj",
      agent: null,
      parentId: "ses_child",
      rootId: "ses_root",
      calls: 1,
      errors: 1,
      skills: [{ id: "other-skill", calls: 1, errors: 1, firstAt: iso(t.grand1), lastAt: iso(t.grand1) }],
    })
    expect(Object.keys(grand.skills[0])).toEqual(["id", "calls", "errors", "firstAt", "lastAt"])
    const child = payload.sessions[1]
    expect(child).toMatchObject({ sessionID: "ses_child", title: "Child task", agent: "explore", directory: "/repo/app/sub", parentId: "ses_root", rootId: "ses_root", calls: 2, errors: 0 })
    expect(child.skills.map((s: any) => s.id)).toEqual(["other-skill", "resai-testing"])
    const orphan = payload.sessions[2]
    expect(orphan).toMatchObject({ sessionID: "ses_orphan", title: null, directory: null, agent: null, parentId: null, rootId: null, calls: 1 })
    const root = payload.sessions[3]
    expect(root).toMatchObject({ sessionID: "ses_root", parentId: null, rootId: "ses_root", calls: 4, errors: 1 })
    expect(root.skills.map((s: any) => [s.id, s.calls, s.errors])).toEqual([["resai-testing", 2, 1], [null, 2, 0]])
  })

  test("human output follows the exact contract lines", async () => {
    const { dbPath, t } = await buildMainDb()
    const res = await captureRun(["skills", "--db", dbPath])
    expect(res.code).toBe(0)
    expect(res.err).toBe("")
    expect(res.out).toBe([
      "skills: 8 calls · 4 skills · 4 sessions · 2 errors · window: all",
      `  3x  resai-testing  2 sessions  last ${iso(t.child1)}  1 errors`,
      `  2x  other-skill  2 sessions  last ${iso(t.grand1)}  1 errors`,
      `  2x  <unknown>  1 sessions  last ${iso(t.root4)}`,
      `  1x  orphan-skill  1 sessions  last ${iso(t.orphan)}`,
      "sessions:",
      "  ses_grand  1 calls  -  -  /other/proj  child of ses_child",
      "  ses_child  2 calls  Child task  explore  /repo/app/sub  child of ses_root",
      "  ses_orphan  1 calls  -  -  -",
      "  ses_root  4 calls  Root task  build  /repo/app",
    ].join("\n"))
  })

  test("positional <session> scopes to that exact session only; zero-call known vs unknown", async () => {
    const { dbPath, t } = await buildMainDb()
    const scoped = await captureRun(["skills", "ses_child", "--db", dbPath, "--json"])
    expect(scoped.code).toBe(0)
    const payload = JSON.parse(scoped.out) as Record<string, any>
    expect(payload.session).toBe("ses_child")
    expect(payload.totals).toEqual({ calls: 2, skills: 2, sessions: 1, errors: 0 })
    expect(payload.sessions).toHaveLength(1)
    expect(payload.sessions[0]).toMatchObject({ sessionID: "ses_child", parentId: "ses_root", rootId: "ses_root", calls: 2 })
    expect(payload.sessions[0].skills.map((s: any) => s.id)).toEqual(["other-skill", "resai-testing"])
    expect(payload.skills.map((s: any) => s.id)).toEqual(["other-skill", "resai-testing"])
    expect(iso(t.child1)).toBeTruthy()

    const emptyScoped = await captureRun(["skills", "ses_empty", "--db", dbPath])
    expect(emptyScoped.code).toBe(0)
    expect(emptyScoped.err).toBe("")
    expect(emptyScoped.out).toBe(`no skill calls (store: ${dbPath}; window: all)`)

    const unknown = await captureRun(["skills", "ses_unknown", "--db", dbPath])
    expect(unknown.code).toBe(1)
    expect(unknown.out).toBe("")
    expect(unknown.err).toBe(`ow: skills: session not in db: ses_unknown (store: ${dbPath})`)

    const unknownJson = await captureRun(["skills", "ses_unknown", "--db", dbPath, "--json"])
    expect(unknownJson.code).toBe(1)
    expect(unknownJson.out).toBe("")
    expect(unknownJson.err).toContain("session not in db: ses_unknown")
  })

  test("--since window filters session_part time_created, echoes window and notice; boundary is inclusive", async () => {
    const { dbPath, t } = await buildMainDb()
    const res = await captureRun(["skills", "--db", dbPath, "--since", "90m", "--json"])
    expect(res.code).toBe(0)
    expect(res.err).toMatch(/^window: --since 90m \(cutoff \d{4}-\d{2}-\d{2}T/)
    const payload = JSON.parse(res.out) as Record<string, any>
    expect(payload.window.since).toBe("90m")
    expect(new Date(payload.window.cutoff).toISOString()).toBe(payload.window.cutoff)
    expect(payload.totals).toEqual({ calls: 2, skills: 1, sessions: 2, errors: 1 })
    expect(payload.skills).toEqual([
      { id: "other-skill", calls: 2, sessions: 2, errors: 1, firstAt: iso(t.child2), lastAt: iso(t.grand1) },
    ])
    expect(payload.sessions.map((s: any) => s.sessionID)).toEqual(["ses_grand", "ses_child"])
    expect(payload.sessions[1].calls).toBe(1)

    const human = await captureRun(["skills", "--db", dbPath, "--since", "90m"])
    expect(human.code).toBe(0)
    expect(human.out.split("\n")[0]).toMatch(/^skills: 2 calls · 1 skills · 2 sessions · 1 errors · window: --since 90m \(cutoff \d{4}-\d{2}-\d{2}T/)
    expect(human.err).toMatch(/^window: --since 90m \(cutoff /)

    const atBoundary = skillsOf({ dbPath, sinceMs: 60 * M, now: t.child2 + 60 * M })
    expect(atBoundary.ok).toBe(true)
    if (atBoundary.ok) expect(atBoundary.totals.calls).toBe(2)
    const pastBoundary = skillsOf({ dbPath, sinceMs: 60 * M, now: t.child2 + 60 * M + 1 })
    expect(pastBoundary.ok).toBe(true)
    if (pastBoundary.ok) expect(pastBoundary.totals.calls).toBe(1)
  })

  test("--dir filters session_v2.directory prefix; missing directories are excluded", async () => {
    const { dbPath } = await buildMainDb()
    const app = await captureRun(["skills", "--db", dbPath, "--dir", "/repo/app", "--json"])
    expect(app.code).toBe(0)
    const appPayload = JSON.parse(app.out) as Record<string, any>
    expect(appPayload.dir).toBe("/repo/app")
    expect(appPayload.totals).toEqual({ calls: 6, skills: 3, sessions: 2, errors: 1 })
    expect(appPayload.sessions.map((s: any) => s.sessionID)).toEqual(["ses_child", "ses_root"])

    const sub = await captureRun(["skills", "--db", dbPath, "--dir", "/repo/app/sub", "--json"])
    expect(sub.code).toBe(0)
    const subPayload = JSON.parse(sub.out) as Record<string, any>
    expect(subPayload.totals).toEqual({ calls: 2, skills: 2, sessions: 1, errors: 0 })
    expect(subPayload.sessions.map((s: any) => s.sessionID)).toEqual(["ses_child"])

    const none = await captureRun(["skills", "--db", dbPath, "--dir", "/nope"])
    expect(none.code).toBe(0)
    expect(none.err).toBe("")
    expect(none.out).toBe(`no skill calls (store: ${dbPath}; window: all; dir: /nope)`)

    const noneWindow = await captureRun(["skills", "--db", dbPath, "--dir", "/nope", "--since", "1d", "--json"])
    expect(noneWindow.code).toBe(0)
    const nonePayload = JSON.parse(noneWindow.out) as Record<string, any>
    expect(nonePayload.dir).toBe("/nope")
    expect(nonePayload.window.since).toBe("1d")
    expect(nonePayload.totals).toEqual({ calls: 0, skills: 0, sessions: 0, errors: 0 })
    expect(nonePayload.skills).toEqual([])
    expect(nonePayload.sessions).toEqual([])
    expect(nonePayload.warnings).toEqual([])
  })

  test("empty store output exact human line and zero JSON envelope", async () => {
    const { db, dbPath } = await newDb("ow-skills-empty-", [V2_FULL, PART])
    insertSession(db, { id: "ses_none", directory: "/w", title: "None", agent: "build" })
    db.close()
    const human = await captureRun(["skills", "--db", dbPath])
    expect(human.code).toBe(0)
    expect(human.err).toBe("")
    expect(human.out).toBe(`no skill calls (store: ${dbPath}; window: all)`)
    const jsonRes = await captureRun(["skills", "--db", dbPath, "--json"])
    expect(jsonRes.code).toBe(0)
    expect(JSON.parse(jsonRes.out)).toEqual({
      schema: 1,
      window: null,
      dir: null,
      session: null,
      totals: { calls: 0, skills: 0, sessions: 0, errors: 0 },
      skills: [],
      sessions: [],
      warnings: [],
    })
  })

  test("parent graph: rootId bounded ancestor walk (root, dangling parent, cycle, depth 32 ok, depth 33 null)", async () => {
    const { db, dbPath } = await newDb("ow-skills-graph-", [V2_FULL, PART])
    const t = Date.now() - H
    insertSession(db, { id: "g_root", directory: "/g" })
    insertSession(db, { id: "g_child", directory: "/g", parentId: "g_root" })
    insertSession(db, { id: "g_grand", directory: "/g", parentId: "g_child" })
    insertSession(db, { id: "g_dangling", directory: "/g", parentId: "g_missing" })
    insertSession(db, { id: "c_a", directory: "/g", parentId: "c_b" })
    insertSession(db, { id: "c_b", directory: "/g", parentId: "c_a" })
    insertSession(db, { id: "d32_0", directory: "/g" })
    for (let i = 1; i <= 32; i += 1) insertSession(db, { id: `d32_${i}`, directory: "/g", parentId: `d32_${i - 1}` })
    insertSession(db, { id: "d33_0", directory: "/g" })
    for (let i = 1; i <= 33; i += 1) insertSession(db, { id: `d33_${i}`, directory: "/g", parentId: `d33_${i - 1}` })
    insertPart(db, "g_root", 0, t, skillData("s-root"))
    insertPart(db, "g_child", 0, t + 1, skillData("s-child"))
    insertPart(db, "g_grand", 0, t + 2, skillData("s-grand"))
    insertPart(db, "g_dangling", 0, t + 3, skillData("s-dangling"))
    insertPart(db, "c_a", 0, t + 4, skillData("s-cycle"))
    insertPart(db, "d32_32", 0, t + 5, skillData("s-d32"))
    insertPart(db, "d33_33", 0, t + 6, skillData("s-d33"))
    db.close()
    const res = await captureRun(["skills", "--db", dbPath, "--json"])
    expect(res.code).toBe(0)
    const payload = JSON.parse(res.out) as Record<string, any>
    const byId = Object.fromEntries(payload.sessions.map((s: any) => [s.sessionID, s]))
    expect(byId.g_root).toMatchObject({ parentId: null, rootId: "g_root" })
    expect(byId.g_child).toMatchObject({ parentId: "g_root", rootId: "g_root" })
    expect(byId.g_grand).toMatchObject({ parentId: "g_child", rootId: "g_root" })
    expect(byId.g_dangling).toMatchObject({ parentId: "g_missing", rootId: null })
    expect(byId.c_a).toMatchObject({ parentId: "c_b", rootId: null })
    expect(byId.d32_32).toMatchObject({ parentId: "d32_31", rootId: "d32_0" })
    expect(byId.d33_33).toMatchObject({ parentId: "d33_32", rootId: null })
  })

  test("non-finite part time rows are skipped with a warning; valid rows still render", async () => {
    const { db, dbPath } = await newDb("ow-skills-nf-", [V2_FULL, PART])
    const now = Date.now()
    insertSession(db, { id: "ses_nf", directory: "/w" })
    insertPart(db, "ses_nf", 0, now - H, skillData("resai-testing"))
    insertPart(db, "ses_nf", 1, "not-a-number", skillData("bad-time"))
    db.close()
    const jsonRes = await captureRun(["skills", "--db", dbPath, "--json"])
    expect(jsonRes.code).toBe(0)
    const payload = JSON.parse(jsonRes.out) as Record<string, any>
    expect(payload.totals).toEqual({ calls: 1, skills: 1, sessions: 1, errors: 0 })
    expect(payload.skills.map((s: any) => s.id)).toEqual(["resai-testing"])
    expect(payload.warnings).toHaveLength(1)
    expect(payload.warnings[0]).toContain("non-finite")
    expect(jsonRes.err).toContain("warn: skipped 1 skill call row(s) with non-finite time_created")
    const human = await captureRun(["skills", "--db", dbPath])
    expect(human.code).toBe(0)
    expect(human.out).toContain("skills: 1 calls")
    expect(human.err).toContain("warn: skipped 1")
  })

  test("JS Date out-of-range time_created rows are skipped with the same warning", async () => {
    const { db, dbPath } = await newDb("ow-skills-range-", [V2_FULL, PART])
    const now = Date.now()
    insertSession(db, { id: "ses_range", directory: "/w" })
    insertPart(db, "ses_range", 0, now - H, skillData("resai-testing"))
    insertPart(db, "ses_range", 1, 9000000000000000, skillData("future-skill"))
    insertPart(db, "ses_range", 2, -9000000000000000, skillData("past-skill"))
    db.close()
    const jsonRes = await captureRun(["skills", "--db", dbPath, "--json"])
    expect(jsonRes.code).toBe(0)
    const payload = JSON.parse(jsonRes.out) as Record<string, any>
    expect(payload.totals).toEqual({ calls: 1, skills: 1, sessions: 1, errors: 0 })
    expect(payload.skills.map((s: any) => s.id)).toEqual(["resai-testing"])
    expect(payload.sessions[0].skills.map((s: any) => s.id)).toEqual(["resai-testing"])
    expect(payload.warnings).toHaveLength(1)
    expect(payload.warnings[0]).toContain("skipped 2 skill call row(s) with non-finite time_created")
    expect(jsonRes.err).toContain("warn: skipped 2 skill call row(s) with non-finite time_created")
    const human = await captureRun(["skills", "--db", dbPath])
    expect(human.code).toBe(0)
    expect(human.out).toContain("skills: 1 calls")
    expect(human.out).not.toContain("future-skill")
    expect(human.out).not.toContain("past-skill")
  })

  test("missing or unreadable session_v2 degrades without positional; refuses with positional", async () => {
    const { db, dbPath } = await newDb("ow-skills-nov2-", [PART])
    insertSessionRowless(db, "ses_nov2")
    db.close()
    const jsonRes = await captureRun(["skills", "--db", dbPath, "--json"])
    expect(jsonRes.code).toBe(0)
    const payload = JSON.parse(jsonRes.out) as Record<string, any>
    expect(payload.warnings).toHaveLength(1)
    expect(payload.warnings[0]).toContain("session_v2")
    expect(payload.sessions[0]).toMatchObject({ sessionID: "ses_nov2", title: null, directory: null, agent: null, parentId: null, rootId: null, calls: 1 })
    expect(jsonRes.err).toContain("warn:")
    const human = await captureRun(["skills", "--db", dbPath])
    expect(human.code).toBe(0)
    expect(human.out).toContain("  ses_nov2  1 calls  -  -  -")
    expect(human.err).toContain("session_v2 unavailable")
    const positional = await captureRun(["skills", "ses_nov2", "--db", dbPath])
    expect(positional.code).toBe(1)
    expect(positional.out).toBe("")
    expect(positional.err).toMatch(/^ow: skills unreadable: .+ \(store: .*opencode\.db\)$/)
  })

  test("absent session_v2 columns degrade to nulls without failing", async () => {
    const { db, dbPath } = await newDb("ow-skills-mincols-", ["CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT, slug TEXT, version TEXT)", PART])
    insertSessionMinimal(db, "ses_min")
    insertPart(db, "ses_min", 0, Date.now() - H, skillData("resai-testing"))
    db.close()
    const res = await captureRun(["skills", "--db", dbPath, "--json"])
    expect(res.code).toBe(0)
    const payload = JSON.parse(res.out) as Record<string, any>
    expect(payload.warnings).toEqual([])
    expect(payload.sessions[0]).toMatchObject({ sessionID: "ses_min", title: null, directory: null, agent: null, parentId: null, rootId: null, calls: 1 })
  })

  test("unreadable store, missing session_part and invalid DB fail closed with exit 1 and no stdout", async () => {
    const { db, dbPath, dir } = await newDb("ow-skills-bad-", [V2_FULL])
    db.close()
    const noPart = await captureRun(["skills", "--db", dbPath])
    expect(noPart.code).toBe(1)
    expect(noPart.out).toBe("")
    expect(noPart.err).toMatch(/^ow: skills unreadable: .+ \(store: .*\)$/)

    const missing = await captureRun(["skills", "--db", join(dir, "missing.db")])
    expect(missing.code).toBe(1)
    expect(missing.out).toBe("")
    expect(missing.err).toMatch(/^ow: skills unreadable: .+ \(store: .*missing\.db\)$/)

    const garbage = join(dir, "garbage.db")
    await writeFile(garbage, "not a sqlite database")
    const bad = await captureRun(["skills", "--db", garbage, "--json"])
    expect(bad.code).toBe(1)
    expect(bad.out).toBe("")
    expect(bad.err).toMatch(/^ow: skills unreadable: .+ \(store: .*garbage\.db\)$/)
  })

  test("flag guards and help (exit 2 for unrelated flags, bad --since, second positional)", async () => {
    const { dbPath } = await buildMainDb()
    for (const [argv, expected] of [
      [["skills", "--db", dbPath, "--log", "x.jsonl"], "--log cannot be used with skills"],
      [["skills", "--db", dbPath, "-n", "1"], "-n cannot be used with skills"],
      [["skills", "--db", dbPath, "--baseline", "b.json"], "--baseline cannot be used with skills"],
      [["skills", "--db", dbPath, "--since", "bogus"], "invalid --since: bogus"],
      [["skills", "ses_a", "extra", "--db", dbPath], "unexpected argument: extra"],
    ] as [string[], string][]) {
      const res = await captureRun(argv)
      expect(`${argv.join(" ")} → ${res.code}`).toBe(`${argv.join(" ")} → 2`)
      expect(res.out).toBe("")
      expect(res.err).toContain(expected)
    }
    const help = await captureRun(["skills", "--help"])
    expect(help.code).toBe(0)
    expect(help.out).toContain("usage: ow skills")
    expect(help.out).toContain("--since")
    expect(help.out).toContain("--dir")
    expect(help.out).toContain("--json")
    expect(help.out).toContain("example: ow skills")
    const helpAlias = await captureRun(["help", "skills"])
    expect(helpAlias.code).toBe(0)
    expect(helpAlias.out).toBe(help.out)
  })

  test("secret boundary: masks skill ids/title/directory/agent/echoes, merges masked ids, never emits tool output text", async () => {
    const { db, dbPath } = await newDb("ow-skills-masks-", [V2_FULL, PART])
    const now = Date.now()
    const secretIdA = "ghp_" + "a".repeat(24)
    const secretIdB = "sk-live-" + "b".repeat(24)
    const secretDir = "/work/GH_TOKEN=supersecretdir"
    insertSession(db, { id: "ses_sec", directory: secretDir, title: "API_TOKEN=supersecrettitle", agent: "agent_token=supersecretagent" })
    insertPart(db, "ses_sec", 0, now - 3 * H, skillData("resai-testing"))
    insertPart(db, "ses_sec", 1, now - 2 * H, skillData(secretIdA, "completed", {
      output: "SENTINEL_SKILL_OUTPUT_XYZ",
      content: [{ type: "text", text: "SENTINEL_CONTENT_XYZ" }],
    }))
    insertPart(db, "ses_sec", 2, now - H, skillData(secretIdB, "completed", {
      output: "SENTINEL_SKILL_OUTPUT_XYZ",
      content: [{ type: "text", text: "SENTINEL_CONTENT_XYZ" }],
    }))
    db.close()

    const jsonRes = await captureRun(["skills", "--db", dbPath, "--dir", secretDir, "--json"])
    expect(jsonRes.code).toBe(0)
    for (const secret of ["supersecretdir", "supersecrettitle", "supersecretagent", secretIdA, secretIdB, "SENTINEL_SKILL_OUTPUT_XYZ", "SENTINEL_CONTENT_XYZ"]) {
      expect(jsonRes.out).not.toContain(secret)
      expect(jsonRes.err).not.toContain(secret)
    }
    const payload = JSON.parse(jsonRes.out) as Record<string, any>
    expect(payload.dir).toBe("/work/GH_TOKEN=***")
    expect(payload.skills.map((s: any) => [s.id, s.calls, s.sessions])).toEqual([["***", 2, 1], ["resai-testing", 1, 1]])
    const session = payload.sessions[0]
    expect(session.title).toBe("API_TOKEN=***")
    expect(session.directory).toBe("/work/GH_TOKEN=***")
    expect(session.agent).toBe("agent_token=***")
    expect(session.skills.map((s: any) => [s.id, s.calls])).toEqual([["***", 2], ["resai-testing", 1]])

    const human = await captureRun(["skills", "--db", dbPath, "--dir", secretDir])
    expect(human.code).toBe(0)
    for (const secret of ["supersecretdir", "supersecrettitle", "supersecretagent", secretIdA, secretIdB, "SENTINEL"]) {
      expect(human.out).not.toContain(secret)
      expect(human.err).not.toContain(secret)
    }
    expect(human.out).toContain("  2x  ***  1 sessions  last ")
    expect(human.out).toContain("API_TOKEN=***")
    expect(human.out).toContain("/work/GH_TOKEN=***")

    const hostileUnknown = await captureRun(["skills", secretIdA, "--db", dbPath])
    expect(hostileUnknown.code).toBe(1)
    expect(hostileUnknown.out).toBe("")
    expect(hostileUnknown.err).not.toContain(secretIdA)
    expect(hostileUnknown.err).toBe(`ow: skills: session not in db: *** (store: ${dbPath})`)

    const emptyEcho = await captureRun(["skills", "--db", dbPath, "--dir", secretDir, "--since", "1m"])
    expect(emptyEcho.code).toBe(0)
    expect(emptyEcho.out).not.toContain("supersecretdir")
    expect(emptyEcho.out).toBe(`no skill calls (store: ${dbPath}; window: --since 1m; dir: /work/GH_TOKEN=***)`)
  })

  test("missing store path is masked in the error message", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ow-skills-GH_TOKEN=supersecretstore-"))
    const dbPath = join(dir, "missing.db")
    const res = await captureRun(["skills", "--db", dbPath])
    expect(res.code).toBe(1)
    expect(res.out).toBe("")
    expect(res.err).not.toContain("supersecretstore")
    expect(res.err).toContain("GH_TOKEN=***")
  })
})

const insertSessionRowless = (db: Database, sessionID: string): void => {
  insertPart(db, sessionID, 0, Date.now() - H, skillData("resai-testing"))
}

const insertSessionMinimal = (db: Database, sessionID: string): void => {
  db.prepare("INSERT INTO session_v2 (id, project_id, slug, version) VALUES (?, 'p', 's', 'v')").run(sessionID)
}
