/** ow stats: DB-only day/model/agent aggregates, --since window, guards. */

import { describe, expect, test } from "bun:test"
import { mkdtemp } from "node:fs/promises"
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
  const msg = db.prepare("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)")
  const now = Date.now()
  const hourAgo = now - 3_600_000
  const threeDaysAgo = now - 3 * 24 * 3_600_000
  const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10)
  const A = (id: string, at: number, data: unknown) => msg.run(id, "ses_s", "assistant", 1, at, 0, JSON.stringify(data))
  A("a1", hourAgo, { agent: "build", model: { id: "model-a" }, cost: 0.5, tokens: { input: 100, output: 10, reasoning: 0, cache: { read: 300, write: 100 } } })
  A("a2", hourAgo + 1000, { agent: "build", model: { id: "model-b" }, cost: 0.25, tokens: { input: 50, output: 5, reasoning: 0, cache: { read: 50, write: 0 } } })
  A("a3", hourAgo + 2000, { agent: "explore", model: { id: "model-a" }, tokens: { input: 200, output: 20, reasoning: 0, cache: { read: 0, write: 0 } } })
  A("a4", hourAgo + 3000, { agent: "build", model: { id: "model-a" } })
  A("a5", threeDaysAgo, { agent: "build", model: { id: "model-a" }, cost: 1, tokens: { input: 1000, output: 100, reasoning: 0, cache: { read: 1000, write: 0 } } })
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
    expect(payload.rows).toHaveLength(2)
    expect(payload.totals.requests).toBe(5)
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
    const human = await captureRun(["stats", "--db", dbPath])
    expect(human.code).toBe(0)
    expect(human.out).toContain("stats: window: all")
    expect(human.out).toContain(recent.date + ": 4 req")
    expect(human.out).toContain("total: 5 req")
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
  })
})
