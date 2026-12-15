/// <reference types="bun" />
/** Real Work UI + Worker + isolated durable stores. The CLI passes a locator
 * only. A new browser session must independently authorize the read. */
import assert from "node:assert/strict"
import { chromium, type Browser, type Page, type Response } from "playwright"
import type { ObjectiveRecord } from "../src/objective-record"
import type { ObjectiveDecisionPacket } from "../src/objective-acceptance"
import { syntheticReply, withLocalWork, type LocalWork } from "./objective-contract-local"

const owner = { email: "owner@example.test", password: crypto.randomUUID() }
const goal = "Reconcile the synthetic journal"
const criteria = "Every row has a matching reference"
const question = "Which month should be checked?"
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true })
type Saved = ObjectiveRecord & { decision: ObjectiveDecisionPacket }

async function login(browser: Browser, app: LocalWork, identity: typeof owner, signup: boolean) {
  const page = await browser.newPage({ serviceWorkers: "block" })
  page.setDefaultTimeout(12_000)
  await page.route("**/*", route => new URL(route.request().url()).origin === app.origin ? route.continue() : route.abort())
  const path = signup ? "sign-up" : "sign-in"
  const response = await page.request.post(app.origin + "/api/auth/" + path + "/email", {
    headers: { origin: app.origin }, data: signup ? { ...identity, name: "Fixture" } : identity, maxRedirects: 0,
  })
  assert.equal(response.status(), 200)
  if (signup) {
    const verified = await page.request.get(app.origin + "/api/auth/verify-email", {
      params: { token: app.verification() }, headers: { origin: app.origin }, maxRedirects: 0,
    })
    assert.equal(verified.status(), 200)
  }
  return page
}

function assertUnaccepted(record: Saved, revision: number, status: string) {
  assert.equal(record.current.revision, revision)
  assert.equal(record.decision.objectiveRevision, revision)
  assert.equal(record.decision.status, status)
  assert.equal(record.decision.accepted, false)
  assert.equal(record.decision.costUSD, null)
  assert.equal(record.decision.result, null)
  assert.equal(record.decision.check, null)
}

function objective(page: Page, method: string) {
  return page.waitForResponse(res => res.request().method() === method && new URL(res.url()).pathname.startsWith("/api/objectives/"))
}

async function saved(response: Response, status = 200): Promise<Saved> {
  assert.equal(response.status(), status)
  assert.match(response.headers()["cache-control"] ?? "", /no-store/)
  return response.json()
}

async function save(page: Page, origin: string) {
  await page.goto(origin + "/workspace/")
  await button(page, "Saved goal").click()
  await button(page, "New goal").click()
  await page.fill("#goal-intent", goal)
  await page.fill("#goal-acceptanceCriteria", criteria)
  await page.fill("#goal-budget", "0")
  await button(page, "Add a question").click()
  await page.fill("#goal-question-0", question)
  const write = objective(page, "PUT")
  await button(page, "Save goal").click()
  const record = await saved(await write, 201)
  assertUnaccepted(record, 1, "blocked")
  assert.deepEqual(record.current.unresolvedDecisions, [question])
  await page.getByText("Goal saved.").waitFor()
  return record
}

function handoff(origin: string, id: string) {
  const cli = Bun.spawnSync([process.execPath, "--no-env-file", "scripts/objective-resume.ts", origin, id], { env: {} })
  assert.equal(cli.exitCode, 0)
  const link = cli.stdout.toString().trim()
  assert.equal(link, origin + "/workspace/?objective=" + id)
  return link
}

async function denied(browser: Browser, app: LocalWork, link: string, id: string) {
  const path = app.origin + "/api/objectives/" + id
  for (const authorization of [undefined, "Bearer " + app.apiToken]) {
    const result = await fetch(path, { headers: authorization ? { authorization } : {}, redirect: "manual" })
    assert([401, 403, 404].includes(result.status))
    assert(!(await result.text()).includes(goal))
  }
  const other = await login(browser, app, { email: "guest@example.test", password: crypto.randomUUID() }, true)
  const read = objective(other, "GET")
  await other.goto(link)
  const refused = await read
  assert.equal(refused.status(), 404)
  assert(!(await refused.text()).includes(goal))
  await other.close()
}

async function lostAcknowledgement(page: Page, record: Saved) {
  const path = "/api/objectives/" + record.objectiveID
  await page.route("**" + path, async route => {
    if (route.request().method() !== "PUT") return route.continue()
    const committed = await route.fetch({ maxRedirects: 0 })
    assert.equal(committed.status(), 200)
    await route.abort("connectionreset")
  })
  await button(page, "Edit goal").click()
  await button(page, "Remove question 1").click()
  await button(page, "Save goal").click()
  await page.getByText(/Save unconfirmed/).waitFor()
  await page.unroute("**" + path)
  const read = objective(page, "GET")
  await button(page, "Check saved version").click()
  const current = await saved(await read)
  assertUnaccepted(current, 2, "unverified")
  assert.deepEqual(current.history, [record.current])
  assert.deepEqual(current.current.unresolvedDecisions, [])
  assert.notEqual(current.decision.inputSHA256, record.decision.inputSHA256)
  assert.equal(current.decision.criteriaSHA256, record.decision.criteriaSHA256)
  await page.getByText("Goal saved.").waitFor()
}

async function requestResponse(page: Page, app: LocalWork, record: Saved) {
  await app.prepare(record)
  await button(page, "Edit goal").click()
  await page.fill("#goal-budget", "0.266")
  await page.fill("#goal-context", "Row A has reference Q. Row B has no reference.")
  const write = objective(page, "PUT")
  await button(page, "Save goal").click()
  const order = await (await write).json()
  assert.equal(order.availability, "ready")
  await button(page, "Review request").press("Enter")
  assert.equal(app.requests(), 0)
  const submitted = objective(page, "POST")
  await button(page, "Request response").press("Enter")
  const result = await submitted
  assert.equal(result.status(), 200)
  assert(!(await result.text()).includes(syntheticReply))
  await button(page, "View response").waitFor()
  assert.equal(app.requests(), 1)
  await page.close()
}

async function reviewAfterRestart(browser: Browser, app: LocalWork, link: string) {
  await app.restart()
  const page = await login(browser, app, owner, false)
  await page.setViewportSize({ width: 320, height: 640 })
  await page.goto(link)
  await button(page, "View response").waitFor()
  assert(await page.getByText(syntheticReply).isHidden())
  await button(page, "View response").press("Enter")
  await page.getByText(syntheticReply).waitFor()
  await page.getByRole("radio", { name: "Accept response" }).press("Space")
  await page.fill("#goal-reason", "Cross-checked both rows manually.")
  await button(page, "Record decision").press("Enter")
  await page.getByText("Accepted by owner · Revision 3").waitFor()
  await page.reload()
  await page.getByText("Accepted by owner · Revision 3").waitFor()
  const revoked = await page.request.post(app.origin + "/api/auth/sign-out", { headers: { origin: app.origin }, data: {} })
  assert.equal(revoked.status(), 200)
  // Read the unauthorized answer before the browser drops its objective query on sign-out.
  const id = new URL(link).searchParams.get("objective")
  assert(id)
  const denied = await page.request.get(app.origin + "/api/objectives/" + id + "/result")
  assert([401, 403].includes(denied.status()))
  assert(!(await denied.text()).includes(syntheticReply))
  await button(page, "View response").click()
  await page.getByRole("heading", { name: "Sign in" }).waitFor()
  assert(!(await page.content()).includes(syntheticReply))
  assert.equal(app.requests(), 1)
  await page.close()
}

async function exercise(app: LocalWork, browser: Browser) {
  const initial = await login(browser, app, owner, true)
  const record = await save(initial, app.origin)
  await initial.close()
  await app.restart()
  const link = handoff(app.origin, record.objectiveID)
  await denied(browser, app, link, record.objectiveID)
  const resumed = await login(browser, app, owner, false)
  await resumed.setViewportSize({ width: 375, height: 812 })
  const read = objective(resumed, "GET")
  await resumed.goto(link)
  assert.deepEqual(await saved(await read), record)
  for (const name of [goal, criteria, question, "Evidence · blocked"]) await resumed.getByText(name, { exact: true }).waitFor()
  await lostAcknowledgement(resumed, record)
  // Two explicit saves only. No new turn, implicit retry or action on resume.
  const savePath = "PUT /api/objectives/" + record.objectiveID
  assert.deepEqual(app.writes, [savePath, savePath])
  await requestResponse(resumed, app, record)
  await reviewAfterRestart(browser, app, link)
  const postPath = "POST /api/objectives/" + record.objectiveID
  assert.deepEqual(app.writes, [savePath, savePath, savePath, postPath + "/dispatch", postPath + "/review"])
}

await withLocalWork(async app => {
  const browser = await chromium.launch({ executablePath: Bun.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined })
  try { await exercise(app, browser) } finally { await browser.close() }
})
console.log("Objective contract passed. Worker restart, CLI link, scope denial, lost save response, one private response, fresh owner review and revoked access.")
