import assert from "node:assert/strict"
import { resolve } from "node:path"
import { chromium, type Browser, type Page, type Route } from "playwright"
import type { PublicationReceipt } from "../src/workspace-publication-contract"
import type { WorkspaceRepositoryBinding, WorkspaceRepositorySelection } from "../src/workspace-repository"
import type { WorkspaceRevisionSelection } from "../src/workspace-revision"
import type { PublicationAttempt } from "../web/workspace/work-publication-data"

// Run after building the UI. Every browser request is intercepted by this fixture.
const origin = "https://workspace.invalid"
const token = "synthetic-e14-work-token"
const conversation = "work-review-fixture"
const publicDirectory = resolve(import.meta.dir, "../public")
const bindingID = "9a1bb035-a03e-458c-a448-06d46e030f82"
const combination = { repository: "https://github.com/example/review-fixture", baseBranch: "main", workingBranch: "aboiteau/review" }
const emptyWork = {
  phase: "idle", activeTurnID: null, queueDepth: 0, settlementBlocked: false,
  checkpointAt: null, sessionID: null, slackConnected: false, pendingApprovals: 0, turns: [],
}
const selection: WorkspaceRevisionSelection = { bindingID, base: "a".repeat(40), commit: "b".repeat(40), tree: "c".repeat(40), remoteHead: null }
const review = {
  repository: { ...combination, status: "bound", bindingID, baseCommit: selection.base },
  head: { commit: selection.commit, tree: selection.tree, observedAt: 1 }, checks: [],
}

function receipt(requestID: string): PublicationReceipt {
  return {
    schemaVersion: 1, requestID, repository: combination.repository, branch: combination.workingBranch,
    baseBranch: combination.baseBranch, commit: selection.commit, publishedAt: 2,
    pullRequest: { number: 42, url: `${combination.repository}/pull/42`, draft: true },
  }
}

function fixture() {
  const publications: Array<Partial<PublicationAttempt>> = []
  const bindings: WorkspaceRepositorySelection[] = []
  const workRequests: string[] = []
  const chosen = new Map<string, WorkspaceRepositoryBinding>()
  let losesCompletedReceipt = false
  const status = {
    selection: selection as WorkspaceRevisionSelection | null,
    pending: null as PublicationAttempt | null,
    publication: null as PublicationReceipt | null,
  }

  function publish(route: Route) {
    if (route.request().method() === "GET") return route.fulfill({ json: status })
    const input = route.request().postDataJSON() as PublicationAttempt
    publications.push(input)
    if (losesCompletedReceipt) {
      status.publication = receipt(input.requestID)
      status.selection = { ...selection, remoteHead: selection.commit }
      return route.abort("failed")
    }
    if (publications.length === 1) return route.abort("failed")
    if (publications.length === 2) {
      status.pending = input
      status.selection = null
      return route.fulfill({ status: 503, json: { error: "Publication is pending.", code: "WORKSPACE_PUBLICATION_PENDING", requestID: input.requestID } })
    }
    status.pending = null
    status.publication = receipt(input.requestID)
    return route.fulfill({ json: { publication: status.publication } })
  }

  function bind(route: Route, key: string) {
    if (route.request().method() === "GET") return route.fulfill({ json: { workspaceRepository: chosen.get(key) ?? null } })
    assert.equal(route.request().method(), "PUT")
    const input = route.request().postDataJSON() as WorkspaceRepositorySelection
    bindings.push(input)
    const value = { ...input, schemaVersion: 1, status: "pending", bindingID, baseCommit: null } as const
    chosen.set(key, value)
    return route.fulfill({ json: { workspaceRepository: value }, status: 201 })
  }

  function authenticate(route: Route, path: string) {
    if (route.request().headers()["authorization"] !== `Bearer ${token}`) return route.fulfill({ status: 401, json: {} })
    if (path === "/api/usage") return route.fulfill({ json: { date: "2026-11-24", costUSD: 0, reservedUSD: 0, admittedUSD: 0, budgetUSD: 1 } })
    if (path === "/api/conversations") return route.fulfill({ json: { conversations: [{ key: conversation, lastSeenAt: 1 }] } })
    const key = decodeURIComponent(path.split("/")[3] ?? "")
    return conversationRoute(route, path, key)
  }

  function conversationRoute(route: Route, path: string, key: string) {
    if (path.endsWith("/turns")) return route.fulfill({ json: key === conversation ? { ...emptyWork, sessionID: "ses_fixture", slackConnected: true } : emptyWork })
    if (path.endsWith("/workspace/review")) return route.fulfill({ json: status.pending ? { ...review, head: null } : review })
    if (path.endsWith("/workspace/sync")) return route.fulfill({ json: { mode: "manual", syncedAt: null, result: null } })
    if (path.endsWith("/workspace/publish")) return publish(route)
    if (path.endsWith("/workspace/repository")) return bind(route, key)
    if (path.endsWith("/messages")) workRequests.push(key)
    return route.fulfill({ status: 404, json: { error: "Fixture endpoint unavailable." } })
  }

  function intercept(route: Route) {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    if (url.pathname.startsWith("/api/")) return authenticate(route, url.pathname)
    const path = url.pathname === "/workspace/" ? "/workspace/index.html" : url.pathname
    return route.fulfill({ path: resolve(publicDirectory, "." + path) })
  }

  return { intercept, status, publications, bindings, workRequests, loseCompletedReceipt: () => { losesCompletedReceipt = true } }
}

type Fixture = ReturnType<typeof fixture>
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true })

async function openReview(page: Page) {
  await button(page, `Open conversation ${conversation}`).click()
  await page.getByText("Review workspace", { exact: true }).click()
}

async function recoverPublication(page: Page, set: Fixture) {
  await openReview(page)
  const command = page.getByRole("textbox", { name: "Slack publish command" })
  await command.waitFor()
  assert.equal(await command.inputValue(), `!publish ${bindingID} ${selection.base} ${selection.commit} ${selection.tree} none`)
  await command.focus()
  assert.equal(await command.evaluate((input: HTMLInputElement) => input.selectionEnd), (await command.inputValue()).length)
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "Review should fit a narrow viewport.")
  assert.equal(set.publications.length, 0, "Review must not publish as part of a read.")
  await button(page, "Publish draft pull request").click()
  await page.getByText(/couldn.t reach Aboiteau/i).waitFor()
  const first = set.publications[0]
  assert(first?.requestID)
  assert.deepEqual(first.revision, selection)
  const storage = await page.evaluate(() => JSON.stringify(Object.entries(sessionStorage)))
  assert(storage.includes(first.requestID) && !storage.includes(token))

  await page.reload()
  await openReview(page)
  const retry = button(page, "Retry publication")
  await retry.waitFor()
  assert.equal(set.publications.length, 1, "Reload did not retry on the user's behalf.")
  await retry.click()
  await page.getByText("Publication is pending.", { exact: true }).waitFor()
  assert.deepEqual(set.publications, [first, first])
  await retry.click()
  const link = page.getByRole("link", { name: "Draft pull request #42" })
  await link.waitFor()
  assert.equal(await link.getAttribute("href"), `${combination.repository}/pull/42`)
  assert.deepEqual(set.publications, [first, first, { requestID: first.requestID }])
  assert(await button(page, "Publish draft pull request").isHidden())
  assert(!(await page.evaluate(() => JSON.stringify(Object.entries(sessionStorage)))).includes(first.requestID))
  assert.equal(set.workRequests.length, 0)
}

async function newBinding(page: Page, set: Fixture) {
  await button(page, "New conversation").click()
  await page.getByText("Repository binding (optional)", { exact: true }).click()
  await page.getByLabel("GitHub repository URL").fill("https://github.com/EXAMPLE/review-fixture.git")
  await page.getByLabel("Working branch").fill(combination.workingBranch)
  await button(page, "Save repository binding").click()
  await page.getByText("Repository binding saved.", { exact: true }).waitFor()
  assert.deepEqual(set.bindings, [combination])
  assert.equal(set.workRequests.length, 0, "Binding must not send work.")
  assert(await button(page, "Send request").isEnabled())
}

async function readLostCompletion(page: Page, set: Fixture) {
  set.loseCompletedReceipt()
  await openReview(page)
  await button(page, "Publish draft pull request").click()
  await page.getByRole("link", { name: "Draft pull request #42" }).waitFor()
  const first = set.publications[0]
  assert(first?.requestID)
  assert.equal(set.publications.length, 1)
  assert(await button(page, "Retry publication").isHidden())
  assert(await page.getByText(/couldn.t reach Aboiteau/i).isHidden())
  assert(!(await page.evaluate(() => JSON.stringify(Object.entries(sessionStorage)))).includes(first.requestID))
}

async function staleAndRefRecreation(page: Page, set: Fixture) {
  set.status.selection = { ...selection, tree: "d".repeat(40) }
  await openReview(page)
  await page.getByText(/Refresh Review when the current checkout/).waitFor()
  assert(await button(page, "Publish draft pull request").isHidden())
  set.status.publication = receipt(crypto.randomUUID())
  set.status.selection = { ...selection, remoteHead: selection.commit }
  await button(page, "Refresh review").click()
  await page.getByRole("link", { name: "Draft pull request #42" }).waitFor()
  assert(await button(page, "Publish draft pull request").isHidden())
  set.status.selection = selection
  await button(page, "Refresh review").click()
  await button(page, "Publish draft pull request").waitFor()
  assert.equal(set.publications.length, 0)
}

async function scenario(browser: Browser, run: (page: Page, set: Fixture) => Promise<void>) {
  const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 390, height: 800 } })
  try {
    const page = await context.newPage()
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    page.setDefaultTimeout(5000)
    const set = fixture()
    await page.route("**/*", set.intercept)
    await page.goto(`${origin}/workspace/`)
    await page.getByLabel("Deployment API token (required)").fill(token)
    await button(page, "Connect workspace").click()
    await run(page, set)
    assert.deepEqual(errors, [])
    console.log(`PASS ${run.name}`)
  } finally { await context.close() }
}

const browser = await chromium.launch({
  headless: true,
  ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}),
})
try {
  await scenario(browser, newBinding)
  await scenario(browser, recoverPublication)
  await scenario(browser, readLostCompletion)
  await scenario(browser, staleAndRefRecreation)
} finally { await browser.close() }
