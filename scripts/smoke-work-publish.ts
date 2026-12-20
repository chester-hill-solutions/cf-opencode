import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { chromium, type Browser, type Download, type Page, type Route } from "playwright"
import { agentKeyPrefix, conversationKey } from "../src/tenancy"
import { workspaceOfflineSetupEvidence } from "../src/workspace-offline-setup-report"
import { workspacePatchFilename, workspacePatchHeader } from "../src/workspace-patch"
import { sourceCheckpointSHA256, WORKSPACE_SOURCE_CHECKPOINT, type SourceCheckpointStatus } from "../src/workspace-source-checkpoint"
import type { DraftRejectionStatus, PublicationReceipt } from "../src/workspace-publication-contract"
import { formatWorkspaceReviewSummary } from "../src/workspace-review-summary"
import type { WorkspaceReview, WorkspaceReviewCheck } from "../src/workspace-review"
import type { WorkspaceRepositoryBinding, WorkspaceRepositorySelection } from "../src/workspace-repository"
import type { WorkspaceRevisionSelection } from "../src/workspace-revision"
import type { ListedTurn } from "../web/workspace/work-data"
import type { PublicationAttempt } from "../web/workspace/work-publication-data"

// Run after building the UI. Every browser request is intercepted by this fixture.
const origin = "https://workspace.invalid"
const csrfToken = "synthetic-review-csrf"
const user = { id: "review-fixture-user", email: "reviewer@example.invalid" }
const agent = { tenantID: "review-fixture-tenant", agentID: "review-fixture-agent" }
const conversation = conversationKey(agent, "work-review-fixture")
const conversationPath = `/api/conversations/${encodeURIComponent(conversation)}`
const freshRequest = "Retain this synthetic request in the signed-in Work scope."
const publicDirectory = resolve(import.meta.dir, "../public")
const bindingID = "9a1bb035-a03e-458c-a448-06d46e030f82"
const combination = { repository: "https://github.com/example/review-fixture", baseBranch: "main", workingBranch: "aboiteau/review" }
const emptyWork = {
  phase: "idle", activeTurnID: null, queueDepth: 0, settlementBlocked: false,
  checkpointAt: null, sessionID: null, slackConnected: false, pendingApprovals: 0, turns: [],
}
const selection: WorkspaceRevisionSelection = { bindingID, base: "a".repeat(40), commit: "b".repeat(40), tree: "c".repeat(40), remoteHead: null }
const observedAt = Date.UTC(2026, 11, 10, 23, 10)
const review = {
  repository: { ...combination, status: "bound", bindingID, baseCommit: selection.base },
  head: { commit: selection.commit, tree: selection.tree, observedAt }, checks: [],
  coverage: { worktree: "unverified", baselineChecks: "not_run", testOrConfigChanges: "not_evaluated", acceptanceCriteria: "not_recorded" },
}

function receipt(requestID: string): PublicationReceipt {
  return {
    schemaVersion: 1, requestID, repository: combination.repository, branch: combination.workingBranch,
    baseBranch: combination.baseBranch, commit: selection.commit, publishedAt: 2,
    pullRequest: { number: 42, url: `${combination.repository}/pull/42`, draft: true },
  }
}

function fixture() {
  type PublicationInput = Partial<PublicationAttempt> & { resolveDraftRejection?: true }
  const publications: PublicationInput[] = []
  const bindings: WorkspaceRepositorySelection[] = []
  const workRequests: string[] = []
  const chosen = new Map<string, WorkspaceRepositoryBinding>()
  let losesCompletedReceipt = false
  const status = {
    blocked: undefined as string | undefined,
    selection: selection as WorkspaceRevisionSelection | null,
    pending: null as (PublicationAttempt & { draftRejection?: DraftRejectionStatus }) | null,
    publication: null as PublicationReceipt | null,
  }

  function publish(route: Route) {
    if (route.request().method() === "GET") return route.fulfill({ json: status })
    const input = route.request().postDataJSON() as PublicationAttempt & PublicationInput
    publications.push(input)
    if (input.resolveDraftRejection === true) {
      assert.equal(status.pending?.requestID, input.requestID)
      assert.equal(status.pending?.draftRejection, 403)
      status.pending = null
      status.selection = { ...selection, remoteHead: selection.commit }
      return route.fulfill({ json: { requestID: input.requestID, draftRejectionResolved: true } })
    }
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
    const request = route.request()
    assert.equal(request.headers().authorization, undefined)
    if (path === "/api/session") return route.fulfill({ json: { user, session: { id: "review-fixture-session" }, csrfToken, binding: agent,
      agents: [{ ...agent, name: "Fixture", role: "owner", personal: true, slack: false }] } })
    if (request.method() !== "GET") assert.equal(request.headers()["x-csrf-token"], csrfToken)
    if (path === "/api/usage") return route.fulfill({ json: { date: "2026-11-24", costUSD: 0, reservedUSD: 0, admittedUSD: 0, budgetUSD: 1 } })
    if (path === "/api/agent/preferences") return route.fulfill({ json: { workspaceRepo: "", workspaceBranch: "main" } })
    if (path === "/api/conversations") return route.fulfill({ json: { conversations: [
      { key: conversation, lastSeenAt: 1 },
      ...[...chosen].map(([key, { bindingID, workingBranch }]) => ({ key, lastSeenAt: 2, branch: { bindingID, workingBranch } })),
    ] } })
    const key = decodeURIComponent(path.split("/")[3] ?? "")
    if (path.startsWith("/api/conversations/")) assert(key.startsWith(agentKeyPrefix(agent)), "Work used a conversation outside its session binding.")
    return conversationRoute(route, path, key)
  }

  function conversationRoute(route: Route, path: string, key: string) {
    if (path.endsWith("/turns")) return route.fulfill({ json: key === conversation ? { ...emptyWork, sessionID: "ses_fixture", slackConnected: true } : emptyWork })
    if (path.endsWith("/workspace/review")) return route.fulfill({ json: status.pending ? { ...review, head: null } : review })
    if (path.endsWith("/workspace/sync")) return route.fulfill({ json: { mode: "manual", syncedAt: null, result: null } })
    if (path.endsWith("/workspace/publish")) return publish(route)
    if (path.endsWith("/workspace/repository")) return bind(route, key)
    if (path.endsWith("/messages")) {
      const request = route.request()
      assert.equal(request.method(), "POST")
      assert.equal(request.postDataJSON().text, freshRequest)
      workRequests.push(key)
      return route.fulfill({ status: 202, json: { turn: { id: "fixture-scoped-turn", state: "queued" } } })
    }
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

async function readOnlyPublication(page: Page, set: Fixture) {
  set.status.blocked = "GITHUB_CREDENTIAL_UNAVAILABLE"
  set.status.publication = receipt(crypto.randomUUID())
  await openReview(page)
  await page.getByText(/Ask your operator about GitHub access/).waitFor()
  const access = page.getByRole("link", { name: "Check GitHub access in Settings" })
  assert.equal(await access.getAttribute("href"), "/settings/#github")
  assert.equal(await access.getAttribute("target"), "_blank")
  await page.getByRole("link", { name: "Draft pull request #42" }).waitFor()
  const publish = button(page, "Publish draft pull request")
  const command = page.getByRole("textbox", { name: "Slack publish command" })
  assert(await publish.isDisabled())
  assert(await command.isHidden())
  assert(await button(page, "Download patch").isEnabled())
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))

  set.status.blocked = "FUTURE_RESTRICTION"
  await button(page, "Refresh review").click()
  await page.getByText(/Publishing is unavailable. Refresh Review/).waitFor()
  assert(await access.isHidden())
  assert(await publish.isDisabled())
  assert(await command.isHidden())

  set.status.blocked = undefined
  await button(page, "Refresh review").click()
  await command.waitFor()
  assert(await publish.isEnabled())
  assert.equal(set.publications.length, 0)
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
  assert(storage.includes(first.requestID) && !storage.includes(csrfToken))

  set.status.blocked = "WORKSPACE_BUSY"
  await page.reload()
  await openReview(page)
  const retry = button(page, "Retry publication")
  await retry.waitFor()
  await page.getByText(/Wait for work and settlement/).waitFor()
  assert(await retry.isDisabled())
  set.status.blocked = undefined
  await page.route("**/workspace/publish", route => route.fulfill({
    status: 409, json: { error: "Refresh Review after a binding change." },
  }), { times: 1 })
  await button(page, "Refresh review").click()
  await page.getByText("Refresh Review after a binding change.").waitFor()
  assert(await retry.isDisabled())
  await button(page, "Refresh review").click()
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
  await button(page, "Set up a branch").click()
  await page.getByText(/Exact commit selection is unavailable/).waitFor()
  assert(await page.getByLabel("Starting commit (optional)").isHidden())
  await page.getByLabel("GitHub repository URL").fill("https://github.com/EXAMPLE/review-fixture.git")
  await page.getByLabel("Working branch").fill(combination.workingBranch)
  await button(page, "Save branch").click()
  await page.getByText("Checkout pending", { exact: true }).waitFor()
  assert.deepEqual(set.bindings, [combination])
  assert.equal(set.workRequests.length, 0, "Binding must not send work.")
  assert(await button(page, "Send request").isEnabled())
}

async function startsScopedWork(page: Page, set: Fixture) {
  await button(page, "New conversation").press("Enter")
  await page.getByRole("textbox", { name: "Request (required)", exact: true }).fill(freshRequest)
  assert.deepEqual(set.workRequests, [])
  await button(page, "Send request").click()
  await page.getByText("Request accepted.", { exact: true }).waitFor()
  assert.equal(set.workRequests.length, 1)
  const [key] = set.workRequests
  const prefix = agentKeyPrefix(agent)
  assert(key.startsWith(prefix))
  assert.match(key.slice(prefix.length), /^work-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.notEqual(key, conversation)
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

async function resolvesRejectedDraft(page: Page, set: Fixture) {
  const requestID = crypto.randomUUID()
  set.status.pending = { requestID, revision: selection, draftRejection: 403 }
  set.status.selection = null

  await openReview(page)
  await page.getByText(/refused the draft pull request/).waitFor()
  const end = button(page, "End failed publication attempt")
  assert(await end.isEnabled())
  assert(await button(page, "Retry publication").isHidden())
  assert(await button(page, "Publish draft pull request").isHidden())
  assert.equal(set.publications.length, 0)
  if (process.env.WORK_REVIEW_SCREENSHOTS) await page.locator(".work-publication").screenshot({
    path: resolve(process.env.WORK_REVIEW_SCREENSHOTS, "rejected-draft-" + page.viewportSize()?.width + ".png"),
  })
  await end.press("Enter")
  await page.getByText(/The pushed branch remains on GitHub/).waitFor()
  assert.deepEqual(set.publications, [{ requestID, resolveDraftRejection: true }])
  assert(await button(page, "Publish draft pull request").isHidden())

  await button(page, "Refresh review").click()
  await button(page, "Publish draft pull request").waitFor()
  assert.equal(set.publications.length, 1)
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
}

async function readDownload(page: Page, label: string, filename: string) {
  const [download] = await Promise.all([page.waitForEvent("download"), button(page, label).click()])
  assert.equal(download.suggestedFilename(), filename)
  return readFile(await download.path(), "utf8")
}

const cacheDigest = "6".repeat(64)
const checkIDs = { base: "check-recorded-base", head: "check-exact-head", stale: "check-wrong-tree" }

function handoffCheck(requestID: string, commit: string, tree: string, comparison: WorkspaceReviewCheck["comparison"]): WorkspaceReviewCheck {
  return { requestID, commit, tree, comparison, argv: ["bun", "test"], status: "completed",
    result: { outcome: "passed", exitCode: 0, finishedAt: observedAt - 1000, provenance: "local_operator", cleanup: "confirmed" } }
}

function handoffReview(currentTree: string): WorkspaceReview {
  const base = handoffCheck(checkIDs.base, selection.base, "a".repeat(40), "different")
  const head = handoffCheck(checkIDs.head, selection.commit, currentTree, "matches")
  const stale = handoffCheck(checkIDs.stale, selection.commit, "d".repeat(40), "different")
  const current = currentTree === selection.tree
  const hashes = { manifestSHA256: "4".repeat(64), lockfileSHA256: "5".repeat(64) }
  const receipt = { commit: selection.commit, tree: selection.tree, platform: "linux/amd64" as const, imageID: `sha256:${"7".repeat(64)}`,
    reportedAt: observedAt - 1000, finishedAt: observedAt - 2000, outcome: "passed" as const, exitCode: 0, cleanupConfirmed: true,
    freshness: { before: "matched" as const, after: "matched" as const }, provenance: "authenticated_collector" as const,
    comparison: current ? "matches" as const : "different" as const, verified: current }
  return {
    ...review, repository: { ...combination, bindingID, baseCommit: selection.base, status: "bound" },
    head: { ...review.head, tree: currentTree }, checks: [base, head, stale],
    coverage: { worktree: "unverified", baselineChecks: "recorded", testOrConfigChanges: "not_evaluated", acceptanceCriteria: "not_recorded" },
    baselineComparisons: [{ baseRequestID: base.requestID, headRequestID: head.requestID }],
    offlineSetup: [{ ...receipt, requestID: "fixture-install-receipt", checker: "matches", setup: workspaceOfflineSetupEvidence(hashes) }],
    projectSetup: [{ ...receipt, requestID: "project-install-receipt", approval: "matches",
      profile: { repository: combination.repository, registry: "https://registry.npmjs.org", tool: { name: "bun", version: "1.4.5" },
        ...hashes, cache: { sha256: cacheDigest, bytes: 12233 }, inventory: { count: 44, sha256: "8".repeat(64) } } }],
  }
}

function pausedSummary() {
  return { requested: Promise.withResolvers<void>(), released: Promise.withResolvers<void>(), settled: Promise.withResolvers<void>() }
}

function reviewSummaryFixture() {
  const turnID = "turn_review_summary", older = "turn_older_order"
  const criteria = "Keep the full committed filename and preserve the test result."
  const olderCriteria = "Preserve the previously accepted retry behavior."
  const turn: ListedTurn = {
    id: turnID, state: "completed", acceptedAt: "2026-12-10T23:00:00Z", queuePosition: null,
    accounting: { state: "settled" }, configuration: { settingsVersion: null, fingerprint: null },
    cancellation: { requested: false, observedStop: false, settled: false },
    recovery: { available: false, fromTurnID: null, restored: false },
  }
  const { base, commit, tree } = selection
  const patch = workspacePatchHeader(combination.repository, { base, commit, tree })
  const summaryRequests: Array<Record<string, string>> = [], patchRequests: Array<Record<string, string>> = []
  let currentTree = tree, pending: ReturnType<typeof pausedSummary> | undefined
  let stale = false
  const goal = "Review committed changes", accepted = new Map([[turnID, criteria], [older, olderCriteria]])

  function summary(selectedTurn: string, selectedTree: string) {
    return formatWorkspaceReviewSummary({
      binding: { schemaVersion: 1, status: "bound", bindingID, baseCommit: base, ...combination },
      revision: { base, commit, tree: selectedTree }, observedAt, checks: handoffReview(selectedTree).checks,
      order: { turnID: selectedTurn, acceptedAt: Date.parse(turn.acceptedAt), order: { goal, acceptanceCriteria: accepted.get(selectedTurn) ?? "" } },
    })
  }

  async function summaryResponse(route: Route, searchParams: URLSearchParams) {
    assert.equal(route.request().method(), "GET")
    summaryRequests.push(Object.fromEntries(searchParams))
    if (stale) return route.fulfill({ status: 409, json: { error: "Review changed. Refresh Review and download the summary again." } })
    const body = summary(searchParams.get("turnID") ?? turnID, searchParams.get("tree") ?? tree)
    const pause = pending
    pending = undefined
    if (!pause) return route.fulfill({ contentType: "text/plain", body })
    pause.requested.resolve()
    await pause.released.promise
    try { await route.fulfill({ contentType: "text/plain", body }) }
    catch { /* Chromium may have already cancelled the client request. */ }
    finally { pause.settled.resolve() }
  }

  async function intercept(route: Route) {
    const { pathname, searchParams } = new URL(route.request().url())
    assert.equal(route.request().headers().authorization, undefined)
    if (pathname.endsWith("/turns")) return route.fulfill({ json: { ...emptyWork, sessionID: "ses_fixture", turns: [{ ...turn, id: older }, turn] } })
    const selected = pathname.split("/").at(-1) ?? ""
    if (pathname.endsWith(`/turns/${selected}`) && accepted.has(selected)) {
      return route.fulfill({ json: { turn: { ...turn, id: selected, workOrder: { goal, acceptanceCriteria: accepted.get(selected) } } } })
    }
    if (pathname.endsWith("/workspace/review")) return route.fulfill({ json: handoffReview(currentTree) })
    if (pathname.endsWith("/review/patch")) {
      patchRequests.push(Object.fromEntries(searchParams))
      return route.fulfill({ contentType: "application/octet-stream", body: patch })
    }
    return pathname.endsWith("/review/summary") ? summaryResponse(route, searchParams) : route.fallback()
  }
  return { intercept, criteria, patch, summary, turnID, older, olderCriteria, summaryRequests, patchRequests,
    markStale: () => { stale = true }, moveTree: (next: string) => { currentTree = next },
    pauseNext: () => { pending = pausedSummary(); return pending } }
}

async function assertHandoffEvidence(page: Page) {
  for (const name of ["Retained checks for base commit", "Checks for the exact observed head commit and tree"]) {
    await page.getByRole("heading", { name, exact: true }).locator("..").getByText("bun test", { exact: true }).waitFor()
  }
  await page.getByText("Base passed. Observed head passed.", { exact: true }).waitFor()
  const setup = page.getByRole("region", { name: "Setup evidence", exact: true })
  for (const name of ["Project setup", "Fixture setup"]) {
    await setup.getByRole("region", { name, exact: true }).getByText(`${name} passed`, { exact: true }).waitFor()
  }
}

async function downloadsExactReviewHandoff(page: Page, set: Fixture) {
  const f = reviewSummaryFixture()
  await page.route(`**${conversationPath}/**`, f.intercept)
  await openReview(page)
  const turn = page.getByRole("combobox", { name: "Work turn" })
  await turn.selectOption(f.turnID)
  await page.getByText(f.criteria, { exact: true }).waitFor()
  await assertHandoffEvidence(page)
  assert.equal(f.summaryRequests.length, 0)
  const { bindingID: binding, base, commit, tree } = selection
  const revision = { bindingID: binding, base, commit, tree }
  assert.equal(await readDownload(page, "Download patch", workspacePatchFilename(commit)), f.patch)
  const summary = await readDownload(page, "Download review summary", `aboiteau-review-${commit.slice(0, 12)}.txt`)
  assert.equal(summary, f.summary(f.turnID, tree))
  assert(summary.includes(checkIDs.head))
  for (const excluded of [checkIDs.base, checkIDs.stale, "fixture-install-receipt", "project-install-receipt", cacheDigest, "diff --git"]) {
    assert(!summary.includes(excluded), `Unexpected portable evidence: ${excluded}`)
  }
  assert.deepEqual(f.patchRequests, [revision])
  assert.deepEqual(f.summaryRequests, [{ ...revision, turnID: f.turnID }])
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "Review downloads should fit the viewport.")
  const screenshotDirectory = process.env.WORK_REVIEW_SCREENSHOTS
  if (screenshotDirectory) {
    const reviewPanel = page.locator("details.workspace-review").filter({ has: page.getByText("Review workspace", { exact: true }) })
    await reviewPanel.screenshot({ path: resolve(screenshotDirectory, `review-handoff-${page.viewportSize()?.width}.png`) })
  }
  f.markStale()
  await button(page, "Download review summary").press("Enter")
  await page.getByText(/Refresh Review and download/i).waitFor()
  assert.equal(await turn.inputValue(), f.turnID)
  assert.equal(set.workRequests.length, 0)
  assert.equal(set.publications.length, 0)
}

async function cancelsObsoleteReviewDownloads(page: Page, set: Fixture) {
  const f = reviewSummaryFixture(), downloads: Download[] = []
  page.on("download", download => downloads.push(download))
  await page.route(`**${conversationPath}/**`, f.intercept)
  await openReview(page)
  const turn = page.getByRole("combobox", { name: "Work turn" })
  const summaryButton = button(page, "Download review summary")
  const startSummary = () => Promise.all([
    page.waitForRequest(request => new URL(request.url()).pathname.endsWith("/review/summary")), summaryButton.press("Enter"),
  ])
  await turn.selectOption(f.turnID)
  await page.getByText(f.criteria, { exact: true }).waitFor()
  const first = f.pauseNext()
  await startSummary()
  await first.requested.promise
  await button(page, "Preparing summary…").waitFor()
  await turn.selectOption(f.older)
  await page.getByText(f.olderCriteria, { exact: true }).waitFor()
  assert.equal(await turn.inputValue(), f.older)
  const filename = `aboiteau-review-${selection.commit.slice(0, 12)}.txt`
  assert.equal(await readDownload(page, "Download review summary", filename), f.summary(f.older, selection.tree))
  first.released.resolve()
  await first.settled.promise
  assert.equal(downloads.length, 1)

  const second = f.pauseNext()
  await startSummary()
  await second.requested.promise
  const replacementTree = "e".repeat(40)
  f.moveTree(replacementTree)
  const refresh = button(page, "Refresh review")
  await refresh.press("Enter")
  await page.getByText("Past project setup passed", { exact: true }).waitFor()
  assert(await refresh.evaluate(element => element === document.activeElement))
  second.released.resolve()
  await second.settled.promise
  assert.equal(await readDownload(page, "Download review summary", filename), f.summary(f.older, replacementTree))
  assert.equal(downloads.length, 2)
  assert.deepEqual(f.summaryRequests.map(({ tree, turnID }) => ({ tree, turnID })), [
    { tree: selection.tree, turnID: f.turnID }, { tree: selection.tree, turnID: f.older },
    { tree: selection.tree, turnID: f.older }, { tree: replacementTree, turnID: f.older },
  ])
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
  assert.equal(set.workRequests.length + set.publications.length, 0)
}

const diffText = [
  "diff --git a/src/format.ts b/src/format.ts",
  "index " + "c".repeat(40) + ".." + "d".repeat(40) + " 100644",
  "--- a/src/format.ts", "+++ b/src/format.ts", "@@ -1,3 +1,3 @@",
  " export function amount(units: number) {",
  "-\treturn (units / 100).toFixed(2)",
  "+\treturn (units / 1000).toFixed(3)  ",
  " }",
  "diff --git a/tests/format.test.ts b/tests/format.test.ts",
  "new file mode 100644", "--- /dev/null", "+++ b/tests/format.test.ts",
  "@@ -0,0 +1,3 @@", "+import { amount } from '../src/format'",
  "+expect(amount(1250)).toBe('1.250')", "+// <img src=x onerror=attack()>",
  "\\ No newline at end of file", "",
].join("\n")

async function checkpointFixture(page: Page) {
  const { base, commit, tree } = selection
  const patch = workspacePatchHeader(combination.repository, { base, commit, tree }, Buffer.byteLength(diffText)) + diffText
  const bytes = new TextEncoder().encode(patch)
  const sha256 = await sourceCheckpointSHA256(bytes)
  const recovery: SourceCheckpointStatus = {
    workspaceCheckpointAt: null, checkpointPending: true, workspaceFailure: null, source: null, sourceFailure: null,
    sourceRestoreFailure: null, sourceRestoreFailureRecord: null, activityAfterCapture: null,
  }
  const downloads: Download[] = []
  let requests = 0
  page.on("download", download => downloads.push(download))
  await page.route(origin + "/api/**", route => {
    const request = route.request(), url = new URL(request.url())
    assert.equal(request.method(), "GET", "Inspecting recovery must not mutate the workspace.")
    assert.equal(request.headers().authorization, undefined)
    if (url.pathname === conversationPath + "/turns") return route.fulfill({
      json: { ...emptyWork, sessionID: "ses_fixture", slackConnected: true, sourceRecovery: recovery },
    })
    if (url.pathname === conversationPath + "/workspace/review") return route.fulfill({ json: { ...review, head: null } })
    if (url.pathname !== conversationPath + WORKSPACE_SOURCE_CHECKPOINT + "/patch") return route.fallback()
    assert.deepEqual([...url.searchParams], [["sha256", sha256]])
    // Equal length, different digest on the first request.
    const body = ++requests === 1 ? patch.replace("1250", "1251") : patch
    return route.fulfill({ contentType: "application/octet-stream", body })
  })
  function savedSource() {
    recovery.source = { bindingID, base, commit, tree, sha256, bytes: bytes.byteLength, capturedAt: observedAt }
    recovery.activityAfterCapture = true
    recovery.sourceFailure = { phase: "source", reason: "timeout", at: observedAt + 60_000 }
    recovery.workspaceFailure = { phase: "workspace", reason: "size_limit", at: observedAt + 120_000 }
    recovery.sourceRestoreFailure = "conflict"
    recovery.sourceRestoreFailureRecord = { schemaVersion: 1, reason: "conflict", at: observedAt + 180_000 }
  }
  return { recovery, savedSource, patch, downloads, requests: () => requests }
}

const recoveryPanel = (page: Page) => page.getByRole("region", { name: "Workspace recovery", exact: true })
const sourceDownload = "Download checkpoint source"

async function checkCheckpointPanel(page: Page, state: "missing" | "saved" | "cleared") {
  const panel = recoveryPanel(page)
  const grid = panel.locator("dl.inspection-grid")
  const field = (name: string) => grid.getByText(name, { exact: true }).locator("..").locator("dd")
  const source = field("Verified source checkpoint")
  const full = field("Full workspace checkpoint")
  await source.waitFor()
  if (state !== "cleared") {
    assert(await full.isVisible(), "A pending full workspace checkpoint must be separate from verified source.")
    assert.equal(await full.locator('[data-tone="busy"]').innerText(), "Pending")
  } else {
    assert.equal(await full.count(), 0)
    assert.equal(await grid.getByText("Pending", { exact: true }).count(), 0)
  }
  assert.equal(await panel.getByText(/Capturing checkpoint/).count(), 0)
  if (state === "missing") {
    assert.equal(await source.innerText(), "Unavailable")
    assert.equal(await button(page, sourceDownload).count(), 0)
  } else {
    assert.equal(await source.locator("time").getAttribute("datetime"), new Date(observedAt).toISOString())
    assert.equal(await field("Required base commit").locator("code").getAttribute("title"), selection.base)
    assert.match(await field("Source coverage").innerText(), /Turn activity was recorded after this checkpoint/)
    assert.match(await field("Latest source capture").innerText(), /Source capture timed out/)
    assert.match(await field("Full checkpoint failure").innerText(), /Workspace capture exceeded the size limit/)
    if (state === "saved") {
      const labels = await grid.locator("dt").allInnerTexts()
      assert(labels.indexOf("Full workspace checkpoint") > labels.indexOf("Full checkpoint failure"))
    }
    await panel.getByText("Source recovery blocked", { exact: true }).waitFor()
    await panel.getByText(/The restored workspace conflicts with the source checkpoint/).waitFor()
    assert(await button(page, sourceDownload).isEnabled())
  }
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  if (process.env.WORK_REVIEW_SCREENSHOTS) await panel.screenshot({
    path: resolve(process.env.WORK_REVIEW_SCREENSHOTS, `checkpoint-${state}-${page.viewportSize()?.width}.png`),
  })
}

async function pendingCheckpoint(page: Page, set: Fixture) {
  const source = await checkpointFixture(page)
  set.status.selection = null
  await openReview(page)
  await page.getByRole("heading", { name: "Observed head unavailable" }).waitFor()
  assert(await button(page, "Download patch").isHidden())
  assert(await button(page, "Publish draft pull request").isHidden())
  await checkCheckpointPanel(page, "missing")

  const refresh = button(page, "Refresh status")
  source.savedSource()
  await refresh.press("Enter")
  await button(page, sourceDownload).waitFor()
  await checkCheckpointPanel(page, "saved")
  await button(page, "Copy base commit " + selection.base.slice(0, 7)).click()
  await button(page, "Base commit copied").waitFor()
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), selection.base)
  assert.equal(source.requests(), 0)
  assert.equal(source.downloads.length, 0)

  await button(page, sourceDownload).click()
  const mismatch = recoveryPanel(page).getByRole("alert")
  await mismatch.waitFor()
  assert.equal(await mismatch.innerText(), "Source checkpoint digest mismatch.")
  assert.equal(source.requests(), 1)
  assert.equal(source.downloads.length, 0)
  assert.equal(await readDownload(page, sourceDownload, workspacePatchFilename(selection.commit)), source.patch)
  await mismatch.waitFor({ state: "detached" })

  source.recovery.checkpointPending = false
  await refresh.press("Enter")
  await recoveryPanel(page).getByText("Full workspace checkpoint", { exact: true }).waitFor({ state: "detached" })
  assert(await refresh.evaluate(node => node === document.activeElement))
  await checkCheckpointPanel(page, "cleared")
  assert.equal(source.requests(), 2)
  assert.equal(source.downloads.length, 1)
  assert.equal(set.workRequests.length + set.publications.length + set.bindings.length, 0)
}

function diffFixture(page: Page) {
  const { base, commit, tree } = selection
  const revision = { base, commit, tree }
  const header = workspacePatchHeader(combination.repository, revision)
  let body = diffText, status = 200, requests = 0
  const pause = pausedSummary()
  async function intercept(route: Route) {
    const request = route.request(), url = new URL(request.url())
    assert.equal(request.method(), "GET")
    assert.equal(request.headers().authorization, undefined)
    assert.deepEqual(Object.fromEntries(url.searchParams), { bindingID, ...revision })
    if (url.pathname.endsWith("/changes")) return route.fulfill({ json: { revision, totalFiles: 2, files: [
      { path: "tests/format.test.ts", status: "added", category: "test" },
      { path: "src/format.ts", status: "modified", category: "other" },
    ] } })
    assert(url.pathname.endsWith("/patch"))
    requests++
    if (status === 202) {
      pause.requested.resolve()
      await pause.released.promise
      try { await route.fulfill({ contentType: "application/octet-stream", body: header + diffText }) }
      catch { /* Cancelling the review can abort the browser request. */ }
      finally { pause.settled.resolve() }
      return
    }
    if (status !== 200) return route.fulfill({ status, json: { error: "Unavailable" } })
    await route.fulfill({ contentType: "application/octet-stream", body: header + body })
  }
  return {
    setup: () => page.route("**" + conversationPath + "/workspace/review/*?*", intercept),
    respond: (code: number, text = diffText) => { body = text; status = code },
    count: () => requests, pause,
  }
}

async function previewDiff(page: Page, set: Fixture) {
  const source = diffFixture(page)
  await source.setup()
  await openReview(page)
  const summary = page.getByText("Committed diff", { exact: true })
  await page.getByText("Changed files", { exact: true }).press("Enter")
  await page.getByText("tests/format.test.ts", { exact: true }).waitFor()
  assert.equal(source.count(), 0)
  await summary.press("Enter")
  const panel = page.locator(".review-inspection")
  const viewport = panel.locator('[data-slot="code-block-viewport"]')
  await viewport.waitFor()
  assert.equal(source.count(), 1)
  const title = panel.locator('[data-slot="code-block-title"]')
  assert(await title.evaluate(node => node.clientHeight <= parseFloat(getComputedStyle(node).lineHeight) + 1))
  assert(await viewport.evaluate(node => node.clientWidth >= Math.min(innerWidth - 72, 640)))
  assert.equal(await viewport.textContent(), diffText)
  assert.equal(await viewport.locator("img").count(), 0)
  assert.equal(await viewport.locator('[data-change="removed"]').count(), 1)
  assert.equal(await viewport.locator('[data-change="added"]').count(), 4)
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  if (process.env.WORK_REVIEW_SCREENSHOTS) await panel.screenshot({
    path: resolve(process.env.WORK_REVIEW_SCREENSHOTS, "diff-" + page.viewportSize()?.width + ".png"),
  })
  await page.keyboard.press("Tab")
  await page.keyboard.press("Tab")
  assert(await viewport.evaluate(node => document.activeElement === node))
  if (await viewport.evaluate(node => node.scrollWidth > node.clientWidth)) {
    await viewport.press("ArrowRight")
    await page.waitForFunction(() => (document.querySelector('[data-slot="code-block-viewport"]')?.scrollLeft ?? 0) > 0)
  }
  await button(page, "Copy code").click()
  await button(page, "Copied").waitFor()
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), diffText)
  assert(!await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]).includes("format.test.ts")))
  await summary.press("Enter")
  await viewport.waitFor({ state: "detached" })
  assert.equal(set.workRequests.length + set.publications.length, 0)
}

async function unavailableDiff(page: Page, set: Fixture) {
  const source = diffFixture(page)
  await source.setup()
  await openReview(page)
  const summary = page.getByText("Committed diff", { exact: true })
  for (const [status, text, message] of [
    [403, "", /Access denied/], [409, "", /revision changed/],
    [200, "diff --git a/logo b/logo\nGIT binary patch\nliteral 120\n", /includes binary changes/],
    [200, diffText.repeat(240), /too large to preview/], [200, diffText.slice(0, -2), /patch is incomplete/],
  ] as const) {
    source.respond(status, text)
    await summary.press("Enter")
    await page.getByText(message).waitFor()
    assert.equal(await page.locator('[data-slot="code-block"]').count(), 0)
    await summary.press("Enter")
    await page.getByText(message).waitFor({ state: "detached" })
  }
  source.respond(503)
  await summary.press("Enter")
  await button(page, "Retry committed diff").waitFor()
  source.respond(202)
  await button(page, "Retry committed diff").press("Enter")
  await source.pause.requested.promise
  assert(await summary.evaluate(node => node === document.activeElement))
  await button(page, "Refresh review").press("Enter")
  await summary.waitFor()
  source.pause.released.resolve()
  await source.pause.settled.promise
  assert.equal(await page.locator('[data-slot="code-block"]').count(), 0)
  assert.equal(set.workRequests.length + set.publications.length, 0)
}

async function scenario(browser: Browser, run: (page: Page, set: Fixture) => Promise<void>, width = 390) {
  const context = await browser.newContext({ serviceWorkers: "block", viewport: { width, height: width === 320 ? 568 : 800 },
    permissions: ["clipboard-read", "clipboard-write"] })
  try {
    const page = await context.newPage()
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    page.setDefaultTimeout(5000)
    const set = fixture()
    await page.route("**/*", set.intercept)
    await page.goto(`${origin}/workspace/`)
    await page.getByText(`Signed in as ${user.email}.`, { exact: true }).waitFor()
    await run(page, set)
    assert.deepEqual(errors, [])
    console.log(`PASS ${run.name} (${width}px)`)
  } finally { await context.close() }
}

const browser = await chromium.launch({
  headless: true,
  ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}),
})
try {
  await scenario(browser, newBinding)
  await scenario(browser, startsScopedWork)
  await scenario(browser, readOnlyPublication, 320)
  await scenario(browser, readOnlyPublication, 1240)
  await scenario(browser, recoverPublication)
  await scenario(browser, readLostCompletion)
  await scenario(browser, staleAndRefRecreation)
  await scenario(browser, resolvesRejectedDraft, 320)
  await scenario(browser, resolvesRejectedDraft, 1240)
  await scenario(browser, downloadsExactReviewHandoff)
  await scenario(browser, downloadsExactReviewHandoff, 1240)
  await scenario(browser, cancelsObsoleteReviewDownloads)
  await scenario(browser, cancelsObsoleteReviewDownloads, 1240)
  for (const width of [1240, 375, 320]) await scenario(browser, previewDiff, width)
  await scenario(browser, unavailableDiff)
  for (const width of [320, 1280]) await scenario(browser, pendingCheckpoint, width)
} finally { await browser.close() }
