/**
 * Canonical harness transcript and the bounded handoff into execution.
 *
 * OpenCode's session is derived and disposable; this record is what the product
 * treats as history. It is deliberately small: delivered text only, no tool
 * output, no command lines. See `docs/design/harness-turn-handoff.md`.
 */

export type TranscriptShape = "harness" | "execution"

export interface TranscriptEntry {
  seq: number
  at: number
  role: "user" | "assistant"
  text: string
  turnID: string
  shape: TranscriptShape
  escalatedFrom?: string
}

export interface Handoff {
  recent: Array<{ role: "user" | "assistant"; text: string }>
  summary?: string
  task: string
  decisions?: string[]
  openQuestions?: string[]
}

export const TRANSCRIPT_LIMIT = 50
export const TRANSCRIPT_TTL_MS = 72 * 60 * 60_000
export const HANDOFF_MAX_CHARS = 4_000
export const HANDOFF_RECENT = 6

/** Append one entry, then drop by age and finally by count (oldest first). */
export function appendTranscript(
  entries: readonly TranscriptEntry[],
  entry: TranscriptEntry,
  now = entry.at,
): TranscriptEntry[] {
  const fresh = entries.filter((existing) => now - existing.at <= TRANSCRIPT_TTL_MS)
  const next = [...fresh, entry]
  return next.length > TRANSCRIPT_LIMIT ? next.slice(next.length - TRANSCRIPT_LIMIT) : next
}

function recentChars(recent: Handoff["recent"]): number {
  return recent.reduce((total, item) => total + item.role.length + item.text.length + 8, 0)
}

/**
 * Recent entries plus an optional summary of everything older. Truncation drops
 * the oldest recent entries first; the task is never dropped.
 */
export function buildHandoff(
  entries: readonly TranscriptEntry[],
  task: string,
  options: { recent?: number; maxChars?: number; summary?: string } = {},
): Handoff {
  const recentLimit = Math.max(1, options.recent ?? HANDOFF_RECENT)
  const maxChars = Math.max(task.length + 64, options.maxChars ?? HANDOFF_MAX_CHARS)
  const summary = options.summary
  const recent = entries.slice(-recentLimit).map(({ role, text }) => ({ role, text }))
  while (recent.length > 0 &&
    recentChars(recent) + (summary?.length ?? 0) + task.length + 64 > maxChars) {
    recent.shift()
  }
  return { recent, ...(summary ? { summary } : {}), task }
}

/** Prompt block for the first execution turn after a harness turn. */
export function renderHandoff(handoff: Handoff): string {
  const lines = ["<handoff>", "Conversation so far:"]
  if (handoff.summary) lines.push(handoff.summary)
  for (const item of handoff.recent) lines.push(`${item.role === "user" ? "User" : "Assistant"}: ${item.text}`)
  if (handoff.decisions?.length) lines.push(`Decisions: ${handoff.decisions.join("; ")}`)
  if (handoff.openQuestions?.length) lines.push(`Open questions: ${handoff.openQuestions.join("; ")}`)
  lines.push(`Current task: ${handoff.task}`, "</handoff>")
  return lines.join("\n")
}
