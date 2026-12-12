import assert from "node:assert/strict"
import { mkdir } from "node:fs/promises"
import { resolve } from "node:path"
import { chromium, type BrowserContext, type Page, type Route } from "playwright"
import { AGENT_PREFERENCES_PATH, type AgentPreferences } from "../src/agent-preferences"
import { workSubmissionScope } from "../web/workspace/work-submissions"

const origin = "https://agent-preferences.invalid"
const assets = resolve(import.meta.dir, "../public")
const screenshots = Bun.env.AGENT_PREFERENCES_SCREENSHOTS
const csrf = "fixture-only-csrf"
const email = "workspace-owner@example.invalid"
const secondEmail = "another-owner@example.invalid"
const repo = "https://github.com/example/project"
const models = ["Small", "Large"].map(name => ({ name, ref: "fixture/" + name.toLowerCase(), providerID: "fixture" }))

function scopedWork(route: Route, key: string) {
  const scoped = /^GET \/api\/conversations\/tenant:sample:agent:default:work-[a-f0-9-]+\/(.+)$/.exec(decodeURIComponent(key))
  if (scoped?.[1] === "turns") return route.fulfill({ json: {
    phase: "idle", activeTurnID: null, queueDepth: 0, settlementBlocked: false,
    checkpointAt: null, sessionID: null, slackConnected: false, pendingApprovals: 0, turns: [],
  } })
  if (scoped?.[1] === "workspace/repository") return route.fulfill({ json: { workspaceRepository: null } })
  if (scoped?.[1] === "turns/old-turn") return route.fulfill({ status: 404, json: {} })
  return undefined
}

async function intercept(context: BrowserContext) {
  const state = { signedIn: false, bound: false, conflict: true, unavailable: false, catalogue: true, writes: [] as unknown[], unexpected: [] as string[] }
  let prefs: AgentPreferences = {
    workspaceRepo: "", workspaceBranch: "main", model: "fixture/small", streaming: true, pollSeconds: 2,
    version: 7, dailyBudgetUSD: 10, maxContainers: 3, permissions: { allow: [], ask: [], deny: ["private-rule"] },
  }
  function preferences(route: Route) {
    const request = route.request()
    if (!state.bound || !state.signedIn) return route.fulfill({ status: 403, json: { error: "workspace access denied" } })
    if (request.method() === "GET") return route.fulfill({ json: prefs })
    if (request.headers()["x-csrf-token"] !== csrf) state.unexpected.push("missing CSRF")
    const { expectedVersion, ...changes } = request.postDataJSON()
    state.writes.push({ expectedVersion, ...changes })
    if (state.unavailable) return route.fulfill({ status: 503, json: {} })
    if (state.conflict) {
      state.conflict = false
      prefs = { ...prefs, version: prefs.version + 1, pollSeconds: 3 }
    }
    if (expectedVersion !== prefs.version) return route.fulfill({ status: 409, json: { error: "conflict" } })
    prefs = { ...prefs, ...changes, version: prefs.version + 1 }
    return route.fulfill({ json: prefs })
  }

  function session(route: Route) {
    if (!state.signedIn) return route.fulfill({ status: 401, json: {} })
    const id = owner === email ? "owner" : "second"
    return route.fulfill({ json: {
      user: { id, email: owner }, session: { id: "fixture-" + id }, csrfToken: csrf,
      binding: state.bound ? { tenantID: id === "owner" ? "sample" : "another", agentID: "default" } : null,
    } })
  }

  let owner = email
  function signInOwner(route: Route) {
    owner = route.request().postDataJSON().email
    state.signedIn = true
    if (owner === secondEmail) prefs = {
      ...prefs, model: "fixture/small", pollSeconds: 4, version: 1,
      permissions: { allow: [], ask: [], deny: ["another-rule"] },
    }
    return route.fulfill({ json: {} })
  }

  const endpoints: Record<string, (route: Route) => Promise<void>> = {
    "GET /api/session": session,
    "GET /api/auth/config": route => route.fulfill({ json: { slack: false, signup: true } }),
    "POST /api/auth/sign-in/email": signInOwner,
    "POST /api/auth/sign-out": route => { state.signedIn = false; return route.fulfill({ json: {} }) },
    ["GET " + AGENT_PREFERENCES_PATH]: preferences,
    ["PUT " + AGENT_PREFERENCES_PATH]: preferences,
    "GET /api/models": route => state.catalogue
      ? route.fulfill({ json: { models, recommended: "fixture/small" } })
      : route.fulfill({ status: 503, json: {} }),
    "GET /api/work-run-transfers/results": route => route.fulfill({ json: { results: [] } }),
    "GET /api/conversations": route => route.fulfill({ json: { conversations: [] } }),
    "GET /api/usage": route => route.fulfill({ json: { date: "2026-12-12", costUSD: 0, reservedUSD: 0, admittedUSD: 0, budgetUSD: 10 } }),
  }
  await context.route("**/*", route => {
    const request = route.request()
    const { pathname: path, origin: host } = new URL(request.url())
    if (host !== origin) return route.abort()
    if (!path.startsWith("/api/")) {
      return route.fulfill({ path: resolve(assets, "." + path + (path.endsWith("/") ? "index.html" : "")) })
    }
    const key = request.method() + " " + path
    if (request.headers().authorization) state.unexpected.push("authorization header")
    const handler = endpoints[key]
    if (handler) return handler(route)
    const work = scopedWork(route, key)
    if (work) return work
    state.unexpected.push(key)
    return route.fulfill({ status: 403, json: {} })
  })
  return state
}

async function inspectLayout(page: Page, name: string) {
  await page.evaluate(() => document.fonts.ready.then(() => true))
  const width = page.viewportSize()?.width
  if (screenshots) await page.screenshot({
    animations: "disabled", fullPage: true, path: resolve(screenshots, name + "-" + width + ".png"),
  })
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  assert(overflow <= 0, name + " overflows by " + overflow + "px at " + width + "px")
}

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true })
type Fixture = Awaited<ReturnType<typeof intercept>>

async function signIn(page: Page, fixture: Fixture) {
  await page.goto(origin + "/onboarding/")
  await page.getByLabel("Email", { exact: true }).fill(email)
  await inspectLayout(page, "sign-in")
  await page.getByLabel("Password", { exact: true }).fill("fixture-password")
  await button(page, "Sign in").click()
  await page.getByRole("alert").filter({ hasText: "agent access" }).waitFor()
  assert(await page.getByLabel("Default model").isHidden())
  fixture.bound = true
  await button(page, "Try again").click()
  await page.getByLabel("Default model").waitFor()
}

async function configure(page: Page, fixture: Fixture) {
  const model = page.getByLabel("Default model")
  const repository = page.getByLabel("GitHub repository URL")
  await page.getByRole("radio", { name: /Use GitHub/ }).check()
  const save = button(page, "Save and open conversation")
  await repository.fill("https://example.invalid/not-github")
  await save.click()
  await page.getByRole("alert").filter({ hasText: "Use a GitHub URL" }).waitFor()
  assert.equal(await repository.getAttribute("aria-invalid"), "true")
  assert(await repository.evaluate(node => document.activeElement === node))
  assert.equal(fixture.writes.length, 0)
  await repository.fill(repo)
  await inspectLayout(page, "onboarding")
  await page.getByRole("radio", { name: /Choose each time/ }).check()
  assert(await repository.isHidden())
  await page.getByRole("radio", { name: /Use GitHub/ }).check()
  assert.equal(await repository.inputValue(), repo)
  await save.press("Enter")
  await page.getByRole("alert").filter({ hasText: "changed elsewhere" }).waitFor()
  assert.equal(await repository.inputValue(), repo)
  await inspectLayout(page, "conflict")
  await button(page, "Discard edits and reload").click()
  await button(page, "Open new conversation").waitFor()
  assert(await repository.isHidden())
  await model.selectOption("fixture/large")
  await save.click()
  await verifyFresh(page)
  assert.deepEqual(fixture.writes, [
    { expectedVersion: 7, workspaceRepo: repo, workspaceBranch: "main", model: "fixture/small", streaming: true, pollSeconds: 2 },
    { expectedVersion: 8, workspaceRepo: "", workspaceBranch: "main", model: "fixture/large", streaming: true, pollSeconds: 3 },
  ])
  await inspectLayout(page, "new-conversation")
  await page.goto(origin + "/onboarding/")
  await button(page, "Open new conversation").click()
  await verifyFresh(page)
  assert.equal(fixture.writes.length, 2)
}

async function verifyFresh(page: Page) {
  const prompt = page.locator("#workspace-prompt")
  await prompt.waitFor()
  assert.equal(await prompt.inputValue(), "")
  assert.equal(page.url(), origin + "/workspace/")
  await page.locator("#workspace-prompt:focus").waitFor()
}

async function verifyRecovery(page: Page) {
  await page.reload()
  await button(page, "New conversation").first().waitFor()
  assert(await page.locator("#workspace-prompt").isHidden())
  const scope = await workSubmissionScope("owner")
  assert(scope)
  const conversation = "tenant:sample:agent:default:work-" + crypto.randomUUID()
  await page.evaluate(({ scope, conversation }) => {
    const pending = { key: crypto.randomUUID(), startedAt: Date.now(), fingerprint: "a".repeat(64), kind: "pending" }
    sessionStorage.setItem(scope, JSON.stringify([{ ...pending, conversation }, { ...pending, conversation: "tenant:sample:agent:previous:work-123" }]))
  }, { scope, conversation })
  await page.goto(origin + "/workspace/?new=1")
  await verifyFresh(page)
  const recover = button(page, "Recover request in " + conversation)
  await recover.waitFor()
  assert.equal(await page.getByRole("button", { name: /^Recover request in/ }).count(), 1)
  await inspectLayout(page, "recovery")
  const linked = "tenant:sample:agent:default:work-" + crypto.randomUUID()
  const query = new URLSearchParams({ conversation: linked, turn: "old-turn" })
  await page.goto(origin + "/workspace/?" + query + "&new=1")
  await page.getByText("This Work turn is no longer retained.").waitFor()
  assert.equal(page.url(), origin + "/workspace/?" + query)
  assert(await page.getByText(linked, { exact: true }).isVisible())
  assert(await recover.isVisible())
  await page.goto(origin + "/workspace/?conversation=tenant:sample:agent:previous:work-123&turn=old-turn&new=1")
  await page.getByRole("alert").filter({ hasText: "another workspace" }).waitFor()
  assert(await page.locator("#workspace-prompt").isHidden())
}

async function githubDefault(page: Page, fixture: Fixture) {
  await page.goto(origin + "/onboarding/")
  await page.getByRole("radio", { name: /Use GitHub/ }).check()
  await page.getByLabel("GitHub repository URL").fill(repo)
  await page.getByLabel("Base branch").fill("release/v2")
  await button(page, "Save and open conversation").click()
  await verifyFresh(page)
  assert.deepEqual(fixture.writes.at(-1), {
    expectedVersion: 10, workspaceRepo: repo, workspaceBranch: "release/v2",
    model: "fixture/large", streaming: false, pollSeconds: 6,
  })
  await page.getByText(/New workspaces use the default in/).waitFor({ state: "attached" })
  await page.goto(origin + "/settings/")
  await page.getByLabel("GitHub repository URL").waitFor()
  assert.equal(await page.getByLabel("GitHub repository URL").inputValue(), repo)
  assert.equal(await page.getByLabel("Base branch").inputValue(), "release/v2")
}

async function manage(page: Page, fixture: Fixture) {
  fixture.catalogue = false
  await page.goto(origin + "/settings/")
  const model = page.getByLabel("Default model")
  const retry = button(page, "Retry catalogue")
  await retry.waitFor()
  assert(await model.isDisabled())
  assert.equal(await model.inputValue(), "fixture/large")
  fixture.catalogue = true
  await retry.click()
  await page.locator("#modelSelect:enabled").waitFor()
  const policy = page.locator("#permissions")
  assert.equal(await policy.locator("textarea,input,select,[contenteditable=true]").count(), 0)
  await policy.getByText("Block · 1 pattern").click()
  assert(await policy.getByText("private-rule").isVisible())
  const poll = page.locator("#pollSeconds")
  await poll.fill("5")
  await button(page, "Discard changes").click()
  assert.equal(await poll.inputValue(), "3")
  assert.equal(fixture.writes.length, 2)
  await page.getByText("Stream progress", { exact: true }).click()
  await poll.fill("6")
  await inspectLayout(page, "settings")
  fixture.unavailable = true
  const save = button(page, "Save settings")
  await save.click()
  await page.getByRole("alert").filter({ hasText: "confirm the save" }).waitFor()
  assert.equal(await poll.inputValue(), "6")
  fixture.unavailable = false
  await save.click()
  await page.getByText("saved", { exact: true }).first().waitFor()
  const body = { expectedVersion: 9, workspaceRepo: "", workspaceBranch: "main", model: "fixture/large", streaming: false, pollSeconds: 6 }
  assert.deepEqual(fixture.writes.slice(2), [body, body])
  await githubDefault(page, fixture)
  await page.locator(".account-menu summary").click()
  await button(page, "Sign out").click()
  await page.getByLabel("Email", { exact: true }).waitFor()
  assert(await poll.isHidden())
}

async function switchOwner(page: Page, fixture: Fixture) {
  await page.getByLabel("Email", { exact: true }).fill(secondEmail)
  await page.getByLabel("Password", { exact: true }).fill("other-fixture-password")
  await button(page, "Sign in").click()
  await page.locator("#connection").getByText(secondEmail).waitFor()
  assert.equal(await page.locator("#pollSeconds").inputValue(), "4")
  const policy = await page.locator("#permissions").textContent()
  assert(policy?.includes("another-rule") && !policy.includes("private-rule"))
  fixture.bound = false
  await page.goto(origin + "/workspace/")
  await page.getByRole("alert").filter({ hasText: "Workspace access unavailable" }).waitFor()
  assert(await button(page, "New conversation").isHidden())
  fixture.bound = true
  await button(page, "Try again").click()
  await button(page, "New conversation").waitFor()
  assert(await page.getByRole("button", { name: /^Recover request in/ }).isHidden())
  assert(await page.locator("#workspace-prompt").isHidden())
}

if (screenshots) await mkdir(screenshots, { recursive: true })
const browser = await chromium.launch({ headless: true, channel: Bun.env.PLAYWRIGHT_CHANNEL })
try {
  for (const width of [1280, 375, 320]) {
    const context = await browser.newContext({ viewport: { width, height: 840 }, serviceWorkers: "block" })
    try {
      const fixture = await intercept(context)
      const page = await context.newPage()
      page.setDefaultTimeout(6000)
      page.on("pageerror", error => fixture.unexpected.push(error.message))
      page.on("dialog", dialog => { fixture.unexpected.push(dialog.type()); void dialog.dismiss() })
      await signIn(page, fixture)
      await configure(page, fixture)
      await verifyRecovery(page)
      await manage(page, fixture)
      await switchOwner(page, fixture)
      assert.deepEqual(fixture.unexpected, [])
      console.log("PASS agent preferences and new conversation at " + width + "px")
    } finally { await context.close() }
  }
} finally { await browser.close() }
