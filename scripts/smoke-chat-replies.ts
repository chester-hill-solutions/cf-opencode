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

async function observeReplies(page: Page, base: string, routes: Record<string, (route: Route) => Promise<void>>) {
  const errors: string[] = []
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
  return errors
}

type InterruptCause = "session_missing" | "quota_stopped"

function recoveryTurns(reason?: InterruptCause) {
  const startedAt = "2026-11-24T00:00:00Z"
  const sessionID = "started-session"
  const held = { id: "started", sessionID, startedAt, acceptedAt: startedAt, state: "failed", queuePosition: null,
    accounting: { state: "held" }, cancellation: { requested: false, observedStop: false, settled: false } }
  const interrupted = { ...held, failureReason: reason }
  const closed = reason ? { ...interrupted, accounting: { state: "unknown" } } : { ...held, failureReason: "operator_abandoned", accounting: { state: "unknown" },
    cancellation: { requested: true, observedStop: false, settled: true } }
  const partial = { ...closed, id: "partial", sessionID: "prior-session" }
  const next = { ...held, id: "next-b", state: "running", sessionID: "replacement" }
  const state = { reason, closed: false, successor: false, reads: [] as string[], text: "The first check started.",
    streams: 0, release: Promise.withResolvers<void>() }
  const current = () => {
    if (state.successor) return closed
    if (reason) return state.closed ? interrupted : { ...held, state: "running" }
    return state.closed ? closed : held
  }
  const status = () => {
    if (state.successor) return { sessionID: next.sessionID, phase: "running", activeTurnID: next.id, turns: [next, closed, partial],
      lastProgress: { turnID: next.id, kind: "running", observedAt: null } }
    if (reason) return { phase: state.closed ? "idle" : "running", activeTurnID: state.closed ? null : held.id,
      settlementBlocked: state.closed, lastProgress: { turnID: held.id, kind: current().state, observedAt: null }, turns: [current(), partial] }
    return { phase: state.closed ? "idle" : "settling", activeTurnID: state.closed ? null : held.id,
      lastProgress: { turnID: held.id, kind: state.closed ? "failed" : "failed_unsettled", observedAt: null },
      turns: [state.closed ? closed : held, partial] }
  }
  const routes: Record<string, (route: Route) => Promise<void>> = {
    turns: route => route.fulfill({ json: {
      sessionID, queueDepth: 0, settlementBlocked: false, pendingApprovals: 0, slackConnected: false, ...status(),
    } }),
    "turns/started": route => route.fulfill({ json: { turn: {
      ...current(), workOrder: { goal: "Check the current task." },
    } } }),
    "turns/partial": route => route.fulfill({ json: { turn: { ...partial, workOrder: { goal: "Check the first task." } } } }),
    "turns/started/reply": route => {
      state.reads.push(state.closed ? "closed" : "held")
      return route.fulfill({ json: { available: false, replay: "expired", reply: "" } })
    },
    "turns/partial/reply": route => {
      state.reads.push("partial")
      return route.fulfill({ json: { available: true, replay: "retained", reply: state.text } })
    },
    "turns/next-b": route => route.fulfill({ json: { turn: { ...next, workOrder: { goal: "Check the next task." } } } }),
    "turns/next-b/reply": route => {
      assert(state.successor)
      state.reads.push("running")
      return route.fulfill({ json: { available: true, replay: "retained", reply: "Live reply for B" } })
    },
    events: async route => {
      assert(state.successor || reason && !state.closed)
      state.streams++
      await state.release.promise
      return route.fulfill({ status: 204 })
    },
    questions: route => route.fulfill({ json: { questions: [] } }),
  }
  return { state, routes }
}

function expectClosure(body: string) {
  assert.match(body, /An operator closed this turn\./)
  assert.match(body, /Reservation closed\. Cost unknown\. Interruption unconfirmed\./)
  assert.doesNotMatch(body, /interruption confirmed|Stop confirmed|Usage settled|billed|Resume work|operator_abandoned|no longer retained|No reply was recorded|Live reply for B/i)
}

function expectInterruption(body: string, reason: InterruptCause, held = false) {
  const notice = reason === "session_missing" ? "The runtime lost this session." : "A quota limit stopped this run."
  assert(body.includes(notice), body)
  assert.equal(body.includes("Usage hold active"), held)
  assert.equal(body.includes("Final usage unavailable."), !held)
  assert.doesNotMatch(body, /session_missing|quota_stopped|lease released|stop confirmed|operator closed|retry|resume work|usage settled|no longer retained|no reply was recorded|live reply for B/i)
}

async function checkSuccessor(page: Page, conversation: string, state: ReturnType<typeof recoveryTurns>["state"],
  check: (page: Page, label: string) => Promise<void>) {
  const stream = "https://chat.invalid/api/conversations/" + encodeURIComponent(conversation) + "/events"
  const { reason } = state
  const prefix = reason ? reason.replace("_", "-") : "abandoned"
  const expectFailure = reason ? (body: string) => expectInterruption(body, reason) : expectClosure
  state.successor = true
  for (const label of [prefix + "-successor", prefix + "-successor-reload"]) {
    state.reads.length = 0
    state.release = Promise.withResolvers<void>()
    await Promise.all([page.waitForRequest(stream), page.reload()])
    const closed = page.locator('[data-message-id="started"]')
    const partial = page.locator('[data-message-id="partial"]')
    const next = page.locator('[data-message-id="next-b"]')
    const dock = page.locator(".chat-dock")
    await closed.getByText("No reply is currently retained.").waitFor()
    await partial.getByText(state.text, { exact: true }).waitFor()
    await next.getByText("Live reply for B").waitFor()
    await dock.getByRole("button", { name: "Stop turn" }).waitFor()
    assert.equal(await page.getByRole("button", { name: "Stop turn" }).count(), 1)
    expectFailure(await closed.innerText())
    expectFailure(await partial.innerText())
    assert(!(await closed.innerText()).includes(state.text))
    assert.doesNotMatch(await next.innerText() + " " + await dock.innerText(), /operator|Cost unknown|Interruption|Resume work|No reply|first check|lost this session|quota limit|Final usage unavailable/i)
    await check(page, label)
    assert.deepEqual(state.reads.sort(), ["closed", "partial", "running"])
    const finished = page.waitForResponse(stream)
    state.release.resolve()
    await finished
  }
  assert.equal(state.streams, reason ? 3 : 2)
}

async function verifyInterruptedReply(source: Page, conversation: string, check: (page: Page, label: string) => Promise<void>, reason: InterruptCause) {
  const page = await source.context().newPage()
  const { state, routes } = recoveryTurns(reason)
  const base = "/api/conversations/" + encodeURIComponent(conversation) + "/"
  try {
    const errors = await observeReplies(page, base, routes)
    const url = "https://chat.invalid/chat/?" + new URLSearchParams({ conversation })
    await Promise.all([page.waitForRequest("https://chat.invalid" + base + "events"), page.goto(url)])
    const latest = page.locator('[data-message-id="started"]')
    const partial = page.locator('[data-message-id="partial"]')
    await latest.getByText("Waiting for reply…").waitFor()
    await partial.getByText(state.text, { exact: true }).waitFor()
    const log = page.getByRole("log", { name: "Messages" })
    await log.focus()
    await page.keyboard.press("End")
    assert(await log.evaluate(node => node === document.activeElement))
    assert.deepEqual([...state.reads].sort(), ["held", "partial"])
    state.closed = true
    await latest.getByText("Turn failed", { exact: false }).waitFor()
    await latest.locator(".chat-muted").waitFor()
    state.release.resolve()
    assert(await log.evaluate(node => node === document.activeElement))
    const prefix = reason.replace("_", "-")
    for (const label of [prefix, prefix + "-reload"]) {
      if (label !== prefix) await page.reload()
      await latest.getByText("Check the current task.").waitFor()
      await latest.locator(".chat-muted").waitFor()
      await partial.getByText(state.text, { exact: true }).waitFor()
      await check(page, label)
      const body = await latest.innerText()
      expectInterruption(body, reason, true)
      assert(body.includes("No reply is currently retained."))
      assert(!body.includes(state.text))
      expectInterruption(await partial.innerText(), reason)
      assert.equal(await page.getByRole("button", { name: "Stop turn" }).count(), 0)
      assert.doesNotMatch(await page.locator(".chat-dock").innerText(), /lost this session|quota limit|Usage hold active|Final usage unavailable|resume work/i)
    }
    assert.deepEqual(state.reads.sort(), ["closed", "closed", "held", "partial", "partial"])
    await checkSuccessor(page, conversation, state, check)
    assert.deepEqual(errors, [])
  } finally {
    state.release.resolve()
    await page.unrouteAll({ behavior: "wait" })
    await page.close()
  }
}

export async function verifyAbandonedReply(source: Page, conversation: string, check: (page: Page, label: string) => Promise<void>) {
  const page = await source.context().newPage()
  const { state, routes } = recoveryTurns()
  try {
    const errors = await observeReplies(page, "/api/conversations/" + encodeURIComponent(conversation) + "/", routes)
    await page.goto("https://chat.invalid/chat/?" + new URLSearchParams({ conversation }))
    const latest = page.locator('[data-message-id="started"]')
    const partial = page.locator('[data-message-id="partial"]')
    const pending = latest.getByText("No reply is available while settlement is pending.", { exact: true })
    await pending.waitFor()
    await partial.getByText(state.text, { exact: true }).waitFor()
    assert.doesNotMatch(await latest.innerText(), /operator|Cost unknown/i)
    assert.deepEqual([...state.reads].sort(), ["held", "partial"])
    state.closed = true
    await pending.waitFor({ state: "detached" })
    for (const label of ["abandoned", "abandoned-reload"]) {
      if (label === "abandoned-reload") await page.reload()
      await latest.getByText("Check the current task.").waitFor()
      await partial.getByText(state.text, { exact: true }).waitFor()
      await latest.locator(".chat-muted").waitFor()
      await check(page, label)
      const current = await latest.innerText()
      const dock = await page.locator(".chat-dock").innerText()
      assert.match(current, /An operator closed this turn\./)
      assert.doesNotMatch(current, /Reservation closed|Cost unknown|Interruption unconfirmed/)
      assert.match(dock, /Reservation closed\. Cost unknown\. Interruption unconfirmed\./)
      assert.doesNotMatch(dock, /operator/i)
      assert.match(current, /No reply is currently retained\./)
      assert(!(current + " " + dock).includes(state.text))
      expectClosure(current + " " + dock)
      expectClosure(await partial.innerText())
    }
    assert.deepEqual(state.reads.sort(), ["closed", "closed", "held", "partial", "partial"])
    await checkSuccessor(page, conversation, state, check)
    assert.deepEqual(errors, [])
  } finally {
    state.release.resolve()
    await page.unrouteAll({ behavior: "wait" })
    await page.close()
  }
}

export async function verifySettledReply(source: Page, conversation: string,
  check: (page: Page, label: string) => Promise<void>, atBottom: (page: Page) => Promise<void>) {
  const detached = source.viewportSize()?.width === 375
  if (detached) {
    await verifyInterruptedReply(source, conversation, check, "session_missing")
    await verifyInterruptedReply(source, conversation, check, "quota_stopped")
    await verifyAbandonedReply(source, conversation, check)
  }
  const page = await source.context().newPage()
  const { state, routes } = settlement()
  const base = "/api/conversations/" + encodeURIComponent(conversation) + "/"
  try {
    const errors = await observeReplies(page, base, routes)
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
