import { describe, expect, test } from "bun:test"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Database } from "bun:sqlite"

import { attachIntent, filterSince, formatGrouped, groupByTask, joinSession, loadSessionMessages, parseSince, showLine } from "./join"
import { signature } from "./signature"

const fixtureDb = (path: string) => {
  const db = new Database(path)
  db.run("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)")
  const insert = db.prepare("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)")
  const rows: [string, string, string, number, string][] = [
    ["msg_user1", "ses_fix", "user", 1, JSON.stringify({ text: "make the tests pass" })],
    ["msg_tool1", "ses_fix", "assistant", 2, JSON.stringify({ content: [{ type: "text", text: "Trying the suite" }, { type: "tool", name: "shell" }] })],
    ["msg_tool2", "ses_fix", "assistant", 3, JSON.stringify({ content: [{ type: "tool", name: "shell" }] })],
  ]
  for (const [id, session, type, seq, data] of rows) insert.run(id, session, type, seq, 0, 0, data)
  db.close()
}

describe("join", () => {
  test("attaches same-row intent, falls back to preceding user text", async () => {
    const directory = await mkdtemp(join(tmpdir(), "join-test-"))
    const dbPath = join(directory, "opencode.db")
    fixtureDb(dbPath)
    const db = new Database(dbPath, { readonly: true })
    const rows = loadSessionMessages(db, "ses_fix")
    db.close()
    expect(rows?.length).toBe(3)
    const withIntent = attachIntent({ messageID: "msg_tool1" }, rows ?? [])
    expect(withIntent.intent).toBe("Trying the suite")
    expect(withIntent.taskRef).toBe("make the tests pass")
    const fallback = attachIntent({ messageID: "msg_tool2" }, rows ?? [])
    expect(fallback.intent).toBe("make the tests pass")
    const missing = attachIntent({ messageID: "msg_nope" }, rows ?? [])
    expect(missing.intent).toBeNull()
    const noID = attachIntent({}, rows ?? [])
    expect(noID.intent).toBeNull()
  })

  test("joinSession emits intent-less records when the message table is missing", async () => {
    const directory = await mkdtemp(join(tmpdir(), "join-test-"))
    const logPath = join(directory, "events.jsonl")
    await writeFile(logPath, JSON.stringify({ sessionID: "ses_x", messageID: "msg_1", command: "echo hi" }) + "\n")
    const emptyDb = join(directory, "empty.db")
    new Database(emptyDb).close()
    const { records, warnings } = await joinSession({ dbPath: emptyDb, logPath, sessionID: "ses_x" })
    expect(records.length).toBe(1)
    expect(records[0].intent).toBeNull()
    expect(warnings.length).toBeGreaterThan(0)
  })

  test("narrow window keeps intent: referenced rows and user context are pinned", async () => {
    const directory = await mkdtemp(join(tmpdir(), "join-test-"))
    const dbPath = join(directory, "opencode.db")
    const db = new Database(dbPath)
    db.run("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)")
    const insert = db.prepare("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)")
    const now = Date.now()
    insert.run("msg-old-task", "ses_pin", "user", 10, now - 12 * 3600_000, 0, JSON.stringify({ text: "Old intent task" }))
    insert.run("msg-new-run", "ses_pin", "assistant", 11, now - 600_000, 0, JSON.stringify({ content: [{ type: "text", text: "Running now" }] }))
    db.close()
    const logPath = join(directory, "events.jsonl")
    await writeFile(logPath, JSON.stringify({ sessionID: "ses_pin", messageID: "msg-new-run", command: "pnpm verify" }) + "\n")
    const { records } = await joinSession({ dbPath, logPath, sessionID: "ses_pin", sinceMs: 30 * 60_000, now })
    expect(records.length).toBe(1)
    expect(records[0].taskRef).toBe("Old intent task")
  })

  test("loadSessionMessages windows by sinceMs instead of head-capping", async () => {
    const directory = await mkdtemp(join(tmpdir(), "join-test-"))
    const dbPath = join(directory, "opencode.db")
    const db = new Database(dbPath)
    db.run("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)")
    const insert = db.prepare("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)")
    const now = Date.now()
    insert.run("m_old", "ses_win", "user", 1, now - 48 * 3600_000, 0, JSON.stringify({ text: "old task" }))
    insert.run("m_new", "ses_win", "user", 2, now - 3600_000, 0, JSON.stringify({ text: "new task" }))
    db.close()
    const ro = new Database(dbPath, { readonly: true })
    const windowed = loadSessionMessages(ro, "ses_win", 24 * 3600_000, now)
    expect(windowed?.map((r) => r.id)).toEqual(["m_new"])
    const all = loadSessionMessages(ro, "ses_win")
    expect(all?.length).toBe(2)
    ro.close()
  })

  test("loadSessionMessages cap keeps newest rows in ascending order", async () => {
    const { MAX_MESSAGE_ROWS } = await import("./join")
    const directory = await mkdtemp(join(tmpdir(), "join-test-"))
    const dbPath = join(directory, "opencode.db")
    const db = new Database(dbPath)
    db.run("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)")
    const insert = db.prepare("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)")
    const now = Date.now()
    for (let i = 1; i <= MAX_MESSAGE_ROWS + 1; i += 1) {
      insert.run(`m${i}`, "ses_cap", "user", i, now - 3600_000, 0, JSON.stringify({ text: `task ${i}` }))
    }
    db.close()
    const ro = new Database(dbPath, { readonly: true })
    const rows = loadSessionMessages(ro, "ses_cap", 24 * 3600_000, now)
    expect(rows?.length).toBe(MAX_MESSAGE_ROWS)
    expect(rows?.[0]?.id).toBe("m2")
    expect(rows?.[rows.length - 1]?.id).toBe(`m${MAX_MESSAGE_ROWS + 1}`)
    ro.close()
  })
})

describe("signature", () => {
  test("folds variants of the same shape", () => {
    expect(signature("  UV   run  Pytest X ")).toBe("uv run pytest")
    expect(signature("uv run pytest tests/a.py -x")).toBe(signature("uv run pytest tests/b.py"))
    expect(signature("git log --oneline -20")).toBe(signature("git log --oneline -50"))
    expect(signature(undefined)).toBe("unknown")
  })

  test("drops redirection-only pipe sides", () => {
    expect(signature("2>&1 | tail -5")).toBe("tail <n>")
    expect(signature("FOO=bar | cat")).toBe("cat")
  })

  test("drops the fd number that belongs to a redirect", () => {
    expect(signature("cmd 2>&1")).toBe("cmd")
    expect(signature("cmd 2>/dev/null")).toBe("cmd")
  })

  test("skips wrapper flags and their values", () => {
    expect(signature("sudo -n git log")).toBe("git log")
    expect(signature("sudo -u bob git log")).toBe("git log")
    expect(signature("env -u FOO git status")).toBe("git status")
  })

  test("heredoc opener tails (the pipe) survive body stripping", () => {
    expect(signature("cat <<'PY' | python3\nprint(1)\nPY")).toBe("cat | python3 [heredoc:PY]")
  })

  test("backslash escapes survive splitting", () => {
    expect(signature('grep "a\\" | b" f | head')).toBe("grep <arg> <arg> | head")
    expect(signature("echo a\\ b | head")).toBe("echo <arg> | head")
  })
})

describe("groupByTask", () => {
  test("shows one taskRef header and collapses repeats with xN", () => {
    const records = [
      { command: "uv run pytest a", outcome: "failure", intent: "attempt 1", messageID: "m1", taskRef: "pass the tests" },
      { command: "uv run pytest a", outcome: "failure", intent: "attempt 2", messageID: "m2", taskRef: "pass the tests" },
      { command: "uv run pytest a", outcome: "success", intent: "done", messageID: "m3", taskRef: "pass the tests" },
      { command: "echo hi", outcome: "success", intent: null, messageID: null, taskRef: null },
    ]
    const groups = groupByTask(records)
    expect(groups.length).toBe(2)
    // newest task first: the null-taskRef record came last
    expect(groups[0].taskRef).toBe("(no task)")
    expect(groups[1].taskRef).toBe("pass the tests")
    expect(groups[1].runs).toBe(3)
    expect(groups[1].fails).toBe(2)
    expect(groups[1].lines.length).toBe(2)
    expect(groups[1].lines[0].runs).toBe(1)
    expect(groups[1].lines[1].runs).toBe(2)
    const text = formatGrouped(groups)
    expect(text).toContain("task: pass the tests (3 records, 2 failed)")
    expect(text).toContain("x2")
    expect(text.match(/task: pass the tests/g)?.length).toBe(1)
  })

  test("refs stay unique across task groups in display order", () => {
    const groups = groupByTask([
      { command: "echo a", outcome: "success", intent: null, messageID: "m1", taskRef: "task A" },
      { command: "echo b", outcome: "success", intent: null, messageID: "m2", taskRef: "task B" },
    ])
    expect(groups.flatMap((group) => group.lines.map((line) => line.ref))).toEqual([1, 2])
    expect(showLine(groups, 1)).toContain("echo b")
    expect(showLine(groups, 2)).toContain("echo a")
  })

  test("collapses by signature and strips env prefix for display", () => {
    const pad = "A".repeat(200)
    const records = [
      { command: `RUN_DIR=/x PYTHONPATH=/y uv run pytest ${pad} one`, outcome: "success", intent: null, messageID: "m1", taskRef: "t" },
      { command: `RUN_DIR=/x PYTHONPATH=/y uv run pytest ${pad} two`, outcome: "success", intent: null, messageID: "m2", taskRef: "t" },
    ]
    const groups = groupByTask(records)
    expect(groups[0].lines.length).toBe(1)
    expect(groups[0].lines[0].runs).toBe(2)
    expect(groups[0].lines[0].signature).toBe("uv run pytest")
    const text = formatGrouped(groups)
    expect(text).toContain("uv run pytest")
    expect(text).not.toContain("RUN_DIR")
  })

  test("lists distinct variants under one signature line", () => {    const records = [
      { command: "uv run pytest tests/a.py", outcome: "failure", intent: "one", messageID: "m1", taskRef: "t" },
      { command: "uv run pytest tests/b.py", outcome: "failure", intent: "two", messageID: "m2", taskRef: "t" },
      { command: "uv run pytest tests/c.py", outcome: "failure", intent: "three", messageID: "m3", taskRef: "t" },
      { command: "uv run pytest tests/d.py", outcome: "failure", intent: "four", messageID: "m4", taskRef: "t" },
    ]
    const groups = groupByTask(records)
    expect(groups[0].lines.length).toBe(1)
    expect(groups[0].lines[0].variants.length).toBe(4)
    expect(formatGrouped(groups)).toContain("more records --show 1")
    expect(showLine(groups, 1)).toContain("uv run pytest tests/d.py")
    expect(showLine(groups, 99)).toContain("line not found")
  })

  test("feeds raw multiline commands to signature so heredoc bodies never leak", () => {    const records = [
      { command: "uv run python - <<'PY'\nimport json\ntrial={'a':1}; x=1\nprint(trial)\nPY", outcome: "completed", intent: null, messageID: "m1", taskRef: "t" },
    ]
    const groups = groupByTask(records)
    expect(groups[0].lines.length).toBe(1)
    expect(groups[0].lines[0].signature).toBe("uv run python [py:json]")
    expect(groups[0].lines[0].signature).not.toContain("trial")
  })
})

describe("failure reasons (outcome-gated, multi, masked)", () => {
  const fail = (command: string, messageID: string) => ({ command, outcome: "failure", intent: null, messageID, taskRef: "t" })

  test("the outcome gate skips success records carrying raise text (RED-before: reason set)", () => {
    const groups = groupByTask([
      { command: `python -c "raise RuntimeError('boom')"`, outcome: "success", intent: null, messageID: "m1", taskRef: "t" },
    ])
    const line = groups[0].lines[0]
    expect(line.failReason).toBeNull()
    expect(line.failReasons).toEqual([])
    expect(line.failReasonCount).toBe(0)
    expect(line.failReasonSource).toBeNull()
    expect(formatGrouped(groups)).not.toContain("(reason:")
  })

  test("a single reason keeps the exact legacy string", () => {
    const groups = groupByTask([fail(`python -c "raise RuntimeError('boom')"`, "m1")])
    const line = groups[0].lines[0]
    expect(line.failReason).toBe("boom")
    expect(line.failReasons).toEqual(["boom"])
    expect(line.failReasonCount).toBe(1)
    expect(line.failReasonSource).toBe("command-text")
    expect(formatGrouped(groups)).toContain("(reason: boom)")
    expect(formatGrouped(groups)).not.toContain("+1 more")
  })

  test("merged distinct reasons collapse to first + count", () => {
    const groups = groupByTask([
      fail(`uv run pytest a; python -c "raise RuntimeError('db down')"`, "m1"),
      fail(`uv run pytest b; python -c "raise RuntimeError('timeout')"`, "m2"),
    ])
    expect(groups[0].lines.length).toBe(1)
    const line = groups[0].lines[0]
    expect(line.runs).toBe(2)
    expect(line.failReason).toBe("db down")
    expect(line.failReasons).toEqual(["db down", "timeout"])
    expect(line.failReasonCount).toBe(2)
    expect(formatGrouped(groups)).toContain("(reason: db down; +1 more)")
  })

  test("a third distinct reason counts beyond the stored cap", () => {
    const groups = groupByTask([
      fail(`uv run pytest a; python -c "raise RuntimeError('one')"`, "m1"),
      fail(`uv run pytest b; python -c "raise RuntimeError('two')"`, "m2"),
      fail(`uv run pytest c; python -c "raise RuntimeError('three')"`, "m3"),
    ])
    const line = groups[0].lines[0]
    expect(line.failReasons).toEqual(["one", "two"])
    expect(line.failReasonCount).toBe(3)
    expect(formatGrouped(groups)).toContain("(reason: one; +2 more)")
    const drill = showLine(groups, 1)
    expect(drill).toContain("--- reasons (from command text) ---")
    expect(drill).toContain("- one")
    expect(drill).toContain("- two")
    expect(drill).toContain("(+1 more)")
  })

  test("reasons are masked before emit (secret shapes never reach reason output)", () => {
    const groups = groupByTask([fail(`python -c "raise ValueError('token=hunter2 bad')"`, "m1")])
    const line = groups[0].lines[0]
    expect(line.failReason).toBe("token=*** bad")
    expect(line.failReasons).toEqual(["token=*** bad"])
    const drill = showLine(groups, 1)
    expect(drill).toContain("- token=*** bad")
    // (The raw `record:` variant keeps pre-existing raw-command behavior;
    // the masked invariant covers the new reason surfaces only.)
    expect(formatGrouped(groups)).toContain("(reason: token=*** bad)")
    const wire = JSON.parse(JSON.stringify(line)) as Record<string, unknown>
    expect(JSON.stringify([wire["failReason"], wire["failReasons"]])).not.toContain("hunter2")
  })

  test("wire carries the additive reason keys", () => {
    const groups = groupByTask([fail(`python -c "raise RuntimeError('boom')"`, "m1")])
    const wire = JSON.parse(JSON.stringify(groups[0].lines[0])) as Record<string, unknown>
    expect(wire["failReason"]).toBe("boom")
    expect(wire["failReasons"]).toEqual(["boom"])
    expect(wire["failReasonCount"]).toBe(1)
    expect(wire["failReasonSource"]).toBe("command-text")
  })
})

describe("grouped units (records + durationMs scope)", () => {
  test("reconciliation: group runs sum to the command + file-edit record count", () => {
    const records = [
      { command: "uv run pytest a", outcome: "failure", intent: null, messageID: "m1", taskRef: "t" },
      { command: "uv run pytest b", outcome: "success", intent: null, messageID: "m2", taskRef: "t" },
      { kind: "file-edit", tool: "edit", path: "src/a.ts", outcome: "completed", messageID: "m3", taskRef: "t" },
      { kind: "file-edit", tool: "edit", path: "src/b.ts", outcome: "completed", messageID: "m4", taskRef: "t" },
    ]
    const groups = groupByTask(records)
    const runs = groups.reduce((sum, group) => sum + group.runs, 0)
    const lineRuns = groups.flatMap((group) => group.lines).reduce((sum, line) => sum + line.runs, 0)
    expect(runs).toBe(4)
    expect(lineRuns).toBe(4)
    expect(formatGrouped(groups)).toContain("(4 records, 1 failed)")
  })
})

describe("joinSession sidecar prefilter (parse-cost only, completeness identical)", () => {
  const adversarialLog = (target: string): string => {
    const rows: string[] = [
      // File-head old-session records (a tail bound would drop these).
      JSON.stringify({ sessionID: target, messageID: "m-old-1", command: "echo ancient", outcome: "success" }),
      JSON.stringify({ sessionID: target, messageID: "m-old-2", command: "echo older", outcome: "failure" }),
      // Foreign sessions (key present, value differs → parse-then-reject).
      JSON.stringify({ sessionID: "ses_other", messageID: "m-x", command: "echo hi" }),
      // Our id as a substring of another field (key present → parsed, rejected).
      JSON.stringify({ sessionID: "ses_other", command: `uses ${target} id`, outcome: "success" }),
      // Keyless lines (skipped without parse; contributed nothing before either).
      JSON.stringify({ command: "no key here", outcome: "success" }),
      JSON.stringify({ note: `${target} mentioned without a key` }),
      // Broken lines (one carries the key substring → parse attempt, still []).
      "{{{corrupt",
      '{"sessionID": ',
      // Unicode bodies, keyed and keyless.
      JSON.stringify({ sessionID: target, messageID: "m-uni", command: "echo héllo wörld ✓", outcome: "success" }),
      JSON.stringify({ note: "çırağan monument ünïcode" }),
      "",
      "   ",
    ]
    return `${rows.join("\n")}\n`
  }

  test("EQUIVALENCE: prefilter output byte-identical to full parse on adversarial input", async () => {
    const { mkdtemp } = await import("node:fs/promises")
    const { tmpdir } = await import("node:os")
    const { join: joinPath } = await import("node:path")
    const { writeFile } = await import("node:fs/promises")
    const target = "ses_target"
    const dir = await mkdtemp(joinPath(tmpdir(), "prefilter-equiv-"))
    try {
      const log = joinPath(dir, "events.jsonl")
      await writeFile(log, adversarialLog(target), "utf8")
      // Reference: parse every non-blank line, exact-match filter (pre-prefilter semantics).
      const { readFile } = await import("node:fs/promises")
      const text = await readFile(log, "utf8")
      const expected = text
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .flatMap((line) => {
          try {
            const parsed = JSON.parse(line) as unknown
            const dict = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : undefined
            return dict && dict["sessionID"] === target ? [dict] : []
          } catch {
            return []
          }
        })
      const { joinSession } = await import("./join")
      const actual = await joinSession({ sessionID: target, logPath: log, dbPath: joinPath(dir, "missing.db") })
      expect(actual.records).toHaveLength(expected.length)
      const expectedWithModel = expected.map((dict) => ({ ...dict, model: null, logModel: null }))
      expect(JSON.stringify(actual.records.map(({ intent: _i, taskRef: _t, ...rest }) => rest))).toBe(JSON.stringify(expectedWithModel))
      expect(expected.length).toBe(3)
    } finally {
      const { rm } = await import("node:fs/promises")
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("parse-count: 10k keyless + 100 relevant lines → exactly 100 parses", async () => {
    const { mkdtemp, rm, writeFile } = await import("node:fs/promises")
    const { tmpdir } = await import("node:os")
    const { join: joinPath } = await import("node:path")
    const target = "ses_count"
    const dir = await mkdtemp(joinPath(tmpdir(), "prefilter-count-"))
    try {
      const lines: string[] = []
      for (let i = 0; i < 10_000; i += 1) lines.push(JSON.stringify({ note: `filler ${i}`, outcome: "success" }))
      for (let i = 0; i < 100; i += 1) {
        lines.push(JSON.stringify({ sessionID: target, messageID: `m-${i}`, command: `echo ${i}`, outcome: "success" }))
      }
      await writeFile(joinPath(dir, "events.jsonl"), `${lines.join("\n")}\n`, "utf8")
      let parses = 0
      const realParse = JSON.parse
      JSON.parse = ((...args: [string, ...unknown[]]): unknown => {
        parses += 1
        return (realParse as (...a: unknown[]) => unknown)(...args)
      }) as typeof JSON.parse
      try {
        const { joinSession } = await import("./join")
        const actual = await joinSession({ sessionID: target, logPath: joinPath(dir, "events.jsonl"), dbPath: joinPath(dir, "missing.db") })
        expect(actual.records).toHaveLength(100)
      } finally {
        JSON.parse = realParse
      }
      expect(parses).toBe(100)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe("since filter and agent tags", () => {
  test("parseSince accepts m/h/d windows", () => {
    expect(parseSince("30m")).toBe(30 * 60_000)
    expect(parseSince("3h")).toBe(3 * 3_600_000)
    expect(parseSince("2d")).toBe(2 * 86_400_000)
    expect(parseSince("1w")).toBe(604_800_000)
    expect(parseSince("bogus")).toBeNull()
    expect(parseSince(undefined)).toBeNull()
  })

  test("filterSince keeps recent rows in chronological order", () => {
    const now = Date.parse("2026-10-05T12:00:00.000Z")
    const records = [
      { command: "new", timestamp: "2026-10-05T11:30:00.000Z" },
      { command: "old", timestamp: "2026-10-05T01:00:00.000Z" },
      { command: "newest", timestamp: "2026-10-05T11:45:00.000Z" },
    ]
    const kept = filterSince(records, parseSince("3h"), now)
    expect(kept.map((r) => r.command)).toEqual(["new", "newest"])
  })

  test("lines carry the running agent tag", () => {
    const records = [
      { command: "uv run pytest a", outcome: "success", intent: null, messageID: "m1", taskRef: "t", agent: "implementer" },
      { command: "uv run pytest b", outcome: "success", intent: null, messageID: "m2", taskRef: "t", agent: "coordinator" },
    ]
    const text = formatGrouped(groupByTask(records))
    expect(text).toContain("(implementer+coordinator)")
  })
})

describe("show-fails", () => {
  test("showLine lists full variants with intents", () => {
    const records = [
      { command: "uv run pytest a", outcome: "failure", intent: "dene", messageID: "m1", taskRef: "t" },
    ]
    const groups = groupByTask(records)
    const text = showLine(groups, 1)
    expect(text).toContain("uv run pytest a")
    expect(text).toContain("dene")
    expect(text).toContain("m1")
  })
})

describe("excerpts", () => {
  test("failure lines carry output excerpt in summary and full in show", () => {
    const records = [
      { command: "uv run pytest a", outcome: "failure", intent: null, messageID: "m1", taskRef: "t", excerpt: "FAILED test_x - assert 1==2" },
    ]
    const groups = groupByTask(records)
    expect(groups[0].lines[0].excerpts).toEqual(["FAILED test_x - assert 1==2"])
    expect(formatGrouped(groups)).toContain("output: FAILED test_x - assert 1==2")
    expect(showLine(groups, 1)).toContain("FAILED test_x - assert 1==2")
  })
})

describe("file-edit", () => {
  test("groupByTask shows file edits as edit lines", () => {
    const records = [
      { kind: "file-edit", tool: "edit", path: "src/a.ts", outcome: "completed", messageID: "m1", taskRef: "t" },
      { command: "uv run pytest a", outcome: "success", messageID: "m2", taskRef: "t" },
    ]
    const text = formatGrouped(groupByTask(records))
    expect(text).toContain("edit <path>")
  })
})

describe("listSessions", () => {
  test("lists sessions with counts, time span and dir filter", async () => {
    const { mkdtemp, writeFile } = await import("node:fs/promises")
    const { tmpdir } = await import("node:os")
    const { join: joinPath } = await import("node:path")
    const dir = await mkdtemp(joinPath(tmpdir(), "list-test-"))
    const logPath = joinPath(dir, "events.jsonl")
    const lines = [
      { sessionID: "s1", timestamp: "2026-10-05T10:00:00.000Z", workdir: "/a/project", command: "echo hi", outcome: "success" },
      { sessionID: "s1", timestamp: "2026-10-05T11:00:00.000Z", workdir: "/a/project", kind: "file-edit", path: "x.ts", outcome: "completed" },
      { sessionID: "s2", timestamp: "2026-10-05T11:30:00.000Z", workdir: "/b/other", command: "bad", outcome: "failure" },
    ]
    await writeFile(logPath, lines.map((l) => JSON.stringify(l)).join("\n") + "\n")
    const { listSessions } = await import("./join")
    const all = await listSessions({ logPath })
    expect(all.length).toBe(2)
    expect(all[0].sessionID).toBe("s2")
    expect(all.find((s) => s.sessionID === "s1")).toMatchObject({ commands: 1, fileEdits: 1, fails: 0 })
    expect(all.find((s) => s.sessionID === "s2")).toMatchObject({ fails: 1 })
    const filtered = await listSessions({ logPath, dir: "/a/project" })
    expect(filtered.map((s) => s.sessionID)).toEqual(["s1"])
  })

  test("dir filter applies to stored fallback too (workdir-less rows don't leak)", async () => {
    const { mkdtemp, writeFile } = await import("node:fs/promises")
    const { tmpdir } = await import("node:os")
    const { join: joinPath } = await import("node:path")
    const { Database } = await import("bun:sqlite")
    const dir = await mkdtemp(joinPath(tmpdir(), "list-test-"))
    const logPath = joinPath(dir, "events.jsonl")
    await writeFile(logPath, JSON.stringify({ sessionID: "s9", timestamp: "2026-10-05T10:00:00.000Z", kind: "tool-call", tool: "subagent", outcome: "completed" }) + "\n")
    const dbPath = joinPath(dir, "opencode.db")
    const db = new Database(dbPath)
    db.run("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT)")
    db.prepare("INSERT INTO session_v2 (id, directory) VALUES (?, ?)").run("s9", "/elsewhere/proj")
    db.close()
    const { listSessions } = await import("./join")
    expect((await listSessions({ logPath, dbPath, dir: "/a/project" })).length).toBe(0)
    expect((await listSessions({ logPath, dbPath, dir: "/elsewhere" })).map((s) => s.sessionID)).toEqual(["s9"])
  })

  test("falls back to stored directory when sidecar rows lack workdir", async () => {
    const { mkdtemp, writeFile } = await import("node:fs/promises")
    const { tmpdir } = await import("node:os")
    const { join: joinPath } = await import("node:path")
    const { Database } = await import("bun:sqlite")
    const dir = await mkdtemp(joinPath(tmpdir(), "list-test-"))
    const logPath = joinPath(dir, "events.jsonl")
    await writeFile(logPath, JSON.stringify({ sessionID: "s9", timestamp: "2026-10-05T10:00:00.000Z", kind: "tool-call", tool: "subagent", outcome: "completed" }) + "\n")
    const dbPath = joinPath(dir, "opencode.db")
    const db = new Database(dbPath)
    db.run("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT)")
    db.prepare("INSERT INTO session_v2 (id, directory) VALUES (?, ?)").run("s9", "/stored/dir")
    db.close()
    const { listSessions } = await import("./join")
    const all = await listSessions({ logPath, dbPath })
    expect(all.length).toBe(1)
    expect(all[0].workdir).toBe("/stored/dir")
  })

  test("enriches rows with the stored session_v2 summary (cost=0 unreported)", async () => {
    const { mkdtemp, writeFile } = await import("node:fs/promises")
    const { tmpdir } = await import("node:os")
    const { join: joinPath } = await import("node:path")
    const { Database } = await import("bun:sqlite")
    const dir = await mkdtemp(joinPath(tmpdir(), "list-test-"))
    const logPath = joinPath(dir, "events.jsonl")
    await writeFile(logPath, JSON.stringify({ sessionID: "s1", timestamp: "2026-10-05T10:00:00.000Z", workdir: "/a/project", command: "echo hi", outcome: "success" }) + "\n")
    const dbPath = joinPath(dir, "opencode.db")
    const db = new Database(dbPath)
    db.run("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, parent_id TEXT, fork_session_id TEXT, title TEXT, idle_outcome TEXT, cost REAL, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER)")
    db.prepare("INSERT INTO session_v2 (id, directory, parent_id, fork_session_id, title, idle_outcome, cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run("s1", "/a/project", "p1", "f1", "Job One", "interrupted", 0, 100, 10, 5, 50, 0)
    db.close()
    const { listSessions } = await import("./join")
    const all = await listSessions({ logPath, dbPath })
    expect(all[0]).toMatchObject({ parentId: "p1", forkSessionId: "f1", title: "Job One", directory: "/a/project", idleOutcome: "interrupted", cost: 0, costReported: false })
    expect(all[0].tokens).toEqual({ input: 100, output: 10, reasoning: 5, cacheRead: 50, cacheWrite: 0 })
  })
})

describe("tool-call", () => {
  test("filterTools selects kind and tool substring", () => {
    const { filterTools } = require("./join") as typeof import("./join")
    const records = [
      { command: "echo hi", outcome: "success" },
      { kind: "file-edit", path: "a.ts", outcome: "completed" },
      { kind: "tool-call", tool: "mcp__ctx__resolve", outcome: "completed" },
    ]
    expect(filterTools(records, "tool-call").length).toBe(1)
    expect(filterTools(records, undefined, "mcp").length).toBe(1)
    expect(filterTools(records, "shell").length).toBe(1)
    expect(filterTools(records).length).toBe(3)
  })
})

describe("readDigest", () => {
  test("aggregates reads by path with agents and ranges", () => {
    const { readDigest, formatReads } = require("./join") as typeof import("./join")
    const records = [
      { kind: "tool-call", tool: "read", args: JSON.stringify({ path: "a.ts", offset: 1, limit: 50 }), agent: "explore", outputBytes: 100, tokensEst: 25, durationMs: 1000 },
      { kind: "tool-call", tool: "read", args: JSON.stringify({ path: "a.ts", offset: 51, limit: 50 }), agent: "explore", outputBytes: 300, tokensEst: 76, durationMs: 2000 },
      { kind: "tool-call", tool: "read", args: JSON.stringify({ path: "b.ts" }), agent: "build" },
      { command: "echo hi", outcome: "success" },
    ]
    const stats = readDigest(records)
    expect(stats.length).toBe(2)
    expect(stats[0]).toMatchObject({ path: "a.ts", reads: 2, agents: ["explore"] })
    expect(stats[0].ranges).toEqual(["1-51", "51-101"])
    expect(formatReads(stats)).toContain("2x a.ts (explore) [lines: 1-51, 51-101]")
    expect(stats[0]).toMatchObject({ sizedRuns: 2, outputBytes: 400, tokensEst: 101, durationMs: 3000 })
    expect(stats[1]).toMatchObject({ path: "b.ts", sizedRuns: 0, outputBytes: null, tokensEst: null, durationMs: null })
    expect(formatReads(stats)).toContain("~101 tok")
  })
})

describe("sessionMeta", () => {
  test("reads cost, tokens and change summary from fixture db", async () => {
    const { mkdtemp, writeFile } = await import("node:fs/promises")
    const { tmpdir } = await import("node:os")
    const { join: joinPath } = await import("node:path")
    const { Database } = await import("bun:sqlite")
    const { sessionMeta, formatMeta } = await import("./join")
    const dir = await mkdtemp(joinPath(tmpdir(), "meta-test-"))
    const dbPath = joinPath(dir, "opencode.db")
    const db = new Database(dbPath)
    db.run("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, workspace_id TEXT, parent_id TEXT, fork_session_id TEXT, fork_boundary TEXT, slug TEXT NOT NULL, directory TEXT NOT NULL, path TEXT, title TEXT, version TEXT NOT NULL, share_url TEXT, summary_additions INTEGER, summary_deletions INTEGER, summary_files INTEGER, summary_diffs TEXT, metadata TEXT, cost REAL DEFAULT 0 NOT NULL, tokens_input INTEGER DEFAULT 0 NOT NULL, tokens_output INTEGER DEFAULT 0 NOT NULL, tokens_reasoning INTEGER DEFAULT 0 NOT NULL, tokens_cache_read INTEGER DEFAULT 0 NOT NULL, tokens_cache_write INTEGER DEFAULT 0 NOT NULL)")
    db.run("INSERT INTO session_v2 (id, project_id, slug, directory, version, title, cost, tokens_input, tokens_output, summary_additions, summary_deletions, summary_files) VALUES ('s1','p','slug','/w','v','Test job',0.0123,1000,200,45,12,3)")
    db.run("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)")
    db.run("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('m1','s1','user',1,0,0,'{\"text\":\"do the thing\"}')")
    db.run("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('m2','s1','assistant',2,0,0,'{}')")
    db.close()
    const { meta, warning } = await sessionMeta({ dbPath, sessionID: "s1" })
    expect(warning).toBeNull()
    expect(meta).toMatchObject({ title: "Test job", cost: 0.0123, additions: 45, deletions: 12, files: 3, userTurns: 1, assistantTurns: 1 })
    expect(meta?.tokens).toMatchObject({ input: 1000, output: 200 })
    expect(formatMeta(meta!)).toContain("+45 -12 (3 files)")
    const missing = await sessionMeta({ dbPath, sessionID: "nope" })
    expect(missing.meta).toBeNull()
  })

  test("context aggregates: avg/max prompt and cache hit rate exclude tokenless assistants", async () => {
    const { mkdtemp } = await import("node:fs/promises")
    const { tmpdir } = await import("node:os")
    const { join: joinPath } = await import("node:path")
    const { Database } = await import("bun:sqlite")
    const { sessionMeta, formatMeta, promptOf, cacheHitRateOf } = await import("./join")
    expect(promptOf({ input: 100, cache: { read: 300, write: 100 } })).toBe(500)
    expect(promptOf({})).toBeNull()
    expect(cacheHitRateOf({ input: 100, cacheRead: 300, cacheWrite: 100 })).toBeCloseTo(300 / 500, 10)
    expect(cacheHitRateOf({ input: 0, cacheRead: 0, cacheWrite: 0 })).toBeNull()
    const dir = await mkdtemp(joinPath(tmpdir(), "meta-ctx-"))
    const dbPath = joinPath(dir, "opencode.db")
    const db = new Database(dbPath)
    db.run("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, workspace_id TEXT, parent_id TEXT, fork_session_id TEXT, fork_boundary TEXT, slug TEXT NOT NULL, directory TEXT NOT NULL, path TEXT, title TEXT, version TEXT NOT NULL, share_url TEXT, summary_additions INTEGER, summary_deletions INTEGER, summary_files INTEGER, summary_diffs TEXT, metadata TEXT, cost REAL DEFAULT 0 NOT NULL, tokens_input INTEGER DEFAULT 0 NOT NULL, tokens_output INTEGER DEFAULT 0 NOT NULL, tokens_reasoning INTEGER DEFAULT 0 NOT NULL, tokens_cache_read INTEGER DEFAULT 0 NOT NULL, tokens_cache_write INTEGER DEFAULT 0 NOT NULL)")
    db.run("INSERT INTO session_v2 (id, project_id, slug, directory, version) VALUES ('s1','p','slug','/w','v')")
    db.run("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)")
    const insert = db.prepare("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)")
    insert.run("m1", "s1", "assistant", 1, 0, 0, JSON.stringify({ tokens: { input: 100, output: 10, reasoning: 0, cache: { read: 300, write: 100 } } }))
    insert.run("m2", "s1", "assistant", 2, 0, 0, JSON.stringify({ tokens: { input: 200, output: 20, reasoning: 5, cache: { read: 200, write: 0 } } }))
    insert.run("m3", "s1", "assistant", 3, 0, 0, JSON.stringify({ content: [] }))
    db.close()
    const { meta } = await sessionMeta({ dbPath, sessionID: "s1" })
    expect(meta?.avgContextTokens).toBe(450)
    expect(meta?.maxContextTokens).toBe(500)
    expect(meta?.cacheHitRate).toBe(0.5556)
    const text = formatMeta(meta!)
    expect(text).toContain("cache: hit 55.6%")
    expect(text).toContain("context: avg 450 tok, max 500 tok")
  })

  test("outcome/agent/model/fork boundary from session_v2; busy/idle durations are never fabricated", async () => {
    const { mkdtemp } = await import("node:fs/promises")
    const { tmpdir } = await import("node:os")
    const { join: joinPath } = await import("node:path")
    const { Database } = await import("bun:sqlite")
    const { sessionMeta, formatMeta } = await import("./join")
    const dir = await mkdtemp(joinPath(tmpdir(), "meta-outcome-"))
    const dbPath = joinPath(dir, "opencode.db")
    const db = new Database(dbPath)
    db.run("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, slug TEXT NOT NULL, directory TEXT NOT NULL, version TEXT NOT NULL, title TEXT, cost REAL DEFAULT 0 NOT NULL, tokens_input INTEGER DEFAULT 0 NOT NULL, tokens_output INTEGER DEFAULT 0 NOT NULL, tokens_reasoning INTEGER DEFAULT 0 NOT NULL, tokens_cache_read INTEGER DEFAULT 0 NOT NULL, tokens_cache_write INTEGER DEFAULT 0 NOT NULL, summary_additions INTEGER, summary_deletions INTEGER, summary_files INTEGER, parent_id TEXT, fork_session_id TEXT, fork_boundary TEXT, agent TEXT, model TEXT, idle_outcome TEXT, time_busy INTEGER, time_idle INTEGER)")
    db.run("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)")
    db.prepare("INSERT INTO session_v2 (id, project_id, slug, directory, version, cost, tokens_input, tokens_output) VALUES ('src1','p','s','/w','v',0,0,0)").run()
    db.prepare("INSERT INTO session_v2 (id, project_id, slug, directory, version, fork_session_id, fork_boundary, agent, model, idle_outcome, time_busy, time_idle, cost, tokens_input, tokens_output) VALUES ('s1','p','s','/w','v','src1',?, 'implementer', ?, 'interrupted', 5000, 9000, 0, 100, 10)").run(JSON.stringify({ type: "through", messageID: "mb1" }), JSON.stringify({ id: "model-z", providerID: "prov", variant: "max" }))
    db.prepare("INSERT INTO session_v2 (id, project_id, slug, directory, version, fork_session_id, fork_boundary) VALUES ('s2','p','s','/w','v','src1',?)").run(JSON.stringify({ type: "through", messageID: "missing-id" }))
    db.prepare("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('mb1','src1','user',7,0,0,'{\"text\":\"boundary\"}')").run()
    db.prepare("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('m1','s1','assistant',1,0,0,'{}')").run()
    db.close()
    const { meta, warning } = await sessionMeta({ dbPath, sessionID: "s1" })
    expect(warning).toBeNull()
    expect(meta?.idleOutcome).toBe("interrupted")
    expect(meta?.sessionAgent).toBe("implementer")
    expect(meta?.sessionModel).toBe("model-z")
    expect(meta?.forkBoundarySeq).toBe(7)
    expect(meta && "timeBusyMs" in meta).toBe(false)
    expect(meta && "timeIdleMs" in meta).toBe(false)
    const text = formatMeta(meta!)
    expect(text).toContain("outcome: interrupted")
    expect(text).toContain("agent: implementer")
    expect(text).toContain("session model: model-z")
    expect(text).toContain("boundary seq 7")
    expect(text).toContain("last busy: 1970-01-01T00:00:05.000Z")
    expect(text).toContain("last idle: 1970-01-01T00:00:09.000Z")
    expect(text).not.toMatch(/busy[^\n]*\bms\b|duration/i)
    const bad = await sessionMeta({ dbPath, sessionID: "s2" })
    expect(bad.meta?.forkBoundarySeq).toBeNull()
    expect(bad.warning).toContain("fork boundary unresolved")
  })
})

describe("byte budget", () => {
  test("parseBytes accepts plain, k and m", async () => {
    const { parseBytes } = await import("./join")
    expect(parseBytes("512")).toBe(512)
    expect(parseBytes("1k")).toBe(1024)
    expect(parseBytes("2M")).toBe(2 * 1024 * 1024)
    expect(parseBytes("bogus")).toBeNull()
    expect(parseBytes(undefined)).toBeNull()
  })

  test("showLine clips sections to budget with remainder note", async () => {
    const { groupByTask, showLine } = await import("./join")
    // Non-hex filler on purpose: a 3000-char hex run is a masked secret shape
    // (the excerpt surface is masked before it is clipped).
    const filler = "q".repeat(3000)
    const groups = groupByTask([
      { command: "uv run pytest a", outcome: "failure", intent: null, messageID: "m1", taskRef: "t", excerpt: filler },
    ])
    const full = showLine(groups, 1)
    expect(full).toContain("q".repeat(100))
    const clipped = showLine(groups, 1, 100)
    expect(clipped).toContain("more chars")
    expect(clipped.length).toBeLessThan(full.length)
  })
})

describe("verdictLine", () => {
  test("shows last output line for test runners only", async () => {
    const { verdictLine } = await import("./join")
    expect(verdictLine("uv run pytest", "collected 3\n4 passed in 1.1s =====")).toBe("4 passed in 1.1s =====")
    expect(verdictLine("ls <path>", "a\nb")).toBeNull()
    expect(verdictLine("uv run pytest", null)).toBeNull()
  })
})

describe("models", () => {
  test("attachIntent carries the message model, meta lists session models", async () => {
    const { attachIntent, sessionMeta } = await import("./join")
    const rows = [{ id: "m1", type: "assistant", data: { content: [{ type: "text", text: "hi" }], model: { id: "m-x", providerID: "p" } } }]
    const rec = attachIntent({ messageID: "m1" }, rows as any)
    expect(rec.model).toEqual({ id: "m-x", provider: "p" })
    expect(attachIntent({}, []).model).toBeNull()
    // logModel: the log record's own model survives the DB join overwriting model
    const withLog = attachIntent({ messageID: "m1", model: "log-model" }, rows as any)
    expect(withLog.model).toEqual({ id: "m-x", provider: "p" })
    expect(withLog.logModel).toBe("log-model")
    expect(attachIntent({ model: "log-only" }, []).logModel).toBe("log-only")
    expect(attachIntent({}, []).logModel).toBeNull()
    const { groupByTask } = await import("./join")
    const grouped = groupByTask([withLog] as any)
    expect(grouped[0].lines[0].logModels).toEqual(["log-model"])
    expect(grouped[0].lines[0].models).toEqual(["m-x"])
    const { mkdtemp } = await import("node:fs/promises")
    const { tmpdir } = await import("node:os")
    const { join: joinPath } = await import("node:path")
    const { Database } = await import("bun:sqlite")
    const dir = await mkdtemp(joinPath(tmpdir(), "model-test-"))
    const dbPath = joinPath(dir, "opencode.db")
    const db = new Database(dbPath)
    db.run("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, slug TEXT NOT NULL, directory TEXT NOT NULL, version TEXT NOT NULL, title TEXT, cost REAL DEFAULT 0 NOT NULL, tokens_input INTEGER DEFAULT 0 NOT NULL, tokens_output INTEGER DEFAULT 0 NOT NULL, tokens_reasoning INTEGER DEFAULT 0 NOT NULL, tokens_cache_read INTEGER DEFAULT 0 NOT NULL, tokens_cache_write INTEGER DEFAULT 0 NOT NULL, summary_additions INTEGER, summary_deletions INTEGER, summary_files INTEGER)")
    db.run("INSERT INTO session_v2 (id, project_id, slug, directory, version) VALUES ('s1','p','s','/w','v')")
    db.run("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)")
    db.run("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('m1','s1','assistant',1,0,0,'{\"content\":[],\"model\":{\"id\":\"m-x\",\"providerID\":\"p\"}}')")
    db.close()
    const { meta } = await sessionMeta({ dbPath, sessionID: "s1" })
    expect(meta?.models).toEqual(["m-x"])
  })
})

describe("doctor", () => {
  test("reports log, hooks, ring and db health", async () => {
    const { mkdtemp, writeFile } = await import("node:fs/promises")
    const { tmpdir } = await import("node:os")
    const { join: joinPath } = await import("node:path")
    const { Database } = await import("bun:sqlite")
    const { doctor } = await import("./doctor")
    const dir = await mkdtemp(joinPath(tmpdir(), "doctor-test-"))
    const logPath = joinPath(dir, "events.jsonl")
    await writeFile(logPath, [
      JSON.stringify({ timestamp: new Date().toISOString(), sessionID: "s", command: "echo hi", kind: undefined }),
      JSON.stringify({ timestamp: new Date().toISOString(), sessionID: "s", kind: "file-edit", path: "a.ts" }),
    ].join("\n") + "\n")
    const dbPath = joinPath(dir, "opencode.db")
    const db = new Database(dbPath)
    db.run("CREATE TABLE session_message (id TEXT PRIMARY KEY)")
    db.run("CREATE TABLE session_v2 (id TEXT PRIMARY KEY)")
    db.close()
    const lines = await doctor({ logPath, dbPath })
    const by = Object.fromEntries(lines.map((l) => [l.name, l]))
    expect(by.log.ok).toBe(true)
    expect(by.hook.detail).toContain("shell")
    expect(by.hook.detail).toContain("file-edit")
    expect(by.ring.ok).toBe(true)
    expect(by.db.ok).toBe(true)
    const missing = await doctor({ logPath: joinPath(dir, "missing.jsonl"), dbPath: joinPath(dir, "missing.db") })
    expect(missing.every((l) => !l.ok)).toBe(true)
  })

  test("no supervision surface: exactly four lines, never an up line", async () => {
    const { mkdtemp, writeFile } = await import("node:fs/promises")
    const { tmpdir } = await import("node:os")
    const { join: joinPath } = await import("node:path")
    const { Database } = await import("bun:sqlite")
    const { doctor } = await import("./doctor")
    const dir = await mkdtemp(joinPath(tmpdir(), "doctor-noup-"))
    const logPath = joinPath(dir, "events.jsonl")
    await writeFile(logPath, `${JSON.stringify({ timestamp: new Date().toISOString(), command: "echo hi" })}\n`, "utf8")
    const dbPath = joinPath(dir, "opencode.db")
    const db = new Database(dbPath)
    db.run("CREATE TABLE session_message (id TEXT PRIMARY KEY)")
    db.run("CREATE TABLE session_v2 (id TEXT PRIMARY KEY)")
    db.close()
    const lines = await doctor({ logPath, dbPath })
    expect(lines.map((l) => l.name)).toEqual(["log", "hook", "ring", "db"])
  })
})

describe("doctor build identity", () => {
  test("shape: installed shorts only", async () => {
    const { doctorIdentity } = await import("./doctor")
    const installed = { sha: "a1b2c3d4e5f60718293a4b5c6d7e8f90", digest: "d".repeat(64), time: "2026-10-01T00:00:00Z", dirty: false }
    expect(await doctorIdentity({ installed })).toEqual({
      installed: { sha8: "a1b2c3d4", dirty: false, time: "2026-10-01T00:00:00Z", binary8: "d".repeat(8) },
    })
    const none = await doctorIdentity({ installed: null })
    expect(none.installed).toBeNull()
  })

  test("missing sidecar reads null installed; dirty flag parses", async () => {
    const { mkdtemp, writeFile } = await import("node:fs/promises")
    const { tmpdir } = await import("node:os")
    const { join: joinPath } = await import("node:path")
    const { doctorIdentity, formatIdentity } = await import("./doctor")
    const { readBuildSidecar } = await import("./build-info")
    const dir = await mkdtemp(joinPath(tmpdir(), "doctor-id-"))
    expect(await readBuildSidecar(joinPath(dir, "missing-bin"))).toBeNull()
    const withDirty = await (async () => {
      const binDir = await mkdtemp(joinPath(tmpdir(), "doctor-bin-"))
      await writeFile(
        joinPath(binDir, "ow.build.json"),
        JSON.stringify({ sha: "s".repeat(40), digest: "d".repeat(64), time: "2026-10-01T00:00:00Z", dirty: true }),
        "utf8",
      )
      await writeFile(joinPath(binDir, "fake-ow"), "", "utf8")
      return readBuildSidecar(joinPath(binDir, "fake-ow"))
    })()
    expect(withDirty?.dirty).toBe(true)
    const identity = await doctorIdentity({ installed: null })
    expect(identity.installed).toBeNull()
    expect(formatIdentity(identity)).toEqual(["identity: installed unknown (no sidecar)"])
  })

  test("NEGATIVE: no paths/execPath/secrets or full digests in identity JSON; exit unchanged", async () => {
    const { mkdtemp } = await import("node:fs/promises")
    const { tmpdir } = await import("node:os")
    const { join: joinPath } = await import("node:path")
    const { doctorFails } = await import("./cli")
    const { doctor, doctorIdentity } = await import("./doctor")
    const dir = await mkdtemp(joinPath(tmpdir(), "doctor-id-"))
    const installed = { sha: "b".repeat(40), digest: "e".repeat(64), time: "2026-10-01T00:00:00Z" }
    const identity = await doctorIdentity({ installed })
    const wire = JSON.stringify(identity)
    expect(wire).not.toContain(process.execPath)
    expect(wire).not.toContain("e".repeat(64))
    expect(wire).not.toContain(dir)
    // Human lines carry shorts only; identity never enters `lines`, so the
    // exit rule is unchanged by identity.
    const lines = await doctor({ logPath: joinPath(dir, "missing.jsonl"), dbPath: joinPath(dir, "missing.db") })
    expect(lines.every((l) => l.name !== "identity")).toBe(true)
    const { formatIdentity } = await import("./doctor")
    const human = formatIdentity(identity)
    expect(human.length).toBe(1)
    expect(human.join("\n")).not.toContain("e".repeat(64))
    expect(doctorFails(lines)).toBe(doctorFails(lines.filter((l) => l.name !== "identity")))
  })
})
