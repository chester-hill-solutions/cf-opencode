import assert from "node:assert/strict"
import { setTimeout as delay } from "node:timers/promises"
import type { Locator, Page, Request, Route } from "playwright"
import { githubAppAuthorize } from "../src/github-app"
import { githubCodePath, githubConnectionPath, githubStartPath, type GithubConnection } from "../src/agent-github-contract"

const repository = "https://github.com/test/project"
const token = "github_pat_" + "notasecret".repeat(7)

type Approval = {
  requestId: string
  leaseId: string | null
  attemptId: string | null
  receiptId: string | null
  agentId: string
  actorId: string
  decidedBy: string | null
  operation: string
  resource: string
  revision: string
  state: "pending" | "approved" | "denied"
  leaseState: "active" | "revoked" | null
  attemptState: null
  reason: null
  createdAt: number
  decidedAt: number | null
  expiresAt: number
  unresolved: boolean
}

type CheckStage = "entered" | "sending409" | "fulfilled409" | "rejected409"

export function githubFixture() {
  const checks = new Map<Request, CheckStage>()
  let current = { revision: "initial", connection: null as { login: string; resource: string } | null }
  const approvals: Approval[] = []
  const approval = (requestId: string, revision: string): Approval => ({
    requestId, leaseId: null, attemptId: null, receiptId: null, agentId: "default", actorId: "fixture-owner",
    decidedBy: null, operation: "github.repository.inspect", resource: "test/project", revision,
    state: "pending", leaseState: null, attemptState: null, reason: null,
    createdAt: Date.now(), decidedAt: null, expiresAt: Date.now() + 300_000, unresolved: false,
  })
  let fail = true
  const save = async (route: Route) => {
    const body = route.request().postDataJSON()
    assert.deepEqual(body, { expectedRevision: current.revision, token, repository })
    if (fail) {
      fail = false
      return route.fulfill({ status: 422, json: { error: token } })
    }
    const connected = Boolean(current.connection)
    current = { revision: crypto.randomUUID(), connection: { login: connected ? "second" : "first", resource: "test/project" } }
    if (!connected) {
      approvals.push(approval("req_fixture_allow", current.revision), approval("req_fixture_deny", current.revision))
    }
    return route.fulfill({ json: { ...current, inspectionApprovals: true } })
  }
  const code = { revision: "initial", connection: null as { login: string; resource: string; verifiedAt: number } | null }
  const routes = {
    ["GET " + githubConnectionPath]: (route: Route) => route.fulfill({ json: { ...current, inspectionApprovals: true } }),
    ["GET /api/agent/credential-consents"]: (route: Route) => route.fulfill({ json: { items: approvals } }),
    ["POST /api/agent/credential-consents/decision"]: (route: Route) => {
      const body = route.request().postDataJSON() as { requestId?: string; decision?: string }
      const item = approvals.find(candidate => candidate.requestId === body.requestId)
      assert(item, "Unknown approval request")
      assert(["allow", "deny", "revoke"].includes(String(body.decision)))
      item.decidedBy = "fixture-owner"
      item.decidedAt = Date.now()
      if (body.decision === "allow") {
        item.state = "approved"
        item.leaseState = "active"
      } else if (body.decision === "deny") {
        item.state = "denied"
        item.leaseState = null
      } else {
        item.leaseState = "revoked"
      }
      return route.fulfill({ json: item })
    },
    ["GET " + githubCodePath]: (route: Route) => route.fulfill({ json: code }),
    ["PUT " + githubConnectionPath]: save,
    ["POST " + githubConnectionPath]: async (route: Route) => {
      const request = route.request()
      checks.set(request, "entered")
      assert.deepEqual(request.postDataJSON(), { expectedRevision: current.revision })
      if (current.connection?.login === "second") {
        checks.set(request, "sending409")
        try {
          await route.fulfill({ status: 409, json: { error: token } })
          checks.set(request, "fulfilled409")
        } catch (error) {
          checks.set(request, "rejected409")
          throw error
        }
        return
      }
      return route.fulfill({ json: { revision: current.revision, accessible: true } })
    },
    ["DELETE " + githubConnectionPath]: (route: Route) => {
      assert.deepEqual(route.request().postDataJSON(), { expectedRevision: current.revision })
      current = { revision: crypto.randomUUID(), connection: null }
      return route.fulfill({ json: current })
    },
  }
  return { routes, checks }
}

async function panelState(panel: Locator) {
  const check = panel.getByRole("button", { name: "Check repository access", exact: true })
  const visible = (locator: Locator) => locator.filter({ visible: true }).count().then(count => count > 0)
  const [alerts, refresh, second, checking, controls] = await Promise.all([
    panel.getByRole("alert").filter({ visible: true }).evaluateAll(items => ({
      alert: items.length > 0,
      alertFocused: items.some(item => item === document.activeElement),
    })),
    visible(panel.getByText(/Refresh the connection/)),
    visible(panel.getByText("@second", { exact: true })),
    visible(panel.getByRole("button", { name: "Checking…", exact: true })),
    check.evaluateAll(buttons => buttons.map(button => ({
      disabled: button.matches(':disabled, [aria-disabled="true"]'),
      focused: button === document.activeElement,
    }))),
  ])
  return { ...alerts, refresh, second, checking, controls }
}

export async function githubJourney(page: Page, snapshot: (page: Page, name: string) => Promise<void>,
  checks: ReadonlyMap<Request, CheckStage>) {
  const panel = page.locator("#github")
  const press = (name: string) => panel.getByRole("button", { name, exact: true }).press("Enter")
  const secret = panel.getByLabel("Fine-grained GitHub token")
  await press("View GitHub connection")
  await panel.getByText(/authorization isn’t configured here/).waitFor()
  assert.equal(await panel.getByText("Connect with GitHub").count(), 0)
  await press("Connect GitHub")
  assert(await page.getByLabel("Choose agent").isDisabled())
  await panel.getByLabel("Repository to check").fill(repository)
  assert.equal(await secret.getAttribute("type"), "password")
  await secret.fill(token)
  await secret.press("Enter")
  await panel.getByText(/GitHub rejected/).waitFor()
  assert.equal(await secret.inputValue(), "")
  assert(!await panel.innerText().then(value => value.includes(token)))
  await snapshot(page, "github-connect")
  await secret.fill(token)
  await press("Verify and connect")
  await panel.getByText("@first").waitFor()
  await panel.getByRole("heading", { name: "Repository inspection approvals" }).waitFor()
  const allowRow = panel.locator(".github-consent-list li", { hasText: "req_fixture_allow" })
  const denyRow = panel.locator(".github-consent-list li", { hasText: "req_fixture_deny" })
  await allowRow.getByText("Waiting for owner").waitFor()
  await allowRow.getByRole("button", { name: "Allow once for test/project", exact: true }).press("Enter")
  await panel.getByText(/Approved once\./).waitFor()
  await allowRow.getByText("Approved — one use available").waitFor()
  await allowRow.getByRole("button", { name: "Revoke for test/project", exact: true }).press("Enter")
  await panel.getByRole("alertdialog", { name: "Revoke approval for test/project" }).waitFor()
  await panel.getByRole("button", { name: "Confirm revoke", exact: true }).press("Enter")
  await panel.getByText(/Access revoked\./).waitFor()
  await allowRow.getByText("Revoked").waitFor()
  await denyRow.getByRole("button", { name: "Deny for test/project", exact: true }).press("Enter")
  await panel.getByText(/Denied\./).waitFor()
  await denyRow.getByText("Denied", { exact: true }).waitFor()
  await snapshot(page, "github-consent")
  assert(!await panel.innerText().then(value => value.includes(token)))
  await press("Check repository access")
  await panel.getByText(/GitHub returned/).waitFor()
  await snapshot(page, "github-check")
  await page.reload()
  await press("View GitHub connection")
  await panel.getByText("@first").waitFor()
  await press("Replace connection")
  await secret.fill(token)
  await press("Confirm replacement")
  await panel.getByText("@second").waitFor()
  const endpoint = new URL(githubConnectionPath, page.url()).href
  const posts: Request[] = []
  const observe = (request: Request) => {
    if (request.method() === "POST" && request.url() === endpoint) posts.push(request)
  }
  let phase = "press"
  page.on("request", observe)
  try {
    await press("Check repository access")
    phase = "refresh"
    await panel.getByText(/Refresh the connection/).waitFor()
    phase = "source"
    assert.equal(posts.length, 1, "Expected one replacement access check")
    const stage = posts[0] && checks.get(posts[0])
    assert(stage === "sending409" || stage === "fulfilled409", "Expected the replacement fixture conflict")
  } catch (error) {
    try {
      // The outer scope guard can also return 409. Snapshot each POST before probing the DOM.
      const requests = posts.map(request => ({
        fixture: checks.get(request) ?? "unseen",
        failed: Boolean(request.failure()),
        status: request.existingResponse()?.status() ?? null,
      }))
      const postFailure = await Promise.race([panelState(panel), delay(500, null, { ref: false })]).catch(() => null)
      console.error("GitHub replacement check", JSON.stringify({ viewport: page.viewportSize(), phase, requests, postFailure }))
    } catch {
      // Even a failed diagnostic must preserve the original Playwright error.
    }
    throw error
  } finally {
    page.off("request", observe)
  }
  assert.equal(await panel.getByText("@second").count(), 0)
  await press("View GitHub connection")
  await press("Disconnect GitHub")
  await press("Cancel")
  await press("Disconnect GitHub")
  await press("Confirm disconnect")
  await panel.getByText(/Disconnected\./).waitFor()
  assert(!await page.evaluate(() => JSON.stringify([sessionStorage, localStorage, document.body.innerText]).includes("github_pat_")))
  await appJourney(page, snapshot)
}

const installURL = "https://github.com/apps/fixture/installations/new"
const app = { installURL }
const authorization = "https://github.com/login/oauth/authorize"

async function appFixture(page: Page) {
  const origin = new URL(page.url()).origin
  const saved: GithubConnection = { revision: "initial", connection: null, app }
  const url = await githubAppAuthorize({
    APP_ORIGIN: origin, GITHUB_APP_ID: "123", GITHUB_APP_SLUG: "fixture",
    GITHUB_APP_CLIENT_ID: "sample", GITHUB_APP_CLIENT_SECRET: "synthetic-only",
  }, "test".repeat(10), "test".repeat(12))
  let attempts = 0
  await page.route(origin + githubConnectionPath, route => {
    if (route.request().method() === "GET") return route.fulfill({ json: saved })
    return route.fallback()
  })
  await page.route(origin + githubStartPath, route => {
    const request = route.request()
    assert.equal(request.method(), "POST")
    assert.equal(request.headers()["x-aboiteau-session-id"], "browser-one")
    assert(request.headers()["x-csrf-token"])
    assert(request.headers()["x-aboiteau-agent-scope"])
    assert.deepEqual(request.postDataJSON(), { repository, expectedRevision: saved.revision })
    return route.fulfill({ json: { url } })
  })
  // Exact offline provider intercept. Never contact GitHub or use a real account.
  await page.route(authorization + "**", route => {
    assert.equal(route.request().url(), url)
    attempts++
    if (attempts === 2) {
      saved.connection = { login: "fixture-owner", resource: "test/project", expiresAt: Date.now() + 28_800_000 }
      saved.revision = crypto.randomUUID()
    }
    const result = attempts === 1 ? "cancelled" : "connected"
    // Start a fresh, intercepted navigation from the synthetic consent page.
    // A mocked 302 can bypass the fixture route on the next request in headless Chromium.
    const target = origin + "/settings/?github=" + result + "#github"
    const choice = attempts === 1 ? "Cancel fixture access" : "Grant fixture access"
    return route.fulfill({ contentType: "text/html", body: `<a href="${target}">${choice}</a>` })
  })
  return { saved, attempts: () => attempts }
}

async function appJourney(page: Page, snapshot: (page: Page, name: string) => Promise<void>) {
  const fixture = await appFixture(page)
  const panel = page.locator("#github")
  const button = (name: string) => panel.getByRole("button", { name, exact: true })
  const url = new URL("/settings/?github=connected#github", page.url())
  await page.goto(url.href)
  await panel.getByText(/Couldn’t confirm a new GitHub App/).waitFor()
  assert.equal(new URL(page.url()).search, "")
  await page.locator("#pollSeconds").fill("9")
  await button("Connect with GitHub").press("Enter")
  assert(await button("Authorize GitHub").isDisabled())
  await page.getByRole("button", { name: "Discard changes" }).press("Enter")
  assert(await button("Authorize GitHub").isEnabled())
  const link = panel.getByRole("link", { name: "Install or configure the GitHub App" })
  assert.equal(await link.getAttribute("href"), installURL)
  assert.equal(await link.getAttribute("target"), "_blank")
  const input = panel.getByLabel("Repository to check")
  await input.fill("https://example.invalid/test/project")
  await input.press("Enter")
  assert.equal(fixture.attempts(), 0)
  await input.fill(repository)
  await snapshot(page, "github-app")
  await input.press("Enter")
  await page.getByRole("link", { name: "Cancel fixture access" }).press("Enter")
  await panel.getByText(/authorization cancelled/).waitFor()
  assert.equal(fixture.attempts(), 1)
  await button("Connect with GitHub").press("Enter")
  await input.fill(repository)
  await button("Authorize GitHub").press("Enter")
  await page.getByRole("link", { name: "Grant fixture access" }).press("Enter")
  await panel.getByText("@fixture-owner").waitFor()
  assert.equal(fixture.attempts(), 2)
  assert.equal(new URL(page.url()).search, "")
  assert.equal(new URL(page.url()).hash, "#github")
  assert(await panel.getByText("@fixture-owner").evaluate(el => el.getBoundingClientRect().bottom <= innerHeight))
  await snapshot(page, "github-app-connected")
  assert(fixture.saved.connection)
  fixture.saved.connection.expiresAt = Date.now() - 1000
  await page.reload()
  await button("Reconnect with GitHub").waitFor()
  assert.equal(await button("Check repository access").count(), 0)
  await snapshot(page, "github-app-expired")
  assert(!await page.evaluate(() => JSON.stringify([sessionStorage, localStorage, document.body.innerText]).includes("test".repeat(10))))
  await page.unrouteAll()
  await page.goto(new URL("/settings/", page.url()).href)
}
