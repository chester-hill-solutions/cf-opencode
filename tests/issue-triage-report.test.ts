import { describe, expect, test } from "bun:test"
import {
  parseTriage, priorityVariables, renderTriageComment, shouldSuggest, verifySections, type Triage,
} from "../src/issue-triage-report"

const REPOSITORY = "https://github.com/acme/widget"
const SHA = "0123456789abcdef0123456789abcdef01234567"

function triage(overrides: Partial<Triage> = {}): Triage {
  return {
    summary: "Campaign status never leaves pending after a completed call.",
    priority: "High",
    priorityConfidence: "medium",
    priorityReason: "The calls flow is broken with no workaround for affected workspaces.",
    missingInfo: ["Which campaign ids are affected?"],
    questions: ["Does it reproduce on every call or only the first?"],
    codeSections: [{ path: "app/routes/campaigns.route.tsx", lines: "12-48", why: "Renders the status badge." }],
    nextStep: "Reproduce with one campaign and trace the status write.",
    ...overrides,
  }
}

function json(overrides: Record<string, unknown> = {}) {
  return {
    summary: "Campaign status never leaves pending.",
    priority: "High",
    priorityConfidence: "medium",
    priorityReason: "Calls are broken.",
    missingInfo: [],
    questions: [],
    codeSections: [{ path: "app/a.ts", lines: "3-9", why: "Holds the write." }],
    nextStep: "Trace the write.",
    ...overrides,
  }
}

describe("triage validation", () => {
  test("accepts a complete triage and collapses multi-line values", () => {
    const parsed = parseTriage(json({ summary: "Two\nlines" }))
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.triage.summary).toBe("Two lines")
    expect(parsed.triage.priority).toBe("High")
  })

  test("rejects unknown keys, bad priorities, unsafe paths, and oversized files", () => {
    for (const input of [
      json({ extra: true }),
      json({ priority: "Critical" }),
      json({ priorityConfidence: "certain" }),
      json({ codeSections: [{ path: "/etc/passwd", why: "x" }] }),
      json({ codeSections: [{ path: "app/../secret", why: "x" }] }),
      json({ summary: "x".repeat(401) }),
      json({ nextStep: "x".repeat(9000) }),
    ]) {
      expect(parseTriage(input).ok).toBe(false)
    }
  })

  test("accepts an empty priority and a missing line range", () => {
    const parsed = parseTriage(json({ priority: null, priorityConfidence: "low", codeSections: [{ path: "app/a.ts", why: "x" }] }))
    expect(parsed.ok).toBe(true)
    if (parsed.ok) expect(parsed.triage.codeSections[0]?.lines).toBeUndefined()
  })
})

describe("section verification", () => {
  test("drops a path outside the cited commit and a line range past the file end", () => {
    const sources = { exists: (path: string) => path === "app/a.ts", lineCount: () => 5 }
    const { triage: kept, dropped } = verifySections(triage({
      codeSections: [
        { path: "app/a.ts", lines: "2-4", why: "kept" },
        { path: "app/a.ts", lines: "2-9", why: "range dropped" },
        { path: "app/missing.ts", why: "path dropped" },
        { path: "app/a.ts", lines: "4-2", why: "inverted dropped" },
      ],
    }), sources)
    expect(kept.codeSections.map(section => [section.path, section.lines, section.why])).toEqual([
      ["app/a.ts", "2-4", "kept"],
      ["app/a.ts", undefined, "range dropped"],
      ["app/a.ts", undefined, "inverted dropped"],
    ])
    expect(dropped.map(section => section.path)).toEqual(["app/missing.ts"])
  })
})

describe("comment rendering", () => {
  test("matches the Action's marker, headings, and pinned links", () => {
    const body = renderTriageComment(triage(), { repository: REPOSITORY, ref: SHA, priorityOutcome: "set" })
    expect(body.startsWith("<!-- issue-triage:v1 -->\n## Triage\n\n**Summary** ")).toBe(true)
    expect(body).toContain("**Priority** `High` (confidence: medium) — set on the Priority field.")
    expect(body).toContain(`- [\`app/routes/campaigns.route.tsx:12-48\`](${REPOSITORY}/blob/${SHA}/app/routes/campaigns.route.tsx#L12-L48)`)
    expect(body).toContain("### Suggested next step")
    expect(body).toContain("<code>skip-triage</code>")
    expect(body.endsWith("\n")).toBe(true)
  })

  test("states a null priority and omits empty sections", () => {
    const body = renderTriageComment(triage({ priority: null, priorityConfidence: "low", missingInfo: [], questions: [], codeSections: [] }), { repository: REPOSITORY, ref: SHA })
    expect(body).toContain("**Priority** not set")
    expect(body).not.toContain("### Missing information")
    expect(body).not.toContain("### Relevant code")
  })

  test("marks a failed field write instead of claiming success", () => {
    const body = renderTriageComment(triage(), { repository: REPOSITORY, ref: SHA, priorityOutcome: "failed" })
    expect(body).toContain("the field write failed; apply it by hand")
  })
})

describe("priority write", () => {
  test("turns a low-confidence choice into a suggestion", () => {
    expect(shouldSuggest(triage({ priorityConfidence: "low" }))).toBe(true)
    expect(shouldSuggest(triage({ priority: null, priorityConfidence: "low" }))).toBe(false)
  })

  test("builds the updateIssueFieldValue input the Action uses", () => {
    const variables = priorityVariables({ issueID: "I", fieldID: "F", optionID: "O", triage: triage(), suggest: true })
    expect(variables).toEqual({
      input: {
        issueId: "I",
        issueField: { fieldId: "F", singleSelectOptionId: "O", confidence: "MEDIUM", rationale: triage().priorityReason, suggest: true },
      },
    })
  })
})
