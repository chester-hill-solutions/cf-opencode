import assert from "node:assert/strict"
import type { Page, Route } from "playwright"

function settlement() {
  const state = { settled: false, reads: [] as string[], streams: 0, release: Promise.withResolvers<void>() }
  const shared = { acceptedAt: new Date().toISOString(), cancellation: { requested: false, observedStop: false, settled: false } }
  const first = () => ({
    ...shared, id: "failed-a", state: "failed", queuePosition: null, sessionID: "shared",
    accounting: { state: state.settled ? "settled" : "held" },
    ...(state.settled && { failureReason: "execution_failed" }),
  })
  const next = () => ({
    ...shared, id: "next-b", state: state.settled ? "running" : "queued", queuePosition: state.settled ? null : 1,
    ...(state.settled && { sessionID: "shared" }),
  })
  const routes: Record<string, (route: Route) => Promise<void>> = {
    turns: route => route.fulfill({ json: {
      sessionID: "shared", activeTurnID: state.settled ? "next-b" : "failed-a", phase: state.settled ? "running" : "settling",
      queueDepth: state.settled ? 0 : 1, settlementBlocked: false, pendingApprovals: 0, slackConnected: false,
      lastProgress: state.settled ? { turnID: "next-b", kind: "running" } : { turnID: "failed-a", kind: "failed_unsettled" },
      turns: [next(), first()],
    } }),
    "turns/failed-a": route => route.fulfill({ json: { turn: {
      ...first(), workOrder: { goal: "Check the original task. " + "Compare each result with the previous run. ".repeat(24) },
    } } }),
    "turns/next-b": route => route.fulfill({ json: { turn: { ...next(), workOrder: { goal: "Check the next task." } } } }),
    "turns/failed-a/reply": route => {
      state.reads.push(state.settled ? "settled-a" : "held-a")
      return route.fulfill({ json: { available: false, reply: "", replay: state.settled ? "none" : "expired" } })
    },
    "turns/next-b/reply": route => {
      assert(state.settled)
      state.reads.push("running-b")
      return route.fulfill({ json: { available: true, reply: "Live reply for B", replay: "retained" } })
    },
    questions: route => route.fulfill({ json: { questions: [] } }),
    events: async route => {
      assert(state.settled)
      state.streams++
      await state.release.promise
      return route.fulfill({ status: 204 })
    },
  }
  return { state, routes }
}

export async function verifySettledReply(source: Page, conversation: string,
  check: (page: Page, label: string) => Promise<void>, atBottom: (page: Page) => Promise<void>) {
  const page = await source.context().newPage()
  const { state, routes } = settlement()
  const errors: string[] = []
  const base = "/api/conversations/" + encodeURIComponent(conversation) + "/"
  const detached = source.viewportSize()?.width === 375
  try {
    page.setDefaultTimeout(8000)
    page.on("pageerror", error => errors.push(error.message))
    page.on("request", request => { if (request.method() !== "GET") errors.push(request.method()) })
    await page.route(url => url.origin === "https://chat.invalid" && url.pathname.startsWith(base), route => {
      assert.equal(route.request().method(), "GET")
      const headers = route.request().headers()
      assert(!headers.authorization)
      assert.equal(headers["x-aboiteau-session-id"], "browser-one")
      assert.equal(headers["x-aboiteau-agent-scope"], "scope-mine")
      const action = routes[new URL(route.request().url()).pathname.slice(base.length)]
      assert(action)
      return action(route)
    })
    await page.goto(source.url())
    const log = page.getByRole("log", { name: "Messages" })
    const a = log.locator('[data-message-id="failed-a"]')
    const b = log.locator('[data-message-id="next-b"]')
    const pending = "No reply is available while settlement is pending."
    await a.getByText(pending, { exact: true }).waitFor()
    assert.equal(await log.getByText(pending, { exact: true }).count(), 1)
    assert.doesNotMatch(await a.innerText(), /no longer retained|No reply was recorded/)
    await b.getByText("Check the next task.").waitFor()
    await page.evaluate(() => document.fonts.ready.then(() => undefined))
    await atBottom(page)
    assert(await log.evaluate(box => box.scrollTop > 32))
    if (detached) await check(page, "reply-held-bottom")
    const focus = detached ? log : page.getByRole("textbox", { name: "Message" })
    await focus.focus()
    if (detached) await page.keyboard.press("Home")
    const jump = page.getByRole("button", { name: "Jump to latest" })
    await jump.waitFor({ state: detached ? "visible" : "hidden" })
    await check(page, "reply-held")
    assert(await focus.evaluate(node => node === document.activeElement))
    if (detached) assert.equal(await log.evaluate(box => box.scrollTop), 0)
    const row = await a.evaluateHandle(node => node)
    assert.deepEqual(state.reads, ["held-a"])
    const stream = page.waitForRequest("https://chat.invalid" + base + "events")
    state.settled = true
    await stream
    await a.getByText("Turn failed", { exact: true }).waitFor()
    await b.getByText("Live reply for B").waitFor()
    await a.getByText("No reply was recorded.", { exact: true }).waitFor()
    if (!detached) await atBottom(page)
    await check(page, "reply-settled")
    assert(await a.evaluate((node, original) => node === original, row))
    assert(await focus.evaluate(node => node === document.activeElement))
    assert.equal(await jump.isVisible(), detached)
    if (detached) assert.equal(await log.evaluate(box => box.scrollTop), 0)
    assert.equal(await log.getByText(pending, { exact: true }).count(), 0)
    assert.doesNotMatch(await a.innerText(), /Live reply for B|no longer retained|execution_failed/)
    assert.doesNotMatch(await b.innerText(), /No reply was recorded/)
    assert.deepEqual(state.reads.sort(), ["held-a", "running-b", "settled-a"])
    assert.equal(state.streams, 1)
    assert.deepEqual(errors, [])
  } finally {
    state.release.resolve()
    await page.unrouteAll({ behavior: "wait" })
    await page.close()
  }
}
