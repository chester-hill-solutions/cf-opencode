import assert from "node:assert/strict"
import { mkdir } from "node:fs/promises"
import { resolve } from "node:path"
import { chromium, type Browser, type Page, type Route } from "playwright"
import { admittedRequest, recentCreator, verifyRecentRequests } from "./smoke-recent-requests"
import { verifyInterruptedReply } from "./smoke-work-missing"
import { TURN_KEY_WINDOW_MS } from "../src/turn-policy"
import { workSubmissionScope } from "../web/workspace/work-submissions"
import { workTurnPath } from "../src/work-turn-link"

// Run after building the UI. All page requests are intercepted in a fresh browser context.
const publicDirectory = resolve(import.meta.dir, "../public")
const screenshots = Bun.env.WORK_SUBMIT_SCREENSHOTS
const origin = "https://workspace.invalid"
const csrf = "synthetic-work-submit-csrf"
const agent = { tenantID: "fixture", agentID: "primary", name: "Primary", role: "owner", personal: true, slack: false }
const session = { user: recentCreator, session: { id: "browser" },
  csrfToken: csrf, agents: [agent], binding: agent, agentScope: "initial" }
const prompt = "Retain the receipt for this synthetic Work request."
const date = "2026-11-24"
const overview = { date, costUSD: 0, reservedUSD: 0, admittedUSD: 0, budgetUSD: 1 }
const emptyWork = {
  phase: "idle", activeTurnID: null, queueDepth: 0, settlementBlocked: false,
  checkpointAt: null, sessionID: null, slackConnected: false, pendingApprovals: 0, turns: [],
}

type Reply = "index" | "unavailable" | "limited" | "legacy" | "missing" | "drop" | "conflict" | "expired" | "admitting" | "unknown"
interface SubmitCall {
  conversation: string
  text: string
  idempotencyKey: string
}

function turn(id: string, state = "completed") {
  return {
    id, state, acceptedAt: date,
    accounting: { state: "settled" },
    cancellation: { requested: false, observedStop: false, settled: false },
  }
}

const refusals = new Map<Reply, { status: number; json: object }>([
  ["index", { status: 503, json: { error: "request_index_unavailable" } }],
  ["limited", { status: 429, json: { error: "Too many requests" } }],
  ["legacy", { status: 409, json: { ok: false, error: "idempotency_conflict" } }],
  ["missing", { status: 410, json: { ok: false, error: "submission_key_missing", disposition: "missing" } }],
  ["conflict", { status: 409, json: { error: "idempotency_conflict", turnID: "conflicting-turn" } }],
  ["expired", { status: 410, json: { error: "turn_expired" } }],
  ["admitting", { status: 409, json: { error: "admission_in_progress" } }],
])

function submissionFixture(replies: Reply[]) {
  const calls: SubmitCall[] = []
  const counts = { dispatch: 0, lookup: 0 }
  const auth = { signedIn: true, sessionID: "browser", revoked: false }
  const denied: string[] = []
  const gate = { pauseLookup: false, release: Promise.withResolvers<void>() }
  const receipts = new Map<string, string>()
  const admissions = new Map<string, Awaited<ReturnType<typeof admittedRequest>>>()
  const unknown = new Set<string>()

  async function admit(key: string, call: SubmitCall) {
    const id = `fixture-turn-${receipts.size + 1}`
    receipts.set(key, id)
    admissions.set(id, await admittedRequest(call.idempotencyKey, call.conversation, call.text))
    return id
  }

  async function submit(route: Route, conversation: string, replay: boolean) {
    const body = route.request().postDataJSON() as Omit<SubmitCall, "conversation">
    assert.equal(route.request().method(), "POST")
    counts[replay ? "lookup" : "dispatch"]++
    const call = { conversation, text: body.text, idempotencyKey: body.idempotencyKey }
    calls.push(call)
    const key = JSON.stringify([conversation, body.idempotencyKey])
    const prior = receipts.get(key)
    assert.equal(replay, Boolean(prior), "Retries must use /messages/replay and new work must use /messages")
    if (gate.pauseLookup) await gate.release.promise
    const reply = replies.shift()
    const refusal = reply ? refusals.get(reply) : undefined
    if (refusal) return route.fulfill(refusal)

    const id = prior ?? await admit(key, call)
    if (reply === "drop") return route.abort("failed")
    if (reply === "unavailable") return route.fulfill({ status: 503, json: { error: "temporarily_unavailable" } })
    if (reply === "unknown") {
      unknown.add(id)
      return route.fulfill({
        status: 502, json: { error: "prompt dispatch outcome is unknown; reservation retained", turn: turn(id, "unknown") },
      })
    }
    return route.fulfill({ status: prior ? 200 : 202, json: { replayed: Boolean(prior), turn: turn(id) } })
  }

  function readTurn(route: Route, id: string) {
    return route.fulfill({ json: { turn: turn(id, unknown.has(id) ? "unknown" : "completed") } })
  }

  function account(route: Route, path: string) {
    if (path === "/api/auth/config") return route.fulfill({ json: { slack: false, signup: true } })
    if (path === "/api/auth/sign-in/email") {
      assert.equal(route.request().method(), "POST")
      const body = route.request().postDataJSON()
      auth.signedIn = body.email === session.user.email && body.password === "fixture-password"
      auth.sessionID = "fresh-session"
      return route.fulfill({ status: auth.signedIn ? 200 : 401, json: {} })
    }
    if (path === "/api/session") {
      if (!auth.signedIn) return route.fulfill({ status: 401, json: {} })
      return route.fulfill({ json: { ...session, session: { id: auth.sessionID }, agents: auth.revoked ? [] : [agent] } })
    }
  }

  function authenticate(route: Route, path: string) {
    const headers = route.request().headers()
    assert(!headers.authorization)
    const response = account(route, path)
    if (response) return response
    if (!auth.signedIn || auth.revoked) {
      denied.push(path)
      return route.fulfill({ status: auth.revoked ? 403 : 401, json: {} })
    }
    if (route.request().method() === "POST") {
      assert.equal(headers["x-aboiteau-session-id"], auth.sessionID)
      assert.equal(headers["x-csrf-token"], csrf)
      assert.equal(headers["x-aboiteau-agent-scope"], session.agentScope)
    }
    const fixture = endpoints.get(path)
    if (fixture) return route.fulfill({ json: fixture })
    return conversationRoute(route, path)
  }

  const endpoints = new Map<string, object>([
    ["/api/work-run-transfers/results", { results: [] }],
    ["/api/agent/preferences", { workspaceRepo: "", workspaceBranch: "main" }],
    ["/api/usage", overview],
    ["/api/conversations", { conversations: [] }],
  ])

  function conversationRoute(route: Route, path: string) {
    if (path.endsWith("/events")) return route.fulfill({ status: 204 })
    if (path.endsWith("/reply")) return route.fulfill({ json: { available: false, replay: "none", reply: "" } })
    if (path.endsWith("/workspace/repository")) return route.fulfill({ json: { workspaceRepository: null } })
    const conversation = /^\/api\/conversations\/([^/]+)\/messages(?:\/replay)?$/.exec(path)?.[1]
    if (conversation) return submit(route, decodeURIComponent(conversation), path.endsWith("/replay"))
    if (path.endsWith("/turns")) return route.fulfill({ json: emptyWork })
    const id = /\/turns\/([^/]+)$/.exec(path)?.[1]
    if (id) return readTurn(route, decodeURIComponent(id))
    return route.fulfill({ status: 404, json: { error: "fixture endpoint unavailable" } })
  }

  function intercept(route: Route) {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    if (url.pathname.startsWith("/api/")) return authenticate(route, url.pathname)
    const path = url.pathname === "/workspace/" ? "/workspace/index.html" : url.pathname
    return route.fulfill({ path: resolve(publicDirectory, "." + path) })
  }

  return { calls, receipts, intercept, auth, counts, denied, gate, admissions }
}

type Fixture = ReturnType<typeof submissionFixture>

const composer = (page: Page) => page.getByRole("textbox", { name: "Request (required)" })

const action = (page: Page, name: string) => page.getByRole("button", { name, exact: true })

async function submit(page: Page, text: string, name = "Send request") {
  await composer(page).fill(text)
  await action(page, name).click()
}

async function capture(page: Page, label: string) {
  const width = page.viewportSize()?.width
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), label + " overflow at " + width)
  if (screenshots) await page.screenshot({ path: resolve(screenshots, `work-${label}-${width}.png`), fullPage: true })
}

async function signIn(page: Page, password = "fixture-password") {
  await page.getByLabel("Email", { exact: true }).fill(session.user.email)
  await page.getByLabel("Password", { exact: true }).fill(password)
  await action(page, "Sign in").click()
}

async function dropped(page: Page) {
  await submit(page, prompt)
  await page.getByText(/Your request may already be running/i).waitFor()
  await page.getByRole("textbox", { name: "Request (required)", description: /may already be running/i }).waitFor()
  assert(await page.getByText(/Couldn.t reach Aboiteau/i).isHidden())
  await action(page, "Check receipt").waitFor()
}

function selectedTurn(page: Page, id: string) {
  return page.getByRole("listitem", { name: "Selected run turn" }).filter({ has: page.getByText(id, { exact: true }) })
}

function firstCall(fixture: Fixture) {
  const first = fixture.calls[0]
  assert(first, "The synthetic endpoint did not receive the first submission.")
  assert.match(first.conversation, /^tenant:fixture:agent:primary:work-/)
  assert.match(first.idempotencyKey, /^[0-9a-f-]{36}$/)
  assert.equal(first.text, prompt)
  return first
}

async function scenario(name: string, replies: Reply[], check: (page: Page, fixture: Fixture) => Promise<void>, width = 1280) {
  const context = await browser.newContext({ serviceWorkers: "block", viewport: { width, height: width < 800 ? 680 : 830 }, hasTouch: width < 800 })
  try {
    const page = await context.newPage()
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    page.setDefaultTimeout(15_000)
    const fixture = submissionFixture(replies)
    await page.route("**/*", fixture.intercept)
    await page.goto(`${origin}/workspace/`)
    await page.getByRole("button", { name: "New conversation", exact: true }).click()
    await check(page, fixture)
    assert.deepEqual(errors, [], "Unexpected exceptions in the Work page.")
    console.log(`PASS ${name}`, fixture.counts)
  } finally {
    await context.close()
  }
}

async function samePanel(page: Page, fixture: Fixture) {
  await dropped(page)
  const first = firstCall(fixture)
  await capture(page, "lost-ack")
  await page.getByRole("link", { name: "View recent activity" }).click()
  await page.getByRole("heading", { name: "Recent turns" }).waitFor()
  assert.equal(new URL(page.url()).hash, "#work-recent-turns")
  await page.locator("#work-recent-turns:focus").waitFor()
  assert(await page.getByText("No turns recorded yet.").isHidden())
  await composer(page).press("Enter")
  assert.deepEqual(fixture.counts, { dispatch: 1, lookup: 0 })
  fixture.gate.pauseLookup = true
  await submit(page, `  ${prompt}  `, "Check receipt")
  try {
    await action(page, "Checking…").waitFor()
    assert(await action(page, "Send as new").isDisabled())
  } finally {
    fixture.gate.release.resolve()
  }
  await selectedTurn(page, "fixture-turn-1").waitFor()
  assert.deepEqual(fixture.calls, [first, first], "The same normalized request should reuse the same key.")
  assert.equal(fixture.receipts.size, 1)

  await submit(page, prompt)
  await selectedTurn(page, "fixture-turn-2").waitFor()
  assert.deepEqual(fixture.counts, { dispatch: 2, lookup: 1 })
  assert.notEqual(fixture.calls[2]?.idempotencyKey, first.idempotencyKey)
  assert.equal(fixture.calls[2]?.conversation, first.conversation)
  assert.equal(fixture.receipts.size, 2, "An intentional identical request should receive a fresh receipt.")
}

async function recentRequests(page: Page, fixture: Fixture) {
  await dropped(page)
  const accepted = fixture.admissions.get("fixture-turn-1")
  assert(accepted)
  await verifyRecentRequests(page, {
    agent, user: session.user, sessionID: fixture.auth.sessionID, scope: session.agentScope,
  }, accepted, composer(page))
  assert.deepEqual(fixture.counts, { dispatch: 1, lookup: 0 })
  assert.equal(fixture.receipts.size, 1)
  await action(page, "Check receipt").click()
  await selectedTurn(page, "fixture-turn-1").waitFor()
  assert.deepEqual(fixture.counts, { dispatch: 1, lookup: 1 })
  assert.equal(fixture.calls[1]?.idempotencyKey, accepted.key)
}

async function afterReload(page: Page, fixture: Fixture) {
  await dropped(page)
  const first = firstCall(fixture)
  const storage = await page.evaluate(() => JSON.stringify(Object.entries(sessionStorage)))
  assert(storage.includes(first.conversation) && storage.includes(first.idempotencyKey), "Recovery identity was not persisted.")
  assert(!storage.includes(prompt), "The raw request was persisted.")
  assert(!storage.includes(csrf), "The CSRF token was persisted with recovery metadata.")

  fixture.auth.signedIn = false
  await page.reload()
  await page.getByLabel("Email", { exact: true }).waitFor()
  assert.equal(await page.getByText(first.conversation, { exact: true }).count(), 0)
  await signIn(page)
  const panel = page.getByRole("region", { name: "Conversation", exact: true })
  await panel.getByText("Workspace inspection and diagnostics").press("Enter")
  await panel.getByText(first.conversation, { exact: true }).waitFor()
  await action(page, "Check receipt").waitFor()
  assert.equal(fixture.calls.length, 1, "Reload must only read, even for an unpublished conversation.")
  assert.equal(await composer(page).inputValue(), "")

  await capture(page, "restored")
  await submit(page, "This changed text must never replay.", "Check receipt")
  await page.getByRole("alert").filter({ hasText: /same request text/i }).waitFor()
  assert.deepEqual(fixture.counts, { dispatch: 1, lookup: 0 })
  await capture(page, "changed-input")
  await page.getByText("Add work order details (optional)").click()
  const details = page.getByLabel("Acceptance criteria")
  await details.fill("Changed criteria")
  await submit(page, prompt, "Check receipt")
  await page.getByRole("alert").filter({ hasText: /same request text/i }).waitFor()
  assert.deepEqual(fixture.counts, { dispatch: 1, lookup: 0 })
  await details.fill("")
  await submit(page, prompt, "Check receipt")
  await selectedTurn(page, "fixture-turn-1").waitFor()
  assert.deepEqual(fixture.calls, [first, first])
  assert.equal(fixture.receipts.size, 1)
}

async function revoked(page: Page, fixture: Fixture) {
  await dropped(page)
  const first = firstCall(fixture)
  fixture.auth.revoked = true
  await page.reload()
  await page.getByText("Workspace access unavailable").waitFor()
  assert.equal(await page.getByText(first.conversation, { exact: true }).count(), 0)
  assert(await action(page, "Check receipt").isHidden())
  assert(!fixture.denied.some(path => path.startsWith("/api/conversations")))
  assert.deepEqual(fixture.counts, { dispatch: 1, lookup: 0 })
}

async function terminalRefusal(page: Page, fixture: Fixture, message: RegExp) {
  await dropped(page)
  const first = firstCall(fixture)
  await submit(page, prompt, "Check receipt")
  await page.getByText(message).last().waitFor()
  assert.deepEqual(fixture.calls, [first, first])
  assert(await action(page, "Check receipt").isHidden() || await action(page, "Check receipt").isDisabled())

  await composer(page).press("Enter")
  await composer(page).fill(prompt)
  page.once("dialog", dialog => dialog.dismiss())
  await action(page, "Send as new").click()
  assert.deepEqual(fixture.counts, { dispatch: 1, lookup: 1 })
  page.once("dialog", dialog => dialog.accept())
  await action(page, "Send as new").click()
  await selectedTurn(page, "fixture-turn-2").waitFor()
  assert.deepEqual(fixture.counts, { dispatch: 2, lookup: 1 })
  assert.notEqual(fixture.calls[2]?.idempotencyKey, first.idempotencyKey)
  assert.equal(fixture.receipts.size, 2)
}

async function indexRefusal(page: Page, fixture: Fixture) {
  await submit(page, prompt)
  await page.getByRole("alert").filter({ hasText: "Request not sent. Recent requests are unavailable." }).waitFor()
  const first = firstCall(fixture)
  assert.equal(await composer(page).inputValue(), prompt)
  assert(await action(page, "Check receipt").isHidden())
  assert(await action(page, "Send as new").isHidden())
  assert(await page.getByText(/may already be running/i).isHidden())
  assert(!await page.evaluate(key => JSON.stringify(sessionStorage).includes(key), first.idempotencyKey))
  assert.deepEqual(fixture.counts, { dispatch: 1, lookup: 0 })
  assert.equal(fixture.receipts.size, 0)
  await action(page, "Send request").click()
  await selectedTurn(page, "fixture-turn-1").waitFor()
  assert.deepEqual(fixture.counts, { dispatch: 2, lookup: 0 })
  assert.notEqual(fixture.calls[1]?.idempotencyKey, first.idempotencyKey)
  assert.equal(fixture.receipts.size, 1)
}

async function ambiguousServiceError(page: Page, fixture: Fixture) {
  await dropped(page)
  const first = firstCall(fixture)
  assert.deepEqual(fixture.counts, { dispatch: 1, lookup: 0 })
  await action(page, "Check receipt").click()
  await selectedTurn(page, "fixture-turn-1").waitFor()
  assert.deepEqual(fixture.calls, [first, first])
  assert.deepEqual(fixture.counts, { dispatch: 1, lookup: 1 })
  assert.equal(fixture.receipts.size, 1)
}

async function refusedReplacement(page: Page, fixture: Fixture, reason = /new request was refused/) {
  await dropped(page)
  const first = firstCall(fixture)
  page.once("dialog", dialog => dialog.accept())
  await submit(page, "A separate synthetic request.", "Send as new")
  await page.getByRole("alert").filter({ hasText: reason }).waitFor()
  await action(page, "Check receipt").waitFor()
  assert.deepEqual(fixture.counts, { dispatch: 2, lookup: 0 })
  assert.notEqual(fixture.calls[1]?.idempotencyKey, first.idempotencyKey)
  assert.equal(fixture.receipts.size, 1)
  await page.reload()
  await submit(page, prompt, "Check receipt")
  await selectedTurn(page, "fixture-turn-1").waitFor()
  assert.deepEqual(fixture.calls[2], first)
  assert.deepEqual(fixture.counts, { dispatch: 2, lookup: 1 })
  assert.equal(fixture.receipts.size, 1)
}

async function retryLookup(page: Page, fixture: Fixture, reason: RegExp) {
  await dropped(page)
  const first = firstCall(fixture)
  await submit(page, prompt, "Check receipt")
  await page.getByRole("alert").filter({ hasText: reason }).waitFor()
  assert.deepEqual(fixture.counts, { dispatch: 1, lookup: 1 })
  await submit(page, prompt, "Check receipt")
  await selectedTurn(page, "fixture-turn-1").waitFor()
  assert.deepEqual(fixture.calls, [first, first, first])
  assert.deepEqual(fixture.counts, { dispatch: 1, lookup: 2 })
  assert.equal(fixture.receipts.size, 1)
}

async function knownUnknown(page: Page, fixture: Fixture) {
  await submit(page, prompt)
  await page.getByText(/dispatch is unconfirmed/i).waitFor()
  const selected = selectedTurn(page, "fixture-turn-1")
  await selected.waitFor()
  assert(await action(page, "Check receipt").isHidden())
  await page.reload()
  await selected.waitFor()
  assert.equal(fixture.calls.length, 1, "A known receipt should reopen by turn ID without sending again.")
}

async function localExpiry(page: Page, fixture: Fixture) {
  const startedAt = Date.now()
  await page.clock.setFixedTime(startedAt)
  await dropped(page)
  const first = firstCall(fixture)
  await page.clock.setFixedTime(startedAt + TURN_KEY_WINDOW_MS)
  const retry = action(page, "Check receipt")
  if (await retry.isVisible()) await retry.click()
  await page.getByText(/receipt lookup window has expired/i).last().waitFor()
  assert.deepEqual(fixture.calls, [first])

  await page.reload()
  await action(page, "Send as new").waitFor()
  assert(await action(page, "Check receipt").isHidden() || await action(page, "Check receipt").isDisabled())
  assert.deepEqual(fixture.calls, [first])
}

const bucket = await workSubmissionScope(session.user.id) + ".requests.tenant:fixture:agent:primary:"
const damageCases = ["broken JSON", "invalid row", "mixed", "full", "read denied", "write denied"] as const
type Damage = typeof damageCases[number]

async function seedCache(page: Page, bucket: string, damage: Damage) {
  await page.evaluate(({ bucket, damage }) => {
    if (damage === "read denied" || damage === "write denied") {
      const method = damage === "read denied" ? "getItem" : "setItem"
      const original = Storage.prototype[method]
      Object.defineProperty(Storage.prototype, method, { value(this: Storage, key: string, ...args: string[]) {
        if (this === sessionStorage && key === bucket) throw new DOMException("Storage denied", "SecurityError")
        return Reflect.apply(original, this, [key, ...args])
      } })
      return
    }
    const pending = () => ({
      kind: "pending", key: crypto.randomUUID(), conversation: "tenant:fixture:agent:primary:work-" + crypto.randomUUID(),
      fingerprint: "0".repeat(64), startedAt: Date.now(),
    })
    const samples = {
      "broken JSON": "{", "invalid row": "[{}]",
      mixed: JSON.stringify([{}, { ...pending(), unexpected: "drop this data" }, null]),
      full: JSON.stringify(Array.from({ length: 20 }, pending)),
    }
    sessionStorage.setItem(bucket, samples[damage])
  }, { bucket, damage })
}

async function cacheRecovery(page: Page, fixture: Fixture, damage: Damage) {
  await seedCache(page, bucket, damage)
  await dropped(page)
  const first = firstCall(fixture)
  const temporary = damage.endsWith("denied") || damage === "full"
  if (temporary) await page.getByText(/Keep this page open/i).first().waitFor()
  if (damage === "write denied") await capture(page, "temporary")
  if (!temporary) {
    await page.reload()
    await action(page, "Check receipt").waitFor()
    assert.equal(await composer(page).inputValue(), "")
  }
  assert.deepEqual(fixture.counts, { dispatch: 1, lookup: 0 })
  await submit(page, prompt, "Check receipt")
  await selectedTurn(page, "fixture-turn-1").waitFor()
  assert.deepEqual(fixture.calls, [first, first])
  assert.deepEqual(fixture.counts, { dispatch: 1, lookup: 1 })
  assert.equal(fixture.receipts.size, 1)
  if (damage.endsWith("denied")) return
  const saved = await page.evaluate(key => JSON.parse(sessionStorage.getItem(key) || "[]"), bucket)
  const retained = damage === "full" ? 20 : damage === "mixed" ? 1 : 0
  assert.equal(saved.filter((entry: { kind: string }) => entry.kind === "pending").length, retained)
  assert.equal(saved.length, retained + Number(!temporary))
  assert(!JSON.stringify(saved).includes("drop this data"))
}

async function restoredCache(page: Page, fixture: Fixture) {
  // The page has no readable baseline until after this request loses its ACK.
  const restore = await page.evaluateHandle(bucket => {
    const getItem = Storage.prototype.getItem
    Storage.prototype.getItem = function (key) {
      if (this === sessionStorage && key === bucket) throw new DOMException("Storage denied", "SecurityError")
      return getItem.call(this, key)
    }
    return (conversation: string) => {
      const older = { conversation, kind: "receipt", key: crypto.randomUUID(), startedAt: 1, turnID: "old-turn" }
      sessionStorage.setItem(bucket, JSON.stringify([older]))
      Storage.prototype.getItem = getItem
    }
  }, bucket)
  await dropped(page)
  const first = firstCall(fixture)
  await page.getByText(/Keep this page open/i).first().waitFor()
  await restore.evaluate((resume, conversation) => resume(conversation), first.conversation)
  await submit(page, prompt, "Check receipt")
  await selectedTurn(page, "fixture-turn-1").waitFor()
  await page.reload()
  await selectedTurn(page, "fixture-turn-1").waitFor()
  assert.deepEqual(fixture.calls, [first, first])
  assert.deepEqual(fixture.counts, { dispatch: 1, lookup: 1 })
}

async function staleCache(page: Page, fixture: Fixture) {
  await dropped(page)
  await page.evaluate(key => {
    const [entry] = JSON.parse(sessionStorage.getItem(key) || "[]")
    sessionStorage.setItem(key, JSON.stringify([{ ...entry, key: crypto.randomUUID() }]))
  }, bucket)
  await submit(page, prompt, "Check receipt")
  await page.getByText(/This request changed/i).waitFor()
  assert.deepEqual(fixture.counts, { dispatch: 1, lookup: 0 })
}

async function observeReplies(page: Page, base: string, responses: Map<string, object>) {
  const reads: string[] = []
  await page.route(origin + "/api/**", route => {
    const request = route.request()
    assert.equal(request.method(), "GET", "Inspecting a failed turn must never submit work")
    const path = new URL(request.url()).pathname
    if (!path.startsWith(base + "/")) return route.fallback()
    const suffix = path.slice(base.length)
    if (suffix.endsWith("/reply") || suffix === "/events") reads.push(suffix)
    const json = responses.get(suffix)
    if (!json) return route.fallback()
    const headers = request.headers()
    assert(!headers.authorization)
    assert.equal(headers["x-aboiteau-session-id"], session.session.id)
    assert.equal(headers["x-aboiteau-agent-scope"], session.agentScope)
    return route.fulfill({ json })
  })
  return reads
}

async function abandonedReply(page: Page, fixture: Fixture) {
  const conversation = "tenant:fixture:agent:primary:work-" + crypto.randomUUID()
  const base = "/api/conversations/" + encodeURIComponent(conversation)
  const sessionID = "started-session"
  const held = { ...turn("started", "failed"), sessionID, startedAt: date, queuePosition: null, accounting: { state: "held" } }
  const closed = { ...held, failureReason: "operator_abandoned", accounting: { state: "unknown" },
    cancellation: { requested: true, observedStop: false, settled: true } }
  const partial = { ...closed, id: "partial" }
  const text = "The first check started."
  const path = "/turns/started/reply"
  const responses = new Map<string, object>([
    ["/turns", { ...emptyWork, sessionID, phase: "settling", activeTurnID: held.id, turns: [held, partial],
      lastProgress: { turnID: held.id, kind: "failed_unsettled", observedAt: null } }],
    [path, { available: false, replay: "expired", reply: "" }],
    ["/turns/partial/reply", { available: true, replay: "retained", reply: text }],
    ["/questions", { questions: [] }],
  ])
  const reads = await observeReplies(page, base, responses)
  await page.goto(origin + workTurnPath(conversation, held.id))
  const row = page.getByRole("listitem", { name: "Selected run turn" })
  const unavailable = row.getByText("No reply is currently retained.", { exact: true })
  await unavailable.waitFor()
  assert(await row.getByText("Usage hold active").isVisible())
  assert.doesNotMatch(await row.innerText(), /operator|Cost unknown/i)
  assert.deepEqual(reads, [path])
  const next = { ...held, id: "next-b", state: "running" }
  responses.set("/turns", { ...emptyWork, sessionID, phase: "running", activeTurnID: next.id, turns: [next, closed, partial],
    lastProgress: { turnID: next.id, kind: "running", observedAt: null } })
  await row.getByText("Usage hold active").waitFor({ state: "detached" })
  for (const label of ["abandoned", "abandoned-reload"]) {
    if (label === "abandoned-reload") await page.reload()
    await unavailable.waitFor()
    const previous = page.locator(".work-turn").filter({ has: page.getByText(partial.id, { exact: true }) })
    await previous.getByText("Read reply", { exact: true }).press("Enter")
    await previous.getByText(text, { exact: true }).waitFor()
    await capture(page, label)
    const running = page.locator(".work-turn").filter({ has: page.getByText(next.id, { exact: true }) })
    assert.equal(await action(page, "Stop turn").count(), 1)
    assert(await running.getByRole("button", { name: "Stop turn", exact: true }).isVisible())
    assert(await running.getByText("Usage hold active").isVisible())
    assert.doesNotMatch(await running.innerText(), /operator|Cost unknown|Interruption|Resume work|Reservation closed|No reply/i)
    for (const item of [row, previous]) {
      const body = await item.innerText()
      assert.match(body, /\boperator\b/i)
      assert.match(body, /Reservation closed\. Cost unknown\. Interruption unconfirmed\./)
      assert.doesNotMatch(body, /interruption confirmed|Stop confirmed|Usage settled|billed|Resume work|operator_abandoned|No reply was recorded/i)
    }
    assert.equal(await previous.locator(".work-reply .chat-message").innerText(), text)
    assert.equal(await row.getByText(text).count(), 0)
  }
  const refresh = row.getByRole("button", { name: "Refresh reply" })
  await Promise.all([page.waitForResponse(origin + base + path), refresh.press("Enter")])
  assert(await refresh.evaluate(node => node === document.activeElement))
  assert.deepEqual(reads, [path, path, "/turns/partial/reply", path, "/turns/partial/reply", path])
  assert.deepEqual(fixture.counts, { dispatch: 0, lookup: 0 })
}

async function settlingReply(page: Page, fixture: Fixture) {
  const conversation = "tenant:fixture:agent:primary:work-" + crypto.randomUUID()
  const sessionID = "session-shared"
  const failed = { ...turn("failed-a", "failed"), sessionID, queuePosition: null }
  const next = { ...turn("next-b", "queued"), queuePosition: 1 }
  const replyPath = "/turns/failed-a/reply"
  const responses = new Map<string, object>([
    ["/turns", { ...emptyWork, sessionID, phase: "settling", activeTurnID: failed.id, queueDepth: 1,
      turns: [next, { ...failed, accounting: { state: "held" } }] }],
    [replyPath, { available: false, replay: "expired", reply: "" }],
    ["/questions", { questions: [] }],
  ])
  const reads = await observeReplies(page, "/api/conversations/" + encodeURIComponent(conversation), responses)
  await page.goto(origin + workTurnPath(conversation, failed.id))
  const row = page.getByRole("listitem", { name: "Selected run turn" })
  await row.getByText("No reply is currently retained.", { exact: true }).waitFor()
  assert(await row.getByText("Usage hold active").isVisible())
  assert.equal(await row.locator(".connection-note").count(), 0)
  await row.getByText("Read reply", { exact: true }).focus()
  await page.keyboard.press("Tab")
  const refresh = row.getByRole("button", { name: "Refresh reply" })
  const focused = await refresh.evaluateHandle(node => {
    const record = { node, blurred: false }
    node.addEventListener("blur", () => { record.blurred = true }, { once: true })
    return record
  })
  assert(await refresh.evaluate(node => node === document.activeElement && node.matches(":focus-visible")))
  await capture(page, "reply-held")
  assert.deepEqual(reads, [replyPath])

  // Leave the disclosure open and let Work's regular status poll observe settlement.
  responses.set("/turns", { ...emptyWork, sessionID, phase: "running", activeTurnID: next.id,
    turns: [{ ...next, sessionID, state: "running", queuePosition: null }, { ...failed, failureReason: "execution_failed" }] })
  responses.set(replyPath, { available: false, replay: "none", reply: "" })
  await row.getByText("The run ended with an error.", { exact: true }).waitFor()
  try {
    await row.getByText("No reply was recorded.", { exact: true }).waitFor()
  } finally {
    console.log("Work reply after settlement", reads, await row.innerText())
    await capture(page, "reply-settled")
  }
  assert(await focused.evaluate(({ node, blurred }) => !blurred && node === document.activeElement && node.matches(":focus-visible")))
  await focused.dispose()
  assert.deepEqual(reads, [replyPath, replyPath])
  assert.deepEqual(fixture.counts, { dispatch: 0, lookup: 0 })
}

async function failedReplies(page: Page, fixture: Fixture) {
  const conversation = "tenant:fixture:agent:primary:work-" + crypto.randomUUID()
  const base = "/api/conversations/" + encodeURIComponent(conversation)
  const sessionID = "session-shared"
  const listed = (id: string, state: string) => ({ ...turn(id, state), sessionID, queuePosition: null })
  const failed = { ...listed("failed-a", "failed"), failureReason: "execution_failed" }
  const turns = [
    listed("running-b", "running"), failed, { ...failed, id: "partial-c" },
    { ...listed("timeout", "failed"), failureReason: "turn_timed_out" },
    listed("expired", "completed"), listed("legacy", "failed"), listed("uncertain", "unknown"),
  ]
  const none = { available: false, replay: "none", reply: "" }
  const partial = "The first check passed. The second check started."
  const responses = new Map<string, object>([
    ["/turns", { ...emptyWork, sessionID, phase: "running", activeTurnID: "running-b", turns }],
    ["/questions", { questions: [] }],
    ["/turns/failed-a/reply", none],
    ["/turns/running-b/reply", none],
    ["/turns/partial-c/reply", { available: true, replay: "retained", reply: partial }],
    ["/turns/timeout/reply", none],
    ["/turns/expired/reply", { ...none, replay: "expired" }],
    ["/turns/legacy/reply", { available: false, reply: "" }],
    ["/turns/uncertain/reply", none],
  ])
  const reads = await observeReplies(page, base, responses)
  await page.goto(origin + workTurnPath(conversation, failed.id))
  const row = (id: string) => page.locator(".work-turn").filter({ has: page.getByText(id, { exact: true }) })
  const first = row(failed.id)
  await selectedTurn(page, failed.id).waitFor()
  await first.getByText("No reply was recorded.", { exact: true }).waitFor()
  const reason = "The run ended with an error."
  assert(await first.getByText("Failed", { exact: true }).isVisible())
  assert.equal(await first.locator(".connection-note").innerText(), reason)
  await first.getByText("Read reply", { exact: true }).focus()
  await page.keyboard.press("Tab")
  assert(await first.getByRole("button", { name: "Refresh reply" }).evaluate(node => node === document.activeElement))
  const replyPath = "/turns/failed-a/reply"
  await Promise.all([page.waitForResponse(origin + base + replyPath), page.keyboard.press("Enter")])
  assert.deepEqual(reads, [replyPath, replyPath])
  for (const [id, text] of [
    ["partial-c", partial], ["timeout", "No reply was recorded."], ["expired", "No reply is currently retained."],
    ["legacy", "No reply is currently retained."], ["uncertain", "No reply is currently retained."],
    ["running-b", "Waiting for the first reply. Updates appear here automatically."],
  ] as const) {
    await row(id).getByText("Read reply", { exact: true }).press("Enter")
    await row(id).getByText(text, { exact: true }).waitFor()
  }
  assert(await row("partial-c").getByText("Failed", { exact: true }).isVisible())
  assert.equal(await row("partial-c").locator(".work-reply .chat-message").innerText(), partial)
  assert.equal(await row("timeout").locator(".connection-note").innerText(), "The run timed out.")
  assert(await row("running-b").getByText("Running", { exact: true }).isVisible())
  assert.equal(await row("running-b").getByText(reason).count(), 0)
  assert(await first.getByText("No reply was recorded.", { exact: true }).isVisible())
  await capture(page, "failed-replies")
  assert.deepEqual(fixture.counts, { dispatch: 0, lookup: 0 })
}

async function linkedTurn(browser: Browser) {
  const context = await browser.newContext({ serviceWorkers: "block" })
  try {
    const page = await context.newPage()
    const fallback = submissionFixture([])
    const conversation = "tenant:fixture:agent:primary:work-123e4567-e89b-42d3-a456-426614174000"
    const turnID = "fixture-linked-turn"
    const turnRoute = `/api/conversations/${encodeURIComponent(conversation)}/turns/${turnID}`
    const requests: { method: string; path: string }[] = []
    fallback.auth.signedIn = false
    await page.route("**/*", (route) => {
      const request = route.request()
      const url = new URL(request.url())
      if (url.origin !== origin || !url.pathname.startsWith("/api/")) return fallback.intercept(route)
      requests.push({ method: request.method(), path: url.pathname })
      if (url.pathname.startsWith(turnRoute)) assert.equal(request.headers()["x-aboiteau-session-id"], "fresh-session")
      if (url.pathname === turnRoute) return route.fulfill({ json: { turn: turn(turnID) } })
      if (url.pathname === `${turnRoute}/reply`) {
        const reply = "The linked turn's reply.\n\n\\[\\delta=a-\\lambda\\eta\\in K_f\\]\n\n`\\(literal\\)`"
        return route.fulfill({ json: { available: true, replay: "retained", reply } })
      }
      if (url.pathname === turnRoute.replace(turnID, "fixture-missing")) {
        return route.fulfill({ status: 404, json: { error: "unknown_turn" } })
      }
      return fallback.intercept(route)
    })
    await page.goto(`${origin}${workTurnPath(conversation, turnID)}`)
    await page.getByLabel("Email", { exact: true }).waitFor()
    assert(!requests.some(({ path }) => path.startsWith(turnRoute)), "A signed-out visitor must not read the linked turn.")
    await signIn(page, "wrong-password")
    await page.getByText("Email or password is incorrect.").waitFor()
    assert(!requests.some(({ path }) => path.startsWith(turnRoute)), "A failed sign-in must not read the linked turn.")
    await signIn(page)
    await selectedTurn(page, turnID).waitFor()
    await page.getByText("The linked turn's reply.", { exact: true }).waitFor()
    await page.locator(".work-reply math msub").waitFor()
    await page.locator(".work-reply code").filter({ hasText: "\\(literal\\)" }).waitFor()
    assert(requests.some(({ path }) => path === turnRoute), "The linked turn must be read by ID when absent from the recent list.")

    await page.goto(`${origin}${workTurnPath(conversation, "fixture-missing")}`)
    await page.getByRole("alert").filter({ hasText: "This Work turn is no longer retained." }).waitFor()
    assert(requests.every(({ method, path }) => method === "GET" || path === "/api/auth/sign-in/email"), "Reopening and inspecting linked work must only read.")
    console.log("PASS Work link opens an authenticated exact turn and handles expiry without submitting")
  } finally {
    await context.close()
  }
}

if (screenshots) await mkdir(screenshots, { recursive: true })
const browser = await chromium.launch({
  executablePath: Bun.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
  headless: true,
  ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}),
})
try {
  for (const [reason, name] of [["session_missing", "missing session"], ["quota_stopped", "quota stop"]] as const)
    await scenario(name + " preserves holds and reply ownership", [],
      (page, fixture) => verifyInterruptedReply(page, fixture.counts, reason, { observe: observeReplies, capture }), 320)
  await scenario("operator closure preserves uncertain and partial replies", [], abandonedReply, 320)
  await scenario("open reply follows settlement without moving focus", [], settlingReply, 320)
  for (const width of [320, 1280]) await scenario("failed and live replies at " + width, [], failedReplies, width)
  await scenario("503 index refusal allows an explicit fresh send", ["index"], indexRefusal)
  await scenario("503 index refusal retains the earlier lookup", ["drop", "index"],
    (page, fixture) => refusedReplacement(page, fixture, /New request not sent. Check the earlier request/))
  await scenario("generic 503 keeps the original lookup", ["unavailable"], ambiguousServiceError)
  for (const width of [1280, 375, 320]) {
    await scenario("recent requests leave the original lookup intact at " + width, ["drop"], recentRequests, width)
  }
  await scenario("same-panel replay and intentional identical request", ["drop"], samePanel)
  await scenario("reload, unpublished conversation, privacy and changed text", ["drop"], afterReload)
  for (const reply of ["legacy", "conflict"] as const) {
    await scenario(`409 ${reply} requires a deliberate new request`, ["drop", reply],
      (page, fixture) => terminalRefusal(page, fixture, /couldn.t verify that this matches/i))
  }
  await scenario("410 receipt expiry requires a fresh request", ["drop", "expired"],
    (page, fixture) => terminalRefusal(page, fixture, /expired|no longer retained/i))
  await scenario("refused new request retains original lookup", ["drop", "limited"], refusedReplacement)
  await scenario("409 admission in progress remains retryable", ["drop", "admitting"],
    (page, fixture) => retryLookup(page, fixture, /still being admitted/i))
  await scenario("lost lookup response keeps the pending key", ["drop", "drop"],
    (page, fixture) => retryLookup(page, fixture, /couldn.t reach|couldn.t check|could not check/i))
  await scenario("502 with a turn receipt opens that exact turn", ["unknown"], knownUnknown)
  await scenario("local recovery expiry refuses to replay", ["drop"], localExpiry)
  await scenario("410 missing key never silently starts work", ["drop", "missing"],
    (page, fixture) => terminalRefusal(page, fixture, /No receipt was found/i))
  await scenario("revoked agent cannot reopen saved work", ["drop"], revoked)
  await scenario("storage reads resume with an older receipt", ["drop"], restoredCache)
  await scenario("stale panel cannot overwrite a replacement", ["drop"], staleCache)
  for (const damage of damageCases) {
    await scenario("recovery with storage " + damage, ["drop"], (page, fixture) => cacheRecovery(page, fixture, damage))
  }
  await scenario("phone reload and fresh sign-in", ["drop"], afterReload, 375)
  await scenario("phone same-panel recovery", ["drop"], samePanel, 375)
  await linkedTurn(browser)
} finally {
  await browser.close()
}
