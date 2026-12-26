import assert from "node:assert/strict"
import { resolve } from "node:path"
import type { Locator, Page, Route } from "playwright"
import { requestReference } from "../src/recent-requests"

const endpoint = "/api/recent-requests"
const title = "My recent requests"
export const recentCreator = { id: "creator-442", email: "creator@example.invalid" }
const stranger = { id: "other-member-442", email: "other@example.invalid" }
const secondSession = "fresh-browser-442"
const secondScope = "other-agent-442"
const privateTitle = "Private title 442"
const privateReply = "Private result 442"

type Agent = { name: string; tenantID: string; agentID: string; personal: boolean; slack: boolean }
type Actor = { agent: Agent; scope: string; user: typeof recentCreator; sessionID: string }
type Admission = { key: string; conversation: string; text: string; reference: string; acceptedAt: string }

// Only the synthetic service knows which request was accepted before the response was lost.
export async function admittedRequest(key: string, conversation: string, text: string): Promise<Admission> {
  return { key, conversation, text, reference: await requestReference(conversation, key), acceptedAt: new Date().toISOString() }
}

function recentFixture(accepted: Admission, owner: Actor) {
  const { acceptedAt, reference } = accepted
  const older = Array.from({ length: 10 }, (_, i) => ({
    reference: (i + 1).toString().padStart(16, "0"),
    acceptedAt: new Date(Date.parse(acceptedAt) - (i + 1) * 60_000).toISOString(),
    state: "completed",
  }))
  const rows = [{ reference, acceptedAt, state: "running" }, ...older]
  const state = { reads: 0, status: 200, malformed: false, wait: false }
  const release = Promise.withResolvers<void>()
  async function recent(route: Route, actor: Actor) {
    const request = route.request()
    assert.equal(request.method(), "GET")
    assert.equal(new URL(request.url()).search, "")
    assert.equal(request.headers()["x-aboiteau-session-id"], actor.sessionID)
    assert.equal(request.headers()["x-aboiteau-agent-scope"], actor.scope)
    assert(!request.headers().authorization)
    state.reads++
    const visible = actor.user.id === owner.user.id && actor.agent.agentID === owner.agent.agentID && actor.agent.tenantID === owner.agent.tenantID
    const requests = visible ? rows : []
    if (state.wait) await release.promise
    if (state.status !== 200) return route.fulfill({ status: state.status, json: { error: privateReply } })
    if (state.malformed) return route.fulfill({ json: { requests: [{ ...rows[0], title: privateTitle }], limited: false } })
    return route.fulfill({ json: { requests, limited: visible } })
  }
  return { state, recent, release, older }
}

type Fixture = ReturnType<typeof recentFixture>

function dialog(page: Page) {
  return page.getByRole("dialog", { name: title })
}

async function openRecent(page: Page) {
  if (new URL(page.url()).pathname === "/chat/") await page.getByRole("textbox", { name: "Message" }).waitFor()
  const history = page.getByRole("button", { name: "Open history", exact: true })
  if (await history.isVisible()) await history.click()
  await page.getByRole("button", { name: title, exact: true }).click()
  await dialog(page).waitFor()
}

async function closeRecent(page: Page) {
  await dialog(page).getByRole("button", { name: "Close", exact: true }).click()
  await dialog(page).waitFor({ state: "hidden" })
  const sheet = page.locator('[data-slot="sheet-close"]')
  if (await sheet.isVisible()) await sheet.click()
}

async function checkRow(page: Page, accepted: Admission) {
  const panel = dialog(page)
  const first = panel.getByRole("listitem").first()
  await first.getByText(accepted.reference, { exact: true }).waitFor()
  assert.equal(await first.getByText("Running", { exact: true }).getAttribute("data-tone"), "busy")
  const time = first.locator("time")
  assert.equal(await time.getAttribute("datetime"), accepted.acceptedAt)
  const local = await page.evaluate(value => new Date(value).toLocaleString("en-CA", {
    dateStyle: "medium", timeStyle: "medium",
  }), accepted.acceptedAt)
  assert.equal(await time.textContent(), local)
  assert.equal(await panel.getByRole("listitem").count(), 5)
  assert.equal(await panel.getByRole("link").count(), 0)
  await panel.getByText(/Your verified requests for this agent.*up to 60 recent attempts in the last 7 days.*unverified requests may be missing/i).waitFor()
  const html = await panel.innerHTML()
  for (const secret of [accepted.conversation, accepted.key, accepted.text, recentCreator.id, recentCreator.email, privateTitle, privateReply]) {
    assert(!html.includes(secret), "Private request data in the recent requests dialog")
  }
}

async function captureRecent(page: Page, label: string) {
  const chat = new URL(page.url()).pathname === "/chat/"
  const folder = chat ? Bun.env.CHAT_SCREENSHOTS : Bun.env.WORK_SUBMIT_SCREENSHOTS
  const prefix = chat ? "chat" : "work"
  const width = page.viewportSize()?.width
  assert(await dialog(page).evaluate(panel => panel.scrollWidth <= panel.clientWidth &&
    panel.getBoundingClientRect().right <= innerWidth && panel.getBoundingClientRect().bottom <= innerHeight))
  if (!folder) return
  const name = `${prefix}-recent-${label}-${width}`
  await page.screenshot({ path: resolve(folder, name + ".png"), animations: "disabled" })
  if (width === 1280) await dialog(page).screenshot({ path: resolve(folder, name + "-dialog.png"), animations: "disabled" })
}

async function keyboardBrowse(page: Page) {
  const region = dialog(page).getByRole("region", { name: "Request status" })
  assert.equal(await region.getAttribute("tabindex"), "0")
  for (let i = 0; i < 5; i++) {
    await page.keyboard.press("Tab")
    if (await region.evaluate(el => el === document.activeElement)) break
  }
  assert(await region.evaluate(el => el === document.activeElement && el.scrollTop === 0 && el.scrollHeight > el.clientHeight))
  for (let i = 0; i < 5; i++) await page.keyboard.press("PageDown")
  await page.waitForFunction(() => {
    const region = document.activeElement
    const fifth = region?.querySelector("li:nth-child(5)")?.getBoundingClientRect()
    if (!region || !fifth || !region.scrollTop) return false
    const visible = region.getBoundingClientRect()
    return fifth.top >= visible.top && fifth.bottom <= visible.bottom
  })
  await captureRecent(page, "keyboard")
  await page.keyboard.press("Tab")
  assert(await dialog(page).getByRole("button", { name: "Refresh" }).evaluate(el => el === document.activeElement))
}

async function browse(page: Page, fixture: Fixture, accepted: Admission) {
  await dialog(page).getByRole("button", { name: "Older requests" }).click()
  await dialog(page).getByText(fixture.older[4].reference, { exact: true }).waitFor()
  const completed = dialog(page).getByRole("listitem").first().getByText("Completed", { exact: true })
  assert.equal(await completed.getAttribute("data-tone"), "success")
  await dialog(page).getByText(/Some older requests may be missing/).waitFor()
  assert.equal(await dialog(page).getByRole("listitem").count(), 5)
  if (page.viewportSize()?.width === 320) await captureRecent(page, "middle")
  const separator = dialog(page).locator('[data-slot="separator"]:has(+ .objective-footer)')
  assert(await separator.isVisible(), "The request footer needs a visible separator")
  assert(await separator.evaluate(el => {
    const line = el.getBoundingClientRect()
    const footer = el.nextElementSibling?.getBoundingClientRect()
    return footer && line.height > 0 && line.width === footer.width && line.bottom === footer.top
  }), "The separator must span the top of the request footer")
  for (const name of ["Refresh", "Newer requests", "Older requests"]) {
    const control = dialog(page).getByRole("button", { name, exact: true })
    assert(await control.evaluate(button => {
      const rect = button.getBoundingClientRect()
      return rect.height >= 44 && rect.left >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight
    }), name + " must be reachable on the middle page")
  }
  assert.equal(fixture.state.reads, 3, "Paging must reauthorize")
  await dialog(page).getByRole("button", { name: "Newer requests" }).click()
  await checkRow(page, accepted)
  assert.equal(fixture.state.reads, 4, "Returning to newer requests must reauthorize")
}

async function retryErrors(page: Page, fixture: Fixture, accepted: Admission) {
  const refresh = dialog(page).getByRole("button", { name: "Refresh", exact: true })
  for (const status of [503, 403, 200]) {
    fixture.state.status = status
    fixture.state.malformed = status === 200
    const response = page.waitForResponse(r => new URL(r.url()).pathname === endpoint)
    await refresh.click()
    await response
    await dialog(page).getByText(status === 403 ? /Your access changed/ : /Recent requests are unavailable/).waitFor()
    assert.equal(await dialog(page).getByRole("listitem").count(), 0)
    const html = await dialog(page).innerHTML()
    for (const value of [accepted.reference, privateTitle, privateReply]) assert(!html.includes(value))
  }
  fixture.state.malformed = false
  await refresh.click()
  await checkRow(page, accepted)
}

function freshRoutes(fixture: Fixture, actor: Actor, origin: string) {
  const requests: string[] = []
  const resources = new Map<string, object>([
    ["/api/conversations", { conversations: [] }],
    ["/api/usage", { date: "2026-12-14", costUSD: 0, reservedUSD: 0, admittedUSD: 0, budgetUSD: 1 }],
    ["/api/agent/preferences", { workspaceRepo: "", workspaceBranch: "main" }],
    ["/api/work-run-transfers/results", { results: [] }],
  ])
  function handle(route: Route) {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    const path = url.pathname
    if (!path.startsWith("/api/")) return route.fulfill({
      path: resolve(import.meta.dir, "../public", "." + path + (path.endsWith("/") ? "index.html" : "")),
    })
    assert.equal(route.request().method(), "GET", "The new device must never write")
    if (path === "/api/session") return route.fulfill({ json: {
      session: { id: actor.sessionID }, user: actor.user, binding: actor.agent, agents: [actor.agent],
      agentScope: actor.scope, csrfToken: "synthetic-fresh-device",
    } })
    if (path === endpoint) return fixture.recent(route, actor)
    const resource = resources.get(path)
    if (resource) return route.fulfill({ json: resource })
    requests.push(path)
    return route.fulfill({ status: 404, json: {} })
  }
  return { handle, requests }
}

async function switchDuringRefresh(page: Page, fixture: Fixture, actor: Actor) {
  fixture.state.wait = true
  const refresh = dialog(page).getByRole("button", { name: "Refresh", exact: true })
  const requested = page.waitForRequest(r => new URL(r.url()).pathname === endpoint)
  await refresh.click()
  await requested
  await dialog(page).getByText(/Checking recent requests/).waitFor()
  assert.equal(await dialog(page).getByRole("listitem").count(), 0)
  actor.agent = { ...actor.agent, agentID: "another", name: "Other assistant" }
  actor.scope = secondScope
  // Simulate a second tab changing the authenticated binding while the read is in flight.
  await page.evaluate(() => window.dispatchEvent(new Event("focus")))
  await dialog(page).waitFor({ state: "hidden" })
  fixture.state.wait = false
  fixture.release.resolve()
  await page.getByText("Other assistant", { exact: true }).first().waitFor()
  await openRecent(page)
  await dialog(page).getByText(/No verified requests found in these recent attempts/).waitFor()
  assert.equal(await dialog(page).getByRole("listitem").count(), 0)
}

async function freshDevice(source: Page, fixture: Fixture, owner: Actor, accepted: Admission) {
  const browser = source.context().browser()
  assert(browser)
  const viewport = source.viewportSize()
  const context = await browser.newContext({ viewport, hasTouch: (viewport?.width ?? 1280) < 800,
    serviceWorkers: "block", timezoneId: "America/Halifax" })
  const actor = { ...owner, sessionID: secondSession }
  const url = new URL(source.url())
  const { handle, requests } = freshRoutes(fixture, actor, url.origin)
  try {
    await context.route("**/*", handle)
    const errors: string[] = []
    const page = await context.newPage()
    page.on("pageerror", error => errors.push(error.message))
    page.setDefaultTimeout(12_000)
    await page.goto(url.origin + url.pathname)
    await page.getByRole("button", { name: /New conversation|New chat/ }).first().waitFor()
    assert(!await page.evaluate(() => Object.keys(sessionStorage).some(key => key.startsWith("aboiteau.work.submissions."))))
    assert.equal(fixture.state.reads, 1, "Opening the app must not fetch request history")
    await openRecent(page)
    await checkRow(page, accepted)
    assert.equal(await dialog(page).getByText(accepted.reference, { exact: true }).count(), 1)
    assert(await dialog(page).getByText(/Local reference|Matches this tab/i).isHidden())
    await captureRecent(page, "creator")
    if (viewport?.width === 320) await keyboardBrowse(page)
    await browse(page, fixture, accepted)
    await retryErrors(page, fixture, accepted)
    await switchDuringRefresh(page, fixture, actor)
    actor.agent = owner.agent
    actor.scope = owner.scope
    actor.user = stranger
    actor.sessionID = "stranger-session-442"
    await page.reload()
    await openRecent(page)
    await dialog(page).getByText(/No verified requests found in these recent attempts.*may still be running/).waitFor()
    assert.equal(await dialog(page).getByRole("listitem").count(), 0)
    assert.equal(fixture.state.reads, 11)
    assert.equal(page.url(), url.origin + url.pathname)
    assert.deepEqual(requests, [], "No automatic conversation, turn or reply reads")
    assert.deepEqual(errors, [])
  } finally {
    fixture.release.resolve()
    await context.close()
  }
}

export async function verifyRecentRequests(page: Page, owner: Actor, accepted: Admission, draft: Locator) {
  await page.getByText(accepted.reference, { exact: true }).waitFor()
  const fixture = recentFixture(accepted, owner)
  const before = await page.evaluate(() => JSON.stringify(sessionStorage))
  const previous = page.url()
  await page.route("**/api/recent-requests*", route => fixture.recent(route, owner))
  await openRecent(page)
  await checkRow(page, accepted)
  await dialog(page).getByText(/This tab hasn.t received a receipt/).waitFor()
  await dialog(page).getByRole("listitem").first().getByText(/Matches this tab.s reference/).waitFor()
  assert.equal(await dialog(page).getByText(/Matches this tab.s reference/).count(), 1)
  await dialog(page).getByText(/Local reference/i).waitFor()
  assert.equal(await dialog(page).getByText(accepted.reference, { exact: true }).count(), 2)
  await captureRecent(page, "pending")
  await closeRecent(page)
  assert.equal(page.url(), previous)
  assert.equal(await draft.inputValue(), accepted.text)
  assert.equal(await page.evaluate(() => JSON.stringify(sessionStorage)), before)
  await freshDevice(page, fixture, owner, accepted)
  await page.getByText(accepted.reference, { exact: true }).waitFor()
  assert.equal(await draft.inputValue(), accepted.text)
  console.log("PASS creator-only recent requests", new URL(previous).pathname, page.viewportSize()?.width, fixture.state.reads, "reads")
}
