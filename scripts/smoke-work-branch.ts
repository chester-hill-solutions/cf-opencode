import assert from "node:assert/strict"
import { mkdir } from "node:fs/promises"
import { resolve } from "node:path"
import { chromium, type Browser, type Page, type Route } from "playwright"
import { AGENT_PREFERENCES_PATH, PINNED_STARTS_HEADER } from "../src/agent-preferences"
import type { WorkspaceRepositoryBinding, WorkspaceRepositorySelection } from "../src/workspace-repository"

// All requests, including UI assets, are intercepted. No provider, repository or deployment is contacted.
const origin = "https://work-branch.invalid"
const publicDir = resolve(import.meta.dir, "../public")
const screenshots = Bun.env.WORK_BRANCH_SCREENSHOTS
const work = origin + "/workspace/"
const csrf = "branch-only-csrf"
const defaults = { workspaceRepo: "https://github.com/example/project", workspaceBranch: "release/v2" }
const pin = "a".repeat(40)
const selected = {
  repository: defaults.workspaceRepo, baseBranch: defaults.workspaceBranch,
  workingBranch: "aboiteau/" + "prepare-release-".repeat(5) + "changes", expectedBaseCommit: pin,
}
const alternate = { repository: "https://github.com/example/alternate", baseBranch: "main", workingBranch: "review/project" }
const draft = "Keep this unsent request."
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true })
const resume = (page: Page) => page.getByRole("button", { name: /^Resume branch/ })
const automations = (page: Page) => page.getByRole("heading", { name: "Automations", exact: true })
const send = (page: Page) => button(page, "Send request")
const prompt = (page: Page) => page.locator("#workspace-prompt")
const branch = (page: Page) => page.getByLabel("Working branch", { exact: true })
const repo = (page: Page) => page.getByLabel("GitHub repository URL", { exact: true })
const base = (page: Page) => page.getByLabel("Base branch", { exact: true })
const sha = (page: Page) => page.getByLabel("Starting commit (optional)", { exact: true })
const pending = (page: Page) => page.getByText("Checkout pending", { exact: true })

type Result = "saved" | "lost" | "offline" | "mismatch" | "conflict" | "discard-pending"

function asset(path: string) {
  return resolve(publicDir, "." + path + (path.endsWith("/") ? "index.html" : ""))
}

function fixture() {
  const rows = new Map<string, WorkspaceRepositoryBinding>()
  const requests: { key: string; selection: WorkspaceRepositorySelection }[] = []
  const errors: string[] = []
  const state = {
    owner: "owner", agent: "current", defaults: true, reads: 0, registered: true,
    result: "saved" as Result, hold: undefined as Promise<void> | undefined,
  }
  function session() {
    return {
      user: { id: state.owner, email: state.owner + "@example.invalid" }, session: { id: "session-" + state.owner },
      csrfToken: csrf, binding: { tenantID: "sample", agentID: state.agent },
    }
  }
  function preferences(route: Route) {
    state.reads++
    if (!state.defaults) return route.fulfill({ status: 503, json: {} })
    return route.fulfill({ headers: { [PINNED_STARTS_HEADER]: "1" }, json: {
      ...defaults, version: 1, model: "fixture/model", pollSeconds: 2, streaming: true, maxContainers: 3,
      dailyBudgetUSD: 5, permissions: { allow: [], ask: [], deny: [] },
    } })
  }
  function overview(route: Route) {
    const visible = state.registered && state.owner === "owner" && state.agent === "current"
    const conversations = visible ? [...rows].map(([key, { workingBranch, bindingID }]) => ({
      key, lastSeenAt: Date.now(), branch: { workingBranch, bindingID },
    })) : []
    return route.fulfill({ json: { conversations } })
  }
  const endpoints: Record<string, (route: Route) => Promise<void>> = {
    "/api/session": route => route.fulfill({ json: session() }),
    "/api/conversations": overview,
    "/api/usage": route => route.fulfill({ json: { costUSD: 0, reservedUSD: 0, admittedUSD: 0, budgetUSD: 5, date: "2026-12-12" } }),
    "/api/work-run-transfers/results": route => route.fulfill({ json: { results: [] } }),
    [AGENT_PREFERENCES_PATH]: preferences,
  }

  async function save(route: Route, key: string) {
    const request = route.request()
    if (request.headers()["x-csrf-token"] !== csrf) errors.push("Missing CSRF")
    const selection = request.postDataJSON() as WorkspaceRepositorySelection
    requests.push({ key, selection })
    await state.hold
    if (state.result === "discard-pending") return route.fulfill({ status: 409, json: {
      code: "WORKSPACE_DISCARD_PENDING", error: "Fixture discard error",
    } })
    if (state.result === "conflict") return route.fulfill({ status: 409, json: { error: "already accepted" } })
    if (state.result === "offline") return route.abort()
    const value: WorkspaceRepositoryBinding = {
      ...selection, schemaVersion: 1, status: "pending", bindingID: rows.get(key)?.bindingID ?? crypto.randomUUID(), baseCommit: null,
    }
    if (state.result === "mismatch") value.expectedBaseCommit = "f".repeat(40)
    rows.set(key, value)
    if (state.result !== "saved") return route.abort()
    return route.fulfill({ status: 201, json: { workspaceRepository: value } })
  }

  function conversation(route: Route, method: string, key: string, resource: string) {
    if (!key.startsWith("tenant:sample:agent:" + state.agent + ":work-")) errors.push("Wrong conversation " + key)
    if (resource === "workspace/repository") {
      if (method === "GET") return route.fulfill({ json: { workspaceRepository: rows.get(key) ?? null } })
      if (method === "PUT") return save(route, key)
    }
    if (method === "GET" && resource === "turns") return route.fulfill({ json: {
      phase: "idle", activeTurnID: null, queueDepth: 0, settlementBlocked: false, checkpointAt: null,
      sessionID: null, slackConnected: false, pendingApprovals: 0, turns: [],
    } })
    return undefined
  }

  function intercept(route: Route) {
    const request = route.request(), url = new URL(request.url())
    if (url.origin !== origin) return route.abort()
    const path = url.pathname, method = request.method()
    if (!path.startsWith("/api/")) {
      return route.fulfill({ path: asset(path) })
    }
    if (request.headers().authorization) errors.push("Unexpected bearer token")
    const handler = endpoints[path]
    if (method === "GET" && handler) return handler(route)
    const match = /^\/api\/conversations\/([^/]+)\/(.+)$/.exec(path)
    if (match) {
      const [, key = "", resource = ""] = match
      const result = conversation(route, method, decodeURIComponent(key), resource)
      if (result) return result
    }
    errors.push(method + " " + path)
    return route.fulfill({ status: 403, json: {} })
  }

  return { rows, requests, state, errors, intercept }
}

type Fixture = ReturnType<typeof fixture>

async function open(browser: Browser, set: Fixture, width: number) {
  const context = await browser.newContext({ viewport: { width, height: 840 }, serviceWorkers: "block" })
  await context.route("**/*", set.intercept)
  const page = await context.newPage()
  page.setDefaultTimeout(6000)
  page.on("pageerror", error => set.errors.push(error.message))
  return page
}

async function inspect(page: Page, stage: string) {
  const width = page.viewportSize()?.width
  await page.evaluate(() => document.fonts.ready.then(() => true))
  if (screenshots) {
    const path = resolve(screenshots, "work-branch-" + stage + "-" + width + ".png")
    await page.screenshot({ path, fullPage: true, animations: "disabled" })
  }
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), stage + " overflow at " + width)
}

async function setup(page: Page) {
  await button(page, "Set up a branch").press("Enter")
  await repo(page).waitFor()
  assert(await send(page).isDisabled())
  assert(await automations(page).isHidden())
}

async function edit(page: Page, set: Fixture) {
  await page.goto(work + "?new=1")
  await prompt(page).fill(draft)
  await button(page, "Set up a branch").waitFor()
  assert.equal(set.state.reads, 0)
  await setup(page)
  assert.equal(await repo(page).inputValue(), defaults.workspaceRepo)
  assert.equal(await base(page).inputValue(), defaults.workspaceBranch)
  await branch(page).fill(defaults.workspaceBranch)
  await button(page, "Save branch").click()
  await page.getByText(/different from the base branch/).waitFor()
  assert(await branch(page).evaluate(node => node === document.activeElement))
  await branch(page).fill(selected.workingBranch)
  await sha(page).fill("1234")
  await button(page, "Save branch").click()
  await page.getByText(/Enter a full 40- or 64-character/).waitFor()
  assert(await sha(page).evaluate(node => node === document.activeElement))
  await button(page, "Cancel").click()
  assert.equal(set.requests.length, 0)
  assert.equal(await prompt(page).inputValue(), draft)
  assert(await send(page).isEnabled())
  await setup(page)
  await branch(page).fill(selected.workingBranch)
  await sha(page).fill(pin.toUpperCase())
  await inspect(page, "edit")
}

async function loseAcknowledgement(page: Page, set: Fixture) {
  set.state.result = "lost"
  const gate = Promise.withResolvers<void>()
  set.state.hold = gate.promise
  const sent = page.waitForRequest(request => request.method() === "PUT")
  await button(page, "Save branch").press("Enter")
  await sent
  assert(await send(page).isDisabled())
  assert(await automations(page).isHidden())
  const storage = await page.evaluate(() => ({ tab: JSON.stringify(sessionStorage), local: JSON.stringify(localStorage) }))
  assert(storage.tab.includes(selected.workingBranch))
  assert(!storage.local.includes(selected.workingBranch) && !storage.tab.includes(draft))
  await page.keyboard.press("Enter")
  gate.resolve()
  const check = button(page, "Check saved branch")
  await check.waitFor()
  assert(await send(page).isDisabled())
  assert(await automations(page).isHidden())
  assert.equal(await prompt(page).inputValue(), draft)
  await inspect(page, "unknown")
  await check.press("Enter")
  await pending(page).waitFor()
  assert(await automations(page).isHidden())
  await send(page).click({ trial: true })
  assert(await send(page).isEnabled())
  assert.equal(await prompt(page).inputValue(), draft)
  assert.equal(set.requests.length, 1)
  assert.deepEqual(set.requests[0]?.selection, selected)
  assert(await page.getByText(pin, { exact: true }).first().isVisible())
  assert.equal(await resume(page).count(), 1)
  await inspect(page, "confirmed")
}

async function discover(browser: Browser, set: Fixture, width: number) {
  const page = await open(browser, set, width)
  try {
    await page.goto(work)
    const resumeSaved = button(page, "Resume branch " + selected.workingBranch)
    await resumeSaved.waitFor()
    assert.equal(await resume(page).count(), 1)
    assert(await prompt(page).isHidden())
    await page.getByLabel("Find a conversation").fill("prepare-release")
    await inspect(page, "discover")
    const key = set.requests[0]?.key
    assert(key)
    const binding = set.rows.get(key)
    assert(binding)
    set.rows.set(key, { ...binding, status: "bound", baseCommit: pin })
    await resumeSaved.press("Enter")
    await page.getByText("Checked out", { exact: true }).waitFor()
    await automations(page).waitFor()
    assert(await page.getByText(pin, { exact: true }).first().isVisible())
    assert.equal(await prompt(page).inputValue(), "")
    assert.equal(set.requests.length, 1)
  } finally { await page.context().close() }
}

async function retryAbsent(page: Page, set: Fixture) {
  set.state.defaults = false
  set.state.result = "offline"
  await page.goto(work + "?new=1")
  await prompt(page).fill(draft)
  const canceled = page.waitForEvent("dialog").then(async dialog => {
    assert.equal(dialog.type(), "confirm")
    await dialog.dismiss()
  })
  await button(page, "Resume branch " + selected.workingBranch).click()
  await canceled
  assert.equal(await prompt(page).inputValue(), draft)
  await setup(page)
  await page.getByText(/Couldn’t load your defaults/).waitFor()
  await repo(page).fill("https://github.com/EXAMPLE/alternate.git")
  await base(page).fill(alternate.baseBranch)
  await branch(page).fill(alternate.workingBranch)
  await button(page, "Save branch").click()
  await button(page, "Check saved branch").waitFor()
  await page.reload()
  const local = button(page, "Resume branch " + alternate.workingBranch)
  await local.waitFor()
  assert(await prompt(page).isHidden())
  await local.click()
  const retry = button(page, "Retry saving branch")
  await retry.waitFor()
  assert.equal(set.requests.length, 2)
  assert(await send(page).isDisabled())
  assert(await automations(page).isHidden())
  assert.deepEqual(set.requests[1]?.selection, alternate)
  await inspect(page, "retry")
  set.state.result = "saved"
  await retry.click()
  await pending(page).waitFor()
  assert(await automations(page).isHidden())
  assert.deepEqual(set.requests[2], set.requests[1])
  await button(page, "Close conversation").click()
  await button(page, "Resume branch " + alternate.workingBranch).waitFor()
  assert.equal(await resume(page).count(), 2)
}

async function mismatch(page: Page, set: Fixture) {
  set.state.defaults = true
  set.state.result = "mismatch"
  await page.goto(work + "?new=1")
  await setup(page)
  await branch(page).fill("review/mismatch")
  await sha(page).fill(pin)
  await button(page, "Save branch").click()
  await button(page, "Check saved branch").click()
  await page.getByText(/This branch does not match/).first().waitFor()
  assert(await send(page).isDisabled())
  assert(await automations(page).isHidden())
  assert(await button(page, "Retry saving branch").isHidden())
  await inspect(page, "mismatch")
  assert.equal(set.requests.length, 4)
}

async function unlisted(page: Page, set: Fixture) {
  set.state.result = "lost"
  set.state.registered = false
  await page.goto(work + "?new=1")
  await setup(page)
  await branch(page).fill("review/not-listed")
  await button(page, "Save branch").click()
  await button(page, "Check saved branch").click()
  const retry = button(page, "Retry saving branch")
  await retry.waitFor()
  assert(await send(page).isDisabled())
  assert(await automations(page).isHidden())
  assert.equal(set.requests.length, 5)
  set.state.registered = true
  set.state.result = "saved"
  await retry.click()
  await pending(page).waitFor()
  assert(await automations(page).isHidden())
  await send(page).click({ trial: true })
  assert.deepEqual(set.requests[5], set.requests[4])
}

async function recoverAcrossReload(page: Page, set: Fixture) {
  // Two independent conversations may deliberately use the same branch name.
  set.state.result = "lost"
  await page.goto(work + "?new=1")
  await setup(page)
  await branch(page).fill(alternate.workingBranch)
  await sha(page).fill(pin)
  await button(page, "Save branch").click()
  await button(page, "Check saved branch").waitFor()
  const key = set.requests.at(-1)?.key
  assert(key && key !== set.requests[1]?.key)
  await page.reload()
  const exactRow = page.getByRole("listitem").filter({ has: page.getByText(key, { exact: true }) })
  const openSaved = exactRow.getByRole("button", { name: /^Resume branch/ })
  await openSaved.waitFor()
  assert.equal(await button(page, "Resume branch " + alternate.workingBranch).count(), 2)
  assert(await prompt(page).isHidden())
  await openSaved.click()
  await pending(page).waitFor()
  assert(await automations(page).isHidden())
  assert(await page.getByText(pin, { exact: true }).first().isVisible())
  assert.equal(await prompt(page).inputValue(), "")
  assert.equal(set.requests.length, 7)
}

async function isolate(page: Page, set: Fixture) {
  set.state.registered = false
  await page.goto(work)
  await resume(page).first().waitFor()
  assert(await prompt(page).isHidden())
  for (const [owner, agent] of [["second", "current"], ["owner", "other"]] as const) {
    Object.assign(set.state, { owner, agent })
    await page.reload()
    await button(page, "New conversation").waitFor()
    assert.equal(await resume(page).count(), 0)
    assert(await prompt(page).isHidden())
  }
  assert.equal(set.requests.length, 7)
}

async function conflict(page: Page, set: Fixture) {
  Object.assign(set.state, { owner: "owner", agent: "current", result: "conflict" })
  await page.goto(work + "?new=1")
  await prompt(page).fill(draft)
  await setup(page)
  await button(page, "Save branch").click()
  const restart = page.getByRole("link", { name: "Open a new conversation in another tab" })
  await restart.waitFor()
  assert(await button(page, "Retry saving branch").isHidden())
  assert(await button(page, "Check saved branch").isHidden())
  assert(await automations(page).isHidden())
  assert(await send(page).isDisabled())
  const popup = page.waitForEvent("popup")
  await restart.click()
  const clean = await popup
  await prompt(clean).waitFor()
  assert.equal(await prompt(clean).inputValue(), "")
  await clean.close()
  assert.equal(await prompt(page).inputValue(), draft)
  assert.equal(set.requests.length, 8)
}

async function discardPending(page: Page, set: Fixture) {
  set.state.result = "discard-pending"
  set.state.registered = true
  const start = set.requests.length
  const selection = { ...selected, workingBranch: selected.workingBranch + "-retry" }
  await page.goto(work + "?new=1")
  await prompt(page).fill(draft)
  await setup(page)
  await branch(page).fill(selection.workingBranch)
  await sha(page).fill(pin)
  await button(page, "Save branch").press("Enter")
  const alert = page.getByRole("alert").filter({ hasText: "Workspace discard is pending." })
  await alert.waitFor()
  assert.match(await alert.innerText(), /operator.*original discard request.*this conversation/i)
  assert(await alert.evaluate(node => node.parentElement === document.activeElement))
  const panel = alert.locator("..")
  const details = await panel.locator("dl").innerText()
  for (const value of Object.values(selection)) assert(details.includes(value))
  assert(await panel.getByRole("link").isHidden())
  assert(await send(page).isDisabled())
  assert(await automations(page).isHidden())
  assert.equal(await prompt(page).inputValue(), draft)
  assert(await page.evaluate(name => JSON.stringify(sessionStorage).includes(name), selection.workingBranch))
  await page.keyboard.press("Tab")
  assert(await button(page, "Retry saving branch").evaluate(node => node === document.activeElement))
  await inspect(page, "discard-pending")
  const attempt = set.requests[start]
  assert(attempt && !set.rows.has(attempt.key))
  assert.deepEqual(attempt.selection, selection)
  assert.equal(set.requests.length, start + 1)

  set.state.result = "saved"
  await page.keyboard.press("Enter")
  await pending(page).waitFor()
  assert.deepEqual(set.requests.slice(start), [attempt, attempt])
  assert(await alert.isHidden())
  assert(await send(page).isEnabled())
  assert.equal(await prompt(page).inputValue(), draft)
  assert(!(await page.evaluate(name => JSON.stringify(sessionStorage).includes(name), selection.workingBranch)))
  await inspect(page, "discard-restored")
}

async function walkthrough(browser: Browser, width: number) {
  const set = fixture()
  const page = await open(browser, set, width)
  try {
    await edit(page, set)
    await loseAcknowledgement(page, set)
    await discover(browser, set, width)
    await retryAbsent(page, set)
    await mismatch(page, set)
    await unlisted(page, set)
    await recoverAcrossReload(page, set)
    await isolate(page, set)
    await conflict(page, set)
    await discardPending(page, set)
    assert.deepEqual(set.errors, [])
    console.log("PASS Work branch setup and recovery at " + width + "px")
  } finally { await page.context().close() }
}

if (screenshots) await mkdir(screenshots, { recursive: true })
const browser = await chromium.launch({ channel: Bun.env.PLAYWRIGHT_CHANNEL, headless: true })
try {
  for (const width of [1280, 375, 320]) await walkthrough(browser, width)
} finally { await browser.close() }
