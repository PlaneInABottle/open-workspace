/** Masking acceptance: three sentinel secrets must never reach rendered output
 * of any verb (human, --json, --tree, --flat), variable names stay, and
 * ordinary text is byte-identical when no secret shape is present. */

import { describe, expect, test } from "bun:test"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { run } from "./cli"
import { formatGrouped, groupByTask, maskJsonText, maskText } from "./join"

const S1 = "ghp_MASKSENTINELaaaaaaaaaaaaaaaaaaaaaaa"
const S2 = "MASKSENTINEL-bearer-value"
const S3 = "MASKSENTINEL-password"
const LEAKS = [S1, S2, S3]

const fixtureRows = (): Record<string, unknown>[] => [
  {
    timestamp: "2026-10-01T10:00:00.000Z",
    sessionID: "ses_mask",
    messageID: "m1",
    agent: "implementer",
    projectID: "proj_mask",
    command: `GH_TOKEN=${S1} curl -s https://example.test/api`,
    workdir: "/tmp/mask-proj",
    outcome: "success",
    exitCode: 0,
    durationMs: 40,
    excerpt: `HTTP/1.1 200 OK\nAuthorization: Bearer ${S2}`,
  },
  {
    timestamp: "2026-10-01T10:01:00.000Z",
    sessionID: "ses_mask",
    messageID: "m2",
    command: `DB_PASSWORD=${S3} psql -c 'select 1'`,
    workdir: "/tmp/mask-proj",
    outcome: "failure",
    exitCode: 1,
    durationMs: 10,
    excerpt: `fatal: authentication failed (DB_PASSWORD=${S3})`,
  },
  {
    timestamp: "2026-10-01T10:02:00.000Z",
    sessionID: "ses_mask",
    messageID: "m3",
    command: `DB_PASSWORD=${S3} psql -c 'select 1'`,
    workdir: "/tmp/mask-proj",
    outcome: "success",
    exitCode: 0,
    durationMs: 12,
    excerpt: "1 row",
  },
  {
    timestamp: "2026-10-01T10:03:00.000Z",
    sessionID: "ses_mask",
    messageID: "m4",
    kind: "tool-call",
    tool: "read",
    args: JSON.stringify({ path: "/w/app.ts", token: S1 }),
    result: JSON.stringify({ output: { content: `Authorization: Bearer ${S2}` } }),
    outcome: "completed",
    durationMs: 5,
  },
  {
    timestamp: "2026-10-01T10:04:00.000Z",
    sessionID: "ses_mask",
    messageID: "m5",
    kind: "tool-call",
    tool: "read",
    args: JSON.stringify({ path: `/w/GH_TOKEN=${S1}/app.ts` }),
    result: JSON.stringify({ output: { content: "ok" } }),
    outcome: "completed",
    durationMs: 5,
  },
  {
    timestamp: "2026-10-01T10:05:00.000Z",
    sessionID: "ses_mask",
    messageID: "m6",
    kind: "file-edit",
    tool: "edit",
    path: "/w/a.ts",
    workdir: "/tmp/mask-proj",
    outcome: "completed",
    durationMs: 2,
  },
]

const logFile = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "ow-mask-"))
  const path = join(dir, "shell-events.jsonl")
  await writeFile(path, fixtureRows().map((row) => JSON.stringify(row)).join("\n") + "\n")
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

const missingDb = (): string => join(tmpdir(), "ow-mask-missing", "opencode.db")

const expectNoLeak = (text: string): void => {
  for (const leak of LEAKS) expect(text).not.toContain(leak)
}

describe("every rendered surface is masked", () => {
  test("show (human): names stay, values drop, ordinary text survives", async () => {
    const path = await logFile()
    const result = await captureRun(["show", "ses_mask", "--log", path, "--db", missingDb()])
    expect(result.code).toBe(0)
    expectNoLeak(result.out + result.err)
    expect(result.out).toContain("GH_TOKEN=***")
    expect(result.out).toContain("DB_PASSWORD=***")
    // The readable parts of each line survive.
    expect(result.out).toContain("curl -s")
    expect(result.out).toContain("psql -c")
    expect(result.out).toContain("/w/a.ts")
  })

  test("show --json: values masked in the groups tree, keys intact", async () => {
    const path = await logFile()
    const result = await captureRun(["show", "ses_mask", "--json", "--log", path, "--db", missingDb()])
    expect(result.code).toBe(0)
    expectNoLeak(result.out)
    const payload = JSON.parse(result.out) as { groups: { taskRef: string; lines: { variants: string[]; excerpts: string[]; results: string[] }[] }[] }
    const text = JSON.stringify(payload)
    expectNoLeak(text)
    const variants = payload.groups.flatMap((group) => group.lines.flatMap((line) => line.variants))
    expect(variants.some((variant) => variant.includes("GH_TOKEN=***"))).toBe(true)
    expect(variants.some((variant) => variant.includes('"token":"***"'))).toBe(true)
    expect(text).toContain("path")
    // The Bearer header in the success excerpt is masked wherever it is emitted.
    const excerpts = payload.groups.flatMap((group) => group.lines.flatMap((line) => line.excerpts))
    expect(excerpts.some((excerpt) => excerpt.includes("Authorization: ***"))).toBe(true)
  })

  test("show --tree: labels and lines are masked", async () => {
    const path = await logFile()
    const result = await captureRun(["show", "ses_mask", "--tree", "--log", path, "--db", missingDb()])
    expect(result.code).toBe(0)
    expectNoLeak(result.out + result.err)
    expect(result.out).toContain("session ses_mask")
  })

  test("reads: a secret-shaped read path is masked", async () => {
    const path = await logFile()
    const result = await captureRun(["reads", "ses_mask", "--log", path, "--db", missingDb(), "--json"])
    expect(result.code).toBe(0)
    expectNoLeak(result.out)
    const payload = JSON.parse(result.out) as { reads: { path: string }[] }
    expect(payload.reads.some((read) => read.path.includes("GH_TOKEN=***"))).toBe(true)
    expect(payload.reads.some((read) => read.path === "/w/app.ts")).toBe(true)
  })

  test("show --flat: every line parses, args/results are value-masked with keys kept", async () => {
    const path = await logFile()
    const result = await captureRun(["show", "ses_mask", "--flat", "--log", path, "--db", missingDb()])
    expect(result.code).toBe(0)
    expectNoLeak(result.out)
    const lines = result.out.split("\n").filter((line) => line.trim().length > 0).map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(lines.length).toBe(6)
    const read = lines.find((line) => line.kind === "tool-call" && typeof line.args === "string" && line.args.includes('"path":"/w/app.ts"'))
    expect(read).toBeDefined()
    const args = JSON.parse(String(read?.args)) as Record<string, unknown>
    expect(Object.keys(args).sort()).toEqual(["path", "token"])
    expect(args["token"]).toBe("***")
    expect(args["path"]).toBe("/w/app.ts")
    const resultField = String(read?.result)
    // The masked phrase keeps its shape (the whole value is starred), and the
    // re-stringified JSON stays parseable.
    expect(resultField).toContain("Authorization: ***")
    expect(JSON.parse(resultField)).toHaveProperty("output")
  })

  test("repeats and retries: human and --json stay clean", async () => {
    const path = await logFile()
    const repeats = await captureRun(["repeats", "--log", path, "--json"])
    expect(repeats.code).toBe(0)
    expectNoLeak(repeats.out)
    const payload = JSON.parse(repeats.out) as { groups: { command: string }[] }
    expect(payload.groups.some((group) => group.command.includes("GH_TOKEN=***"))).toBe(true)
    const repeatsHuman = await captureRun(["repeats", "--log", path])
    expectNoLeak(repeatsHuman.out)
    expect(repeatsHuman.out).toContain("GH_TOKEN=***")

    const retries = await captureRun(["retries", "--log", path, "--json"])
    expect(retries.code).toBe(0)
    expectNoLeak(retries.out)
    const retryPayload = JSON.parse(retries.out) as { groups: { command: string; transitions: number }[] }
    expect(retryPayload.groups.some((group) => group.transitions === 1 && group.command.includes("DB_PASSWORD=***"))).toBe(true)
    const retriesHuman = await captureRun(["retries", "--log", path])
    expectNoLeak(retriesHuman.out)
    expect(retriesHuman.out).toContain("DB_PASSWORD=***")
  })

  test("sessions: human and --json stay clean", async () => {
    const path = await logFile()
    const human = await captureRun(["sessions", "--log", path, "--db", missingDb()])
    expect(human.code).toBe(0)
    expectNoLeak(human.out + human.err)
    expect(human.out).toContain("/tmp/mask-proj")
    const json = await captureRun(["sessions", "--json", "--log", path, "--db", missingDb()])
    expect(json.code).toBe(0)
    expectNoLeak(json.out)
  })
})

describe("JSON values under secret-named keys", () => {
  test("masked by key, not only by shape (the token walk reads such a value as a flag)", () => {
    // Legacy text-mask behavior: a bare token ending in a secret word is read as
    // a flag and kept (its value is expected next), so a JSON walk must mask by
    // key instead of relying on the whitespace tokenizer.
    const looksLikeFlag = "value-password"
    expect(maskText(looksLikeFlag)).toBe(looksLikeFlag)
    const masked = maskJsonText(JSON.stringify({ path: "/w/a.ts", password: looksLikeFlag, nested: { token: looksLikeFlag } }))
    expect(JSON.parse(masked)).toEqual({ path: "/w/a.ts", password: "***", nested: { token: "***" } })
    // Non-secret keys keep their (non-secret-shaped) values.
    expect(JSON.parse(maskJsonText(JSON.stringify({ path: "/w/a.ts" })))).toEqual({ path: "/w/a.ts" })
  })
})

describe("ordinary text is untouched", () => {
  test("the mask is identity when no secret shape is present", () => {
    const ordinary = [
      "pnpm test --filter app",
      "/Users/me/project/src/a.ts",
      "git status --short",
      "uv run pytest tests/a.py -q",
      "echo done",
    ]
    for (const text of ordinary) expect(maskText(text)).toBe(text)
    expect(maskJsonText('{"path":"/w/a.ts","limit":10}')).toBe('{"path":"/w/a.ts","limit":10}')
  })

  test("grouped output for an ordinary command is unchanged", () => {
    const groups = groupByTask([{ command: "echo hi", outcome: "success", intent: null, messageID: "m1", taskRef: "t" }])
    const text = formatGrouped(groups)
    expect(groups[0].lines[0].signature).toBe("echo <arg>")
    expect(groups[0].lines[0].variants).toEqual(["echo hi"])
    expect(text).toContain("echo <arg>")
  })
})
