/** ow stats: DB-only day/model/agent aggregates, --since window, guards. */

import { describe, expect, test } from "bun:test"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Database } from "bun:sqlite"

import { run } from "./cli"

const MSG = "CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)"

const buildDb = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "ow-stats-"))
  const dbPath = join(dir, "opencode.db")
  const db = new Database(dbPath)
  db.run(MSG)
  db.run("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT)")
  db.run("INSERT INTO session_v2 (id, directory) VALUES ('ses_s', '/work/app')")
  const msg = db.prepare("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)")
  const now = Date.now()
  const hourAgo = now - 3_600_000
  const threeDaysAgo = now - 3 * 24 * 3_600_000
  const twoDaysAgo = now - 2 * 24 * 3_600_000
  const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10)
  const A = (id: string, at: number, data: unknown) => msg.run(id, "ses_s", "assistant", 1, at, 0, JSON.stringify(data))
  A("a1", hourAgo, { agent: "build", model: { id: "model-a" }, cost: 0.5, tokens: { input: 100, output: 10, reasoning: 0, cache: { read: 300, write: 100 } }, time: { created: hourAgo, firstToken: hourAgo + 1000, streamed: hourAgo + 1500, completed: hourAgo + 2000 } })
  A("a2", hourAgo + 1000, { agent: "build", model: { id: "model-b" }, cost: 0.25, tokens: { input: 50, output: 5, reasoning: 0, cache: { read: 50, write: 0 } }, time: { created: hourAgo + 1000, firstToken: hourAgo + 3000, completed: hourAgo + 3500 } })
  A("a3", hourAgo + 2000, { agent: "explore", model: { id: "model-a" }, tokens: { input: 200, output: 20, reasoning: 0, cache: { read: 0, write: 0 } } })
  A("a4", hourAgo + 3000, { agent: "build", model: { id: "model-a" } })
  A("a5", threeDaysAgo, { agent: "build", model: { id: "model-a" }, cost: 1, tokens: { input: 1000, output: 100, reasoning: 0, cache: { read: 1000, write: 0 } }, time: { created: threeDaysAgo, firstToken: threeDaysAgo + 4000, streamed: threeDaysAgo + 4500, completed: threeDaysAgo + 5000 } })
  A("a6", twoDaysAgo, { agent: "explore", model: { id: "model-b" }, cost: 0, tokens: { input: 10, output: 1, reasoning: 0, cache: { read: 90, write: 0 } }, time: { created: twoDaysAgo, firstToken: twoDaysAgo + 3000, streamed: twoDaysAgo + 4000, completed: twoDaysAgo + 4000 } })
  msg.run("c1", "ses_s", "compaction", 9, hourAgo + 5000, 0, JSON.stringify({ reason: "auto", summary: "s", model: { id: "model-a" } }))
  msg.run("c2", "ses_s", "compaction", 10, twoDaysAgo + 5000, 0, JSON.stringify({ reason: "auto", summary: "s", model: { id: "model-b" } }))
  msg.run("u1", "ses_s", "user", 2, hourAgo, 0, JSON.stringify({ text: "ignore me" }))
  db.close()
  return dbPath
}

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

describe("ow stats", () => {
  test("day rows with byModel/byAgent buckets; tokenless rows count as requests only", async () => {
    const dbPath = await buildDb()
    const result = await captureRun(["stats", "--db", dbPath, "--json"])
    expect(result.code).toBe(0)
    const payload = JSON.parse(result.out) as Record<string, any>
    expect(payload.schema).toBe(1)
    expect(payload.window).toBeNull()
    expect(payload.dir).toBeNull()
    expect(payload.rows).toHaveLength(3)
    expect(payload.totals.requests).toBe(6)
    const recent = payload.rows.find((r: any) => r.requests === 4)
    expect(recent).toBeDefined()
    expect(recent.date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    // tokened rows a1+a2+a3: prompt (500+100+200), cacheRead 350, out 35; a4 tokenless.
    expect(recent.promptTokens).toBe(800)
    expect(recent.cacheRead).toBe(350)
    expect(recent.cacheWrite).toBe(100)
    expect(recent.cacheHitRate).toBeCloseTo(350 / 800, 4)
    expect(recent.outputTokens).toBe(35)
    expect(recent.cost).toBeCloseTo(0.75, 10)
    expect(recent.byModel["model-a"].requests).toBe(3)
    expect(recent.byModel["model-a"].promptTokens).toBe(700)
    expect(recent.byModel["model-b"].requests).toBe(1)
    expect(recent.byAgent["build"].requests).toBe(3)
    expect(recent.byAgent["explore"].requests).toBe(1)
    expect(recent.byAgent["explore"].cost).toBeNull()
    // latency + cost coverage (a1/a2 timed; a3/a4 carry no time)
    expect(recent.costKnownRequests).toBe(2)
    expect(recent.costZeroRequests).toBe(0)
    expect(recent.compactions).toBe(1)
    expect(recent.byModel["model-a"].compactions).toBe(1)
    expect(recent.latency).toEqual({ requests: 2, ttftMsMed: 1500, ttftMsP90: 2000, streamMsMed: 500, totalMsMed: 2250 })
    const twoDays = payload.rows.find((r: any) => r.requests === 1 && r.costZeroRequests === 1)
    expect(twoDays).toBeDefined()
    expect(twoDays.costKnownRequests).toBe(1)
    expect(twoDays.compactions).toBe(1)
    expect(twoDays.latency.ttftMsMed).toBe(3000)
    expect(payload.totals.costKnownRequests).toBe(4)
    expect(payload.totals.costZeroRequests).toBe(1)
    expect(payload.totals.compactions).toBe(2)
    expect(payload.totals.latency.ttftMsMed).toBe(2500)
    expect(payload.byModelTotals["model-a"].requests).toBe(4)
    expect(payload.byModelTotals["model-b"].requests).toBe(2)
    const human = await captureRun(["stats", "--db", dbPath])
    expect(human.code).toBe(0)
    expect(human.out).toContain("stats: window: all")
    expect(human.out).toContain(recent.date + ": 4 req")
    expect(human.out).toContain("total: 6 req")
    expect(human.out).toContain("ttft med 2500ms")
    expect(human.out).toContain("cost known 4/6 (zero 1)")
    expect(human.out).toContain("compactions 2")
  })

  test("--since narrows to the recent day only", async () => {
    const dbPath = await buildDb()
    const result = await captureRun(["stats", "--since", "1d", "--db", dbPath, "--json"])
    expect(result.code).toBe(0)
    const payload = JSON.parse(result.out) as Record<string, any>
    expect(payload.rows).toHaveLength(1)
    expect(payload.totals.requests).toBe(4)
    expect(payload.window.since).toBe("1d")
    expect(result.err).toContain("window: --since 1d")
  })

  test("--dir scopes assistant and compaction rows by session_v2 directory prefix", async () => {
    const dbPath = await buildDb()
    const db = new Database(dbPath)
    db.run("INSERT INTO session_v2 (id, directory) VALUES (?, ?)", ["ses_other", "/tmp/other"])
    const msg = db.prepare("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)")
    const now = Date.now()
    msg.run("other1", "ses_other", "assistant", 1, now - 1000, 0, JSON.stringify({ agent: "build", model: { id: "model-other" }, cost: 0.1, tokens: { input: 7, output: 1 } }))
    msg.run("other2", "ses_other", "compaction", 2, now - 900, 0, JSON.stringify({ model: { id: "model-other" } }))
    db.close()
    const scoped = await captureRun(["stats", "--dir", "/work", "--db", dbPath, "--json"])
    expect(scoped.code).toBe(0)
    const payload = JSON.parse(scoped.out) as Record<string, any>
    expect(payload.dir).toBe("/work")
    expect(payload.totals.requests).toBe(6)
    expect(payload.totals.compactions).toBe(2)
    expect(JSON.stringify(payload)).not.toContain("model-other")
    const other = await captureRun(["stats", "--dir", "/tmp/other", "--db", dbPath, "--json"])
    expect(other.code).toBe(0)
    const otherPayload = JSON.parse(other.out) as Record<string, any>
    expect(otherPayload.dir).toBe("/tmp/other")
    expect(otherPayload.totals.requests).toBe(1)
    expect(otherPayload.totals.compactions).toBe(1)
    expect(otherPayload.byModelTotals["model-other"].requests).toBe(1)
    const human = await captureRun(["stats", "--dir", "/work", "--db", dbPath])
    expect(human.code).toBe(0)
    expect(human.out).toContain("dir: /work")
  })

  test("baseline: old snapshot pools per-day byModel; missing fields read absent, never 0", async () => {
    const dbPath = await buildDb()
    const dir = await mkdtemp(join(tmpdir(), "ow-stats-base-"))
    const basePath = join(dir, "base.json")
    await writeFile(basePath, JSON.stringify({ schema: 1, window: null, totals: { requests: 2, cost: 0.5, cacheHitRate: 0.1 }, rows: [{ date: "2026-01-01", byModel: { "model-a": { requests: 2, cacheRead: 100, promptTokens: 400, cost: 0.5, cacheHitRate: 0.25 } } }] }))
    const result = await captureRun(["stats", "--db", dbPath, "--json", "--baseline", basePath])
    expect(result.code).toBe(0)
    const payload = JSON.parse(result.out) as Record<string, any>
    expect(payload.baseline.path).toContain("base.json")
    expect(payload.baseline.delta.totals.requests).toBe(4)
    expect(payload.baseline.delta.totals.cost).toBeCloseTo(1.25, 10)
    expect(payload.baseline.delta.totals.cacheHitRate).toBeCloseTo(0.3966, 4)
    expect(payload.baseline.delta.totals.ttftMsMed).toBeNull()
    const modelA = payload.baseline.delta.byModel.find((m: any) => m.model === "model-a")
    expect(modelA.requests).toBe(2)
    expect(modelA.cost).toBeCloseTo(1, 10)
    expect(modelA.cacheHitRate).toBeCloseTo(0.2315, 4)
    expect(modelA.ttftMsMed).toBeNull()
    const modelB = payload.baseline.delta.byModel.find((m: any) => m.model === "model-b")
    expect(modelB.requests).toBeNull()
    expect(modelB.cost).toBeNull()
    const human = await captureRun(["stats", "--db", dbPath, "--baseline", basePath])
    expect(human.code).toBe(0)
    expect(human.out).toContain("baseline: ")
    expect(human.out).toContain("absent")
    expect(human.out).toContain("model-a:")
  })

  test("baseline: fresh snapshot deltas to zero; schema mismatch exits 2; unreadable exits 1", async () => {
    const dbPath = await buildDb()
    const snap = await captureRun(["stats", "--db", dbPath, "--json"])
    expect(snap.code).toBe(0)
    const dir = await mkdtemp(join(tmpdir(), "ow-stats-base-"))
    const snapPath = join(dir, "snap.json")
    await writeFile(snapPath, snap.out)
    const self = await captureRun(["stats", "--db", dbPath, "--json", "--baseline", snapPath])
    expect(self.code).toBe(0)
    const selfPayload = JSON.parse(self.out) as Record<string, any>
    expect(selfPayload.baseline.delta.totals).toEqual({ cost: 0, cacheHitRate: 0, requests: 0, ttftMsMed: 0 })
    const badPath = join(dir, "bad.json")
    await writeFile(badPath, JSON.stringify({ schema: 99, totals: {} }))
    const bad = await captureRun(["stats", "--db", dbPath, "--baseline", badPath])
    expect(bad.code).toBe(2)
    expect(bad.err).toContain("invalid baseline JSON")
    const missing = await captureRun(["stats", "--db", dbPath, "--baseline", join(dir, "nope.json")])
    expect(missing.code).toBe(1)
    expect(missing.err).toContain("baseline unreadable")
  })

  test("guards: positional and --log exit 2, unreadable db exits 1, help scopes", async () => {
    const dbPath = await buildDb()
    const positional = await captureRun(["stats", "ses_x", "--db", dbPath])
    expect(positional.code).toBe(2)
    expect(positional.err).toContain("stats takes no <session> argument")
    const logFlag = await captureRun(["stats", "--log", "x.jsonl", "--db", dbPath])
    expect(logFlag.code).toBe(2)
    expect(logFlag.err).toContain("--log cannot be used with stats")
    const missing = await captureRun(["stats", "--db", join(dbPath, "nope.db")])
    expect(missing.code).toBe(1)
    expect(missing.err).toContain("stats unreadable:")
    const help = await captureRun(["stats", "--help"])
    expect(help.code).toBe(0)
    expect(help.out).toContain("usage: ow stats")
    expect(help.out).toContain("--since")
    expect(help.out).toContain("--dir")
    expect(help.out).toContain("--baseline")
  })
})
