/** digest: measured metrics, sleep rule, retry counts, top ordering, baseline
 * delta (including absent fields), JSON cleanliness and dispatch/guards. */

import { describe, expect, test } from "bun:test"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { run } from "./cli"
import { digestDelta, digestOf, isSleepCommand } from "./digest"
import { parseShellLog, parseShellRows, repeats, retries } from "./repeats"

type Row = {
  t?: string
  command: string
  workdir?: string
  exitCode?: number | null
  outcome?: string
  duration?: number | null
  sessionID?: string
}

const line = (row: Row): string =>
  JSON.stringify({
    timestamp: row.t ?? "2026-10-01T10:00:00.000Z",
    sessionID: row.sessionID ?? "ses_a",
    command: row.command,
    workdir: row.workdir ?? "/w",
    outcome: row.outcome ?? "success",
    exitCode: row.exitCode === undefined ? 0 : row.exitCode,
    durationMs: row.duration === undefined ? 10 : row.duration,
  })

const log = (rows: Row[]): string => rows.map(line).join("\n")

const FIXTURE: Row[] = [
  { command: "sleep 30", duration: 30000 },
  { command: "sleep 30", duration: 30000, workdir: "/w/worktrees/one" },
  { command: "sleep 30", duration: null },
  { command: "pnpm test", exitCode: 1, outcome: "failure", duration: 1000 },
  { command: "pnpm test", duration: 2000 },
  { command: "pnpm test", duration: 3000 },
  { command: "git status", duration: 500 },
  { command: "git status", duration: 500 },
  { command: "sleep 0.5", duration: 500 },
  { command: "timeout 5 sleep 30", duration: 100 },
  { command: "deploy --now", duration: null },
  { command: "deploy --now", duration: null, outcome: "error" },
  { command: "flake", exitCode: 1, outcome: "failure", duration: 10 },
  { command: "flake", duration: 20 },
]

const logFile = async (rows: Row[] = FIXTURE): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "ow-digest-"))
  const path = join(dir, "shell-events.jsonl")
  await writeFile(path, log(rows))
  return path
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

describe("digest metrics", () => {
  const digest = digestOf(parseShellRows(log(FIXTURE)))

  test("records, groups, durations, failures and untimed are measured", () => {
    expect(digest.metrics.records).toBe(14)
    expect(digest.metrics.groups).toBe(7)
    expect(digest.metrics.distinctCommands).toBe(7)
    expect(digest.metrics.totalDurationMs).toBe(67630)
    expect(digest.metrics.untimed).toBe(3)
    expect(digest.metrics.failures).toBe(2)
    expect(digest.metrics.errors).toBe(1)
  })

  test("retries are groups with a fail->success transition, transitions summed", () => {
    expect(digest.metrics.retries).toBe(2)
    expect(digest.metrics.retryTransitions).toBe(2)
    // same source as the retries verb: same group set
    expect(retries(parseShellRows(log(FIXTURE))).groups.map((group) => group.command)).toEqual(["flake", "pnpm test"])
  })

  test("sleep counts first-word sleep only, with its share of recorded time", () => {
    expect(digest.metrics.sleepRecords).toBe(4)
    expect(digest.metrics.sleepMs).toBe(60500)
    expect(digest.metrics.sleepShare).toBeCloseTo(60500 / 67630, 10)
    expect(isSleepCommand("sleep 30")).toBe(true)
    expect(isSleepCommand("  sleep 0.5")).toBe(true)
    expect(isSleepCommand("timeout 5 sleep 30")).toBe(false)
    expect(isSleepCommand("sleepy 3")).toBe(false)
  })

  test("nothing recorded means an absent share, never a fabricated 0", () => {
    const untimedOnly = digestOf(parseShellRows(log([{ command: "sleep 30", duration: null }])))
    expect(untimedOnly.metrics.totalDurationMs).toBe(0)
    expect(untimedOnly.metrics.sleepShare).toBeNull()
    expect(untimedOnly.metrics.sleepRecords).toBe(1)
  })

  test("legacy rows without size stats: sizedRecords 0 and empty topOutput (never fabricated)", () => {
    expect(digest.metrics.sizedRecords).toBe(0)
    expect(digest.metrics.outputBytes).toBe(0)
    expect(digest.metrics.tokensEst).toBe(0)
    expect(digest.metrics.truncatedRecords).toBe(0)
    expect(digest.topOutput).toEqual([])
    const sized = digestOf(parseShellRows([
      JSON.stringify({ timestamp: "2026-10-01T10:00:00.000Z", sessionID: "s", command: "big", workdir: "/w", outcome: "success", exitCode: 0, durationMs: 10, outputBytes: 4000, tokensEst: 1000, truncated: true, inputBytes: 3 }),
      JSON.stringify({ timestamp: "2026-10-01T10:01:00.000Z", sessionID: "s", command: "small", workdir: "/w", outcome: "success", exitCode: 0, durationMs: 10, outputBytes: 40, tokensEst: 10, truncated: false, inputBytes: 5 }),
      JSON.stringify({ timestamp: "2026-10-01T10:02:00.000Z", sessionID: "s", command: "legacy", workdir: "/w", outcome: "success", exitCode: 0, durationMs: 10 }),
    ].join("\n")))
    expect(sized.metrics.sizedRecords).toBe(2)
    expect(sized.metrics.outputBytes).toBe(4040)
    expect(sized.metrics.tokensEst).toBe(1010)
    expect(sized.metrics.truncatedRecords).toBe(1)
    expect(sized.topOutput).toEqual([
      { command: "big", count: 1, outputBytes: 4000, outputChars: 0, inputBytes: 3, tokensEst: 1000, truncatedRuns: 1 },
      { command: "small", count: 1, outputBytes: 40, outputChars: 0, inputBytes: 5, tokensEst: 10, truncatedRuns: 0 },
    ])
    // baseline without the new fields reads absent, never 0
    const delta = digestDelta(sized, { schema: 1, metrics: { records: 1 }, top: [], topOutput: [{ command: "big", outputBytes: 3000 }] })
    expect(delta.outputBytes).toBeNull()
    expect(delta.topOutput).toEqual([{ command: "big", outputBytes: 1000 }, { command: "small", outputBytes: null }])
  })

  test("byAgent: per-agent records/failures/sizes/duration; agentless rows excluded; old baseline absent", () => {
    const rows = [
      JSON.stringify({ timestamp: "2026-10-01T10:00:00.000Z", sessionID: "s", command: "a", workdir: "/w", outcome: "success", exitCode: 0, durationMs: 100, agent: "build", outputBytes: 400, tokensEst: 100 }),
      JSON.stringify({ timestamp: "2026-10-01T10:01:00.000Z", sessionID: "s", command: "b", workdir: "/w", outcome: "failure", exitCode: 2, durationMs: 50, agent: "build" }),
      JSON.stringify({ timestamp: "2026-10-01T10:02:00.000Z", sessionID: "s", command: "c", workdir: "/w", outcome: "success", exitCode: 0, durationMs: 10, agent: "explore", outputBytes: 40, tokensEst: 10, truncated: true }),
      JSON.stringify({ timestamp: "2026-10-01T10:03:00.000Z", sessionID: "s", command: "d", workdir: "/w", outcome: "success", exitCode: 0, durationMs: 10 }),
    ]
    const d = digestOf(parseShellRows(rows.join("\n")))
    expect(d.byAgent).toEqual([
      { agent: "build", records: 2, failures: 1, sizedRecords: 1, outputBytes: 400, outputChars: 0, inputBytes: 0, tokensEst: 100, totalDurationMs: 150 },
      { agent: "explore", records: 1, failures: 0, sizedRecords: 1, outputBytes: 40, outputChars: 0, inputBytes: 0, tokensEst: 10, totalDurationMs: 10 },
    ])
    expect(digest.byAgent).toEqual([])
    const deltaOld = digestDelta(d, { schema: 1, metrics: { records: 1 }, top: [] })
    expect(deltaOld.byAgent[0].records).toBeNull()
    expect(deltaOld.byAgent[0].outputBytes).toBeNull()
    const deltaNew = digestDelta(d, { schema: 1, metrics: {}, top: [], byAgent: [{ agent: "build", records: 1, failures: 0, sizedRecords: 0, outputBytes: 100, tokensEst: 25, totalDurationMs: 50 }] })
    expect(deltaNew.byAgent[0]).toEqual({ agent: "build", records: 1, failures: 1, sizedRecords: 1, outputBytes: 300, outputChars: null, inputBytes: null, tokensEst: 75, totalDurationMs: 100 })
    expect(deltaNew.byAgent[1].records).toBeNull()
  })

  test("byModel + outputChars/inputBytes threading (Turkish bytes>chars) + coverage with droppedRecords", () => {
    const rows = [
      JSON.stringify({ timestamp: "2026-10-01T10:00:00.000Z", sessionID: "s", command: "a", workdir: "/w", outcome: "success", exitCode: 0, durationMs: 100, agent: "build", model: "model-a", outputBytes: 6, outputChars: 5, tokensEst: 2, inputBytes: 2 }),
      JSON.stringify({ timestamp: "2026-10-01T11:00:00.000Z", sessionID: "s", command: "b", workdir: "/w", outcome: "failure", exitCode: 1, durationMs: 50, agent: "build", model: "model-a" }),
      JSON.stringify({ timestamp: "2026-10-01T12:00:00.000Z", sessionID: "s", command: "c", workdir: "/w", outcome: "success", exitCode: 0, durationMs: 10, agent: "explore" }),
    ]
    const text = JSON.stringify({ kind: "truncated", dropped: 1234, at: "2026-10-01T09:00:00.000Z", cap: { lines: 1, bytes: 1 } }) + "\n" + rows.join("\n")
    const parsed = parseShellLog(text)
    expect(parsed.droppedRecords).toBe(1234)
    const d = digestOf(parsed.rows, undefined, { droppedRecords: parsed.droppedRecords })
    expect(d.metrics.outputChars).toBe(5)
    expect(d.metrics.inputBytes).toBe(2)
    expect(d.byModel).toEqual([{ model: "model-a", records: 2, failures: 1, sizedRecords: 1, outputBytes: 6, outputChars: 5, inputBytes: 2, tokensEst: 2, totalDurationMs: 150 }])
    expect(d.coverage).toEqual({ firstTimestamp: "2026-10-01T10:00:00.000Z", lastTimestamp: "2026-10-01T12:00:00.000Z", droppedRecords: 1234, sizedCoverage: 0.3333, modelKnownRecords: 1, truncatedKnownRecords: 0 })
    expect(digestOf([]).byModel).toEqual([])
    expect(digestOf([]).coverage).toEqual({ firstTimestamp: null, lastTimestamp: null, droppedRecords: 0, sizedCoverage: null, modelKnownRecords: 0, truncatedKnownRecords: 0 })
    const delta = digestDelta(d, { schema: 1, metrics: {}, top: [], byModel: [{ model: "model-a", records: 1, failures: 0, sizedRecords: 1, outputBytes: 1, outputChars: 1, tokensEst: 1, totalDurationMs: 50 }] })
    expect(delta.byModel[0].records).toBe(1)
    expect(delta.byModel[0].outputBytes).toBe(5)
    expect(delta.byAgent[0].records).toBeNull()
  })

  test("coverage: sized-scoped model/truncated known counts + single human coverage line", async () => {
    const rows = [
      JSON.stringify({ timestamp: "2026-10-01T10:00:00.000Z", sessionID: "s", command: "a", workdir: "/w", outcome: "success", exitCode: 0, durationMs: 10, agent: "build", model: "model-a", outputBytes: 100, tokensEst: 25, truncated: true }),
      JSON.stringify({ timestamp: "2026-10-01T10:01:00.000Z", sessionID: "s", command: "b", workdir: "/w", outcome: "success", exitCode: 0, durationMs: 10, agent: "build", outputBytes: 100, tokensEst: 25, truncated: false }),
      JSON.stringify({ timestamp: "2026-10-01T10:02:00.000Z", sessionID: "s", command: "c", workdir: "/w", outcome: "success", exitCode: 0, durationMs: 10, model: "model-b", outputBytes: 100, tokensEst: 25 }),
      JSON.stringify({ timestamp: "2026-10-01T10:03:00.000Z", sessionID: "s", command: "d", workdir: "/w", outcome: "success", exitCode: 0, durationMs: 10, model: "model-a", truncated: true }),
      JSON.stringify({ timestamp: "2026-10-01T10:04:00.000Z", sessionID: "s", command: "e", workdir: "/w", outcome: "success", exitCode: 0, durationMs: 10, agent: "build" }),
    ]
    const d = digestOf(parseShellRows(rows.join("\n")))
    expect(d.metrics.sizedRecords).toBe(3)
    expect(d.coverage.modelKnownRecords).toBe(2)
    expect(d.coverage.truncatedKnownRecords).toBe(2)
    const dir = await mkdtemp(join(tmpdir(), "ow-digest-cov-"))
    const path = join(dir, "shell-events.jsonl")
    await writeFile(path, rows.join("\n"))
    const human = await captureRun(["digest", "--log", path])
    expect(human.code).toBe(0)
    expect(human.out).toContain("coverage: sized 3/5 · truncated-known 2/3 · model-known 2/5 · dropped 0")
    expect(human.out).toContain("models: (model-known 2/5)")
    expect(human.out).toContain("agents: (agent-known 3/5)")
  })

  test("top: duration desc, then count desc, then command; capped at 10 with the repeats line fields", () => {
    expect(digest.top.map((entry) => entry.command)).toEqual([
      "sleep 30", "pnpm test", "git status", "sleep 0.5", "timeout 5 sleep 30", "flake", "deploy --now",
    ])
    expect(digest.top[0]).toMatchObject({ count: 3, durationMs: 60000, failures: 0, transitions: 0, workdirs: 2, primaryWorkdir: "/w" })
    expect(digest.top[1]).toMatchObject({ count: 3, durationMs: 6000, failures: 1, transitions: 1 })
    const many = digestOf(parseShellRows(log(Array.from({ length: 12 }, (_, i) => ({ command: "cmd" + String.fromCharCode(97 + i), duration: 100 - i })))))
    expect(many.top).toHaveLength(10)
    expect(many.metrics.groups).toBe(12)
  })

  test("digest totals reconcile with repeats over the same rows", () => {
    const rows = parseShellRows(log(FIXTURE))
    const repeatResult = repeats(rows, 100)
    const sumDuration = repeatResult.groups.reduce((total, group) => total + group.durationMs, 0)
    const sumFailures = repeatResult.groups.reduce((total, group) => total + group.failures, 0)
    expect(sumDuration).toBe(digest.metrics.totalDurationMs)
    expect(sumFailures).toBe(digest.metrics.failures)
    expect(repeatResult.totals.groups).toBe(digest.metrics.groups)
  })
})

describe("baseline delta", () => {
  const digest = digestOf(parseShellRows(log(FIXTURE)))
  const baseline = {
    schema: 1,
    metrics: { records: 10, groups: 5, totalDurationMs: 60000, failures: 3 },
    top: [
      { command: "sleep 30", count: 3 },
      { command: "pnpm test", count: 1, durationMs: 1000 },
    ],
  }
  const delta = digestDelta(digest, baseline)

  test("present fields are current minus baseline", () => {
    expect(delta.records).toBe(4)
    expect(delta.groups).toBe(2)
    expect(delta.totalDurationMs).toBe(7630)
    expect(delta.failures).toBe(-1)
  })

  test("fields the baseline lacks are null, never 0", () => {
    expect(delta.retries).toBeNull()
    expect(delta.retryTransitions).toBeNull()
    expect(delta.sleepMs).toBeNull()
  })

  test("per-command deltas match by command text; missing entry or field is absent", () => {
    const byCommand = new Map(delta.top.map((entry) => [entry.command, entry]))
    expect(byCommand.get("pnpm test")).toEqual({ command: "pnpm test", count: 2, durationMs: 5000 })
    expect(byCommand.get("sleep 30")).toEqual({ command: "sleep 30", count: 0, durationMs: null })
    expect(byCommand.get("git status")).toEqual({ command: "git status", count: null, durationMs: null })
  })
})

describe("digest CLI", () => {
  test("human block carries window, totals, time, failures, retries, sleep share and the top list", async () => {
    const path = await logFile()
    const result = await captureRun(["digest", "--log", path, "--since", "3650d"])
    expect(result.code).toBe(0)
    expect(result.out).toContain("digest: 14 records, 7 groups · window: --since 3650d")
    expect(result.out).toContain("time: 1m 08s recorded across 11 records (3 untimed)")
    expect(result.out).toContain("failures: 2 · errors 1")
    expect(result.out).toContain("retries: 2 groups, 2 transitions")
    expect(result.out).toContain("sleep: 1m 01s in 4 records (89.5% of recorded time)")
    expect(result.out).toContain("top 7 by recorded time:")
    expect(result.out).toContain("3x  1m 00s  fail 0  /w +1 dirs")
    expect(result.out).toContain("sleep 30")
    expect(result.err).toContain("window: --since 3650d (cutoff")
  })

  test("--json is parse-clean with the documented key order and values", async () => {
    const path = await logFile()
    const result = await captureRun(["digest", "--json", "--log", path])
    expect(result.code).toBe(0)
    const payload = JSON.parse(result.out) as Record<string, unknown>
    expect(Object.keys(payload)).toEqual(["schema", "generatedAt", "window", "dir", "metrics", "top", "topOutput", "byAgent", "byModel", "coverage"])
    expect(payload["schema"]).toBe(1)
    expect(typeof payload["generatedAt"]).toBe("string")
    expect(Number.isNaN(Date.parse(String(payload["generatedAt"])))).toBe(false)
    expect(payload["window"]).toBeNull()
    expect(payload["dir"]).toBeNull()
    expect(Object.keys(payload["metrics"] as object)).toEqual([
      "records", "distinctCommands", "groups", "totalDurationMs", "untimed", "failures", "errors",
      "retries", "retryTransitions", "sleepMs", "sleepRecords", "sleepShare",
      "outputBytes", "outputChars", "inputBytes", "tokensEst", "sizedRecords", "truncatedRecords",
    ])
    const top = (payload["top"] as Record<string, unknown>[])[0]
    expect(Object.keys(top)).toEqual(["command", "count", "durationMs", "untimed", "failures", "transitions", "workdirs", "primaryWorkdir", "outputBytes", "outputChars", "inputBytes", "tokensEst", "sizedRuns", "truncatedRuns"])
    expect(result.out).not.toContain("window:")
  })

  test("--since and --dir narrow the measured window", async () => {
    const path = await logFile()
    const dir = await captureRun(["digest", "--json", "--dir", "/w/worktrees", "--log", path])
    const dirPayload = JSON.parse(dir.out) as { metrics: { records: number }, dir: string }
    expect(dirPayload.dir).toBe("/w/worktrees")
    expect(dirPayload.metrics.records).toBe(1)
    const narrow = await captureRun(["digest", "--json", "--since", "1d", "--log", path])
    const narrowPayload = JSON.parse(narrow.out) as { metrics: { records: number }, window: { since: string } }
    expect(narrowPayload.metrics.records).toBe(0)
    expect(narrowPayload.window.since).toBe("1d")
  })

  test("--baseline prints a delta block; an old digest says field absent", async () => {
    const path = await logFile()
    const dir = await mkdtemp(join(tmpdir(), "ow-digest-baseline-"))
    const baselinePath = join(dir, "baseline.json")
    await writeFile(baselinePath, JSON.stringify({
      schema: 1,
      metrics: { records: 10, groups: 5, totalDurationMs: 60000, failures: 3 },
      top: [{ command: "sleep 30", count: 3 }, { command: "pnpm test", count: 1, durationMs: 1000 }],
    }))
    const human = await captureRun(["digest", "--log", path, "--baseline", baselinePath])
    expect(human.code).toBe(0)
    expect(human.out).toContain("baseline: " + baselinePath)
    expect(human.out).toContain("records: 14 (+4)")
    expect(human.out).toContain("groups: 7 (+2)")
    expect(human.out).toContain("failures: 2 (-1)")
    expect(human.out).toContain("retries: 2 (baseline field absent)")
    expect(human.out).toContain("sleep 30: count +0, duration baseline field absent")
    expect(human.out).toContain("git status: baseline field absent (count and duration)")
    const json = await captureRun(["digest", "--json", "--log", path, "--baseline", baselinePath])
    const payload = JSON.parse(json.out) as { baseline: { path: string, delta: Record<string, unknown> } }
    expect(Object.keys(payload)).toEqual(["schema", "generatedAt", "window", "dir", "metrics", "top", "topOutput", "byAgent", "byModel", "coverage", "baseline"])
    expect(payload.baseline.path).toBe(baselinePath)
    expect(payload.baseline.delta["records"]).toBe(4)
    expect(payload.baseline.delta["retries"]).toBeNull()
  })

  test("help and dispatch reach the digest handler", async () => {
    const help = await captureRun(["digest", "--help"])
    expect(help.code).toBe(0)
    expect(help.out).toContain("usage: ow digest")
    expect(help.out).toContain("--baseline")
    const alias = await captureRun(["help", "digest"])
    expect(alias.code).toBe(0)
    expect(alias.out).toContain("usage: ow digest")
  })

  test("usage errors exit 2; unreadable log and baseline exit 1", async () => {
    const path = await logFile()
    const dir = await mkdtemp(join(tmpdir(), "ow-digest-errors-"))
    const badJson = join(dir, "bad.json")
    await writeFile(badJson, "not json")
    const cases: [string[], number, string][] = [
      [["digest", "--since", "bogus", "--log", path], 2, "invalid --since: bogus"],
      [["digest", "--dir"], 2, "value expected: --dir"],
      [["digest", "ses_x", "--log", path], 2, "digest takes no <session> argument"],
      [["digest", "--db", "x.db", "--log", path], 2, "--db cannot be used with digest"],
      [["digest", "--baseline", badJson, "--log", path], 2, "invalid baseline JSON"],
      [["digest", "--log", "/nonexistent/shell-events.jsonl"], 1, "shell log unreadable"],
      [["digest", "--baseline", join(dir, "missing.json"), "--log", path], 1, "baseline unreadable"],
      [["doctor", "--since", "1d"], 2, "ow: --since can only be used with sessions, show, reads, last, repeats, retries, digest, stats"],
    ]
    for (const [argv, code, marker] of cases) {
      const result = await captureRun(argv)
      expect(argv.join(" ") + " -> " + result.code).toBe(argv.join(" ") + " -> " + code)
      expect(result.err).toContain(marker)
    }
    const db = await captureRun(["digest", "--db", "x.db", "--log", path])
    expect(db.err).toContain("--db cannot be used with digest")
    const bad = await captureRun(["digest", "--baseline", badJson, "--log", path])
    expect(bad.err).toContain("invalid baseline JSON")
  })

  test("a producer-shape break fails loudly instead of reporting zeros", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ow-digest-shape-"))
    const path = join(dir, "renamed.jsonl")
    await writeFile(path, JSON.stringify({ timestamp: "2026-10-01T10:00:00.000Z", sessionID: "ses_a", cmd: "sleep 30", workdir: "/w", outcome: "success", exitCode: 0, durationMs: 5 }) + "\n")
    const result = await captureRun(["digest", "--json", "--log", path])
    expect(result.code).toBe(1)
    expect(result.err).toContain("unrecognized record shape")
    expect(result.out).toBe("")
  })
})

