import assert from "node:assert/strict"
import { mkdir } from "node:fs/promises"
import { resolve } from "node:path"
import { chromium, type Page, type Route } from "playwright"

const origin = "https://inbound.invalid"
const secret = "synthetic-key-fixture"
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true })
const radio = (page: Page, name: string) => page.getByRole("radio", { name, exact: true })
const aliases = { model: "aboiteau-model-1234567890abcdef", agent: "aboiteau-agent-1234567890abcdef" }
const screenshots = Bun.env.CHANNEL_SCREENSHOTS
const agent = { tenantID: "mine", agentID: "one", personal: true, slack: false, role: "owner", name: "Script", workspaceName: "Home" }

function fixture() {
  const state = { enabled: { agent: true, model: true }, role: "owner", allowed: true, model: false, stale: false, calls: 0, unexpected: [] as string[] }
  const keys: { id: string; name: string; mode: string; createdAt: number; expiresAt: number; usedToday: number; dailyRequests: number; alias: string }[] = []
  let revision = 1
  const list = () => ({ revision: String(revision), keys, aliases, enabled: state.enabled, modelAvailable: state.model })
  function access(route: Route) {
    const request = route.request()
    state.calls++
    if (!state.allowed || state.role !== "owner") return route.fulfill({ status: 403, json: {} })
    if (request.method() === "GET") return route.fulfill({ json: list() })
    const data = request.postDataJSON()
    assert.equal(request.headers()["x-csrf-token"], "csrf")
    assert.equal(data.expectedRevision, String(revision))
    revision++
    if (state.stale) return route.fulfill({ status: 409, json: {} })
    if (request.method() === "DELETE") {
      assert.equal(data.id, keys[0]?.id)
      keys.shift()
      return route.fulfill({ json: list() })
    }
    const { mode, name, dailyRequests, expiresDays } = data
    assert.deepEqual(Object.keys(data).sort(), ["dailyRequests", "expectedRevision", "expiresDays", "mode", "name"])
    assert.equal(dailyRequests, 12)
    assert.equal(expiresDays, 3)
    assert(mode === "agent" || (state.model && mode === "model"))
    keys.push({ id: String(revision), name, mode, alias: aliases[mode as keyof typeof aliases],
      createdAt: Date.now(), expiresAt: Date.now() + 259200000, usedToday: 0, dailyRequests })
    return route.fulfill({ json: { ...list(), secret } })
  }

  const responses: Record<string, unknown> = {
    "/api/agent/preferences": {
      workspaceRepo: "", workspaceBranch: "main", model: "fixture/test", pollSeconds: 2, streaming: true,
      dailyBudgetUSD: 5, maxContainers: 1, version: 1, permissions: { allow: [], ask: [], deny: [] },
    },
    "/api/agent/models": { models: [] },
    "/api/agent/integrations": { data: [] },
    "/api/agent/connections/github": { revision: "fixture", connection: null },
    "/api/agent/connections/github/code": { revision: "fixture", connection: null },
  }
  function handle(route: Route) {
    const req = route.request()
    const url = new URL(req.url())
    if (url.origin !== origin) return route.abort()
    const path = url.pathname
    assert(!req.url().includes(secret) && !req.postData()?.includes(secret))
    if (!path.startsWith("/api/")) {
      return route.fulfill({ path: resolve(import.meta.dir, "../public", "." + path + (path.endsWith("/") ? "index.html" : "")) })
    }
    if (path === "/api/session") return route.fulfill({ json: {
      user: { id: "user", email: "owner@example.invalid" }, session: { id: "session" }, csrfToken: "csrf", agentScope: "scope",
      agents: [{ ...agent, role: state.role }, { ...agent, tenantID: "second", workspaceName: "Other", personal: false, role: "member" }],
      binding: { tenantID: "mine", agentID: "one" },
    } })
    assert.equal(req.headers()["x-aboiteau-session-id"], "session")
    assert.equal(req.headers()["x-aboiteau-agent-scope"], "scope")
    if (path === "/api/agent/provider-keys") return access(route)
    if (responses[path]) return route.fulfill({ json: responses[path] })
    state.unexpected.push(path)
    return route.fulfill({ status: 403, json: {} })
  }
  return { state, handle, keys }
}

async function inspect(page: Page, label: string) {
  const width = page.viewportSize()?.width
  if (screenshots) await page.locator(".openai-channel").screenshot({
    path: resolve(screenshots, label + "-" + width + ".png"), animations: "disabled",
  })
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
}

async function form(page: Page, name: string) {
  await page.getByLabel("Key name", { exact: true }).fill(name)
  await page.locator("#channel-daily").fill("12")
  await page.locator("#channel-expiry").fill("3")
}

async function create(page: Page) {
  await button(page, "Create API key").click()
  await button(page, "Show key").waitFor()
  assert.equal(await page.locator("#channel-secret").count(), 0)
  assert(await page.getByLabel("Choose workspace").isDisabled())
  await button(page, "Show key").press("Enter")
  assert.equal(await page.locator("#channel-secret").inputValue(), secret)
  assert(!await page.evaluate(value => JSON.stringify([sessionStorage, localStorage, location.href]).includes(value), secret))
  await button(page, "Close key").click()
  assert(!await page.evaluate(value => document.body.innerHTML.includes(value), secret))
}

async function run(page: Page, { state, keys }: ReturnType<typeof fixture>) {
  await page.goto(origin + "/settings/#channels")
  await button(page, "Manage API keys").click()
  await page.locator(".channel-examples summary").press("Enter")
  const examples = await page.locator(".channel-examples").innerText()
  for (const text of [origin + "/v1", aliases.agent, aliases.model]) assert(examples.includes(text))
  assert(!examples.includes(secret))
  await button(page, "Copy chat example").click()
  await page.getByText("Chat example copied.").waitFor()
  await button(page, "Copy responses example").click()
  await page.getByText("Responses example copied.").waitFor()
  const submit = button(page, "Create API key")
  await form(page, "Coding tool")
  assert(await submit.isDisabled())
  await radio(page, "Agent access").press("Space")
  assert(await submit.isDisabled())
  await page.getByRole("checkbox", { name: /I authorize this key/ }).press("Space")
  await page.locator("#channel-daily").fill("101")
  assert(await submit.isDisabled())
  await page.locator("#channel-daily").fill("12")
  await inspect(page, "agent")
  await create(page)
  assert.equal(keys[0]?.mode, "agent")
  await button(page, "Revoke Coding tool").click()
  await page.locator(".openai-channel").getByRole("button", { name: "Cancel", exact: true }).click()
  assert.equal(keys.length, 1)
  await button(page, "Revoke Coding tool").click()
  await button(page, "Revoke key").click()
  await page.getByText("API key revoked.").waitFor()
  assert.equal(keys.length, 0)
  state.model = true
  await button(page, "Reload keys").click()
  await form(page, "Model client")
  assert(await radio(page, "Model only").isChecked())
  state.stale = true
  await submit.click()
  await page.getByText(/API keys changed elsewhere/).waitFor()
  state.stale = false
  await button(page, "Reload keys").click()
  await form(page, "Model client")
  await create(page)
  assert.equal(keys[0]?.mode, "model")
  await inspect(page, "keys")
  state.enabled = { agent: true, model: false }
  await button(page, "Reload keys").click()
  await page.getByText("This deployment has disabled this access mode.").waitFor()
  assert(await radio(page, "Model only").isDisabled())
  assert(await radio(page, "Agent access").isEnabled())
  assert(!(await page.locator(".channel-examples").textContent())?.includes(aliases.model))
  state.enabled.agent = false
  await button(page, "Reload keys").click()
  await page.getByText(/API access is disabled on this deployment/).waitFor()
  assert.equal(await submit.count(), 0)
  assert(await button(page, "Revoke Model client").isEnabled())
  state.allowed = false
  await button(page, "Reload keys").click()
  await page.getByText(/Only a verified workspace owner/).waitFor()
  const before = state.calls
  for (const role of ["admin", "member", "legacy"]) {
    state.role = role
    await page.reload()
    await page.locator(".workspace-identity").waitFor()
    assert.equal(await button(page, "Manage API keys").count(), 0)
  }
  assert.equal(before, state.calls)
  assert.deepEqual(state.unexpected, [])
}

if (screenshots) await mkdir(screenshots, { recursive: true })
const browser = await chromium.launch({ channel: Bun.env.PLAYWRIGHT_CHANNEL, headless: true })
try {
  for (const width of [1280, 375, 320]) {
    const context = await browser.newContext({ viewport: { width, height: 840 }, serviceWorkers: "block" })
    context.setDefaultTimeout(6000)
    await context.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", { value: { async writeText(value: string) {
        if (!JSON.parse(value).model) throw new Error("Invalid model")
      } } })
    })
    const scenario = fixture()
    await context.route("**/*", scenario.handle)
    const page = await context.newPage()
    page.on("pageerror", error => scenario.state.unexpected.push(error.name))
    page.on("console", message => { if (message.text().includes(secret)) scenario.state.unexpected.push("credential logged") })
    try {
      await run(page, scenario)
      console.log("PASS synthetic OpenAI-compatible channel at " + width + "px")
    } finally { await context.close() }
  }
} finally { await browser.close() }
