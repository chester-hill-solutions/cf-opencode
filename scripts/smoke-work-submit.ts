import assert from "node:assert/strict"
import { resolve } from "node:path"
import { chromium, type Browser, type Page, type Route } from "playwright"
import { TURN_KEY_WINDOW_MS } from "../src/turn-policy"
import { workTurnPath } from "../src/work-turn-link"

// Run after building the UI. All page requests are intercepted in a fresh browser context.
const publicDirectory = resolve(import.meta.dir, "../public")
const origin = "https://workspace.invalid"
const token = "synthetic-work-submit-token"
const prompt = "Retain the receipt for this synthetic Work request."
const date = "2026-11-24"
const overview = { date, costUSD: 0, reservedUSD: 0, admittedUSD: 0, budgetUSD: 1 }
const emptyWork = {
  phase: "idle", activeTurnID: null, queueDepth: 0, settlementBlocked: false,
  checkpointAt: null, sessionID: null, slackConnected: false, pendingApprovals: 0, turns: [],
}

type Reply = "drop" | "conflict" | "expired" | "admitting" | "unknown"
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
  ["conflict", { status: 409, json: { error: "idempotency_conflict", turnID: "conflicting-turn" } }],
  ["expired", { status: 410, json: { error: "turn_expired" } }],
  ["admitting", { status: 409, json: { error: "admission_in_progress" } }],
])

function submissionFixture(replies: Reply[]) {
  const calls: SubmitCall[] = []
  const receipts = new Map<string, string>()
  const unknown = new Set<string>()

  function submit(route: Route, conversation: string) {
    const body = route.request().postDataJSON() as Omit<SubmitCall, "conversation">
    calls.push({ conversation, text: body.text, idempotencyKey: body.idempotencyKey })
    const reply = replies.shift()
    const refusal = reply ? refusals.get(reply) : undefined
    if (refusal) return route.fulfill(refusal)

    const key = JSON.stringify([conversation, body.idempotencyKey])
    const prior = receipts.get(key)
    const id = prior ?? `fixture-turn-${receipts.size + 1}`
    receipts.set(key, id)
    if (reply === "drop") return route.abort("failed")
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

  function authenticate(route: Route, path: string) {
    if (route.request().headers()["authorization"] !== `Bearer ${token}`) {
      return route.fulfill({ status: 401, json: { error: "unauthorized" } })
    }
    if (path === "/api/usage") return route.fulfill({ json: overview })
    if (path === "/api/conversations") return route.fulfill({ json: { conversations: [] } })
    const conversation = /^\/api\/conversations\/([^/]+)\/messages$/.exec(path)?.[1]
    if (conversation) return submit(route, decodeURIComponent(conversation))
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

  return { calls, receipts, intercept }
}

type Fixture = ReturnType<typeof submissionFixture>

function composer(page: Page) {
  return page.getByRole("textbox", { name: "Request (required)" })
}

function action(page: Page, name: string) {
  return page.getByRole("button", { name, exact: true })
}

async function submit(page: Page, text: string, name = "Send request") {
  await composer(page).fill(text)
  await action(page, name).click()
}

async function dropped(page: Page) {
  await submit(page, prompt)
  await page.getByText(/couldn.t reach Aboiteau/i).waitFor()
  await action(page, "Retry request").waitFor()
}

function selectedTurn(page: Page, id: string) {
  return page.getByRole("listitem", { name: "Selected run turn" }).getByText(id, { exact: true })
}

function firstCall(fixture: Fixture) {
  const first = fixture.calls[0]
  assert(first, "The synthetic endpoint did not receive the first submission.")
  assert.match(first.conversation, /^work-/)
  assert.match(first.idempotencyKey, /^[0-9a-f-]{36}$/)
  assert.equal(first.text, prompt)
  return first
}

async function scenario(browser: Browser, name: string, replies: Reply[], check: (page: Page, fixture: Fixture) => Promise<void>) {
  const context = await browser.newContext({ serviceWorkers: "block" })
  try {
    const page = await context.newPage()
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    page.setDefaultTimeout(5000)
    const fixture = submissionFixture(replies)
    await page.route("**/*", fixture.intercept)
    await page.goto(`${origin}/workspace/`)
    await page.getByLabel("Deployment API token (required)").fill(token)
    await page.getByRole("button", { name: "Connect workspace", exact: true }).click()
    await page.getByRole("button", { name: "New conversation", exact: true }).click()
    await check(page, fixture)
    assert.deepEqual(errors, [], "Unexpected exceptions in the Work page.")
    console.log(`PASS ${name}`)
  } finally {
    await context.close()
  }
}

async function samePanel(page: Page, fixture: Fixture) {
  await dropped(page)
  const first = firstCall(fixture)
  await submit(page, `  ${prompt}  `, "Retry request")
  await selectedTurn(page, "fixture-turn-1").waitFor()
  assert.deepEqual(fixture.calls, [first, first], "The same normalized request should reuse the same key.")
  assert.equal(fixture.receipts.size, 1)

  await submit(page, prompt)
  await selectedTurn(page, "fixture-turn-2").waitFor()
  assert.equal(fixture.calls.length, 3)
  assert.notEqual(fixture.calls[2]?.idempotencyKey, first.idempotencyKey)
  assert.equal(fixture.calls[2]?.conversation, first.conversation)
  assert.equal(fixture.receipts.size, 2, "An intentional identical request should receive a fresh receipt.")
}

async function afterReload(page: Page, fixture: Fixture) {
  await dropped(page)
  const first = firstCall(fixture)
  const storage = await page.evaluate(() => JSON.stringify(Object.entries(sessionStorage)))
  assert(storage.includes(first.conversation) && storage.includes(first.idempotencyKey), "Recovery identity was not persisted.")
  assert(!storage.includes(prompt), "The raw request was persisted.")
  assert(!storage.includes(token), "The bearer was persisted with recovery metadata.")

  await page.reload()
  const panel = page.getByRole("region", { name: "Conversation", exact: true })
  await panel.getByText(first.conversation, { exact: true }).waitFor()
  await action(page, "Retry request").waitFor()
  assert.equal(fixture.calls.length, 1, "Reload must only read, even for an unpublished conversation.")
  assert.equal(await composer(page).inputValue(), "")

  await submit(page, "This changed text must never replay.", "Retry request")
  await page.getByRole("alert").filter({ hasText: /same (?:request )?text to retry/i }).waitFor()
  assert.equal(fixture.calls.length, 1, "Changed text must not send a request under either key.")
  await submit(page, prompt, "Retry request")
  await selectedTurn(page, "fixture-turn-1").waitFor()
  assert.deepEqual(fixture.calls, [first, first])
  assert.equal(fixture.receipts.size, 1)
}

async function terminalRefusal(page: Page, fixture: Fixture, message: RegExp) {
  await dropped(page)
  const first = firstCall(fixture)
  await submit(page, prompt, "Retry request")
  await page.getByText(message).last().waitFor()
  assert.deepEqual(fixture.calls, [first, first])
  assert(await action(page, "Retry request").isHidden() || await action(page, "Retry request").isDisabled())

  await action(page, "Send as new request").click()
  await selectedTurn(page, "fixture-turn-2").waitFor()
  assert.equal(fixture.calls.length, 3)
  assert.notEqual(fixture.calls[2]?.idempotencyKey, first.idempotencyKey)
  assert.equal(fixture.receipts.size, 2)
}

async function admitting(page: Page, fixture: Fixture) {
  await dropped(page)
  const first = firstCall(fixture)
  await submit(page, prompt, "Retry request")
  await page.getByText(/admission|being admitted|still being accepted/i).last().waitFor()
  await submit(page, prompt, "Retry request")
  await selectedTurn(page, "fixture-turn-1").waitFor()
  assert.deepEqual(fixture.calls, [first, first, first])
  assert.equal(fixture.receipts.size, 1)
}

async function knownUnknown(page: Page, fixture: Fixture) {
  await submit(page, prompt)
  await page.getByText(/dispatch is unconfirmed/i).waitFor()
  const selected = selectedTurn(page, "fixture-turn-1")
  await selected.waitFor()
  assert(await action(page, "Retry request").isHidden())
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
  const retry = action(page, "Retry request")
  if (await retry.isVisible()) await retry.click()
  await page.getByText(/retry window has expired|no longer be retried/i).last().waitFor()
  assert.deepEqual(fixture.calls, [first])

  await page.reload()
  await action(page, "Send as new request").waitFor()
  assert(await action(page, "Retry request").isHidden() || await action(page, "Retry request").isDisabled())
  assert.deepEqual(fixture.calls, [first])
}

async function linkedTurn(browser: Browser) {
  const context = await browser.newContext({ serviceWorkers: "block" })
  try {
    const page = await context.newPage()
    const fallback = submissionFixture([])
    const conversation = "tenant:fixture:work.1"
    const turnID = "fixture-linked-turn"
    const turnRoute = `/api/conversations/${encodeURIComponent(conversation)}/turns/${turnID}`
    const requests: { method: string; path: string }[] = []
    await page.route("**/*", (route) => {
      const request = route.request()
      const url = new URL(request.url())
      if (url.origin !== origin || !url.pathname.startsWith("/api/")) return fallback.intercept(route)
      requests.push({ method: request.method(), path: url.pathname })
      if (request.headers().authorization !== `Bearer ${token}`) return fallback.intercept(route)
      if (url.pathname === turnRoute) return route.fulfill({ json: { turn: turn(turnID) } })
      if (url.pathname === `${turnRoute}/reply`) {
        return route.fulfill({ json: { available: true, replay: "retained", reply: "The linked turn's reply." } })
      }
      if (url.pathname === turnRoute.replace(turnID, "fixture-missing")) {
        return route.fulfill({ status: 404, json: { error: "unknown_turn" } })
      }
      return fallback.intercept(route)
    })
    await page.goto(`${origin}${workTurnPath(conversation, turnID)}`)
    const field = page.getByLabel("Deployment API token (required)")
    await field.waitFor()
    assert.deepEqual(requests, [], "Opening the link before connection must not start a Work request.")
    await field.fill("wrong-token")
    await action(page, "Connect workspace").click()
    await page.getByText("Connection unavailable", { exact: true }).waitFor()
    assert(!requests.some(({ path }) => path.startsWith(turnRoute)), "A failed connection must not read the linked turn.")
    await field.fill(token)
    await action(page, "Connect workspace").click()
    await selectedTurn(page, turnID).waitFor()
    await page.getByText("The linked turn's reply.", { exact: true }).waitFor()
    assert(requests.some(({ path }) => path === turnRoute), "The linked turn must be read by ID when absent from the recent list.")

    await page.goto(`${origin}${workTurnPath(conversation, "fixture-missing")}`)
    await page.getByRole("alert").filter({ hasText: "This Work turn is no longer retained." }).waitFor()
    assert(requests.every(({ method }) => method === "GET"), "Reopening and inspecting linked work must only read.")
    console.log("PASS Work link opens an authenticated exact turn and handles expiry without submitting")
  } finally {
    await context.close()
  }
}

const browser = await chromium.launch({
  headless: true,
  ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}),
})
try {
  await scenario(browser, "same-panel replay and intentional identical request", ["drop"], samePanel)
  await scenario(browser, "reload, unpublished conversation, privacy and changed text", ["drop"], afterReload)
  await scenario(browser, "409 idempotency conflict requires a fresh request", ["drop", "conflict"],
    (page, fixture) => terminalRefusal(page, fixture, /conflict|belongs to different input/i))
  await scenario(browser, "410 receipt expiry requires a fresh request", ["drop", "expired"],
    (page, fixture) => terminalRefusal(page, fixture, /expired|no longer retained/i))
  await scenario(browser, "409 admission in progress remains retryable", ["drop", "admitting"], admitting)
  await scenario(browser, "502 with a turn receipt opens that exact turn", ["unknown"], knownUnknown)
  await scenario(browser, "local recovery expiry refuses to replay", ["drop"], localExpiry)
  await linkedTurn(browser)
} finally {
  await browser.close()
}
