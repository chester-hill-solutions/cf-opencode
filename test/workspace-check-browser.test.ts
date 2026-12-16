import { beforeEach, describe, expect, it } from "vitest"
import { env, runInDurableObject } from "cloudflare:test"
import type { Conversation } from "../src/conversation"
import { ConversationStore } from "../src/state"
import type { WorkspaceCheckIntent, WorkspaceCheckLocalReceipt } from "../src/workspace-check"
import type { WorkspaceCheckExecution } from "../src/workspace-check-dispatch"
import { parseWorkspaceCheckCollectorClaim, type WorkspaceCheckCollectorClaim } from "../src/workspace-check-dispatch"
import type { WorkspaceRepositoryReceipt } from "../src/workspace-repository"
import { workspaceCheckObjectOID } from "../src/workspace-check-snapshot"
import type { WorkspaceReview } from "../src/workspace-review"
import { runtimeCache } from "./helpers/runtime-cache"
import {
  A1, A2, AUTH_ORIGIN, B1, CHANNEL_A1, CHANNEL_A2, CHANNEL_B1, TENANT_A, TENANT_B,
  browserEnv, browserLogin, callWorker, conversation, conversationPath, prepareIsolationMatrix,
  type BrowserLogin,
} from "./helpers/isolation-matrix"

const token = "test-browser-collector-capability-0123456789"
const collectorID = "22222222-2222-4222-8222-222222222222"
const imageID = `sha256:${"1".repeat(64)}`
const collectorConfig = {
  CHECK_COLLECTOR_TOKEN: token, CHECK_COLLECTOR_ID: collectorID, CHECK_RUNNER_IMAGE_ID: imageID,
  CHECK_RUNNER_PLATFORM: "linux/amd64", CHECK_RUNNER_TIMEOUT_MS: "1000",
}
const encoder = new TextEncoder()
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))
type Graph = Awaited<ReturnType<typeof checkedSource>> & { workspaceRepository: WorkspaceRepositoryReceipt }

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

function browserCall(login: BrowserLogin, path: string, init: RequestInit = {}) {
  const extra = (init.headers ?? {}) as Record<string, string>
  return login.headers(extra).then(headers => callWorker(path, {
    ...init,
    headers: { ...headers, ...(init.body === undefined ? {} : { "content-type": "application/json" }) },
  }, browserEnv(), AUTH_ORIGIN))
}

function collectorCall(path: string, body: unknown) {
  return callWorker(path, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  }, browserEnv(collectorConfig), AUTH_ORIGIN)
}

function installTransport(instance: Conversation, graph: Graph) {
  const holder = { graph }
  Reflect.set(instance, "browserCheckGraphHolder", holder)
  instance.transport = port => ({ async fetch(input, init) {
    const request = input instanceof Request ? input : new Request(input, init)
    const path = new URL(request.url).pathname
    const current = holder.graph
    if (path === "/workspace/checks/head") return Response.json({ ...current, objects: undefined })
    if (path === "/workspace/checks/snapshot") {
      const body = await request.json() as { commit?: unknown }
      if (body.commit !== current.commit) return Response.json({ error: "stale fixture head" }, { status: 409 })
      return Response.json(current)
    }
    throw new Error(`Unexpected browser check fixture operation: ${port} ${path}`)
  } })
  return holder
}

async function seedConversation(key: string) {
  return runInDurableObject(env.CONVERSATION.getByName(key), async (instance, state) => {
    Object.assign(Reflect.get(instance, "env"), collectorConfig)
    const store = new ConversationStore(state.storage)
    const selected = await store.selectWorkspaceRepository({ repository: "https://github.com/example/browser-check-fixture",
      baseBranch: "main", workingBranch: "task/browser-check" }, crypto.randomUUID())
    if (!selected.binding) throw new Error("Fixture repository binding was not selected")
    const binding: WorkspaceRepositoryReceipt = { ...selected.binding, status: "bound", baseCommit: "a".repeat(40) }
    expect(await store.acknowledgeWorkspaceRepository(binding)).toBe(true)
    const graph: Graph = { ...await checkedSource("trusted browser check source\n"), workspaceRepository: binding }
    installTransport(instance, graph)
    await Reflect.get(instance, "controlPlane").token()
    const transport = instance.transport
    if (!transport) throw new Error("Fixture transport was not installed")
    runtimeCache(instance).markVerified(transport(4000), "browser-check-test-generation", true)
    const dispatcher = Reflect.get(instance, "checkDispatcher")
    const options = Reflect.get(dispatcher, "options") as Record<string, unknown>
    options.schedule = async () => {}
    options.register = async () => {}
    options.notify = async () => true
    return { binding, graph }
  })
}

async function changeHead(key: string, content: string) {
  return runInDurableObject(env.CONVERSATION.getByName(key), async instance => {
    const holder = Reflect.get(instance, "browserCheckGraphHolder") as { graph: Graph }
    holder.graph = { ...await checkedSource(content), workspaceRepository: holder.graph.workspaceRepository }
    return holder.graph
  })
}

async function checkCounts(key: string) {
  return runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, state) => ({
    intents: (await state.storage.list({ prefix: "workspaceCheck:" })).size,
    executions: (await state.storage.list({ prefix: "workspaceCheckExecution:" })).size,
  }))
}

function requestBody(binding: WorkspaceRepositoryReceipt, graph: Graph, overrides: Record<string, unknown> = {}) {
  return {
    idempotencyKey: crypto.randomUUID(), bindingID: binding.bindingID,
    commit: graph.commit, tree: graph.tree,
    argv: ["bun", "--no-env-file", "--no-install", "test"], ...overrides,
  }
}

async function requestCheck(login: BrowserLogin, key: string, body: unknown, headers?: Record<string, string>) {
  return browserCall(login, conversationPath(key, "workspace/checks"), {
    method: "POST", body: JSON.stringify(body), ...(headers ? { headers } : {}),
  })
}

async function readReview(login: BrowserLogin, key: string): Promise<WorkspaceReview> {
  const response = await browserCall(login, conversationPath(key, "workspace/review"))
  expect(response.status).toBe(200)
  return response.json() as Promise<WorkspaceReview>
}

async function claimCheck(key: string): Promise<WorkspaceCheckCollectorClaim> {
  const response = await collectorCall(`/api/check-collector/conversations/${encodeURIComponent(key)}/claim`, {
    collectorID, claimRequestID: crypto.randomUUID(), imageID,
  })
  expect(response.status).toBe(200)
  return parseWorkspaceCheckCollectorClaim((await response.json() as { claim: unknown }).claim)
}

async function completeCheck(key: string, claim: WorkspaceCheckCollectorClaim, outcome: "passed" | "failed" = "passed") {
  const intent = claim.workspaceCheck, source = intent.source
  if (!source) throw new Error("Claimed check lacks retained source identity")
  const now = Date.now(), empty = { sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", bytes: 0, capturedBytes: 0, truncated: false }
  const receipt: WorkspaceCheckLocalReceipt = {
    schemaVersion: 1, mode: "committed_only", provenance: "local_operator",
    request: { requestID: intent.requestID, expectedBindingID: intent.expectedBindingID, commitOID: intent.commitOID,
      argv: intent.argv, imageID: intent.imageID, timeoutMs: intent.timeoutMs },
    binding: intent.binding, treeOID: source.treeOID, sourceSHA256: source.sourceSHA256, platform: "linux/amd64",
    startedAt: now, finishedAt: now, outcome, exitCode: outcome === "passed" ? 0 : 1, cleanupConfirmed: true,
    freshness: { before: "matched", after: "matched" }, worktreeChanges: "unverified", baselineChecks: "not_run",
    testOrConfigChanges: "not_evaluated", logs: { stdout: empty, stderr: empty },
  }
  return collectorCall(`/api/check-collector/conversations/${encodeURIComponent(key)}/attempts/${claim.attemptID}/complete`, {
    collectorID: claim.collectorID, claimRequestID: claim.claimRequestID, attemptID: claim.attemptID,
    receipt, logs: { stdoutBase64: "", stderrBase64: "" },
  })
}

beforeEach(async () => { await prepareIsolationMatrix() })

describe("browser workspace check requests", () => {
  it("requires browser session, CSRF, origin, agent scope and matching conversation scope", async () => {
    const keyA1 = conversation(A1, `${CHANNEL_A1}:browser-auth-${crypto.randomUUID()}`)
    const keyA2 = conversation(A2, `${CHANNEL_A2}:browser-auth-${crypto.randomUUID()}`)
    const keyB1 = conversation(B1, `${CHANNEL_B1}:browser-auth-${crypto.randomUUID()}`)
    const { binding, graph } = await seedConversation(keyA1)
    const loginA1 = await browserLogin(TENANT_A, A1.agentID), loginB1 = await browserLogin(TENANT_B, B1.agentID)
    const body = requestBody(binding, graph), path = conversationPath(keyA1, "workspace/checks")

    expect((await callWorker(path, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(body) }, browserEnv(), AUTH_ORIGIN)).status).toBe(401)
    expect((await requestCheck(loginA1, keyA1, body, { "x-csrf-token": "" })).status).toBe(403)
    expect((await requestCheck(loginA1, keyA1, body, { origin: "https://evil.test" })).status).toBe(403)
    expect((await requestCheck(loginA1, keyA1, body, { "x-aboiteau-session-id": "different" })).status).toBe(401)
    expect((await requestCheck(loginA1, keyA1, body, { "x-aboiteau-agent-scope": "changed" })).status).toBe(409)
    expect((await requestCheck(loginA1, keyA2, body)).status).toBe(403)
    expect((await requestCheck(loginA1, keyB1, body)).status).toBe(403)
    expect((await requestCheck(loginB1, keyA1, body)).status).toBe(403)
    expect(await checkCounts(keyA1)).toEqual({ intents: 0, executions: 0 })
    expect(await checkCounts(keyA2)).toEqual({ intents: 0, executions: 0 })
    expect(await checkCounts(keyB1)).toEqual({ intents: 0, executions: 0 })

    const accepted = await requestCheck(loginA1, keyA1, body)
    expect(accepted.status).toBe(201)
    expect(await checkCounts(keyA1)).toEqual({ intents: 1, executions: 1 })
  })

  it("pins the exact revision and collector settings, queues idempotently and refreshes retained results", async () => {
    const key = conversation(A1, `${CHANNEL_A1}:browser-exact-${crypto.randomUUID()}`)
    const { binding, graph } = await seedConversation(key)
    const login = await browserLogin(TENANT_A, A1.agentID)
    const moved = await changeHead(key, "moved before request\n")
    const valid = requestBody(binding, moved)

    for (const extra of [{ imageID: `sha256:${"2".repeat(64)}` }, { timeoutMs: 120000 }, { target: "bound_base" },
      { expectedBindingID: binding.bindingID }, { requestID: crypto.randomUUID() }]) {
      const rejected = await requestCheck(login, key, { ...valid, ...extra })
      expect(rejected.status).toBe(400)
      expect(await rejected.json()).toMatchObject({ code: "INVALID_WORKSPACE_CHECK_REQUEST" })
    }
    const staleHead = await requestCheck(login, key, requestBody(binding, graph))
    expect(staleHead.status).toBe(409)
    expect(await staleHead.json()).toMatchObject({ code: "WORKSPACE_CHECK_REVISION_STALE" })
    for (const stale of [{ tree: "e".repeat(40) }, { commit: "f".repeat(40) }]) {
      const refused = await requestCheck(login, key, requestBody(binding, moved, stale))
      expect(refused.status).toBe(409)
      expect(await refused.json()).toMatchObject({ code: "WORKSPACE_CHECK_REVISION_STALE" })
    }
    expect(await checkCounts(key)).toEqual({ intents: 0, executions: 0 })

    const first = await requestCheck(login, key, valid)
    expect(first.status).toBe(201)
    expect(first.headers.get("cache-control")).toBe("no-store")
    const created = await first.json() as { workspaceCheck: WorkspaceCheckIntent; execution: WorkspaceCheckExecution; replayed: boolean }
    expect(created.replayed).toBe(false)
    expect(created.workspaceCheck).toMatchObject({
      requestID: created.execution.requestID, expectedBindingID: binding.bindingID, commitOID: moved.commit,
      imageID, timeoutMs: 1000, argv: valid.argv, status: "exported", binding,
      source: { treeOID: moved.tree },
    })
    expect(created.workspaceCheck.target).toBeUndefined()
    expect(created.execution).toMatchObject({ status: "queued", target: null, receipt: null, attempt: null })
    expect(created.workspaceCheck.requestID).not.toBe(valid.idempotencyKey)

    const replay = await requestCheck(login, key, valid)
    expect(replay.status).toBe(200)
    const repeated = await replay.json() as typeof created
    expect(repeated.replayed).toBe(true)
    expect(repeated.workspaceCheck.requestID).toBe(created.workspaceCheck.requestID)
    expect(repeated.execution).toEqual(created.execution)
    const conflict = await requestCheck(login, key, { ...valid, argv: ["bun", "test", "other.test.ts"] })
    expect(conflict.status).toBe(409)
    expect(await conflict.json()).toMatchObject({ code: "CHECK_REQUEST_CONFLICT" })
    expect(await checkCounts(key)).toEqual({ intents: 1, executions: 1 })

    expect(await readReview(login, key)).toMatchObject({
      head: { commit: moved.commit, tree: moved.tree },
      checks: [{ requestID: created.workspaceCheck.requestID, status: "queued", commit: moved.commit,
        tree: moved.tree, argv: valid.argv, comparison: "matches", result: null }],
    })
    const claimed = await claimCheck(key)
    expect(claimed.workspaceCheck).toMatchObject({ requestID: created.workspaceCheck.requestID, imageID, timeoutMs: 1000 })
    expect((await readReview(login, key)).checks).toMatchObject([
      { requestID: created.workspaceCheck.requestID, status: "claimed", result: null },
    ])
    expect((await completeCheck(key, claimed)).status).toBe(200)
    expect((await readReview(login, key)).checks).toMatchObject([
      { requestID: created.workspaceCheck.requestID, status: "completed",
        result: { outcome: "passed", exitCode: 0, cleanup: "confirmed" } },
    ])
    expect(await checkCounts(key)).toEqual({ intents: 1, executions: 1 })

    await runInDurableObject(env.CONVERSATION.getByName(key), instance => { runtimeCache(instance).resetAfterStop() })
    const coldReplay = await requestCheck(login, key, valid)
    expect(coldReplay.status).toBe(200)
    expect(await coldReplay.json()).toMatchObject({
      replayed: true, workspaceCheck: { requestID: created.workspaceCheck.requestID },
      execution: { requestID: created.workspaceCheck.requestID, status: "completed", receipt: { outcome: "passed" } },
    })
    expect(await checkCounts(key)).toEqual({ intents: 1, executions: 1 })

    expect(await checkCounts(key)).toEqual({ intents: 1, executions: 1 })
  })

  it("distinguishes collector-unavailable, busy and cold refusals without creating an intent", async () => {
    const key = conversation(A1, `${CHANNEL_A1}:browser-refusals-${crypto.randomUUID()}`)
    const { binding, graph } = await seedConversation(key)
    const login = await browserLogin(TENANT_A, A1.agentID)

    await runInDurableObject(env.CONVERSATION.getByName(key), async instance => {
      Reflect.set(Reflect.get(instance, "env") as Record<string, unknown>, "CHECK_COLLECTOR_TOKEN", undefined)
    })
    const unavailable = await requestCheck(login, key, requestBody(binding, graph))
    expect(unavailable.status).toBe(503)
    expect(await unavailable.json()).toMatchObject({ code: "CHECK_COLLECTOR_UNAVAILABLE",
      error: expect.stringContaining("trusted check collector is unavailable") })
    expect(await checkCounts(key)).toEqual({ intents: 0, executions: 0 })
    await runInDurableObject(env.CONVERSATION.getByName(key), async instance => {
      Reflect.set(Reflect.get(instance, "env") as Record<string, unknown>, "CHECK_COLLECTOR_TOKEN", token)
    })

    await runInDurableObject(env.CONVERSATION.getByName(key), async instance => {
      await new ConversationStore(Reflect.get(instance, "ctx").storage).patch({ phase: "running" })
    })
    const busy = await requestCheck(login, key, requestBody(binding, graph))
    expect(busy.status).toBe(409)
    expect(await busy.json()).toMatchObject({ code: "WORKSPACE_CHECK_WORKSPACE_BUSY",
      error: expect.stringContaining("workspace is busy") })
    expect(await checkCounts(key)).toEqual({ intents: 0, executions: 0 })
    await runInDurableObject(env.CONVERSATION.getByName(key), async instance => {
      await new ConversationStore(Reflect.get(instance, "ctx").storage).patch({ phase: "idle" })
      runtimeCache(instance).resetAfterStop()
    })

    const cold = await requestCheck(login, key, requestBody(binding, graph))
    expect(cold.status).toBe(409)
    expect(await cold.json()).toMatchObject({ code: "WORKSPACE_CHECK_RUNTIME_NOT_WARM",
      error: expect.stringContaining("workspace is cold") })
    expect(await checkCounts(key)).toEqual({ intents: 0, executions: 0 })
  })

  it("reports a failed result only after a retained receipt", async () => {
    const key = conversation(A1, `${CHANNEL_A1}:browser-failed-${crypto.randomUUID()}`)
    const { binding, graph } = await seedConversation(key)
    const login = await browserLogin(TENANT_A, A1.agentID)
    const response = await requestCheck(login, key, requestBody(binding, graph))
    expect(response.status).toBe(201)
    const { workspaceCheck } = await response.json() as { workspaceCheck: WorkspaceCheckIntent }
    const claim = await claimCheck(key)
    expect((await readReview(login, key)).checks).toMatchObject([
      { requestID: workspaceCheck.requestID, status: "claimed", result: null },
    ])
    expect((await completeCheck(key, claim, "failed")).status).toBe(200)
    expect((await readReview(login, key)).checks).toMatchObject([
      { requestID: workspaceCheck.requestID, status: "completed",
        result: { outcome: "failed", exitCode: 1, cleanup: "confirmed" } },
    ])
  })

  it("isolates requests between agents and tenants", async () => {
    const keyA1 = conversation(A1, `${CHANNEL_A1}:browser-iso-${crypto.randomUUID()}`)
    const keyB1 = conversation(B1, `${CHANNEL_B1}:browser-iso-${crypto.randomUUID()}`)
    const keyA2 = conversation(A2, `${CHANNEL_A2}:browser-iso-${crypto.randomUUID()}`)
    const fixtureA1 = await seedConversation(keyA1), fixtureB1 = await seedConversation(keyB1)
    const loginA1 = await browserLogin(TENANT_A, A1.agentID), loginB1 = await browserLogin(TENANT_B, B1.agentID)
    expect((await requestCheck(loginA1, keyA1, requestBody(fixtureA1.binding, fixtureA1.graph))).status).toBe(201)
    expect((await requestCheck(loginB1, keyB1, requestBody(fixtureB1.binding, fixtureB1.graph))).status).toBe(201)
    expect((await requestCheck(loginA1, keyB1, requestBody(fixtureB1.binding, fixtureB1.graph))).status).toBe(403)
    expect((await requestCheck(loginB1, keyA1, requestBody(fixtureA1.binding, fixtureA1.graph))).status).toBe(403)
    expect((await requestCheck(loginA1, keyA2, requestBody(fixtureA1.binding, fixtureA1.graph))).status).toBe(403)
    expect(await checkCounts(keyA1)).toEqual({ intents: 1, executions: 1 })
    expect(await checkCounts(keyB1)).toEqual({ intents: 1, executions: 1 })
    expect(await checkCounts(keyA2)).toEqual({ intents: 0, executions: 0 })
  })
})
