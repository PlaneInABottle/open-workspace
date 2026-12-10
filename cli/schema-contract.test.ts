/** Reader-side fixture contract: the committed parity fixture carries every
 * record kind with the fields the readers consume, every verb returns records
 * from it, and a producer-shape change (command -> cmd) fails loudly instead of
 * rendering a false empty view. The producer is out of scope. */

import { describe, expect, test } from "bun:test"
import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { Database } from "bun:sqlite"

import { run } from "./cli"

const FIXTURE = resolve(import.meta.dir, "parity-fixtures", "shell-events.jsonl")

const fixtureRecords = async (): Promise<Record<string, unknown>[]> =>
  (await readFile(FIXTURE, "utf8"))
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>)

const kindOf = (record: Record<string, unknown>): string =>
  typeof record.kind === "string" ? record.kind : "shell"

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

const tempLog = async (records: Record<string, unknown>[]): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "ow-schema-"))
  const path = join(dir, "shell-events.jsonl")
  await writeFile(path, records.map((record) => JSON.stringify(record)).join("\n") + "\n")
  return path
}

/** Producer-shape break: the shell field renamed, everything else intact. */
const renameCommand = (records: Record<string, unknown>[]): Record<string, unknown>[] =>
  records.map((record) => {
    if (!("command" in record)) return record
    const { command, ...rest } = record
    return { ...rest, cmd: command }
  })

const fixtureDb = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "ow-schema-db-"))
  const dbPath = join(dir, "opencode.db")
  const db = new Database(dbPath)
  db.run("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT)")
  db.run("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)")
  db.close()
  return dbPath
}

describe("fixture shape (what the readers depend on)", () => {
  test("every kind is present with its required fields", async () => {
    const records = await fixtureRecords()
    const kinds = records.map(kindOf)
    for (const kind of ["truncated", "shell", "file-edit", "tool-call", "permission"]) {
      expect(kinds).toContain(kind)
    }

    const marker = records.find((record) => kindOf(record) === "truncated")
    expect(typeof marker?.dropped).toBe("number")
    const cap = marker?.cap as { bytes?: unknown; lines?: unknown }
    expect(typeof cap.bytes).toBe("number")
    expect(typeof cap.lines).toBe("number")

    const shell = records.filter((record) => kindOf(record) === "shell")
    for (const record of shell) {
      expect(typeof record.timestamp).toBe("string")
      expect(typeof record.sessionID).toBe("string")
      expect(typeof record.command).toBe("string")
      expect(typeof record.workdir).toBe("string")
      expect(typeof record.outcome).toBe("string")
      expect(typeof record.exitCode).toBe("number")
      expect(typeof record.durationMs).toBe("number")
      expect(typeof record.excerpt).toBe("string")
    }
    expect(shell.some((record) => typeof record.callID === "string" && typeof record.projectID === "string")).toBe(true)
    // Size stats are additive: legacy shell rows carry none (read as null,
    // never 0); the sized rows carry numeric/boolean fields.
    const sizedShell = shell.filter((record) => "outputBytes" in record)
    expect(sizedShell.length).toBeGreaterThan(0)
    for (const record of sizedShell) {
      expect(typeof record.outputBytes).toBe("number")
      expect(typeof record.tokensEst).toBe("number")
      expect(typeof record.inputBytes).toBe("number")
      expect(typeof record.truncated).toBe("boolean")
    }
    // Producer-realistic sized shell row: bounded-excerpt marker present,
    // excerpt within the 2 KiB success budget, truncated consistent.
    const sized = sizedShell.find((record) => record.outputBytes === 4800)
    expect(sized).toBeDefined()
    expect(String(sized?.excerpt)).toContain("orta kesildi")
    expect(Buffer.byteLength(String(sized?.excerpt), "utf8")).toBeLessThanOrEqual(2048)
    expect(sized?.truncated).toBe(true)

    const edits = records.filter((record) => kindOf(record) === "file-edit")
    expect(edits.map((record) => record.tool)).toEqual(expect.arrayContaining(["edit", "patch"]))
    for (const record of edits) {
      expect(typeof record.path).toBe("string")
      expect(typeof record.workdir).toBe("string")
      expect(typeof record.outcome).toBe("string")
    }

    const toolCalls = records.filter((record) => kindOf(record) === "tool-call")
    expect(toolCalls.length).toBeGreaterThan(0)
    for (const record of toolCalls) {
      expect(typeof record.tool).toBe("string")
      expect(() => JSON.parse(String(record.args))).not.toThrow()
      expect(() => JSON.parse(String(record.result))).not.toThrow()
      expect(typeof record.outcome).toBe("string")
    }
    const sizedTools = toolCalls.filter((record) => "outputBytes" in record)
    expect(sizedTools.length).toBeGreaterThan(0)
    for (const record of sizedTools) {
      expect(typeof record.outputBytes).toBe("number")
      expect(typeof record.tokensEst).toBe("number")
      expect(typeof record.truncated).toBe("boolean")
    }
    // Tool-call outputBytes is the result TEXT byte length (content text +
    // newline), never the JSON wrapper bytes.
    const sizedTool = sizedTools[0]
    expect(sizedTool.outputBytes).toBe(Buffer.byteLength("export const app = 1\n", "utf8"))
    expect(sizedTool.outputChars).toBe(21)

    const permissions = records.filter((record) => kindOf(record) === "permission")
    expect(permissions.length).toBeGreaterThan(0)
    for (const record of permissions) {
      expect(typeof record.action).toBe("string")
      expect(Array.isArray(record.resources)).toBe(true)
      expect(typeof record.effect).toBe("string")
    }
  })
})

describe("every log-reading verb returns records from the fixture", () => {
  test("sessions / show / show --tree / reads / last / repeats / retries / --flat", async () => {
    const dbPath = await fixtureDb()
    const sessions = await captureRun(["sessions", "--json", "--log", FIXTURE, "--db", dbPath])
    expect(sessions.code).toBe(0)
    expect((JSON.parse(sessions.out) as { sessions: unknown[] }).sessions.length).toBe(2)

    const show = await captureRun(["show", "ses_fix", "--json", "--log", FIXTURE, "--db", dbPath])
    expect(show.code).toBe(0)
    expect((JSON.parse(show.out) as { groups: unknown[] }).groups.length).toBeGreaterThan(0)

    const tree = await captureRun(["show", "ses_fix", "--tree", "--json", "--log", FIXTURE, "--db", dbPath])
    expect(tree.code).toBe(0)
    expect((JSON.parse(tree.out) as { tree: { sessionID: string } }).tree.sessionID).toBe("ses_fix")

    const reads = await captureRun(["reads", "ses_fix", "--json", "--log", FIXTURE, "--db", dbPath])
    expect(reads.code).toBe(0)
    expect((JSON.parse(reads.out) as { reads: { path: string }[] }).reads.map((read) => read.path)).toContain("src/app.ts")

    const last = await captureRun(["last", "echo hi", "--log", FIXTURE])
    expect(last.code).toBe(0)
    expect(last.out).toContain("echo hi")

    const repeats = await captureRun(["repeats", "--json", "--log", FIXTURE])
    expect(repeats.code).toBe(0)
    const repeatGroups = (JSON.parse(repeats.out) as { groups: { command: string; count: number }[] }).groups
    expect(repeatGroups.length).toBeGreaterThan(0)
    expect(repeatGroups.find((group) => group.command === "flake-check --once")?.count).toBe(2)

    const retries = await captureRun(["retries", "--json", "--log", FIXTURE])
    expect(retries.code).toBe(0)
    const retryGroups = (JSON.parse(retries.out) as { groups: { command: string; transitions: number }[] }).groups
    expect(retryGroups.some((group) => group.command === "flake-check --once" && group.transitions === 1)).toBe(true)

    const flat = await captureRun(["show", "ses_fix", "--flat", "--log", FIXTURE, "--db", dbPath])
    expect(flat.code).toBe(0)
    const flatLines = flat.out.split("\n").filter((line) => line.trim().length > 0)
    expect(flatLines.length).toBe(8)
    for (const line of flatLines) expect(() => JSON.parse(line)).not.toThrow()
  })

  test("doctor reads the fixture marker and reports it", async () => {
    const dbPath = await fixtureDb()
    const result = await captureRun(["doctor", "--json", "--log", FIXTURE, "--db", dbPath])
    expect(result.code).toBe(1) // the fixture is old by construction: hook stale
    const payload = JSON.parse(result.out) as { checks: { name: string; ok: boolean; detail: string }[] }
    const ring = payload.checks.find((check) => check.name === "ring")
    expect(ring?.detail).toContain("from head truncated marker")
    expect(ring?.detail).toContain("dropped 1234 record(s)")
  })
})

describe("producer-shape break fails loudly", () => {
  test("shell-only readers: command -> cmd exits 1 with a warning, never a false empty", async () => {
    const path = await tempLog(renameCommand(await fixtureRecords()))
    for (const argv of [["repeats", "--json", "--log", path], ["retries", "--json", "--log", path]]) {
      const result = await captureRun(argv)
      expect(argv.join(" ") + " -> " + result.code).toBe(argv.join(" ") + " -> 1")
      expect(result.err).toContain("unrecognized record shape")
      expect(result.out).toBe("")
    }
    const last = await captureRun(["last", "echo", "--log", path])
    expect(last.code).toBe(1)
  })

  test("joined readers: a log with only renamed shell rows exits 1 with a warning", async () => {
    const shellOnly = (await fixtureRecords()).filter((record) => kindOf(record) === "shell")
    const path = await tempLog(renameCommand(shellOnly))
    const dbPath = await fixtureDb()
    for (const argv of [
      ["show", "ses_fix", "--log", path, "--db", dbPath],
      ["show", "ses_fix", "--json", "--log", path, "--db", dbPath],
      ["show", "ses_fix", "--tree", "--log", path, "--db", dbPath],
      ["reads", "ses_fix", "--log", path, "--db", dbPath],
      ["sessions", "--json", "--log", path, "--db", dbPath],
    ]) {
      const result = await captureRun(argv)
      expect(argv.join(" ") + " -> " + result.code).toBe(argv.join(" ") + " -> 1")
      expect(result.err).toContain("unrecognized record shape")
      expect(result.out).not.toContain("no records")
      expect(result.out).not.toContain("no sessions")
    }
  })
})

describe("pruned session store", () => {
  test("sidecar records survive with an explicit pruned warning", async () => {
    const dbPath = await fixtureDb() // tables exist, no session rows
    const result = await captureRun(["show", "ses_fix", "--json", "--log", FIXTURE, "--db", dbPath])
    expect(result.code).toBe(0)
    const payload = JSON.parse(result.out) as { warnings: string[]; groups: unknown[] }
    expect(payload.warnings).toContain("session not in db (pruned); task labels unavailable")
    expect(payload.groups.length).toBeGreaterThan(0)
    expect(result.err).toContain("session not in db (pruned)")
  })
})
