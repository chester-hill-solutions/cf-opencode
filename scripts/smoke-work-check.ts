import assert from "node:assert/strict"
import { resolve } from "node:path"
import { chromium, type Browser, type Page, type Route } from "playwright"
import { conversationKey } from "../src/tenancy"
import { DEFAULT_WORKSPACE_CHECK_ARGV } from "../src/workspace-check"
import type { WorkspaceCheckIntent } from "../src/workspace-check"
import type { WorkspaceReview, WorkspaceReviewCheck } from "../src/workspace-review"

// Run after building the UI. All browser requests are synthetic and intercepted.
const origin = "https://work-check.invalid"
const publicDirectory = resolve(import.meta.dir, "../public")
const csrfToken = "browser-check-fixture-csrf"
const agent = { tenantID: "check-fixture-tenant", agentID: "check-fixture-agent" }
const conversation = conversationKey(agent, "work-check-fixture")
const conversationPath = `/api/conversations/${encodeURIComponent(conversation)}`
const bindingID = "9a1bb035-a03e-458c-a448-06d46e030f82"
const combination = { repository: "https://github.com/example/check-fixture", baseBranch: "main", workingBranch: "aboiteau/check" }
const binding = { ...combination, schemaVersion: 1 as const, status: "bound" as const, bindingID, baseCommit: "a".repeat(40) }
const selection = { base: binding.baseCommit, commit: "b".repeat(40), tree: "c".repeat(40) }
const imageID = `sha256:${"1".repeat(64)}`
const observedAt = Date.UTC(2026, 11, 15, 18, 0)
const requestID = "11111111-1111-4111-8111-111111111111"
const emptyWork = {
  phase: "idle", activeTurnID: null, queueDepth: 0, settlementBlocked: false, checkpointAt: null,
  sessionID: null, slackConnected: false, pendingApprovals: 0, turns: [],
}
const refusal = {
  cold: { status: 409, json: { code: "WORKSPACE_CHECK_RUNTIME_NOT_WARM",
    error: "The workspace is cold. Restore it in Work Review, then request the check again." } },
  busy: { status: 409, json: { code: "WORKSPACE_CHECK_WORKSPACE_BUSY",
    error: "The workspace is busy with current work or recovery. Wait for it to finish, then request the check again." } },
  unavailable: { status: 503, json: { code: "CHECK_COLLECTOR_UNAVAILABLE",
    error: "The trusted check collector is unavailable. Ask your operator to configure the collector, or review retained checks." } },
}
type Reply = { kind: "refusal"; status: number; json: object } | { kind: "success" }
type Body = Record<string, unknown>

function queuedCheck(argv: string[]): WorkspaceReviewCheck {
  return { requestID, argv, commit: selection.commit, tree: selection.tree, status: "queued", comparison: "matches", result: null }
}

function intentFor(argv: string[]): WorkspaceCheckIntent {
  return {
    requestID, expectedBindingID: bindingID, commitOID: selection.commit, argv, imageID, timeoutMs: 120000,
    schemaVersion: 1, mode: "committed_only", binding, status: "exported", checksNotRun: true,
    createdAt: observedAt, source: { treeOID: selection.tree, sourceSHA256: "d".repeat(64) }, worktreeChanges: "unverified",
  }
}

function executionFor() {
  return {
    schemaVersion: 1, requestID, status: "queued", queuedAt: observedAt, target: null, attempt: null,
    receipt: null, completedAt: null, completionSHA256: null, cleanupReconciledAt: null, logs: null,
    notification: { status: "not_requested", attempts: 0, nextAttemptAt: 0 },
  }
}

function reviewFor(head: { commit: string; tree: string } | null, checks: WorkspaceReviewCheck[]): WorkspaceReview {
  return {
    repository: { bindingID, repository: combination.repository, baseBranch: combination.baseBranch,
      workingBranch: combination.workingBranch, baseCommit: binding.baseCommit, status: "bound" },
    head: head ? { ...head, observedAt } : null,
    checks,
    coverage: { worktree: "unverified", baselineChecks: checks.some(check => check.status === "completed") ? "recorded" : "not_run",
      testOrConfigChanges: "not_evaluated", acceptanceCriteria: "not_recorded" },
  }
}

function fixture() {
  const state = {
    next: { kind: "success" } as Reply,
    head: { commit: selection.commit, tree: selection.tree } as { commit: string; tree: string } | null,
    checks: [] as WorkspaceReviewCheck[],
    bodies: [] as Body[],
    writes: [] as string[],
  }
  function interceptCheck(route: Route) {
    assert.equal(route.request().method(), "POST")
    assert.equal(route.request().headers()["x-csrf-token"], csrfToken)
    assert.equal(route.request().headers()["x-aboiteau-session-id"], "check-fixture-session")
    assert.equal(route.request().headers()["x-aboiteau-agent-scope"], "agent-scope")
    const body = route.request().postDataJSON() as Body
    state.bodies.push(body)
    assert.deepEqual(Object.keys(body).sort(), ["argv", "bindingID", "commit", "idempotencyKey", "tree"])
    assert.equal(body.bindingID, bindingID)
    assert.equal(body.commit, selection.commit)
    assert.equal(body.tree, selection.tree)
    assert.deepEqual(body.argv, [...DEFAULT_WORKSPACE_CHECK_ARGV])
    const reply = state.next
    if (reply.kind === "refusal") return route.fulfill({ status: reply.status, json: reply.json })
    const argv = body.argv as string[]
    const check = queuedCheck(argv)
    state.checks = [check]
    return route.fulfill({ status: 201, json: { workspaceCheck: intentFor(argv), execution: executionFor(), replayed: false } })
  }
  function conversationRoute(route: Route, path: string) {
    const request = route.request()
    if (request.method() !== "GET") state.writes.push(`${request.method()} ${path}`)
    if (path.endsWith("/turns")) return route.fulfill({ json: emptyWork })
    if (path.endsWith("/workspace/review")) return route.fulfill({ json: reviewFor(state.head, state.checks) })
    if (path.endsWith("/workspace/checks")) return interceptCheck(route)
    if (path.endsWith("/workspace/repository")) return route.fulfill({ json: { workspaceRepository: binding } })
    if (path.endsWith("/workspace/sync")) return route.fulfill({ json: { mode: "manual", syncedAt: null, result: null } })
    if (path.endsWith("/workspace/publish")) return route.fulfill({ json: { selection: null, pending: null, publication: null, evidence: null } })
    return route.fulfill({ status: 404, json: { error: "Fixture endpoint unavailable." } })
  }
  function authenticate(route: Route, path: string) {
    const request = route.request()
    assert.equal(request.headers().authorization, undefined)
    if (path === "/api/session") return route.fulfill({ json: {
      user: { id: "fixture-user", email: "checker@example.invalid" }, session: { id: "check-fixture-session" },
      csrfToken, binding: agent, agentScope: "agent-scope",
      agents: [{ ...agent, name: "Fixture", role: "owner", personal: true, slack: false }],
    } })
    if (path === "/api/usage") return route.fulfill({ json: { date: "2026-12-15", costUSD: 0, reservedUSD: 0, admittedUSD: 0, budgetUSD: 1 } })
    if (path === "/api/conversations") return route.fulfill({ json: { conversations: [{ key: conversation, lastSeenAt: 1 }] } })
    if (path === "/api/work-run-transfers/results") return route.fulfill({ json: { results: [] } })
    if (path === "/api/agent/preferences") return route.fulfill({ json: { workspaceRepo: "", workspaceBranch: "main" } })
    if (path.startsWith(conversationPath + "/")) return conversationRoute(route, path)
    return route.fulfill({ status: 404, json: { error: "Fixture endpoint unavailable." } })
  }
  function intercept(route: Route) {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    if (url.pathname.startsWith("/api/")) return authenticate(route, url.pathname)
    const path = url.pathname === "/workspace/" ? "/workspace/index.html" : url.pathname
    return route.fulfill({ path: resolve(publicDirectory, "." + path) })
  }
  return { state, intercept }
}

type Fixture = ReturnType<typeof fixture>
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true })
const message = (page: Page, text: string) => page.getByText(text, { exact: true })

async function refuse(page: Page, set: Fixture, reply: { status: number; json: object }, expected: string) {
  set.state.next = { kind: "refusal", ...reply }
  await button(page, "Request check").click()
  await message(page, expected).waitFor()
  assert(await button(page, "Request check").isEnabled())
}

async function openReview(page: Page) {
  await page.goto(origin + "/workspace/")
  await button(page, `Open conversation ${conversation}`).click()
  await page.getByText("Review workspace", { exact: true }).click()
  await button(page, "Request check").waitFor()
}

async function exercise(page: Page, set: Fixture) {
  await openReview(page)
  assert.equal(set.state.bodies.length, 0)
  await refuse(page, set, refusal.cold, refusal.cold.json.error)
  await refuse(page, set, refusal.busy, refusal.busy.json.error)
  await refuse(page, set, refusal.unavailable, refusal.unavailable.json.error)
  assert.equal(set.state.bodies.length, 3)
  const keys = new Set(set.state.bodies.map(body => body.idempotencyKey))
  assert.equal(keys.size, 1, "Retries before acknowledgement must reuse the same request key.")

  set.state.next = { kind: "success" }
  await button(page, "Request check").click()
  await page.getByText("Check request queued for the observed commit and tree. Refresh Review to follow collector progress.", { exact: true }).waitFor()
  assert.equal(set.state.bodies.length, 4)
  assert.equal(set.state.bodies[3]?.idempotencyKey, set.state.bodies[0]?.idempotencyKey)
  await message(page, "Queued").waitFor()
  assert.equal(await message(page, "Passed").count(), 0, "Queued checks must not claim a result before a receipt.")

  const queued = set.state.checks[0]
  if (!queued) throw new Error("The successful request did not retain a queued check.")
  set.state.checks = [{ ...queued, status: "claimed" }]
  await button(page, "Refresh review").click()
  await message(page, "Claimed by checker").waitFor()
  assert.equal(await message(page, "Passed").count(), 0, "Claimed checks must not claim a result before a receipt.")

  set.state.checks = [{ ...queued, status: "completed",
    result: { outcome: "passed", exitCode: 0, finishedAt: observedAt, provenance: "local_operator", cleanup: "confirmed" } }]
  await button(page, "Refresh review").click()
  await message(page, "Passed").waitFor()
  await message(page, "Exit code 0").waitFor()
  await message(page, selection.commit).first().waitFor()

  set.state.head = null
  await button(page, "Refresh review").click()
  await page.getByText(/workspace is cold or its current commit and tree could not be verified/i).waitFor()
  assert.equal(await button(page, "Request check").count(), 0)
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "Review should fit the viewport.")
}

async function scenario(browser: Browser) {
  const context = await browser.newContext({ serviceWorkers: "block" })
  try {
    const page = await context.newPage()
    const errors: string[] = []
    page.on("pageerror", error => errors.push(error.message))
    page.setDefaultTimeout(6000)
    const set = fixture()
    await page.route("**/*", set.intercept)
    await exercise(page, set)
    assert.deepEqual(errors, [], "Unexpected exceptions in the Work page.")
    console.log("PASS browser Work requests an exact committed check, shows progress and refusals")
  } finally { await context.close() }
}

const browser = await chromium.launch(
  process.env.SMOKE_CHROMIUM_PATH ? { executablePath: process.env.SMOKE_CHROMIUM_PATH } : undefined,
)
try { await scenario(browser) } finally { await browser.close() }
console.log("PASS smoke-work-check (browser-local grade: real Chromium + built bundle, intercepted synthetic API)")
