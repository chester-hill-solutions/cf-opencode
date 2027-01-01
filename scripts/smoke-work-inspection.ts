import assert from "node:assert/strict"
import { mkdir } from "node:fs/promises"
import { resolve } from "node:path"
import { chromium, type Locator, type Page, type Route } from "playwright"
import {
  extensionFlow, inspection, inspectionFlow, nextID, overview, questionID, runningWork,
  successorID, successorTimeID, timeID, turnID,
  type AnswerCall, type ExtensionFlow, type FreshCard, type InspectionFlow, type ScopeChange,
} from "./smoke-work-inspection-fixtures"

// Run after `bun run build:ui`. Real Chromium + real built Work bundle;
// all API traffic is intercepted and answered synthetically in-process.
// The browser session, CSRF token and responses are synthetic. This proves the browser
// half (exact scoped choices, reconnect survival, one-time decisions, stale-answer surfacing);
// grant audit/auto-apply/expiry enforcement is Worker-level evidence in
// test/repository-inspection.test.ts. Hosted full-stack proof remains G1-C.

const publicDirectory = resolve(import.meta.dir, "../public")
const screenshots = Bun.env.WORK_INSPECTION_SCREENSHOTS
const origin = "https://workspace-inspection.invalid"
const agent = { tenantID: "local", agentID: "default", name: "Cove", personal: true, slack: false }
const key = "tenant:local:agent:default:work-123e4567-e89b-42d3-a456-426614174000"
const base = "/api/conversations/" + encodeURIComponent(key)

function fixture({ answerStatus = 200, answerJson, repeat, time, scope }: Scenario) {
  const answers: AnswerCall[] = []
  const posts: string[] = []
  const flow = time ?? scope
  let answered = false
  function pending() {
    if (scope) return scope.pending()
    if (time) return
    if (!answered) return inspection
    if (repeat) return { ...inspection, id: nextID }
  }
  function interaction(route: Route, path: string) {
    const answer = /\/questions\/([^/]+)$/.exec(path)?.[1]
    if (answer && route.request().method() === "POST") {
      answers.push({ questionID: decodeURIComponent(answer), body: route.request().postDataJSON() as Record<string, unknown> })
      if (time) return time.answer(route, answer)
      scope?.answered()
      answered = true
      return route.fulfill(answerStatus === 204 ? { status: 204 } : { status: answerStatus, json: answerJson })
    }
    if (path !== base + "/questions") return route.fulfill({ status: 404, json: { error: "fixture endpoint unavailable" } })
    return readQuestions(route)
  }

  function readQuestions(route: Route) {
    assert.equal(route.request().method(), "GET")
    if (time?.questionsUnavailable) return route.fulfill({ status: 503, json: { error: "questions_unavailable" } })
    const question = pending()
    const extension = time?.extension()
    return route.fulfill({ json: { questions: question ? [question] : [], extension } })
  }

  function authenticate(route: Route, path: string) {
    const headers = route.request().headers()
    assert(!headers.authorization)
    if (path === "/api/session") return route.fulfill({ json: {
      user: { id: "user", email: "fixture@example.invalid" }, session: { id: "browser" },
      csrfToken: "csrf", agents: [agent], binding: agent, agentScope: "agent-scope",
    } })
    assert.equal(headers["x-aboiteau-session-id"], "browser")
    assert.equal(headers["x-aboiteau-agent-scope"], "agent-scope")
    if (route.request().method() !== "GET") {
      assert.equal(headers["x-csrf-token"], "csrf")
      assert.equal(path, base + "/questions/" + (flow?.id() ?? questionID))
    }
    if (path === "/api/usage") return route.fulfill({ json: overview })
    if (path === "/api/work-run-transfers/results") return route.fulfill({ json: { results: [] } })
    if (path === "/api/conversations") return route.fulfill({ json: { conversations: [{ key, lastSeenAt: 1 }] } })
    return workRoute(route, path)
  }

  function workRoute(route: Route, path: string) {
    assert(path.startsWith(base + "/"))
    if (path.endsWith("/events")) return route.fulfill({ status: 204 })
    if (path.endsWith("/reply")) return route.fulfill({ json: { available: false, replay: "none", reply: "" } })
    if (path.endsWith("/turns/" + turnID)) return route.fulfill({ json: { turn: (flow?.work() ?? runningWork(1)).turns.at(-1) } })
    if (path.endsWith("/turns")) return route.fulfill({ json: flow?.work() ?? runningWork(pending() ? 1 : 0) })
    return interaction(route, path)
  }
  function intercept(route: Route) {
    const url = new URL(route.request().url())
    if (route.request().method() === "POST") posts.push(url.href)
    if (url.origin !== origin) return route.abort()
    if (url.pathname.startsWith("/api/")) return authenticate(route, url.pathname)
    const path = url.pathname === "/workspace/" ? "/workspace/index.html" : url.pathname
    return route.fulfill({ path: resolve(publicDirectory, "." + path) })
  }
  return { answers, posts, intercept }
}

interface Scenario {
  name: string
  width?: number
  height?: number
  nativeClock?: boolean
  time?: ExtensionFlow
  scope?: InspectionFlow
  repeat?: boolean
  answerStatus?: number
  answerJson?: object
  check: (page: Page, f: ReturnType<typeof fixture>) => Promise<void>
}

async function scenario(browser: Awaited<ReturnType<typeof chromium.launch>>, options: Scenario) {
  const { name, width, height, repeat, time, check } = options
  const context = await browser.newContext({ serviceWorkers: "block", viewport: width ? { width, height: height ?? 800 } : undefined })
  try {
    const page = await context.newPage()
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    page.setDefaultTimeout(5000)
    if (!options.nativeClock && height !== undefined && (time || options.scope)) await page.clock.install()
    const f = fixture(options)
    await page.route("**/*", f.intercept)
    const open = () => page.goto(origin + "/workspace/?" + new URLSearchParams({ conversation: key, turn: turnID }))
    if (repeat) await verifyRead(page, f, questionID, open)
    else await open()
    await check(page, f)
    assert.deepEqual(errors, [], "Unexpected exceptions in the Work page.")
    console.log(`PASS ${name}`)
  } finally {
    time?.release.resolve()
    await context.close()
  }
}

const card = (page: Page) => page.locator(".question-card")
const choice = (page: Page, label: string) => page.locator("label.question-option", { hasText: label })

async function exactChoicesSurviveReconnect(page: Page, f: ReturnType<typeof fixture>) {
  await card(page).waitFor()
  const optionTexts = await page.locator("label.question-option").allTextContents()
  assert.deepEqual(optionTexts.map((t) => t.trim()), ["Allow once", "Allow repository inspection", "Reject"],
    "Inspection card must offer exactly the advertised choices (no Always).")

  // Reconnect: full reload must re-present the same pending request choices.
  await page.reload()
  await card(page).waitFor()
  const afterReload = await page.locator("label.question-option").allTextContents()
  assert.deepEqual(afterReload.map((t) => t.trim()), ["Allow once", "Allow repository inspection", "Reject"])
  assert.equal(f.answers.length, 0, "Reload/reconnect alone must not answer.")

  await choice(page, "Allow repository inspection").locator("input").check()
  await page.getByRole("button", { name: "Send decision", exact: true }).click()
  await page.getByText(/Repository inspection allowed for this turn/).waitFor()
  assert.equal(f.answers.length, 1)
  assert.equal(f.answers[0]?.questionID, questionID)
  assert.deepEqual(f.answers[0]?.body, { decision: "allow_repository_inspection", turnID })
}

async function staleAnswerSurfaces(page: Page, f: ReturnType<typeof fixture>) {
  await card(page).waitFor()
  await choice(page, "Allow repository inspection").locator("input").check()
  await page.getByRole("button", { name: "Send decision", exact: true }).click()
  await page.getByText(/no longer pending/i).waitFor()
  assert.equal(f.answers.length, 1)
  assert.deepEqual(f.answers[0]?.body, { decision: "allow_repository_inspection", turnID })
}

async function capture(page: Page, stage: string) {
  if (!screenshots) return
  const path = resolve(screenshots, `work-inspection-${stage}-${page.viewportSize()?.width}.png`)
  await page.screenshot({ path, fullPage: true, animations: "disabled" })
}

const sendDecision = (page: Page) => card(page).getByRole("button", { name: "Send decision", exact: true })

async function verifyRead(page: Page, f: ReturnType<typeof fixture>, id: string, trigger: () => Promise<unknown>) {
  const [request] = await Promise.all([
    page.waitForRequest(r => r.url() === origin + base + "/questions" && (id === questionID || f.posts.length > 0)),
    trigger(),
  ])
  assert.equal(request.method(), "GET")
  const response = await request.response()
  assert(response && response.ok())
  assert.deepEqual(await response.json(), { questions: [{ ...inspection, id }] })
}

async function unselectedInspection(page: Page) {
  const request = card(page)
  await request.getByText(inspection.prompt, { exact: true }).waitFor()
  assert.equal(await request.count(), 1)
  assert.deepEqual((await request.locator("label.question-option").allTextContents()).map(text => text.trim()),
    ["Allow once", "Allow repository inspection", "Reject"])
  for (const name of ["Allow once", "Allow repository inspection", "Reject"]) {
    const radio = request.getByRole("radio", { name, exact: true })
    await radio.waitFor()
    assert(await radio.isEnabled())
    assert(!await radio.isChecked())
  }
  await sendDecision(page).waitFor()
  assert(await sendDecision(page).isDisabled())
}

// After expiry the Worker presents a normal pending request. A subsequent
// inspection of the same path differs only by ID and needs its own decision.
async function allowOnce(page: Page, f: ReturnType<typeof fixture>) {
  await unselectedInspection(page)
  assert(nextID.trim())
  assert.notEqual(nextID, questionID)
  const original = await card(page).elementHandle()
  const once = card(page).getByRole("radio", { name: "Allow once", exact: true })
  await once.focus()
  assert(await once.evaluate(node => node === document.activeElement && node.matches(":focus-visible")))
  await capture(page, "once")
  await page.keyboard.press("Space")
  assert(await once.isChecked())
  await page.keyboard.press("Tab")
  assert(await sendDecision(page).evaluate(node => node === document.activeElement && node.matches(":focus-visible")))
  assert.deepEqual(f.posts, [])
  await capture(page, "send")

  const checkRepeat = async () => {
    await unselectedInspection(page)
    assert.deepEqual(f.posts, [origin + base + "/questions/" + questionID])
    assert.deepEqual(f.answers, [{ questionID, body: { decision: "once", turnID } }])
  }
  await verifyRead(page, f, nextID, () => page.keyboard.press("Enter"))
  await page.getByText("Allowed once.", { exact: true }).waitFor()
  await page.waitForFunction(node => !node.isConnected, original)
  await checkRepeat()
  const heading = page.getByRole("heading", { name: "Questions and approvals", exact: true })
  assert(await heading.evaluate(node => node === document.activeElement))
  await capture(page, "fresh")
  await verifyRead(page, f, nextID, () => page.reload())
  await checkRepeat()
  await capture(page, "reload")
  assert.equal(f.posts.length, 1)
}

const questionsHeading = (page: Page) => page.getByRole("heading", { name: "Questions and approvals", exact: true })
const grant = (page: Page) => card(page).getByRole("button", { name: "Grant 15 minutes", exact: true })
const decline = (page: Page) => card(page).getByRole("button", { name: "Decline extension", exact: true })

async function pollWork(page: Page, flow: ExtensionFlow | InspectionFlow) {
  const [request] = await Promise.all([
    page.waitForRequest(origin + base + "/turns"),
    page.clock.fastForward(5_001),
  ])
  assert.equal(request.method(), "GET")
  const response = await request.response()
  assert(response && response.ok())
  assert.deepEqual(await response.json(), flow.work())
}

async function extensionNotice(page: Page, stage: string, message?: string, focus = questionsHeading(page)) {
  const notice = page.locator(".work-answer-notice")
  assert.deepEqual(await notice.allTextContents(), message ? [message] : [])
  if (message) {
    assert(await notice.isVisible())
    assert.equal(await notice.getAttribute("role"), "status")
    assert(await focus.evaluate(node => node === document.activeElement))
  }
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await capture(page, stage)
}

async function pendingExtension(page: Page) {
  await card(page).getByText("The agent requested 15 more minutes. The limit has not changed.", { exact: true }).waitFor()
  await card(page).getByText(/40 min active time, 90 min total elapsed time/).waitFor()
  assert(await grant(page).isEnabled())
  assert(await decline(page).isEnabled())
}

async function focusGrant(page: Page) {
  await pendingExtension(page)
  await questionsHeading(page).focus()
  await page.keyboard.press("Tab")
  assert(await grant(page).evaluate(node => node === document.activeElement && node.matches(":focus-visible")))
}

type Recovery = "lost-grant" | "lost-decline" | "conflict"

function recoveryFlow(kind: Recovery) {
  const time = extensionFlow()
  const pending = time.extension()
  assert(pending)
  let current = pending
  function record() {
    const granted = kind === "lost-decline"
    current = { ...current, status: granted ? "granted" : "declined", activeLimitMs: (granted ? 55 : 40) * 60_000 }
  }
  return {
    ...time, record, extension: () => current,
    answer(route: Route) {
      // A competing decision can be the opposite of the one the browser submitted.
      if (kind !== "lost-grant") record()
      if (kind === "conflict") return route.fulfill({ status: 409, json: { error: "not_pending" } })
      return route.abort("failed")
    },
  }
}

async function recoveryRead(page: Page, f: ReturnType<typeof fixture>, status: string, trigger: () => Promise<void>) {
  const [response] = await Promise.all([
    page.waitForResponse(r => r.url() === origin + base + "/questions" && f.posts.length > 0),
    trigger(),
  ])
  assert.equal(response.request().method(), "GET")
  if (status === "unavailable") {
    assert.equal(response.status(), 503)
    assert.deepEqual(await response.json(), { error: "questions_unavailable" })
    return
  }
  assert(response.ok())
  assert.deepEqual(await response.json(), { questions: [], extension: {
    id: timeID, turnID, minutes: 15, status,
    activeLimitMs: (status === "granted" ? 55 : 40) * 60_000, wallLimitMs: 90 * 60_000,
  } })
}

async function extensionRecovery(page: Page, f: ReturnType<typeof fixture>, kind: Recovery, time: ReturnType<typeof recoveryFlow>) {
  const decision = kind === "lost-decline" ? "decline" : "grant"
  const recorded = decision === "decline" ? "granted" : "declined"
  await focusGrant(page)
  if (decision === "decline") {
    await page.keyboard.press("Tab")
    assert(await decline(page).evaluate(node => node === document.activeElement && node.matches(":focus-visible")))
  }
  await recoveryRead(page, f, kind === "lost-grant" ? "pending" : recorded, () => page.keyboard.press("Enter"))
  if (kind === "lost-grant") {
    const unconfirmed = "Decision unconfirmed. Check the refreshed time request before trying again."
    await page.getByText(unconfirmed, { exact: true }).waitFor()
    await pendingExtension(page)
    await extensionNotice(page, "lost-pending", unconfirmed)
    time.record()
    await recoveryRead(page, f, recorded, () => page.clock.fastForward(5_001))
  }
  await card(page).getByText(recorded === "granted" ? /Granted 15 more minutes of active time/ : /Declined the 15-minute extension/).waitFor()
  await card(page).getByText(recorded === "granted" ? /55 min active time/ : /40 min active time/).waitFor()
  assert.equal(await card(page).getByRole("button").count(), 0)
  await extensionNotice(page, kind, kind === "conflict"
    ? "This time request or your access changed. Check the current request."
    : `The 15-minute extension was ${recorded}.`)
  assert.deepEqual(f.posts, [origin + base + "/questions/" + timeID])
  assert.deepEqual(f.answers, [{ questionID: timeID, body: { turnID, minutes: 15, decision } }])
}

type FocusPath = "poll" | "refresh" | "retry" | "away"
type FocusFlow = ReturnType<typeof recoveryFlow> & { questionsUnavailable: boolean }

async function keyboardFocus(control: Locator) {
  assert(await control.evaluate(node => node === document.activeElement && node.matches(":focus-visible")))
}

async function tabTo(page: Page, control: Locator) {
  await page.keyboard.press("Tab")
  await keyboardFocus(control)
}

const scopedMessage = "Repository inspection allowed for this turn."
const scopedGrant = { questionID, body: { decision: "allow_repository_inspection", turnID } }

type InspectionRead = FreshCard | "original"

async function inspectionQuestions(page: Page, change?: InspectionRead) {
  const response = await page.waitForResponse(origin + base + "/questions")
  assert.equal(response.request().method(), "GET")
  assert(response.ok())
  const original = { ...inspection, action: "repository_inspection" }
  const expected = {
    original,
    fresh: { ...original, id: nextID },
    successor: { ...original, id: "per_inspection_successor", turnID: successorID },
  }
  assert.deepEqual(await response.json(), { questions: change ? [expected[change]] : [] })
}

async function pollInspection(page: Page, scope: InspectionFlow, change?: InspectionRead) {
  await Promise.all([inspectionQuestions(page, change), pollWork(page, scope)])
  // An unchanged list has no new text to wait for. Check focus across the paint.
  await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
}

async function focusInspection(page: Page) {
  await unselectedInspection(page)
  const once = card(page).getByRole("radio", { name: "Allow once", exact: true })
  await questionsHeading(page).focus()
  await tabTo(page, once)
  assert(!await once.isChecked())
  return once.elementHandle()
}

async function submitInspection(page: Page, scope: InspectionFlow) {
  await tabTo(page, sendDecision(page))
  const [answer, turns] = await Promise.all([
    page.waitForResponse(r => r.request().method() === "POST"),
    page.waitForResponse(origin + base + "/turns"),
    inspectionQuestions(page),
    page.keyboard.press("Enter"),
  ])
  assert.equal(answer.status(), 204)
  assert.deepEqual(await turns.json(), scope.work())
  await page.getByText("No requests are available to answer here.", { exact: true }).waitFor()
  assert.equal(await card(page).count(), 0)
}

function onlyScopedGrant(f: ReturnType<typeof fixture>) {
  assert.deepEqual(f.posts, [origin + base + "/questions/" + questionID])
  assert.deepEqual(f.answers, [scopedGrant])
}

async function freshInspection(page: Page, f: ReturnType<typeof fixture>, scope: InspectionFlow, change: FreshCard) {
  const once = await focusInspection(page)
  await pollInspection(page, scope, change)
  await unselectedInspection(page)
  assert(await once.evaluate(node => node.isConnected && node === document.activeElement && node.matches(":focus-visible")))
  await extensionNotice(page, change + "-unselected")
  onlyScopedGrant(f)
  if (change !== "fresh") return

  await page.keyboard.press("Space")
  assert(await once.isChecked())
  onlyScopedGrant(f)
  await submitInspection(page, scope)
  await extensionNotice(page, "fresh-once", "Allowed once.")
  assert.deepEqual(f.posts, [questionID, nextID].map(id => origin + base + "/questions/" + id))
  assert.deepEqual(f.answers, [scopedGrant, { questionID: nextID, body: { decision: "once", turnID } }])
}

async function scopedInspection(page: Page, f: ReturnType<typeof fixture>, scope: InspectionFlow, change: ScopeChange) {
  await focusInspection(page)
  const heading = await questionsHeading(page).elementHandle()
  await page.keyboard.press("ArrowDown")
  assert(await card(page).getByRole("radio", { name: "Allow repository inspection", exact: true }).isChecked())
  assert.deepEqual(f.posts, [])
  await submitInspection(page, scope)
  await extensionNotice(page, change + "-granted", scopedMessage)
  await pollInspection(page, scope)
  assert(await heading.evaluate(node => node.isConnected))
  await extensionNotice(page, change + "-unchanged", scopedMessage)
  onlyScopedGrant(f)

  const open = page.getByRole("link", { name: "Open in new tab", exact: true })
  await tabTo(page, open)
  const focused = await open.elementHandle()
  scope.advance(change)
  await pollWork(page, scope)
  if (change === "idle") {
    await page.locator(".work-summary-status").getByText("Ready for a request", { exact: true }).waitFor()
    assert.equal(await questionsHeading(page).count(), 0)
    assert.equal(await card(page).count(), 0)
  } else await unselectedInspection(page)
  assert.equal(await heading.evaluate(node => node.isConnected), change === "fresh")
  assert(await focused.evaluate(node => node === document.activeElement))
  await extensionNotice(page, change + "-cleared")
  onlyScopedGrant(f)
  if (change !== "idle") await freshInspection(page, f, scope, change)
}

async function rapidInspection(page: Page, f: ReturnType<typeof fixture>) {
  await unselectedInspection(page)
  const once = await card(page).getByRole("radio", { name: "Allow once", exact: true }).elementHandle()
  const label = choice(page, "Allow repository inspection")
  const radio = label.locator("input")
  const original = await radio.elementHandle()
  // Follow the native tab order without moving focus or waiting for each scroll.
  let reached = false
  for (let step = 0; !reached && step < 60; step++) {
    await page.keyboard.press("Tab")
    reached = await once.evaluate(node => node === document.activeElement && node.matches(":focus-visible"))
  }
  assert(reached, "Tab did not reach Allow once.")
  await page.keyboard.press("ArrowDown")
  assert(await original.evaluate(node => node === document.activeElement && node.matches(":checked:focus-visible")))
  await settledFocus(page, radio, label)
  assert(await original.evaluate(node => node === document.activeElement && node.matches(":checked:focus-visible")))
  assert(await sendDecision(page).isEnabled())
  assert.deepEqual(f.posts, [])
  assert.deepEqual(f.answers, [])
}

async function unsentInspection(page: Page, scope: InspectionFlow) {
  await focusInspection(page)
  await page.keyboard.press("ArrowDown")
  const selected = card(page).getByRole("radio", { name: "Allow repository inspection", exact: true })
  await keyboardFocus(selected)
  assert(await selected.isChecked())
  assert(await sendDecision(page).isEnabled())
  const original = await selected.elementHandle()
  await pollInspection(page, scope, "original")
  assert(await original.evaluate(node => node === document.activeElement && node.matches(":checked:focus-visible")))
  assert(await sendDecision(page).isEnabled())
  return original
}

async function inspectionReplacement(page: Page, f: ReturnType<typeof fixture>, scope: InspectionFlow, away: boolean) {
  const selected = await unsentInspection(page, scope)
  const stage = away ? "link" : "radio"
  const target = away ? page.getByRole("link", { name: "Open in new tab", exact: true }) : questionsHeading(page)
  if (away) {
    await tabTo(page, sendDecision(page))
    await tabTo(page, target)
  }
  const survivor = await target.elementHandle()
  await capture(page, stage + "-unchanged")
  assert.deepEqual(f.posts, [])

  // Only the request ID changes. No decision was sent for the original card.
  scope.advance("fresh")
  await pollInspection(page, scope, "fresh")
  await page.waitForFunction(node => !node.isConnected, selected)
  const checkFocus = async () => {
    await unselectedInspection(page)
    assert(await survivor.evaluate(node => node.isConnected && node === document.activeElement),
      away ? "Replacement moved focus off the open link." : "Replacement did not focus the surviving questions heading.")
    if (away) await keyboardFocus(target)
    else await settledFocus(page, target)
    assert.deepEqual(f.posts, [])
  }
  await checkFocus()
  await pollInspection(page, scope, "fresh")
  await checkFocus()
  await extensionNotice(page, stage + "-replaced")
  if (away) return

  const once = card(page).getByRole("radio", { name: "Allow once", exact: true })
  await tabTo(page, once)
  await unselectedInspection(page)
  await page.keyboard.press("Space")
  assert(await once.isChecked())
  assert.deepEqual(f.posts, [])
  await submitInspection(page, scope)
  await extensionNotice(page, "replacement-once", "Allowed once.")
  assert.deepEqual(f.posts, [origin + base + "/questions/" + nextID])
  assert.deepEqual(f.answers, [{ questionID: nextID, body: { decision: "once", turnID } }])
}

async function pendingFocus(page: Page, f: ReturnType<typeof fixture>, path: FocusPath) {
  await pendingExtension(page)
  await tabTo(page, grant(page))
  await tabTo(page, decline(page))
  const button = await decline(page).elementHandle()
  await recoveryRead(page, f, "pending", () => page.clock.fastForward(5_001))
  assert(await button.evaluate(node => node === document.activeElement))
  await keyboardFocus(decline(page))
  await capture(page, path + "-focused")
  if (path === "poll" && page.viewportSize()?.width === 320) await reenterDecline(page)
}

async function refreshFocus(page: Page, f: ReturnType<typeof fixture>, path: FocusPath) {
  const refresh = page.getByRole("button", { name: "Refresh questions", exact: true })
  await refresh.waitFor()
  await tabTo(page, refresh)
  if (path === "retry") {
    const button = await refresh.elementHandle()
    await recoveryRead(page, f, "unavailable", () => page.clock.fastForward(1_501))
    assert(await button.evaluate(node => node === document.activeElement))
    await keyboardFocus(refresh)
  }
  assert(await refresh.isEnabled())
  await capture(page, path + "-focused")
}

async function reenterDecline(page: Page) {
  const button = await settledFocus(page, decline(page))
  await page.keyboard.press("Shift+Tab")
  await keyboardFocus(grant(page))
  await page.keyboard.press("Shift+Tab")
  await settledFocus(page, page.getByRole("button", { name: "Close conversation", exact: true }))
  await page.keyboard.press("Tab")
  await page.keyboard.press("Tab")
  assert(await button.evaluate(node => node === document.activeElement && node.matches(":focus-visible")))
}

async function settledFocus(page: Page, target: Locator, notice?: Locator) {
  const focused = await target.elementHandle()
  assert(await focused.evaluate(node => node === document.activeElement && node.matches(":focus-visible")))
  const outcome = await notice?.elementHandle()
  const tracker = await page.evaluateHandle(() => {
    const state = { controller: new AbortController(), position: "", frames: 0 }
    const reset = () => { state.frames = 0 }
    for (const event of ["scroll", "scrollend"]) {
      document.addEventListener(event, reset, { capture: true, signal: state.controller.signal })
    }
    return state
  })
  try {
    // Playwright polls on native frames even with the app clock paused. Scrolling can
    // carry a control past the first visible frame. A stationary page emits no scrollend.
    await page.waitForFunction(({ focused, outcome, tracker }) => {
      if (!focused.isConnected || focused !== document.activeElement || !focused.matches(":focus-visible")) {
        throw new Error("Work lost keyboard focus while scrolling.")
      }
      if (outcome && !outcome.isConnected) throw new Error("The companion element disappeared while scrolling.")
      const nodes = outcome ? [focused, outcome] : [focused]
      const boxes = nodes.map(node => ({ node, rect: node.getBoundingClientRect() }))
      const visible = boxes.every(({ node, rect }) => {
        const center = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
        if (!node.contains(center)) return false
        if (!node.matches("input, label")) return rect.top >= 0 && rect.bottom <= innerHeight
        const style = getComputedStyle(node)
        const width = parseFloat(style.outlineWidth)
        if (node.matches("input") && (!node.matches(":checked") || width <= 0)) {
          throw new Error("The selected radio lost its check or focus outline.")
        }
        const edge = Math.max(0, width + parseFloat(style.outlineOffset))
        return rect.top >= edge && rect.bottom <= innerHeight - edge &&
          rect.left >= edge && rect.right <= innerWidth - edge
      })
      const position = JSON.stringify([scrollX, scrollY, ...boxes.map(box => box.rect)])
      if (!visible || position !== tracker.position) tracker.frames = 0
      tracker.position = position
      return visible && ++tracker.frames >= 5
    }, { focused, outcome, tracker })
    return focused
  } finally {
    await tracker.evaluate(state => state.controller.abort())
    await tracker.dispose()
  }
}

async function focusRecovery(page: Page, f: ReturnType<typeof fixture>, path: FocusPath, time: FocusFlow) {
  await focusGrant(page)
  // Hold the browser clock during keyboard checks, including the short first retry.
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000))
  time.questionsUnavailable = path === "refresh" || path === "retry"
  const initial = time.questionsUnavailable ? "unavailable" : "pending"
  await recoveryRead(page, f, initial, () => page.keyboard.press("Enter"))
  const unconfirmed = "Decision unconfirmed. Check the refreshed time request before trying again."
  await page.getByText(unconfirmed, { exact: true }).waitFor()
  await extensionNotice(page, path + "-unconfirmed", unconfirmed)
  if (time.questionsUnavailable) await refreshFocus(page, f, path)
  else await pendingFocus(page, f, path)

  const open = page.getByRole("link", { name: "Open in new tab", exact: true })
  if (path === "away") await tabTo(page, open)
  time.questionsUnavailable = false
  time.record()
  await recoveryRead(page, f, "declined", () => path === "refresh"
    ? page.keyboard.press("Enter")
    : page.clock.fastForward(path === "retry" ? 3_001 : 5_001))
  await card(page).getByText(/Declined the 15-minute extension/).waitFor()
  assert.equal(await page.locator(".work-questions").getByRole("button").count(), 0)
  const target = path === "away" ? open : questionsHeading(page)
  if (path !== "away") await settledFocus(page, target, page.locator(".work-answer-notice"))
  await extensionNotice(page, path + "-resolved", "The 15-minute extension was declined.", target)
  if (path === "away") await keyboardFocus(open)
  else await tabTo(page, open)
  assert.deepEqual(f.posts, [origin + base + "/questions/" + timeID])
  assert.deepEqual(f.answers, [{ questionID: timeID, body: { turnID, minutes: 15, decision: "grant" } }])
}

async function extensionSuccessor(page: Page, f: ReturnType<typeof fixture>, time: ExtensionFlow) {
  const stage = time.late ? "late" : "next"
  await focusGrant(page)
  const first = await questionsHeading(page).elementHandle()
  const [answer] = await Promise.all([
    page.waitForRequest(request => request.method() === "POST" && request.url() === origin + base + "/questions/" + timeID),
    page.keyboard.press("Enter"),
    time.received,
  ])
  if (!time.late) {
    await card(page).getByText(/55 min active time/).waitFor()
    await extensionNotice(page, "granted", "Granted 15 more minutes in the preview.")
  }

  // Same session and duration. Wait for the actual poll and replacement of the first turn's controls.
  time.advance("next")
  await pollWork(page, time)
  await page.waitForFunction(node => !node.isConnected, first)
  await focusGrant(page)
  await page.keyboard.press("Tab")
  const focused = () => decline(page).evaluate(node => node === document.activeElement && node.matches(":focus-visible"))
  assert(await focused())
  await extensionNotice(page, stage + "-pending")
  if (time.late) {
    time.release.resolve()
    const response = await answer.response()
    assert(response && response.ok())
    assert.deepEqual(await response.json(), { status: "granted" })
    await pollWork(page, time)
    await pendingExtension(page)
    assert(await focused())
    await extensionNotice(page, stage + "-released")
  }

  assert.deepEqual(f.posts, [origin + base + "/questions/" + timeID])
  await page.keyboard.press("Enter")
  await card(page).getByText(/Declined the 15-minute extension/).waitFor()
  await extensionNotice(page, stage + "-declined", "Time extension declined.")
  time.advance("idle")
  await pollWork(page, time)
  await page.locator(".work-summary-status").getByText("Ready for a request", { exact: true }).waitFor()
  assert.equal(await card(page).count(), 0)
  await extensionNotice(page, stage + "-idle")
  assert.deepEqual(f.posts, [timeID, successorTimeID].map(id => origin + base + "/questions/" + id))
  assert.deepEqual(f.answers, [
    { questionID: timeID, body: { turnID, minutes: 15, decision: "grant" } },
    { questionID: successorTimeID, body: { turnID: successorID, minutes: 15, decision: "decline" } },
  ])
}

if (screenshots) await mkdir(screenshots, { recursive: true })
const browser = await chromium.launch(
  process.env.SMOKE_CHROMIUM_PATH ? { executablePath: process.env.SMOKE_CHROMIUM_PATH } : undefined,
)
try {
  await scenario(browser, {
    name: "Work shows a pending preview and reads the granted limit after reload",
    time: extensionFlow(), width: 320,
    async check(page, f) {
      await page.getByText(/40 min active time, 90 min total elapsed time/).waitFor()
      await page.getByText(/won’t stop automatically/).waitFor()
      await page.getByRole("button", { name: "Decline extension" }).waitFor()
      assert.deepEqual(f.posts, [])
      await page.getByRole("button", { name: "Grant 15 minutes" }).click()
      await page.getByText(/55 min active time/).waitFor()
      await page.reload()
      await page.getByText(/Granted 15 more minutes of active time/).waitFor()
      assert.equal(await card(page).getByRole("button").count(), 0)
      assert.deepEqual(f.answers, [{ questionID: timeID, body: { turnID, minutes: 15, decision: "grant" } }])
    },
  })
  await scenario(browser, {
    name: "exact scoped choices survive reconnect and send turn-checked answer",
    answerStatus: 204, answerJson: undefined, check: exactChoicesSurviveReconnect,
  })
  await scenario(browser, {
    name: "stale (expired) answer surfaces notice and reconciles",
    answerStatus: 409, answerJson: { error: "not_pending" }, check: staleAnswerSurfaces,
  })
  for (const width of [320, 1280]) {
    await scenario(browser, {
      name: `Allow once leaves the next identical inspection pending across reload at ${width}px`,
      width, repeat: true, answerStatus: 204, answerJson: undefined, check: allowOnce,
    })
    for (const late of [false, true]) {
      const time = extensionFlow(late)
      await scenario(browser, {
        name: `Work scopes ${late ? "late" : "confirmed"} extension feedback to its turn at ${width}px`,
        width, height: width === 320 ? 568 : 800, time,
        check: (page, f) => extensionSuccessor(page, f, time),
      })
    }
    for (const kind of ["conflict", "lost-grant", "lost-decline"] as const) {
      const time = recoveryFlow(kind)
      await scenario(browser, {
        name: `Work checks the recorded extension after ${kind} at ${width}px`,
        width, height: width === 320 ? 568 : 800, time,
        check: (page, f) => extensionRecovery(page, f, kind, time),
      })
    }
    for (const path of ["poll", "refresh", "retry", "away"] as const) {
      const time = { ...recoveryFlow("lost-grant"), questionsUnavailable: false }
      await scenario(browser, {
        name: `Work preserves keyboard focus through extension recovery (${path}) at ${width}px`,
        width, height: width === 320 ? 568 : 800, time,
        check: (page, f) => focusRecovery(page, f, path, time),
      })
    }
    for (const change of ["successor", "idle", "fresh"] as const) {
      const scope = inspectionFlow()
      await scenario(browser, {
        name: `Work clears the scoped inspection confirmation on ${change} at ${width}px`,
        width, height: width === 320 ? 568 : 800, scope, answerStatus: 204,
        check: (page, f) => scopedInspection(page, f, scope, change),
      })
    }
    for (const away of [false, true]) {
      const scope = inspectionFlow()
      await scenario(browser, {
        name: `Work preserves ${away ? "link" : "inspection"} focus across request replacement at ${width}px`,
        width, height: width === 320 ? 568 : 800, scope, answerStatus: 204,
        check: (page, f) => inspectionReplacement(page, f, scope, away),
      })
    }
    await scenario(browser, {
      name: `Work keeps the inspection choice visible after rapid keyboard navigation at ${width}px`,
      width, height: width === 320 ? 568 : 800, scope: inspectionFlow(), nativeClock: true,
      check: rapidInspection,
    })
  }
} finally {
  await browser.close()
}
console.log("PASS smoke-work-inspection (browser-local grade: real Chromium + built bundle, intercepted synthetic API)")
