
/** ow compare: two sessions side by side (DB only). Deltas are b - a;
 * a null side makes the delta null — never a fabricated 0. Alignment is
 * by level crossing: requests needed to reach each prompt-token level. */

import type { SessionMeta } from "./join"
import type { SessionAnalysis, ToolOutputTotal } from "./context"

export type NormalizedMetrics = {
  costPerRequest: number | null
  promptTokensPerRequest: number | null
  reasoningShare: number | null
  outputPerPrompt: number | null
  cacheWritePerRequest: number | null
}

export type CompareSide = {
  sessionID: string
  meta: SessionMeta | null
  /** False when this side's provider reports no cache-write tokens. */
  cacheWriteReported: boolean
  forkSessionId: string | null
  forkBoundarySeq: number | null
  /** Character length of this side's first user message (null when none);
   * sameTaskHint requires both sides at least 80 chars. */
  firstUserLength: number | null
  totals: SessionAnalysis["totals"]
  active: SessionAnalysis["active"]
  compactions: number
  crossings: { threshold: number; requestsToReach: number | null }[]
  topToolOutput: ToolOutputTotal[]
  normalized: NormalizedMetrics
}

export type ComparePayload = {
  schema: 1
  a: CompareSide
  b: CompareSide
  delta: {
    cost: number | null
    promptTokens: number | null
    cacheHitRate: number | null
    avgContextTokens: number | null
    assistantRequests: number | null
    compactions: number | null
    normalized: NormalizedMetrics
  }
  levelDelta: { threshold: number; aRequestsToReach: number | null; bRequestsToReach: number | null }[]
  /** True when both sessions' first user message texts hash identically (hint only). */
  sameTaskHint: boolean
  notes: string[]
}

const round6 = (v: number): number => Number(v.toFixed(6))
const round4 = (v: number): number => Number(v.toFixed(4))
const round2 = (v: number): number => Number(v.toFixed(2))

const effectiveCost = (meta: SessionMeta | null): number | null =>
  meta === null || meta.costReported === false ? null : meta.cost

const normalizedOf = (analysis: SessionAnalysis, meta: SessionMeta | null): NormalizedMetrics => {
  const req = analysis.totals.assistantRequests
  const prompt = analysis.totals.promptTokens
  return {
    costPerRequest: effectiveCost(meta) !== null && req > 0 ? round6((effectiveCost(meta) as number) / req) : null,
    promptTokensPerRequest: req > 0 ? round2(prompt / req) : null,
    reasoningShare: prompt > 0 ? round4(analysis.totals.reasoningTokens / prompt) : null,
    outputPerPrompt: prompt > 0 ? round4(analysis.totals.outputTokens / prompt) : null,
    cacheWritePerRequest: req > 0 ? round2(analysis.totals.cacheWrite / req) : null,
  }
}

const sideOf = (analysis: SessionAnalysis, meta: SessionMeta | null): CompareSide => ({
  sessionID: analysis.sessionID,
  meta,
  cacheWriteReported: analysis.totals.cacheWriteReported,
  firstUserLength: analysis.firstUserLength,
  forkSessionId: analysis.forkSessionId ?? meta?.forkSessionId ?? null,
  forkBoundarySeq: analysis.forkBoundarySeq ?? meta?.forkBoundarySeq ?? null,
  totals: analysis.totals,
  active: analysis.active,
  compactions: analysis.compactions.length,
  crossings: analysis.crossings.map((c) => ({ threshold: c.threshold, requestsToReach: c.requestsToReach })),
  topToolOutput: analysis.toolOutput,
  normalized: normalizedOf(analysis, meta),
})

const diff = (b: number | null | undefined, a: number | null | undefined): number | null =>
  typeof a !== "number" || typeof b !== "number" || !Number.isFinite(a) || !Number.isFinite(b) ? null : b - a

export const buildCompare = (a: SessionAnalysis, b: SessionAnalysis, aMeta: SessionMeta | null, bMeta: SessionMeta | null): ComparePayload => {
  const sideA = sideOf(a, aMeta)
  const sideB = sideOf(b, bMeta)
  const identicalFirst = a.firstUserSha256 !== null && a.firstUserSha256 === b.firstUserSha256
  const longEnough = (a.firstUserLength ?? 0) >= 80 && (b.firstUserLength ?? 0) >= 80
  const compareNotes: string[] = []
  if (identicalFirst && longEnough) compareNotes.push("identical first prompt (both at least 80 chars); sameTaskHint is a hint, not proof of identical task")
  else if (identicalFirst) compareNotes.push("identical first prompt but shorter than 80 chars on at least one side (see firstUserLength); sameTaskHint stays false - too short to distinguish tasks")
  if (sideA.cacheWriteReported !== sideB.cacheWriteReported) compareNotes.push("cacheWriteReported differs between sides: cache hit rates saturate differently when one provider does not report writes; compare hit rates with care")
  const forkBit = (label: string, side: CompareSide): string | null =>
    side.forkSessionId ? label + " forked from " + side.forkSessionId + " (boundary seq " + (side.forkBoundarySeq === null ? "unresolved" : String(side.forkBoundarySeq)) + " in source)" : null
  const forkBits = [forkBit("A", sideA), forkBit("B", sideB)].filter((x): x is string => x !== null)
  if (forkBits.length > 0) compareNotes.push("fork: " + forkBits.join("; ") + "; per-session totals include the shared prefix")
  const levelDelta = sideA.crossings.map((c) => ({
    threshold: c.threshold,
    aRequestsToReach: c.requestsToReach,
    bRequestsToReach: sideB.crossings.find((x) => x.threshold === c.threshold)?.requestsToReach ?? null,
  }))
  return {
    schema: 1,
    a: sideA,
    b: sideB,
    delta: {
      cost: diff(effectiveCost(bMeta), effectiveCost(aMeta)),
      promptTokens: diff(b.totals.promptTokens, a.totals.promptTokens),
      cacheHitRate: diff(b.totals.cacheHitRate, a.totals.cacheHitRate),
      avgContextTokens: diff(bMeta?.avgContextTokens, aMeta?.avgContextTokens),
      assistantRequests: diff(b.totals.assistantRequests, a.totals.assistantRequests),
      compactions: diff(b.compactions.length, a.compactions.length),
      normalized: {
        costPerRequest: diff(sideB.normalized.costPerRequest, sideA.normalized.costPerRequest),
        promptTokensPerRequest: diff(sideB.normalized.promptTokensPerRequest, sideA.normalized.promptTokensPerRequest),
        reasoningShare: diff(sideB.normalized.reasoningShare, sideA.normalized.reasoningShare),
        outputPerPrompt: diff(sideB.normalized.outputPerPrompt, sideA.normalized.outputPerPrompt),
        cacheWritePerRequest: diff(sideB.normalized.cacheWritePerRequest, sideA.normalized.cacheWritePerRequest),
      },
    },
    levelDelta,
    sameTaskHint: identicalFirst && longEnough,
    notes: compareNotes,
  }
}

const numText = (value: number | null | undefined, suffix = ""): string =>
  value === null || value === undefined ? "n/a" : `${Number(value.toFixed(4))}${suffix}`
const costTextOf = (side: CompareSide): string =>
  side.meta?.costReported === false ? "not reported" : side.meta?.cost != null ? "$" + side.meta.cost.toFixed(4) : "n/a"
const pctText = (value: number | null | undefined): string =>
  value === null || value === undefined ? "n/a" : `${(value * 100).toFixed(1)}%`
const signedText = (value: number | null): string => (value === null ? "n/a" : value >= 0 ? `+${numText(value)}` : numText(value))
const signedPct = (value: number | null): string => (value === null ? "n/a" : `${value >= 0 ? "+" : ""}${(value * 100).toFixed(1)}%`)

export const formatCompare = (payload: ComparePayload): string => {
  const { a, b, delta } = payload
  const lines: string[] = [`compare: ${a.sessionID} -> ${b.sessionID} (b - a)`]
  lines.push(`cost: ${costTextOf(a)} -> ${costTextOf(b)} (Δ ${delta.cost === null ? "n/a" : (delta.cost >= 0 ? "+" : "") + "$" + delta.cost.toFixed(4)})`)
  lines.push(`prompt tokens: ${a.totals.promptTokens} -> ${b.totals.promptTokens} (Δ ${signedText(delta.promptTokens)})`)
  lines.push(`cache hit: ${pctText(a.totals.cacheHitRate)} -> ${pctText(b.totals.cacheHitRate)} (Δ ${signedPct(delta.cacheHitRate)})`)
  lines.push(`avg context: ${numText(a.meta?.avgContextTokens, " tok")} -> ${numText(b.meta?.avgContextTokens, " tok")} (Δ ${delta.avgContextTokens === null ? "n/a" : signedText(delta.avgContextTokens) + " tok"})`)
  lines.push(`cost/request: ${a.normalized.costPerRequest === null ? "n/a" : "$" + a.normalized.costPerRequest} -> ${b.normalized.costPerRequest === null ? "n/a" : "$" + b.normalized.costPerRequest} (Δ ${delta.normalized.costPerRequest === null ? "n/a" : (delta.normalized.costPerRequest >= 0 ? "+" : "") + "$" + delta.normalized.costPerRequest})`)
  lines.push(`prompt/request: ${numText(a.normalized.promptTokensPerRequest, " tok")} -> ${numText(b.normalized.promptTokensPerRequest, " tok")} (Δ ${delta.normalized.promptTokensPerRequest === null ? "n/a" : signedText(Math.round(delta.normalized.promptTokensPerRequest)) + " tok"})`)
  lines.push(`reasoning share: ${pctText(a.normalized.reasoningShare)} -> ${pctText(b.normalized.reasoningShare)} (Δ ${signedPct(delta.normalized.reasoningShare)})`)
  lines.push(`output/prompt: ${numText(a.normalized.outputPerPrompt)} -> ${numText(b.normalized.outputPerPrompt)} (Δ ${signedText(delta.normalized.outputPerPrompt)})`)
  lines.push(`cache write/request: ${numText(a.normalized.cacheWritePerRequest, " tok")} -> ${numText(b.normalized.cacheWritePerRequest, " tok")} (Δ ${delta.normalized.cacheWritePerRequest === null ? "n/a" : signedText(Math.round(delta.normalized.cacheWritePerRequest)) + " tok"})`)
  lines.push(`requests: ${a.totals.assistantRequests} -> ${b.totals.assistantRequests} (Δ ${signedText(delta.assistantRequests)})`)
  lines.push(`compactions: ${a.compactions} -> ${b.compactions} (Δ ${signedText(delta.compactions)})`)
  for (const row of payload.levelDelta) {
    lines.push(`level ${row.threshold}: A ${row.aRequestsToReach ?? "not reached"} requests · B ${row.bRequestsToReach ?? "not reached"} requests`)
  }
  const topLine = (label: string, side: CompareSide): string => {
    if (side.topToolOutput.length === 0) return `${label}: none recorded`
    const top = side.topToolOutput[0]
    return `${label}: ${top.tool} ${top.bytes} bytes (${top.runs} runs)`
  }
  lines.push(topLine("top tool A", a))
  lines.push(topLine("top tool B", b))
  if (a.cacheWriteReported !== b.cacheWriteReported) lines.push("warn: cache-write reporting differs (A " + (a.cacheWriteReported ? "reported" : "unreported") + ", B " + (b.cacheWriteReported ? "reported" : "unreported") + ") - hit rates are not directly comparable")
  if (payload.sameTaskHint) lines.push("same task hint: identical first prompt (not proof of identical task)")
  const forkHuman = (label: string, side: CompareSide): string | null =>
    side.forkSessionId ? label + " from " + side.forkSessionId + " (boundary seq " + (side.forkBoundarySeq === null ? "unresolved" : String(side.forkBoundarySeq)) + ")" : null
  const forkHumanBits = [forkHuman("A", a), forkHuman("B", b)].filter((x): x is string => x !== null)
  if (forkHumanBits.length > 0) lines.push("fork: " + forkHumanBits.join(" · "))
  return lines.join("\n")
}
