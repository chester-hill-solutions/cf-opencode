import { expect, test } from "bun:test"
import { agentConversation, loadSchedules, sourceLink, type Schedule, type SchedulePage } from "../web/settings/automation-data"
import { ApiError } from "../web/shared/api"
import { readWorkLink } from "../web/shared/work-link"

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
