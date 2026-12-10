/** repeats/retries: grouping by exact command text (never the directory),
 * duration accounting, retry transitions, filters, masking, JSON envelopes,
 * dispatch/guards, and the meta cost-honesty rule. */

import { describe, expect, test } from "bun:test"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { COMMANDS, helpText, run, VERB_HELP } from "./cli"
import { formatMeta, sessionMeta } from "./join"
import { formatRepeats, formatRetries, MAX_GROUP_LIMIT, parseShellRows, repeats, retries } from "./repeats"

type Row = {
  t?: string | null
  command: string
  workdir?: string
  exitCode?: number | null
  outcome?: string
  duration?: number | null
  sessionID?: string | null
}

const line = (row: Row): string =>
  JSON.stringify({
    timestamp: row.t === undefined ? "2026-10-01T10:00:00.000Z" : row.t,
    sessionID: row.sessionID === undefined ? "ses_a" : row.sessionID,
    command: row.command,
    workdir: row.workdir ?? "/w",
    outcome: row.outcome ?? "success",
    exitCode: row.exitCode === undefined ? 0 : row.exitCode,
    durationMs: row.duration === undefined ? 10 : row.duration,
  })

const log = (rows: Row[]): string => rows.map(line).join("\n")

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

const logFile = async (rows: Row[]): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "repeats-test-"))
  const path = join(dir, "shell-events.jsonl")
  await writeFile(path, log(rows))
  return path
}

describe("grouping by exact command text", () => {
  const rows = parseShellRows(
    log([
      { t: "2026-10-01T10:00:00.000Z", command: "git status --short", workdir: "/w/main", duration: 100, sessionID: "s1" },
      { t: "2026-10-02T10:00:00.000Z", command: "git status --short", workdir: "/w/main", duration: 200, sessionID: "s1" },
      { t: "2026-10-03T10:00:00.000Z", command: "git status --short", workdir: "/w/worktrees/RESAI-1/web", duration: 300, sessionID: "s2" },
      { t: "2026-10-04T10:00:00.000Z", command: "sleep 30", workdir: "/w/main", duration: 1000, sessionID: "s2" },
    ]),
  )

  test("one repeated command spread over two worktrees stays one group", () => {
    const result = repeats(rows)
    expect(result.totals).toEqual({ records: 4, groups: 2 })
    const git = result.groups.find((group) => group.command === "git status --short")
    expect(git).toMatchObject({
      count: 3,
      workdirs: 2,
      primaryWorkdir: "/w/main",
      durationMs: 600,
      failures: 0,
      errors: 0,
      untimed: 0,
      sessionCount: 2,
      firstSeen: "2026-10-01T10:00:00.000Z",
      lastSeen: "2026-10-03T10:00:00.000Z",
    })
  })

  test("primaryWorkdir is the most frequent; a tie goes to the smallest path", () => {
    const frequent = parseShellRows(log([
      { command: "ls -a", workdir: "/w/b" },
      { command: "ls -a", workdir: "/w/a" },
      { command: "ls -a", workdir: "/w/c" },
      { command: "ls -a", workdir: "/w/c" },
    ]))
    expect(repeats(frequent).groups[0]).toMatchObject({ workdirs: 3, primaryWorkdir: "/w/c" })
    const tie = parseShellRows(log([
      { command: "pwd", workdir: "/w/b" },
      { command: "pwd", workdir: "/w/a" },
    ]))
    expect(repeats(tie).groups[0]).toMatchObject({ workdirs: 2, primaryWorkdir: "/w/a" })
  })

  test("the grouping key is the raw command: masking never splits or merges groups", () => {
    const masked = parseShellRows(log([
      { command: "GH_TOKEN=aaa111 run" },
      { command: "GH_TOKEN=bbb222 run" },
    ]))
    // Two different raw texts stay two groups even though both display masked.
    const groups = repeats(masked).groups
    expect(groups).toHaveLength(2)
    expect(groups.map((group) => group.command)).toEqual(["GH_TOKEN=*** run", "GH_TOKEN=*** run"])
  })
})

describe("duration, counts and ordering", () => {
  test("missing durations are counted in untimed, never invented", () => {
    const rows = parseShellRows(log([
      { command: "a", duration: 400 },
      { command: "a", duration: null },
      { command: "a", duration: null },
    ]))
    expect(repeats(rows).groups[0]).toMatchObject({ count: 3, durationMs: 400, untimed: 2 })
  })

  test("sort: duration desc, then count desc, then command asc", () => {
    const rows = parseShellRows(log([
      { command: "long", duration: 900 },
      { command: "b", duration: 250 },
      { command: "a", duration: 500 },
      { command: "c", duration: 250 },
      { command: "b", duration: 250 },
    ]))
    expect(repeats(rows).groups.map((group) => group.command)).toEqual(["long", "b", "a", "c"])
  })

  test("-n slices the rendered list while totals keep the full group count", () => {
    const rows = parseShellRows(log([{ command: "a", duration: 3 }, { command: "b", duration: 2 }, { command: "c", duration: 1 }]))
    const result = repeats(rows, 2)
    expect(result.groups.map((group) => group.command)).toEqual(["a", "b"])
    expect(result.totals).toEqual({ records: 3, groups: 3 })
  })

  test("failures are numeric non-zero exits; errors are outcome=error; both counted apart", () => {
    const rows = parseShellRows(log([
      { command: "run", exitCode: 1 },
      { command: "run", exitCode: 0, outcome: "error" },
      { command: "run", exitCode: null },
    ]))
    expect(repeats(rows).groups[0]).toMatchObject({ count: 3, failures: 1, errors: 1 })
  })
})

describe("filters and skips", () => {
  const fixture = log([
    { t: "2026-10-01T10:00:00.000Z", command: "old one", workdir: "/w/main" },
    { t: "2026-10-05T10:00:00.000Z", command: "fresh one", workdir: "/w/main" },
    { t: "2026-10-05T11:00:00.000Z", command: "fresh worktree", workdir: "/w/worktrees/one" },
    { command: "ow repeats --since 1d", workdir: "/w/main" },
    { command: "cd /x; for p in ow last; do ow last $p; done", workdir: "/w/main" },
  ])
  const now = Date.parse("2026-10-06T12:00:00.000Z")

  test("--since drops older records", () => {
    const rows = parseShellRows(fixture, { sinceMs: 2 * 86_400_000, now })
    expect(repeats(rows).groups.map((group) => group.command)).toEqual(["fresh one", "fresh worktree"])
  })

  test("--dir is a workdir prefix filter, not a grouping key", () => {
    const rows = parseShellRows(fixture, { dir: "/w/worktrees" })
    expect(repeats(rows).groups.map((group) => group.command)).toEqual(["fresh worktree"])
  })

  test("records without a string command or workdir are skipped", () => {
    const rows = parseShellRows([
      JSON.stringify({ timestamp: "2026-10-01T10:00:00.000Z", command: 42, workdir: "/w" }),
      JSON.stringify({ timestamp: "2026-10-01T10:00:00.000Z", command: "x" }),
      JSON.stringify({ kind: "file-edit", path: "a.ts", workdir: "/w" }),
      JSON.stringify({ kind: "truncated", dropped: 12, at: "2026-10-01T10:00:00.000Z" }),
      "not json",
      JSON.stringify(null),
      line({ command: "kept" }),
    ].join("\n"))
    expect(rows.map((row) => row.command)).toEqual(["kept"])
  })

  test("ow self-invocations never count as prior work", () => {
    const rows = parseShellRows(log([
      { command: "ow repeats" },
      { command: "/Users/me/ow/cli/ow retries --since 1d" },
      { command: "ow meta ses_x" },
      { command: "echo ow" },
    ]))
    expect(rows.map((row) => row.command)).toEqual(["echo ow"])
  })
})

describe("retries transitions", () => {
  test("failure then later success counts; success then failure does not", () => {
    const rows = parseShellRows(log([
      { t: "2026-10-01T10:00:00.000Z", command: "flaky", exitCode: 1 },
      { t: "2026-10-01T10:01:00.000Z", command: "flaky", exitCode: 0 },
      { t: "2026-10-01T10:02:00.000Z", command: "flaky", exitCode: 2 },
      { t: "2026-10-01T10:03:00.000Z", command: "flaky", exitCode: 0 },
      { t: "2026-10-01T10:00:00.000Z", command: "regressed", exitCode: 0 },
      { t: "2026-10-01T10:01:00.000Z", command: "regressed", exitCode: 1 },
    ]))
    const result = retries(rows)
    expect(result.totals).toEqual({ records: 6, groups: 1 })
    expect(result.groups[0]).toMatchObject({
      command: "flaky",
      count: 4,
      failures: 2,
      successes: 2,
      transitions: 2,
      firstFailureAt: "2026-10-01T10:00:00.000Z",
      firstSuccessAfterAt: "2026-10-01T10:01:00.000Z",
    })
  })

  test("equal timestamps fall back to log order", () => {
    const failThenSuccess = parseShellRows(log([
      { t: "2026-10-01T10:00:00.000Z", command: "same", exitCode: 1 },
      { t: "2026-10-01T10:00:00.000Z", command: "same", exitCode: 0 },
    ]))
    expect(retries(failThenSuccess).groups[0]).toMatchObject({ transitions: 1, failures: 1, successes: 1 })
    const successThenFail = parseShellRows(log([
      { t: "2026-10-01T10:00:00.000Z", command: "same", exitCode: 0 },
      { t: "2026-10-01T10:00:00.000Z", command: "same", exitCode: 1 },
    ]))
    expect(retries(successThenFail).totals).toEqual({ records: 2, groups: 0 })
  })

  test("a recovery is directory-agnostic and unclassifiable rows do not break it", () => {
    const rows = parseShellRows(log([
      { t: "2026-10-01T10:00:00.000Z", command: "build", workdir: "/w/main", exitCode: 1 },
      { t: "2026-10-01T10:01:00.000Z", command: "build", workdir: "/w/main", exitCode: null },
      { t: "2026-10-01T10:02:00.000Z", command: "build", workdir: "/w/worktrees/one", exitCode: 0 },
    ]))
    expect(retries(rows).groups[0]).toMatchObject({ transitions: 1, workdirs: 2, primaryWorkdir: "/w/main" })
  })

  test("sort: transitions desc, then failures desc, then command asc", () => {
    const rows = parseShellRows(log([
      { command: "two", exitCode: 1 },
      { command: "two", exitCode: 0 },
      { command: "one", exitCode: 1 },
      { command: "one", exitCode: 0 },
      { command: "two", exitCode: 1 },
      { command: "two", exitCode: 0 },
      { command: "aa", exitCode: 1 },
      { command: "aa", exitCode: 0 },
    ]))
    expect(retries(rows).groups.map((group) => group.command)).toEqual(["two", "aa", "one"])
  })
})

describe("human output", () => {
  test("block shape: Nx, duration, fail count, primary dir (+N dirs), masked command", () => {
    const rows = parseShellRows(log([
      { command: "git status", workdir: "/w/main", duration: 400, exitCode: 1 },
      { command: "git status", workdir: "/w/main", duration: 200 },
      { command: "git status", workdir: "/w/worktrees/one", duration: 0 },
    ]))
    expect(formatRepeats(repeats(rows), null, "/tmp/store.jsonl")).toBe([
      "repeats: 3 records, 1 groups · window: all",
      "3x  600ms  fail 1  /w/main +1 dirs",
      "git status",
    ].join("\n"))
  })

  test("a group with no recorded duration prints untimed, never 0ms", () => {
    const rows = parseShellRows(log([
      { command: "no timing", duration: null },
      { command: "no timing", duration: null },
    ]))
    expect(formatRepeats(repeats(rows), null, "/tmp/store.jsonl").split("\n")[1]).toBe("2x  untimed  fail 0  /w")
  })

  test("retries adds the recovered line after the same block shape", () => {
    const rows = parseShellRows(log([
      { t: "2026-10-05T10:00:00.000Z", command: "flaky", workdir: "/w/main", exitCode: 1 },
      { t: "2026-10-05T10:01:00.000Z", command: "flaky", workdir: "/w/worktrees/one", exitCode: 0 },
    ]))
    expect(formatRetries(retries(rows), null, "/tmp/store.jsonl")).toBe([
      "retries: 2 records, 1 groups · window: all",
      "2x  20ms  fail 1  /w/main +1 dirs",
      "flaky",
      "  recovered: 1 transitions (fail→success), 1 failures, 1 successes; first failure 2026-10-05T10:00:00.000Z; first success after 2026-10-05T10:01:00.000Z",
    ].join("\n"))
  })

  test("a credential assignment is masked in both human and --json output", async () => {
    const path = await logFile([
      { command: "GH_PACKAGES_TOKEN=ghp_secretvalue123 mvn -q package", duration: 5 },
      { command: "export DB_PASSWORD=\"hunter2 with space\" && run", duration: 5 },
    ])
    const human = await captureRun(["repeats", "--log", path])
    expect(human.code).toBe(0)
    expect(human.out).toContain("GH_PACKAGES_TOKEN=*** mvn -q package")
    expect(human.out).toContain("export DB_PASSWORD=*** && run")
    const json = await captureRun(["repeats", "--json", "--log", path])
    const payload = JSON.parse(json.out) as { groups: { command: string }[] }
    const text = payload.groups.map((group) => group.command).join("\n")
    for (const leak of ["ghp_secretvalue123", "hunter2"]) {
      expect(human.out).not.toContain(leak)
      expect(text).not.toContain(leak)
    }
  })

  test("empty renders name the store and the window", async () => {
    const path = await logFile([])
    const result = await captureRun(["repeats", "--log", path])
    expect(result.code).toBe(0)
    expect(result.out).toContain("repeats: 0 records, 0 groups · window: all")
    expect(result.out).toContain('no command groups (store: ' + path + '; window: all)')
    const retry = await captureRun(["retries", "--log", path])
    expect(retry.out).toContain("no fail→success command groups")
  })
})

describe("dispatch and flags", () => {
  // Window-relative so the run()-level --since 1d cases stay deterministic.
  const recent = new Date(Date.now() - 3_600_000).toISOString()
  const rows: Row[] = [
    { t: recent, command: "flaky", workdir: "/w/main", exitCode: 1 },
    { t: recent, command: "flaky", workdir: "/w/worktrees/one", exitCode: 0 },
  ]

  test("COMMANDS and VERB_HELP cover both verbs; usage lines come from helpText", () => {
    for (const verb of ["repeats", "retries"]) {
      expect([...(COMMANDS as readonly string[])]).toContain(verb)
      expect(VERB_HELP[verb]).toBeDefined()
      expect(helpText()).toContain("  " + verb + " ")
    }
  })

  test("run() reaches both handlers, including --help and the help alias", async () => {
    const path = await logFile(rows)
    const human = await captureRun(["repeats", "--log", path])
    expect(human.code).toBe(0)
    expect(human.out.split("\n")[0].startsWith("repeats: 2 records, 1 groups")).toBe(true)
    expect(human.out).toContain("flaky")
    const retry = await captureRun(["retries", "--log", path])
    expect(retry.code).toBe(0)
    expect(retry.out.split("\n")[0].startsWith("retries: 2 records, 1 groups")).toBe(true)
    expect(retry.out).toContain("recovered: 1 transitions (fail→success)")
    const cases: [string[], string][] = [
      [["repeats", "--help"], "usage: ow repeats"],
      [["retries", "--help"], "usage: ow retries"],
      [["help", "repeats"], "usage: ow repeats"],
      [["help", "retries"], "usage: ow retries"],
    ]
    for (const [argv, marker] of cases) {
      const help = await captureRun(argv)
      expect(argv.join(" ") + " → " + help.code).toBe(argv.join(" ") + " → 0")
      expect(help.out).toContain(marker)
    }
  })

  test("--json envelope is parse-clean with stable English keys, warnings on stderr", async () => {
    const path = await logFile(rows)
    const { code, out, err } = await captureRun(["repeats", "--json", "--since", "1d", "--log", path])
    expect(code).toBe(0)
    const payload = JSON.parse(out) as Record<string, unknown>
    expect(Object.keys(payload)).toEqual(["window", "dir", "totals", "groups"])
    expect(payload["dir"]).toBeNull()
    expect(payload["window"]).toMatchObject({ since: "1d" })
    expect(Object.keys(payload["totals"] as object)).toEqual(["records", "groups"])
    const group = (payload["groups"] as Record<string, unknown>[])[0]
    expect(Object.keys(group)).toEqual([
      "command", "workdirs", "primaryWorkdir", "count", "durationMs", "untimed",
      "outputBytes", "outputChars", "inputBytes", "tokensEst", "sizedRuns", "truncatedRuns",
      "failures", "errors", "firstSeen", "lastSeen", "sessionCount",
    ])

    expect(err).toContain("window: --since 1d (cutoff")
    expect(out).not.toContain("window:")

    const retryJson = await captureRun(["retries", "--json", "--dir", "/w", "--log", path])
    const retryPayload = JSON.parse(retryJson.out) as Record<string, unknown>
    expect(Object.keys(retryPayload)).toEqual(["window", "dir", "totals", "groups"])
    expect(retryPayload["dir"]).toBe("/w")
    expect(Object.keys((retryPayload["groups"] as Record<string, unknown>[])[0])).toEqual([
      "command", "workdirs", "primaryWorkdir", "count", "durationMs", "untimed",
      "outputBytes", "outputChars", "inputBytes", "tokensEst", "sizedRuns", "truncatedRuns",
      "failures", "successes", "transitions", "firstFailureAt", "firstSuccessAfterAt",
    ])

  })

  test("guards: session positional, --db, bad -n, unknown flags, bad --since (exit 2)", async () => {
    const guardCases: [string[], string][] = [
      [["repeats", "ses_x"], "takes no <session> argument"],
      [["retries", "ses_x"], "takes no <session> argument"],
      [["repeats", "--db", "x.db"], "--db cannot be used with repeats"],
      [["repeats", "-n", "0"], "invalid -n: 0 (positive integer expected)"],
      [["repeats", "-n", "abc"], "invalid -n: abc (positive integer expected)"],
      [["retries", "-n", "-1"], "invalid -n: -1 (positive integer expected)"],
      [["repeats", "--bogus"], "unknown option"],
      [["repeats", "--failed"], "--failed cannot be used with repeats"],
      [["repeats", "--since", "bogus"], "invalid --since: bogus"],
    ]
    for (const [argv, marker] of guardCases) {
      const result = await captureRun(argv)
      expect(argv.join(" ") + " → " + result.code).toBe(argv.join(" ") + " → 2")
      expect(result.err).toContain(marker)
    }
    const db = await captureRun(["repeats", "--db", "x.db"])
    expect(db.err).toContain("--db cannot be used with repeats")
    const positional = await captureRun(["repeats", "ses_x"])
    expect(positional.err).toContain("takes no <session> argument")
  })

  test("an unreadable log exits 1; -n above the max is clamped with a stderr note", async () => {
    const missing = await captureRun(["repeats", "--log", "/nonexistent/shell-events.jsonl"])
    expect(missing.code).toBe(1)
    expect(missing.err).toContain("shell log unreadable")
    const path = await logFile(rows)
    const clamped = await captureRun(["repeats", "-n", String(MAX_GROUP_LIMIT + 1), "--json", "--log", path])
    expect(clamped.code).toBe(0)
    expect(clamped.err).toContain("capped to " + MAX_GROUP_LIMIT)
    expect(() => JSON.parse(clamped.out)).not.toThrow()
  })

  test("a --since window older than the retained store warns about the ring cap", async () => {
    const path = await logFile([{ t: "2020-01-01T00:00:00.000Z", command: "old" }])
    const wide = await captureRun(["repeats", "--json", "--since", "3650d", "--log", path])
    expect(wide.code).toBe(0)
    expect(wide.err).toContain("older records were pruned by the ring cap")
    expect(JSON.parse(wide.out)["totals"]).toEqual({ records: 1, groups: 1 })
    const narrow = await captureRun(["repeats", "--json", "--since", "1d", "--log", path])
    expect(narrow.err).not.toContain("pruned")
  })

  test("--since on a non-reader still refuses (guard derives from SINCE_READERS)", async () => {
    const result = await captureRun(["doctor", "--since", "1d"])
    expect(result.code).toBe(2)
  })
})

describe("meta cost honesty", () => {
  const fixtureDb = async (): Promise<string> => {
    const { Database } = await import("bun:sqlite")
    const dir = await mkdtemp(join(tmpdir(), "meta-cost-test-"))
    const dbPath = join(dir, "opencode.db")
    const db = new Database(dbPath)
    db.run("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, workspace_id TEXT, parent_id TEXT, fork_session_id TEXT, fork_boundary TEXT, slug TEXT NOT NULL, directory TEXT NOT NULL, path TEXT, title TEXT, version TEXT NOT NULL, share_url TEXT, summary_additions INTEGER, summary_deletions INTEGER, summary_files INTEGER, summary_diffs TEXT, metadata TEXT, cost REAL DEFAULT 0 NOT NULL, tokens_input INTEGER DEFAULT 0 NOT NULL, tokens_output INTEGER DEFAULT 0 NOT NULL, tokens_reasoning INTEGER DEFAULT 0 NOT NULL, tokens_cache_read INTEGER DEFAULT 0 NOT NULL, tokens_cache_write INTEGER DEFAULT 0 NOT NULL)")
    db.run("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)")
    db.run("INSERT INTO session_v2 (id, project_id, slug, directory, version, title, cost, tokens_input, tokens_output, tokens_reasoning) VALUES ('zero','p','s','/w','v','Free?',0,12000,1500,50)")
    db.run("INSERT INTO session_v2 (id, project_id, slug, directory, version, title, cost, tokens_input, tokens_output) VALUES ('priced','p','s','/w','v','Priced',0.0123,1000,200)")
    db.run("INSERT INTO session_v2 (id, project_id, slug, directory, version, title, cost, tokens_input, tokens_output) VALUES ('empty','p','s','/w','v','No work',0,0,0)")
    db.close()
    return dbPath
  }

  test("0 recorded beside real tokens is not reported as $0; JSON says costReported:false", async () => {
    const dbPath = await fixtureDb()
    const zero = await sessionMeta({ dbPath, sessionID: "zero" })
    expect(zero.meta?.costReported).toBe(false)
    expect(formatMeta(zero.meta!)).toContain("cost: not reported (0 recorded; 12k in, 1.5k out)")
    const priced = await sessionMeta({ dbPath, sessionID: "priced" })
    expect(priced.meta?.costReported).toBe(true)
    expect(formatMeta(priced.meta!)).toContain("cost: $0.0123")
    const empty = await sessionMeta({ dbPath, sessionID: "empty" })
    expect(empty.meta?.costReported).toBe(true)
    expect(formatMeta(empty.meta!)).toContain("cost: $0.0000")

    const human = await captureRun(["meta", "zero", "--db", dbPath])
    expect(human.code).toBe(0)
    expect(human.out).toContain("cost: not reported (0 recorded; 12k in, 1.5k out)")
    const json = await captureRun(["meta", "zero", "--db", dbPath, "--json"])
    const payload = JSON.parse(json.out) as { schema: number; meta: Record<string, unknown>; warning: unknown }
    expect(Object.keys(payload)).toEqual(["schema", "meta", "warning"])
    expect(payload.schema).toBe(1)
    expect(payload.meta["costReported"]).toBe(false)
    expect(payload.meta["cost"]).toBe(0)
  })
})
