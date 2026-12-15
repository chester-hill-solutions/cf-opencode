import { beforeEach, describe, expect, it, vi } from "vitest"
import { createExecutionContext, env, runInDurableObject, SELF, waitOnExecutionContext } from "cloudflare:test"
import worker from "../src/index"
import type { Env } from "../src/env"
import type { Conversation } from "../src/conversation"
import { ConversationStore } from "../src/state"
import { WORKSPACE_BASE_CHECK_HEAD_PATH, WORKSPACE_BASE_CHECK_SNAPSHOT_PATH, workspaceCheckObjectOID } from "../src/workspace-check-snapshot"
import { parseWorkspaceCheckCollectorClaim, parseWorkspaceCheckExecution, type WorkspaceCheckCollectorClaim } from "../src/workspace-check-dispatch"
import { workspaceCheckRequestFrom, type WorkspaceCheckIntent, type WorkspaceCheckLocalReceipt } from "../src/workspace-check"
import type { WorkspaceReview } from "../src/workspace-review"
import { WORKSPACE_OFFLINE_SETUP_ARGV } from "../src/workspace-offline-setup"
import { parseWorkspacePatch } from "../src/workspace-patch"
import type { ConversationWorkspaceCheckDispatcher } from "../src/conversation/workspace-check-dispatcher"
import { workspaceCheckRequestID } from "../src/conversation/workspace-check-dispatcher"
import { OperatorNativeCheckGrantDenied } from "../src/conversation/native-check-grants"
import type { WorkspaceCheckTurnOwner } from "../src/conversation/workspace-checks"
import { runtimeCache } from "./helpers/runtime-cache"
import { signedSlackEvent } from "./helpers/slack-events"
import { seedTenantBinding } from "./helpers/tenancy-fixtures"
import { defaultConversationKey, defaultTenantAuth, issueTestTenantKey, tenantKeyScope } from "./helpers/tenant-api-key"
import { DEFAULT_AGENT } from "../src/vault"
import { conversationKey } from "../src/tenancy"
import { runAlarmToRest } from "./helpers/alarms"
import { ConversationSlackAdapter } from "../src/conversation/slack-adapter"
const token = "test-collector-capability-distinct-0123456789"
const collectorID = "22222222-2222-4222-8222-222222222222"
const imageID = `sha256:${"1".repeat(64)}`
const channel = "CARFINTEST"
const config = { CHECK_COLLECTOR_TOKEN: token, CHECK_COLLECTOR_ID: collectorID, CHECK_RUNNER_IMAGE_ID: imageID, CHECK_RUNNER_PLATFORM: "linux/amd64", CHECK_RUNNER_TIMEOUT_MS: "1000", CHECK_SLACK_CHANNEL_ID: channel }
const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" }
const enc = new TextEncoder()
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))
async function hash(value: string): Promise<string> { return [...new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(value)))].map(byte => byte.toString(16).padStart(2, "0")).join("") }
function api(path: string, method = "GET", body?: unknown, auth = headers, extra: Partial<Env> = {}) {
  return worker.fetch(new Request(`https://harness.test/api/check-collector/${path}`, { method, headers: auth,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), { ...env, ...config, ...extra } as Env, { waitUntil() {} } as unknown as ExecutionContext)
}
function dispatcher(instance: Conversation): ConversationWorkspaceCheckDispatcher { return Reflect.get(instance, "checkDispatcher") }
async function checkedSource(content: string) {
  const blob = enc.encode(content), blobOID = await workspaceCheckObjectOID("blob", blob, "SHA-1")
  const prefix = enc.encode("100644 file.txt\0"), tree = new Uint8Array(prefix.length + 20)
  tree.set(prefix); tree.set(Uint8Array.from(blobOID.match(/../g)!, value => parseInt(value, 16)), prefix.length)
  const treeOID = await workspaceCheckObjectOID("tree", tree, "SHA-1")
  const commit = enc.encode(`tree ${treeOID}\nauthor Fixture <f@example.invalid> 1 +0000\ncommitter Fixture <f@example.invalid> 1 +0000\n\nfixture\n`)
  const commitOID = await workspaceCheckObjectOID("commit", commit, "SHA-1")
  return { schemaVersion: 1, mode: "committed_only", worktreeChanges: "unverified", commit: commitOID, tree: treeOID,
    objects: [{ oid: commitOID, type: "commit", contentBase64: b64(commit) }, { oid: treeOID, type: "tree", contentBase64: b64(tree) }, { oid: blobOID, type: "blob", contentBase64: b64(blob) }] }
}
async function fixture(instance: Conversation, state: DurableObjectState, atBase = false) {
  Object.assign(Reflect.get(instance, "env"), config)
  const store = new ConversationStore(state.storage)
  const selected = await store.selectWorkspaceRepository({ repository: "https://github.com/example/dispatch-fixture", baseBranch: "main", workingBranch: "task/check" }, crypto.randomUUID())
  const source = await checkedSource("trusted synthetic source\n")
  const binding = { ...selected.binding!, status: "bound" as const, baseCommit: atBase ? source.commit : "a".repeat(40) }
  await store.acknowledgeWorkspaceRepository(binding)
  const graph = { ...source, workspaceRepository: binding }
  let observed = graph
  const calls: string[] = [], messages: { channel: string; replyTs?: string; text: string }[] = []
  let failNotify = false, schedules = 0, baseFailureStatus: number | undefined
  instance.transport = port => ({ async fetch(input, init) {
    const req = input instanceof Request ? input : new Request(input, init), path = new URL(req.url).pathname
    calls.push(`${port} ${path}`)
    if (path === "/workspace/checks/head") return Response.json({ ...observed, objects: undefined })
    if (path === "/workspace/checks/snapshot") return Response.json(observed)
    if (path === WORKSPACE_BASE_CHECK_HEAD_PATH || path === WORKSPACE_BASE_CHECK_SNAPSHOT_PATH) {
      expect(await req.json()).toEqual({ workspaceRepository: binding })
      if (baseFailureStatus !== undefined) return new Response(null, { status: baseFailureStatus })
      return Response.json(path === WORKSPACE_BASE_CHECK_HEAD_PATH ? { ...graph, objects: undefined } : graph)
    }
    throw new Error("No preparation/session/provider/checkpoint operation is allowed")
  } })
  await Reflect.get(instance, "controlPlane").token()
  runtimeCache(instance).markVerified(instance.transport(4000), "test-generation", true)
  const service = dispatcher(instance), options = Reflect.get(service, "options"), realSchedule = options.schedule, realRegister = options.register
  options.schedule = async () => { schedules++ }
  let registrations = 0
  options.register = async () => { registrations++; await realRegister() }
  options.notify = async (target: { channel: string; replyTs?: string }, text: string) => { messages.push({ ...target, text }); return !failNotify }
  return { service, store, storage: state.storage, calls, messages, graph, realSchedule, schedules: () => schedules,
    registrations: () => registrations, failNotify(value: boolean) { failNotify = value },
    async changeHead(content: string) { observed = { ...await checkedSource(content), workspaceRepository: binding } },
    refuseBase(status = 409) { baseFailureStatus = status },
  }
}
async function queue(key: string, eventID = "event-check") {
  await runInDurableObject(env.CONVERSATION.getByName(key), async (instance, state) => {
    const f = await fixture(instance, state)
    expect(await f.service.queue(["bun", "--no-env-file", "--no-install", "test"], { channel, replyTs: "100.1" }, eventID)).toContain("queued")
    expect(f.calls).toEqual(["4001 /workspace/checks/head", "4001 /workspace/checks/snapshot"])
  })
}
async function claim(key: string, claimRequestID = crypto.randomUUID()): Promise<WorkspaceCheckCollectorClaim> {
  const result = await api(`conversations/${key}/claim`, "POST", { collectorID, claimRequestID, imageID })
  expect(result.status).toBe(200)
  return parseWorkspaceCheckCollectorClaim((await result.json() as { claim: unknown }).claim)
}
async function completion(claim: WorkspaceCheckCollectorClaim, cleanup = true, machineIdentitySHA256?: string) {
  const empty = { sha256: await hash(""), bytes: 0, capturedBytes: 0, truncated: false }
  const intent = claim.workspaceCheck, now = Date.now()
  const receipt: WorkspaceCheckLocalReceipt = { schemaVersion: 1, mode: "committed_only", provenance: "local_operator",
    request: workspaceCheckRequestFrom(intent), binding: intent.binding, treeOID: intent.source!.treeOID,
    sourceSHA256: intent.source!.sourceSHA256, platform: "linux/amd64", startedAt: now, finishedAt: now,
    outcome: cleanup ? "passed" : "cleanup_unknown", exitCode: 0, cleanupConfirmed: cleanup, freshness: { before: "matched", after: "matched" },
    worktreeChanges: "unverified", baselineChecks: "not_run", testOrConfigChanges: "not_evaluated", logs: { stdout: empty, stderr: empty },
    ...(machineIdentitySHA256 ? { machineExecution: { state: "measured" as const, startedAt: now, stoppedAt: now,
      machineIdentitySHA256, receiptSHA256: await hash("verified QEMU result") } } : {}) }
  return { collectorID: claim.collectorID, claimRequestID: claim.claimRequestID, attemptID: claim.attemptID, receipt, logs: { stdoutBase64: "", stderrBase64: "" } }
}

async function signedBaseRequest(thread: string, eventID: string, argv: string[]) {
  const user = "UBASEOPERATOR", replies: string[] = []
  const posted = vi.spyOn(ConversationSlackAdapter.prototype, "postChunked").mockImplementation(async (_channel, message) => {
    replies.push(message)
  })
  try {
    const event = { type: "app_mention", channel_type: "channel", channel, ts: thread, user,
      text: `<@UBOT> !check --base ${JSON.stringify(argv)}` }
    const request = await signedSlackEvent(event, { eventID })
    const ctx = createExecutionContext()
    expect((await worker.fetch(request, { ...env, SLACK_ALLOWED_USERS: user, SLACK_BOT_TOKEN: "" }, ctx)).status).toBe(200)
    await waitOnExecutionContext(ctx)
    await runAlarmToRest(env.SETTINGS.getByName(`slack-intake:${channel}:${thread}`))
    await vi.waitFor(() => expect(replies).toHaveLength(1), { timeout: 5000 })
    return replies[0]
  } finally { posted.mockRestore() }
}

beforeEach(async () => {
  await runInDurableObject(env.SETTINGS.getByName("global"), async (_instance, state) => state.storage.deleteAll())
  await seedTenantBinding(env, { teamID: "T1", channelID: channel, agent: DEFAULT_AGENT })
})
describe("trusted workspace check dispatch", () => {
  it("records only pinned QEMU evidence on completion and replays it idempotently", async () => {
    const key = defaultConversationKey("check-dispatch-native-usage")
    const machineIdentitySHA256 = "e".repeat(64), argv = ["bun", "--no-env-file", "--no-install", "test"]
    let samples: unknown[] = []
    let claimValue: WorkspaceCheckCollectorClaim | undefined
    let body: Awaited<ReturnType<typeof completion>> | undefined
    await runInDurableObject(env.CONVERSATION.getByName(key), async (instance, state) => {
      const f = await fixture(instance, state)
      const options = Reflect.get(f.service, "options") as Record<string, unknown> & { checks: { turnOwner: (id: string) => Promise<unknown>; assertTurnOwner: () => Promise<void> } }
      const owner = { turnID: `turn_${crypto.randomUUID()}`, sessionID: "ses_native_meter", operationID: crypto.randomUUID(), revisionID: crypto.randomUUID() }
      options.checks.turnOwner = async () => owner
      options.checks.assertTurnOwner = async () => {}
      options.turnCommand = async () => argv
      options.config = () => ({ collectorID, imageID, timeoutMs: 1000, platform: "linux/amd64", machineIdentitySHA256 })
      options.usage = { record: async (_owner: unknown, _requestID: string, sample: unknown) => { samples.push(sample) } }
      await f.service.queue(argv, { channel }, "native-usage-event")
      expect(samples).toEqual([{ state: "pending" }])
      claimValue = await claim(key)
      body = await completion(claimValue, true, machineIdentitySHA256)
    })
    if (!claimValue || !body) throw new Error("meter fixture did not claim a check")
    const measured = body.receipt.machineExecution
    if (!measured || measured.state !== "measured") throw new Error("meter fixture did not attest QEMU execution")
    const wrongPin = { ...body, receipt: { ...body.receipt, machineExecution: { ...measured, machineIdentitySHA256: "0".repeat(64) } } }
    expect((await api(`conversations/${key}/attempts/${claimValue.attemptID}/complete`, "POST", wrongPin)).status).toBe(409)
    expect(samples).toEqual([{ state: "pending" }])
    const first = await api(`conversations/${key}/attempts/${claimValue.attemptID}/complete`, "POST", body)
    expect(first.status).toBe(200)
    expect(samples).toEqual([{ state: "pending" }, { state: "measured", startedAt: body.receipt.machineExecution?.state === "measured" ? body.receipt.machineExecution.startedAt : -1,
      stoppedAt: body.receipt.machineExecution?.state === "measured" ? body.receipt.machineExecution.stoppedAt : -1,
      machineIdentitySHA256, receiptSHA256: await hash("verified QEMU result") }])
    const replay = await api(`conversations/${key}/attempts/${claimValue.attemptID}/complete`, "POST", body)
    expect(replay.status).toBe(200)
    expect(samples).toHaveLength(3)
    expect(samples[1]).toEqual(samples[2])
  })

  it("accepts a legacy unpinned collector receipt without treating its timing as measured", async () => {
    const key = defaultConversationKey("check-dispatch-legacy-unpinned-machine"), argv = ["bun", "--no-env-file", "--no-install", "test"]
    const samples: unknown[] = []
    let claimed: WorkspaceCheckCollectorClaim | undefined
    let body: Awaited<ReturnType<typeof completion>> | undefined
    await runInDurableObject(env.CONVERSATION.getByName(key), async (instance, state) => {
      const f = await fixture(instance, state), options = Reflect.get(f.service, "options") as Record<string, unknown> & {
        checks: { turnOwner: (id: string) => Promise<unknown>; assertTurnOwner: () => Promise<void> }
      }
      const owner = { turnID: `turn_${crypto.randomUUID()}`, sessionID: "ses_legacy_meter", operationID: crypto.randomUUID(), revisionID: crypto.randomUUID() }
      options.checks.turnOwner = async () => owner
      options.checks.assertTurnOwner = async () => {}
      options.turnCommand = async () => argv
      options.usage = { record: async (_owner: unknown, _requestID: string, sample: unknown) => { samples.push(sample) } }
      await f.service.queue(argv, { channel }, "legacy-unpinned-event")
      claimed = await claim(key)
      body = await completion(claimed, true, "e".repeat(64))
    })
    if (!claimed || !body) throw new Error("legacy meter fixture did not claim a check")
    const response = await api(`conversations/${key}/attempts/${claimed.attemptID}/complete`, "POST", body)
    expect(response.status).toBe(200)
    expect(samples).toEqual([{ state: "pending" }])
  })

  it("rejects malformed operator grant revocation bodies before forwarding", async () => {
    const url = `https://harness.test/api/conversations/${encodeURIComponent(defaultConversationKey("check-revoke-parse"))}/native-check/grant/revoke`
    const response = await worker.fetch(new Request(url, { method: "POST", headers: { ...await defaultTenantAuth(env), "content-type": "application/json" },
      body: JSON.stringify({ turnID: `turn_${crypto.randomUUID()}`, extra: true }) }), env, { waitUntil() {} } as unknown as ExecutionContext)
    expect(response.status).toBe(400)
    const unauthenticated = await worker.fetch(new Request(url, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ turnID: `turn_${crypto.randomUUID()}` }) }), env, { waitUntil() {} } as unknown as ExecutionContext)
    expect(unauthenticated.status).toBe(401)
  })

  it("skips a revoked queued grant so a later authorized job can be claimed", async () => {
    const key = defaultConversationKey("check-dispatch-revoked-queue")
    await runInDurableObject(env.CONVERSATION.getByName(key), async (instance, state) => {
      const f = await fixture(instance, state)
      const argv = ["bun", "--no-env-file", "--no-install", "test"]
      const first = await workspaceCheckRequestID(key, "revoked-event")
      const second = await workspaceCheckRequestID(key, "authorized-event")
      const options = Reflect.get(f.service, "options") as { checks: { turnOwner: (id: string) => Promise<unknown>; assertTurnOwner: () => Promise<void> }; turnCommand?: (...args: [unknown, string, unknown]) => Promise<string[]> }
      const owners = new Map([first, second].map(requestID => [requestID, { turnID: `turn_${crypto.randomUUID()}`, sessionID: `ses_${requestID.slice(0, 8)}`, operationID: crypto.randomUUID(), revisionID: crypto.randomUUID() }]))
      const samples: { requestID: string; state: string }[] = []
      let revokeFirst = false
      Reflect.set(options, "config", () => ({ collectorID, imageID, timeoutMs: 1000, platform: "linux/amd64", machineIdentitySHA256: "e".repeat(64) }))
      Reflect.set(options, "usage", { record: async (_owner: unknown, requestID: string, sample: { state: string }) => { samples.push({ requestID, state: sample.state }) } })
      options.checks.turnOwner = async requestID => owners.get(requestID)
      options.checks.assertTurnOwner = async () => {}
      options.turnCommand = async (_owner, requestID) => {
        if (requestID === first && revokeFirst) throw new OperatorNativeCheckGrantDenied()
        return argv
      }
      await f.service.queue(argv, { channel }, "revoked-event")
      await f.service.queue(argv, { channel }, "authorized-event")
      expect(samples).toEqual([{ requestID: first, state: "pending" }, { requestID: second, state: "pending" }])
      revokeFirst = true
      const claimRequestID = crypto.randomUUID()
      const response = await instance.fetch(new Request("https://conversation/workspace/check-collector/claim", {
        method: "POST", headers: { "x-conversation-key": key, "content-type": "application/json" },
        body: JSON.stringify({ collectorID, claimRequestID, imageID }),
      }))
      expect(response.status).toBe(200)
      const claimed = parseWorkspaceCheckCollectorClaim((await response.json() as { claim: unknown }).claim)
      expect(claimed.workspaceCheck.requestID).toBe(second)
      expect(samples).toContainEqual({ requestID: first, state: "not_started" })
      expect(await f.service.get(first)).toBeUndefined()
      expect((await f.service.get(second))?.status).toBe("claimed")
    })
  })

  it("durably enqueues and replays an exported non-Slack request without widening its revision or grant", async () => {
    const key = defaultConversationKey("check-dispatch-trusted-request")
    await runInDurableObject(env.CONVERSATION.getByName(key), async (instance, state) => {
      const f = await fixture(instance, state)
      const request = {
        requestID: crypto.randomUUID(), expectedBindingID: f.graph.workspaceRepository.bindingID,
        commitOID: f.graph.commit, argv: ["bun", "--no-env-file", "--no-install", "test", "test/ledger-bom-crlf.test.ts"],
        imageID, timeoutMs: 1000,
      }
      const exported = await instance.fetch(new Request("https://conversation/workspace/checks", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request),
      }))
      expect(exported.status).toBe(201)
      await expect(f.service.enqueueExported({ ...request, commitOID: "b".repeat(40) })).rejects.toThrow()
      await expect(f.service.enqueueExported({ ...request, argv: ["bun", "test", "other.test.ts"] })).rejects.toThrow()
      expect((await state.storage.list({ prefix: "workspaceCheckExecution:" })).size).toBe(0)

      const first = await f.service.enqueueExported(request)
      const replay = await f.service.enqueueExported(request)
      await expect(f.service.enqueueExported(request, { channel, replyTs: "100.1" })).rejects.toThrow()
      expect(first).toEqual(replay)
      expect(first).toMatchObject({ requestID: request.requestID, status: "queued", target: null, notification: { status: "not_requested" } })
      expect((await state.storage.list({ prefix: "workspaceCheckExecution:" })).size).toBe(1)
      expect(f.registrations()).toBe(3)

      const claimed = await claim(key)
      expect(claimed.workspaceCheck.requestID).toBe(request.requestID)
      const completed = await api(`conversations/${key}/attempts/${claimed.attemptID}/complete`, "POST", await completion(claimed))
      expect(completed.status).toBe(200)
      const saved = parseWorkspaceCheckExecution((await completed.json() as { execution: unknown }).execution)
      expect(saved.notification).toEqual({ status: "not_requested", attempts: 0, nextAttemptAt: expect.any(Number) })
      expect(f.schedules()).toBe(0)
      expect(f.messages).toEqual([])
    })
  })

  it("reads an unbound workspace without registering it or starting jobs", async () => {
    const key = defaultConversationKey("review-unbound")
    const url = `https://harness.test/api/conversations/${key}/workspace/review`
    const apiHeaders = await defaultTenantAuth(env)
    expect((await SELF.fetch(url, { headers })).status).toBe(401)
    expect((await SELF.fetch(url, { method: "POST", headers: apiHeaders })).status).toBe(405)
    const before = await (await env.SETTINGS.getByName("global").fetch("https://settings/conversations")).json()
    const result = await SELF.fetch(url, { headers: apiHeaders })
    expect(result.headers.get("cache-control")).toBe("no-store")
    expect(await result.json()).toMatchObject({ repository: null, head: null, checks: [] })
    await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, state) => {
      expect((await state.storage.list()).size).toBe(0)
      expect(await state.storage.getAlarm()).toBeNull()
    })
    expect(await (await env.SETTINGS.getByName("global").fetch("https://settings/conversations")).json()).toEqual(before)
  })

  it("retains the offline setup source export without counting it as review evidence", async () => {
    const key = defaultConversationKey("review-offline-setup-export"), stub = env.CONVERSATION.getByName(key)
    const requestID = crypto.randomUUID(), apiHeaders = await defaultTenantAuth(env)
    const url = `https://harness.test/api/conversations/${key}/workspace`
    await runInDurableObject(stub, async (instance, state) => {
      const f = await fixture(instance, state, true)
      const exported = await instance.fetch(new Request("https://conversation/workspace/checks", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
          requestID, expectedBindingID: f.graph.workspaceRepository.bindingID, commitOID: f.graph.commit,
          argv: WORKSPACE_OFFLINE_SETUP_ARGV, imageID, timeoutMs: 1000,
        }),
      }))
      expect(exported.status).toBe(201)
      expect(await f.service.queue(["bun", "--no-env-file", "--no-install", "test"], { channel }, "review-offline-ordinary")).toContain("queued")
    })
    const retained = await SELF.fetch(`${url}/checks/${requestID}`, { headers: apiHeaders })
    expect(retained.status).toBe(200)
    expect(await retained.json()).toMatchObject({ workspaceCheck: { requestID, status: "exported" }, execution: null })
    const response = await SELF.fetch(`${url}/review`, { headers: apiHeaders })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ baselineComparisons: [], coverage: { baselineChecks: "not_run" },
      checks: [{ argv: ["bun", "--no-env-file", "--no-install", "test"], status: "queued" }] })
  })

  it("keeps authenticated check receipts tied to their tree as the live head changes or goes cold", async () => {
    const key = defaultConversationKey("review-receipt")
    await queue(key)
    const claimed = await claim(key)
    const intent = claimed.workspaceCheck
    const accepted = await api(`conversations/${key}/attempts/${claimed.attemptID}/complete`, "POST", await completion(claimed))
    expect(accepted.status).toBe(200)
    const url = `https://harness.test/api/conversations/${encodeURIComponent(key)}/workspace/review`
    const read = async () => SELF.fetch(url, { headers: await defaultTenantAuth(env) })
    const current = await read()
    expect(current.status).toBe(200)
    const evidence = await current.json() as WorkspaceReview
    expect(evidence).toMatchObject({
      repository: { baseCommit: intent.binding.baseCommit },
      head: { commit: intent.commitOID, tree: intent.source?.treeOID },
      checks: [{
        commit: intent.commitOID, argv: intent.argv, comparison: "matches", status: "completed",
        result: { outcome: "passed", exitCode: 0, cleanup: "confirmed" },
      }],
    })
    expect(JSON.stringify(evidence)).not.toMatch(/stdoutBase64|collectorID|claimRequestID|sourceSHA256|\.logs\.json/)

    const differentTree = "e".repeat(40)
    await runInDurableObject(env.CONVERSATION.getByName(key), async (instance) => {
      instance.transport = () => ({ async fetch(input) {
        const pathname = new URL(input instanceof Request ? input.url : input).pathname
        expect(pathname).toBe("/workspace/checks/head")
        return Response.json({ workspaceRepository: intent.binding, commit: intent.commitOID, tree: differentTree,
          mode: "committed_only", worktreeChanges: "unverified" })
      } })
    })
    expect(await (await read()).json()).toMatchObject({
      head: { tree: differentTree },
      checks: [{ comparison: "different", result: { outcome: "passed" } }],
    })
    await runInDurableObject(env.CONVERSATION.getByName(key), async (instance, state) => {
      runtimeCache(instance).resetAfterStop()
      expect((await new ConversationStore(state.storage).get()).budgetReservation).toBeUndefined()
    })
    expect(await (await read()).json()).toMatchObject({
      head: null, checks: [{ comparison: "unknown", result: { outcome: "passed" } }],
    })
  })

  it("exports the bound base on a diverged checkout and settles only the exact target across replay", async () => {
    const thread = "1760000000.004000", eventID = "Ev-check-bound-base", key = conversationKey(DEFAULT_AGENT, `${channel}:${thread}`)
    const stub = env.CONVERSATION.getByName(key), target = { channel, replyTs: thread }
    const argv = ["bun", "--no-env-file", "--no-install", "test"]
    const { graph, calls, messages } = await runInDurableObject(stub, async (instance, state) => {
      const f = await fixture(instance, state, true)
      await f.changeHead("separate working HEAD\n")
      return { graph: f.graph, calls: f.calls, messages: f.messages }
    })
    const original = await signedBaseRequest(thread, eventID, argv)
    expect(original).toContain("bound base commit")
    await runInDurableObject(stub, async (instance, state) => {
      expect(await dispatcher(instance).queue(argv, target, eventID, "bound_base")).toBe(original)
      await expect(dispatcher(instance).queue(argv, target, eventID)).rejects.toThrow("CHECK_REQUEST_CONFLICT")
      expect(calls).toEqual([`4001 ${WORKSPACE_BASE_CHECK_HEAD_PATH}`, `4001 ${WORKSPACE_BASE_CHECK_SNAPSHOT_PATH}`])
      expect((await state.storage.list({ prefix: "workspaceCheckExecution:" })).size).toBe(1)
    })

    const base = await claim(key)
    expect(base.workspaceCheck).toMatchObject({ target: "bound_base", commitOID: graph.commit, source: { treeOID: graph.tree } })
    const route = `conversations/${key}/attempts/${base.attemptID}`
    expect(await (await api(`${route}/freshness`)).json()).toMatchObject({
      target: "bound_base", status: "current", observedCommitOID: graph.commit, observedTreeOID: graph.tree,
    })
    const body = await completion(base)
    const { target: _target, ...incorrect } = body.receipt.request
    expect((await api(`${route}/complete`, "POST", { ...body, receipt: { ...body.receipt, request: incorrect } })).status).toBe(409)
    expect((await api(`${route}/complete`, "POST", body)).status).toBe(200)
    expect((await api(`${route}/complete`, "POST", body)).status).toBe(200)
    await runInDurableObject(stub, async (instance) => {
      const service = dispatcher(instance)
      await service.notify()
      expect(messages).toEqual([{ ...target, text: expect.stringContaining(`Recorded base commit ${graph.commit.slice(0, 12)}.`) }])
      expect(messages[0]?.text).toContain("Revision freshness after check: matched.")
      expect(await service.queue(argv, target, "current-event")).toContain("queued")
    })
    const head = await claim(key)
    expect(head.workspaceCheck.commitOID).not.toBe(graph.commit)
    expect((await api(`conversations/${key}/attempts/${head.attemptID}/complete`, "POST", await completion(head))).status).toBe(200)
    const review = await SELF.fetch(`https://harness.test/api/conversations/${key}/workspace/review`, { headers: { authorization: `Bearer ${await issueTestTenantKey(env, tenantKeyScope(DEFAULT_AGENT.tenantID, DEFAULT_AGENT.agentID), undefined, "workspace check review fixture")}` } })
    expect(await review.json()).toMatchObject({ head: { commit: head.workspaceCheck.commitOID }, baselineComparisons: [{
      baseRequestID: base.workspaceCheck.requestID, headRequestID: head.workspaceCheck.requestID,
    }] })
  })

  it("refuses bound-base export with no configured collector, public authority, or a stale observed binding", async () => {
    const key = defaultConversationKey("dispatcher-base-refusals"), stub = env.CONVERSATION.getByName(key)
    const target = { channel }, argv = ["bun", "test"]
    const request = await runInDurableObject(stub, async (instance, state) => {
      const f = await fixture(instance, state, true)
      const bindings = Reflect.get(instance, "env")
      Reflect.set(bindings, "CHECK_COLLECTOR_TOKEN", undefined)
      try {
        await expect(f.service.queue(argv, target, "no-collector-event", "bound_base")).rejects.toThrow()
        expect(f.calls).toEqual([])
      } finally { Reflect.set(bindings, "CHECK_COLLECTOR_TOKEN", token) }
      f.refuseBase()
      await expect(f.service.queue(argv, target, "stale-base-event", "bound_base")).rejects.toThrow("WORKSPACE_CHECK_HEAD_UNAVAILABLE")
      expect(f.calls).toEqual([`4001 ${WORKSPACE_BASE_CHECK_HEAD_PATH}`])
      return { requestID: crypto.randomUUID(), expectedBindingID: f.graph.workspaceRepository.bindingID, commitOID: f.graph.commit,
        argv, imageID, timeoutMs: 1000, target: "bound_base" }
    })
    const refused = await SELF.fetch(`https://harness.test/api/conversations/${encodeURIComponent(key)}/workspace/checks`, {
      method: "POST", headers: { ...await defaultTenantAuth(env), "content-type": "application/json" }, body: JSON.stringify(request),
    })
    expect(refused.status).toBe(403)
    expect(await refused.json()).toMatchObject({ code: "WORKSPACE_CHECK_BASE_OPERATOR_REQUIRED" })
    await runInDurableObject(stub, async (_instance, state) => {
      expect((await state.storage.list({ prefix: "workspaceCheck:" })).size).toBe(0)
      expect((await state.storage.list({ prefix: "workspaceCheckExecution:" })).size).toBe(0)
    })
  })

  it("continues exact-head checks when the current runtime does not support base checks", async () => {
    const key = defaultConversationKey("dispatcher-base-older-runtime")
    const argv = ["bun", "test"], target = { channel }
    const head = await runInDurableObject(env.CONVERSATION.getByName(key), async (instance, state) => {
      const f = await fixture(instance, state, true)
      await f.changeHead("newer working head on an older controller\n")
      f.refuseBase(404)
      await expect(f.service.queue(argv, target, "base-on-older-runtime", "bound_base")).rejects.toThrow("WORKSPACE_CHECK_HEAD_UNAVAILABLE")
      expect(f.calls).toEqual([`4001 ${WORKSPACE_BASE_CHECK_HEAD_PATH}`])
      expect(f.registrations()).toBe(0)
      expect(f.schedules()).toBe(0)
      expect((await state.storage.list({ prefix: "workspaceCheck:" })).size).toBe(0)
      expect((await state.storage.list({ prefix: "workspaceCheckExecution:" })).size).toBe(0)

      expect(await f.service.queue(argv, target, "head-on-older-runtime")).toContain("queued")
      expect(f.calls).toEqual([
        `4001 ${WORKSPACE_BASE_CHECK_HEAD_PATH}`, "4001 /workspace/checks/head", "4001 /workspace/checks/snapshot",
      ])
      return (await checkedSource("newer working head on an older controller\n")).commit
    })
    expect((await claim(key)).workspaceCheck).toMatchObject({ commitOID: head, status: "exported" })
  })

  it("pairs retained base and head runs and leaves cold and changed head evidence unpaired", async () => {
    const key = defaultConversationKey("review-baseline-receipts"), stub = env.CONVERSATION.getByName(key)
    const argv = ["bun", "--no-env-file", "--no-install", "test"]
    const target = { channel, replyTs: "100.1" }
    let changeHead: ((content: string) => Promise<void>) | undefined
    await runInDurableObject(stub, async (instance, state) => {
      const fixtureAtBase = await fixture(instance, state, true)
      changeHead = fixtureAtBase.changeHead
      expect(await fixtureAtBase.service.queue(argv, target, "check-base")).toContain("queued")
    })
    const base = await claim(key)
    expect((await api(`conversations/${key}/attempts/${base.attemptID}/complete`, "POST", await completion(base))).status).toBe(200)
    const url = `https://harness.test/api/conversations/${encodeURIComponent(key)}/workspace/review`
    const read = async () => (await SELF.fetch(url, { headers: await defaultTenantAuth(env) })).json<WorkspaceReview>()
    expect(await read()).toMatchObject({ baselineComparisons: [], coverage: { baselineChecks: "recorded" },
      checks: [{ requestID: base.workspaceCheck.requestID, comparison: "matches" }] })

    await runInDurableObject(stub, async (instance) => {
      await changeHead?.("committed task changes\n")
      expect(await dispatcher(instance).queue(argv, target, "check-head")).toContain("queued")
    })
    const head = await claim(key), failed = await completion(head)
    failed.receipt.outcome = "failed"
    failed.receipt.exitCode = 1
    expect((await api(`conversations/${key}/attempts/${head.attemptID}/complete`, "POST", failed)).status).toBe(200)
    expect(await read()).toMatchObject({ baselineComparisons: [{ baseRequestID: base.workspaceCheck.requestID,
      headRequestID: head.workspaceCheck.requestID }], coverage: { baselineChecks: "recorded" } })

    await runInDurableObject(stub, async () => { await changeHead?.("later committed changes\n") })
    expect(await read()).toMatchObject({ baselineComparisons: [], coverage: { baselineChecks: "recorded" } })
    await runInDurableObject(stub, (instance) => { runtimeCache(instance).resetAfterStop() })
    expect(await read()).toMatchObject({ head: null, baselineComparisons: [], coverage: { baselineChecks: "recorded" } })
  })

  it("downloads only the requested warm binding, commit and tree through the review endpoint", async () => {
    const key = defaultConversationKey("review-patch"), url = `https://harness.test/api/conversations/${encodeURIComponent(key)}/workspace/review/patch`
    const auth = await defaultTenantAuth(env)
    const payload = Uint8Array.of(255, 128, 10)
    let requests = 0
    const selection = await runInDurableObject(env.CONVERSATION.getByName(key), async (instance, state) => {
      const { graph } = await fixture(instance, state)
      instance.transport = () => ({ async fetch(input, init) {
        const request = input instanceof Request ? input : new Request(input, init)
        expect(new URL(request.url).pathname).toBe("/workspace/review/patch")
        expect(request.method).toBe("POST")
        const base = graph.workspaceRepository.baseCommit
        const body = await request.json<{ base: string; commit: string; tree: string }>()
        expect(body).toMatchObject({ workspaceRepository: graph.workspaceRepository, base, commit: graph.commit })
        requests++
        if (body.tree !== graph.tree) return new Response(null, { status: 409 })
        return new Response(payload, { headers: { "content-type": "application/octet-stream" } })
      } })
      return { bindingID: graph.workspaceRepository.bindingID, base: graph.workspaceRepository.baseCommit, commit: graph.commit, tree: graph.tree }
    })
    const query = (changes?: Partial<typeof selection>) => `${url}?${new URLSearchParams({ ...selection, ...changes })}`
    expect((await SELF.fetch(query(), { headers })).status).toBe(401)
    expect((await SELF.fetch(query(), { headers: auth, method: "POST" })).status).toBe(405)
    expect((await SELF.fetch(url, { headers: auth })).status).toBe(400)
    expect((await SELF.fetch(query({ base: "e".repeat(40) }), { headers: auth })).status).toBe(409)
    expect(requests).toBe(0)

    const result = await SELF.fetch(query(), { headers: auth })
    expect(result.status).toBe(200)
    expect(result.headers.get("content-disposition")).toBe(`attachment; filename="aboiteau-${selection.commit.slice(0, 12)}.patch"`)
    expect(result.headers.get("cache-control")).toBe("no-store")
    const { bindingID: _bindingID, ...revision } = selection
    const bytes = new Uint8Array(await result.arrayBuffer())
    expect(parseWorkspacePatch(bytes)).toEqual({ revision, diff: payload })
    expect(() => parseWorkspacePatch(bytes.slice(0, -1))).toThrow("byte count")
    expect((await SELF.fetch(query({ tree: "e".repeat(40) }), { headers: auth })).status).toBe(409)

    await runInDurableObject(env.CONVERSATION.getByName(key), async (instance, state) => {
      runtimeCache(instance).resetAfterStop()
      expect(await state.storage.getAlarm()).toBeNull()
    })
    expect((await SELF.fetch(query(), { headers: auth })).status).toBe(503)
    expect(requests).toBe(2)
  })

  it("lists changed file paths only for the exact warm reviewed revision", async () => {
    const key = defaultConversationKey("review-changed-files"), url = `https://harness.test/api/conversations/${encodeURIComponent(key)}/workspace/review/changes`
    const auth = await defaultTenantAuth(env)
    const files = [{ path: "tests/readiness.test.ts", status: "added", category: "test" }]
    let requests = 0
    let resultKind: "exact" | "wrong_revision" | "oversized" = "exact"
    const stub = env.CONVERSATION.getByName(key)
    const selection = await runInDurableObject(stub, async (instance, state) => {
      const { graph } = await fixture(instance, state)
      const revision = { base: graph.workspaceRepository.baseCommit, commit: graph.commit, tree: graph.tree }
      instance.transport = () => ({ async fetch(input, init) {
        const request = input instanceof Request ? input : new Request(input, init)
        expect(new URL(request.url).pathname).toBe("/workspace/review/changes")
        expect(await request.json()).toEqual({ workspaceRepository: graph.workspaceRepository, ...revision })
        requests++
        if (resultKind === "oversized") return new Response(null, { status: 413 })
        return Response.json({ revision: resultKind === "exact" ? revision : { ...revision, tree: "f".repeat(40) }, totalFiles: 1, files })
      } })
      return { bindingID: graph.workspaceRepository.bindingID, ...revision }
    })
    const query = (fields: Partial<typeof selection> = {}) => `${url}?${new URLSearchParams({ ...selection, ...fields })}`
    expect((await SELF.fetch(query())).status).toBe(401)
    expect((await SELF.fetch(query(), { method: "POST", headers: auth })).status).toBe(405)
    expect((await SELF.fetch(query({ base: "e".repeat(40) }), { headers: auth })).status).toBe(409)
    expect(requests).toBe(0)

    const response = await SELF.fetch(query(), { headers: auth })
    const { bindingID: _bindingID, ...revision } = selection
    expect(response.headers.get("cache-control")).toBe("no-store")
    expect(await response.json()).toEqual({ revision, totalFiles: 1, files })
    resultKind = "wrong_revision"
    expect((await SELF.fetch(query(), { headers: auth })).status).toBe(503)
    resultKind = "oversized"
    expect((await SELF.fetch(query(), { headers: auth })).status).toBe(413)
    await runInDurableObject(stub, (instance) => runtimeCache(instance).resetAfterStop())
    expect((await SELF.fetch(query(), { headers: auth })).status).toBe(503)
    expect(requests).toBe(3)
  })

  it("keeps ordinary API/Slack authority out of collector routes and rejects equal capabilities", async () => {
    expect((await api("pending", "GET", undefined, { authorization: "Bearer test-token", "content-type": "application/json" })).status).toBe(401)
    expect((await api("pending", "GET", undefined, headers, { OPERATOR_TOKEN: token })).status).toBe(503)
    const result = await api("pending")
    expect(result.status).toBe(200); expect(await result.json()).toEqual({ pending: [], owner: null, nextCursor: null })
    await runInDurableObject(env.SETTINGS.getByName("global"), async (_instance, state) => expect((await state.storage.list()).size).toBe(0))
  })

  it("queues warm source once, freezes Slack target and exposes passive status", async () => {
    const key = defaultConversationKey("dispatch-queue")
    await runInDurableObject(env.CONVERSATION.getByName(key), async (instance, state) => {
      const f = await fixture(instance, state)
      const first = await f.service.queue(["bun", "test"], { channel, replyTs: "100.1" }, "same-event")
      runtimeCache(instance).resetAfterStop()
      expect(await f.service.queue(["bun", "test"], { channel, replyTs: "100.1" }, "same-event")).toBe(first)
      await expect(f.service.queue(["bun", "other"], { channel, replyTs: "100.1" }, "same-event")).rejects.toThrow()
      await expect(f.service.queue(["bun", "test"], { channel: "COTHER", replyTs: "100.1" }, "same-event")).rejects.toThrow()
      expect(f.calls.length).toBe(2)
      expect(await f.service.status()).toContain("queued")
      expect((await state.storage.list({ prefix: "workspaceCheckExecution:" })).size).toBe(1)
      expect(f.schedules()).toBe(0)
    })
    const pending = await api("pending")
    expect((await pending.json() as { pending: unknown[] }).pending).toHaveLength(1)
  })

  it("refuses cold Slack checks without intent, preparation, sessions or provider work", async () => {
    await runInDurableObject(env.CONVERSATION.getByName("dispatch-cold-slack"), async (instance, state) => {
      const f = await fixture(instance, state)
      runtimeCache(instance).resetAfterStop()
      const adapter = Reflect.get(instance, "slackAdapter"), replies: string[] = []
      adapter.postChunked = async (_channel: string, text: string) => { replies.push(text) }
      adapter.slack = async () => ({ ok: true, messages: [] })
      const result = await instance.fetch(new Request("https://conversation/slack", { method: "POST", body: JSON.stringify({
        eventID: "cold-check", replyTs: "100.1", event: { type: "app_mention", channel, ts: "100.2", text: "!check --base" },
      }) }))
      expect(result.status).toBe(200)
      expect(replies.join("\n")).toContain("workspace is not warm")
      expect(replies.join("\n")).toContain("retry the same check command")
      expect(f.calls).toEqual([])
      expect((await state.storage.list({ prefix: "workspaceCheck:" })).size).toBe(0)
      expect((await state.storage.list({ prefix: "workspaceCheckExecution:" })).size).toBe(0)
      expect((await f.store.get()).budgetReservation).toBeUndefined()
    })
  })

  it("publishes the notification wake through the actual Lifecycle durable job queue", async () => {
    const key = defaultConversationKey("dispatch-real-schedule")
    await runInDurableObject(env.CONVERSATION.getByName(key), async (instance, state) => {
      const f = await fixture(instance, state)
      Reflect.get(f.service, "options").schedule = f.realSchedule
      await f.service.queue(["bun", "test"], { channel, replyTs: "100.1" }, "scheduled-event")
    })
    const claimed = await claim(key), body = await completion(claimed)
    expect((await api(`conversations/${key}/attempts/${claimed.attemptID}/complete`, "POST", body)).status).toBe(200)
    await runInDurableObject(env.CONVERSATION.getByName(key), async instance => {
      const execution = await dispatcher(instance).get(claimed.workspaceCheck.requestID)
      const scheduler = Reflect.get(instance, "scheduler")
      expect(scheduler.has("check:notify") || execution?.notification.status === "delivered").toBe(true)
    })
  })

  it("never claims twice after lost acknowledgement and enforces one global owner without a TTL", async () => {
    await queue("dispatch-first"); await queue("dispatch-second")
    const nonce = crypto.randomUUID(), first = await claim("dispatch-first", nonce)
    expect(await claim("dispatch-first", nonce)).toEqual(first)
    const refused = await api("conversations/dispatch-second/claim", "POST", { collectorID, claimRequestID: crypto.randomUUID(), imageID })
    expect(refused.status).toBe(409)
    const pending = await (await api("pending")).json() as { pending: { status: string; attemptID: string }[]; owner: unknown }
    expect(pending.pending.some(row => row.status === "claimed" && row.attemptID === first.attemptID)).toBe(true)
    expect(pending.owner).not.toBeNull()
    await runInDurableObject(env.CONVERSATION.getByName("dispatch-first"), async instance => expect((await instance.fetch(new Request("https://conversation/reset", { method: "POST" }))).status).toBe(409))
  })

  it("revalidates owned grants before new and replayed claims, but retains already claimed completion after revocation", async () => {
    const key = defaultConversationKey("dispatch-owned-grant-revocation")
    await queue(key)
    const claimRequestID = crypto.randomUUID()
    let active = false
    let requestID = ""
    await runInDurableObject(env.CONVERSATION.getByName(key), async instance => {
      const service = dispatcher(instance), options = Reflect.get(service, "options")
      const rows = await Reflect.get(service, "rows").call(service) as { requestID: string }[]
      const queued = rows[0]
      if (!queued) throw new Error("Expected one queued workspace check")
      requestID = queued.requestID
      const intent = await options.checks.get(requestID)
      if (!intent) throw new Error("Expected the queued intent")
      const owner: WorkspaceCheckTurnOwner = { turnID: `turn_${crypto.randomUUID()}`, sessionID: "ses_claim_fixture", operationID: crypto.randomUUID(), revisionID: crypto.randomUUID() }
      options.checks.turnOwner = async (id: string) => id === requestID ? owner : undefined
      options.checks.assertTurnOwner = async (candidate: typeof owner, binding: unknown) => {
        if (!active || candidate.turnID !== owner.turnID || JSON.stringify(binding) !== JSON.stringify(intent.binding)) throw new Error("grant revoked")
      }
      options.turnCommand = async (_owner: WorkspaceCheckTurnOwner, authorizedID: string, binding: WorkspaceCheckIntent["binding"]) => {
        expect(authorizedID).toBe(requestID)
        expect(binding).toEqual(intent.binding)
        return intent.argv
      }
    })

    const body = { collectorID, claimRequestID, imageID }
    const denied = await api(`conversations/${key}/claim`, "POST", body)
    expect(denied.status).not.toBe(200)
    await runInDurableObject(env.CONVERSATION.getByName(key), async instance => {
      expect((await dispatcher(instance).get(requestID))?.status).toBe("queued")
    })

    active = true
    const claimResponse = await api(`conversations/${key}/claim`, "POST", body)
    expect(claimResponse.status).toBe(200)
    const claimed = parseWorkspaceCheckCollectorClaim((await claimResponse.json() as { claim: unknown }).claim)
    expect(claimed.workspaceCheck.requestID).toBe(requestID)

    active = false
    const replay = await api(`conversations/${key}/claim`, "POST", body)
    expect(replay.status).not.toBe(200)
    const accepted = await api(`conversations/${key}/attempts/${claimed.attemptID}/complete`, "POST", await completion(claimed))
    expect(accepted.status).toBe(200)
    const execution = parseWorkspaceCheckExecution((await accepted.json() as { execution: unknown }).execution)
    expect(execution.status).toBe("completed")
    expect(execution.receipt?.outcome).toBe("passed")
  })

  it("rejects injected receipts/logs, encrypts accepted captured logs and makes completion retry exact", async () => {
    const key = defaultConversationKey("dispatch-complete"); await queue(key)
    const claimed = await claim(key), body = await completion(claimed), path = `conversations/${key}/attempts/${claimed.attemptID}`
    expect((await api(path + "/source")).status).toBe(200)
    expect((await api(path + "/complete", "POST", { ...body, receipt: { ...body.receipt, sourceSHA256: "f".repeat(64) } })).status).toBe(409)
    expect((await api(path + "/complete", "POST", { ...body, logs: { stdoutBase64: "eA==", stderrBase64: "" } })).status).toBe(409)
    expect((await api(path + "/complete", "POST", { ...body, receipt: { ...body.receipt, freshness: { before: "unknown", after: "matched" } } })).status).toBe(409)
    const accepted = await api(path + "/complete", "POST", body)
    expect(accepted.status).toBe(200)
    const execution = parseWorkspaceCheckExecution((await accepted.json() as { execution: unknown }).execution)
    expect(execution.receipt?.outcome).toBe("passed")
    expect(execution.target).toEqual({ channel, replyTs: "100.1" })
    const publicStatus = await worker.fetch(new Request(`https://harness.test/api/conversations/${encodeURIComponent(key)}/workspace/checks/${execution.requestID}`, { headers: await defaultTenantAuth(env) }), env, { waitUntil() {} } as unknown as ExecutionContext)
    expect(publicStatus.status).toBe(200)
    const publicBody = await publicStatus.json() as { workspaceCheck: { checksNotRun: boolean }; execution: { status: string } }
    expect(publicBody.workspaceCheck.checksNotRun).toBe(true)
    expect(publicBody.execution.status).toBe("completed")
    const logObject = await env.CHECKPOINTS.get(execution.logs!.key)
    expect(logObject?.customMetadata?.encrypted).toBe("1")
    expect(await logObject!.text()).not.toContain("stdoutBase64")
    expect((await api(path + "/complete", "POST", body)).status).toBe(200)
    expect((await api(path + "/complete", "POST", { ...body, receipt: { ...body.receipt, outcome: "failed", exitCode: 1 } })).status).toBe(409)
    expect((await (await api("pending")).json() as { owner: unknown }).owner).toBeNull()
  })

  it("accepts the configured native arm64 collector and rejects an architecture mismatch for the same frozen image", async () => {
    const key = defaultConversationKey("dispatch-platform-arm64"); await queue(key)
    await runInDurableObject(env.CONVERSATION.getByName(key), async instance => {
      Reflect.set(Reflect.get(instance, "env"), "CHECK_RUNNER_PLATFORM", "linux/arm64")
    })
    const claimed = await claim(key), body = await completion(claimed), path = `conversations/${key}/attempts/${claimed.attemptID}/complete`
    expect((await api(path, "POST", body)).status).toBe(409)
    expect((await api(path, "POST", { ...body, receipt: { ...body.receipt, platform: "linux/arm64" } })).status).toBe(200)
    expect((await api("pending", "GET", undefined, headers, { CHECK_RUNNER_PLATFORM: "darwin/arm64" })).status).toBe(503)
  })

  it("retains cleanup unknown, requires explicit separate-capability absence observation, never upgrades the result", async () => {
    const key = defaultConversationKey("dispatch-unknown"); await queue(key)
    const claimed = await claim(key), body = await completion(claimed, false), path = `conversations/${key}/attempts/${claimed.attemptID}`
    expect((await api(path + "/complete", "POST", body)).status).toBe(200)
    expect((await (await api("pending")).json() as { owner: unknown }).owner).not.toBeNull()
    expect(await claim(key, claimed.claimRequestID)).toEqual(claimed)
    const observation = { collectorID, claimRequestID: claimed.claimRequestID, attemptID: claimed.attemptID, cleanupConfirmed: true }
    expect((await api(path + "/reconcile", "POST", observation, { authorization: "Bearer test-token", "content-type": "application/json" })).status).toBe(401)
    expect((await api(path + "/reconcile", "POST", { ...observation, claimRequestID: crypto.randomUUID() })).status).toBe(409)
    const reconciled = await api(path + "/reconcile", "POST", observation)
    expect(reconciled.status).toBe(200)
    const execution = parseWorkspaceCheckExecution((await reconciled.json() as { execution: unknown }).execution)
    expect(execution.receipt).toEqual(body.receipt); expect(execution.cleanupReconciledAt).not.toBeNull()
    expect((await api(path + "/reconcile", "POST", observation)).status).toBe(200)
    expect((await (await api("pending")).json() as { owner: unknown }).owner).toBeNull()
  })

  it("recovers an R2 log put with a lost acknowledgement without changing source or issuing a second attempt", async () => {
    const key = defaultConversationKey("dispatch-lost-log-ack"); await queue(key)
    const claimed = await claim(key), body = await completion(claimed), path = `conversations/${key}/attempts/${claimed.attemptID}/complete`
    let puts = 0
    await runInDurableObject(env.CONVERSATION.getByName(key), async instance => {
      const options = Reflect.get(dispatcher(instance), "options"), original = options.bucket as R2Bucket
      options.bucket = { get: original.get.bind(original), put: async (...args: Parameters<R2Bucket["put"]>) => {
        puts++; await original.put(...args); throw new Error("synthetic lost storage acknowledgement")
      } }
    })
    expect((await api(path, "POST", body)).status).toBe(503)
    expect((await api(path, "POST", body)).status).toBe(200)
    expect(puts).toBe(1)
    await runInDurableObject(env.CONVERSATION.getByName(key), async instance => expect((await dispatcher(instance).get(claimed.workspaceCheck.requestID))?.attempt?.attemptID).toBe(claimed.attemptID))
  })

  it("retains a global owner before actor acknowledgement and releases it only on definitive same-nonce no-claim", async () => {
    const owner = { conversationKey: "dispatch-no-actor-ack", collectorID, claimRequestID: crypto.randomUUID(), imageID, claimedAt: Date.now() }
    expect((await env.SETTINGS.getByName("global").fetch("https://settings/check-collector-owner/acquire", { method: "POST", body: JSON.stringify(owner) })).status).toBe(200)
    expect((await (await api("pending")).json() as { owner: unknown }).owner).toEqual(owner)
    const retry = await api(`conversations/${owner.conversationKey}/claim`, "POST", { collectorID, claimRequestID: owner.claimRequestID, imageID })
    expect(await retry.json()).toEqual({ claim: null })
    expect((await (await api("pending")).json() as { owner: unknown }).owner).toBeNull()
  })

  it("retries only Slack delivery after completion, preserving the persisted thread and execution count", async () => {
    const key = defaultConversationKey("dispatch-notify"); await queue(key)
    const claimed = await claim(key), body = await completion(claimed)
    expect((await api(`conversations/${key}/attempts/${claimed.attemptID}/complete`, "POST", body)).status).toBe(200)
    await runInDurableObject(env.CONVERSATION.getByName(key), async (instance, state) => {
      const service = dispatcher(instance), options = Reflect.get(service, "options"), realSchedule = options.schedule, messages: unknown[] = []
      let succeeds = false
      options.notify = async (target: unknown, text: string) => { messages.push({ target, text }); return succeeds }
      expect(await service.notify()).toHaveProperty("rescheduleAt")
      const execution = (await service.get(claimed.workspaceCheck.requestID))!
      expect(execution.status).toBe("completed"); expect(execution.notification.status).toBe("pending")
      await state.storage.put("workspaceCheckExecution:" + execution.requestID, { ...execution, notification: { ...execution.notification, nextAttemptAt: 0 } })
      succeeds = true
      expect(await service.notify()).toBeUndefined()
      expect((await service.get(execution.requestID))?.notification.status).toBe("delivered")
      expect(messages).toHaveLength(2)
      expect(JSON.stringify(messages)).toContain(`Commit ${claimed.workspaceCheck.commitOID.slice(0, 12)}.`)
      expect(JSON.stringify(messages)).not.toContain("baseline checks not run")
      expect(JSON.stringify(messages)).toContain("100.1"); expect(JSON.stringify(messages)).not.toContain("@here")
      expect((await state.storage.list({ prefix: "workspaceCheckExecution:" })).size).toBe(1)
    })
  })
})
