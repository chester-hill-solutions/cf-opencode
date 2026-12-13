import assert from "node:assert/strict"
import { mkdir } from "node:fs/promises"
import { resolve } from "node:path"
import { chromium, type Page, type Route } from "playwright"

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

function fixture() {
  const state = {
    key: "", receipt: "", team: false, active: false, stopped: false, outage: false, writes: 0, replay: 0,
    unexpected: [] as string[],
  }
  function turn(id: string) {
    const running = state.active && id === "second"
    const stopped = state.stopped && id === "second"
    return { id, state: running ? "running" : stopped ? "cancelled" : "completed", acceptedAt: new Date().toISOString(),
      queuePosition: null, cancellation: { requested: stopped, observedStop: stopped, settled: stopped } }
  }
  function turns(route: Route) {
    if (state.outage) return route.fulfill({ status: 503, json: {} })
    const ids = state.writes > 1 ? ["second", "first"] : ["first"]
    return route.fulfill({ json: {
      phase: state.active ? "running" : "idle", activeTurnID: state.active ? "second" : null, queueDepth: 0,
      settlementBlocked: false, pendingApprovals: state.active ? 1 : 0, attention: state.active ? "approval" : null,
      slackConnected: false, turns: ids.map(turn),
    } })
  }
  function send(route: Route) {
    const body = route.request().postDataJSON()
    assert.deepEqual(body.workOrder, { retainGoal: true })
    assert.equal(body.delivery, "queue")
    if (state.writes++) {
      assert.equal(body.text, nextPrompt)
      state.active = true
      return route.fulfill({ status: 202, json: { turn: turn("second") } })
    }
    assert.equal(body.text, prompt)
    state.receipt = body.idempotencyKey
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
    "GET turns/first": route => route.fulfill({ json: { turn: { ...turn("first"), workOrder: { goal: prompt } } } }),
    "GET turns/first/reply": route => route.fulfill({ json: { available: true, replay: "retained", reply: answer } }),
    "GET turns/second": route => route.fulfill({ json: { turn: { ...turn("second"), workOrder: { goal: nextPrompt } } } }),
    "GET turns/second/reply": route => route.fulfill({ json: { available: false, replay: "none", reply: "" } }),
    "GET events": route => route.fulfill({ contentType: "text/event-stream",
      body: 'id: 1\nevent: assistant\ndata: {"type":"assistant","turnID":"second","text":"Running checks"}\n\n' }),
    "POST turns/second/cancel": route => {
      state.active = false
      state.stopped = true
      return route.fulfill({ json: { cancellation: turn("second").cancellation } })
    },
  }
  function handleConversation(route: Route, path: string) {
    const [, key, suffix] = /^\/api\/conversations\/([^/]+)\/(.*)$/.exec(path) ?? []
    assert(key && suffix && !state.team)
    const decoded = decodeURIComponent(key)
    assert.match(decoded, /^tenant:mine:agent:default:work-[a-f\d-]{36}$/)
    state.key ||= decoded
    assert.equal(state.key, decoded)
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
      user: { id: "one", email: "one@example.invalid" }, session: { id: "browser-one" },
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
  if (screenshots) await page.screenshot({ path: resolve(screenshots, "chat-" + label + "-" + width + ".png"), animations: "disabled" })
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), label + " overflow at " + width)
}

async function recover(page: Page, state: State) {
  await page.goto(origin + "/chat/")
  const message = page.getByRole("textbox", { name: "Message" })
  await message.waitFor()
  await check(page, "welcome")
  await message.fill(prompt)
  await button(page, "Send message").click()
  await page.getByRole("alert").waitFor()
  await check(page, "recovery")
  assert.equal(await message.inputValue(), prompt)
  await message.fill("Changed request")
  await button(page, "Retry request").click()
  await page.getByText(/Enter the same request text/).waitFor()
  assert.equal(state.replay, 0)
  await message.fill(prompt)
  await button(page, "Retry request").click()
  await page.locator('[data-slot="code-block"][data-variant="code"]').waitFor()
  assert.equal(state.writes, 1)
  assert.equal(state.replay, 1)
  assert.equal(new URL(page.url()).searchParams.get("conversation"), state.key)
  await page.reload()
  await page.locator(".chat-user").getByText(prompt).waitFor()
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
  await page.getByText("Running checks").waitFor()
  const handoff = page.getByRole("link", { name: /Review in Work/ })
  assert.equal(await handoff.getAttribute("href"), "/workspace/?" + new URLSearchParams({ conversation: state.key }))
  await page.waitForFunction(() => {
    const box = document.querySelector(".chat-viewport")
    return box && box.scrollTop + box.clientHeight >= box.scrollHeight - 2
  })
  await check(page, "running")
  await button(page, "Stop turn").click()
  await page.getByText("Stop confirmed.", { exact: true }).waitFor()
  assert(state.stopped)
  await button(page, "New chat").click()
  await page.locator(".chat-welcome").waitFor()
  if (await button(page, "Open history").isVisible()) await button(page, "Open history").click()
  await check(page, "history")
  await page.locator(".chat-history button").first().click()
  await page.locator('[data-slot="code-block"][data-variant="code"]').waitFor()
  await page.locator(".chat-agent summary").click()
  await check(page, "agents")
  await page.getByLabel("Choose agent", { exact: true }).selectOption("group/default")
  await button(page, "Switch agent").click()
  await page.locator(".chat-agent summary").getByText("Team assistant").waitFor()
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
