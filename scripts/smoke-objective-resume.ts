import assert from "node:assert/strict"
import { resolve } from "node:path"
import { chromium, type Browser, type Page, type Route } from "playwright"
import { objectiveID, objectiveWrite, type ObjectiveRevision } from "../src/objective-record"
import { responseFixture, reviewResponse } from "./smoke-goal-response"

const origin = "https://workspace.invalid"
const agent = { tenantID: "tenant-fixture", agentID: "test-agent" }
const user = { id: "fixture", email: "user@example.invalid" }
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true })
const goal = "Repair the lost receipt"
const criteria = "A second viewer can reopen the same result"
const constraint = "Do not change other users’ access"
const question = "Should the receipt include a timestamp?"

function store() {
  const revisions: ObjectiveRevision[] = []
  const flags = { revoked: false, lose: false, stale: false, writes: 0, id: "" }
  const responses = responseFixture()
  async function routeRequest(route: Route, id: string, action?: string) {
    const request = route.request()
    if (flags.revoked) return route.fulfill({ status: 403, json: { error: "Denied" } })
    if (flags.id && flags.id !== id) return route.fulfill({ status: 404, json: { error: "Missing" } })
    flags.id = objectiveID.parse(id)
    if (request.method() === "PUT") {
      flags.writes++
      const { schemaVersion, expectedRevision, ...intent } = objectiveWrite.parse(request.postDataJSON())
      assert.equal(schemaVersion, 1)
      if (expectedRevision !== revisions.length) return route.fulfill({ status: 409, json: { error: "Stale" } })
      revisions.push({ ...intent, recordedAt: Date.now(), revision: revisions.length + 1 })
      if (flags.lose) return route.abort("failed")
    }
    const current = revisions.at(-1)
    assert(current)
    if (action && await responses.routeAction(route, action, current)) return undefined
    const decision = { schemaVersion: 1, objectiveRevision: current.revision - Number(flags.stale), costUSD: null,
      status: current.unresolvedDecisions.length ? "blocked" : "unverified", accepted: false, check: null, result: null,
      requires: [], residualRisks: [] }
    return route.fulfill({ json: { ...agent, schemaVersion: 1, objectiveID: id, current, history: revisions.slice(0, -1), decision, ...responses.status(current) } })
  }
  return { routeRequest, flags, responses }
}

async function client(browser: Browser, width: number, id: string, fixture: ReturnType<typeof store>) {
  const page = await browser.newPage({ viewport: { width, height: 760 }, serviceWorkers: "block",
    permissions: ["clipboard-read", "clipboard-write"] })
  page.setDefaultTimeout(5000)
  const session = { user, session: { id }, agentScope: "initial", csrfToken: "test-" + id, binding: agent,
    agents: [{ ...agent, name: "Fixture", role: "owner", personal: true, slack: false }] }
  await page.route("**/*", route => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin !== origin) return route.abort()
    const path = url.pathname
    if (!path.startsWith("/api/")) {
      return route.fulfill({ path: resolve("public", "." + (path === "/workspace/" ? "/workspace/index.html" : path)) })
    }
    assert.equal(request.headers().authorization, undefined)
    if (path === "/api/session") return route.fulfill({ json: session })
    if (path === "/api/usage") return route.fulfill({ json: { costUSD: 0, reservedUSD: 0, admittedUSD: 0, budgetUSD: 1 } })
    if (path === "/api/conversations") return route.fulfill({ json: { conversations: [] } })
    if (path === "/api/work-run-transfers/results") return route.fulfill({ json: { results: [] } })
    assert(path.startsWith("/api/objectives/"), path)
    assert.equal(request.headers()["x-aboiteau-session-id"], id)
    assert.equal(request.headers()["x-aboiteau-agent-scope"], "initial")
    if (request.method() !== "GET") assert.equal(request.headers()["x-csrf-token"], session.csrfToken)
    const [, , , goalID, action] = path.split("/")
    return fixture.routeRequest(route, goalID, action)
  })
  return page
}

async function layout(page: Page, label: string) {
  assert(await page.evaluate(() => [document.documentElement, ...document.querySelectorAll(".objective-panel, .objective-body")]
    .every(node => node.scrollWidth <= node.clientWidth + 1)))
  const box = await page.locator(".objective-footer").boundingBox()
  assert(box && box.y > 0 && box.y + box.height <= 760)
  if (process.env.OBJECTIVE_RESUME_SCREENSHOTS) {
    await page.screenshot({ animations: "disabled", path: resolve(process.env.OBJECTIVE_RESUME_SCREENSHOTS, label + "-" + page.viewportSize()?.width + ".png") })
  }
}

async function createGoal(page: Page) {
  await page.goto(origin + "/workspace/")
  await button(page, "Saved goal").press("Enter")
  await button(page, "New goal").click()
  await page.fill("#goal-intent", goal)
  await page.fill("#goal-constraints", constraint)
  await page.fill("#goal-acceptanceCriteria", criteria)
  await page.fill("#goal-budget", "4.5")
  await button(page, "Add a question").click()
  await page.fill("#goal-question-0", question)
  await layout(page, "edit")
  await button(page, "Copy goal link").click()
  await page.getByText("Link copied.").waitFor()
  const recovery = await page.evaluate(() => navigator.clipboard.readText())
  await button(page, "Save goal").click()
  await page.getByText("Goal saved.").waitFor()
  assert.equal(page.url(), recovery)
  await button(page, "Copy goal link").click()
  await page.getByText("Link copied.").waitFor()
  return page.evaluate(() => navigator.clipboard.readText())
}

async function conflictingEdits(first: Page, second: Page) {
  await button(first, "Edit goal").click()
  await first.fill("#goal-intent", "A newer plan")
  await button(first, "Save goal").click()
  await first.getByText("Goal saved.").waitFor()
  await button(second, "Edit goal").click()
  await second.fill("#goal-intent", "My pending edit")
  await button(second, "Save goal").click()
  await second.getByText(/Another revision was saved/).waitFor()
  await button(second, "Check saved version").click()
  await second.getByText("A newer plan").waitFor()
  assert.equal(await second.inputValue("#goal-intent"), "My pending edit")
  assert(await second.locator("#goal-intent").isDisabled())
  await layout(second, "compare")
  await button(second, "Review draft against latest").click()
  await second.fill("#goal-intent", "A third reviewed revision")
}

async function resumeGoals(browser: Browser, width: number, review = false) {
  const fixture = store()
  const first = await client(browser, width, "first", fixture)
  const second = await client(browser, width, "second", fixture)
  try {
    const link = await createGoal(first)
    const cli = Bun.spawnSync([process.execPath, "--no-env-file", "scripts/objective-resume.ts", origin, fixture.flags.id])
    assert.equal(cli.exitCode, 0)
    assert.equal(cli.stdout.toString().trim(), link)
    await second.goto(cli.stdout.toString().trim())
    for (const text of [goal, criteria, constraint, question, "$4.5 USD", "Evidence · blocked", "No acceptance recorded. Actual cost is unknown."]) {
      await second.getByText(text, { exact: true }).waitFor()
    }
    await layout(second, "resume")
    if (review) return await reviewResponse(first, second, fixture.responses, { layout, revoke() { fixture.flags.revoked = true } })
    await conflictingEdits(first, second)
    fixture.flags.lose = true
    await button(second, "Save goal").click()
    await second.getByText(/Save unconfirmed/).waitFor()
    await button(second, "Check saved version").click()
    await second.getByText("Goal saved.").waitFor()
    await second.getByText(/Original goal and earlier revisions/).click()
    await second.getByText(goal, { exact: true }).waitFor()
    assert.equal(fixture.flags.writes, 4)
    await second.keyboard.press("Escape")
    await button(second, "Saved goal").press("Enter")
    await second.fill("#resume-goal", "invalid")
    await button(second, "Resume goal").press("Enter")
    await second.getByText("Enter a valid goal ID.").waitFor()
    await second.fill("#resume-goal", fixture.flags.id)
    await second.press("#resume-goal", "Enter")
    await second.getByText("A third reviewed revision").waitFor()
    fixture.flags.stale = true
    await button(second, "Refresh goal").click()
    await second.getByText(/snapshot may be out of date/).waitFor()
    assert(await second.getByText("Evidence · blocked").isHidden())
    fixture.flags.revoked = true
    await button(second, "Refresh goal").click()
    await second.getByText(/Access changed/).waitFor()
    assert(await second.getByText("A third reviewed revision").isHidden())
    assert(!await second.evaluate(() => JSON.stringify([sessionStorage, localStorage]).includes("A third reviewed revision")))
    await second.keyboard.press("Escape")
    await second.getByRole("dialog").waitFor({ state: "hidden" })
    await second.waitForFunction(() => document.activeElement?.textContent?.trim() === "Saved goal")
    assert.equal(second.url(), origin + "/workspace/")
    await second.goto(link + "&new=1#saved")
    await second.getByText(/Invalid goal link/).waitFor()
    await second.keyboard.press("Escape")
    await second.getByRole("dialog").waitFor({ state: "hidden" })
    assert.equal(second.url(), origin + "/workspace/?new=1#saved")
    console.log("PASS goal creation, CLI handoff, competing edits, lost reply, stale evidence and revoked access (" + width + "px)")
  } finally { await first.close(); await second.close() }
}

const browser = await chromium.launch({ ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}) })
try {
  for (const width of [1240, 320]) {
    await resumeGoals(browser, width)
    await resumeGoals(browser, width, true)
  }
}
finally { await browser.close() }
