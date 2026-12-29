import { isDeepStrictEqual } from "node:util"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test"
import { ConversationControlPlane } from "../src/conversation/control-plane"
import { ConversationStore } from "../src/state"
import type { makeClient } from "../src/opencode"
import { defaultSettings } from "../src/settings"
import { Settings } from "../src/settings-do"
import { canonicalJson } from "../src/accountability/canonical"
import { exportAccountabilityBundle } from "../src/accountability/export"
import {
  readConversationAccountabilitySource, readSettingsAccountabilitySource,
  type AccountabilityExportInput, type AccountabilityReadStorage,
} from "../src/accountability/sources"
import { verifyAccountabilityBundle } from "../src/accountability/verify"
import {
  permissionDecisionReceiptSchema, recordPermissionDecision, type PermissionDecisionReceipt,
} from "../src/accountability/permission-receipts"
import {
  API_APPROVAL_HEADERS, APPROVAL_ACTOR_HEADER, APPROVAL_ROUTE_HEADER, SLACK_APPROVAL_HEADERS,
} from "../src/conversation/approval-context"
import { accountingPolicyConfig, accountingPolicyStart, accountingRuntime } from "./helpers/accounting-policy"
import { driveConversationJobs } from "./helpers/conversation-jobs"
import { assertNoAccountingWrite, qualificationLedger, scopedAccountingRows } from "./helpers/qualification-ledger"
import { ACCOUNTABILITY_EXPORT_ID } from "../tests/accountability-fixture"
import { exportWithUnavailableReceipts, verifyReceiptRecovery } from "../tests/accountability-receipt-recovery"
import { verifyReceiptRetention, writeRetentionReceipts } from "../tests/accountability-receipt-retention"
import { expectInventoryRefusal, readInventory } from "../tests/accountability-settings-parity"
import {
  ALLOW_REPOSITORY_INSPECTION, REPOSITORY_INSPECTION, USE_REPOSITORY_TOOLS,
} from "../src/repository-inspection"

type Client = ReturnType<typeof makeClient>

function readOnly<T extends AccountabilityReadStorage>(storage: T, reject: () => never) {
  return new Proxy(storage, {
    get(target, key) {
      if (key === "get") return target.get.bind(target)
      if (key === "list") return target.list.bind(target)
      return reject()
    },
  })
}

// Caller-supplied labels for independent reads. The permission clock stays fixed.
function sampleLabels(start: number) {
  const iso = (offset: number) => new Date(start + offset).toISOString()
  return { conversation: iso(1), settings: iso(2), generatedAt: iso(3) }
}

async function verifiedMetadata(
  input: AccountabilityExportInput, stage: "active" | "paused" | "settled", labels: ReturnType<typeof sampleLabels>,
) {
  const envelope = await exportAccountabilityBundle({ ...input, generatedAt: labels.generatedAt })
  const verified = await verifyAccountabilityBundle(envelope, {
    expected: input.scope, canaries: ["CANARY_", "Lost permission acknowledgement", "terminal current-turn assistant usage"],
  })
  expect(verified.ok).toBe(true)
  expect(envelope.bundle.complete).toBe(true)
  expect(envelope.bundle.generatedAt).toBe(labels.generatedAt)
  expect(envelope.bundle.sources.map(row => [row.source, row.readAt])).toEqual([
    ["conversation", labels.conversation], ["settings", labels.settings],
  ])
  // Without a usage row there is no nullable cost to count. The paused hold is unreconciled.
  expect(envelope.bundle.unknowns).toEqual({
    unknownCostCount: 0, unresolvedHoldCount: stage === "settled" ? 0 : 1, unreconciledFlag: stage === "paused",
  })
  return envelope
}

const controlRoutes: Record<string, unknown> = {
  "/status": { initialized: true }, "/configure": { ok: true }, "/start": accountingPolicyStart,
}
const apiRoutes: Record<string, unknown> = {
  "/api/config": accountingPolicyConfig, "/api/session": { data: { id: "ses_1" } }, "/api/session/ses_1/prompt": { data: {} },
  "/api/session/ses_1/context": { data: [{ id: "u1", type: "user", content: [{ type: "text", text: "hello" }] }] },
  "/api/session/ses_1/permission": { data: [{ id: "req_1", action: "shell", resources: ["rm -rf /"] }] },
}

function fakeContainer(replies: Array<Record<string, unknown>>) {
  async function permission(request: Request, path: string) {
    const requestPath = "/api/session/ses_1/permission/req_1"
    if (path === requestPath) return Response.json({ data: { id: "req_1", sessionID: "ses_1", action: "shell" } })
    if (path !== requestPath + "/reply") return new Response(null, { status: 404 })
    replies.push(await request.json<Record<string, unknown>>())
    return new Response(null, { status: 204 })
  }
  return (port: number) => ({
    async fetch(input: Request | string | URL): Promise<Response> {
      const request = input instanceof Request ? input : new Request(input)
      const url = new URL(request.url)
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
      if (port === 4001) return json(controlRoutes[url.pathname] ?? { error: "not found" }, controlRoutes[url.pathname] ? 200 : 404)
      if (url.pathname === "/api/session/ses_1/model") return new Response(null, { status: 204 })
      if (url.pathname.startsWith("/api/session/ses_1/permission/")) return permission(request, url.pathname)
      if (url.pathname === "/api/event") return new Response("", { status: 200 })
      if (url.pathname in apiRoutes) return json(apiRoutes[url.pathname])
      return json({ error: "not found" }, 404)
    },
  })
}

function fakeClient(replies: Array<Record<string, unknown>>, actions: Record<string, string>): Client {
  return {
    permission: {
      get: async ({ requestID }: { sessionID: string; requestID: string }) => ({
        id: requestID, sessionID: "ses_1", action: actions[requestID] ?? "shell",
      }),
      reply: async (body: Record<string, unknown>) => { replies.push(body) },
    },
  } as unknown as Client
}

function controlFor(
  runtime: DurableObjectState,
  conversationID: string,
  client: Client,
  storage: DurableObjectStorage = runtime.storage,
) {
  const store = new ConversationStore(runtime.storage)
  const control = new ConversationControlPlane({
    conversationID,
    storage,
    store,
    withClient: async <T>(fn: (value: Client) => Promise<T>): Promise<T> => fn(client),
    withWarmClient: async <T>(fn: (value: Client) => Promise<T>): Promise<T> => fn(client),
    withAdmissionLock: async <T>(task: () => Promise<T>) => task(),
    hasPendingRuntimeUpgrade: async () => false,
    scheduleObservation: async () => {},
    writeSecret: async () => {},
  })
  return { store, control }
}

function makeControl(runtime: DurableObjectState, conversationID: string, replies: Array<Record<string, unknown>>) {
  return controlFor(runtime, conversationID, fakeClient(replies, { req_1: "shell", req_2: "edit" }))
}

function inspectionClient(requests: Record<string, unknown>, replies: Array<Record<string, unknown>>): Client {
  return {
    permission: {
      get: async ({ requestID }: { sessionID: string; requestID: string }) =>
        requests[requestID] ?? { id: requestID, sessionID: "ses_1", action: "shell" },
      reply: async (body: Record<string, unknown>) => { replies.push(body) },
    },
  } as unknown as Client
}

async function seedRepositoryInspection(runtime: DurableObjectState) {
  const now = Date.now()
  const bindingID = "11111111-1111-4111-8111-111111111111"
  await runtime.storage.put("state", {
    phase: "running", sessionID: "ses_1", turnID: "turn_1", settingsVersion: 4,
    workspaceRepository: {
      schemaVersion: 1, bindingID, repository: "https://github.com/example/repo", baseBranch: "main",
      workingBranch: "work/test", status: "bound", baseCommit: "a".repeat(40),
    },
    pending: { req_allow: "ses_1", req_tools: "ses_1", req_refuse: "ses_1", req_grant: "ses_1" },
    seen: [],
    turns: [{
      id: "turn_1", state: "running", acceptedAt: now, sessionID: "ses_1", delivery: "queue", digest: "digest",
      repositoryInspection: { bindingID, sessionID: "ses_1", grantedAt: now, expiresAt: now + 60_000, uses: [] },
    }],
  })
}

async function storedReceipts(runtime: DurableObjectState): Promise<PermissionDecisionReceipt[]> {
  const rows = await runtime.storage.list({ prefix: "permissionDecision:", limit: 128 })
  return [...rows.values()].map((value) => permissionDecisionReceiptSchema.parse(value))
}

async function seedPending(runtime: DurableObjectState) {
  await runtime.storage.put("state", {
    phase: "running",
    sessionID: "ses_1",
    turnID: "turn_1",
    settingsVersion: 4,
    pending: { req_1: "ses_1", req_2: "ses_1" },
    seen: [],
    turns: [{
      id: "turn_1", state: "running", acceptedAt: Date.now(), sessionID: "ses_1",
      delivery: "queue", digest: "digest",
    }],
  })
}

describe("permission decision receipts", () => {
  it("exports the default retained decisions across eviction and the 30-day cutoff", async () => {
    const stub = env.CONVERSATION.getByName("C1:accountability-receipt-retention")
    const rows = await runInDurableObject(stub, (_instance, runtime) => writeRetentionReceipts(runtime.storage))
    await evictDurableObject(stub)
    await runInDurableObject(stub, (_instance, runtime) => verifyReceiptRetention(runtime.storage, rows))
  })

  it("recovers an unavailable receipt on a fresh export after Durable Object eviction", async () => {
    const stub = env.CONVERSATION.getByName("C1:accountability-receipt-recovery")
    const prior = await runInDurableObject(stub, (_instance, runtime) => exportWithUnavailableReceipts(runtime.storage))
    await evictDurableObject(stub)
    await runInDurableObject(stub, (_instance, runtime) => verifyReceiptRecovery(runtime.storage, prior))
  })

  it("records a real browser answer once and preserves unknown HTTP or Slack context", async () => {
    const stub = env.CONVERSATION.getByName("C1:accountability-receipts")
    const result = await runInDurableObject(stub, async (_instance, runtime) => {
      await seedPending(runtime)
      const replies: Array<Record<string, unknown>> = []
      const { control } = makeControl(runtime, runtime.id.toString(), replies)
      const first = await control.answerQuestion("req_1", { turnID: "turn_1", decision: "once" }, "work")
      const duplicate = await control.answerQuestion("req_1", { turnID: "turn_1", decision: "once" }, "work")
      const http = await control.answerQuestion("req_2", { decision: "reject" })
      const unknown = await control.onPermission(
        { requestID: "missing", decision: "reject" },
        undefined,
        { route: "slack", actor: { kind: "slack_user", id: null } },
      )
      return {
        statuses: [first.status, duplicate.status, http.status, unknown.status],
        receipts: await storedReceipts(runtime),
        replies,
        pending: (await new ConversationStore(runtime.storage).get()).pending,
      }
    })
    expect(result.statuses).toEqual([204, 409, 204, 404])
    expect(result.replies.map((reply) => reply.decision)).toEqual(["once", "reject"])
    expect(result.pending).toEqual({})
    expect(result.receipts.length).toBe(3)
    const browser = result.receipts.find((row) => row.requestID === "req_1")
    expect(browser).toMatchObject({
      decision: "allow_once", outcome: "sent", reasonCode: "operator_allow_once", action: "shell",
      route: "browser", actor: { kind: "session", id: null }, turnID: "turn_1", sessionID: "ses_1",
      policyRevision: { settingsVersion: 4, policyDigest: null },
    })
    const http = result.receipts.find((row) => row.requestID === "req_2")
    expect(http).toMatchObject({
      decision: "deny", outcome: "sent", reasonCode: "operator_deny", action: "edit",
      route: "http", actor: { kind: "unknown", id: null },
    })
    const unknown = result.receipts.find((row) => row.requestID === "missing")
    expect(unknown).toMatchObject({
      decision: "deny", outcome: "blocked", reasonCode: "unknown_request",
      route: "slack", actor: { kind: "slack_user", id: null },
    })
  })

  it("records repository-inspection answers and refusals", async () => {
    const stub = env.CONVERSATION.getByName("C1:accountability-inspection-answers")
    const result = await runInDurableObject(stub, async (_instance, runtime) => {
      await seedRepositoryInspection(runtime)
      const replies: Array<Record<string, unknown>> = []
      const client = inspectionClient({
        req_allow: { id: "req_allow", sessionID: "ses_1", action: REPOSITORY_INSPECTION, resources: ["README.md"], metadata: { operation: "read" } },
        req_tools: { id: "req_tools", sessionID: "ses_1", action: "shell", resources: ["rm -rf /"] },
        req_refuse: { id: "req_refuse", sessionID: "ses_1", action: REPOSITORY_INSPECTION, resources: ["README.md"], metadata: { operation: "read" } },
      }, replies)
      const { control } = controlFor(runtime, runtime.id.toString(), client)
      const allow = await control.answerQuestion("req_allow", { turnID: "turn_1", decision: ALLOW_REPOSITORY_INSPECTION }, "work")
      const tools = await control.answerQuestion("req_tools", { turnID: "turn_1", decision: USE_REPOSITORY_TOOLS }, "work")
      const refused = await control.answerQuestion("req_refuse", { turnID: "turn_1", decision: USE_REPOSITORY_TOOLS }, "work")
      return { statuses: [allow.status, tools.status, refused.status], replies, receipts: await storedReceipts(runtime) }
    })
    expect(result.statuses).toEqual([204, 204, 409])
    expect(result.replies.length).toBe(2)
    expect(result.receipts.find((row) => row.requestID === "req_allow")).toMatchObject({
      decision: "allow_repository_inspection", outcome: "sent", reasonCode: "repository_inspection_answer",
      route: "browser", actor: { kind: "session", id: null }, turnID: "turn_1", sessionID: "ses_1", action: null,
    })
    expect(result.receipts.find((row) => row.requestID === "req_tools")).toMatchObject({
      decision: "use_repository_tools", outcome: "sent", reasonCode: "repository_inspection_answer",
      route: "browser", actor: { kind: "session", id: null },
    })
    expect(result.receipts.find((row) => row.requestID === "req_refuse")).toMatchObject({
      decision: "use_repository_tools", outcome: "blocked", reasonCode: "scoped_inspection_refused",
      route: "browser", actor: { kind: "session", id: null },
    })
  })

  it("records QuestionConflict refusal receipts", async () => {
    const stub = env.CONVERSATION.getByName("C1:accountability-conflict-receipts")
    const result = await runInDurableObject(stub, async (_instance, runtime) => {
      await seedPending(runtime)
      const replies: Array<Record<string, unknown>> = []
      const { control } = makeControl(runtime, runtime.id.toString(), replies)
      const missing = await control.answerQuestion("req_missing", { turnID: "turn_1", decision: "once" }, "work")
      const foreign = await control.answerQuestion("req_1", { turnID: "turn_other", decision: "once" }, "work")
      return { statuses: [missing.status, foreign.status], replies, receipts: await storedReceipts(runtime) }
    })
    expect(result.statuses).toEqual([409, 409])
    expect(result.replies).toEqual([])
    expect(result.receipts.find((row) => row.requestID === "req_missing")).toMatchObject({
      decision: "allow_once", outcome: "blocked", reasonCode: "not_pending", route: "browser",
      actor: { kind: "session", id: null }, turnID: "turn_1", sessionID: "ses_1",
    })
    expect(result.receipts.find((row) => row.requestID === "req_1")).toMatchObject({
      decision: "allow_once", outcome: "blocked", reasonCode: "foreign_turn", route: "browser",
      actor: { kind: "session", id: null }, turnID: "turn_other", sessionID: "ses_1",
    })
  })

  it("records native repository-inspection grant receipts", async () => {
    const stub = env.CONVERSATION.getByName("C1:accountability-native-grant")
    const result = await runInDurableObject(stub, async (_instance, runtime) => {
      await seedRepositoryInspection(runtime)
      const replies: Array<Record<string, unknown>> = []
      const client = inspectionClient({ req_grant: {
        id: "req_grant", sessionID: "ses_1", action: REPOSITORY_INSPECTION, resources: ["README.md"], metadata: { operation: "read" },
      } }, replies)
      const { control } = controlFor(runtime, runtime.id.toString(), client)
      const applied = await control.applyRepositoryInspectionGrant("ses_1", "turn_1", {
        id: "req_grant", action: REPOSITORY_INSPECTION, resources: ["README.md"], sessionID: "ses_1", metadata: { operation: "read" },
      })
      return { applied, replies, receipts: await storedReceipts(runtime) }
    })
    expect(result.applied).toBe(true)
    expect(result.replies.length).toBe(1)
    expect(result.receipts.length).toBe(1)
    expect(result.receipts[0]).toMatchObject({
      requestID: "req_grant", decision: "allow_repository_inspection", outcome: "sent",
      reasonCode: "repository_inspection_grant_applied", action: "repository_inspection",
      route: "unknown", actor: { kind: "unknown", id: null }, sessionID: "ses_1", turnID: "turn_1",
    })
  })

  it("emits telemetry when receipt persistence fails and keeps the decision result", async () => {
    const stub = env.CONVERSATION.getByName("C1:accountability-receipt-telemetry")
    const logs: string[] = []
    const spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(" ")) })
    try {
      const result = await runInDurableObject(stub, async (_instance, runtime) => {
        await seedPending(runtime)
        const replies: Array<Record<string, unknown>> = []
        const failing = {
          get: runtime.storage.get.bind(runtime.storage), put: runtime.storage.put.bind(runtime.storage),
          delete: runtime.storage.delete.bind(runtime.storage), list: runtime.storage.list.bind(runtime.storage),
          transaction: async () => { throw new Error("receipt storage unavailable") },
        } as unknown as DurableObjectStorage
        const { control } = controlFor(runtime, runtime.id.toString(), fakeClient(replies, { req_1: "shell" }), failing)
        const response = await control.answerQuestion("req_1", { turnID: "turn_1", decision: "once" }, "work")
        return { status: response.status, replies, receipts: await storedReceipts(runtime) }
      })
      expect(result.status).toBe(204)
      expect(result.replies.length).toBe(1)
      expect(result.receipts).toEqual([])
      expect(logs.some((line) => line.includes('"event":"permission.reply.failed"') &&
        line.includes('"reasonCode":"receipt_persistence_failed"'))).toBe(true)
    } finally {
      spy.mockRestore()
    }
  })

  it("declares the exact trusted provenance header names and producer values", () => {
    expect(APPROVAL_ROUTE_HEADER).toBe("x-aboiteau-approval-route")
    expect(APPROVAL_ACTOR_HEADER).toBe("x-aboiteau-approval-actor")
    expect(API_APPROVAL_HEADERS).toEqual({
      "x-aboiteau-approval-route": "api", "x-aboiteau-approval-actor": "api_key",
    })
    expect(SLACK_APPROVAL_HEADERS).toEqual({
      "x-aboiteau-approval-route": "slack", "x-aboiteau-approval-actor": "slack_user",
    })
  })

  const provenanceCases: Array<{ label: string; headers: Record<string, string>; route: string; actor: string }> = [
    { label: "trusted api", headers: { ...API_APPROVAL_HEADERS }, route: "api", actor: "api_key" },
    { label: "trusted slack", headers: { ...SLACK_APPROVAL_HEADERS }, route: "slack", actor: "slack_user" },
    { label: "absent headers", headers: {}, route: "unknown", actor: "unknown" },
    { label: "unknown values", headers: { [APPROVAL_ROUTE_HEADER]: "forged", [APPROVAL_ACTOR_HEADER]: "admin" }, route: "unknown", actor: "unknown" },
    { label: "mismatched pair", headers: { [APPROVAL_ROUTE_HEADER]: "slack", [APPROVAL_ACTOR_HEADER]: "api_key" }, route: "unknown", actor: "unknown" },
    { label: "non-producer pair", headers: { [APPROVAL_ROUTE_HEADER]: "browser", [APPROVAL_ACTOR_HEADER]: "session" }, route: "unknown", actor: "unknown" },
  ]

  // Both groups leave active turns. Keep their native alarms ahead of the host
  // clock so an earlier turn won't observe a later case's one-hour clock jump.
  function usePermissionClock() {
    const now = vi.getRealSystemTime() + 3_600_000
    onTestFinished(() => { vi.useRealTimers() })
    vi.setSystemTime(now)
    return now
  }

  it.each(provenanceCases)("records /permission provenance for $label", async ({ label, headers, route, actor }) => {
    usePermissionClock()
    const stub = env.CONVERSATION.getByName("C1:permission-headers-" + label.replaceAll(" ", "-"))
    const receipt = await runInDurableObject(stub, async (instance, runtime) => {
      const replies: Array<Record<string, unknown>> = []
      instance.transport = fakeContainer(replies)
      const sent = await instance.fetch(new Request("https://conversation/message", {
        method: "POST", body: JSON.stringify({ text: "hello" }),
      }))
      expect(sent.status).toBe(200)
      await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
      const response = await instance.fetch(new Request("https://conversation/permission", {
        method: "POST", headers: { ...headers }, body: JSON.stringify({ requestID: "req_1", decision: "once" }),
      }))
      expect(response.status).toBe(200)
      expect(replies).toEqual([{ decision: "once" }])
      const receipts = await storedReceipts(runtime)
      expect(receipts.length).toBe(1)
      return receipts[0]
    })
    expect(receipt).toMatchObject({ route, actor: { kind: actor, id: null }, decision: "allow_once", outcome: "sent" })
  })

  it.each([
    { reply: "once", outcome: "sent", reasonCode: "operator_allow_once", suffix: "export", unpriced: false },
    { reply: "once", outcome: "unknown", reasonCode: "dispatch_unknown", suffix: "lost-ack", unpriced: false },
    { reply: "reject", outcome: "sent", reasonCode: "operator_deny", suffix: "deny", unpriced: false },
    { reply: "reject", outcome: "unknown", reasonCode: "dispatch_unknown", suffix: "deny-lost-ack", unpriced: false },
    { reply: "reject", outcome: "sent", reasonCode: "operator_deny", suffix: "deny-unpriced", unpriced: true },
    { reply: "reject", outcome: "unknown", reasonCode: "dispatch_unknown", suffix: "deny-unpriced-lost-ack", unpriced: true },
  ])("exports API $reply outcome $outcome with its active hold after abrupt Conversation restart ($suffix)", async ({ reply, outcome, reasonCode, suffix, unpriced }) => {
    const now = usePermissionClock()
    const lost = outcome === "unknown"
    const expectedDecision = reply === "reject" ? "deny" : "allow_once"
    const key = "C1:accountability-permission-" + suffix
    let stub = env.CONVERSATION.getByName(key)
    const settings = () => env.SETTINGS.getByName("tenant:default:agent:default")
    const conversationID = stub.id.toString()
    const scope = { tenantID: "default", agentID: "default", conversationKey: key, accountingConversationID: conversationID,
      contentMode: "metadata" as const }
    const timestamp = new Date(now).toISOString()
    const policy = { ...defaultSettings({}), streaming: false, version: 7, updatedAt: now }
    const text = "CANARY_PRIVATE_PROMPT"
    const permission = { id: "req_export", sessionID: "ses_1", action: "CANARY_ACTION", resources: ["CANARY_PRIVATE_PATH"] }
    const replies: unknown[] = []
    const finalAnswer = {
      id: "answer", type: "assistant", finish: "stop", tokens: { input: 2, output: 1 },
      ...(unpriced ? {} : { cost: 0.01 }),
      content: [{ type: "text", text: "CANARY_PRIVATE_FINAL" }],
    }
    let terminal = false
    const sdk = accountingRuntime(id => [
      { id, type: "user", content: [{ type: "text", text }] },
      ...(terminal ? [finalAnswer] : []),
    ], undefined, {
      ...permission, approved: () => replies.includes("once"),
      expired: () => replies.includes("reject") || (lost && replies.includes("once")),
      onReply: decision => replies.push(decision), loseReply: () => lost,
    })
    const ledger = () => runInDurableObject(settings(), async (_, { storage }) =>
      scopedAccountingRows(await storage.list({ limit: 1000 }), conversationID))
    async function restart() {
      await expect(runInDurableObject(stub, (_, runtime) => runtime.abort())).rejects.toThrow(/called abort/i)
      stub = env.CONVERSATION.getByName(key)
      await evictDurableObject(settings())
    }
    const unexpectedRuntime = vi.fn(() => { throw new Error("Unexpected runtime access during export") })
    const outbound = vi.spyOn(globalThis, "fetch").mockImplementation(() => { throw new Error("Unexpected outbound request") })
    try {
      await runInDurableObject(settings(), (_, { storage }) => storage.put("settings", policy))
      const { reservation, turnID } = await runInDurableObject(stub, async (instance, runtime) => {
        instance.transport = sdk.transport
        const sent = await instance.fetch(new Request("https://conversation/message", {
          method: "POST", body: JSON.stringify({ text }),
        }))
        expect(sent.status).toBe(200)
        const { turn } = await sent.json<{ turn: { id: string } }>()
        await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
        const { pending, budgetReservation } = await new ConversationStore(runtime.storage).get()
        expect(pending[permission.id]).toBe(permission.sessionID)
        if (!budgetReservation?.dispatched) throw new Error("Missing dispatched hold")
        return { reservation: budgetReservation, turnID: turn.id }
      })
      const { reservationID, date } = reservation
      if (!date) throw new Error("Missing hold date")
      expect(date).toBe(timestamp.slice(0, 10))
      const before = await ledger()
      const owner = { conversationID, reservationID, date }
      qualificationLedger(before, owner, "held")
      const assertNoReplay = () => {
        expect(sdk.prompts).toEqual(["msg_" + reservationID])
        expect(sdk.liveGets()).toBe(lost ? 2 : 1)
        expect(sdk.replies()).toBe(1)
        expect(replies).toEqual([reply])
        expect(unexpectedRuntime).not.toHaveBeenCalled()
        expect(outbound).not.toHaveBeenCalled()
      }

      const receipt = await runInDurableObject(stub, async (instance, runtime) => {
        instance.transport = sdk.transport
        const store = new ConversationStore(runtime.storage)
        const message = reply === "reject" ? "CANARY_PRIVATE_DENIAL_FEEDBACK" : undefined
        const answer = () => instance.fetch(new Request("https://conversation/permission", {
          method: "POST", headers: API_APPROVAL_HEADERS, body: JSON.stringify({ requestID: permission.id, decision: reply, message }),
        }))
        const response = await answer()
        expect(response.status).toBe(lost ? 503 : 200)
        expect(await response.json()).toEqual(lost ? { error: "permission_dispatch_unknown" } : { ok: true })
        expect(replies).toEqual([reply])
        const receipts = await storedReceipts(runtime)
        expect(receipts).toHaveLength(1)
        const original = receipts[0]
        if (!original) throw new Error("Missing permission decision")
        expect(original).toMatchObject({ decision: expectedDecision, outcome, reasonCode })
        if (lost) {
          expect((await store.get()).pending[permission.id]).toBe(permission.sessionID)
          expect(sdk.liveGets()).toBe(1)
          expect(sdk.replies()).toBe(1)
          const duplicate = await answer()
          expect(duplicate.status).toBe(409)
          expect(await duplicate.json()).toEqual({ error: "not_pending" })
          expect(await storedReceipts(runtime)).toEqual(receipts)
        }
        const state = await store.get()
        expect(state.pending).toEqual({})
        expect(state.budgetReservation).toEqual(reservation)
        return original
      })
      assertNoAccountingWrite(before, await ledger())
      const actor = { kind: "api_key", id: null }
      const decision = {
        requestID: permission.id, turnID, sessionID: permission.sessionID, route: "api",
        decision: expectedDecision, outcome, reasonCode,
        policyRevision: { settingsVersion: policy.version, policyDigest: null },
      }
      expect(receipt).toMatchObject({ ...decision, actor, conversationID, action: permission.action, decidedAt: now })

      // Restart the active Conversation without waiting for the turn to settle.
      await restart()
      const active = sampleLabels(now)
      const conversation = await runInDurableObject(stub, async (instance, { storage }) => {
        instance.transport = unexpectedRuntime
        const state = await new ConversationStore(storage).get()
        expect(state.budgetReservation).toEqual(reservation)
        expect(state.pending).toEqual({})
        return readConversationAccountabilitySource(storage, state, {
          accountingConversationID: conversationID, now, readAt: active.conversation,
        })
      })
      expect(conversation.decisionReceipts).toEqual([receipt])
      const central = await runInDurableObject(settings(), (_, { storage }) => storage.transaction(tx =>
        readSettingsAccountabilitySource(tx, { conversationID, now, readAt: active.settings })))
      const envelope = await verifiedMetadata({
        scope, conversation, settings: central, now, exportID: ACCOUNTABILITY_EXPORT_ID,
      }, "active", active)
      const records = (kind: string) => envelope.records.filter(record => record.kind === kind)
      expect(records("decision.permission")).toMatchObject([{
        actor, occurredAt: timestamp, recordedAt: timestamp, payload: { ...decision, receiptID: receipt.receiptID, action: null },
        redactions: [{ field: "payload.action", class: "decision", omitted: true, rule: "mode_metadata_omits_decision_fields" }],
      }])
      expect(records("policy.snapshot")).toMatchObject([{ payload: { settingsVersion: policy.version, updatedAt: timestamp } }])
      expect(records("turn.lifecycle")).toMatchObject([{ payload: { turnID, sessionID: permission.sessionID, reservationID, state: "running" } }])
      expect(records("usage.settlement")).toMatchObject([{
        payload: { turnID, sessionID: permission.sessionID, reservationID, state: "hold", holdActive: true, holdDispatched: true },
      }])
      expect(records("usage.hold")).toMatchObject([{ payload: { conversationID, reservationID, date, state: "held", costUSD: 0.1 } }])
      expect(records("usage.retirement")).toEqual([])
      assertNoAccountingWrite(before, await ledger())
      await runInDurableObject(stub, async (_, runtime) => {
        expect(await storedReceipts(runtime)).toEqual([receipt])
        expect((await new ConversationStore(runtime.storage).get()).budgetReservation).toEqual(reservation)
      })
      assertNoReplay()
      if (reply !== "reject") return

      const prior = structuredClone(envelope)
      const original = canonicalJson(envelope)
      const rejectWrite = vi.fn((): never => { throw new Error("Unexpected write or prompt during export") })
      const blockSettings = () => vi.spyOn(Settings.prototype, "fetch").mockImplementation(rejectWrite)
      const project = vi.fn(verifiedMetadata)
      async function attempt(expected: typeof conversation.state, labels: typeof active, fail?: "reservation-retired:") {
        const fresh = await runInDurableObject(stub, async (instance, { storage }) => {
          instance.transport = unexpectedRuntime
          const host = Reflect.get(instance, "host") as { submit(): Promise<void> }
          const submit = vi.spyOn(host, "submit").mockImplementation(rejectWrite)
          try {
            const reader = readOnly(storage, rejectWrite)
            const state = await new ConversationStore(reader).get()
            expect(isDeepStrictEqual(state, expected)).toBe(true)
            return await readConversationAccountabilitySource(reader, state, {
              accountingConversationID: conversationID, now, readAt: labels.conversation,
            })
          } finally {
            submit.mockRestore()
          }
        })
        expect(fresh.readAt).toBe(labels.conversation)
        expect(fresh.decisionReceipts).toEqual([receipt])
        const reread = await runInDurableObject(settings(), (_, { storage }) => storage.transaction(tx =>
          readInventory(readOnly(tx, rejectWrite), fail, { conversationID, now, readAt: labels.settings })))
        return project({
          scope, conversation: fresh, settings: reread, now, exportID: "11111111-2222-4333-8444-555555555555",
        }, unpriced ? "paused" : "settled", labels)
      }

      async function assertPassive(expected: typeof conversation.state, balances: typeof before) {
        expect(isDeepStrictEqual(envelope, prior)).toBe(true)
        expect(canonicalJson(envelope) === original).toBe(true)
        assertNoAccountingWrite(balances, await ledger())
        await runInDurableObject(stub, async (_, runtime) => {
          expect(await storedReceipts(runtime)).toEqual([receipt])
          expect(isDeepStrictEqual(await new ConversationStore(runtime.storage).get(), expected)).toBe(true)
        })
        assertNoReplay()
        expect(rejectWrite).not.toHaveBeenCalled()
      }

      // Refuse at the Settings reader boundary after sampling the still-held turn.
      const blocked = blockSettings()
      try {
        await expectInventoryRefusal(attempt(conversation.state, sampleLabels(now + 10), "reservation-retired:"))
        expect(project).toHaveBeenCalledTimes(0)
        await assertPassive(conversation.state, before)
      } finally {
        blocked.mockRestore()
      }

      // A missing price in the terminal context pauses settlement before durable usage replay.
      terminal = true
      const observed = await runInDurableObject(stub, async (instance, runtime) => {
        instance.transport = sdk.transport
        await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
        const state = await new ConversationStore(runtime.storage).get()
        expect(state.pending).toEqual({})
        if (unpriced) {
          expect(state.phase).toBe("settling")
          expect(state.turnCompletion).toMatchObject({
            turnID, sessionID: permission.sessionID, outcome: "completed", assistantMessageID: finalAnswer.id,
          })
          expect(state.turns).toMatchObject([{ id: turnID, sessionID: permission.sessionID, reservationID, state: "running" }])
          expect(state.budgetReservation).toEqual(reservation)
          expect(state.settlementError).toContain("terminal current-turn assistant usage is unavailable")
          expect(state.settlementProgress).toMatchObject({ pausedAt: now, lastAttemptAt: now, attempts: 1 })
          expect(state.settlementProgress?.nextRetryAt).toBeGreaterThan(now)
        } else {
          expect(state.budgetReservation).toBeUndefined()
          expect(state.settlementError).toBeUndefined()
          expect(state.turns).toMatchObject([{ id: turnID, sessionID: permission.sessionID, reservationID, state: "completed" }])
        }
        expect(await storedReceipts(runtime)).toEqual([receipt])
        return state
      })
      const afterObservation = await ledger()
      if (unpriced) {
        assertNoAccountingWrite(before, afterObservation)
        expect(qualificationLedger(afterObservation, owner, "held")).toEqual({
          phase: "held", date, heldUSD: 0.1, costUSD: null,
        })
      } else {
        expect(afterObservation.size).toBe(3)
        expect(qualificationLedger(afterObservation, owner, "settled", permission.sessionID)).toEqual({
          phase: "settled", date, heldUSD: 0, costUSD: 0.01,
        })
      }

      await restart()
      const block = blockSettings()
      try {
        const after = await attempt(observed, sampleLabels(now + 20))
        expect(project).toHaveBeenCalledTimes(1)
        const rows = (kind: string) => after.records.filter(record => record.kind === kind)
        expect(rows("decision.permission")).toEqual(records("decision.permission"))
        expect(rows("policy.snapshot")).toEqual(records("policy.snapshot"))
        if (unpriced) {
          expect(after.records).toHaveLength(5)
          expect(rows("turn.lifecycle")).toEqual(records("turn.lifecycle"))
          expect(rows("usage.hold")).toEqual(records("usage.hold"))
          expect(rows("usage.settlement")).toMatchObject([{
            payload: {
              turnID, sessionID: permission.sessionID, reservationID, state: "paused", holdActive: true, holdDispatched: true,
              progress: { attempts: 1, exhausted: false, pausedAt: timestamp, lastAttemptAt: timestamp,
                nextRetryAt: new Date(observed.settlementProgress?.nextRetryAt ?? 0).toISOString() },
              operatorReconciliation: null,
            },
            redactions: [{ field: "settlement.reason", class: "content", rule: "omit_freeform_reason", omitted: true }],
          }])
          expect(rows("usage.model_call")).toEqual([])
          expect(rows("usage.aggregate")).toEqual([])
          expect(rows("usage.retirement")).toEqual([])
          expect(rows("usage.reconciliation")).toEqual([])
        } else {
          expect(after.records).toHaveLength(6)
          expect(rows("turn.lifecycle")).toMatchObject([{
            payload: { turnID, sessionID: permission.sessionID, reservationID, state: "completed" },
          }])
          expect(rows("usage.retirement")).toMatchObject([{ payload: { ...owner, released: true, reason: "released" } }])
          // Source usage identifies the session and event. The aggregate covers the conversation day.
          const amounts = { costUSD: 0.01, input: 2, output: 1 }
          expect(rows("usage.model_call")).toMatchObject([{ payload: {
            conversationID, date, sessionID: permission.sessionID, assistantMessageID: "answer",
            sourceID: "evt_answer", sourceKind: "native", ...amounts,
          } }])
          expect(rows("usage.aggregate")).toMatchObject([{ payload: { conversationID, date, sourced: true, ...amounts } }])
          expect(rows("usage.hold")).toEqual([])
          expect(rows("usage.settlement")).toEqual([])
        }
        await assertPassive(observed, afterObservation)
      } finally {
        block.mockRestore()
      }
    } finally {
      outbound.mockRestore()
    }
  })

  it.each(["reset", "delete"] as const)("clears source-owned receipts on %s", async (action) => {
    const stub = env.CONVERSATION.getByName(`C1:accountability-receipts-${action}`)
    const result = await runInDurableObject(stub, async (instance, runtime) => {
      await recordPermissionDecision(runtime.storage, {
        conversationID: runtime.id.toString(), requestID: "req-clean", turnID: null, sessionID: "ses_1",
        decision: "allow_once", outcome: "sent", reasonCode: "operator_allow_once", action: "shell",
        actor: { kind: "unknown", id: null }, route: "unknown",
        policyRevision: { settingsVersion: null, policyDigest: null },
      })
      const before = (await storedReceipts(runtime)).length
      const response = await instance.fetch(new Request(`https://conversation/${action}`, {
        method: action === "reset" ? "POST" : "DELETE",
      }))
      return { before, status: response.status, after: (await storedReceipts(runtime)).length }
    })
    expect(result.before).toBe(1)
    expect(result.status).toBe(200)
    expect(result.after).toBe(0)
  })
})
