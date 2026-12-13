import { expect, test } from "bun:test"
import type { AutomationRun } from "../src/workspace-automation"
import { agentConversation, loadSchedules, sourceLink, type Schedule, type SchedulePage } from "../web/settings/automation-data"
import { ApiError } from "../web/shared/api"
import { readWorkLink } from "../web/shared/work-link"
import { newAutomationAttempt, submitAutomationAttempt } from "../web/workspace/work-data"

const agent = { tenantID: "test", agentID: "one" }
const key = "tenant:test:agent:one:work-source"
const row: Schedule = {
  conversation: key,
  status: {
    scope: { profileID: "profile", bindingID: null }, slackDelivery: false, runs: [], nextRun: null,
    rule: { schemaVersion: 1, enabled: true, ruleID: "id", revision: 1, task: "Test", localTime: "09:00", timeZone: "UTC",
      effectiveAt: 0, missedRunPolicy: "skip" },
  },
}
const lastPage: SchedulePage = { items: [row], nextCursor: null, unavailable: [], legacyDiscoveryLimited: true }

test("Work retries the unconfirmed manual request after an edit and starts the new revision only with a fresh ID", async () => {
  const original = globalThis.fetch
  const calls: unknown[] = []
  const replies: Response[] = []
  globalThis.fetch = Object.assign(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init?.body)) })
    const response = replies.shift()
    if (!response) throw new Error("lost acknowledgement")
    return response
  }, { preconnect: original.preconnect })
  try {
    const rule = { ruleID: "original", revision: 1 }
    const attempt = newAutomationAttempt(key, rule)
    const lost = await submitAutomationAttempt("synthetic", key, attempt)
    if (!lost.unresolved) throw new Error("Expected an unconfirmed run")
    rule.revision++
    const path = "/api/conversations/" + encodeURIComponent(key) + "/workspace/automation/run"
    const first = { url: path, body: { requestID: attempt.requestID, expectedRuleID: "original", expectedRevision: 1 } }
    expect(calls).toEqual([first])
    await expect(submitAutomationAttempt("synthetic", "another", lost.unresolved)).rejects.toThrow("original conversation")
    const manual = { trigger: "manual", ruleID: rule.ruleID, localDate: null, dueAt: null } as const
    const run: AutomationRun = { ...manual, runID: "first", ruleRevision: 1, at: 1, status: "blocked", reason: "queue_full" }
    replies.push(Response.json({ run }))
    expect(await submitAutomationAttempt("synthetic", key, lost.unresolved)).toEqual({ run, unresolved: null })
    expect(calls).toEqual([first, first])
    const next = newAutomationAttempt(key, rule)
    expect(next.requestID).not.toBe(attempt.requestID)
    const queued: AutomationRun = { ...manual, runID: "second", ruleRevision: 2, at: 2, status: "queued", turnID: "second-turn" }
    replies.push(Response.json({ run: queued }))
    expect(await submitAutomationAttempt("synthetic", key, next)).toEqual({ run: queued, unresolved: null })
    expect(calls[2]).toEqual({ url: path, body: { requestID: next.requestID, expectedRuleID: "original", expectedRevision: 2 } })
  } finally { globalThis.fetch = original }
})

test("Work keeps an uncertain attempt through temporary errors and clears it on a definitive stale refusal", async () => {
  const original = globalThis.fetch
  const attempt = newAutomationAttempt(key, { ruleID: "original", revision: 1 })
  const replies = [
    Response.json({ error: "Wait for pending Slack deliveries." }, { status: 409 }),
    Response.json({ code: "AUTOMATION_HISTORY_UNAVAILABLE" }, { status: 503 }),
    Response.json({ run: { trigger: "manual", runID: "other", ruleID: "replacement", ruleRevision: 1, status: "queued" } }),
    Response.json({ run: { trigger: "manual", runID: "first", ruleID: "original", ruleRevision: 1 } }),
    Response.json({ code: "AUTOMATION_RULE_STALE" }, { status: 409 }),
  ]
  globalThis.fetch = Object.assign(async () => replies.shift() ?? Response.error(), { preconnect: original.preconnect })
  try {
    for (let i = 0; i < 4; i++) {
      expect(await submitAutomationAttempt("synthetic", key, attempt)).toMatchObject({ run: null, unresolved: attempt })
    }
    expect(await submitAutomationAttempt("synthetic", key, attempt)).toMatchObject({ run: null, unresolved: null })
  } finally { globalThis.fetch = original }
})

test("schedule discovery follows empty pages and retains only validated same-agent sources", async () => {
  const other = key.replace("one", "two")
  expect(agentConversation(key, agent)).toBe(true)
  expect(agentConversation(other, agent)).toBe(false)
  expect(agentConversation(key + "/path", agent)).toBe(false)
  const cursors: (string | null)[] = []
  const index = await loadSchedules(agent, "active", async (_, cursor) => {
    cursors.push(cursor)
    return cursor ? { ...lastPage, items: [row, row, { ...row, conversation: other }] }
      : { ...lastPage, items: [], nextCursor: "next" }
  })
  expect(cursors).toEqual([null, "next"])
  expect(index).toEqual({ items: [row], partial: true, legacy: true })
})

test("an unavailable page or repeated cursor shows a partial result, but loss of access discards everything", async () => {
  const first = { ...lastPage, nextCursor: "cursor" }
  const partial = await loadSchedules(agent, "active", async () => first)
  expect(partial.items).toEqual([row])
  expect(partial.partial).toBe(true)
  const unavailable = await loadSchedules(agent, "active", async () => ({ ...lastPage, items: [], unavailable: [key] }))
  expect(unavailable.partial).toBe(true)
  const denied = loadSchedules(agent, "active", async (_, cursor) => {
    if (cursor) throw new ApiError(403, "Denied")
    return first
  })
  await expect(denied).rejects.toMatchObject({ status: 403 })
})

test("Work source links ignore an untrusted history host and never downgrade malformed turn links", () => {
  const search = (item: Schedule) => new URL(sourceLink(item), "https://example.invalid").search
  expect(readWorkLink(search(row))).toEqual({ conversation: key })
  const withHistory: Schedule = { ...row, status: { ...row.status, runs: [
    { turnID: "turn", turnHistoryPath: "https://other.invalid", runID: "r", trigger: "manual", ruleID: "rule",
      ruleRevision: 1, at: 3, localDate: null, dueAt: null, status: "queued" },
  ] } }
  expect(sourceLink(withHistory)).toStartWith("/workspace/?")
  expect(readWorkLink(search(withHistory))).toEqual({ conversation: key, turnID: "turn" })
  for (const suffix of ["&turn=", "&turn=../x", "&conversation=duplicate", "&new=1"]) {
    expect(readWorkLink(search(row) + suffix)).toBeUndefined()
  }
})
