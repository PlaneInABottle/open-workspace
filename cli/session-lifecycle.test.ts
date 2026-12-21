import { describe, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Database } from "bun:sqlite"

import { run } from "./cli"
import { epochIso, formatLifecycle, formatMeta, listSessions, readSessionLifecycle, sessionMeta } from "./join"

const MS_CREATED = Date.parse("2026-12-20T10:00:00.000Z")
const MS_BUSY = Date.parse("2026-12-20T10:00:05.000Z")
const MS_IDLE = Date.parse("2026-12-20T10:05:09.000Z")
const MS_UPDATED = Date.parse("2026-12-20T10:05:10.000Z")

const captureRun = async (argv: string[]): Promise<{ code: number; out: string; err: string }> => {
  const out: string[] = []
  const err: string[] = []
  const savedLog = console.log
  const savedError = console.error
  console.log = (...args: unknown[]): void => {
    out.push(args.map(String).join(" "))
  }
  console.error = (...args: unknown[]): void => {
    err.push(args.map(String).join(" "))
  }
  try {
    const code = await run(argv)
    return { code, out: out.join("\n"), err: err.join("\n") }
  } finally {
    console.log = savedLog
    console.error = savedError
  }
}

const fixture = async (withLifecycle: boolean): Promise<{ dir: string; logPath: string; dbPath: string }> => {
  const dir = await mkdtemp(join(tmpdir(), "lifecycle-test-"))
  const logPath = join(dir, "events.jsonl")
  const dbPath = join(dir, "opencode.db")
  const stamp = new Date(MS_IDLE).toISOString()
  await writeFile(
    logPath,
    JSON.stringify({ sessionID: "ses_done", timestamp: stamp, workdir: "/w/resai", command: "echo ok", outcome: "success" }) + "\n",
  )
  const db = new Database(dbPath)
  if (withLifecycle) {
    db.run("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, title TEXT, idle_outcome TEXT, cost REAL, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER, time_created INTEGER, time_updated INTEGER, time_busy INTEGER, time_idle INTEGER, summary_additions INTEGER, summary_deletions INTEGER, summary_files INTEGER)")
    db.prepare("INSERT INTO session_v2 (id, directory, idle_outcome, cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write, time_created, time_updated, time_busy, time_idle) VALUES (?, ?, ?, 0, 1, 1, 0, 0, 0, ?, ?, ?, ?)").run("ses_done", "/w/resai", "succeeded", MS_CREATED, MS_UPDATED, MS_BUSY, MS_IDLE)
  } else {
    db.run("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, title TEXT, cost REAL, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER, summary_additions INTEGER, summary_deletions INTEGER, summary_files INTEGER)")
    db.prepare("INSERT INTO session_v2 (id, directory, cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write) VALUES (?, ?, 0, 1, 1, 0, 0, 0)").run("ses_done", "/w/resai")
  }
  db.close()
  return { dir, logPath, dbPath }
}

describe("epochIso", () => {
  test("converts positive finite epoch-ms and nulls everything else", () => {
    expect(epochIso(MS_IDLE)).toBe("2026-12-20T10:05:09.000Z")
    expect(epochIso(0)).toBeNull()
    expect(epochIso(-5)).toBeNull()
    expect(epochIso(Number.NaN)).toBeNull()
    expect(epochIso(Number.POSITIVE_INFINITY)).toBeNull()
    expect(epochIso(null)).toBeNull()
    expect(epochIso(undefined)).toBeNull()
    expect(epochIso("1797889215713")).toBeNull()
  })
})

describe("session_v2 lifecycle timestamps", () => {
  test("listSessions emits exact ISO timestamps and never duration fields", async () => {
    const { dir, logPath, dbPath } = await fixture(true)
    try {
      const [s] = await listSessions({ logPath, dbPath })
      expect(s).toMatchObject({
        sessionID: "ses_done",
        idleOutcome: "succeeded",
        createdAt: "2026-12-20T10:00:00.000Z",
        updatedAt: "2026-12-20T10:05:10.000Z",
        lastBusyAt: "2026-12-20T10:00:05.000Z",
        lastIdleAt: "2026-12-20T10:05:09.000Z",
      })
      const keys = Object.keys(s)
      expect(keys.some((k) => /duration|timeBusy|timeIdle/i.test(k))).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("sessions --json carries the additive keys with exact values", async () => {
    const { dir, logPath, dbPath } = await fixture(true)
    try {
      const { code, out } = await captureRun(["sessions", "--json", "--log", logPath, "--db", dbPath])
      expect(code).toBe(0)
      const payload = JSON.parse(out) as { schema: number; sessions: Record<string, unknown>[] }
      expect(payload.schema).toBe(1)
      expect(payload.sessions[0]).toMatchObject({ createdAt: "2026-12-20T10:00:00.000Z", lastIdleAt: "2026-12-20T10:05:09.000Z", idleOutcome: "succeeded" })
      expect(JSON.stringify(payload)).not.toMatch(/timeBusyMs|timeIdleMs|durationMs/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("sessions human line appends outcome and last idle", async () => {
    const { dir, logPath, dbPath } = await fixture(true)
    try {
      const { out } = await captureRun(["sessions", "--log", logPath, "--db", dbPath])
      expect(out).toContain("| outcome: succeeded · last idle: 2026-12-20T10:05:09.000Z")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("minimal store without lifecycle columns degrades to null, not failure", async () => {
    const { dir, logPath, dbPath } = await fixture(false)
    try {
      const [s] = await listSessions({ logPath, dbPath })
      expect(s).toMatchObject({ createdAt: null, updatedAt: null, lastIdleAt: null, lastBusyAt: null, idleOutcome: null })
      const { out } = await captureRun(["sessions", "--log", logPath, "--db", dbPath])
      expect(out).not.toContain("last idle")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("sessionMeta and formatMeta expose ISO timestamps and skip null ones", async () => {
    const { dir, dbPath } = await fixture(true)
    try {
      const { meta } = await sessionMeta({ dbPath, sessionID: "ses_done" })
      expect(meta).toMatchObject({ createdAt: "2026-12-20T10:00:00.000Z", updatedAt: "2026-12-20T10:05:10.000Z", lastBusyAt: "2026-12-20T10:00:05.000Z", lastIdleAt: "2026-12-20T10:05:09.000Z" })
      const text = formatMeta(meta!)
      expect(text).toContain("created: 2026-12-20T10:00:00.000Z")
      expect(text).toContain("updated: 2026-12-20T10:05:10.000Z")
      expect(text).toContain("last idle: 2026-12-20T10:05:09.000Z")
      expect(text).toContain("last busy: 2026-12-20T10:00:05.000Z")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("meta --json has no duration keys and nulls on a minimal store", async () => {
    const { dir, dbPath } = await fixture(false)
    try {
      const { meta } = await sessionMeta({ dbPath, sessionID: "ses_done" })
      expect(meta).toMatchObject({ createdAt: null, lastIdleAt: null })
      expect(Object.keys(meta!).some((k) => /duration|timeBusy|timeIdle/i.test(k))).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("formatLifecycle is empty when neither outcome nor idle is known", () => {
    expect(formatLifecycle({ idleOutcome: null, lastIdleAt: null })).toBe("")
    expect(formatLifecycle({ idleOutcome: "failed", lastIdleAt: null })).toBe(" | outcome: failed")
  })

  test("readSessionLifecycle is one batched map and tolerates a missing DB", async () => {
    const { dir, dbPath } = await fixture(true)
    try {
      const map = readSessionLifecycle(["ses_done", "ses_absent"], dbPath)
      expect(map.get("ses_done")).toEqual({ idleOutcome: "succeeded", createdAt: "2026-12-20T10:00:00.000Z", updatedAt: "2026-12-20T10:05:10.000Z", lastBusyAt: "2026-12-20T10:00:05.000Z", lastIdleAt: "2026-12-20T10:05:09.000Z" })
      expect(map.has("ses_absent")).toBe(false)
      expect(readSessionLifecycle(["x"], join(dir, "missing.db")).size).toBe(0)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe("show --tree lifecycle status", () => {
  test("tree --json adds idleOutcome/lastIdleAt beside sessionID/children on each node", async () => {
    const { dir, logPath, dbPath } = await fixture(true)
    try {
      const { code, out } = await captureRun(["show", "ses_done", "--tree", "--json", "--log", logPath, "--db", dbPath])
      expect(code).toBe(0)
      const payload = JSON.parse(out) as { tree: Record<string, unknown> }
      expect(payload.tree).toEqual({ sessionID: "ses_done", idleOutcome: "succeeded", lastIdleAt: "2026-12-20T10:05:09.000Z", children: [] })
      expect(JSON.stringify(payload)).not.toMatch(/timeBusyMs|timeIdleMs|durationMs/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("tree human header appends outcome and last idle", async () => {
    const { dir, logPath, dbPath } = await fixture(true)
    try {
      const { out } = await captureRun(["show", "ses_done", "--tree", "--log", logPath, "--db", dbPath])
      expect(out).toContain("session ses_done | outcome: succeeded · last idle: 2026-12-20T10:05:09.000Z")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
