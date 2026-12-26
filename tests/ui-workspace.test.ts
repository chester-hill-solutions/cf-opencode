import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { createElement, type ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { ApiError, api } from "../web/shared/api"
import { loadOverview, parseConversations, parseUsage, type Overview, type Usage } from "../web/workspace/data"
import { createQuestionRetrySchedule, readWorkspacePreflight, sendAnswer, submitWork } from "../web/workspace/work-data"
import { type PendingSubmission, type WorkSubmission, readWorkSubmissions, replaceWorkSubmission, submissionCanReplay, temporaryRecovery, workPromptFingerprint, workSubmissionScope } from "../web/workspace/work-submissions"
import { readWorkTurnLink, workTurnPath } from "../src/work-turn-link"
import { projectQuestions, type PendingQuestion } from "../src/questions"
import { REPOSITORY_INSPECTION } from "../src/repository-inspection"
import { parseSourceRestore, parseSourceRestoreFailure, SOURCE_CHECKPOINT_ERRORS, SOURCE_CHECKPOINT_ERROR_LABEL,
  SOURCE_RECOVERY_TERM, SOURCE_RESTORE_FAILURES, SOURCE_RESTORE_FAILURE_LABEL, SOURCE_RESTORE_FAILURE_NEXT_STEP,
  sourceCheckpointErrorLabel, sourceRestoreFailureDisplay, sourceRestoreFailureMessage } from "../src/workspace-source-checkpoint"

// tsconfig.ui.json checks the card as TSX. The bun test project cannot include
// TSX, so the component is loaded by its runtime path rather than a static import.
const { WorkTurns } = await import("../web/workspace/work-turns" as string) as {
  WorkTurns: (props: { token: string; conversation: string; work: unknown; readRevision: number; onRefresh(): number; onResume?(): void; selection: null }) => ReactNode
}
const { QuestionCard } = await import("../web/workspace/question-card" as string) as {
  QuestionCard: (props: {
    token: string
    conversation: string
    question: PendingQuestion
    disabled: boolean
    onOutcome(id: string, outcome: string): void
  }) => ReactNode
}
const { WorkReadiness, readinessFailure } = await import("../web/workspace/work-readiness" as string) as {
  WorkReadiness: (props: { token: string; conversation: string }) => ReactNode
  readinessFailure(cause: unknown): "cold" | "error"
}
const { UsageSection } = await import("../web/workspace/usage-view" as string) as {
  UsageSection: (props: { data: Overview }) => ReactNode
}

const usage = { date: "2026-11-15", costUSD: 1.25, reservedUSD: 0.2, admittedUSD: 1.45, budgetUSD: 5 }
afterEach(() => { fetchMock?.mockRestore(); fetchMock = undefined })
let fetchMock: ReturnType<typeof spyOn<typeof globalThis, "fetch">> | undefined

function permissionQuestion(options: string[], id = "permission/1"): Extract<PendingQuestion, { kind: "permission" }> {
  return { kind: "permission", id, prompt: "repository_inspection: README.md", options, turnID: "turn_2" }
}

function renderQuestion(question: PendingQuestion) {
  return renderToStaticMarkup(createElement(QuestionCard, {
    token: "test", conversation: "work:1", question, disabled: false, onOutcome: () => {},
  }))
}

function optionLabels(markup: string) {
  return [...markup.matchAll(/<label class="question-option">.*?<\/label>/g)]
    .map(([label]) => label.replace(/<[^>]+>/g, ""))
}

test("Work links encode one conversation and one turn and refuse ambiguous or invalid IDs", () => {
  const path = workTurnPath("tenant:agent:_work.1", "turn_1-2")
  expect(path).toBe("/workspace/?conversation=tenant%3Aagent%3A_work.1&turn=turn_1-2")
  expect(readWorkTurnLink(new URL(path ?? "", "https://work.invalid").search)).toEqual({
    conversation: "tenant:agent:_work.1", turnID: "turn_1-2",
  })
  for (const search of ["?conversation=work", "?turn=turn_1", "?conversation=&turn=turn_1",
    "?conversation=work&conversation=other&turn=turn_1", "?conversation=work&turn=turn_1&turn=turn_2",
    "?conversation=..&turn=turn_1", "?conversation=work&turn=%2Fsecret", "?conversation=%ZZ&turn=turn_1"]) {
    expect(readWorkTurnLink(search)).toBeUndefined()
  }
})

test("pending question polling has a short bounded retry schedule", () => {
  const retries = createQuestionRetrySchedule()
  expect([retries.failed(), retries.failed(), retries.failed()]).toEqual([1500, 3000, 5000])
  expect(retries.failed()).toBeNull()
  retries.reset()
  expect(retries.failed()).toBe(1500)
})

describe("workspace API boundary", () => {
  test("missing or invalid money is unavailable rather than displayed as zero", () => {
    expect(parseUsage(usage)).toEqual(usage)
    for (const invalid of [null, {}, { ...usage, costUSD: null }, { ...usage, reservedUSD: -1 }, { ...usage, admittedUSD: Infinity }]) {
      expect(() => parseUsage(invalid)).toThrow("Usage totals could not be read")
    }
  })

  const liveExposure: NonNullable<Usage["exposure"]> = {
    actualUSD: 1.25, reservedUSD: 0.3, worstCaseReservedUSD: 0.25, admittedUSD: 1.55,
    overshootUSD: 0.5, overshootCount: 1, holds: { total: 2, priced: 2, legacy: 0 },
    priceVersions: ["spend-catalog-2026-12-18.1/openai/gpt-6-luna"], exposureStatus: "live",
    unknown: { acknowledgedCount: 2, historicalUsageUnreconciled: false },
    guarantee: {
      level: "admission-gate",
      label: "Daily admission gate: gates new turns and authorized calls. It is not a provider spending cap; running or unpriced usage can exceed it.",
      providerSideCap: "not-attested",
    },
    catalogVersion: "spend-catalog-2026-12-18.1",
  }

  function usageWithExposure(exposure: unknown): unknown {
    return { ...usage, exposure }
  }

  function renderUsage(value: Usage): string {
    return renderToStaticMarkup(createElement(UsageSection, {
      data: { usage: { kind: "ready", data: value }, conversations: { kind: "ready", data: [] } },
    }))
  }

  test("parses live, unavailable and legacy exposure while rejecting malformed exposure", () => {
    const live = parseUsage(usageWithExposure(liveExposure))
    expect(live.exposure).toEqual(liveExposure)
    expect(parseUsage(usage)).toEqual(usage)
    const unavailable = parseUsage(usageWithExposure({
      ...liveExposure, exposureStatus: "unavailable", overshootUSD: null, overshootCount: null,
      holds: null, priceVersions: [], worstCaseReservedUSD: 0.3,
    }))
    expect(unavailable.exposure).toMatchObject({
      exposureStatus: "unavailable", overshootUSD: null, overshootCount: null, holds: null,
      worstCaseReservedUSD: 0.3,
    })
    const missingStatus = parseUsage(usageWithExposure({ ...liveExposure, exposureStatus: "other" }))
    expect(missingStatus.exposure?.exposureStatus).toBe("unavailable")
    expect(parseUsage(usageWithExposure({ ...liveExposure, holds: null })).exposure?.holds).toBeNull()
    for (const invalid of [
      null, {}, { ...liveExposure, actualUSD: "1" }, { ...liveExposure, overshootUSD: -1 },
      { ...liveExposure, unknown: { acknowledgedCount: "x", historicalUsageUnreconciled: false } },
      { ...liveExposure, guarantee: { level: "x" } },
      { ...liveExposure, priceVersions: "not-array" },
    ]) expect(() => parseUsage(usageWithExposure(invalid))).toThrow("Usage exposure could not be read")
  })

  test("renders live exposure with worst-case reserved, catalog, unknown count and overshoot", () => {
    const markup = renderUsage(parseUsage(usageWithExposure(liveExposure)))
    expect(markup).toContain("Reported spend (actual)")
    expect(markup).toContain("$1.25")
    expect(markup).toContain("Reserved (worst-case holds)")
    expect(markup).toContain("$0.25")
    expect(markup).toContain("Overshoot above holds")
    expect(markup).toContain("$0.50")
    expect(markup).toContain("<dt>Unknown reconciliation receipts</dt><dd>2</dd>")
    expect(markup).toContain("not a provider spending cap")
    expect(markup).toContain("Price catalog spend-catalog-2026-12-18.1.")
    expect(markup).not.toContain("Exposure status unavailable")
  })

  test("distinguishes no settled hold evidence from zero overshoot and unavailable exposure", () => {
    const noEvidence = renderUsage(parseUsage(usageWithExposure({ ...liveExposure, overshootUSD: null, overshootCount: 0 })))
    expect(noEvidence).toContain("Not measured")
    expect(noEvidence).toContain("No settled source recorded a hold, so overshoot is not measured.")
    const zeroEvidence = renderUsage(parseUsage(usageWithExposure({ ...liveExposure, overshootUSD: 0, overshootCount: 0 })))
    expect(zeroEvidence).toContain("$0.00")
    expect(zeroEvidence).not.toContain("No settled source recorded a hold")
    const unavailable = renderUsage(parseUsage(usageWithExposure({
      ...liveExposure, exposureStatus: "unavailable", overshootUSD: null, overshootCount: null,
      holds: null, priceVersions: [], worstCaseReservedUSD: 0.3,
    })))
    expect(unavailable).toContain("Not measured")
    expect(unavailable).toContain("Reserved (daily hold total)")
    expect(unavailable).toContain("$0.20")
    expect(unavailable).not.toContain("Reserved (worst-case holds)")
    expect(unavailable).not.toContain("$0.30")
    expect(unavailable).toContain("Exposure status unavailable; showing daily totals only.")
    expect(unavailable).toContain("Overshoot is unavailable while exposure status is unavailable.")
    expect(unavailable).not.toContain("No settled source recorded a hold")
    const legacy = renderUsage(parseUsage(usage))
    expect(legacy).toContain("Not measured")
    expect(legacy).toContain("Reserved (daily hold total)")
    expect(legacy).not.toContain("Reserved (worst-case holds)")
    expect(legacy).toContain("Daily admission gate")
    expect(legacy).toContain("Overshoot is not measured for usage without exposure metadata.")
    expect(legacy).not.toContain("Price catalog")
  })

  test("empty registries are valid and known conversations are sorted without changing the response", () => {
    expect(parseConversations({ conversations: [] })).toEqual([])
    const rows = [{ key: "older", lastSeenAt: 1 }, { key: "newer", lastSeenAt: 2 }]
    expect(parseConversations({ conversations: rows }).map((item) => item.key)).toEqual(["newer", "older"])
    expect(rows[0]?.key).toBe("older")
    expect(() => parseConversations({ conversations: [{ key: "bad" }] })).toThrow()
  })

  test("only reads valid conversation keys for the selected tenant and agent", () => {
    const agent = { tenantID: "team", agentID: "ops" }
    const key = "tenant:team:agent:ops:work-1"
    const conversations = [key, "tenant:other:agent:ops:work-1", "tenant:team:agent:ops2:work-1",
      "tenant:team:agent:ops:", "tenant:team:agent:ops:bad?id", "legacy"].map(key => ({ key, lastSeenAt: 1 }))
    expect(parseConversations({ conversations }, agent)).toEqual([{ key, lastSeenAt: 1 }])
  })

  test.each([401, 403, 409])("access error %i drops both parts of a scoped overview", async status => {
    fetchMock = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0]) =>
      String(input) === "/api/usage" ? Response.json(usage) : Response.json({}, { status }), { preconnect: () => {} }))
    const result = await loadOverview("test", new AbortController().signal, { tenantID: "team", agentID: "ops" })
    expect(result.accessDenied).toBe(true)
    expect(result.usage.kind).toBe("error")
    expect(result.conversations.kind).toBe("error")
  })

  test("partial failures keep successful sections and authenticated read requests", async () => {
    const calls: Array<{ path: string; init: RequestInit | undefined }> = []
    fetchMock = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      calls.push({ path: String(input), init })
      return String(input) === "/api/usage" ? Response.json(usage) : Response.json({ error: "Registry unavailable" }, { status: 503 })
    }, { preconnect: () => {} }))
    const result = await loadOverview("synthetic-test-token", new AbortController().signal)
    expect(result.usage).toEqual({ kind: "ready", data: usage })
    expect(result.conversations).toEqual({ kind: "error", message: "Registry unavailable" })
    expect(calls.map((call) => call.path).sort()).toEqual(["/api/conversations", "/api/usage"])
    for (const call of calls) {
      expect(call.init?.method).toBe("GET")
      expect(new Headers(call.init?.headers).get("authorization")).toBe("Bearer synthetic-test-token")
      expect(call.init?.cache).toBe("no-store")
    }
  })

  test("rejected tokens have an actionable message", async () => {
    fetchMock = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ error: "unauthorized" }, { status: 401 }))
    await expect(api("invalid", "/api/onboarding/status")).rejects.toThrow("token was rejected")
  })

  test("network errors and unreadable successful responses cannot become successful UI state", async () => {
    fetchMock = spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"))
    await expect(api("test", "/api/usage")).rejects.toThrow("Check your connection")
    fetchMock.mockResolvedValue(new Response("not-json"))
    await expect(api("test", "/api/usage")).rejects.toThrow("unreadable response")
  })

  test("sends a turn-checked answer and distinguishes acknowledgement from a stale request", async () => {
    const question = { kind: "permission" as const, id: "permission/1", prompt: "Run checks", options: [], turnID: "turn_2" }
    fetchMock = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json({ error: "foreign_turn" }, { status: 409 }))
    await expect(sendAnswer("test", "work:1", question, { decision: "once" })).resolves.toBeUndefined()
    expect(fetchMock).toHaveBeenNthCalledWith(1, "/api/conversations/work%3A1/questions/permission%2F1", expect.objectContaining({
      method: "POST", body: JSON.stringify({ decision: "once", turnID: "turn_2" }),
    }))
    await expect(sendAnswer("test", "work:1", question, { decision: "once" })).rejects.toMatchObject({
      status: 409, message: "foreign_turn",
    })
  })

  test("forwards a repository inspection decision with the blocked turn", async () => {
    const question = permissionQuestion(["once", "allow_repository_inspection", "reject"], "permission/2")
    fetchMock = spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }))
    await expect(sendAnswer("test", "work:1", question, { decision: "allow_repository_inspection" })).resolves.toBeUndefined()
    expect(fetchMock).toHaveBeenCalledWith("/api/conversations/work%3A1/questions/permission%2F2", expect.objectContaining({
      method: "POST", body: JSON.stringify({ decision: "allow_repository_inspection", turnID: "turn_2" }),
    }))
  })

  test("recovers a durable turn from an ambiguous dispatch response and preserves a receipt-less failure", async () => {
    const error = "prompt dispatch outcome is unknown; reservation retained"
    fetchMock = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ error, turn: { id: "turn_original" } }, { status: 502 }))
      .mockResolvedValueOnce(Response.json({ turn: { id: "turn_original", state: "unknown" }, replayed: true }))
      .mockResolvedValueOnce(Response.json({ error }, { status: 502 }))
    await expect(submitWork("test", "work:1", { text: "same text", idempotencyKey: "original-key" })).resolves.toEqual({
      turnID: "turn_original", unconfirmed: true,
    })
    await expect(submitWork("test", "work:1", { text: "same text", idempotencyKey: "original-key", replayOnly: true })).resolves.toEqual({
      turnID: "turn_original", unconfirmed: true,
    })
    await expect(submitWork("test", "work:1", { text: "same text", idempotencyKey: "original-key" })).rejects.toMatchObject({
      status: 502, message: error,
    })
    expect(fetchMock).toHaveBeenNthCalledWith(1, "/api/conversations/work%3A1/messages", expect.objectContaining({
      method: "POST", body: JSON.stringify({ text: "same text", idempotencyKey: "original-key", delivery: "queue" }),
    }))
    expect(fetchMock).toHaveBeenNthCalledWith(2, "/api/conversations/work%3A1/messages/replay", expect.objectContaining({
      method: "POST", body: JSON.stringify({ text: "same text", idempotencyKey: "original-key", delivery: "queue" }),
    }))
  })

  test("sends the same work order on replay and fingerprints changes to each field", async () => {
    const workOrder = { context: "Use the bound checkout", constraints: "Keep the public API", acceptanceCriteria: "Tests pass" }
    const submission = { text: "Repair the queue", idempotencyKey: "original-key", workOrder }
    fetchMock = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async () =>
      Response.json({ turn: { id: "turn_original" } }), { preconnect: () => {} }))
    await submitWork("test", "work:1", submission)
    await submitWork("test", "work:1", { ...submission, replayOnly: true })
    const body = JSON.stringify({ text: submission.text, idempotencyKey: submission.idempotencyKey, delivery: "queue", workOrder })
    expect(fetchMock).toHaveBeenNthCalledWith(1, "/api/conversations/work%3A1/messages", expect.objectContaining({ body }))
    expect(fetchMock).toHaveBeenNthCalledWith(2, "/api/conversations/work%3A1/messages/replay", expect.objectContaining({ body }))

    const original = await workPromptFingerprint(submission.idempotencyKey, submission.text, workOrder)
    expect(await workPromptFingerprint(submission.idempotencyKey, submission.text)).not.toBe(original)
    for (const field of Object.keys(workOrder)) {
      expect(await workPromptFingerprint(submission.idempotencyKey, submission.text, { ...workOrder, [field]: "Changed" })).not.toBe(original)
    }
  })

  test("reads typed readiness through the passive preflight endpoint", async () => {
    fetchMock = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({
      schemaVersion: 1, mode: "read_only", status: "needs_verification",
      repository: { kind: "git", head: "a".repeat(40), branch: "main", dirty: false },
      tools: [{ name: "git", available: true }],
      project: { packageManager: "bun", manifests: ["package.json"], scripts: ["test"], guidance: [], dependencies: "present" },
      suggestions: [{ purpose: "check", argv: ["bun", "run", "test"], requiresApproval: true }],
      findings: [], verification: { setup: "not_run", checks: "not_run" }, feedback: null,
    }))
    const report = await readWorkspacePreflight("test", "work:1", AbortSignal.timeout(1000))
    expect(report).toMatchObject({ mode: "read_only", repository: { branch: "main" }, verification: { setup: "not_run", checks: "not_run" } })
    expect(fetchMock).toHaveBeenCalledWith("/api/conversations/work%3A1/workspace/preflight", expect.anything())
  })

  test("separates a cold workspace from other inspection errors and does not inspect on render", () => {
    expect(readinessFailure(new ApiError(409, "WORKSPACE_NOT_RUNNING", { code: "WORKSPACE_NOT_RUNNING" }))).toBe("cold")
    expect(readinessFailure(new Error("network"))).toBe("error")
    const html = renderToStaticMarkup(createElement(WorkReadiness, { token: "test", conversation: "work:1" }))
    expect(html).toContain("Inspect workspace")
    expect(html).toContain("Not inspected")
    expect(html).toContain("Setup and checks have not run as part of this inspection.")
    expect(fetchMock).toBeUndefined()
  })
})

describe("source recovery surface", () => {
  test("names every restore failure once and gives each its own next step", () => {
    expect(SOURCE_RECOVERY_TERM).toBe("Source recovery")
    for (const reason of SOURCE_RESTORE_FAILURES) {
      expect(SOURCE_RESTORE_FAILURE_LABEL[reason]).toBeTruthy()
      expect(SOURCE_RESTORE_FAILURE_LABEL[reason]).not.toBe(reason)
      expect(SOURCE_RESTORE_FAILURE_NEXT_STEP[reason]).toBeTruthy()
    }
    expect(new Set(SOURCE_RESTORE_FAILURES.map(reason => SOURCE_RESTORE_FAILURE_NEXT_STEP[reason])).size)
      .toBe(SOURCE_RESTORE_FAILURES.length)
  })

  test("reads a legacy bare reason but rejects an unbounded or unknown record", () => {
    expect(parseSourceRestoreFailure("conflict")).toEqual({ schemaVersion: 1, reason: "conflict", at: 0 })
    const valid = { schemaVersion: 1, reason: "head_mismatch", at: 5, code: 409,
      base: "a".repeat(40), head: "b".repeat(40) } as const
    expect(parseSourceRestoreFailure(valid)).toEqual(valid)
    for (const invalid of [undefined, null, {}, { schemaVersion: 2, reason: "unavailable", at: 1 },
      { schemaVersion: 1, reason: "gone", at: 1 }, { schemaVersion: 1, reason: "unavailable", at: -1 },
      { schemaVersion: 1, reason: "unavailable", at: 1, code: 99 },
      { schemaVersion: 1, reason: "unavailable", at: 1, code: "raw_enum" },
      { schemaVersion: 1, reason: "unavailable", at: 1, base: "nope" },
      { schemaVersion: 1, reason: "unavailable", at: 1, head: 5 }]) {
      expect(parseSourceRestoreFailure(invalid)).toBeUndefined()
    }
  })

  test("names every source checkpoint route error instead of showing its code", () => {
    for (const code of SOURCE_CHECKPOINT_ERRORS) {
      const label = SOURCE_CHECKPOINT_ERROR_LABEL[code]
      expect(label).toBeTruthy()
      expect(label).not.toContain(code)
      expect(sourceCheckpointErrorLabel(code)).toBe(label)
    }
    expect(sourceCheckpointErrorLabel("raw_enum")).toBeUndefined()
    expect(sourceCheckpointErrorLabel(503)).toBeUndefined()
  })

  test("explains a blocked reconcile with its bounded detail and never the stored enum", () => {
    for (const reason of SOURCE_RESTORE_FAILURES) {
      const message = sourceRestoreFailureMessage({ schemaVersion: 1, reason, at: 1 })
      expect(message).toBe(`Source recovery is blocked. ${SOURCE_RESTORE_FAILURE_LABEL[reason]} ${SOURCE_RESTORE_FAILURE_NEXT_STEP[reason]}`)
      expect(message).not.toMatch(/_/)
    }
    expect(sourceRestoreFailureMessage({ schemaVersion: 1, reason: "head_mismatch", at: 1,
      base: "a".repeat(40), head: "b".repeat(40) }))
      .toContain("Expected commit aaaaaaa; the checkout is at bbbbbbb.")
    expect(sourceRestoreFailureMessage({ schemaVersion: 1, reason: "unavailable", at: 1, code: 503 }))
      .toContain("The runtime answered HTTP 503.")
    expect(sourceRestoreFailureMessage("conflict"))
      .toBe(`Source recovery is blocked. ${SOURCE_RESTORE_FAILURE_LABEL.conflict} ${SOURCE_RESTORE_FAILURE_NEXT_STEP.conflict}`)
  })

  test("shows short expected and actual commits plus a bounded cause", () => {
    const mismatch = sourceRestoreFailureDisplay({ schemaVersion: 1, reason: "head_mismatch", at: 1,
      base: "a".repeat(40), head: "b".repeat(40) })
    expect(mismatch?.label).toBe(SOURCE_RESTORE_FAILURE_LABEL.head_mismatch)
    expect(mismatch?.detail).toContain("aaaaaaa")
    expect(mismatch?.detail).toContain("bbbbbbb")
    expect(mismatch?.detail).not.toContain("a".repeat(40))
    expect(sourceRestoreFailureDisplay({ schemaVersion: 1, reason: "unavailable", at: 1, code: 503 })?.detail)
      .toBe("The runtime answered HTTP 503.")
    expect(sourceRestoreFailureDisplay({ schemaVersion: 1, reason: "unavailable", at: 1, code: "checkpoint_corrupt" })?.detail)
      .toBe("The saved source checkpoint failed verification.")
  })

  test("accepts only the documented reconcile proof shape", () => {
    const counts = { created: 0, updated: 0, removed: 0, unchanged: 1 }
    expect(parseSourceRestore({ status: "reconciled", ...counts })).toEqual({ status: "reconciled", ...counts })
    expect(parseSourceRestore({ status: "skipped", reason: "head_mismatch", base: "a".repeat(40), head: "b".repeat(40), ...counts }))
      .toEqual({ status: "skipped", reason: "head_mismatch", base: "a".repeat(40), head: "b".repeat(40), ...counts })
    for (const invalid of [
      { status: "reconciled" },
      { status: "reconciled", base: "a".repeat(40), ...counts },
      { status: "skipped", reason: "other", ...counts },
      { status: "skipped", reason: "head_mismatch", code: "other", ...counts },
      { status: "skipped", reason: "head_mismatch", base: "nope", ...counts },
      { status: "skipped", reason: "head_mismatch", ...counts, created: -1 },
    ]) expect(() => parseSourceRestore(invalid)).toThrow("Invalid source restore result.")
  })
})

test("vault questions mask secrets, keep validation and ignore suggested values", () => {
  const markup = renderQuestion({
    kind: "question", id: "credential", prompt: "Connect", options: [], turnID: "turn_2",
    fields: [{ key: "secret:provider:fixture:key", title: "API key", type: "string", required: true,
      default: "do-not-prefill", minLength: 8, maxLength: 512 }],
  })
  expect(markup).not.toContain("do-not-prefill")
  const input = markup.match(/<input[^>]*type="password"[^>]*>/i)?.[0]?.toLowerCase()
  expect(input).toContain('autocomplete="off"')
  expect(input).toContain('autocorrect="off"')
  expect(input).toContain('autocapitalize="none"')
  expect(input).toContain('spellcheck="false"')
  expect(input).toContain('minlength="8"')
  expect(input).toContain('maxlength="512"')
  expect(input).toContain("required")
})

describe("permission question card", () => {
  test("keeps turn-scoped alternatives and suppresses persistence without saved project patterns", () => {
    const [inspection, shell] = projectQuestions({
      turnID: "turn_2",
      permissions: [
        { id: "inspection/1", action: REPOSITORY_INSPECTION, resources: ["README.md"] },
        { id: "shell/1", action: "shell", resources: ["grep marker"] },
      ],
    })
    if (!inspection || !shell) throw new Error("Missing permission fixtures")
    expect(optionLabels(renderQuestion(inspection))).toEqual(["Allow once", "Allow repository inspection", "Reject"])
    expect(optionLabels(renderQuestion(shell))).toEqual(["Allow once", "Reject", "Use repository tools"])
  })

  test("renders every supported decision and hides unknown ones", () => {
    const permission = permissionQuestion(["once", "always", "reject", "allow_repository_inspection", "use_repository_tools", "maybe"])
    const markup = renderQuestion({ ...permission, action: "shell", save: ["bun test *"] })
    expect(markup).not.toContain("checked")
    expect(markup).not.toContain("Reason for the agent")
    expect(optionLabels(markup)).toEqual(["Allow once", "Always allow", "Reject", "Allow repository inspection", "Use repository tools"])
  })

  test("a duplicate choice grants no default and incomplete persistent rules cannot be sent", () => {
    const permission = permissionQuestion(["once", "reject", "once", "always"])
    for (const scope of [{ action: "shell", save: [] }, { action: "shell", save: [" "] }, { save: ["*"] }]) {
      const html = renderQuestion({ ...permission, ...scope })
      expect(optionLabels(html)).toEqual(["Allow once", "Reject"])
      expect(html).not.toContain("checked")
    }
  })

  test("shows a note instead of a submit button when nothing is supported", () => {
    const markup = renderQuestion(permissionQuestion(["maybe"]))
    expect(optionLabels(markup)).toEqual([])
    expect(markup).toContain("no decision this panel can send")
    expect(markup).not.toContain("Send decision")
  })
})

function withWorkStorage(run: (storage: Map<string, string>) => void) {
  const storage = new Map<string, string>()
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage")
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: {
      getItem(name: string) { return storage.get(name) ?? null },
      setItem(name: string, value: string) { storage.set(name, value) },
    },
  })
  try { run(storage) } finally {
    if (descriptor) Object.defineProperty(globalThis, "sessionStorage", descriptor)
    else Reflect.deleteProperty(globalThis, "sessionStorage")
  }
}

test("Work and Chat allow receipt lookup only for pending submissions less than seven days old", () => {
  const startedAt = Date.UTC(2026, 11, 1)
  const expiresAt = Date.UTC(2026, 11, 8)
  const work = { kind: "pending" as const, key: crypto.randomUUID(), startedAt,
    fingerprint: "a".repeat(64), conversation: "tenant:team:agent:ops:work-1" }
  for (const attempt of [work, { ...work, chat: true as const }]) {
    expect(submissionCanReplay(attempt, startedAt - 1)).toBe(false)
    expect(submissionCanReplay(attempt, startedAt)).toBe(true)
    expect(submissionCanReplay(attempt, expiresAt - 1)).toBe(true)
    expect(submissionCanReplay(attempt, expiresAt)).toBe(false)
    expect(submissionCanReplay({ ...attempt, kind: "receipt", turnID: "turn_recovered" }, startedAt)).toBe(false)
  }
})

test("per-agent recovery migrates a shared record once and never replays cleared requests", () => {
  const owner = "synthetic-owner"
  const agent = { tenantID: "team", agentID: "ops" }
  const other = { tenantID: "team", agentID: "ops2" }
  const attempt = { kind: "pending" as const, key: crypto.randomUUID(), startedAt: 1,
    fingerprint: "a".repeat(64), conversation: "tenant:team:agent:ops:work-1" }
  const sibling = { ...attempt, conversation: "tenant:team:agent:ops2:work-1" }
  const receipt = { conversation: attempt.conversation, key: attempt.key, startedAt: attempt.startedAt, kind: "receipt" as const, turnID: "turn_recovered" }
  withWorkStorage(storage => {
    storage.set(owner, JSON.stringify([sibling, attempt]))
    expect(readWorkSubmissions(owner, agent)).toEqual([attempt])
    expect(readWorkSubmissions(owner, other)).toEqual([sibling])
    expect(readWorkSubmissions(owner, { ...agent, tenantID: "different" })).toEqual([])
    expect(replaceWorkSubmission(owner, attempt.conversation, attempt, receipt)).toEqual([receipt])
    expect(readWorkSubmissions(owner, agent)).toEqual([receipt])
    expect(() => replaceWorkSubmission(owner, attempt.conversation, attempt, undefined)).toThrow("This request changed")
    expect(replaceWorkSubmission(owner, attempt.conversation, receipt, undefined)).toEqual([])
    expect(readWorkSubmissions(owner, agent)).toEqual([])
    expect(readWorkSubmissions(owner, other)).toEqual([sibling])
    expect(() => replaceWorkSubmission(owner, attempt.conversation, undefined, sibling)).toThrow("different conversation")
  })
})

test("a full recovery cache retains all pending requests and allows a page-only submission", () => {
  const agent = { tenantID: "team", agentID: "ops" }
  const attempt = { kind: "pending" as const, key: crypto.randomUUID(), startedAt: 1,
    fingerprint: "a".repeat(64), conversation: "tenant:team:agent:ops:work" }
  withWorkStorage(storage => {
    for (let index = 0; index < 20; index++) {
      const conversation = attempt.conversation + index
      replaceWorkSubmission("owner", conversation, undefined, { ...attempt, conversation })
    }
    const before = [...storage.entries()]
    expect(replaceWorkSubmission("owner", attempt.conversation, undefined, attempt)).toHaveLength(21)
    expect(temporaryRecovery("owner", attempt.conversation)).toBe(true)
    expect([...storage.entries()]).toEqual(before)
    const sibling = { ...attempt, conversation: "tenant:team:agent:support:work" }
    expect(replaceWorkSubmission("owner", sibling.conversation, undefined, sibling)).toEqual([sibling])
    expect(readWorkSubmissions("owner", agent)).toHaveLength(21)
    expect(readWorkSubmissions("different-owner", agent)).toEqual([])
  })
})

const recoveryAgent = { tenantID: "team", agentID: "ops" }
const recoveryConversation = "tenant:team:agent:ops:work-1"
const pendingRequest = () => ({
  conversation: recoveryConversation, key: crypto.randomUUID(), startedAt: Date.now(),
  kind: "pending" as const, fingerprint: "b".repeat(64),
})
const receiptFor = ({ conversation, key, startedAt }: ReturnType<typeof pendingRequest>) => ({
  conversation, key, startedAt, kind: "receipt" as const, turnID: "turn_original",
})

test("malformed Work records cannot block sending or erase valid siblings", () => {
  withWorkStorage(storage => {
    for (const broken of ["{", "[{}]", "null"]) {
      const owner = crypto.randomUUID()
      const bucket = owner + ".requests.tenant:team:agent:ops:"
      storage.set(bucket, broken)
      expect(readWorkSubmissions(owner, recoveryAgent)).toEqual([])
      const attempt = pendingRequest()
      replaceWorkSubmission(owner, recoveryConversation, undefined, attempt)
      expect(JSON.parse(storage.get(bucket) ?? "")).toEqual([attempt])
    }
    const owner = crypto.randomUUID()
    const bucket = owner + ".requests.tenant:team:agent:ops:"
    const valid = pendingRequest()
    const foreign = { ...pendingRequest(), conversation: "tenant:team:agent:ops2:work-2" }
    storage.set(bucket, JSON.stringify([null, {}, { ...valid, text: "must not persist" }, foreign]))
    storage.set("unrelated", "untouched")
    const second = { ...pendingRequest(), conversation: "tenant:team:agent:ops:work-2" }
    expect(readWorkSubmissions(owner, recoveryAgent)).toEqual([valid])
    replaceWorkSubmission(owner, second.conversation, undefined, second)
    expect(JSON.parse(storage.get(bucket) ?? "")).toEqual([second, valid])
    expect(storage.get("unrelated")).toBe("untouched")
  })
})

for (const blocked of ["getItem", "setItem"] as const) {
  test(`${blocked} failure permits exact recovery without exposing or blindly overwriting another request`, () => {
    withWorkStorage(storage => {
      const owner = crypto.randomUUID()
      const bucket = owner + ".requests.tenant:team:agent:ops:"
      const attempt = pendingRequest()
      const receipt = receiptFor(attempt)
      const original = sessionStorage[blocked]
      sessionStorage[blocked] = () => { throw new Error("storage denied") }
      replaceWorkSubmission(owner, recoveryConversation, undefined, attempt)
      expect(temporaryRecovery(owner, recoveryConversation)).toBe(true)
      expect(readWorkSubmissions(owner, recoveryAgent)).toEqual([attempt])
      expect(readWorkSubmissions(owner, { ...recoveryAgent, agentID: "ops2" })).toEqual([])
      expect(readWorkSubmissions("another-account", recoveryAgent)).toEqual([])
      expect(storage.size).toBe(0)
      // Reads resume after a denial, revealing a receipt older than the active request.
      storage.set(bucket, JSON.stringify([{ ...receipt, key: crypto.randomUUID(), startedAt: attempt.startedAt - 1 }]))
      Reflect.set(sessionStorage, blocked, original)
      expect(readWorkSubmissions(owner, recoveryAgent)).toEqual([attempt])
      expect(replaceWorkSubmission(owner, recoveryConversation, attempt, receipt)).toEqual([receipt])
      expect(temporaryRecovery(owner, recoveryConversation)).toBe(false)
      storage.set(bucket, JSON.stringify([attempt]))
      expect(readWorkSubmissions(owner, recoveryAgent)).toEqual([receipt])
      expect(() => replaceWorkSubmission(owner, recoveryConversation, attempt, undefined)).toThrow("This request changed")
    })
  })
}

test("a rejected new request restores the unresolved original for lookup only", async () => {
  const { refusal } = await import("../web/workspace/work-composer" as string) as {
    refusal(cause: unknown, attempt: PendingSubmission, retry: boolean, previous?: WorkSubmission): WorkSubmission | undefined
  }
  const unavailable = new ApiError(503, "request_index_unavailable")
  for (const cause of [...[400, 401, 429].map(status => new ApiError(status, "refused")), unavailable]) {
    withWorkStorage(storage => {
      const owner = crypto.randomUUID()
      const previous = pendingRequest()
      const next = pendingRequest()
      replaceWorkSubmission(owner, recoveryConversation, undefined, previous)
      replaceWorkSubmission(owner, recoveryConversation, previous, next)
      const restored = refusal(cause, next, false, previous)
      expect(restored).toEqual(previous)
      replaceWorkSubmission(owner, recoveryConversation, next, restored)
      expect(JSON.parse(storage.get(owner + ".requests.tenant:team:agent:ops:") ?? "")).toEqual([previous])
      expect(readWorkSubmissions(owner, recoveryAgent)).toEqual([previous])
      expect(refusal(cause, next, false)).toBeUndefined()
      expect(refusal(cause, previous, true, previous)).toEqual(previous)
      expect(refusal(new Error("offline"), next, false, previous)).toEqual(next)
      expect(refusal(new ApiError(503, "unavailable"), next, false, previous)).toEqual(next)
      expect(refusal(new ApiError(503, "request_index_unavailable"), next, true, previous)).toEqual(next)
      expect(refusal(new ApiError(502, "request_index_unavailable"), next, false)).toEqual(next)
      expect(() => replaceWorkSubmission(owner, recoveryConversation, next, undefined)).toThrow("This request changed")
    })
  }
})

test("a late result cannot replace a superseding request or changed fingerprint", () => {
  withWorkStorage(storage => {
    const owner = crypto.randomUUID()
    const bucket = owner + ".requests.tenant:team:agent:ops:"
    const attempt = pendingRequest()
    replaceWorkSubmission(owner, recoveryConversation, undefined, attempt)
    for (const newer of [
      { ...attempt, fingerprint: "f".repeat(64) },
      { ...pendingRequest(), startedAt: attempt.startedAt },
      { ...pendingRequest(), startedAt: attempt.startedAt + 1 },
    ]) {
      storage.set(bucket, JSON.stringify([newer]))
      expect(() => replaceWorkSubmission(owner, recoveryConversation, attempt, receiptFor(attempt))).toThrow("This request changed")
      expect(readWorkSubmissions(owner, recoveryAgent)).toEqual([newer])
    }
  })
})

test("isolates pending submission metadata by credential and rejects a stale replacement", async () => {
  const [scope, otherScope] = await Promise.all([
    workSubmissionScope("synthetic-deployment-one"),
    workSubmissionScope("synthetic-deployment-two"),
  ])
  const key = crypto.randomUUID()
  const attempt = {
    kind: "pending" as const, conversation: "work:1", key,
    fingerprint: await workPromptFingerprint(key, "synthetic Work prompt"), startedAt: 1,
  }
  const receipt = { kind: "receipt" as const, conversation: attempt.conversation, key, startedAt: 1, turnID: "turn_original" }
  withWorkStorage(() => {
    expect(replaceWorkSubmission(scope, attempt.conversation, undefined, attempt)).toEqual([attempt])
    expect(readWorkSubmissions(otherScope)).toEqual([])
    expect(replaceWorkSubmission(scope, attempt.conversation, attempt, receipt)).toEqual([receipt])
    expect(() => replaceWorkSubmission(scope, attempt.conversation, attempt, undefined)).toThrow("This request changed")
    expect(readWorkSubmissions(scope)).toEqual([receipt])
  })
})

test("failed turns render admission next-step guidance in Work", () => {
  const failedTurn = {
    id: "turn_failed", state: "failed", acceptedAt: "2026-12-09T00:00:00.000Z", queuePosition: null,
    accounting: { state: "settled" }, cancellation: { requested: false, observedStop: false, settled: false },
    admissionFailure: "model_unavailable", nextAction: "choose_available_model_then_submit_with_new_key",
    configuration: { settingsVersion: 1, fingerprint: null }, recovery: { available: false, fromTurnID: null, restored: false },
  }
  const work = { turns: [failedTurn], slackConnected: false, activeTurnID: null, phase: "idle" }
  const markup = renderToStaticMarkup(createElement(WorkTurns, {
    token: "test", conversation: "work:1", work, readRevision: 0, onRefresh: () => 0, selection: null,
  }))
  expect(markup).toContain("The selected model is unavailable. Choose an available model, then submit again with a new key.")
  const clean = renderToStaticMarkup(createElement(WorkTurns, {
    token: "test", conversation: "work:1", readRevision: 0, onRefresh: () => 0, selection: null,
    work: { ...work, turns: [{ ...failedTurn, admissionFailure: undefined }] },
  }))
  expect(clean).not.toContain("Choose an available model")
})

test("Work shows the bounded deadline preview without implying enforcement", () => {
  const deadline = {
    enforced: false, asOfMs: 1, activeElapsedMs: 10 * 60_000, wallElapsedMs: 25 * 60_000,
    remainingActiveMs: 20 * 60_000, remainingWallMs: 35 * 60_000, remainingMs: 20 * 60_000,
    due: "warn", stopReason: null as "active" | "wall" | null,
  }
  function render(preview: typeof deadline) {
    return renderToStaticMarkup(createElement(WorkTurns, {
      token: "test", conversation: "work:1", readRevision: 0, onRefresh: () => 0, selection: null,
      work: { turns: [], slackConnected: false, activeTurnID: null, phase: "running", deadline: preview },
    }))
  }
  const markup = render(deadline)
  expect(markup).toContain("Deadline preview (read-only; execution is not automatically stopped)")
  expect(markup).toContain("warning threshold due")
  expect(markup).toContain("active 20m 0s remaining")
  expect(markup).toContain("wall 35m 0s remaining")
  expect(markup).toContain("15m 0s paused")
  expect(render({ ...deadline, due: "stop", stopReason: "wall", remainingMs: 0, remainingWallMs: 0 }))
    .toContain("stop deadline due (wall clock limit)")
})

test("Work shows only known failure reasons on the failed turn and prefers admission guidance", () => {
  function render(failureReason: string, state = "failed", admissionFailure?: string, accounting = "settled") {
    const turn = {
      id: "turn_failed", state, failureReason, admissionFailure, acceptedAt: "2026-12-09T00:00:00.000Z",
      queuePosition: null, accounting: { state: accounting },
      cancellation: { requested: false, observedStop: false, settled: false },
    }
    return renderToStaticMarkup(createElement(WorkTurns, {
      token: "test", conversation: "work:1", readRevision: 0, onRefresh: () => 0, selection: null,
      work: { turns: [turn], slackConnected: false, activeTurnID: null, phase: "idle" },
    }))
  }
  const failed = "The run ended with an error."
  expect(render("execution_failed")).toContain(failed)
  expect(render("turn_timed_out")).toContain("The run timed out.")
  for (const [reason, notice] of [
    ["session_missing", "The runtime lost this session."],
    ["quota_stopped", "A quota limit stopped this run."],
  ] as const) {
    for (const accounting of ["held", "unknown", "settled"]) {
      const markup = render(reason, "failed", undefined, accounting)
      expect(markup).toContain(notice)
      expect(markup.includes("Usage hold active")).toBe(accounting === "held")
      expect(markup.includes("Final usage unavailable.")).toBe(accounting === "unknown")
      expect(markup).not.toMatch(/session_missing|quota_stopped|stop confirmed|reservation closed|operator closed|resume work|retry|lease released|usage settled/i)
    }
    expect(render(reason, "running")).not.toContain(notice)
    expect(render(reason, "failed", "model_unavailable")).not.toContain(notice)
  }
  expect(render("execution_failed", "running")).not.toContain(failed)
  expect(render("private provider detail")).not.toContain("private provider detail")
  expect(render("__proto__")).not.toContain("connection-note")
  const admission = render("execution_failed", "failed", "model_unavailable")
  expect(admission).toContain("The selected model is unavailable.")
  expect(admission).not.toContain(failed)
})

test("Work distinguishes a retired reservation with unknown cost from a confirmed interruption", () => {
  for (const { observedStop, settled } of [{ observedStop: true, settled: true }, { observedStop: false, settled: true }, { observedStop: false, settled: false }]) {
    const turn = {
      id: "turn_stopped", state: observedStop ? "cancelled" : "failed", acceptedAt: "2026-12-09T00:00:00.000Z",
      queuePosition: null, accounting: { state: "unknown" }, cancellation: { requested: true, observedStop, settled },
    }
    const markup = renderToStaticMarkup(createElement(WorkTurns, {
      token: "test", conversation: "work:1", readRevision: 0, onRefresh: () => 0, selection: null,
      work: { turns: [turn], slackConnected: false, activeTurnID: null, phase: "idle" },
    }))
    expect(markup).toContain(observedStop ? "Stop confirmed." : "Interruption unconfirmed.")
    expect(markup).toContain(settled ? "Reservation closed. Cost unknown." : "Settlement pending.")
    if (!settled) expect(markup).not.toContain("Cost unknown")
    expect(markup).not.toContain("Usage settled")
  }
})

test("Work identifies explicit operator closure without inventing a stop or a final cost", () => {
  function render(state: string, failureReason?: string, observedStop = false) {
    const turn = {
      id: "closed", state: observedStop ? "cancelled" : "failed", failureReason,
      acceptedAt: "2026-12-09T00:00:00.000Z", startedAt: "2026-12-09T00:01:00.000Z",
      accounting: { state }, queuePosition: null, cancellation: { requested: true, observedStop, settled: true },
    }
    return renderToStaticMarkup(createElement(WorkTurns, {
      token: "test", conversation: "work:1", readRevision: 0, onRefresh: () => 0, onResume: () => {}, selection: null,
      work: { turns: [turn], slackConnected: false, activeTurnID: null, phase: "idle" },
    }))
  }
  const closed = render("unknown", "operator_abandoned")
  expect(closed).toMatch(/\boperator\b/i)
  expect(closed).toContain("Reservation closed. Cost unknown.")
  expect(closed).toContain("Interruption unconfirmed.")
  expect(closed).not.toMatch(/operator_abandoned|interruption confirmed|Stop confirmed|Usage settled|billed|Resume work|Usage hold active/i)
  const measured = render("settled")
  expect(measured).toContain("Usage settled.")
  expect(measured).not.toMatch(/Cost unknown|Resume work|Stop confirmed|operator/i)
  expect(render("held")).toContain("Usage hold active")
  expect(render("unknown")).toContain("Interruption unconfirmed.")
  expect(render("unknown")).not.toMatch(/\boperator\b/i)
  const stopped = render("unknown", undefined, true)
  expect(stopped).toContain("Stop confirmed.")
  expect(stopped).toContain("Resume work")
  expect(stopped).not.toMatch(/\boperator\b/i)
  expect(render("unknown", "quota_stopped", true)).not.toContain("A quota limit stopped this run.")
})
