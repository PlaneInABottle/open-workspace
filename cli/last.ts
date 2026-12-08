import { readFile } from "node:fs/promises"

import { DEFAULT_LOG_PATH } from "./join"
import { maskCommandText } from "./up-evidence"

export type LastMatch = { command: string; workdir: string; timestamp: string; sessionID: string; exitCode: number }

/** Command redaction (implementation lives in up-evidence.ts, the single
 * shared source every reader uses, so last and the joined views can never
 * diverge). */
export const maskCommand = (command: string): string => maskCommandText(command)

const escapeRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** Command-position prefix: start of command or after `;` `&` `|` `(` `$(` (optionally followed by `do`/`then`/`else`), then
 * any env assignments and plain wrappers, then an optional path. Newlines are
 * not separators, so heredoc/quoted bodies never count as an invocation. */
const COMMAND_START = String.raw`(?:^|[;&|(]|\$\()[ \t]*(?:(?:do|then|else)[ \t]+)?(?:(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S*)|timeout\s+\d+\S*|env|time|sudo|nohup|exec)\s+)*(?:[^\s;&|()]*/)?`

/** Heredoc bodies are data, not invocations: drop everything after the line
 * that opens the first heredoc (`<<`, `<<-`, quoted or bare delimiter). */
const withoutHeredocBody = (command: string): string => {
  const open = /<<-?[ \t]*['"]?\w+['"]?[^\n]*/.exec(command)
  return open ? command.slice(0, open.index + open[0].length) : command
}

/** True when `pattern` begins a command (token position), not just a substring. */
export const atCommandPosition = (command: string, pattern: string): boolean =>
  new RegExp(`${COMMAND_START}${escapeRegex(pattern)}(?=$|[\\s;&|)])`, "i").test(withoutHeredocBody(command))

/** `ow` invoking itself (bare, `./ow`, or by path) never counts as prior work. */
const isOwInvocation = (command: string): boolean => atCommandPosition(command, "ow")

/** Newest-first distinct (command, cwd) shell records whose masked command
 * contains `pattern` (case-insensitive); matches at a command position beat
 * substring-only matches, and `ow` invocations are skipped. `failed` selects non-zero exits
 * instead of exit 0; rows without a numeric exit code never match. */
export const findLast = (
  logText: string,
  options: { pattern: string; count: number; failed?: boolean; sinceMs?: number | null; dir?: string; now?: number },
): LastMatch[] => {
  const needle = options.pattern.toLowerCase()
  const cutoff = options.sinceMs ? (options.now ?? Date.now()) - options.sinceMs : null
  const rows: LastMatch[] = []
  for (const line of logText.split("\n")) {
    if (!line.trim()) continue
    let record: Record<string, unknown>
    try {
      record = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }
    const { command, workdir, timestamp, exitCode, sessionID } = record
    if (typeof command !== "string" || typeof workdir !== "string" || typeof timestamp !== "string") continue
    if (typeof exitCode !== "number" || (options.failed ? exitCode === 0 : exitCode !== 0)) continue
    const at = Date.parse(timestamp)
    if (cutoff !== null && !(at >= cutoff)) continue
    if (options.dir && !workdir.startsWith(options.dir)) continue
    rows.push({ command, workdir, timestamp, sessionID: typeof sessionID === "string" ? sessionID : "", exitCode })
  }
  rows.sort((a, b) => {
    const ta = Date.parse(a.timestamp)
    const tb = Date.parse(b.timestamp)
    const aValid = Number.isFinite(ta)
    const bValid = Number.isFinite(tb)
    if (aValid && bValid) return tb - ta
    if (aValid) return -1
    if (bValid) return 1
    return 0
  })
  const candidates = rows
    .map((row) => ({ ...row, command: maskCommand(row.command), workdir: maskCommand(row.workdir) }))
    .filter((row) => withoutHeredocBody(row.command).toLowerCase().includes(needle) && !isOwInvocation(row.command))
  // Token-position matches win outright; plain substring hits (outside heredoc
  // bodies) are the fallback.
  const tokenHits = candidates.filter((row) => atCommandPosition(row.command, options.pattern))
  const pool = tokenHits.length > 0 ? tokenHits : candidates
  const seen = new Set<string>()
  const out: LastMatch[] = []
  for (const row of pool) {
    const key = `${row.workdir}\u0000${row.command}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(row)
    if (out.length >= options.count) break
  }
  return out
}

export const formatLast = (matches: LastMatch[], failed = false): string =>
  matches
    .map((m) =>
      [`# cwd: ${maskCommand(m.workdir)}`, `# at: ${m.timestamp}  session: ${m.sessionID}${failed ? `  exit: ${m.exitCode}` : ""}`, m.command].join("\n"),
    )
    .join("\n\n")

export const readLog = async (logPath: string = DEFAULT_LOG_PATH): Promise<string | null> => {
  try {
    return await readFile(logPath, "utf8")
  } catch {
    return null
  }
}
