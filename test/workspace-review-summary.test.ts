import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { env, runInDurableObject, SELF } from "cloudflare:test"
import worker from "../src/index"
import type { Env } from "../src/env"
import { ConversationStore } from "../src/state"
import { workspaceCheckObjectOID } from "../src/workspace-check-snapshot"
import { parseWorkspaceCheckCollectorClaim, type WorkspaceCheckCollectorClaim } from "../src/workspace-check-dispatch"
import type { WorkspaceCheckLocalReceipt } from "../src/workspace-check"
import { runtimeCache } from "./helpers/runtime-cache"
import { newTurn } from "../src/turns"
import { WORKSPACE_GITHUB_CI_AUTHORITY_HEADER, WORKSPACE_GITHUB_CI_PATH } from "../src/workspace-github-ci"
import { defaultConversationKey, defaultTenantAuth, issueTestTenantKey, tenantKeyScope } from "./helpers/tenant-api-key"
import { browserEnv, browserLogin, ensureMatrixSchema } from "./helpers/isolation-matrix"
import { DEFAULT_AGENT } from "../src/vault"

const token = "test-summary-collector-capability-0123456789"
const collectorID = "22222222-2222-4222-8222-222222222222"
const imageID = `sha256:${"1".repeat(64)}`
const channel = "SUMMARYTEST"
const config = { CHECK_COLLECTOR_TOKEN: token, CHECK_COLLECTOR_ID: collectorID, CHECK_RUNNER_IMAGE_ID: imageID, CHECK_RUNNER_PLATFORM: "linux/amd64", CHECK_RUNNER_TIMEOUT_MS: "1000", CHECK_SLACK_CHANNEL_ID: channel }
const auth = { authorization: "Bearer test-token" }
const collectorAuth = { authorization: `Bearer ${token}`, "content-type": "application/json" }
const encoder = new TextEncoder()
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))
const baseURL = (key: string) => `https://harness.test/api/conversations/${encodeURIComponent(key)}`

async function checkedSource(content: string) {
  const blob = encoder.encode(content), blobOID = await workspaceCheckObjectOID("blob", blob, "SHA-1")
  const prefix = encoder.encode("100644 file.txt\0"), tree = new Uint8Array(prefix.length + 20)
  const objectBytes = blobOID.match(/../g)
  if (!objectBytes) throw new Error("Fixture blob ID is invalid")
  tree.set(prefix); tree.set(Uint8Array.from(objectBytes, value => parseInt(value, 16)), prefix.length)
  const treeOID = await workspaceCheckObjectOID("tree", tree, "SHA-1")
  const commit = encoder.encode(`tree ${treeOID}\nauthor Fixture <f@example.invalid> 1 +0000\ncommitter Fixture <f@example.invalid> 1 +0000\n\nfixture\n`)
  const commitOID = await workspaceCheckObjectOID("commit", commit, "SHA-1")
  return { schemaVersion: 1, mode: "committed_only", worktreeChanges: "unverified", commit: commitOID, tree: treeOID,
    objects: [{ oid: commitOID, type: "commit", contentBase64: b64(commit) }, { oid: treeOID, type: "tree", contentBase64: b64(tree) }, { oid: blobOID, type: "blob", contentBase64: b64(blob) }] }
}

function summaryURL(key: string, revision: { bindingID: string; base: string; commit: string; tree: string }, turnID?: string) {
  const query = new URLSearchParams(revision)
  if (turnID) query.set("turnID", turnID)
  return `${baseURL(key)}/workspace/review/summary?${query}`
}

function api(path: string, method = "GET", body?: unknown) {
  return worker.fetch(new Request(`https://harness.test/api/check-collector/${path}`, { method, headers: collectorAuth,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), { ...env, ...config } as Env, { waitUntil() {} } as unknown as ExecutionContext)
}

async function completion(claim: WorkspaceCheckCollectorClaim): Promise<unknown> {
  const intent = claim.workspaceCheck, source = intent.source
  if (!source) throw new Error("Claimed check lacks retained source identity")
  const now = Date.now(), empty = { sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", bytes: 0, capturedBytes: 0, truncated: false }
  const receipt: WorkspaceCheckLocalReceipt = { schemaVersion: 1, mode: "committed_only", provenance: "local_operator", request: {
    requestID: intent.requestID, expectedBindingID: intent.expectedBindingID, commitOID: intent.commitOID, argv: intent.argv, imageID: intent.imageID, timeoutMs: intent.timeoutMs,
  }, binding: intent.binding, treeOID: source.treeOID, sourceSHA256: source.sourceSHA256, platform: "linux/amd64",
  startedAt: now, finishedAt: now, outcome: "passed", exitCode: 0, cleanupConfirmed: true,
  freshness: { before: "matched", after: "matched" }, worktreeChanges: "unverified", baselineChecks: "not_run",
  testOrConfigChanges: "not_evaluated", logs: { stdout: empty, stderr: empty } }
  return { collectorID: claim.collectorID, claimRequestID: claim.claimRequestID, attemptID: claim.attemptID, receipt, logs: { stdoutBase64: "", stderrBase64: "" } }
}

async function fixture(key: string) {
  const stub = env.CONVERSATION.getByName(key)
  const seeded = await runInDurableObject(stub, async (instance, state) => {
    Object.assign(Reflect.get(instance, "env"), config)
    const store = new ConversationStore(state.storage)
    const selected = await store.selectWorkspaceRepository({ repository: "https://github.com/example/summary-fixture", baseBranch: "main", workingBranch: "task/summary" }, crypto.randomUUID())
    const selectedBinding = selected.binding
    if (!selectedBinding) throw new Error("Fixture repository was not selected")
    const binding = { ...selectedBinding, status: "bound" as const, baseCommit: "a".repeat(40) }
    await store.acknowledgeWorkspaceRepository(binding)
    let graph = await checkedSource("current exact source\n")
    const graphFor = (source: Awaited<ReturnType<typeof checkedSource>>) => ({ ...source, workspaceRepository: binding })
    let observed = graphFor(graph), raceHead: ReturnType<typeof graphFor> | undefined
    let headReads = 0, raceArmed = false
    instance.transport = () => ({ async fetch(input) {
      const path = new URL(input instanceof Request ? input.url : input).pathname
      if (path === "/workspace/checks/head") {
        headReads++
        const head = raceArmed && headReads > 1 && raceHead ? raceHead : observed
        return Response.json({ ...head, objects: undefined })
      }
      if (path === "/workspace/checks/snapshot") return Response.json(observed)
      throw new Error(`Unexpected workspace operation: ${path}`)
    } })
    await Reflect.get(instance, "controlPlane").token()
    const transport = instance.transport
    if (!transport) throw new Error("Fixture transport was not installed")
    runtimeCache(instance).markVerified(transport(4000), "summary-test-generation", true)
    const dispatcher = Reflect.get(instance, "checkDispatcher"), options = Reflect.get(dispatcher, "options") as Record<string, unknown> & { notify: (...args: unknown[]) => Promise<boolean> }
    options.schedule = async () => {}
    options.register = async () => {}
    options.notify = async () => true

    const storeTurn = async (goal: string, acceptanceCriteria: string) => {
      const turn = newTurn({ delivery: "queue", digest: crypto.randomUUID(), state: "completed" })
      await store.beginTurn(turn, { workOrder: { goal, acceptanceCriteria, context: "EXCLUDED_CONTEXT_SECRET" } })
      return turn.id
    }
    const turnID = await storeTurn("SELECTED_WORK_GOAL", "SELECTED_ACCEPTANCE_CRITERIA")
    await storeTurn("UNRELATED_WORK_TURN_SECRET", "UNRELATED_ACCEPTANCE_SECRET")
    return { binding, getGraph: () => graph, turnID,
      async changeHead(text: string) { graph = await checkedSource(text); observed = graphFor(graph) },
      async moveDuringRead(text: string) { raceHead = graphFor(await checkedSource(text)); headReads = 0; raceArmed = true }, }
  })

  const createReceipt = async (eventID: string, target: string) => {
    await runInDurableObject(stub, async instance => {
      const dispatcher = Reflect.get(instance, "checkDispatcher")
      await dispatcher.queue(["bun", "--no-env-file", "--no-install", "test", target], { channel, replyTs: "100.1" }, eventID)
    })
    const requestID = crypto.randomUUID()
    const claimedResponse = await api(`conversations/${key}/claim`, "POST", { collectorID, claimRequestID: requestID, imageID })
    expect(claimedResponse.status).toBe(200)
    const claim = parseWorkspaceCheckCollectorClaim((await claimedResponse.json() as { claim: unknown }).claim)
    const response = await api(`conversations/${key}/attempts/${claim.attemptID}/complete`, "POST", await completion(claim))
    expect(response.status).toBe(200)
    return claim.workspaceCheck.requestID
  }
  return { ...seeded, get graph() { return seeded.getGraph() }, createReceipt }
}

beforeAll(async () => { await ensureMatrixSchema() })

beforeEach(async () => {
  auth.authorization = (await defaultTenantAuth(env)).authorization
  await runInDurableObject(env.SETTINGS.getByName("tenant:default:agent:default"), async (_instance, state) => state.storage.deleteAll())
})
afterEach(() => vi.restoreAllMocks())

async function ciReviewFixture(key: string, work: Awaited<ReturnType<typeof fixture>>) {
  await ensureMatrixSchema()
  const session = await browserLogin(DEFAULT_AGENT.tenantID, DEFAULT_AGENT.agentID)
  const env = browserEnv()
  const ctx = { waitUntil() {} } as unknown as ExecutionContext
  const headers = () => session.headers()
  const call = (path: string, init: RequestInit = {}) => worker.fetch(new Request(`https://harness.test${path}`, init), env, ctx)
  const revision = () => ({ bindingID: work.binding.bindingID, base: work.binding.baseCommit, commit: work.graph.commit, tree: work.graph.tree })
  const refresh = async () => call(`${baseURL(key).slice("https://harness.test".length)}${WORKSPACE_GITHUB_CI_PATH}?${new URLSearchParams(revision())}`, { method: "POST", headers: await headers() })
  const review = async () => call(`${baseURL(key).slice("https://harness.test".length)}/workspace/review`, { headers: await headers() }).then(response => response.json())
  const summary = async () => call(`${summaryURL(key, revision()).slice("https://harness.test".length)}`, { headers: await headers() }).then(response => response.text())
  return { refresh, review, summary }
}

const githubRepo = { id: 12345, full_name: "Example/Summary-Fixture" }

function runFor(commit: string, id: number, conclusion: "failure" | "success", attempt = 1) {
  return { id, name: "Required Work CI", workflow_id: 70, run_attempt: attempt, event: "push", head_sha: commit, repository: githubRepo,
    head_repository: githubRepo, pull_requests: [], status: "completed", conclusion, updated_at: "2026-12-11T07:00:00Z",
    html_url: "https://not-the-source.invalid/UPSTREAM_UNSAFE_LINK" }
}

function mockGitHub(runs: (commit: string) => Response | Promise<Response>) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input))
    expect(url.origin).toBe("https://api.github.com")
    expect(init?.method).toBe("GET")
    expect(init?.redirect).toBe("manual")
    if (url.pathname === "/repos/example/summary-fixture") return Response.json(githubRepo)
    expect(url.pathname).toBe("/repos/example/summary-fixture/actions/runs")
    expect(url.searchParams.get("event")).toBe("push")
    return runs(url.searchParams.get("head_sha") ?? "")
  })
}

function githubRuns(...runs: ReturnType<typeof runFor>[]) {
  return Response.json({ total_count: runs.length, workflow_runs: runs })
}

describe("exact retained GitHub Actions evidence", () => {
  it("moves the failing result to history, checks the corrected revision, and exports only its provider observation", async () => {
    const key = defaultConversationKey(`github-ci:${crypto.randomUUID()}`), f = await fixture(key), ci = await ciReviewFixture(key, f)
    const priorCommit = f.graph.commit, priorTree = f.graph.tree
    let outcome: "failure" | "success" = "failure", id = 420, attempt = 1
    let denied = false
    const upstream = mockGitHub(commit => denied ? Response.json({ message: "UPSTREAM_PRIVATE_DETAIL" }, { status: 403 }) :
      githubRuns(runFor(commit, id, outcome, attempt)))
    expect(await ci.review()).toMatchObject({ checks: [], githubCI: { current: "unverified", observations: [] } })
    expect(await ci.summary()).toContain("No GitHub Actions lookup is recorded for this exact commit.")
    expect(upstream).not.toHaveBeenCalled()

    expect((await ci.refresh()).status).toBe(200)
    expect(await ci.summary()).toContain("status: completed; conclusion: failure")
    await f.changeHead("corrected commit\n")
    expect(await ci.review()).toMatchObject({ githubCI: { current: "unverified", observations: [{ commit: priorCommit, tree: priorTree }] } })
    expect(await ci.summary()).not.toContain("/actions/runs/420/")

    outcome = "success"; id = 421; attempt = 2
    expect((await ci.refresh()).status).toBe(200)
    outcome = "failure"; attempt = 1
    expect((await ci.refresh()).status).toBe(200)
    expect(await ci.review()).toMatchObject({ checks: [], githubCI: { current: "observed", observations: [
      { commit: f.graph.commit, tree: f.graph.tree, runs: [{ runID: 421, attempt: 2, conclusion: "success" }] },
      { commit: priorCommit, tree: priorTree, runs: [{ runID: 420, conclusion: "failure" }] },
    ] } })
    denied = true
    const unavailable = await ci.refresh()
    expect(unavailable.status).toBe(503)
    expect(await unavailable.text()).not.toContain("UPSTREAM_PRIVATE_DETAIL")
    const summary = await ci.summary()
    expect(summary).toContain("https://github.com/example/summary-fixture/actions/runs/421/attempts/2")
    expect(summary).not.toMatch(/\/actions\/runs\/420\/|UPSTREAM_PRIVATE_DETAIL|UPSTREAM_UNSAFE_LINK/)
    expect(summary).toContain("status: completed; conclusion: success")
    expect(summary).toContain("No current authoritative check result matches this exact commit and tree.")
  })

  it("refuses unrelated and raced evidence, then retains an honest empty observation", async () => {
    const key = defaultConversationKey(`github-ci-race:${crypto.randomUUID()}`), f = await fixture(key), ci = await ciReviewFixture(key, f)
    const upstream = mockGitHub(commit => githubRuns({ ...runFor(commit, 420, "success"), event: "pull_request" },
      { ...runFor(commit, 421, "success"), repository: { ...githubRepo, id: 9000 } }))
    expect((await ci.refresh()).status).toBe(503)
    expect(await ci.review()).toMatchObject({ githubCI: { current: "unverified", observations: [] } })

    upstream.mockRestore()
    const moving = mockGitHub(async commit => { await f.changeHead("moved during provider read\n"); return githubRuns(runFor(commit, 421, "success")) })
    expect((await ci.refresh()).status).toBe(409)
    expect(await ci.review()).toMatchObject({ githubCI: { current: "unverified", observations: [] } })

    moving.mockRestore()
    mockGitHub(() => githubRuns())
    expect((await ci.refresh()).status).toBe(200)
    expect(await ci.review()).toMatchObject({ githubCI: { current: "unverified", observations: [{ commit: f.graph.commit, tree: f.graph.tree, runs: [] }] } })
    await runInDurableObject(env.CONVERSATION.getByName(key), async (instance, state) => {
      expect(await state.storage.getAlarm()).toBeNull()
      expect((await new ConversationStore(state.storage).get()).queue).toEqual([])
      await Reflect.get(instance, "workspaceChecks").clear()
      expect(await state.storage.get("workspaceGitHubCI")).toBeUndefined()
    })
  })

  it("does not trust client-injected provider authority", async () => {
    const tenantID = `review-auth-${crypto.randomUUID().slice(0, 8)}`
    const key = `tenant:${tenantID}:agent:agent-review:github-ci-auth:${crypto.randomUUID()}`
    const f = await fixture(key)
    const upstream = mockGitHub(() => githubRuns())
    const token = await issueTestTenantKey(env, tenantKeyScope(tenantID, "agent-review"), ["conversations:read"], "provider authority fixture")
    const forged = { authorization: `Bearer ${token}`, [WORKSPACE_GITHUB_CI_AUTHORITY_HEADER]: "1" }
    const context = { waitUntil() {} } as unknown as ExecutionContext
    const tuple = new URLSearchParams({ bindingID: f.binding.bindingID, base: f.binding.baseCommit, commit: f.graph.commit, tree: f.graph.tree })
    const attempt = await worker.fetch(new Request(`${baseURL(key)}${WORKSPACE_GITHUB_CI_PATH}?${tuple}`, { method: "POST", headers: forged }), env, context)
    expect(attempt.status).toBe(403)
    const read = await worker.fetch(new Request(`${baseURL(key)}/workspace/review`, { headers: forged }), env, context)
    expect(read.status).toBe(200)
    const body = await read.json() as { githubCI?: { current?: string; observations?: unknown[] } }
    expect(body.githubCI?.observations ?? []).toEqual([])
    expect(JSON.stringify(body)).not.toContain("UPSTREAM")
    expect(upstream).not.toHaveBeenCalled()
  })
})

describe("workspace review plaintext summary", () => {
  it("exports only the exact current receipt and selected Work order without mutating state", async () => {
    const key = defaultConversationKey(`review-summary:${crypto.randomUUID()}`), f = await fixture(key)
    const olderRequestID = await f.createReceipt("older-summary-check", "test/older.test.ts")
    await f.changeHead("new exact current source\n")
    const currentRequestID = await f.createReceipt("current-summary-check", "test/current.test.ts")
    const revision = { bindingID: f.binding.bindingID, base: f.binding.baseCommit, commit: f.graph.commit, tree: f.graph.tree }
    const currentReview = await SELF.fetch(`${baseURL(key)}/workspace/review`, { headers: auth })
    expect(currentReview.status).toBe(200)
    expect(await currentReview.json()).toMatchObject({ head: { commit: revision.commit, tree: revision.tree } })
    const url = summaryURL(key, revision, f.turnID)
    const before = await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, state) => ({ keys: [...(await state.storage.list()).keys()].sort(), alarm: await state.storage.getAlarm() }))

    const unauthorized = await SELF.fetch(url)
    expect(unauthorized.status).toBe(401)
    expect(unauthorized.headers.get("content-disposition")).toBeNull()
    expect(await unauthorized.text()).not.toContain("Aboiteau workspace review summary")
    const response = await SELF.fetch(url, { headers: auth })
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toContain("text/plain")
    expect(response.headers.get("content-disposition")).toBe(`attachment; filename="aboiteau-review-${revision.commit.slice(0, 12)}.txt"`)
    expect(response.headers.get("cache-control")).toContain("no-store")
    const text = await response.text()
    expect(text).toContain("SELECTED_WORK_GOAL")
    expect(text).toContain("SELECTED_ACCEPTANCE_CRITERIA")
    expect(text).toContain("test/current.test.ts")
    expect(text).toContain(currentRequestID)
    expect(text).not.toContain("test/older.test.ts")
    expect(text).not.toContain(olderRequestID)
    expect(text).not.toContain("EXCLUDED_CONTEXT_SECRET")
    expect(text).not.toContain("UNRELATED_WORK_TURN_SECRET")
    expect(text).not.toContain("UNRELATED_ACCEPTANCE_SECRET")
    expect(text).not.toMatch(/stdoutBase64|stderrBase64|claimRequestID|collectorID/)
    const unselected = await SELF.fetch(summaryURL(key, revision), { headers: auth })
    expect(unselected.status).toBe(200)
    expect(await unselected.text()).toContain("Selected Work turn: none.")

    const duplicate = new URL(url); duplicate.searchParams.append("turnID", f.turnID)
    expect((await SELF.fetch(duplicate, { headers: auth })).status).toBe(400)
    expect((await SELF.fetch(url, { headers: auth, method: "POST" })).status).toBe(405)
    expect((await SELF.fetch(summaryURL(key, { ...revision, base: "b".repeat(40) }, f.turnID), { headers: auth })).status).toBe(409)
    expect((await SELF.fetch(summaryURL(key, revision, "turn_missing_00000000-0000-4000-8000-000000000000"), { headers: auth })).status).toBe(404)
    const after = await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, state) => ({ keys: [...(await state.storage.list()).keys()].sort(), alarm: await state.storage.getAlarm() }))
    expect(after).toEqual(before)
  })

  it("refuses a moved-during-read, stale and cold revision without an attachment", async () => {
    const key = defaultConversationKey(`review-summary-stale:${crypto.randomUUID()}`), f = await fixture(key)
    await f.createReceipt("summary-stale-check", "test/stale.test.ts")
    const revision = { bindingID: f.binding.bindingID, base: f.binding.baseCommit, commit: f.graph.commit, tree: f.graph.tree }
    const url = summaryURL(key, revision)
    await f.moveDuringRead("head changes between summary reads\n")
    const movedDuringRead = await SELF.fetch(url, { headers: auth })
    expect(movedDuringRead.status).toBe(409)
    expect(movedDuringRead.headers.get("content-disposition")).toBeNull()
    await f.changeHead("current exact source\n")
    await f.changeHead("head moved during review\n")
    const stale = await SELF.fetch(url, { headers: auth })
    expect(stale.status).toBe(409)
    expect(stale.headers.get("content-disposition")).toBeNull()

    await runInDurableObject(env.CONVERSATION.getByName(key), instance => { runtimeCache(instance).resetAfterStop() })
    expect((await SELF.fetch(url, { headers: auth })).status).toBe(409)
  })
})
