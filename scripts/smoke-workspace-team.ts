import assert from "node:assert/strict"
import { mkdir } from "node:fs/promises"
import { resolve } from "node:path"
import { chromium, type Page, type Route } from "playwright"
import { exerciseSlack } from "./smoke-slack-access"

const origin = "https://membership.invalid"
const capture = Bun.env.TEAM_SCREENSHOTS
const token = "synthetic-test-only-not-a-credential"
const guest = "invited@example.invalid"
const owner = { userID: "one", email: "owner@example.invalid", role: "owner" }
const third = { userID: "three", email: "teammate@example.invalid", role: "member" }
const other = { userID: "two", email: "member@example.invalid", role: "member" }
const personal = { tenantID: "mine", agentID: "main", name: "Writer", workspaceName: "Home", role: "owner", personal: true, slack: false }
const shared = { ...personal, tenantID: "group", workspaceName: "Design", personal: false, role: "member" }

export const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true })

export async function inspect(page: Page, section: string, file: string) {
  const width = page.viewportSize()?.width
  if (capture) await page.locator(section).screenshot({ path: resolve(capture, file + "-" + width + ".png"), animations: "disabled" })
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), file + " overflow at " + width)
}

type Reply = { status?: number; json: unknown }
type Invitation = { invitationID: string; email: string; role: string; expiresAt: number }
type Call = { method: string; path: string; body: Record<string, string> }

function membership() {
  const team = { workspaceID: "mine", workspaceName: "Home", revision: "1", role: "owner", members: [owner, { ...other }, third], invitations: [] as Invitation[] }
  const state = { active: personal, epoch: 1, email: owner.email, accepted: false, signIn: true, stale: false, writes: 0, unexpected: [] as string[] }
  const scope = () => "scope-" + state.epoch
  const session = () => ({
    user: { id: "one", email: state.email }, session: { id: "session" }, csrfToken: "fixture",
    agentScope: scope(), agents: [state.active.tenantID === "mine" ? state.active : personal, state.active.tenantID === "group" ? state.active : shared],
    binding: { tenantID: state.active.tenantID, agentID: "main" },
  })
  function directory() {
    const role = state.active.role
    const members = team.members.map(person => person === owner ? { ...person, role } : person)
    const invitations = role === "admin"
      ? [{ invitationID: "reserved", email: guest, role: "admin", expiresAt: Date.now() + 60000 }]
      : team.invitations
    return { json: { ...team, role, members, invitations } }
  }
  function roster({ method, path, body }: Call): Reply {
    if (method === "GET") return directory()
    state.writes++
    assert.equal(body.expectedRevision, team.revision)
    team.revision = String(Number(team.revision) + 1)
    if (state.stale) return { status: 409, json: {} }
    if (method === "POST") {
      const invitation = { invitationID: "test", email: String(body.email), role: String(body.role), expiresAt: Date.now() + 60000 }
      team.invitations.push(invitation)
      return { json: { ...invitation, workspaceID: "mine", token } }
    }
    if (method === "PATCH") team.members = team.members.map(person => person.userID === body.userID ? { ...person, role: String(body.role) } : person)
    else if (path.endsWith("members")) team.members = team.members.filter(person => person.userID !== body.userID)
    else team.invitations = team.invitations.filter(invite => invite.invitationID !== body.invitationID)
    return directory()
  }
  function redeem({ path, body }: Call): Reply {
    if (body.token !== token) return { status: 410, json: {} }
    assert.deepEqual(body, { workspaceID: "group", invitationID: "test", token })
    if (state.email !== guest) return { status: 403, json: {} }
    if (path.endsWith("accept")) state.accepted = true
    return { json: { workspaceID: "group", workspaceName: "Design", role: "member", expiresAt: Date.now() + 60000 } }
  }
  function scoped(call: Call): Reply {
    const { path, body } = call
    if (path.endsWith("/preview") || path.endsWith("/accept")) return redeem(call)
    if (path.startsWith("/api/workspace/")) return roster(call)
    if (path === "/api/session/agent") {
      state.active = body.tenantID === "group" ? shared : personal
      state.epoch++
      return { json: { ok: true } }
    }
    return defaults(path)
  }
  function defaults(path: string): Reply {
    if (path === "/api/agent/preferences" && state.active.role !== "member") return { json: {
      workspaceRepo: "", workspaceBranch: "main", model: "fixture/model", streaming: true, pollSeconds: 3,
      dailyBudgetUSD: 4, maxContainers: 2, version: 1, permissions: { allow: [], ask: [], deny: [] },
    } }
    if (path === "/api/agent/models") return { json: { models: [] } }
    if (path === "/api/agent/integrations") return { json: { data: [] } }
    if (path === "/api/agent/connections/github" || path === "/api/agent/connections/github/code") return { json: { revision: "fixture", connection: null } }
    if (path === "/api/usage") return { json: { date: "2026-12-12", costUSD: 0, reservedUSD: 0, admittedUSD: 0, budgetUSD: 2 } }
    if (path === "/api/conversations") return { json: { conversations: [] } }
    if (path === "/api/work-run-transfers/results") return { json: { results: [] } }
    state.unexpected.push(path)
    return { status: 403, json: {} }
  }
  function api(call: Call, headers: Record<string, string>): Reply {
    if (call.path === "/api/session") return state.signIn ? { json: session() } : { status: 401, json: {} }
    if (call.path === "/api/auth/config") return { json: { signup: true, slack: false } }
    if (call.path === "/api/auth/sign-out") { state.signIn = false; return { json: {} } }
    if (call.path === "/api/auth/sign-in/email") { state.signIn = true; state.email = guest; return { json: {} } }
    assert.equal(headers["x-aboiteau-session-id"], "session")
    if (headers["x-aboiteau-agent-scope"] !== scope()) return { status: 409, json: { code: "agent_scope_changed" } }
    if (call.method !== "GET") assert.equal(headers["x-csrf-token"], "fixture")
    return scoped(call)
  }
  function handle(route: Route) {
    const request = route.request()
    const { origin: host, pathname: path } = new URL(request.url())
    if (host !== origin) return route.abort()
    assert(!request.url().includes(token))
    if (!path.startsWith("/api/")) {
      const file = "." + path + (path.endsWith("/") ? "index.html" : "")
      return route.fulfill({ path: resolve(import.meta.dir, "../public", file) })
    }
    return route.fulfill(api({ method: request.method(), path, body: request.postDataJSON() ?? {} }, request.headers()))
  }
  return { state, handle }
}

type State = ReturnType<typeof membership>["state"]

async function people(page: Page, state: State) {
  await page.goto(origin + "/settings/#people")
  await page.locator("#people summary").press("Enter")
  await page.locator("#people").getByText(/manage administrators/).waitFor()
  await page.locator("#people").getByText(/see provider status/).waitFor()
  await inspect(page, "#people", "permissions")
  await page.keyboard.press("Tab")
  await page.waitForFunction(() => {
    const action = document.activeElement
    if (action?.textContent !== "Manage people") return false
    const { left, top, width, height } = action.getBoundingClientRect()
    return action.contains(document.elementFromPoint(left + width / 2, top + height / 2))
  })
  await page.keyboard.press("Enter")
  assert.equal(await button(page, "Remove " + owner.email).count(), 0)
  await page.locator("#team-email").fill(guest)
  await page.locator("#team-role").selectOption("admin")
  await page.locator("#team-role-access").getByText(/save approvals/).waitFor()
  assert(!await page.locator("#team-role-access").getByText(/manage administrators/).count())
  assert(await page.getByLabel("Choose workspace").isDisabled())
  await button(page, "Create invitation").click()
  const link = await page.getByLabel("Invitation link", { exact: true }).inputValue()
  assert.equal(link, origin + "/settings/#invite=mine.test." + token)
  await button(page, "Close invitation").click()
  await button(page, "Revoke invitation for " + guest).waitFor()
  await inspect(page, ".team-directory", "people")
  const revoke = button(page, "Revoke invitation for " + guest)
  const dialog = page.getByRole("alertdialog")
  await revoke.press("Enter")
  await dialog.getByText(/stop working/).waitFor()
  await page.keyboard.press("Tab")
  await page.waitForFunction(() => document.activeElement?.textContent === "Cancel")
  await page.keyboard.press("Escape")
  await dialog.waitFor({ state: "hidden" })
  assert.equal(state.writes, 1)
  await page.waitForFunction(() => document.activeElement?.textContent === "Revoke")
  await revoke.click()
  await button(page, "Revoke invitation").click()
  await page.getByText("No pending invitations.").waitFor()
  await button(page, "Make " + other.email + " an admin").click()
  await dialog.getByText(/pending invitations they sent/).waitFor()
  assert((await dialog.innerText()).includes("Home (mine)"))
  await inspect(page, '[data-slot="alert-dialog-content"]', "promote")
  await button(page, "Change role").click()
  await button(page, "Make " + other.email + " a member").click()
  await dialog.getByText(/no longer be able to/).waitFor()
  await button(page, "Cancel").click()
  state.stale = true
  await button(page, "Remove " + other.email).click()
  await inspect(page, '[data-slot="alert-dialog-content"]', "remove")
  await button(page, "Remove member").click()
  await button(page, "Reload people").waitFor()
  state.stale = false
  await button(page, "Reload people").click()
  await button(page, "Close people").click()
}

async function boundaries(page: Page, state: State) {
  state.active = { ...personal, role: "admin" }
  await page.reload()
  await button(page, "Manage people").click()
  await page.getByText(/Only an owner can invite administrators/).waitFor()
  assert(await page.getByLabel("Invitation role").isDisabled())
  assert.equal(await button(page, "Remove " + other.email).count(), 0)
  assert.equal(await button(page, "Make " + third.email + " an admin").count(), 0)
  assert.equal(await button(page, "Revoke invitation for " + guest).count(), 0)
  await page.getByText(/Only the owner can revoke/).waitFor()
  await inspect(page, ".team-directory", "administrator")
  await button(page, "Remove " + third.email).press("Enter")
  const writes = state.writes
  await button(page, "Cancel").press("Enter")
  await page.getByRole("alertdialog").waitFor({ state: "hidden" })
  assert.equal(state.writes, writes)
  assert.equal(await button(page, "Make " + other.email + " a member").count(), 0)
  await button(page, "Remove " + third.email).click()
  await button(page, "Remove member").click()
  await page.getByText("Workspace access updated.").waitFor()
  assert.equal(await page.getByText(third.email).count(), 0)
  assert.equal(state.writes, writes + 1)
  await page.locator("#team-email").fill("private-draft@example.invalid")
  state.active = { ...personal, role: "member" }
  await page.evaluate(() => window.dispatchEvent(new Event("focus")))
  await page.getByText(/You’re a member/).waitFor()
  assert.equal(await page.locator("#team-email").count(), 0)
  assert(!await page.locator("#people").getByText(/see provider status/).count())
  await inspect(page, "#people", "member")
  state.active = { ...personal, role: "legacy" }
  await page.reload()
  await page.getByText(/Ask a workspace owner or admin/).waitFor()
  await page.getByText(/You have shared access/).waitFor()
  await inspect(page, "#people", "shared")
  assert.equal(await button(page, "Manage people").count(), 0)
  state.active = personal
}

async function deniedDirectory(page: Page, state: State) {
  const path = "**/api/workspace/members"
  const writes = state.writes
  await page.reload()
  await page.route(path, route => route.fulfill({ status: 403, json: {} }), { times: 1 })
  await button(page, "Manage people").click()
  await page.getByText(/no longer have permission/).waitFor()
  assert.equal(await page.locator("#team-email").count(), 0)
  const outsider = "outsider@example.invalid"
  for (const [workspaceID, role, userID] of [["elsewhere", "owner", "one"], ["mine", "admin", "one"], ["mine", "owner", "former"]]) {
    await page.route(path, route => route.fulfill({ json: {
      workspaceID, role, workspaceName: "Hidden", revision: "1",
      members: [{ ...owner, role, userID }, { ...other, email: outsider }], invitations: [],
    } }), { times: 1 })
    const checked = page.waitForResponse(response => response.url().endsWith("/api/workspace/members"))
    await button(page, "Reload people").click()
    await checked
    await page.getByText(/Workspace access changed elsewhere/).waitFor()
    assert.equal(await page.getByText(outsider).count(), 0)
    assert.equal(await page.locator("#team-email").count(), 0)
  }
  assert.equal(state.writes, writes)
}

async function join(page: Page, state: State) {
  const url = origin + "/settings/#invite=group.test." + token
  await page.goto(origin + "/workspace/")
  await page.goto(url)
  await button(page, "Use another account").waitFor()
  await page.getByRole("alert").filter({ hasText: /ask a workspace administrator for a new link/ }).waitFor()
  assert.equal(await button(page, "Accept invitation").count(), 0)
  assert(!page.url().includes(token))
  await button(page, "Use another account").click()
  await page.getByText(/New here/).waitFor()
  await button(page, "Create an account").first().waitFor()
  await page.locator('input[type="email"]').fill(guest)
  await page.locator('input[type="password"]').fill("local-fixture-only")
  await button(page, "Sign in").click()
  await button(page, "Accept invitation").waitFor()
  await page.getByText(/approve individual requests/).waitFor()
  assert(!state.accepted)
  assert(!await page.evaluate(value => JSON.stringify([localStorage, sessionStorage, document.body.innerText]).includes(value), token))
  await inspect(page, "#main", "invitation")
  await button(page, "Accept invitation").press("Enter")
  await button(page, "Open Design in Work").click()
  await page.locator(".workspace-identity b").getByText("Design").waitFor()
  assert(state.accepted)
  await page.goto(origin + "/settings/")
  await page.getByText(/You’re a member/).waitFor()
  assert.equal(await button(page, "Manage people").count(), 0)
  assert.equal(await page.locator("#settings").count(), 0)
  await page.getByLabel("Choose workspace").selectOption("mine")
  await button(page, "Switch workspace").click()
  await button(page, "Manage people").waitFor()
  await page.goto(origin + "/workspace/")
  await page.goto(url + "expired")
  await page.getByText(/already used or revoked/).waitFor()
}

const browser = await chromium.launch({ channel: Bun.env.PLAYWRIGHT_CHANNEL, headless: true })
try {
  if (capture) await mkdir(capture, { recursive: true })
  for (const width of [1280, 375, 320]) {
    const context = await browser.newContext({ viewport: { width, height: width === 320 ? 568 : 840 }, serviceWorkers: "block" })
    const { state, handle } = membership()
    context.setDefaultTimeout(6000)
    await context.route("**/*", handle)
    const page = await context.newPage()
    page.on("pageerror", error => state.unexpected.push(error.name))
    try {
      await people(page, state)
      await exerciseSlack(page, inspect)
      await boundaries(page, state)
      await deniedDirectory(page, state)
      await join(page, state)
      assert.deepEqual(state.unexpected, [])
      console.log("PASS workspace membership, Slack and invite journey at " + width + "px")
    } finally { await context.close() }
  }
} finally { await browser.close() }
