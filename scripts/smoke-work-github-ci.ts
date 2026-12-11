import assert from "node:assert/strict"
import { resolve } from "node:path"
import { chromium, type Browser, type Page, type Route } from "playwright"
import { conversationKey } from "../src/tenancy"
import {
  WORKSPACE_GITHUB_CI_PATH, workspaceGitHubCIRunURL, type WorkspaceGitHubCIObservation,
  type WorkspaceGitHubCIReview, type WorkspaceGitHubCIRun,
} from "../src/workspace-github-ci"
import type { WorkspaceReview } from "../src/workspace-review"

// Run after building the UI. Chromium requests use synthetic signed-in Work responses.
const origin = "https://github-ci-evidence.invalid"
const publicDirectory = resolve(import.meta.dir, "../public")
const csrfToken = "github-ci-fixture-csrf"
const agent = { tenantID: "ci-fixture-tenant", agentID: "ci-fixture-agent" }
const conversation = conversationKey(agent, "exact-commit-ci")
const conversationPath = `/api/conversations/${encodeURIComponent(conversation)}`
const reviewPath = `${conversationPath}/workspace/review`
const refreshPath = `${conversationPath}${WORKSPACE_GITHUB_CI_PATH}`
const date = Date.UTC(2026, 11, 11, 16, 22)
const repository: NonNullable<WorkspaceReview["repository"]> = {
  repository: "https://github.com/example/exact-revision", bindingID: "9a1bb035-a03e-458c-a448-06d46e030f82",
  baseBranch: "main", workingBranch: "work/review-ci", baseCommit: "a".repeat(40), status: "bound",
}
const head = { commit: "b".repeat(40), tree: "c".repeat(40), observedAt: date }
const longName = "VerifyExactRevisionAndPreserveTheCompleteWorkflowNameAcrossNarrowReviewColumnsWithoutHorizontalScrolling"

function run(input: Partial<WorkspaceGitHubCIRun> = {}): WorkspaceGitHubCIRun {
  const evidence: WorkspaceGitHubCIRun = {
    runID: 1234, attempt: 2, workflowID: 17, name: longName,
    status: "completed", conclusion: "success", updatedAt: date, url: "", ...input,
  }
  return { ...evidence, url: evidence.url || workspaceGitHubCIRunURL(repository.repository, evidence) }
}

const past = {
  commit: "d".repeat(40), tree: "e".repeat(40), observedAt: date - 600_000,
  runs: [run({ runID: 1200, attempt: 1, name: "Previous release verification", updatedAt: date - 601_000 })], truncated: false,
} satisfies WorkspaceGitHubCIObservation
const pastEmpty = { ...past, commit: "1".repeat(40), tree: "2".repeat(40), runs: [] }
const exact = {
  ...head, runs: [
    run(), run({ runID: 1235, attempt: 1, name: "Release package", conclusion: "failure" }),
    run({ runID: 1236, attempt: 1, name: "Windows smoke test", status: "in_progress", conclusion: null }),
    run({ runID: 1237, attempt: 1, name: "Workflow with malformed link", conclusion: "skipped",
      url: "https://untrusted.example/actions/runs/1237/attempts/1" }),
  ], truncated: true,
} satisfies WorkspaceGitHubCIObservation
const observed: WorkspaceGitHubCIReview = { current: "observed", observations: [exact, past, pastEmpty] }
const initial: WorkspaceGitHubCIReview = { current: "unverified", observations: [past] }
const noRuns: WorkspaceGitHubCIReview = { current: "unverified", observations: [{ ...exact, runs: [], truncated: false }, past] }
const work = {
  phase: "idle", activeTurnID: null, queueDepth: 0, settlementBlocked: false, checkpointAt: null, sessionID: "fixture-runtime",
  slackConnected: false, pendingApprovals: 0, turns: [],
}
const apiResponses = new Map<string, unknown>([
  ["/api/session", { user: { id: "fixture-reviewer", email: "fixture@example.invalid" },
    session: { id: "fixture-session" }, csrfToken, binding: agent }],
  ["/api/usage", { date: "2026-12-11", costUSD: 0, reservedUSD: 0, admittedUSD: 0, budgetUSD: 1 }],
  ["/api/conversations", { conversations: [{ key: conversation, lastSeenAt: date }] }],
  [`${conversationPath}/turns`, work],
  [`${conversationPath}/workspace/repository`, { workspaceRepository: { ...repository, schemaVersion: 1 } }],
  [`${conversationPath}/workspace/sync`, { mode: "manual", syncedAt: null, result: null }],
  [`${conversationPath}/workspace/publish`, { selection: null, pending: null, publication: null }],
])

type RefreshResponse = {
  status: number; json: { githubCI: WorkspaceGitHubCIReview } | { error: string }; hold?: Promise<void>; onSent?(): void
}

function fixtureReview(reviewHead: WorkspaceReview["head"], githubCI?: WorkspaceGitHubCIReview): WorkspaceReview {
  return { repository, head: reviewHead, ...(githubCI && { githubCI }), checks: [],
    coverage: { worktree: "unverified", baselineChecks: "not_run", testOrConfigChanges: "not_evaluated", acceptanceCriteria: "not_recorded" } }
}

async function respondToRefresh(route: Route, { status, json, hold, onSent }: RefreshResponse) {
  const request = route.request()
  assert.equal(request.postData(), null)
  assert.equal(request.headers()["x-csrf-token"], csrfToken)
  try {
    await hold
    await route.fulfill({ status, json })
  } catch (cause) {
    if (!onSent) throw cause
  } finally {
    onSent?.()
  }
}

async function openReview(page: Page) {
  const posts: Array<Record<string, string>> = [], otherWrites: string[] = [], errors: string[] = []
  let reviewHead: WorkspaceReview["head"] = head
  let retained: WorkspaceGitHubCIReview | undefined = initial
  let next: RefreshResponse = { status: 200, json: { githubCI: observed } }
  page.setDefaultTimeout(5500)
  page.on("pageerror", error => errors.push(error.message))
  await page.route("**/*", async route => {
    const request = route.request(), url = new URL(request.url())
    const path = url.pathname
    if (url.origin !== origin) return route.abort()
    if (!path.startsWith("/api/")) {
      return route.fulfill({ path: resolve(publicDirectory, "." + (path === "/workspace/" ? "/workspace/index.html" : path)) })
    }
    if (path === refreshPath && request.method() === "POST") {
      posts.push(Object.fromEntries(url.searchParams))
      return respondToRefresh(route, next)
    }
    if (path === refreshPath || request.method() !== "GET") otherWrites.push(`${request.method()} ${path}`)
    if (path === reviewPath) return route.fulfill({ json: fixtureReview(reviewHead, retained) })
    const response = apiResponses.get(path)
    return response === undefined ? route.fulfill({ status: 404, json: { error: "Fixture endpoint unavailable." } })
      : route.fulfill({ json: response })
  })
  await page.goto(origin + "/workspace/")
  await page.getByRole("button", { name: `Open conversation ${conversation}`, exact: true }).click()
  await page.getByText("Review workspace", { exact: true }).click()
  return {
    posts, otherWrites, errors, nextRefresh: (response: RefreshResponse) => { next = response },
    showReview: (nextHead: WorkspaceReview["head"], evidence?: WorkspaceGitHubCIReview) => { reviewHead = nextHead; retained = evidence },
  }
}

const actionsSection = (page: Page) => page.getByRole("region", { name: "GitHub Actions", exact: true })
const refreshCI = (page: Page) => actionsSection(page).getByRole("button", { name: "Refresh GitHub Actions", exact: true })
const refreshReview = (page: Page) => page.getByRole("button", { name: "Refresh review", exact: true }).click()

async function verifyRefresh(page: Page, fixture: Awaited<ReturnType<typeof openReview>>, width: number) {
  const section = actionsSection(page)
  const refresh = refreshCI(page)
  const unverified = section.getByText("GitHub Actions evidence is unverified for this commit.", { exact: true })
  await unverified.waitFor()
  await refreshReview(page)
  await unverified.waitFor()
  assert.deepEqual(fixture.posts, [])
  assert.deepEqual(fixture.otherWrites, [])

  const gate = Promise.withResolvers<void>()
  fixture.nextRefresh({ status: 200, json: { githubCI: observed }, hold: gate.promise })
  await refresh.focus()
  await refresh.press("Enter")
  const reading = section.getByRole("button", { name: "Reading GitHub Actions…", exact: true })
  await reading.waitFor()
  assert.equal(await reading.getAttribute("aria-disabled"), "true")
  assert(await reading.evaluate(element => document.activeElement === element && element.matches(":focus-visible")))
  await reading.press("Space")
  gate.resolve()
  await section.getByRole("status").filter({ hasText: "GitHub Actions evidence updated." }).waitFor()
  assert(await refresh.evaluate(element => document.activeElement === element))
  assert.deepEqual(fixture.posts, [{ bindingID: repository.bindingID, base: repository.baseCommit, commit: head.commit, tree: head.tree }])
  assert(await section.getByText(head.commit, { exact: true }).isVisible())

  const exactLink = section.getByRole("link", { name: `${longName} · run 1234, attempt 2 on GitHub`, exact: true })
  assert.equal(await exactLink.getAttribute("href"), workspaceGitHubCIRunURL(repository.repository, run()))
  for (const text of ["Passed", "Failed", "In progress", "Skipped"]) {
    assert(await section.getByRole("list").getByText(text, { exact: true }).isVisible())
  }
  assert(await section.getByText("More runs may exist for this commit.", { exact: true }).isVisible())
  assert.equal(await section.getByRole("link", { name: /workflow with malformed link/i }).count(), 0)
  const history = section.getByText("Previous commits", { exact: true })
  assert(await section.getByText(past.commit, { exact: true }).isHidden())
  await history.focus()
  await history.press("Enter")
  assert(await section.getByText(past.commit, { exact: true }).isVisible())
  assert.equal(await section.getByText(pastEmpty.commit, { exact: true }).count(), 0)
  assert(await history.evaluate(element => document.activeElement === element && element.matches(":focus-visible")))
  assert(await section.evaluate(element => element.scrollWidth <= element.clientWidth))
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
  if (Bun.env.GITHUB_CI_SCREENSHOTS) {
    await section.screenshot({ path: resolve(Bun.env.GITHUB_CI_SCREENSHOTS, `github-ci-${width}.png`) })
  }
  await history.press("Space")
  assert(await section.getByText(past.commit, { exact: true }).isHidden())
}

async function verifyRecovery(page: Page, fixture: Awaited<ReturnType<typeof openReview>>) {
  const section = actionsSection(page)
  fixture.nextRefresh({ status: 503, json: { error: "GitHub unavailable" } })
  await refreshCI(page).click()
  await section.getByRole("status").filter({ hasText: "Couldn’t read GitHub Actions evidence. Try again." }).waitFor()
  assert(await section.getByText(longName, { exact: true }).isVisible(), "Retain the earlier authenticated observation after a read failure.")
  fixture.nextRefresh({ status: 200, json: { githubCI: noRuns } })
  await refreshCI(page).click()
  await section.getByText("No GitHub Actions push runs found. This commit is unverified by GitHub Actions.", { exact: true }).waitFor()
  assert(await section.getByText(longName, { exact: true }).isHidden())

  const hold = Promise.withResolvers<void>(), sent = Promise.withResolvers<void>()
  fixture.nextRefresh({ status: 200, json: { githubCI: observed }, hold: hold.promise, onSent: () => sent.resolve() })
  await Promise.all([page.waitForRequest(request => new URL(request.url()).pathname === refreshPath), refreshCI(page).click()])
  await section.getByRole("button", { name: "Reading GitHub Actions…", exact: true }).waitFor()
  fixture.showReview(null, { current: "unknown", observations: [past] })
  await refreshReview(page)
  await section.getByText(/observed head unavailable/i).waitFor()
  assert(await refreshCI(page).isHidden())
  hold.resolve()
  await sent.promise
  assert(await section.getByText(longName, { exact: true }).isHidden(), "A prior refresh cannot update cold Review.")
  await section.getByText("Retained commits", { exact: true }).click()
  assert(await section.getByText(past.commit, { exact: true }).isVisible())

  fixture.showReview(head, { current: "unverified", observations: [], unavailable: true })
  await refreshReview(page)
  await section.getByText("Retained GitHub Actions evidence is unavailable.", { exact: true }).waitFor()
  assert(await refreshCI(page).isVisible())
  fixture.showReview(head)
  await refreshReview(page)
  await page.getByRole("heading", { name: "Checks for the exact observed head commit and tree", exact: true }).waitFor()
  assert(await section.isHidden())
}

async function verifyViewport(browser: Browser, width: number) {
  const page = await browser.newPage({ viewport: { width, height: 844 }, serviceWorkers: "block" })
  try {
    const fixture = await openReview(page)
    await verifyRefresh(page, fixture, width)
    await verifyRecovery(page, fixture)
    assert.equal(fixture.posts.length, 4)
    assert.deepEqual(fixture.otherWrites, [])
    assert.deepEqual(fixture.errors, [])
    console.log(`PASS exact GitHub Actions Review at ${width}px`)
  } finally { await page.context().close() }
}

const browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}) })
try {
  await verifyViewport(browser, 390)
  await verifyViewport(browser, 1240)
} finally { await browser.close() }
