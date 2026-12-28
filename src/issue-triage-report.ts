/**
 * The ticket-intake publisher's pure half: strict validation of the agent's
 * `triage.json`, the deterministic comment, and the Priority mutation. All
 * validation, rendering and variable building run in
 * blood/backend/issue_triage_report.blood; this file keeps the public types and
 * resolves the line-count lookups verifySections needs from the host.
 */
import { policyBackend as backend } from "./blood/api-policy"

export const TRIAGE_MARKER = "<!-- issue-triage:v1 -->"
export const PRIORITIES = ["Urgent", "High", "Medium", "Low"] as const
export const CONFIDENCES = ["high", "medium", "low"] as const

export type Priority = typeof PRIORITIES[number]
export type Confidence = typeof CONFIDENCES[number]

export interface TriageSection {
  path: string
  lines?: string
  why: string
}

export interface Triage {
  summary: string
  priority: Priority | null
  priorityConfidence: Confidence
  priorityReason: string
  missingInfo: string[]
  questions: string[]
  codeSections: TriageSection[]
  nextStep: string
}

export type TriageParse = { ok: true; triage: Triage } | { ok: false; error: string }

function priorityValue(value: string | null): Priority | null {
  return value === "Urgent" || value === "High" || value === "Medium" || value === "Low" ? value : null
}

function confidenceValue(value: string): Confidence {
  return value === "high" || value === "medium" ? value : "low"
}

function projectSection(section: { path: string; lines: string | null; why: string }): TriageSection {
  return {
    path: section.path,
    ...(section.lines !== null ? { lines: section.lines } : {}),
    why: section.why,
  }
}

function projectTriage(triage: {
  summary: string
  priority: string | null
  priorityConfidence: string
  priorityReason: string
  missingInfo: string[]
  questions: string[]
  codeSections: { path: string; lines: string | null; why: string }[]
  nextStep: string
}): Triage {
  return {
    summary: triage.summary,
    priority: priorityValue(triage.priority),
    priorityConfidence: confidenceValue(triage.priorityConfidence),
    priorityReason: triage.priorityReason,
    missingInfo: triage.missingInfo,
    questions: triage.questions,
    codeSections: triage.codeSections.map(projectSection),
    nextStep: triage.nextStep,
  }
}

/** Reject unknown keys so schema drift fails loudly instead of dropping output. */
export function parseTriage(raw: unknown): TriageParse {
  let text: string
  try {
    text = typeof raw === "string" ? raw : JSON.stringify(raw) ?? ""
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "issue-triage: invalid triage" }
  }
  const result = backend.parseTriage(text)
  if (!result.ok) return { ok: false, error: result.error }
  return { ok: true, triage: projectTriage(result.triage) }
}

export interface SectionSources {
  exists(path: string): boolean
  lineCount(path: string): number | undefined
}

/** Drop a path that is not in the cited commit, and a range past the file end. */
export function verifySections(triage: Triage, sources: SectionSources): { triage: Triage; dropped: TriageSection[] } {
  const lookups = triage.codeSections.map((section) => ({
    exists: sources.exists(section.path),
    lineCount: section.lines ? sources.lineCount(section.path) ?? null : null,
  }))
  const result = backend.verifyTriageSections({ sections: triage.codeSections, lookups })
  return {
    triage: { ...triage, codeSections: result.kept.map(projectSection) },
    dropped: result.dropped.map(projectSection),
  }
}

/** A low-confidence priority is stored as a suggestion, not applied silently. */
export function shouldSuggest(triage: Triage): boolean {
  return backend.shouldSuggest(triage)
}

export type PriorityOutcome = "set" | "suggested" | "failed" | "unset"

/** Build the issue comment. Empty sections are omitted, never rendered blank. */
export function renderTriageComment(triage: Triage, options: { repository: string; ref: string; priorityOutcome?: PriorityOutcome }): string {
  return backend.renderTriageComment({
    triage,
    repository: options.repository,
    ref: options.ref,
    priorityOutcome: options.priorityOutcome ?? "unset",
  })
}

export const PRIORITY_QUERY = "mutation ($input: UpdateIssueFieldValueInput!) { updateIssueFieldValue(input: $input) { issue { number } } }"

/** `updateIssueFieldValue` stores the value; `setIssueFieldValue` returns success and stores nothing. */
export function priorityVariables(input: { issueID: string; fieldID: string; optionID: string; triage: Triage; suggest: boolean }): Record<string, unknown> {
  return backend.priorityVariables({
    issueID: input.issueID,
    fieldID: input.fieldID,
    optionID: input.optionID,
    triage: input.triage,
    suggest: input.suggest,
  })
}
