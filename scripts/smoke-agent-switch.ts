import assert from "node:assert/strict"
import { mkdir } from "node:fs/promises"
import { resolve } from "node:path"
import { chromium, type BrowserContext, type Page, type Route } from "playwright"

import { githubFixture, githubJourney } from "./smoke-agent-github"
import { management, managementFixture } from "./smoke-agent-management"

const origin = "https://agent-switch.invalid"
const screenshots = Bun.env.AGENT_SWITCH_SCREENSHOTS
const shared = { tenantID: "group", agentID: "default", name: "Team assistant", personal: false, slack: true }
const personal: typeof shared & { role?: "owner" | "admin" } = { tenantID: "mine", agentID: "default", name: "Personal assistant", personal: true, slack: false }

function fixture() {
  const state = {
    active: personal, version: 1, revoked: false, reject: false, pending: false,
    writes: 0, switches: 0, stale: 0, unexpected: [] as string[],
  }
  const agentScope = () => "generation-" + state.version
  const csrf = () => "csrf-" + state.version
  const isShared = () => state.active === shared
  function session(route: Route) {
    const { tenantID, agentID } = state.active
    return route.fulfill({ json: {
      user: { id: "one", email: "one@example.invalid" }, session: { id: "browser-one" }, csrfToken: csrf(),
      agentScope: agentScope(), agents: state.revoked ? [personal] : [personal, shared],
      binding: state.revoked && isShared() ? null : { tenantID, agentID },
    } })
  }
  function activate(route: Route) {
    state.switches++
    if (state.reject) return route.fulfill({ status: 403, json: {} })
    const { tenantID, agentID } = route.request().postDataJSON()
    const target = [personal, shared].find(agent => agent.tenantID === tenantID && agent.agentID === agentID)
    assert(target && (!state.revoked || target === personal))
    state.active = target
    state.version++
    return route.fulfill({ json: { ok: true } })
  }
  function preferences(route: Route) {
    if (state.revoked && isShared()) return route.fulfill({ status: 403, json: {} })
    return route.fulfill({ json: {
      workspaceRepo: "", workspaceBranch: "main", model: state.active.tenantID + "/small", streaming: true,
      pollSeconds: isShared() ? 12 : 3, dailyBudgetUSD: isShared() ? 21 : 5, maxContainers: 2, version: 2,
      permissions: { allow: [], ask: [], deny: [state.active.tenantID + "-private-rule"] },
      internet: { mode: "filtered", hosts: [state.active.tenantID + "\\.example\\.com"] },
      policyBounds: { dailyBudgetUSD: 0, maxContainers: 3, permissions: { allow: null, ask: [], deny: [] }, mandatoryDeny: [] },
    } })
  }
  const { routes: managementRoutes, checks } = managementFixture(() => state.active)
  const { routes: githubRoutes, checks: githubChecks } = githubFixture()
  const routes: Record<string, (route: Route) => Promise<void>> = {
    ...managementRoutes,
    ...githubRoutes,
    "POST /api/session/agent": activate,
    "GET /api/agent/preferences": preferences,
    "GET /api/agent/models": route => route.fulfill({ json: { models: [
      { providerID: state.active.tenantID, id: "small", name: state.active.name, ref: state.active.tenantID + "/small", enabled: true },
    ], cache: { status: "cached", asOf: Date.now() } } }),
    "GET /api/agent/integrations": route => route.fulfill({ json: { data: [
      { id: "fixture", name: state.active.tenantID + " provider", methods: [{ type: "key", id: "key", label: "API key" }],
        connections: isShared() ? [{ id: "shared-credential", type: "key" }] : [] },
    ] } }),
    "GET /api/conversations": route => route.fulfill({ json: { conversations: [] } }),
    "GET /api/usage": route => route.fulfill({ json: { date: "2026-12-12", costUSD: 0, reservedUSD: 0, admittedUSD: 0, budgetUSD: 10 } }),
    "GET /api/work-run-transfers/results": route => route.fulfill({ json: { results: [] } }),
  }
  async function handle(route: Route) {
    const request = route.request()
    const { origin: host, pathname: path } = new URL(request.url())
    if (host !== origin) return route.abort()
    if (!path.startsWith("/api/")) {
      return route.fulfill({ path: resolve(import.meta.dir, "../public", "." + path + (path.endsWith("/") ? "index.html" : "")) })
    }
    if (path === "/api/session") return session(route)
    const headers = request.headers()
    if (headers["x-aboiteau-session-id"] !== "browser-one") state.unexpected.push("missing session guard")
    if (headers["x-aboiteau-agent-scope"] !== agentScope()) {
      state.stale++
      return route.fulfill({ status: 409, json: { code: "agent_scope_changed" } })
    }
    if (request.method() !== "GET") {
      assert.equal(headers["x-csrf-token"], csrf())
      if (path !== "/api/session/agent") state.writes++
    }
    const key = request.method() + " " + path
    if (routes[key]) return routes[key](route)
    state.unexpected.push(key)
    return route.fulfill({ status: 403, json: {} })
  }
  return { state, handle, checks, githubChecks }
}

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true })
const picker = (page: Page) => page.getByLabel("Choose agent", { exact: true })
type State = ReturnType<typeof fixture>["state"]

async function check(page: Page, label: string) {
  const width = page.viewportSize()?.width
  if (screenshots) await page.screenshot({ path: resolve(screenshots, label + "-" + width + ".png"), animations: "disabled" })
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), label + " overflow at " + width)
}

async function verify(page: Page, agent: typeof personal) {
  await page.locator("#model-status strong").getByText(agent.tenantID + "/small").waitFor()
  assert.equal(await page.locator("#deny").inputValue(), agent.tenantID + "-private-rule")
  assert.equal(await page.locator("#pollSeconds").inputValue(), agent === personal ? "3" : "12")
  assert.equal(await page.locator("#internet").inputValue(), agent.tenantID + "\\.example\\.com")
  assert.equal(await page.locator("#internet-destination").inputValue(), "")
  assert(!await page.locator("#provider-secret").count())
}

async function change(page: Page, agent: typeof personal) {
  await picker(page).selectOption(agent.tenantID + "/" + agent.agentID)
  await Promise.all([page.waitForEvent("framenavigated"), button(page, "Switch agent").press("Enter")])
}

async function switching(context: BrowserContext, state: State) {
  const page = await context.newPage()
  await page.goto(origin + "/settings/")
  await verify(page, personal)
  await check(page, "personal")
  await page.locator("#pollSeconds").fill("19")
  assert(await picker(page).isDisabled())
  await button(page, "Discard changes").click()
  await page.locator("#internet-destination").fill("mine.example.com")
  await page.getByText("Allowed by draft").waitFor()
  await page.locator("#internet").fill("unsaved-host\\.example\\.com")
  await page.getByText("Blocked by draft").waitFor()
  assert(await picker(page).isDisabled())
  await page.locator("#provider").selectOption("fixture")
  await button(page, "Add API key").click()
  await page.locator("#provider-secret").fill("unsubmitted-test-key")
  assert(await picker(page).isDisabled())
  await button(page, "Rename agent").click()
  await page.locator("#agent-name").fill("Private rename draft")
  await button(page, "Manage automations").click()
  await button(page, "Edit schedule").click()
  await page.getByLabel("Task (required)").fill("Private automation draft")
  const other = await context.newPage()
  await other.goto(origin + "/settings/?setup=1")
  await verify(other, personal)
  await change(other, shared)
  await verify(other, shared)
  await button(other, "Rename agent").click()
  await other.getByText(/name is read-only/).waitFor()
  await button(other, "Manage automations").click()
  await other.getByText(/No automations/).waitFor()
  await check(other, "shared")
  assert.equal(other.url(), origin + "/settings/")
  await page.bringToFront()
  await verify(page, shared)
  assert.equal(await page.locator("#agent-name").count(), 0)
  assert.equal(await page.getByLabel("Task (required)").count(), 0)
  assert(!await page.evaluate(() => /Private (rename|automation) draft/.test(JSON.stringify([sessionStorage, localStorage]))))
  assert(!await page.evaluate(() => JSON.stringify([sessionStorage, localStorage]).includes("unsubmitted-test-key")))
  await other.close()
  await page.goto(origin + "/workspace/")
  await page.getByText("Team assistant", { exact: true }).first().waitFor()
  await check(page, "work")
  await change(page, personal)
  await page.getByText("Personal assistant", { exact: true }).first().waitFor()
  await page.goto(origin + "/settings/")
  await verify(page, personal)
  assert.equal(state.switches, 2)
  return page
}

async function recovery(page: Page, state: State) {
  const writes = state.writes
  state.reject = true
  await picker(page).selectOption("group/default")
  await button(page, "Switch agent").click()
  await button(page, "Reload agents").waitFor()
  assert.equal(state.active, personal)
  state.reject = false
  await page.reload()
  await verify(page, personal)
  // A second client switches between a draft and submission. Never replay its PUT.
  await page.locator("#pollSeconds").fill("8")
  await page.locator("#internet").fill("another-host\\.example\\.com")
  state.active = shared
  state.version++
  await button(page, "Save settings").click()
  await verify(page, shared)
  assert(state.stale > 0)
  assert.equal(state.writes, writes)
  state.revoked = true
  await page.reload()
  await page.getByText(/previous agent is no longer available/).waitFor()
  assert(!await page.locator("#model-status").count())
  await check(page, "revoked")
  await change(page, personal)
  await verify(page, personal)
  assert.equal(await picker(page).count(), 0)
  assert.deepEqual(state.unexpected, [])
}

if (screenshots) await mkdir(screenshots, { recursive: true })
const browser = await chromium.launch({ channel: Bun.env.PLAYWRIGHT_CHANNEL, headless: true })
try {
  for (const width of [1280, 375, 320]) {
    const context = await browser.newContext({ viewport: { width, height: 840 }, serviceWorkers: "block" })
    context.setDefaultTimeout(7000)
    const { state, handle, checks, githubChecks } = fixture()
    context.on("page", page => page.on("pageerror", error => state.unexpected.push(error.message)))
    await context.route("**/*", handle)
    try {
      const page = await switching(context, state)
      await management(page, checks, () => { personal.role = "owner" })
      await githubJourney(page, check, githubChecks)
      personal.role = "admin"
      await page.reload()
      await button(page, "Manage automations").click()
      await page.getByText("New daily task").waitFor()
      assert.equal(await button(page, "Webhook").count(), 0)
      assert.equal(await button(page, "View GitHub connection").count(), 0)
      delete personal.role
      await page.reload()
      await verify(page, personal)
      await recovery(page, state)
      console.log("PASS agent naming, automation lifecycle, switching and revoked access at " + width + "px")
    } finally {
      await context.close()
    }
  }
} finally { await browser.close() }
