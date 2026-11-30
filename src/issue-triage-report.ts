/**
 * The ticket-intake publisher's pure half: strict validation of the agent's
 * `triage.json`, the deterministic comment, and the Priority mutation.
 *
 * The renderer is a port of CallCaster's `scripts/issue-triage-lib.mjs`, kept
 * byte-compatible so the Action and Aboiteau can publish the same comment
 * during cutover. Once the Action is deleted, this is the only renderer.
 */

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

const LIMITS = {
  summary: 400, priorityReason: 280, nextStep: 400, listItem: 300, why: 240,
  missingInfo: 8, questions: 6, codeSections: 10,
}
const TOP_LEVEL_KEYS = ["summary", "priority", "priorityConfidence", "priorityReason", "missingInfo", "questions", "codeSections", "nextStep"]
const SECTION_KEYS = ["path", "lines", "why"]
const SAFE_PATH = /^[A-Za-z0-9._$+-]+(?:\/[A-Za-z0-9._$+-]+)*$/
const LINE_RANGE = /^\d+(?:-\d+)?$/

function fail(message: string): never {
  throw new Error(`issue-triage: ${message}`)
}

function readString(value: unknown, field: string, max: number): string {
  if (typeof value !== "string") fail(`${field} must be a string`)
  // A multi-line value could forge the renderer's headings and verdict lines.
  const text = value.replace(/\s+/g, " ").trim()
  if (!text) fail(`${field} must not be empty`)
  if (text.length > max) fail(`${field} must be ${max} characters or fewer`)
  return text
}

function readStringList(value: unknown, field: string, maxItems: number): string[] {
  if (!Array.isArray(value)) fail(`${field} must be an array`)
  if (value.length > maxItems) fail(`${field} must hold ${maxItems} items or fewer`)
  return value.map((item, index) => readString(item, `${field}[${index}]`, LIMITS.listItem))
}

function sectionPath(value: unknown, label: string): string {
  const path = readString(value, `${label}.path`, 300)
  if (path.startsWith("/") || path.includes("..") || !SAFE_PATH.test(path)) fail(`${label}.path must be a repository-relative path`)
  return path
}

function sectionLines(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null) return
  const lines = readString(value, `${label}.lines`, 20)
  if (!LINE_RANGE.test(lines)) fail(`${label}.lines must look like "12" or "12-48"`)
  return lines
}

function readSection(value: unknown, index: number): TriageSection {
  const label = `codeSections[${index}]`
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(`${label} must be an object`)
  for (const key of Object.keys(value)) if (!SECTION_KEYS.includes(key)) fail(`${label} has unknown key "${key}"`)
  const section = value as Record<string, unknown>
  return { path: sectionPath(section.path, label), lines: sectionLines(section.lines, label), why: readString(section.why, `${label}.why`, LIMITS.why) }
}

function readCodeSections(value: unknown): TriageSection[] {
  if (!Array.isArray(value)) fail("codeSections must be an array")
  if (value.length > LIMITS.codeSections) fail(`codeSections must hold ${LIMITS.codeSections} items or fewer`)
  return value.map(readSection)
}

function readPriority(input: Record<string, unknown>): { priority: Priority | null; confidence: Confidence } {
  const priority = input.priority === null || input.priority === undefined ? null : input.priority
  if (priority !== null && !PRIORITIES.includes(priority as Priority)) fail(`priority must be one of ${PRIORITIES.join(", ")} or null`)
  if (!CONFIDENCES.includes(input.priorityConfidence as Confidence)) fail(`priorityConfidence must be one of ${CONFIDENCES.join(", ")}`)
  return { priority: priority as Priority | null, confidence: input.priorityConfidence as Confidence }
}

function readFields(input: Record<string, unknown>): Triage {
  const { priority, confidence } = readPriority(input)
  return {
    summary: readString(input.summary, "summary", LIMITS.summary),
    priority,
    priorityConfidence: confidence,
    priorityReason: readString(input.priorityReason, "priorityReason", LIMITS.priorityReason),
    missingInfo: readStringList(input.missingInfo ?? [], "missingInfo", LIMITS.missingInfo),
    questions: readStringList(input.questions ?? [], "questions", LIMITS.questions),
    codeSections: readCodeSections(input.codeSections ?? []),
    nextStep: readString(input.nextStep, "nextStep", LIMITS.nextStep),
  }
}

function triageBytes(raw: unknown): number {
  const text = typeof raw === "string" ? raw : JSON.stringify(raw) ?? ""
  return new TextEncoder().encode(text).byteLength
}

/** Reject unknown keys so schema drift fails loudly instead of dropping output. */
function triageInput(decoded: unknown): Record<string, unknown> | string {
  if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) return "issue-triage: triage must be an object"
  const input = decoded as Record<string, unknown>
  return Object.keys(input).some(key => !TOP_LEVEL_KEYS.includes(key)) ? "issue-triage: triage has an unknown key" : input
}

export function parseTriage(raw: unknown): TriageParse {
  try {
    if (triageBytes(raw) > 8192) return { ok: false, error: "issue-triage: triage.json must be 8 KB or fewer" }
    const input = triageInput(typeof raw === "string" ? JSON.parse(raw) : raw)
    if (typeof input === "string") return { ok: false, error: input }
    return { ok: true, triage: readFields(input) }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "issue-triage: invalid triage" }
  }
}

export interface SectionSources {
  exists(path: string): boolean
  lineCount(path: string): number | undefined
}

function invalidRange(lines: string, total: number): boolean {
  const [start = NaN, end] = lines.split("-").map(Number)
  const last = end ?? start
  if (!Number.isFinite(start) || !Number.isFinite(last)) return true
  return total < 1 || start < 1 || start > total || last > total || start > last
}

/** Drop a path that is not in the cited commit, and a range past the file end. */
export function verifySections(triage: Triage, sources: SectionSources): { triage: Triage; dropped: TriageSection[] } {
  const dropped: TriageSection[] = []
  const kept: TriageSection[] = []
  for (const section of triage.codeSections) {
    if (!sources.exists(section.path)) { dropped.push(section); continue }
    const total = section.lines ? sources.lineCount(section.path) : undefined
    if (section.lines && total !== undefined && invalidRange(section.lines, total)) {
      kept.push({ ...section, lines: undefined })
      continue
    }
    kept.push(section)
  }
  return { triage: { ...triage, codeSections: kept }, dropped }
}

/** A low-confidence priority is stored as a suggestion, not applied silently. */
export function shouldSuggest(triage: Triage): boolean {
  return triage.priority !== null && triage.priorityConfidence === "low"
}

function sectionLine(section: TriageSection, repoUrl: string, ref: string): string {
  const anchor = section.lines ? `#L${section.lines.replace("-", "-L")}` : ""
  const url = `${repoUrl}/blob/${ref}/${section.path}${anchor}`
  const label = section.lines ? `${section.path}:${section.lines}` : section.path
  return `- [\`${label}\`](${url}) — ${section.why}`
}

export type PriorityOutcome = "set" | "suggested" | "failed" | "unset"

/** Build the issue comment. Empty sections are omitted, never rendered blank. */
export function renderTriageComment(triage: Triage, options: { repository: string; ref: string; priorityOutcome?: PriorityOutcome }): string {
  const { repository, ref, priorityOutcome = "unset" } = options
  const lines = [TRIAGE_MARKER, "## Triage", "", `**Summary** ${triage.summary}`, ""]
  if (!triage.priority) {
    lines.push("**Priority** not set — the issue does not carry enough information to judge impact.", "", triage.priorityReason, "")
  } else {
    const confidence = `(confidence: ${triage.priorityConfidence})`
    const verdict = {
      failed: `**Priority** \`${triage.priority}\` ${confidence} — the field write failed; apply it by hand.`,
      suggested: `**Priority suggestion** \`${triage.priority}\` ${confidence} — left for a human to apply.`,
      set: `**Priority** \`${triage.priority}\` ${confidence} — set on the Priority field.`,
      unset: `**Priority** \`${triage.priority}\` ${confidence} — not written.`,
    }[priorityOutcome]
    lines.push(verdict, "", triage.priorityReason, "")
  }
  if (triage.missingInfo.length > 0) lines.push("### Missing information", "", ...triage.missingInfo.map(item => `- ${item}`), "")
  if (triage.questions.length > 0) lines.push("### Questions for the reporter", "", ...triage.questions.map((question, index) => `${index + 1}. ${question}`), "")
  if (triage.codeSections.length > 0) lines.push("### Relevant code", "", ...triage.codeSections.map(section => sectionLine(section, repository, ref)), "")
  lines.push("### Suggested next step", "", triage.nextStep, "")
  lines.push("<sub>Automated triage. Add the <code>skip-triage</code> label to opt out of re-runs.</sub>")
  return `${lines.join("\n").trimEnd()}\n`
}

export const PRIORITY_QUERY = "mutation ($input: UpdateIssueFieldValueInput!) { updateIssueFieldValue(input: $input) { issue { number } } }"

/** `updateIssueFieldValue` stores the value; `setIssueFieldValue` returns success and stores nothing. */
export function priorityVariables(input: { issueID: string; fieldID: string; optionID: string; triage: Triage; suggest: boolean }): Record<string, unknown> {
  return {
    input: {
      issueId: input.issueID,
      issueField: {
        fieldId: input.fieldID,
        singleSelectOptionId: input.optionID,
        confidence: input.triage.priorityConfidence.toUpperCase(),
        rationale: input.triage.priorityReason,
        suggest: input.suggest,
      },
    },
  }
}
