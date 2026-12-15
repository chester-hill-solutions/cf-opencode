import assert from "node:assert/strict"
import { mkdir } from "node:fs/promises"
import { resolve } from "node:path"
import { chromium, type Browser, type Locator, type Page, type Route } from "playwright"
import { verifyJump } from "./smoke-chat-jump"
import { verifyPrepend, type OlderRead } from "./smoke-chat-prepend"
import { verifySettledReply } from "./smoke-chat-replies"
import { admittedRequest, recentCreator, verifyRecentRequests } from "./smoke-recent-requests"

const origin = "https://chat.invalid"
const screenshots = Bun.env.CHAT_SCREENSHOTS
const agents = [
  { tenantID: "mine", agentID: "default", name: "Cove", personal: true, slack: false },
  { tenantID: "group", agentID: "default", name: "Team assistant", personal: false, slack: true },
] as const
const prompt = "How can I make the queue easier to test?"
const code = "await queue.drain()"
const suggestion = ["--- a/queue.ts", "+++ b/queue.ts", "@@ -1 +1 @@", "-await delay(30)", "+await queue.drain()"].join("\n")
const answer = ["## Check the result", "Use **one queue** per test.", "", "```ts", code, "```",
  "- Assert the order", "- Verify retries", "", "```diff", suggestion, "```", "", "<img src=x>"].join("\n")
const nextPrompt = "Can you run those checks?"
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true })

function requests(step: number) {
  const shell = { turnID: "second", kind: "permission", action: "shell", prompt: "shell: bun test", options: ["once", "reject"] }
  if (step === 0) return [
    { ...shell, id: "once" },
    { ...shell, id: "sibling", prompt: "shell: bun lint" },
    { ...shell, id: "foreign", prompt: "Another turn", turnID: "first" },
  ]
  if (step === 1) return [{ ...shell, id: "stale", options: ["once", "always", "reject"], save: ["bun test *"] }]
  if (step === 2) return [{ ...shell, id: "stale" }]
  if (step === 3) return [{ turnID: "second", id: "format", kind: "question", prompt: "Which format?", options: ["format"],
    fields: [{ key: "format", type: "string", title: "Output format", required: true }] }]
  return []
}

function fixture() {
  const state = {
    key: "", receipt: "", older: false, team: false, active: false, stopped: false, outage: false, writes: 0, replay: 0,
    admission: undefined as Awaited<ReturnType<typeof admittedRequest>> | undefined,
    emptyActivity: false, denyActivity: false, turnReads: 0,
    olderRead: undefined as OlderRead | undefined,
    unexpected: [] as string[], answers: 0, stream: Promise.withResolvers<void>(), release: Promise.withResolvers<void>(), show: Promise.withResolvers<void>(),
  }
  function turn(id: string) {
    const running = state.active && id === "second"
    const stopped = state.stopped && id === "second"
    return { id, sessionID: "runtime-second", state: running ? "running" : stopped ? "cancelled" : "completed", acceptedAt: new Date().toISOString(),
      queuePosition: null, cancellation: { requested: stopped, observedStop: stopped, settled: stopped } }
  }
  function listedTurns() {
    if (state.emptyActivity) return []
    const ids = state.writes > 1 ? ["second", "first"] : ["first"]
    if (state.older) ids.push("old1", "old2", "old3", "old4", "old5", "old6")
    return ids
  }
  function turns(route: Route) {
    state.turnReads++
    if (state.denyActivity) return route.fulfill({ status: 403, json: { error: "Access revoked" } })
    if (state.outage) return route.fulfill({ status: 503, json: {} })
    const ids = listedTurns()
    const permission = state.active && state.answers < 3
    return route.fulfill({ json: {
      sessionID: "runtime-second",
      phase: state.active ? "running" : "idle", activeTurnID: state.active ? "second" : null, queueDepth: 0,
      settlementBlocked: false, pendingApprovals: permission ? 1 : 0, attention: permission ? "approval" : null,
      slackConnected: false, turns: ids.map(turn),
    } })
  }
  async function send(route: Route) {
    const body = route.request().postDataJSON()
    assert.deepEqual(body.workOrder, { retainGoal: true })
    assert.equal(body.delivery, "queue")
    if (state.writes++) {
      assert.equal(body.text, nextPrompt)
      assert.notEqual(body.idempotencyKey, state.receipt)
      state.active = true
      return route.fulfill({ status: 202, json: { turn: turn("second") } })
    }
    assert.equal(body.text, prompt)
    state.receipt = body.idempotencyKey
    state.admission = await admittedRequest(state.receipt, state.key, body.text)
    return route.abort()
  }
  const conversation: Record<string, (route: Route) => Promise<void>> = {
    "POST messages": send,
    "POST messages/replay": route => {
      const body = route.request().postDataJSON()
      assert.equal(body.idempotencyKey, state.receipt)
      assert.equal(body.text, prompt)
      assert.deepEqual(body.workOrder, { retainGoal: true })
      state.replay++
      return route.fulfill({ json: { turn: turn("first"), replayed: true } })
    },
    "GET turns": turns,
    "GET questions": async route => {
      await state.show.promise
      return route.fulfill({ json: { questions: state.active ? requests(state.answers) : [] } })
    },
    "POST questions/once": async route => {
      assert.equal(state.answers++, 0)
      assert.deepEqual(route.request().postDataJSON(), { turnID: "second", decision: "once" })
      await state.release.promise
      return route.fulfill({ status: 204 })
    },
    "POST questions/stale": route => {
      if (state.answers === 1) {
        state.answers++
        assert.deepEqual(route.request().postDataJSON(), { turnID: "second", decision: "always" })
        return route.fulfill({ status: 409, json: { error: "stale" } })
      }
      assert.equal(state.answers++, 2)
      assert.deepEqual(route.request().postDataJSON(), { turnID: "second", decision: "reject", message: "Use the fixture" })
      return route.fulfill({ status: 204 })
    },
    "POST questions/format": route => {
      assert.equal(state.answers++, 3)
      assert.deepEqual(route.request().postDataJSON(), { turnID: "second", answer: { format: "JSON" } })
      return route.abort()
    },
    "GET turns/first": route => route.fulfill({ json: { turn: { ...turn("first"), workOrder: { goal: prompt } } } }),
    "GET turns/first/reply": route => route.fulfill({ json: { available: true, replay: "retained", reply: answer } }),
    "GET turns/second": route => route.fulfill({ json: { turn: { ...turn("second"), workOrder: { goal: nextPrompt } } } }),
    "GET turns/second/reply": route => route.fulfill({ json: { available: false, replay: "none", reply: "" } }),
    "GET events": async route => {
      await state.stream.promise
      return route.fulfill({ contentType: "text/event-stream",
        body: 'id: 1\nevent: assistant\ndata: {"type":"assistant","turnID":"second","text":"Running checks"}\n\n' })
    },
    "POST turns/second/cancel": route => {
      state.active = false
      state.stopped = true
      return route.fulfill({ json: { cancellation: turn("second").cancellation } })
    },
  }
  function olderRead(route: Route, id: string, reply: boolean) {
    const json = reply ? { available: true, replay: "retained", reply: "Earlier result " + id }
      : { turn: { ...turn(id), workOrder: { goal: "Earlier goal " + id } } }
    if (state.olderRead) return state.olderRead(route, id, reply, json)
    return route.fulfill({ json })
  }
  function handleConversation(route: Route, path: string) {
    const [, key, suffix] = /^\/api\/conversations\/([^/]+)\/(.*)$/.exec(path) ?? []
    assert(key && suffix && !state.team)
    const decoded = decodeURIComponent(key)
    assert.match(decoded, /^tenant:mine:agent:default:work-[a-f\d-]{36}$/)
    state.key ||= decoded
    assert.equal(state.key, decoded)
    const older = /^turns\/(old[1-6])(\/reply)?$/.exec(suffix)
    if (older?.[1] && state.older && route.request().method() === "GET") {
      return olderRead(route, older[1], Boolean(older[2]))
    }
    const action = conversation[route.request().method() + " " + suffix]
    assert(action, "Unexpected conversation route " + path)
    return action(route)
  }
  function conversations() {
    return !state.team && state.key ? [{ key: state.key, lastSeenAt: Date.now() }] : []
  }
  async function handle(route: Route) {
    const request = route.request()
    const { origin: host, pathname: path } = new URL(request.url())
    assert.equal(host, origin)
    assert(!request.headers().authorization)
    if (!path.startsWith("/api/")) return route.fulfill({
      path: resolve(import.meta.dir, "../public", "." + path + (path.endsWith("/") ? "index.html" : "")),
    })
    const { tenantID, agentID } = state.team ? agents[1] : agents[0]
    const agentScope = "scope-" + tenantID
    if (path === "/api/session") return route.fulfill({ json: {
      user: recentCreator, session: { id: "browser-one" },
      csrfToken: "csrf-test", agents, agentScope, binding: { tenantID, agentID },
    } })
    const headers = request.headers()
    assert.equal(headers["x-aboiteau-session-id"], "browser-one")
    assert.equal(headers["x-aboiteau-agent-scope"], agentScope)
    if (request.method() !== "GET") assert.equal(headers["x-csrf-token"], "csrf-test")
    if (path === "/api/session/agent") {
      assert.equal(request.postDataJSON().tenantID, "group")
      state.team = true
      return route.fulfill({ json: { ok: true } })
    }
    if (path === "/api/conversations") return route.fulfill({ json: { conversations: conversations() } })
    if (path === "/api/usage") return route.fulfill({ json: {
      date: "2026-12-12", costUSD: 0, reservedUSD: 0, admittedUSD: 0, budgetUSD: 10,
    } })
    return handleConversation(route, path)
  }
  return { state, handle }
}

type State = ReturnType<typeof fixture>["state"]

async function check(page: Page, label: string) {
  const width = page.viewportSize()?.width
  if (screenshots) await page.screenshot({ path: resolve(screenshots, "chat-" + label + "-" + width + ".png") })
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), label + " overflow at " + width)
}

async function recheckAccess(page: Page, state: State) {
  const activity = page.getByRole("region", { name: "Recent turns" })
  await activity.getByRole("alert").waitFor()
  assert.equal(await activity.getByRole("listitem").count(), 0)
  assert(await page.getByRole("textbox", { name: "Message" }).isHidden())
  for (const name of ["Send as new", "Send message", "Check receipt", "Back to message"]) {
    assert(await button(page, name).isHidden())
  }
  await check(page, "activity-denied")
  state.denyActivity = false
  await button(page, "Recheck access").click()
  await button(page, "Back to message").waitFor()
  await page.locator("#chat-recent-turns:focus").waitFor()
}

async function inspectActivity(page: Page, state: State) {
  assert(await page.getByRole("link", { name: /Open in Work/ }).isHidden())
  const here = page.url()
  assert.equal(here, origin + "/chat/")
  const reads = state.turnReads
  const methods: string[] = []
  const collect = (request: { method(): string }) => methods.push(request.method())
  page.on("request", collect)
  const width = page.viewportSize()?.width
  state.emptyActivity = width === 375
  state.denyActivity = width === 320
  await button(page, "View recent activity").click()
  const heading = page.getByRole("heading", { name: "Recent turns" })
  await heading.waitFor()
  await page.waitForFunction(() => document.activeElement?.textContent === "Recent turns")
  if (state.denyActivity) await recheckAccess(page, state)
  assert.equal(state.turnReads, reads + (width === 320 ? 2 : 1))
  assert.equal(page.context().pages().length, 1)
  assert.equal(page.url(), here)
  assert(await page.getByRole("textbox", { name: "Message" }).isHidden())
  assert(await button(page, "Send as new").isHidden())
  assert(await button(page, "Send message").isHidden())
  const activity = page.getByRole("region", { name: "Recent turns" })
  if (state.emptyActivity) await activity.getByText(/No recent turns are visible.*may already be running/i).waitFor()
  else await activity.getByRole("listitem").filter({ hasText: /completed.*first/i }).waitFor()
  assert.equal(await activity.getByRole("button").count(), 1)
  assert.equal(await activity.getByRole("link").count(), 0)
  assert(await page.getByText("No turns recorded yet.").isHidden())
  await check(page, "recovery-activity")
  await button(page, "Back to message").click()
  await page.locator("#workspace-prompt:focus").waitFor()
  state.emptyActivity = false
  page.off("request", collect)
  assert(methods.every(method => method === "GET"))
  assert.equal(state.writes, 1)
  assert.equal(state.replay, 0)
}

async function recover(page: Page, state: State) {
  await page.goto(origin + "/chat/")
  const message = page.getByRole("textbox", { name: "Message" })
  await message.waitFor()
  await page.locator('[data-slot="sidebar-wrapper"] [data-slot="toolbar"]').waitFor()
  await page.locator('[data-slot="empty"] h1').waitFor()
  const group = page.locator('[data-slot="input-group"]')
  assert.equal(await message.getAttribute("data-slot"), "input-group-control")
  await group.locator('[data-slot="input-group-addon"]').getByRole("button", { name: "Send message" }).waitFor()
  await check(page, "welcome")
  await message.fill("Unsent draft")
  page.once("dialog", dialog => dialog.dismiss())
  await button(page, "New chat").click()
  assert.equal(await message.inputValue(), "Unsent draft")
  await message.fill(prompt)
  await button(page, "Send message").click()
  await page.getByRole("textbox", { name: "Message", description: /may already be running/i }).waitFor()
  assert.match(await message.getAttribute("aria-describedby") ?? "", /\bchat-recovery\b/)
  assert(await page.getByText(/Messages are saved/i).isHidden())
  assert(await page.getByRole("alert").isHidden())
  assert.equal(await button(page, "Check receipt").locator("svg").count(), 0)
  await check(page, "recovery")
  assert(state.admission)
  await verifyRecentRequests(page, {
    agent: agents[0], user: recentCreator, sessionID: "browser-one", scope: "scope-mine",
  }, state.admission, message)
  await inspectActivity(page, state)
  assert.equal(await message.inputValue(), prompt)
  await message.fill("Changed request")
  if (page.viewportSize()?.width === 1280) await message.press("Enter")
  else await button(page, "Check receipt").click()
  await page.getByText(/Enter the same request text/).waitFor()
  assert.equal(state.replay, 0)
  assert.equal(state.writes, 1)
  await message.fill(prompt)
  await button(page, "Check receipt").click()
  await page.locator('[data-slot="code-block"][data-variant="code"]').waitFor()
  assert.equal(state.writes, 1)
  assert.equal(state.replay, 1)
  assert.equal(new URL(page.url()).searchParams.get("conversation"), state.key)
  await page.reload()
  const scroller = page.locator('[data-slot="message-scroller"]')
  const log = scroller.getByRole("log", { name: "Messages" })
  await log.locator('[data-slot="message"][data-align="end"] [data-slot="bubble"]').getByText(prompt).waitFor()
  await log.locator('[data-slot="message"][data-align="start"] [data-slot="message-header"]').getByText("Cove").waitFor()
  await log.locator('h3[data-slot="typography"]').waitFor()
  await page.locator('[data-slot="code-block"][data-variant="code"]').waitFor()
  assert.equal(await page.locator(".chat-message img").count(), 0)
  assert.equal(await page.locator(".chat-message strong").innerText(), "one queue")
  await check(page, "thread")
  for (const [variant, expected] of [["code", code], ["diff", suggestion]] as const) {
    const block = page.locator(`[data-slot="code-block"][data-variant="${variant}"]`)
    await block.getByRole("button", { name: "Copy code" }).click()
    await block.getByRole("button", { name: "Copied" }).waitFor()
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), expected)
  }
  assert(!await page.evaluate(text => JSON.stringify([sessionStorage, localStorage]).includes(text), prompt))
  state.outage = true
  await page.reload()
  await button(page, "Reconnect").waitFor()
  await check(page, "error")
  state.outage = false
  await button(page, "Reconnect").click()
  await page.locator('[data-slot="code-block"][data-variant="code"]').waitFor()
}

async function deliberateSend(browser: Browser) {
  const context = await browser.newContext({ serviceWorkers: "block" })
  try {
    const { state, handle } = fixture()
    await context.route("**/*", handle)
    const page = await context.newPage()
    await page.goto(origin + "/chat/")
    const message = page.getByRole("textbox", { name: "Message" })
    await message.fill(prompt)
    await button(page, "Send message").click()
    const sendNew = button(page, "Send as new")
    await sendNew.waitFor()
    await message.fill(nextPrompt)
    page.once("dialog", dialog => dialog.dismiss())
    await sendNew.click()
    assert.equal(state.writes, 1)
    page.once("dialog", dialog => dialog.accept())
    await sendNew.click()
    await button(page, "Stop turn").waitFor()
    assert.equal(state.writes, 2)
    assert.equal(state.replay, 0)
    console.log("Chat sends a fresh request only after confirmation")
  } finally {
    await context.close()
  }
}

async function atBottom(page: Page) {
  await page.waitForFunction(() => {
    const box = document.querySelector(".chat-viewport")
    return box && box.scrollTop + box.clientHeight >= box.scrollHeight - 2
  })
}

async function readingFocus(log: Locator) {
  return log.evaluate(box => {
    const anchor = box.querySelector('[data-message-id="old2"]')
    if (!anchor) throw new Error("Missing first visible message")
    const active = document.activeElement
    const style = getComputedStyle(box)
    return {
      target: active?.getAttribute("role") ?? active?.tagName,
      focused: active === box,
      visible: box.matches(":focus-visible"),
      outline: style.outline,
      outlined: Number.parseFloat(style.outlineWidth) > 0 && !["none", "hidden"].includes(style.outlineStyle),
      shadow: style.boxShadow,
      top: anchor.getBoundingClientRect().top,
    }
  })
}

async function earlier(page: Page, state: State) {
  state.older = true
  await page.reload()
  const log = page.getByRole("log", { name: "Messages" })
  await log.getByText("Earlier result old2").waitFor()
  await log.getByText(/^Loading (reply|message)…$/).first().waitFor({ state: "detached" })
  assert.equal(await log.locator("[data-message-id]").count(), 4)
  await page.evaluate(() => document.fonts.ready.then(() => undefined))
  await log.focus()
  await page.keyboard.press("Home")
  const jump = button(page, "Jump to latest")
  await jump.waitFor()
  await page.waitForFunction(() => document.querySelector(".chat-viewport")?.scrollTop === 0)
  const before = await readingFocus(log)
  assert(before.focused)
  const load = button(page, "Load earlier messages")
  await page.keyboard.press("Shift+Tab")
  assert(await load.evaluate(node => node === document.activeElement))
  await check(page, "earlier-button")
  // Keep the new rows in their loading state until focus has been observed.
  const gate = Promise.withResolvers<void>()
  state.olderRead = async (route, _id, _reply, json) => {
    await gate.promise
    await route.fulfill({ json })
  }
  let loading: Awaited<ReturnType<typeof readingFocus>>
  try {
    await page.keyboard.press("Enter")
    await load.waitFor({ state: "detached" })
    loading = await readingFocus(log)
    await log.getByText(/^Loading (reply|message)…$/).nth(7).waitFor()
    await check(page, "earlier-loading")
  } finally {
    state.olderRead = undefined
    gate.resolve()
  }
  await log.getByText("Earlier result old6").waitFor()
  await log.getByText(/^Loading (reply|message)…$/).first().waitFor({ state: "detached" })
  assert.equal(await log.locator("[data-message-id]").count(), 8)
  // Let the last reply's resize observer preserve the reading position before measuring it.
  await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
  const settled = await readingFocus(log)
  await check(page, "earlier-settled")
  await page.keyboard.press("Home")
  const home = await log.evaluate(box => ({ top: box.scrollTop, focused: box === document.activeElement }))
  await page.keyboard.press("Tab")
  const copy = log.locator('[data-message-id="old6"]').getByRole("button", { name: "Copy reply" })
  const next = await copy.evaluate(node => node === document.activeElement)
  await check(page, "earlier-tab")
  console.log("Load earlier focus", page.viewportSize()?.width, { before, loading, settled, home, next })
  for (const sample of [loading, settled]) {
    assert(sample.focused && sample.visible, "Messages must have visible keyboard focus after Load earlier")
    assert(sample.outlined, "Messages must have a visible focus outline")
    assert(Math.abs(sample.top - before.top) <= 2, "Load earlier moved the reading position")
  }
  assert.deepEqual(home, { top: 0, focused: true })
  assert(next, "Tab from Messages must reach the earliest Copy reply")
  await jump.press("Enter")
  await jump.waitFor({ state: "hidden" })
  await atBottom(page)
}

async function homeBeforeReply(page: Page) {
  const reply = Promise.withResolvers<void>()
  await page.route("**/turns/first/reply", async route => {
    await reply.promise
    await route.fallback()
  }, { times: 1 })
  const log = page.getByRole("log", { name: "Messages" })
  const jump = button(page, "Jump to latest")
  let height: number
  try {
    await page.reload()
    await log.locator('[data-message-id="first"]').getByText("Loading reply…").waitFor()
    await log.getByText(/^Loading (reply|message)…$/).nth(1).waitFor({ state: "detached" })
    if (await jump.isVisible()) await jump.press("Enter")
    await atBottom(page)
    await log.focus()
    height = await log.evaluate(box => box.scrollHeight)
    assert(await log.evaluate(box => box.scrollTop > 0))
    // Observe the real key after React handles it, before native scrolling can animate.
    const home = await log.evaluateHandle(box => {
      const result = { focused: false, top: -1 }
      document.addEventListener("keydown", event => {
        if (event.key === "Home" && event.target === box) {
          result.focused = document.activeElement === box
          result.top = box.scrollTop
        }
      }, { once: true })
      return result
    })
    await log.press("Home")
    assert.deepEqual(await home.jsonValue(), { focused: true, top: 0 })
    await home.dispose()
  } finally {
    reply.resolve()
  }
  await log.locator('[data-slot="code-block"][data-variant="code"]').waitFor()
  const resized = await log.evaluate(async box => {
    // Allow the content resize observer to run before reading the next frame.
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    return { height: box.scrollHeight, top: box.scrollTop }
  })
  assert(resized.height > height)
  assert.equal(resized.top, 0)
  await jump.press("Enter")
  await jump.waitFor({ state: "hidden" })
  await atBottom(page)
}

async function stagedFollow(page: Page, onJump = false) {
  const log = page.getByRole("log", { name: "Messages" })
  const jump = button(page, "Jump to latest")
  await atBottom(page)
  assert(await jump.isHidden())
  if (onJump) {
    await log.press("Home")
    await jump.waitFor()
    assert.equal(await log.evaluate(box => box.scrollTop), 0)
  }
  const probe = await log.evaluateHandle((box, onJump) => {
    const first = box.querySelector<HTMLElement>('[data-message-id="old2"]')
    const second = box.querySelector<HTMLElement>('[data-message-id="old1"]')
    if (!first || !second) throw new Error("Missing older rows")
    const height = box.clientHeight
    const sample = { before: -1, top: -1, firstGap: -1, secondGap: -1, trusted: false,
      oldEnd: box.scrollHeight - height, released: 0, growth: 0 }
    const gap = () => box.scrollHeight - box.clientHeight - box.scrollTop
    // Grow a second row after the browser posts the first follow scroll, before React reads it.
    const expand = (event: Event) => {
      if (event.target !== box || box.scrollTop <= sample.before) return
      document.removeEventListener("scroll", expand, true)
      sample.trusted = event.isTrusted
      sample.top = box.scrollTop
      sample.firstGap = gap()
      second.style.paddingBottom = "64px"
      sample.secondGap = gap()
    }
    const begin = () => {
      sample.before = box.scrollTop
      document.addEventListener("scroll", expand, true)
      first.style.paddingBottom = "64px"
    }
    let observer: MutationObserver | undefined
    if (onJump) {
      const row = box.nextElementSibling
      if (!row || !box.parentElement) throw new Error("Missing Jump row")
      observer = new MutationObserver(() => {
        if (row.isConnected) return
        observer?.disconnect()
        // Force the new scroll limit before growing the row, still ahead of the native scroll event.
        sample.released = box.clientHeight - height
        begin()
        sample.growth = gap()
      })
      observer.observe(box.parentElement, { childList: true })
    } else begin()
    return {
      sample,
      clear() {
        observer?.disconnect()
        document.removeEventListener("scroll", expand, true)
        first.style.removeProperty("padding-bottom")
        second.style.removeProperty("padding-bottom")
      },
    }
  }, onJump)
  try {
    if (onJump) {
      await jump.press("Enter")
      await page.waitForFunction(test => test.sample.released > 0, probe)
      const clamp = await probe.evaluate(test => test.sample)
      console.log("Jump follow clamp", clamp.oldEnd, clamp.before, clamp.released, clamp.growth)
      assert(Math.abs(clamp.oldEnd - clamp.released - clamp.before) <= 2)
      assert(clamp.growth > 32)
    }
    await page.waitForFunction(test => test.sample.top > 0, probe)
    const sample = await probe.evaluate(test => test.sample)
    assert(sample.trusted)
    assert(sample.top - sample.before > 32)
    assert(Math.abs(sample.firstGap) <= 2)
    assert(sample.secondGap > 32)
    await atBottom(page)
    assert(await log.evaluate(box => box.scrollTop) - sample.top > 32)
    assert(await jump.isHidden())
  } finally {
    await probe.evaluate(test => test.clear())
    await probe.dispose()
  }
}

async function settled(page: Page, selector: string) {
  await page.waitForFunction(slot => {
    const overlay = document.querySelector(slot)
    return overlay && getComputedStyle(overlay).opacity === "1" && !overlay.hasAttribute("data-entering") &&
      overlay.getAnimations().every(animation => animation.playState === "finished")
  }, selector)
}

async function history(page: Page) {
  await button(page, "New chat").click()
  await page.locator(".chat-welcome").waitFor()
  const open = button(page, "Open history")
  if (await open.isVisible()) {
    await open.press("Enter")
    const close = page.locator('[data-slot="sheet-close"]')
    await close.waitFor()
    await page.waitForFunction(() => document.activeElement?.closest('[data-slot="sheet"]'))
    await settled(page, '[data-slot="sidebar"][data-mobile="true"]')
    await settled(page, '[data-slot="sheet-content"]')
    await close.press("Enter")
    await close.waitFor({ state: "hidden" })
    await open.click()
    await close.waitFor()
    await settled(page, '[data-slot="sidebar"][data-mobile="true"]')
    await settled(page, '[data-slot="sheet-content"]')
    const refreshBox = await button(page, "Refresh history").boundingBox()
    const closeBox = await close.boundingBox()
    assert(refreshBox && closeBox && closeBox.width >= 44 && closeBox.x >= refreshBox.x + refreshBox.width)
  } else {
    const toggle = button(page, "Toggle history")
    await toggle.press("Enter")
    assert.equal(await toggle.getAttribute("aria-expanded"), "false")
    await toggle.press("Enter")
  }
  const row = page.locator('[data-slot="sidebar-menu-button"]').first()
  await row.waitFor()
  await check(page, "history")
  await row.press("Enter")
  await page.locator('[data-slot="code-block"][data-variant="code"]').waitFor()
}

async function workRecovery(page: Page, state: State) {
  await page.evaluate(conversation => {
    const bucket = Object.keys(sessionStorage).find(key => key.startsWith("aboiteau.work.submissions."))
    if (!bucket) throw new Error("Missing recovery bucket")
    sessionStorage.setItem(bucket, JSON.stringify([{ conversation, key: crypto.randomUUID(), kind: "pending",
      startedAt: Date.now(), fingerprint: "0".repeat(64) }]))
  }, state.key)
  await page.reload()
  await page.getByRole("link", { name: /Recover in Work/ }).waitFor()
  await button(page, "Stop turn").waitFor()
  assert.equal(await page.getByRole("textbox", { name: "Message" }).count(), 0)
}

async function approvals(page: Page, state: State) {
  const message = page.getByRole("textbox", { name: "Message" })
  await message.fill("Keep this follow-up")
  const radio = (name: string) => page.getByRole("radio", { name, exact: true })
  const send = button(page, "Send decision")
  await button(page, "View requests").click()
  assert(await page.locator("#questions-heading").evaluate(node => node === document.activeElement))
  assert(await button(page, "Jump to latest").isHidden())
  assert.equal(await page.locator(".chat-layout").evaluate(node => node.scrollTop), 0)
  await page.locator('[data-message-id="second"]').getByText("shell: bun test").waitFor()
  assert.equal(await page.getByText("Another turn").count(), 0)
  assert.equal(await radio("Always allow").count(), 0)
  assert(await send.first().isDisabled())
  await radio("Allow once").first().check()
  await send.first().press("Enter")
  await page.getByText("Sending…", { exact: true }).waitFor()
  assert(await radio("Reject").last().isDisabled())
  assert.equal(await page.getByText("Allowed once.").count(), 0)
  state.release.resolve()
  await page.getByText("Allowed once.").waitFor()
  await radio("Always allow").check()
  await page.getByText("bun test *", { exact: true }).waitFor()
  await send.scrollIntoViewIfNeeded()
  await check(page, "project-scope")
  await send.press("Enter")
  await page.getByText("This request changed or is no longer pending.").waitFor()
  await radio("Allow once").waitFor()
  assert.equal(await radio("Always allow").count(), 0)
  assert.equal(await page.getByRole("radio", { checked: true }).count(), 0)
  await radio("Reject").check()
  const note = page.getByLabel("Reason for the agent (optional)")
  await note.fill(" Use the fixture ")
  await check(page, "reject")
  await send.click()
  await page.getByText("Request rejected.").waitFor()
  await page.getByLabel(/Output format/).fill("JSON")
  await button(page, "Send answer").click()
  await page.getByText(/answer could not be confirmed/).waitFor()
  await button(page, "Send answer").waitFor({ state: "detached" })
  assert.equal(state.answers, 4)
  assert.equal(await message.inputValue(), "Keep this follow-up")
  assert(!await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]).includes("Use the fixture")))
  await message.fill("")
}

async function follow(page: Page, state: State) {
  const message = page.getByRole("textbox", { name: "Message" })
  await message.fill(nextPrompt)
  await message.press("Shift+Enter")
  assert.equal(await message.inputValue(), nextPrompt + "\n")
  if (await page.evaluate(() => matchMedia("(pointer: coarse)").matches)) {
    await message.press("Enter")
    assert.equal(await message.inputValue(), nextPrompt + "\n\n")
    await button(page, "Send message").click()
  } else await message.press("Enter")
  await page.getByText("Waiting for reply…", { exact: true }).waitFor()
  await atBottom(page)
  state.stream.resolve()
  await page.getByText("Running checks").waitFor()
  const handoff = page.getByRole("link", { name: /Review in Work/ })
  assert.equal(await handoff.getAttribute("href"), "/workspace/?" + new URLSearchParams({ conversation: state.key, turn: "second" }))
  await atBottom(page)
  await check(page, "running")
  state.show.resolve()
  await approvals(page, state)
  const stop = button(page, "Stop turn")
  assert.equal(await stop.count(), 1)
  assert(await stop.evaluate(node => !!node.closest('[data-slot="input-group"]')))
  if (page.viewportSize()?.width === 375) await workRecovery(page, state)
  await stop.press("Enter")
  const confirmed = page.getByText("Stop confirmed.", { exact: true })
  await confirmed.waitFor()
  assert(await confirmed.evaluate(node => node === document.activeElement))
  assert(state.stopped)
  const resume = button(page, "Resume work")
  if (page.viewportSize()?.width === 375) assert.equal(await resume.count(), 0)
  else {
    await resume.press("Enter")
    assert(await message.evaluate(node => node === document.activeElement))
  }
  await history(page)
  await earlier(page, state)
  if (page.viewportSize()?.width === 375) {
    await homeBeforeReply(page)
    await stagedFollow(page)
    await stagedFollow(page, true)
  }
  await verifyPrepend(page, state, check, atBottom)
  await verifyJump(page, state.key, check, atBottom)
  if (page.viewportSize()?.width !== 320) await verifySettledReply(page, state.key, check, atBottom)
  const agent = page.locator(".chat-agent")
  await agent.press("Enter")
  const picker = page.getByLabel("Choose agent", { exact: true })
  await picker.waitFor()
  await page.waitForFunction(() => document.activeElement?.closest('[data-slot="popover-content"]'))
  await settled(page, '[data-slot="popover-content"]')
  await page.keyboard.press("Escape")
  await picker.waitFor({ state: "hidden" })
  await page.waitForFunction(() => document.activeElement?.matches(".chat-agent"))
  await agent.click()
  await picker.waitFor()
  await settled(page, '[data-slot="popover-content"]')
  await check(page, "agents")
  await picker.selectOption("group/default")
  await button(page, "Switch agent").click()
  await page.locator(".chat-agent").getByText("Team assistant").waitFor()
  assert.equal(page.url(), origin + "/chat/")
  assert.equal(await page.locator(".chat-history button").count(), 0)
  assert.equal(await page.locator(".chat-user").count(), 0)
  await page.goto(origin + "/chat/?" + new URLSearchParams({ conversation: state.key }))
  await page.getByText("This conversation belongs to another agent.").waitFor()
  assert.equal(await page.locator(".chat-user").count(), 0)
  assert.equal(state.writes, 2)
  assert.deepEqual(state.unexpected, [])
}

if (screenshots) await mkdir(screenshots, { recursive: true })
const browser = await chromium.launch({ executablePath: Bun.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined })
try {
  await deliberateSend(browser)
  for (const width of [1280, 375, 320]) {
    const context = await browser.newContext({ viewport: { width, height: width === 1280 ? 830 : 680 },
      hasTouch: width < 800, permissions: ["clipboard-read", "clipboard-write"], serviceWorkers: "block" })
    const { state, handle } = fixture()
    await context.route("**/*", handle)
    const page = await context.newPage()
    page.on("pageerror", error => state.unexpected.push(error.message))
    page.setDefaultTimeout(8000)
    await recover(page, state)
    await follow(page, state)
    await context.close()
    console.log("Chat journeys passed at " + width)
  }
} finally {
  await browser.close()
}
