import assert from "node:assert/strict"
import type { Page, Route } from "playwright"
import { sha256Hex } from "../src/control-auth"
import { objectiveDispatch, objectiveReview, type ObjectiveExecution } from "../src/objective-execution"
import type { ObjectiveRevision } from "../src/objective-record"

const reply = "Independent response. <img src=x> " + "bounded".repeat(30)
const rationale = "Missing a timestamp in the proof"
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true })
type Layout = (page: Page, name: string) => Promise<void>

export function responseFixture() {
  let run: ObjectiveExecution | null = null
  const flags = { requests: 0, decisions: 0, reads: 0, settlements: 0, tamper: false, lose: false }
  async function routeAction(route: Route, action: string, current: ObjectiveRevision) {
    const request = route.request()
    if (action === "result") {
      assert.equal(request.method(), "GET")
      assert(run)
      flags.reads++
      const { objectiveRevision, turnID, replySHA256 } = run
      await route.fulfill({ json: { schemaVersion: 1, objectiveRevision, turnID, replySHA256, reply: flags.tamper ? "Changed" : reply } })
      return true
    }
    assert.equal(request.method(), "POST")
    if (action === "settle") {
      assert(run)
      assert.deepEqual(request.postDataJSON(), { schemaVersion: 1, turnID: run.turnID })
      flags.settlements++
      run.settlement = "settled"
      return false
    }
    if (action === "dispatch") {
      flags.requests++
      assert.equal(run, null)
      assert.equal(objectiveDispatch.parse(request.postDataJSON()).expectedRevision, current.revision)
      run = { schemaVersion: 1, profile: "one-response-v1", objectiveRevision: current.revision, turnID: "turn_" + crypto.randomUUID(),
        criteriaSHA256: await sha256Hex(current.workOrder.acceptanceCriteria), inputSHA256: "0".repeat(64),
        authorizedAt: Date.now(), role: "owner", model: "openai/gpt-6-luna", reservationUSD: 0.266,
        state: "unknown", settlement: "held", costUSD: null, replySHA256: null, finishedAt: null, current: true, review: null }
    } else {
      assert.equal(action, "review")
      assert(run && !run.review && run.settlement === "settled")
      flags.decisions++
      const review = objectiveReview.parse(request.postDataJSON())
      assert.deepEqual(review, { schemaVersion: 1, turnID: run.turnID, expectedRevision: current.revision,
        replySHA256: run.replySHA256, verdict: "refuse", rationale })
      run.review = { ...review, role: "owner", reviewedAt: Date.now() }
    }
    if (flags.lose) await route.abort()
    return flags.lose
  }
  function status(current: ObjectiveRevision) {
    if (run) return { availability: "already_started", execution: { ...run, current: run.objectiveRevision === current.revision } }
    return { availability: current.unresolvedDecisions.length ? "open_decisions" : "ready", execution: null }
  }
  async function finish() {
    assert(run)
    run.costUSD = 0.012
    run.state = "completed"
    run.finishedAt = Date.now()
    run.replySHA256 = await sha256Hex(reply)
  }
  return { routeAction, status, flags, finish }
}

type ResponseFixture = ReturnType<typeof responseFixture>

async function dispatch(page: Page, fixture: ResponseFixture, layout: Layout) {
  assert(await button(page, "Review request").isHidden())
  await button(page, "Edit goal").click()
  await button(page, "Remove question 1").click()
  await button(page, "Save goal").click()
  await button(page, "Review request").press("Enter")
  await page.getByText(/Request one response · Revision 2/).waitFor()
  await layout(page, "confirm")
  await button(page, "Back to goal").press("Enter")
  await button(page, "Review request").press("Enter")
  assert.equal(fixture.flags.requests, 0)
  fixture.flags.lose = true
  await button(page, "Request response").press("Enter")
  await page.getByText(/Request unconfirmed/).waitFor()
  assert(await button(page, "Request response").isHidden())
  await button(page, "Refresh goal").click()
  const hold = page.getByText(/reserved · Settlement unconfirmed · Cost unknown/)
  await hold.waitFor()
  const bounds = await page.locator(".objective-body").boundingBox()
  const amount = await hold.boundingBox()
  assert(bounds && amount && amount.y >= bounds.y && amount.y + amount.height <= bounds.y + bounds.height)
  assert.equal(fixture.flags.requests, 1)
  assert.equal(fixture.flags.reads, 0)
  assert(await button(page, "Reconcile cost").isHidden())
  await layout(page, "unknown")
}

async function inspect(page: Page, fixture: ResponseFixture, layout: Layout) {
  await fixture.finish()
  await page.reload()
  await button(page, "View response").waitFor()
  assert.equal(fixture.flags.reads, 0)
  fixture.flags.tamper = true
  await button(page, "View response").click()
  await page.getByText(/Couldn’t verify this response/).waitFor()
  assert(await page.getByText("Changed", { exact: true }).isHidden())
  fixture.flags.tamper = false
  await button(page, "Refresh goal").click()
  await button(page, "View response").click()
  await page.getByText(reply).waitFor()
  assert.equal(await page.locator(".goal-text img").count(), 0)
  await page.getByText(/Decision unavailable/).waitFor()
  assert(await button(page, "Record decision").isHidden())
  await button(page, "Back to goal").press("Enter")
  assert.equal(fixture.flags.settlements, 0)
  await button(page, "Reconcile cost").press("Enter")
  await page.getByText("Cost reconciled.").waitFor()
  assert.equal(fixture.flags.settlements, 1)
  await page.getByText("Settled cost · $0.012 USD").waitFor()
  await layout(page, "settled")
}

async function decide(page: Page, fixture: ResponseFixture, layout: Layout) {
  await button(page, "View response").press("Enter")
  const group = page.getByRole("radiogroup")
  await group.waitFor()
  assert.equal(await group.locator(":checked").count(), 0)
  const record = button(page, "Record decision")
  assert(await record.isDisabled())
  await group.getByRole("radio", { name: "Accept response" }).press("ArrowDown")
  assert(await group.getByRole("radio", { name: "Refuse response" }).isChecked())
  assert(await record.isDisabled())
  await page.fill("#goal-reason", rationale)
  assert.equal(fixture.flags.decisions, 0)
  await record.focus()
  await layout(page, "decision")
  await record.press("Enter")
  await page.getByText(/Decision unconfirmed/).waitFor()
  await button(page, "Refresh goal").click()
  await page.getByText("Refused by owner · Revision 2").waitFor()
  await page.getByText(rationale).waitFor()
  assert(!await page.evaluate(() => JSON.stringify([sessionStorage, localStorage]).includes("Independent response")))
  await button(page, "Edit goal").press("Enter")
  await page.fill("#goal-intent", "A different plan")
  await button(page, "Save goal").click()
  await page.getByText(/Earlier revision only/).waitFor()
  await page.getByText("Refused by owner · Revision 2").waitFor()
  await layout(page, "earlier")
  assert(await button(page, "Review request").isHidden())
  assert.equal(fixture.flags.requests, 1)
  assert.equal(fixture.flags.decisions, 1)
}

export async function reviewResponse(first: Page, second: Page, fixture: ResponseFixture, { layout, revoke }: { layout: Layout; revoke(): void }) {
  await dispatch(first, fixture, layout)
  await inspect(second, fixture, layout)
  await button(first, "Refresh goal").press("Enter")
  await button(first, "View response").waitFor()
  await decide(second, fixture, layout)
  await button(first, "View response").press("Enter")
  await first.getByText(/Earlier revision only/).waitFor()
  await first.getByText("Refused by owner · Revision 2").waitFor()
  assert(await button(first, "Record decision").isHidden())
  revoke()
  await button(second, "View response").click()
  await second.getByText(/Access changed/).waitFor()
  assert(await second.getByText(rationale).isHidden())
  console.log("PASS explicit one-attempt request, lost replies, verified result, settlement, review, later revisions and revocation")
}
