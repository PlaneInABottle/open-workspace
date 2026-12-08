/** Hostile regression suite for the bounded fix list (F1-F20): neutral
 * sentinel zzqx9wv8pl in varied shapes, proven through run() dispatch
 * plus direct unit checks where the fix lives in a pure helper. */

import { describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { COMMANDS, parseArgs, run, VERB_HELP } from "./cli"
import { parseDigestBaseline } from "./digest"
import { joinSession, maskDeep } from "./join"
import { findLast } from "./last"
import { loadTreeRecords } from "./tree"
import { maskCommandText, maskSecrets } from "./up-evidence"

const ZZ = "zzqx9wv8pl"
const GHP = "ghp_zzqx9wv8plaaaaaaaaaaaaaaaa"
const HEX32 = "0123456789abcdef0123456789abcdef"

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

const writeLog = async (rows: Record<string, unknown>[]): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "ow-hostile-"))
  const path = join(dir, "shell-events.jsonl")
  await writeFile(path, rows.map((row) => JSON.stringify(row)).join("\n") + "\n")
  return path
}

const shellRow = (over: Record<string, unknown>): Record<string, unknown> => ({
  timestamp: "2026-10-01T10:00:00.000Z",
  sessionID: "ses_h",
  command: "echo hi",
  workdir: "/w",
  outcome: "success",
  exitCode: 0,
  durationMs: 5,
  ...over,
})

const missingDb = (): string => join(tmpdir(), "ow-hostile-missing", "opencode.db")

describe("F1 spaced separator does not disarm the pending mask", () => {
  const cases: [string, string][] = [
    [`DB_PASSWORD = ${ZZ} run`, `DB_PASSWORD = *** run`],
    [`password : ${ZZ} run`, `password : *** run`],
    [`--password = ${ZZ} run`, `--password = *** run`],
    [`Bearer : ${ZZ} run`, `Bearer : *** run`],
  ]
  for (const [input, expected] of cases) {
    test(`unit+run: ${input}`, async () => {
      expect(maskSecrets(input)).toBe(expected)
      const path = await writeLog([shellRow({ command: input })])
      const result = await captureRun(["repeats", "--log", path])
      expect(result.code).toBe(0)
      expect(result.out).toContain(expected)
      expect(result.out).not.toContain(ZZ)
    })
  }
})

describe("F2 quoted provider-prefix and hex shapes mask with quotes preserved", () => {
  test("unit+run: quoted ghp_ token", async () => {
    expect(maskSecrets(`echo "${GHP}" run`)).toBe(`echo "***" run`)
    const path = await writeLog([shellRow({ command: `echo "${GHP}" run` })])
    const result = await captureRun(["repeats", "--log", path])
    expect(result.out).toContain(`echo "***" run`)
    expect(result.out).not.toContain(GHP)
  })

  test("unit+run: quoted 32-hex token", async () => {
    expect(maskSecrets(`echo "${HEX32}" run`)).toBe(`echo "***" run`)
    const path = await writeLog([shellRow({ command: `echo "${HEX32}" run` })])
    const result = await captureRun(["last", "echo", "--log", path])
    expect(result.code).toBe(0)
    expect(result.out).toContain(`echo "***" run`)
    expect(result.out).not.toContain(HEX32)
  })
})

describe("F3 passwd aligns with password", () => {
  test("unit+run: passwd colon value and JSON key", async () => {
    expect(maskSecrets(`passwd: ${ZZ} run`)).toBe(`passwd: *** run`)
    expect(maskDeep({ passwd: ZZ })).toEqual({ passwd: "***" })
    const path = await writeLog([shellRow({ command: `passwd: ${ZZ} run` })])
    const result = await captureRun(["repeats", "--log", path])
    expect(result.out).toContain("passwd: *** run")
    expect(result.out).not.toContain(ZZ)
    const flatPath = await writeLog([
      shellRow({
        kind: "tool-call",
        tool: "read",
        args: JSON.stringify({ passwd: ZZ, path: "/w/a.ts" }),
        result: JSON.stringify({ output: { content: "ok" } }),
      }),
    ])
    const flat = await captureRun(["show", "ses_h", "--flat", "--log", flatPath, "--db", missingDb()])
    expect(flat.code).toBe(0)
    expect(flat.out).not.toContain(ZZ)
    const line = JSON.parse(flat.out.split("\n").find((l) => l.includes("passwd")) ?? "{}") as { args: string }
    expect(JSON.parse(line.args)).toEqual({ passwd: "***", path: "/w/a.ts" })
  })
})

describe("F4 URL userinfo password masks", () => {
  test("unit+run: bare DSN and attached assignment", async () => {
    expect(maskSecrets(`postgres://user:${ZZ}@host/db run`)).toBe("postgres://user:***@host/db run")
    expect(maskSecrets(`DSN=postgres://user:${ZZ}@host/db run`)).toBe("DSN=postgres://user:***@host/db run")
    const path = await writeLog([
      shellRow({ command: `postgres://user:${ZZ}@host/db run` }),
      shellRow({ command: `DSN=postgres://user:${ZZ}@host/db run` }),
    ])
    const result = await captureRun(["repeats", "--log", path, "--json"])
    expect(result.code).toBe(0)
    expect(result.out).not.toContain(ZZ)
    expect(result.out).toContain("postgres://user:***@host/db")
  })
})

describe("F5 secret-named JSON containers mask every string in the subtree", () => {
  test("unit+run: arrays and objects under secret keys", async () => {
    expect(maskDeep({ password: [ZZ], token: { value: ZZ }, keep: ["ok"] })).toEqual({
      password: ["***"],
      token: { value: "***" },
      keep: ["ok"],
    })
    const path = await writeLog([
      shellRow({
        kind: "tool-call",
        tool: "read",
        args: JSON.stringify({ password: [ZZ], token: { value: ZZ }, path: "/w/a.ts" }),
        result: JSON.stringify({ output: { content: "ok" } }),
      }),
    ])
    const flat = await captureRun(["show", "ses_h", "--flat", "--log", path, "--db", missingDb()])
    expect(flat.code).toBe(0)
    expect(flat.out).not.toContain(ZZ)
    const line = JSON.parse(flat.out.split("\n").find((l) => l.includes("password")) ?? "{}") as { args: string }
    expect(JSON.parse(line.args)).toEqual({ password: ["***"], token: { value: "***" }, path: "/w/a.ts" })
  })
})

describe("F6 secret-shaped workdir masks in repeats and last", () => {
  const secretWorkdir = `/tmp/GH_TOKEN=${GHP}/proj`

  test("repeats: human and --json primaryWorkdir masked, filter stays raw", async () => {
    const path = await writeLog([shellRow({ command: "echo hi", workdir: secretWorkdir })])
    const human = await captureRun(["repeats", "--log", path])
    expect(human.code).toBe(0)
    expect(human.out).not.toContain(GHP)
    expect(human.out).toContain("GH_TOKEN=***")
    const json = await captureRun(["repeats", "--log", path, "--json"])
    const payload = JSON.parse(json.out) as { groups: { primaryWorkdir: string }[] }
    expect(payload.groups[0].primaryWorkdir).toBe("/tmp/GH_TOKEN=***")
    const filtered = await captureRun(["repeats", "--log", path, "--dir", "/tmp/GH_TOKEN="])
    expect(filtered.out).toContain("echo hi")
  })

  test("last: cwd display masked", async () => {
    const path = await writeLog([shellRow({ command: "echo uniquezz run", workdir: secretWorkdir })])
    const result = await captureRun(["last", "echo", "--log", path])
    expect(result.code).toBe(0)
    expect(result.out).not.toContain(GHP)
    expect(result.out).toContain("# cwd: /tmp/GH_TOKEN=***")
    const text = await readFile(path, "utf8")
    expect(findLast(text, { pattern: "echo", count: 1 })[0].workdir).toBe("/tmp/GH_TOKEN=***")
  })
})

describe("F7 meta fields mask at the build point", () => {
  test("run meta human+--json: title/directory/lastWord/models masked", async () => {
    const { Database } = await import("bun:sqlite")
    const dir = await mkdtemp(join(tmpdir(), "ow-hostile-meta-"))
    const dbPath = join(dir, "opencode.db")
    const db = new Database(dbPath)
    db.run("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, slug TEXT NOT NULL, directory TEXT NOT NULL, title TEXT, version TEXT NOT NULL, summary_additions INTEGER, summary_deletions INTEGER, summary_files INTEGER, cost REAL DEFAULT 0 NOT NULL, tokens_input INTEGER DEFAULT 0 NOT NULL, tokens_output INTEGER DEFAULT 0 NOT NULL, tokens_reasoning INTEGER DEFAULT 0 NOT NULL, tokens_cache_read INTEGER DEFAULT 0 NOT NULL, tokens_cache_write INTEGER DEFAULT 0 NOT NULL)")
    db.run("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)")
    db.run(
      "INSERT INTO session_v2 (id, project_id, slug, directory, version, title, cost, tokens_input, tokens_output) VALUES ('ses_meta','p','s',?, 'v', ?, 1, 10, 5)",
      [`/tmp/GH_TOKEN=${GHP}/proj`, `title GH_TOKEN=${GHP} end`],
    )
    db.run(
      "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('m1','ses_meta','assistant',1,1,1,?)",
      [JSON.stringify({ model: { id: GHP, providerID: "p" }, content: [{ type: "text", text: `done GH_TOKEN=${GHP} end` }] })],
    )
    db.close()
    const human = await captureRun(["meta", "ses_meta", "--db", dbPath])
    expect(human.code).toBe(0)
    expect(human.out).not.toContain(GHP)
    expect(human.out).toContain("GH_TOKEN=***")
    const json = await captureRun(["meta", "ses_meta", "--db", dbPath, "--json"])
    expect(json.code).toBe(0)
    expect(json.out).not.toContain(GHP)
    const payload = JSON.parse(json.out) as { meta: { title: string; directory: string; lastWord: string; models: string[] } }
    expect(payload.meta.title).toContain("GH_TOKEN=***")
    expect(payload.meta.directory).toBe("/tmp/GH_TOKEN=***")
    expect(payload.meta.lastWord).toContain("GH_TOKEN=***")
    expect(payload.meta.models).toEqual(["***"])
  })
})

describe("F8 refusal echoes mask caller values", () => {
  test("last no-match pattern with a secret shape does not echo it", async () => {
    const path = await writeLog([shellRow({ command: "echo hi" })])
    const result = await captureRun(["last", GHP, "--log", path])
    expect(result.code).toBe(1)
    expect(result.err).not.toContain(GHP)
    expect(result.err).toContain("no successful command matching")
  })

  test("invalid --since with a secret shape does not echo it", async () => {
    const result = await captureRun(["sessions", "--since", GHP, "--log", "/nonexistent/x.jsonl"])
    expect(result.code).toBe(2)
    expect(result.err).toContain("invalid --since")
    expect(result.out + result.err).not.toContain(GHP)
  })

  test("invalid baseline with a secret-shaped path does not echo it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ow-hostile-base-"))
    const secretDir = join(dir, `GH_TOKEN=${GHP}`)
    await mkdir(secretDir)
    const baselinePath = join(secretDir, "baseline.json")
    await writeFile(baselinePath, "not json")
    const logPath = await writeLog([shellRow({ command: "echo hi" })])
    const result = await captureRun(["digest", "--log", logPath, "--baseline", baselinePath])
    expect(result.code).toBe(2)
    expect(result.err).toContain("invalid baseline JSON")
    expect(result.err).not.toContain(GHP)
    const missing = await captureRun(["digest", "--log", logPath, "--baseline", join(secretDir, "missing.json")])
    expect(missing.code).toBe(1)
    expect(missing.err).toContain("baseline unreadable")
    expect(missing.err).not.toContain(GHP)
  })

  test("unreadable store path with a secret shape does not echo it (sessions)", async () => {
    const secretLog = `/tmp/GH_TOKEN=${GHP}/missing.jsonl`
    const result = await captureRun(["sessions", "--log", secretLog, "--db", missingDb()])
    expect(result.code).toBe(1)
    expect(result.out + result.err).not.toContain(GHP)
  })
})

describe("F9/F10 flag value validation", () => {
  test("--since 0d and overflow windows exit 2 with a clean message", async () => {
    for (const bad of ["0d", "999999999w"]) {
      const result = await captureRun(["sessions", "--since", bad, "--log", "/nonexistent/x.jsonl"])
      expect(`--since ${bad} -> ${result.code}`).toBe(`--since ${bad} -> 2`)
      expect(result.err).toContain("invalid --since")
      expect(result.err).not.toContain("RangeError")
    }
  })

  test("--show positive-integer only; --bytes at least 1", async () => {
    const path = await writeLog([shellRow({ command: "echo hi" })])
    for (const bad of ["1.5", "1e3", "0", "-1"]) {
      const result = await captureRun(["show", "ses_h", "--show", bad, "--log", path, "--db", missingDb()])
      expect(`--show ${bad} -> ${result.code}`).toBe(`--show ${bad} -> 2`)
      expect(result.err).toContain("invalid --show")
    }
    for (const bad of ["0", "0k"]) {
      const result = await captureRun(["show", "ses_h", "--bytes", bad, "--log", path, "--db", missingDb()])
      expect(`--bytes ${bad} -> ${result.code}`).toBe(`--bytes ${bad} -> 2`)
      expect(result.err).toContain("invalid --bytes")
    }
  })
})

describe("F11 positional refusal for doctor/sessions/version", () => {
  test("each verb refuses a positional with exit 2", async () => {
    const path = await writeLog([shellRow({ command: "echo hi" })])
    for (const argv of [
      ["doctor", "extra", "--log", path],
      ["sessions", "extra", "--log", path],
      ["version", "extra"],
    ]) {
      const result = await captureRun(argv)
      expect(`${argv.join(" ")} -> ${result.code}`).toBe(`${argv.join(" ")} -> 2`)
      expect(result.err).toContain("takes no <session> argument")
    }
  })
})

describe("F12-F15 show/json holes", () => {
  test("--show-fails --json with no failures emits the detail envelope", async () => {
    const path = await writeLog([shellRow({ command: "echo hi" })])
    const result = await captureRun(["show", "ses_h", "--show-fails", "--json", "--log", path, "--db", missingDb()])
    expect(result.code).toBe(0)
    expect(JSON.parse(result.out)).toEqual({ session: "ses_h", detail: "" })
    expect(result.err).toContain("no failed lines")
  })

  test("repeats and digest warn on partial-invalid logs even when rows survive", async () => {
    const path = await writeLog([
      shellRow({ command: "sleep 30" }),
      { timestamp: "2026-10-01T10:01:00.000Z", sessionID: "ses_h", cmd: "sleep 30", workdir: "/w", outcome: "success", exitCode: 0 },
    ])
    const repeats = await captureRun(["repeats", "--log", path])
    expect(repeats.code).toBe(0)
    expect(repeats.err).toContain("unrecognized record shape")
    expect(repeats.out).toContain("sleep 30")
    const digest = await captureRun(["digest", "--log", path])
    expect(digest.code).toBe(0)
    expect(digest.err).toContain("unrecognized record shape")
  })

  test("last warns when the --since window reaches past the retained store", async () => {
    const path = await writeLog([shellRow({ timestamp: "2020-01-01T10:00:00.000Z", command: "echo prunedzz" })])
    const result = await captureRun(["last", "echo", "--since", "3650d", "--log", path])
    expect(result.code).toBe(0)
    expect(result.err).toContain("older records were pruned by the ring cap")
  })

  test("joinSession records carry model: null when the DB is unavailable", async () => {
    const path = await writeLog([shellRow({ command: "echo hi" })])
    const result = await joinSession({ sessionID: "ses_h", dbPath: missingDb(), logPath: path })
    expect(result.records.length).toBeGreaterThan(0)
    expect(result.records[0]).toHaveProperty("model", null)
  })
})

describe("F16-F19 digest/last semantics and CLI text", () => {
  test("digest baseline schema gate: schema != 1 refuses, schema-less stays lenient", async () => {
    expect(parseDigestBaseline(JSON.stringify({ schema: 2, metrics: {} }))).toBeNull()
    expect(parseDigestBaseline(JSON.stringify({ schema: 1, metrics: {} }))).not.toBeNull()
    expect(parseDigestBaseline(JSON.stringify({ metrics: {} }))).not.toBeNull()
    const dir = await mkdtemp(join(tmpdir(), "ow-hostile-schema-"))
    const badPath = join(dir, "bad-schema.json")
    await writeFile(badPath, JSON.stringify({ schema: 2, metrics: { records: 1 } }))
    const logPath = await writeLog([shellRow({ command: "sleep 30" })])
    const bad = await captureRun(["digest", "--log", logPath, "--baseline", badPath])
    expect(bad.code).toBe(2)
    expect(bad.err).toContain("invalid baseline JSON")
    const okPath = join(dir, "no-schema.json")
    await writeFile(okPath, JSON.stringify({ metrics: { records: 1 } }))
    const ok = await captureRun(["digest", "--log", logPath, "--baseline", okPath])
    expect(ok.code).toBe(0)
  })

  test("last sorts by parsed time and --since drops unparseable timestamps", () => {
    const text = [
      shellRow({ timestamp: "2026-10-01T12:00:00+02:00", command: "echo alpha", workdir: "/w/a" }),
      shellRow({ timestamp: "2026-10-01T11:00:00Z", command: "echo beta", workdir: "/w/b" }),
      shellRow({ timestamp: "not-a-date", command: "echo gamma", workdir: "/w/g" }),
    ].map((row) => JSON.stringify(row)).join("\n")
    const out = findLast(text, { pattern: "echo", count: 5 })
    expect(out.map((m) => m.command)).toEqual(["echo beta", "echo alpha", "echo gamma"])
    const windowed = findLast(text, { pattern: "echo", count: 5, sinceMs: 86_400_000, now: Date.parse("2026-10-02T10:00:00Z") })
    expect(windowed.map((m) => m.command)).toEqual(["echo beta", "echo alpha"])
  })

  test("command-expected error derives the full list from COMMANDS", () => {
    expect(parseArgs([]).error).toBe(`command expected: ${COMMANDS.join("|")} (--help)`)
  })

  test("version verb help carries exits and an example like the other verbs", async () => {
    const result = await captureRun(["version", "--help"])
    expect(result.code).toBe(0)
    expect(result.out).toContain("exits:")
    expect(result.out).toContain("example: ow version --json")
  })
})

describe("F20 tree warning dedupe", () => {
  test("identical warnings from parent and child appear once", async () => {
    const path = await writeLog([
      shellRow({
        kind: "tool-call",
        tool: "subagent",
        command: undefined,
        args: JSON.stringify({ agent: "explore", sessionID: "ses_child_h", description: "child job" }),
      }),
      shellRow({ sessionID: "ses_child_h", command: "echo child" }),
    ])
    const result = await loadTreeRecords({ sessionID: "ses_h", dbPath: missingDb(), logPath: path })
    expect(result.warnings.length).toBeGreaterThan(0)
    expect(new Set(result.warnings).size).toBe(result.warnings.length)
    expect(result.warnings.filter((w) => w === "message table unavailable — records emitted without intent")).toHaveLength(1)
  })
})

describe("R1 spaced-separator quoted multi-token value masks to the closing quote", () => {
  test("unit+run: double-quoted spaced value collapses to one quoted mask", async () => {
    const input = `DB_PASSWORD = "${ZZ} tail${ZZ} words" run`
    expect(maskSecrets(input)).toBe(`DB_PASSWORD = "***" run`)
    const path = await writeLog([shellRow({ command: input })])
    const result = await captureRun(["repeats", "--log", path])
    expect(result.code).toBe(0)
    expect(result.out).toContain(`DB_PASSWORD = "***" run`)
    expect(result.out).not.toContain(ZZ)
  })

  test("unit+run: single-quoted spaced value collapses to one quoted mask", async () => {
    const input = `password : '${ZZ} tail${ZZ}' run`
    expect(maskSecrets(input)).toBe(`password : '***' run`)
    const path = await writeLog([shellRow({ command: input })])
    const result = await captureRun(["repeats", "--log", path])
    expect(result.code).toBe(0)
    expect(result.out).toContain(`password : '***' run`)
    expect(result.out).not.toContain(ZZ)
  })

  test("attached quoted assignment stays masked through the stash path", async () => {
    const input = `DB_PASSWORD="${ZZ} tail${ZZ} words" run`
    expect(maskCommandText(input)).toBe(`DB_PASSWORD=*** run`)
    const path = await writeLog([shellRow({ command: input })])
    const result = await captureRun(["repeats", "--log", path])
    expect(result.code).toBe(0)
    expect(result.out).toContain("DB_PASSWORD=*** run")
    expect(result.out).not.toContain(ZZ)
  })
})

describe("R2 --dir JSON echo is masked in repeats/retries and digest envelopes", () => {
  const secretDir = `/tmp/GH_TOKEN=${GHP}/proj`

  test("repeats --json: dir field masked, sentinel absent, filter stays raw", async () => {
    const path = await writeLog([shellRow({ command: "echo hi", workdir: secretDir })])
    const result = await captureRun(["repeats", "--json", "--dir", secretDir, "--log", path])
    expect(result.code).toBe(0)
    expect(result.out).not.toContain(GHP)
    expect(result.out).not.toContain(ZZ)
    const payload = JSON.parse(result.out) as { dir: string; groups: { primaryWorkdir: string }[] }
    expect(payload.dir).toBe("/tmp/GH_TOKEN=***")
    expect(payload.groups).toHaveLength(1)
  })

  test("digest --json: dir field masked, sentinel absent", async () => {
    const path = await writeLog([shellRow({ command: "sleep 30", workdir: secretDir })])
    const result = await captureRun(["digest", "--json", "--dir", secretDir, "--log", path])
    expect(result.code).toBe(0)
    expect(result.out).not.toContain(GHP)
    expect(result.out).not.toContain(ZZ)
    const payload = JSON.parse(result.out) as { dir: string }
    expect(payload.dir).toBe("/tmp/GH_TOKEN=***")
  })
})

describe("R4 every verb-help entry carries an example line", () => {
  test("meta and reads examples render, and no verb lacks one", async () => {
    for (const command of COMMANDS) {
      expect(VERB_HELP[command].some((line) => line.startsWith("example:"))).toBe(true)
    }
    const meta = await captureRun(["meta", "--help"])
    expect(meta.code).toBe(0)
    expect(meta.out).toContain("example: ow meta <session> --json")
    const reads = await captureRun(["reads", "--help"])
    expect(reads.code).toBe(0)
    expect(reads.out).toContain("example: ow reads <session> --since 1d")
  })
})
