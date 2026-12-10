/** ow context / ow compare: DB-only per-request growth, compaction
 * windows, level crossings, cache bands, and two-session deltas.
 * Fixture pattern follows observer-pipeline.test.ts. */

import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Database } from "bun:sqlite"

import { run } from "./cli"

const V2 = "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, workspace_id TEXT, parent_id TEXT, fork_session_id TEXT, fork_boundary TEXT, slug TEXT NOT NULL, directory TEXT NOT NULL, path TEXT, title TEXT, version TEXT NOT NULL, share_url TEXT, summary_additions INTEGER, summary_deletions INTEGER, summary_files INTEGER, summary_diffs TEXT, metadata TEXT, cost REAL DEFAULT 0 NOT NULL, tokens_input INTEGER DEFAULT 0 NOT NULL, tokens_output INTEGER DEFAULT 0 NOT NULL, tokens_reasoning INTEGER DEFAULT 0 NOT NULL, tokens_cache_read INTEGER DEFAULT 0 NOT NULL, tokens_cache_write INTEGER DEFAULT 0 NOT NULL)"
const MSG = "CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)"
const PART = "CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL, call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)"

const tokens = (input: number, output: number, read: number, write = 0, reasoning = 0) => ({
  tokens: { input, output, reasoning, cache: { read, write } },
})

const buildDb = async (withParts = true): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "ow-context-"))
  const dbPath = join(dir, "opencode.db")
  const db = new Database(dbPath)
  db.run(V2)
  db.run(MSG)
  if (withParts) db.run(PART)
  db.run("INSERT INTO session_v2 (id, project_id, slug, directory, version, cost) VALUES ('ses_ctx','p','s','/w','v',1.5)")
  db.run("INSERT INTO session_v2 (id, project_id, slug, directory, version, cost) VALUES ('ses_second','p','s','/w','v',0.5)")
  db.run("INSERT INTO session_v2 (id, project_id, slug, directory, version, cost, parent_id, fork_session_id) VALUES ('ses_tr','p','s','/w','v',2,'ses_parent','ses_fork')")
  db.run("INSERT INTO session_v2 (id, project_id, slug, directory, version, cost) VALUES ('ses_keep','p','s','/w','v',0.25)")
  const msg = db.prepare("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)")
  const M = (id: string, sid: string, type: string, seq: number, data: unknown) => msg.run(id, sid, type, seq, 1000 + seq, 0, JSON.stringify(data))
  M("m1", "ses_ctx", "user", 1, { text: "hello task" })
  M("m2", "ses_ctx", "assistant", 2, { agent: "build", model: { id: "model-a", providerID: "p" }, ...tokens(100, 10, 400, 0, 5) })
  M("m3", "ses_ctx", "assistant", 3, { agent: "build", model: { id: "model-a", providerID: "p" }, ...tokens(0, 5, 60000) })
  M("m4", "ses_ctx", "compaction", 4, { reason: "auto", summary: "0123456789".repeat(2), metadata: { keepID: "m1" } })
  M("m5", "ses_ctx", "assistant", 5, { agent: "build", model: { id: "model-b", providerID: "p" }, ...tokens(50, 5, 150) })
  M("m6", "ses_ctx", "assistant", 6, { agent: "build", content: [] })
  M("m7", "ses_second", "user", 1, { text: "other task" })
  M("m8", "ses_second", "assistant", 2, { agent: "explore", model: { id: "model-a", providerID: "p" }, ...tokens(100, 3, 0) })
  const synthBase = "\u015fablon ".repeat(20)
  M("m_tr1", "ses_tr", "user", 1, { text: "turkce gorev" })
  M("m_tr2", "ses_tr", "assistant", 2, { agent: "build", model: { id: "model-a", providerID: "p" }, cost: 0.25, ...tokens(93, 10, 0, 7, 0) })
  M("m_tr3", "ses_tr", "synthetic", 3, { text: synthBase + "AAAA" })
  M("m_tr4", "ses_tr", "synthetic", 4, { text: synthBase + "BBBB" })
  M("m_tr5", "ses_tr", "compaction", 5, { reason: "auto", summary: "\u00f6zet", metadata: { keepID: "m_tr1" } })
  M("m_tr6", "ses_tr", "assistant", 6, { agent: "build", model: { id: "model-a", providerID: "p" }, ...tokens(95, 5, 0, 0, 0) })
  M("m_tr7", "ses_tr", "assistant", 7, { agent: "build", model: { id: "model-a", providerID: "p" }, content: [{ type: "text", text: "inline \u015feker" }, { type: "tool", name: "shell", state: { output: "i\u00e7 \u00e7\u0131kt\u0131" } }] })
  M("m_k1", "ses_keep", "user", 1, { text: "keep gorev" })
  M("m_k2", "ses_keep", "assistant", 2, { agent: "build", model: { id: "model-a", providerID: "p" }, ...tokens(100, 5, 0, 0, 0) })
  M("m_k3", "ses_keep", "compaction", 3, { reason: "auto", summary: "\u00f6z", metadata: { keepID: "nope-missing" } })
  M("m_k4", "ses_keep", "assistant", 4, { agent: "build", model: { id: "model-a", providerID: "p" }, ...tokens(50, 5, 0, 0, 0) })
  if (withParts) {
    const part = db.prepare("INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    const P = (mid: string, sid: string, ord: number, data: unknown) => {
      const type = (data as { type: string }).type
      part.run(mid, sid, ord, type, null, 1000, 0, JSON.stringify(data))
    }
    P("m2", "ses_ctx", 0, { type: "reasoning", text: "think" })
    P("m2", "ses_ctx", 1, { type: "text", text: "answer" })
    P("m2", "ses_ctx", 2, { type: "tool", name: "shell", state: { status: "completed", output: "out!", content: [{ type: "text", text: "more" }] } })
    P("m3", "ses_ctx", 0, { type: "text", text: "x".repeat(100) })
    P("m5", "ses_ctx", 0, { type: "tool", name: "shell", state: { status: "completed", output: "yy", content: [] } })
    P("m6", "ses_ctx", 0, { type: "text", text: "ignore tokens" })
    P("m_tr2", "ses_tr", 0, { type: "reasoning", text: "", native: { reasoningEncryptedContent: "\u015f".repeat(20) } })
    P("m_tr2", "ses_tr", 1, { type: "text", text: "\u015feker" })
    P("m_tr2", "ses_tr", 2, { type: "tool", name: "shell", state: { status: "completed", output: "\u00e7\u0131kt\u0131" } })
  }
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

describe("ow context", () => {
  test("compaction before/after, crossing, bands, tokenless exclusion", async () => {
    const dbPath = await buildDb()
    const result = await captureRun(["context", "ses_ctx", "--db", dbPath, "--json"])
    expect(result.code).toBe(0)
    const payload = JSON.parse(result.out) as Record<string, any>
    expect(payload.schema).toBe(1)
    expect(payload.sessionID).toBe("ses_ctx")
    // tokenless assistant m6 excluded from requests and prompt totals
    expect(payload.totals.assistantRequests).toBe(3)
    expect(payload.totals.promptTokens).toBe(60700)
    expect(payload.totals.cacheRead).toBe(60550)
    expect(payload.totals.cost).toBe(1.5)
    expect(payload.models).toEqual(["model-a", "model-b"])
    expect(payload.agent).toBe("build")
    // compaction window: before is the last pre-compaction level, after is
    // the first post-compaction level over [keepSeq, compactionSeq) + summary
    expect(payload.compactions).toHaveLength(1)
    const comp = payload.compactions[0]
    expect(comp.seq).toBe(4)
    expect(comp.reason).toBe("auto")
    expect(comp.keepSeq).toBe(1)
    expect(comp.before).toMatchObject({ seq: 3, levelTokens: 60000 })
    expect(comp.after).toMatchObject({ seq: 5, levelTokens: 200 })
    expect(comp.deltaTokens).toBe(-59800)
    expect(comp.reductionPct).toBeCloseTo(99.67, 1)
    expect(comp.effective).toBe(true)
    const afterComp = Object.fromEntries(comp.after.composition.map((e: any) => [e.category, e.bytes]))
    expect(afterComp.user).toBe(10)
    expect(afterComp.compaction).toBe(20)
    expect(afterComp.tool).toBe(8)
    const toolEntry = comp.after.composition.find((e: any) => e.category === "tool")
    expect(toolEntry.byTool).toEqual([{ tool: "shell", bytes: 8, chars: 8, share: expect.any(Number) }])
    // crossing at 50k: second tokened request (m3, prompt 60000)
    const cross = payload.crossings.find((c: any) => c.threshold === 50000)
    expect(cross).toMatchObject({ seq: 3, requestsToReach: 2, levelTokens: 60000 })
    const notReached = payload.crossings.find((c: any) => c.threshold === 400000)
    expect(notReached).toMatchObject({ seq: null, requestsToReach: null, levelTokens: null })
    // bands
    const band0 = payload.bands[0]
    expect(band0).toMatchObject({ from: 0, to: 50000, requests: 2, avgPromptTokens: 350 })
    expect(band0.avgCacheHitRate).toBeCloseTo(0.775, 4)
    const band1 = payload.bands[1]
    expect(band1).toMatchObject({ from: 50000, to: 100000, requests: 1, avgPromptTokens: 60000, avgCacheHitRate: 1 })
    // active window starts at the kept message of the last compaction
    expect(payload.active.fromSeq).toBe(1)
    expect(payload.active.levelTokens).toBe(200)
    // series is opt-in
    expect(payload.series).toBeUndefined()
    const withSeries = await captureRun(["context", "ses_ctx", "--db", dbPath, "--json", "--series"])
    expect(withSeries.code).toBe(0)
    const seriesPayload = JSON.parse(withSeries.out) as Record<string, any>
    expect(seriesPayload.series).toHaveLength(3)
    expect(seriesPayload.series[1]).toMatchObject({ seq: 3, promptTokens: 60000, cacheHitRate: 1 })
    // human view
    const human = await captureRun(["context", "ses_ctx", "--db", dbPath])
    expect(human.code).toBe(0)
    expect(human.out).toContain("active composition:")
    expect(human.out).toContain("compaction seq 4 (auto): 60000 tok")
    // custom levels
    const custom = await captureRun(["context", "ses_ctx", "--db", dbPath, "--json", "--levels", "40k"])
    const customPayload = JSON.parse(custom.out) as Record<string, any>
    expect(customPayload.crossings).toHaveLength(1)
    expect(customPayload.crossings[0].requestsToReach).toBe(2)
    // unknown session exits 1
    const missing = await captureRun(["context", "ses_nope", "--db", dbPath])
    expect(missing.code).toBe(1)
    expect(missing.err).toContain("session not in db")
    // notes declare the empty skill bucket
    expect(payload.notes.join(" ")).toContain("skill")
    expect(payload.notes.join(" ")).toContain("no session_message type 'skill'")
  })

  test("UTF-8 bytes vs chars, reasoningNative excluded, synthetic buckets, parent/fork, ineffective compaction, inline fallback, series cost/cacheWrite", async () => {
    const dbPath = await buildDb()
    const result = await captureRun(["context", "ses_tr", "--db", dbPath, "--json", "--series"])
    expect(result.code).toBe(0)
    const payload = JSON.parse(result.out) as Record<string, any>
    expect(payload.parentId).toBe("ses_parent")
    expect(payload.forkSessionId).toBe("ses_fork")
    expect(payload.reasoningNative).toEqual({ bytes: 40, chars: 20, parts: 1 })
    const byCat = Object.fromEntries(payload.active.composition.map((e: any) => [e.category, e]))
    expect(byCat.reasoning).toBeUndefined()
    // text part seker (6 bytes / 5 chars) + inline fallback text (13 bytes / 12 chars)
    expect(byCat.text).toMatchObject({ bytes: 19, chars: 17 })
    // tool part cikti (8 bytes / 5 chars) + inline tool output (12 bytes / 8 chars)
    expect(byCat.tool).toMatchObject({ bytes: 20, chars: 13 })
    expect(byCat.tool.byTool).toEqual([{ tool: "shell", bytes: 20, chars: 13, share: expect.any(Number) }])
    const synth1 = "\u015fablon ".repeat(20) + "AAAA"
    const synth2 = "\u015fablon ".repeat(20) + "BBBB"
    const wantHash = createHash("sha256").update(synth1.slice(0, 80), "utf8").digest("hex").slice(0, 8)
    expect(payload.syntheticPrefixes).toEqual([{ hash: wantHash, count: 2, bytes: Buffer.byteLength(synth1, "utf8") + Buffer.byteLength(synth2, "utf8") }])
    expect(JSON.stringify(payload.syntheticPrefixes)).not.toContain("sablon")
    expect(payload.compactions[0].reductionPct).toBe(5)
    expect(payload.compactions[0].effective).toBe(false)
    expect(payload.series[0]).toMatchObject({ seq: 2, promptTokens: 100, cost: 0.25, cacheWrite: 7 })
    expect(payload.notes.join(" ")).toContain("reasoningNative")
    expect(payload.notes.join(" ")).toContain("template-repetition proxy")
    const human = await captureRun(["context", "ses_tr", "--db", dbPath])
    expect(human.code).toBe(0)
    expect(human.out).toContain("cache write 7 tok")
    expect(human.out).toContain("encoded reasoning not counted")
    expect(human.out).toContain("synthetic templates: top")
    expect(human.out).toContain("* reduction below 50%")
    expect(human.out).toContain("parent ses_parent")
  })

  test("keepID unresolved: warning, keepSeq null, after window is the summary only", async () => {
    const dbPath = await buildDb()
    const result = await captureRun(["context", "ses_keep", "--db", dbPath, "--json"])
    expect(result.code).toBe(0)
    const payload = JSON.parse(result.out) as Record<string, any>
    expect(payload.warnings.join(" ")).toContain("keepID not found")
    expect(payload.compactions[0].keepSeq).toBeNull()
    expect(payload.compactions[0].after.composition).toEqual([{ category: "compaction", bytes: 3, chars: 2, share: 1 }])
  })

  test("unreadable db exits 1 naming unreadable, distinct from session not in db", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ow-context-bad-"))
    const badPath = join(dir, "opencode.db")
    await writeFile(badPath, "not a sqlite database")
    const result = await captureRun(["context", "ses_ctx", "--db", badPath])
    expect(result.code).toBe(1)
    expect(result.err).toContain("unreadable:")
    expect(result.err).not.toContain("session not in db")
    const cmp = await captureRun(["compare", "ses_ctx", "ses_ctx", "--db", badPath])
    expect(cmp.code).toBe(1)
    expect(cmp.err).toContain("session a unreadable:")
  })

  test("missing session_part table degrades with a warning, still exit 0", async () => {
    const dbPath = await buildDb(false)
    const result = await captureRun(["context", "ses_ctx", "--db", dbPath, "--json"])
    expect(result.code).toBe(0)
    const payload = JSON.parse(result.out) as Record<string, any>
    expect(payload.warnings.join(" ")).toContain("session_part")
    const cats = payload.active.composition.map((e: any) => e.category)
    expect(cats).toContain("user")
    expect(cats).toContain("compaction")
  })
})

describe("ow compare", () => {
  test("A vs A: every delta is 0", async () => {
    const dbPath = await buildDb()
    const result = await captureRun(["compare", "ses_ctx", "ses_ctx", "--db", dbPath, "--json"])
    expect(result.code).toBe(0)
    const payload = JSON.parse(result.out) as Record<string, any>
    expect(payload.schema).toBe(1)
    expect(payload.delta).toEqual({
      cost: 0, promptTokens: 0, cacheHitRate: 0, avgContextTokens: 0, assistantRequests: 0, compactions: 0,
      normalized: { costPerRequest: 0, promptTokensPerRequest: 0, reasoningShare: 0, outputPerPrompt: 0, cacheWritePerRequest: 0 },
    })
    expect(payload.a.normalized.costPerRequest).toBe(0.5)
    expect(payload.a.normalized.promptTokensPerRequest).toBeCloseTo(60700 / 3, 2)
    expect(payload.a.normalized.reasoningShare).toBeCloseTo(5 / 60700, 3)
    expect(payload.a.normalized.outputPerPrompt).toBeCloseTo(20 / 60700, 3)
    expect(payload.a.compactions).toBe(1)
    expect(payload.a.topToolOutput[0]).toEqual({ tool: "shell", bytes: 10, runs: 2 })
    expect(payload.sameTaskHint).toBe(true)
    expect(payload.notes.join(" ")).toContain("identical first prompt")
    for (const row of payload.levelDelta) {
      expect(row.aRequestsToReach).toBe(row.bRequestsToReach)
    }
  })

  test("A vs B: b-a deltas and level alignment", async () => {
    const dbPath = await buildDb()
    const result = await captureRun(["compare", "ses_ctx", "ses_second", "--db", dbPath, "--json"])
    expect(result.code).toBe(0)
    const payload = JSON.parse(result.out) as Record<string, any>
    expect(payload.delta.promptTokens).toBe(100 - 60700)
    expect(payload.delta.assistantRequests).toBe(1 - 3)
    expect(payload.delta.compactions).toBe(-1)
    expect(payload.delta.cost).toBeCloseTo(-1, 10)
    expect(payload.b.normalized.costPerRequest).toBe(0.5)
    expect(payload.delta.normalized.promptTokensPerRequest).toBeCloseTo(100 - 60700 / 3, 1)
    expect(payload.delta.normalized.reasoningShare).toBeCloseTo(0 - 5 / 60700, 3)
    expect(payload.sameTaskHint).toBe(false)
    const human = await captureRun(["compare", "ses_ctx", "ses_second", "--db", dbPath])
    expect(human.code).toBe(0)
    expect(human.out).toContain("prompt tokens:")
    expect(human.out).toContain("top tool A:")
    expect(human.out).toContain("cost/request:")
    expect(human.out).toContain("reasoning share:")
  })

  test("unknown session b exits 1 and names the side; missing arg is usage", async () => {
    const dbPath = await buildDb()
    const bad = await captureRun(["compare", "ses_ctx", "ses_nope", "--db", dbPath])
    expect(bad.code).toBe(1)
    expect(bad.err).toContain("session b")
    expect(bad.err).toContain("ses_nope")
    const badA = await captureRun(["compare", "ses_nope", "ses_ctx", "--db", dbPath])
    expect(badA.code).toBe(1)
    expect(badA.err).toContain("session a")
    const missing = await captureRun(["compare", "ses_ctx", "--db", dbPath])
    expect(missing.code).toBe(2)
  })
})