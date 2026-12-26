import assert from "node:assert/strict"
import type { Locator, Page } from "playwright"
import { workTurnPath } from "../src/work-turn-link"

type Observe = (page: Page, base: string, responses: Map<string, object>) => Promise<string[]>
type Capture = (page: Page, label: string) => Promise<void>

const notices = {
  session_missing: "The runtime lost this session.",
  quota_stopped: "A quota limit stopped this run.",
}
type Cause = keyof typeof notices
const text = "Recorded part of the earlier task."
const replyPath = "/turns/current/reply"
const partialPath = "/turns/partial/reply"

function sessionTurns(failureReason: Cause) {
  const startedAt = "2026-11-24T00:00:00Z"
  const current = { id: "current", sessionID: "lost", startedAt, acceptedAt: startedAt, state: "running", queuePosition: null,
    accounting: { state: "held" }, cancellation: { requested: false, observedStop: false, settled: false } }
  const missing = { ...current, state: "failed", failureReason }
  const historical = { ...missing, accounting: { state: "unknown" } }
  const previous = { ...historical, id: "partial", sessionID: "earlier" }
  const next = { ...current, id: "next-b", sessionID: "replacement" }
  const work = { queueDepth: 0, pendingApprovals: 0, slackConnected: false, settlementBlocked: false, checkpointAt: null,
    sessionID: current.sessionID, activeTurnID: current.id, phase: "running", turns: [current, previous] }
  const responses = new Map<string, object>([
    ["/turns", work], ["/questions", { questions: [] }],
    [replyPath, { available: false, replay: "expired", reply: "" }],
    [partialPath, { available: true, replay: "retained", reply: text }],
  ])
  return {
    responses,
    missing: { ...work, activeTurnID: null, phase: "idle", settlementBlocked: true, turns: [missing, previous] },
    successor: { ...work, activeTurnID: next.id, sessionID: next.sessionID, turns: [next, historical, previous] },
  }
}

async function expectFailure(row: Locator, reason: Cause, held: boolean) {
  assert.equal(await row.page().getByText("Invalid Date", { exact: true }).count(), 0)
  const body = await row.innerText()
  assert(body.includes(notices[reason]), body)
  assert.equal(body.includes("Usage hold active"), held)
  assert.equal(body.includes("Final usage unavailable."), !held)
  assert.doesNotMatch(body, /session_missing|quota_stopped|stop turn|stop confirmed|lease released|retry|resume work|operator closed|usage settled|no reply was recorded/i)
}

export async function verifyInterruptedReply(page: Page, counts: object, reason: Cause,
  { observe, capture }: { observe: Observe; capture: Capture }) {
  const prefix = reason.replace("_", "-")
  const origin = new URL(page.url()).origin
  const conversation = "tenant:fixture:agent:primary:work-" + crypto.randomUUID()
  const base = "/api/conversations/" + encodeURIComponent(conversation)
  const { responses, missing, successor } = sessionTurns(reason)
  const gate = Promise.withResolvers<void>()
  await page.route(origin + base + "/events", async route => {
    await gate.promise
    await route.fulfill({ status: 204 })
  })
  const reads = await observe(page, base, responses)
  const row = page.getByRole("listitem", { name: "Selected run turn" })
  const unavailable = row.getByText("No reply is currently retained.", { exact: true })
  const refresh = row.getByRole("button", { name: "Refresh reply" })
  try {
    await Promise.all([page.waitForRequest(origin + base + "/events"), page.goto(origin + workTurnPath(conversation, "current"))])
    await row.getByText("Waiting for the first reply. Updates appear here automatically.").waitFor()
    await row.getByText("Read reply", { exact: true }).focus()
    await page.keyboard.press("Tab")
    assert(await refresh.evaluate(node => node === document.activeElement && node.matches(":focus-visible")))
    assert.deepEqual(reads, [replyPath, "/events"])
    responses.set("/turns", missing)
    await unavailable.waitFor()
    await capture(page, prefix)
    await expectFailure(row, reason, true)
    assert(await refresh.evaluate(node => node === document.activeElement && node.matches(":focus-visible")))
    assert.equal(await page.getByRole("button", { name: "Stop turn" }).count(), 0)
    await Promise.all([page.waitForResponse(origin + base + replyPath), page.keyboard.press("Enter")])
    assert.deepEqual(reads, [replyPath, "/events", replyPath, replyPath])
  } finally {
    gate.resolve()
  }
  await page.reload()
  await unavailable.waitFor()
  await expectFailure(row, reason, true)
  responses.set("/turns", successor)
  await page.reload()
  await unavailable.waitFor()
  await expectFailure(row, reason, false)
  const turn = (id: string) => page.locator(".work-turn").filter({ has: page.getByText(id, { exact: true }) })
  const previous = turn("partial")
  await previous.getByText("Read reply", { exact: true }).press("Enter")
  await previous.getByText(text, { exact: true }).waitFor()
  await expectFailure(previous, reason, false)
  assert.equal(await row.getByText(text).count(), 0)
  const next = turn("next-b")
  assert.equal(await page.getByRole("button", { name: "Stop turn" }).count(), 1)
  assert(await next.getByRole("button", { name: "Stop turn" }).isVisible())
  assert(await next.getByText("Usage hold active").isVisible())
  assert.doesNotMatch(await next.innerText(), /lost this session|quota limit|Final usage unavailable|earlier task|No reply/i)
  await capture(page, prefix + "-successor")
  assert.deepEqual(reads, [replyPath, "/events", replyPath, replyPath, replyPath, replyPath, partialPath])
  assert.deepEqual(counts, { dispatch: 0, lookup: 0 })
}
