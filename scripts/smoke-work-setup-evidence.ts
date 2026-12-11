import assert from "node:assert/strict"
import { resolve } from "node:path"
import { chromium, type Browser, type Page } from "playwright"
import { conversationKey } from "../src/tenancy"
import {
  WORKSPACE_OFFLINE_SETUP_ARGV, workspaceOfflineSetupFixtureFiles, workspaceOfflineSetupInputs,
} from "../src/workspace-offline-setup"
import { workspaceOfflineSetupEvidence, workspaceOfflineSetupReportSHA256, workspaceOfflineSetupReview } from "../src/workspace-offline-setup-report"
import type { WorkspaceCheckLocalReceipt } from "../src/workspace-check"
import type { WorkspaceProjectSetupReview } from "../src/workspace-project-setup-report"
import type { WorkspaceRepositoryReceipt } from "../src/workspace-repository"

// Run after building the UI. All requests use a synthetic signed-in fixture.
const origin = "https://setup-evidence.invalid"
const publicDirectory = resolve(import.meta.dir, "../public")
const agent = { tenantID: "setup-fixture-tenant", agentID: "setup-fixture-agent" }
const conversation = conversationKey(agent, "fixture-setup-review")
const binding: WorkspaceRepositoryReceipt = { schemaVersion: 1, status: "bound", bindingID: "9a1bb035-a03e-458c-a448-06d46e030f82",
  repository: "https://github.com/chester-hill-solutions/ratchet-strap", baseBranch: "main", workingBranch: "work/setup", baseCommit: "a".repeat(40) }
const commit = "8ba656a6aa6f951838437f57bacb4fea80a3c9a3", tree = "74fd3962c4efbc8a117cfeeb4fd5be0bb1a23c69", newCommit = "d".repeat(40)
const proof = await workspaceOfflineSetupInputs({ files: workspaceOfflineSetupFixtureFiles(), symlinks: [] })
const setup = workspaceOfflineSetupEvidence(proof)
const date = Date.UTC(2026, 11, 11, 5, 15)
const requestID = "96a1bb03-a03e-458c-a448-06d46e030f82", imageID = `sha256:${"7".repeat(64)}`, platform = "linux/amd64"
const log = { sha256: "0".repeat(64), bytes: 0, capturedBytes: 0, truncated: false }
const passed: WorkspaceCheckLocalReceipt = {
  schemaVersion: 1, mode: "committed_only", provenance: "local_operator", binding, treeOID: tree, sourceSHA256: "2".repeat(64),
  request: { requestID, expectedBindingID: binding.bindingID, commitOID: commit, argv: [...WORKSPACE_OFFLINE_SETUP_ARGV], imageID, timeoutMs: 20000 },
  platform, startedAt: date - 2000, finishedAt: date, outcome: "passed", exitCode: 0,
  cleanupConfirmed: true, freshness: { before: "matched", after: "matched" }, worktreeChanges: "unverified",
  baselineChecks: "not_run", testOrConfigChanges: "not_evaluated", logs: { stdout: log, stderr: log },
}
const projectPass: WorkspaceProjectSetupReview = {
  requestID: "28a56201-a03e-458c-a448-06d46e030f82", commit, tree, imageID, platform,
  reportedAt: date + 1000, finishedAt: date, outcome: "passed", exitCode: 0, cleanupConfirmed: true,
  freshness: { before: "matched", after: "matched" }, provenance: "authenticated_collector",
  profile: {
    repository: binding.repository,
    registry: "https://registry.npmjs.org", tool: { name: "bun", version: "1.4.5" },
    manifestSHA256: "ac79d3f3c5225b38f7e44c93bc28faf8f271f877980735d8c6f67ae1b53265a2",
    lockfileSHA256: "ecbf094efe6bd075526583454e58b6abdeb200b28e78505b74a5143671fd3b0f",
    cache: { sha256: "dbd7d21ddc3b9d748f93237c0a0168dd203331c353921cc173b81f21c229339f", bytes: 294544722 },
    inventory: { count: 44, sha256: "720a470f51c8168a0cea264ad89af35ab7c3a09ab05e3fde1375f3df3f1524f7" },
  },
  comparison: "matches", approval: "matches", verified: true,
}
const work = {
  phase: "idle", activeTurnID: null, queueDepth: 0, settlementBlocked: false, checkpointAt: null, sessionID: "fixture-runtime",
  slackConnected: false, pendingApprovals: 0, turns: [],
}
const conversationPath = `/api/conversations/${encodeURIComponent(conversation)}`
const reviewPath = `${conversationPath}/workspace/review`
const apiResponses = new Map<string, unknown>([
  ["/api/session", { user: { id: "fixture-reviewer", email: "fixture@example.invalid" },
    session: { id: "fixture-session" }, csrfToken: "fixture-csrf", binding: agent }],
  ["/api/usage", { date: "2026-12-11", costUSD: 0, reservedUSD: 0, admittedUSD: 0, budgetUSD: 1 }],
  ["/api/conversations", { conversations: [{ key: conversation, lastSeenAt: date }] }],
  [`${conversationPath}/turns`, work],
  [`${conversationPath}/workspace/repository`, { workspaceRepository: binding }],
  [`${conversationPath}/workspace/sync`, { mode: "manual", syncedAt: null, result: null }],
  [`${conversationPath}/workspace/publish`, { selection: null, pending: null, publication: null }],
])

type Mode = "current" | "historical" | "cold" | "failed" | "unknown-cleanup" | "empty" | "changed-checker" | "disabled-checker" | "unavailable" | "out-of-order"
  | "project-current" | "project-out-of-order" | "project-cold" | "project-changed-approval" | "project-unknown-cleanup" | "project-not-run" | "project-unavailable"

function projectReceipts(mode: Mode): WorkspaceProjectSetupReview[] {
  const historical: WorkspaceProjectSetupReview = {
    ...projectPass, requestID: "38a56201-a03e-458c-a448-06d46e030f82",
    tree: "e".repeat(40), comparison: "different", finishedAt: date - 1000, verified: false,
  }
  switch (mode) {
    case "project-current": return [historical, projectPass]
    case "project-out-of-order": return [projectPass, historical, {
      ...projectPass, requestID: "48a56201-a03e-458c-a448-06d46e030f82", outcome: "failed", exitCode: 1,
      finishedAt: date + 500, reportedAt: date + 900, verified: false,
    }]
    case "project-cold": return [{ ...projectPass, comparison: "unknown", verified: false }]
    case "project-changed-approval": return [{ ...projectPass, approval: "different", verified: false }]
    case "project-unknown-cleanup": return [{ ...projectPass, outcome: "cleanup_unknown", exitCode: null, cleanupConfirmed: false, verified: false }]
    case "project-not-run": return [{ ...projectPass, outcome: "not_run", exitCode: null,
      freshness: { before: "stale", after: "stale" }, verified: false }]
    default: return []
  }
}

function retainedReceipt(receipt: WorkspaceCheckLocalReceipt, reportedAt: number) {
  const report = { collectorID: "76a1bb03-a03e-458c-a448-06d46e030f82", receipt, setup }
  return { schemaVersion: 1 as const, report, ack: { requestID: receipt.request.requestID, reportedAt, reportSHA256: workspaceOfflineSetupReportSHA256(report) } }
}

function fixtureHead(mode: Mode) {
  if (mode === "cold" || mode === "project-cold") return null
  return { commit: mode === "historical" ? newCommit : commit, tree, observedAt: date + 3000 }
}

function review(mode: Mode) {
  const head = fixtureHead(mode)
  const receipt: WorkspaceCheckLocalReceipt = { ...passed,
    ...(mode === "failed" ? { outcome: "failed", exitCode: 1 } : {}),
    ...(mode === "unknown-cleanup" ? { outcome: "cleanup_unknown", cleanupConfirmed: false } : {}),
  }
  const pin = mode === "disabled-checker" ? undefined : { imageID: mode === "changed-checker" ? `sha256:${"6".repeat(64)}` : imageID, platform }
  const retained = [retainedReceipt(receipt, date + 6000)]
  if (mode === "out-of-order") retained.push(retainedReceipt({ ...passed,
    request: { ...passed.request, requestID: "86a1bb03-a03e-458c-a448-06d46e030f82" },
    outcome: "failed", exitCode: 1, finishedAt: date + 1000,
  }, date + 5000))
  const offlineSetup = ["empty", "unavailable"].includes(mode) ? [] : retained.map(record => workspaceOfflineSetupReview(record, head, pin))
  return { repository: binding, head, checks: [], offlineSetup, projectSetup: projectReceipts(mode),
    ...(mode === "unavailable" ? { offlineSetupUnavailable: true } : {}),
    ...(mode === "project-unavailable" ? { projectSetupUnavailable: true } : {}),
    coverage: { worktree: "unverified", baselineChecks: "not_run", testOrConfigChanges: "not_evaluated", acceptanceCriteria: "not_recorded" } }
}

async function syntheticWork(page: Page, mode: { current: Mode }) {
  const writes: string[] = [], reads: string[] = [], errors: string[] = []
  page.setDefaultTimeout(5500)
  page.on("pageerror", error => errors.push(error.message))
  await page.route("**/*", route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname
    if (url.origin !== origin) return route.abort()
    if (!path.startsWith("/api/")) {
      return route.fulfill({ path: resolve(publicDirectory, "." + (path === "/workspace/" ? "/workspace/index.html" : path)) })
    }
    if (req.method() === "GET") reads.push(path)
    else writes.push(`${req.method()} ${path}`)
    if (path === reviewPath) return route.fulfill({ json: review(mode.current) })
    const response = apiResponses.get(path)
    return response === undefined ? route.fulfill({ status: 404, json: { error: "Synthetic fixture endpoint unavailable." } })
      : route.fulfill({ json: response })
  })
  await page.goto(origin + "/workspace/")
  await page.getByRole("button", { name: `Open conversation ${conversation}`, exact: true }).click()
  await page.getByText("Review workspace", { exact: true }).click()
  return { writes, reads, errors }
}

async function verifyProjectReview(page: Page, mode: { current: Mode }, width: number) {
  const refresh = page.getByRole("button", { name: "Refresh review", exact: true })
  const setupEvidence = page.getByRole("region", { name: "Setup evidence", exact: true })
  const project = setupEvidence.getByRole("region", { name: "Project setup", exact: true })
  const fixture = setupEvidence.getByRole("region", { name: "Fixture setup", exact: true })
  const verified = project.getByText("Verified for the observed commit and tree.", { exact: true })
  mode.current = "project-current"
  await refresh.focus()
  await refresh.press("Enter")
  await verified.waitFor()
  assert(await refresh.evaluate(element => document.activeElement === element))
  assert.equal(await verified.count(), 1)
  await project.getByText("Past project setup passed", { exact: true }).waitFor()
  await fixture.getByText("Fixture setup passed", { exact: true }).waitFor()
  await page.getByText("No retained baseline result", { exact: true }).waitFor()
  await page.getByRole("heading", { name: "Checks for the exact observed head commit and tree", exact: true }).waitFor()
  if (Bun.env.SETUP_REVIEW_SCREENSHOTS) {
    await setupEvidence.screenshot({ path: resolve(Bun.env.SETUP_REVIEW_SCREENSHOTS, `project-setup-review-${width}.png`) })
  }
  const currentLabel = page.getByText("Project setup receipt details", { exact: true })
  const currentDetails = project.locator("details").filter({ has: currentLabel }).locator("summary")
  const historicalDetails = project.getByText("Historical project setup receipt details", { exact: true })
  const cacheDigest = project.locator("details").filter({ has: currentLabel }).getByText(projectPass.profile.cache.sha256, { exact: true })
  await currentDetails.focus()
  assert(await currentDetails.evaluate(element => element.matches(":focus-visible")))
  await currentDetails.press("Enter")
  await cacheDigest.waitFor()
  await historicalDetails.focus()
  await historicalDetails.press("Enter")
  await project.getByText("e".repeat(40), { exact: true }).waitFor()
  assert(await project.evaluate(element => element.scrollWidth <= element.clientWidth))
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
  if (Bun.env.SETUP_REVIEW_SCREENSHOTS) {
    await setupEvidence.screenshot({ path: resolve(Bun.env.SETUP_REVIEW_SCREENSHOTS, `project-setup-evidence-${width}.png`) })
  }
  await historicalDetails.press("Space")
  assert(await historicalDetails.evaluate(element => document.activeElement === element))
  await currentDetails.focus()
  await currentDetails.press("Space")
  assert(await currentDetails.evaluate(element => document.activeElement === element))
  assert(await cacheDigest.isHidden())
  for (const [next, headline] of [
    ["project-out-of-order", /project setup failed/i],
    ["project-changed-approval", /approved project setup profile has changed/i],
    ["project-unknown-cleanup", /cleanup could not be confirmed/i],
    ["project-not-run", /no checker started/i],
    ["project-cold", /observed head unavailable|current revision unverified/i],
    ["project-unavailable", /retained project setup evidence is unavailable/i],
  ] as const) {
    mode.current = next
    await refresh.click()
    await project.getByText(headline).waitFor()
    assert(await verified.isHidden(), `No verified project result in ${next}`)
    if (next === "project-out-of-order") {
      assert(await project.getByText("Project setup passed", { exact: true }).isHidden())
      await fixture.getByText("Fixture setup passed", { exact: true }).waitFor()
    }
  }
  assert(await project.getByText(/no project setup evidence recorded/i).isHidden())
}

async function run(browser: Browser, width: number) {
  const page = await browser.newPage({ viewport: { width, height: 844 }, serviceWorkers: "block" })
  const mode: { current: Mode } = { current: "current" }
  try {
    const { writes, reads, errors } = await syntheticWork(page, mode)
    const section = page.locator("section").filter({ has: page.getByRole("heading", { name: /^setup evidence$/i }) }).last()
    const proofLabel = section.getByText(/verified for the observed commit and tree/i)
    const showDetails = section.getByText(/receipt details/i)
    await section.getByText(/fixture setup passed/i).waitFor()
    await proofLabel.waitFor()
    await section.getByText(/disposable checker/i).waitFor()
    await showDetails.focus()
    await showDetails.press("Enter")
    await section.getByText(proof.lockfileSHA256, { exact: true }).waitFor()
    await section.getByText(imageID, { exact: true }).waitFor()
    assert(await showDetails.evaluate(element => document.activeElement === element))
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
    if (Bun.env.SETUP_REVIEW_SCREENSHOTS) {
      await section.screenshot({ path: resolve(Bun.env.SETUP_REVIEW_SCREENSHOTS, `setup-evidence-${width}.png`) })
    }
    async function refresh(next: Mode, expected: RegExp) {
      mode.current = next
      await page.getByRole("button", { name: "Refresh review", exact: true }).click()
      await section.getByText(expected).waitFor()
      assert(await proofLabel.isHidden(), `No verified current pass in ${next}`)
    }
    await refresh("historical", /recorded revision differs from the observed commit or tree/i)
    await section.getByText(/past fixture setup passed/i).waitFor()
    await refresh("cold", /observed head unavailable|current revision unverified/i)
    await refresh("out-of-order", /fixture setup failed/i)
    await refresh("unknown-cleanup", /cleanup (?:unconfirmed|unknown|could not be confirmed)/i)
    await refresh("failed", /fixture setup failed/i)
    await refresh("changed-checker", /configured setup checker has changed/i)
    await refresh("disabled-checker", /no qualified setup checker is configured/i)
    await refresh("empty", /no fixture setup evidence recorded/i)
    await refresh("unavailable", /retained setup evidence is unavailable/i)
    assert(await section.getByText(/no fixture setup evidence recorded/i).isHidden())
    await verifyProjectReview(page, mode, width)
    assert(reads.some(path => path.endsWith("/workspace/review")))
    assert.equal(reads.filter(path => /check-collector|\/workspace\/checks/.test(path)).length, 0)
    assert.deepEqual(writes, [])
    assert.deepEqual(errors, [])
    console.log(`PASS setup Review at ${width}px`)
  } finally { await page.context().close() }
}

const browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}) })
try {
  await run(browser, 390)
  await run(browser, 1240)
} finally { await browser.close() }
