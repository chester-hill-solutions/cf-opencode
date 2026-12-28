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
const models = ["Small", "Large"].map(name => ({ name, ref: "fixture/" + name.toLowerCase(), providerID: "fixture", id: name.toLowerCase(), enabled: true }))

const fakeKey = "fixture-secret-never-return"
const root = "/api/agent/integrations"
const login = root + "/opencode/connect/oauth"

function catalogueCache(route: Route) {
  return { status: new URL(route.request().url()).search === "?refresh=1" ? "live" : "cached", asOf: Date.now() }
}

function availableModels(connected: boolean) {
  const variants = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "preview"].map(id => ({
    name: "Large", id: "large", providerID: "fixture", ref: "fixture/large#" + id, enabled: true,
  }))
  const extra = { providerID: "new", id: "release/latest", ref: "new/release/latest", name: "Latest preview", enabled: true }
  return [...models, ...variants, ...(connected ? [extra] : [])]
}

function providerFixtures(state: { catalogue: boolean; providers: boolean }) {
  let connected = false
  let signedIn = false
  let cancelled = false
  let switching = false
  return {
    "GET /api/agent/models": (route: Route) => state.catalogue
      ? route.fulfill({ json: { models: availableModels(connected), cache: catalogueCache(route) } })
      : route.fulfill({ status: 503, json: {} }),
    ["GET " + root]: (route: Route) => state.providers ? route.fulfill({ json: { cache: catalogueCache(route), data: [
      { id: "new", name: "New provider", methods: [{ id: "key", label: "API key", type: "key" }],
        connections: connected ? [{ type: "key", id: "first" }] : [] },
      { id: "opencode", name: "OpenCode", methods: [{ id: "device", label: "OpenCode account", type: "oauth" }],
        connections: signedIn ? [{ type: "oauth", id: "second", needsAuth: !switching || undefined }] : [] },
    ] } }) : route.fulfill({ status: 503, json: {} }),
    ["POST " + root + "/new/connect/key"]: (route: Route) => {
      const body = route.request().postDataJSON()
      if (body.key === "reject") return route.fulfill({ status: 400, json: { error: fakeKey } })
      assert.deepEqual(body, connected ? { key: fakeKey, replace: "first" } : { key: fakeKey })
      connected = true
      return route.fulfill({ json: { ok: true } })
    },
    ["DELETE " + root + "/new/connections/first"]: (route: Route) => {
      connected = false
      return route.fulfill({ json: { ok: true } })
    },
    ["POST " + login]: (route: Route) => {
      switching = signedIn
      assert.deepEqual(route.request().postDataJSON(), switching ? { methodID: "device", replace: "second" } : { methodID: "device" })
      return route.fulfill({ json: {
        attemptID: "sample", url: "https://example.invalid/approve", instructions: "Enter TEST when prompted.",
        mode: cancelled && !switching ? "code" : "auto", time: { created: Date.now(), expires: Date.now() + 60_000 },
      } })
    },
    ["POST " + login + "/sample"]: (route: Route) => {
      assert.deepEqual(route.request().postDataJSON(), {})
      return route.fulfill({ json: { status: signedIn ? "complete" : "pending" } })
    },
    ["DELETE " + login + "/sample"]: (route: Route) => {
      cancelled = true
      return route.fulfill({ json: { ok: true } })
    },
    ["POST " + login + "/sample/complete"]: (route: Route) => {
      assert.deepEqual(route.request().postDataJSON(), { code: "test-code" })
      signedIn = true
      return route.fulfill({ json: { ok: true } })
    },
  }
}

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
  const state = { signedIn: false, bound: false, conflict: true, unavailable: false, catalogue: true, providers: true, writes: [] as unknown[], unexpected: [] as string[] }
  let prefs: AgentPreferences = {
    workspaceRepo: "", workspaceBranch: "main", model: "fixture/small", streaming: true, pollSeconds: 2,
    internet: { mode: "on", hosts: [] },
    internetBounds: { mode: "filtered", hosts: ["[a-z0-9-]+\\.example\\.com"] },
    policyBounds: { dailyBudgetUSD: 20, maxContainers: 5, permissions: { allow: ["pwd"], ask: [], deny: [] }, mandatoryDeny: ["locked"] },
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
    const { policy, ...defaults } = changes
    prefs = { ...prefs, ...defaults, ...policy, version: prefs.version + 1 }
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
      ...prefs, model: "fixture/small", pollSeconds: 4, version: 1, internet: { mode: "on", hosts: [] },
      permissions: { allow: [], ask: [], deny: ["another-rule"] },
    }
    return route.fulfill({ json: {} })
  }

  function checkProviderRequest(route: Route, path: string) {
    const request = route.request()
    if (path.startsWith("/api/agent/") && path !== AGENT_PREFERENCES_PATH) {
      if (!state.bound || !state.signedIn) state.unexpected.push("unverified provider request")
      if (request.method() !== "GET" && request.headers()["x-csrf-token"] !== csrf) state.unexpected.push("missing provider CSRF")
      if (request.url().includes(fakeKey)) state.unexpected.push("key in URL")
    }
  }

  function scopeCheck(route: Route, path: string) {
    if (!path.startsWith("/api/agent/")) return false
    const expected = owner === email ? "fixture-owner" : "fixture-second"
    return route.request().headers()["x-aboiteau-session-id"] !== expected
  }

  const endpoints: Record<string, (route: Route) => Promise<void>> = {
    "GET /api/session": session,
    "GET /api/auth/config": route => route.fulfill({ json: { slack: false, signup: true } }),
    "POST /api/auth/sign-in/email": signInOwner,
    "POST /api/auth/sign-out": route => { state.signedIn = false; return route.fulfill({ json: {} }) },
    ["GET " + AGENT_PREFERENCES_PATH]: preferences,
    "GET /api/agent/connections/github": route => route.fulfill({ json: { revision: "fixture", connection: null } }),
    "GET /api/agent/connections/github/code": route => route.fulfill({ json: { revision: "fixture", connection: null } }),
    ["PUT " + AGENT_PREFERENCES_PATH]: preferences,
    ...providerFixtures(state),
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
    if (scopeCheck(route, path)) return route.fulfill({ status: 401, json: {} })
    checkProviderRequest(route, path)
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
  assert(await modelBox(page).isHidden())
  fixture.bound = true
  await button(page, "Try again").click()
  await modelBox(page).waitFor()
}

const modelBox = (page: Page) => page.getByRole("combobox", { name: "Default model", exact: true })
const selected = (page: Page) => page.locator("#model-status strong")

async function chooseModel(page: Page, ref: string) {
  const model = modelBox(page)
  await model.click()
  await model.fill(ref)
  const option = page.getByRole("option").filter({ hasText: ref }).first()
  await option.waitFor()
  await option.click()
  await selected(page).and(page.getByText(ref, { exact: true })).waitFor()
  assert.equal(await selected(page).textContent(), ref)
}

async function effort(page: Page) {
  const model = modelBox(page)
  await model.click()
  await model.fill("absent")
  await page.getByText("No matching models").waitFor()
  await model.fill("fixture/large")
  await page.getByRole("option").filter({ hasText: "Adjustable effort" }).waitFor()
  assert.equal(await page.getByRole("option").count(), 2)
  await model.press("ArrowDown")
  await model.press("Enter")
  const dial = page.getByRole("slider", { name: "Reasoning effort" })
  await dial.waitFor()
  assert.equal(await dial.getAttribute("aria-valuetext"), "Default")
  await dial.press("End")
  assert.equal(await selected(page).textContent(), "fixture/large#max")
  await dial.press("ArrowLeft")
  assert.equal(await dial.getAttribute("aria-valuetext"), "Extra high")
  await dial.locator('[data-stop="5"]').click()
  assert.equal(await selected(page).textContent(), "fixture/large#high")
  await inspectLayout(page, "effort")
  await button(page, "Refresh models").click()
  await dial.waitFor()
  assert.equal(await dial.getAttribute("aria-valuetext"), "High")
}

async function checkKeyPosition(page: Page) {
  const key = page.getByLabel("API key", { exact: true })
  const bounds = await key.boundingBox()
  const footer = await page.locator(".save-footer").boundingBox()
  assert(bounds && footer && bounds.y > 0 && bounds.y + bounds.height <= footer.y, "API key field must clear the save bar " + JSON.stringify({ bounds, footer, viewport: page.viewportSize() }))
}

async function connections(page: Page, fixture: Fixture) {
  const provider = page.getByLabel("Connect a provider", { exact: true })
  const key = page.getByLabel("API key", { exact: true })
  const save = button(page, "Save API key")
  const warning = page.getByText(/Repository code may access provider credentials at runtime/)
  await warning.waitFor()
  await page.locator("#model-status").filter({ hasText: "Cached" }).waitFor()
  await provider.selectOption("new")
  await button(page, "Add API key").press("Enter")
  assert(await warning.isVisible())
  await checkKeyPosition(page)
  await page.keyboard.press("Tab")
  assert(await key.evaluate(input => document.activeElement === input))
  assert.equal(await key.getAttribute("type"), "password")
  assert.equal(await key.getAttribute("autocomplete"), "off")
  await checkKeyPosition(page)
  await inspectLayout(page, "add-key")
  await key.fill("reject")
  await save.click()
  await page.getByRole("alert").filter({ hasText: "provider change" }).waitFor()
  assert(!(await page.content()).includes(fakeKey))
  await provider.selectOption("new")
  await button(page, "Add API key").click()
  assert.equal(await key.inputValue(), "")
  await key.fill(fakeKey)
  await key.press("Enter")
  await button(page, "Replace API key").click()
  assert.equal(await key.inputValue(), "")
  await key.fill(fakeKey)
  await button(page, "Confirm replacement").click()
  await button(page, "Replace API key").waitFor()
  assert(!await page.evaluate(secret => JSON.stringify([localStorage, sessionStorage]).includes(secret), fakeKey))
  await inspectLayout(page, "connected")
  await page.locator("#model-status").filter({ hasText: "Live" }).waitFor()
  await chooseModel(page, "new/release/latest")
  fixture.catalogue = false
  await button(page, "Refresh models").click()
  await button(page, "Retry catalogue").waitFor()
  assert.equal(await selected(page).textContent(), "new/release/latest")
  fixture.catalogue = true
  await button(page, "Disconnect").click()
  await button(page, "Confirm disconnect").click()
  await page.getByText(/isn’t currently available/).waitFor()
  assert.equal(await selected(page).textContent(), "new/release/latest")
  await button(page, "Discard changes").click()
  assert.equal(await selected(page).textContent(), "fixture/small")
  fixture.providers = false
  await page.locator("#providers").getByRole("button", { name: "Refresh" }).click()
  await button(page, "Retry providers").waitFor()
  fixture.providers = true
  await button(page, "Retry providers").click()
  await button(page, "Sign in to OpenCode").click()
  const link = page.getByRole("link", { name: /Open sign-in page/ })
  await link.waitFor()
  assert.equal(await link.getAttribute("href"), "https://example.invalid/approve")
  assert.equal(await link.getAttribute("rel"), "noopener noreferrer")
  await inspectLayout(page, "oauth")
  await button(page, "Cancel").click()
  await page.getByText("Sign-in cancelled.").waitFor()
  await button(page, "Sign in to OpenCode").click()
  await page.getByLabel("Authorization code").fill("test-code")
  await button(page, "Submit code").click()
  await page.getByText("Sign-in required").waitFor()
  await button(page, "Sign in again").click()
  await button(page, "Continue with OpenCode account").click()
  await page.getByText("Sign-in finished.").waitFor()
  await button(page, "Switch account").waitFor()
  assert.equal(fixture.writes.length, 0)
}

async function configure(page: Page, fixture: Fixture) {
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
  await effort(page)
  await save.click()
  await verifyFresh(page)
  assert.deepEqual(fixture.writes, [
    { expectedVersion: 7, workspaceRepo: repo, workspaceBranch: "main", model: "fixture/small", streaming: true, pollSeconds: 2 },
    { expectedVersion: 8, workspaceRepo: "", workspaceBranch: "main", model: "fixture/large#high", streaming: true, pollSeconds: 3 },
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
  await page.getByText("Workspace inspection and diagnostics", { exact: true }).press("Enter")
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
    model: "fixture/large#high", streaming: false, pollSeconds: 6,
  })
  await page.getByText(/New workspaces use the default in/).waitFor({ state: "attached" })
  await page.goto(origin + "/settings/")
  await page.getByLabel("GitHub repository URL").waitFor()
  assert.equal(await page.getByLabel("GitHub repository URL").inputValue(), repo)
  assert.equal(await page.getByLabel("Base branch").inputValue(), "release/v2")
}

async function editPolicy(page: Page, fixture: Fixture) {
  const budget = page.locator("#dailyBudgetUSD")
  const limits = page.locator("#maxContainers")
  const ask = page.locator("#ask")
  const deny = page.locator("#deny")
  const save = button(page, "Save settings")
  assert.equal(await deny.inputValue(), "private-rule")
  await ask.fill("test *\ntest *")
  await save.click()
  await page.getByRole("alert").filter({ hasText: "duplicate patterns" }).waitFor()
  assert.equal(await ask.getAttribute("aria-invalid"), "true")
  await button(page, "Restore saved limits and rules").click()
  assert.equal(await ask.inputValue(), "")
  await budget.fill("6.25")
  await limits.fill("2")
  await page.locator("#allow").fill("pwd")
  await ask.fill("test *")
  await deny.fill("private-rule\nextra-rule")
  await button(page, "Refresh models").click()
  await page.locator("#model-status").filter({ hasText: "Live" }).waitFor()
  assert.equal(await budget.inputValue(), "6.25")
  const before = fixture.writes.length
  fixture.conflict = true
  await save.click()
  await page.getByRole("alert").filter({ hasText: "changed elsewhere" }).waitFor()
  assert.equal(await ask.inputValue(), "test *")
  await button(page, "Discard edits and reload").click()
  await page.getByText("loaded", { exact: true }).waitFor()
  assert.equal(await budget.inputValue(), "10")
  await budget.fill("6.25")
  await limits.fill("2")
  await page.locator("#allow").fill("pwd")
  await ask.fill("test *")
  await deny.fill("private-rule\nextra-rule")
  await inspectLayout(page, "policy")
  await save.click()
  await page.getByText("saved", { exact: true }).first().waitFor()
  assert.equal(fixture.writes.length, before + 2)
  await page.reload()
  assert.equal(await budget.inputValue(), "6.25")
  assert.equal(await limits.inputValue(), "2")
  assert.equal(await ask.inputValue(), "test *")
  assert.equal(await deny.inputValue(), "private-rule\nextra-rule")
  assert.equal(await page.locator("#allow").inputValue(), "pwd")
}

const mode = (page: Page, name: string) => page.getByRole("radio", { name, exact: true })

async function internetAccess(page: Page, fixture: Fixture) {
  const save = button(page, "Save settings")
  const host = page.getByLabel("Test a destination")
  const rules = page.getByLabel("Allowed host patterns")
  const preview = page.locator("#destination-result")
  assert(await mode(page, "On").isChecked())
  await mode(page, "On").press("ArrowRight")
  assert(await mode(page, "Off").isChecked())
  await save.click()
  await page.getByText("saved", { exact: true }).first().waitFor()
  await page.reload()
  assert(await mode(page, "Off").isChecked())
  await mode(page, "Regex filtered").check()
  const requests: string[] = []
  const capture = (request: { url(): string }) => { requests.push(request.url()) }
  await page.locator("#model-status").filter({ hasText: "Cached" }).waitFor()
  page.on("request", capture)
  const before = fixture.writes.length
  await rules.fill("[invalid")
  await save.click()
  assert.equal(await rules.getAttribute("aria-invalid"), "true")
  assert.equal(fixture.writes.length, before)
  const patterns = "api\\.example\\.com\nother\\.example\\.org"
  await rules.fill(patterns)
  await host.fill("API.EXAMPLE.COM")
  await host.press("Enter")
  await preview.getByText("Allowed by draft").waitFor()
  await host.fill("other.example.org")
  await preview.getByText("Blocked by draft").waitFor()
  await host.fill("api.example.com.org")
  await preview.getByText("Blocked by draft").waitFor()
  await host.fill("https://api.example.com/private")
  await preview.getByText(/without a scheme/).waitFor()
  await host.fill("api.example.com")
  await preview.getByText("Allowed by draft").waitFor()
  page.off("request", capture)
  assert.deepEqual(requests, [])
  await inspectLayout(page, "internet")
  await button(page, "Restore saved limits and rules").click()
  assert(await mode(page, "Off").isChecked())
  await mode(page, "Regex filtered").check()
  await rules.fill(patterns)
  await save.click()
  await page.getByText("saved", { exact: true }).first().waitFor()
  assert.equal(fixture.writes.length, before + 1)
  const write = fixture.writes.at(-1) as Record<string, unknown>
  assert.deepEqual(write.internet, { mode: "filtered", hosts: patterns.split("\n") })
  assert(!Object.hasOwn(write, "policy"))
  await page.reload()
  assert(await mode(page, "Regex filtered").isChecked())
  assert.equal(await rules.inputValue(), patterns)
  assert.equal(await host.inputValue(), "")
}

async function manage(page: Page, fixture: Fixture) {
  fixture.catalogue = false
  await page.goto(origin + "/settings/")
  const model = modelBox(page)
  const retry = button(page, "Retry catalogue")
  await retry.waitFor()
  assert(await model.isDisabled())
  assert.equal(await selected(page).textContent(), "fixture/large#high")
  fixture.catalogue = true
  await retry.click()
  await page.locator("#model-status").filter({ hasText: "Live" }).waitFor()
  assert.equal(await page.getByRole("slider", { name: "Reasoning effort" }).getAttribute("aria-valuetext"), "High")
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
  const body = { expectedVersion: 9, workspaceRepo: "", workspaceBranch: "main", model: "fixture/large#high", streaming: false, pollSeconds: 6 }
  assert.deepEqual(fixture.writes.slice(2), [body, body])
  await githubDefault(page, fixture)
  await editPolicy(page, fixture)
  await internetAccess(page, fixture)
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
  assert.equal(await page.locator("#deny").inputValue(), "another-rule")
  assert(await mode(page, "On").isChecked())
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
      await connections(page, fixture)
      await configure(page, fixture)
      await verifyRecovery(page)
      await manage(page, fixture)
      await switchOwner(page, fixture)
      assert.deepEqual(fixture.unexpected, [])
      console.log("PASS agent preferences and new conversation at " + width + "px")
    } finally { await context.close() }
  }
} finally { await browser.close() }
