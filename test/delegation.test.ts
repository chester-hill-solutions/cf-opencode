import { describe, expect, it } from "vitest"
import { env, evictDurableObject, runInDurableObject, SELF } from "cloudflare:test"
import { mcpRoute } from "../src/mcp"
import type { Env } from "../src/env"
import { defaultConversationKey, defaultTenantKey, issueTestTenantKey, tenantKeyScope } from "./helpers/tenant-api-key"
import { ConversationStore } from "../src/state"
import { exportDelegationLedger, pruneExpiredDelegationRecords } from "../src/delegation-ledger"
import { recordAnswerReceipt } from "../src/conversation/answer-receipts"
import { answerStorage, bindRuntime, deferred, installRuntime, patchState, storageSnapshot } from "./helpers/delegation-fixture"

const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext
const allCaps = ["conversations:read", "conversations:submit", "conversations:control"] as const

function runtime(overrides: Partial<Env> = {}): Env {
  return {
    MCP_ENABLED: "1",
    OPERATOR_TOKEN: "test-token",
    CONVERSATION: env.CONVERSATION,
    SETTINGS: env.SETTINGS,
    TENANCY: env.TENANCY,
    ...overrides,
  } as unknown as Env
}

function rpc(body: unknown, token?: string, url = "https://harness.test/mcp") {
  return new Request(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  })
}

async function rpcResult(response: Response) {
  const raw = await response.text()
  expect(response.status, raw).toBe(200)
  return JSON.parse(raw.split("\n").find(line => line.startsWith("data: "))?.slice(6) ?? raw).result as {
    isError?: boolean
    structuredContent?: Record<string, unknown>
    content?: { text?: string }[]
  }
}

type ToolReply =
  | { kind: "error"; status: number; body: Record<string, unknown> }
  | { kind: "result"; status: 200; result: { isError?: boolean; structuredContent?: Record<string, unknown>; content?: { text?: string }[] } }

async function mcpTool(token: string, name: string, args: object, overrides: Partial<Env> = {}): Promise<ToolReply> {
  const response = await mcpRoute(rpc({
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
  }, token), runtime(overrides), ctx) as Response
  if (response.status !== 200) return { kind: "error", status: response.status, body: await response.json() as Record<string, unknown> }
  return { kind: "result", status: 200, result: await rpcResult(response) }
}

function toolText(reply: ToolReply): string {
  if (reply.kind === "error") return JSON.stringify(reply.body)
  return reply.result.content?.[0]?.text ?? JSON.stringify(reply.result)
}

function toolValue(reply: ToolReply): Record<string, unknown> {
  if (reply.kind === "error" || reply.result.isError) throw new Error("tool failed: " + toolText(reply))
  return reply.result.structuredContent ?? {}
}

function http(conv: string, token: string, path: string): Promise<Response> {
  return SELF.fetch(`https://harness.test/api/conversations/${encodeURIComponent(conv)}${path}`, {
    headers: { authorization: `Bearer ${token}` },
  })
}

function post(conv: string, token: string, path: string, body: unknown): Promise<Response> {
  return SELF.fetch(`https://harness.test/api/conversations/${encodeURIComponent(conv)}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  })
}

function conversation(name: string): string {
  return defaultConversationKey(`delegation:${name}:${crypto.randomUUID()}`)
}

const goal = "Prepare the fixture report"
const delegation = {
  version: 1,
  goal,
  context: [{ kind: "file", reference: "notes/fixture.md", content: "Synthetic notes" }],
  constraints: ["No network"],
  acceptanceCriteria: ["Report lists two items"],
  workspace: { class: "disposable" },
  policy: { actionGrants: ["read", "test"] },
}

describe("structured delegation submit", () => {
  it("returns a durable queued turn and safe handle immediately without session or container work", async () => {
    const conv = conversation("submit")
    const token = await defaultTenantKey(env)
    const keyID = token.split("_")[2]
    const reply = await mcpTool(token, "submit", { conversation: conv, text: goal, idempotencyKey: "delegation-1", delegation })
    const value = toolValue(reply)
    const turn = value.turn as { id: string; state: string }
    expect(value).toMatchObject({
      ok: true, queued: true, delivery: "queue",
      turn: { state: "queued" },
      handle: {
        schemaVersion: 1, conversation: conv, turnID: turn.id, state: "queued",
        workspace: { requestedClass: "disposable", status: "not_provisioned", reference: null },
        lifecycle: { progress: "queued", terminal: false },
        blocker: null, attention: null,
        retention: { basis: "existing_turn_retention", turnCount: 50, permanent: false },
        nextAction: { action: "status", mcpTool: "status", path: `/api/conversations/${encodeURIComponent(conv)}/turns/${turn.id}` },
      },
      delegation: {
        schemaVersion: 1, version: 1,
        authority: { actorKind: "api_key", directorClaim: "not_claimed", delegationChain: "unsupported_pending_G1_805" },
      },
    })
    expect(value.handle).not.toHaveProperty("workspacePath")
    const text = JSON.stringify(value)
    expect(text).not.toContain(keyID ?? "missing")
    expect(text).not.toContain("operator:test")
    expect(text).not.toContain("reservationID")
    expect(JSON.parse(toolText(reply))).toEqual(value)

    const snapshot = await storageSnapshot(conv, turn.id)
    expect(snapshot.state).toMatchObject({ phase: "queued", queue: [{ turnID: turn.id }], turns: [{ id: turn.id, state: "queued" }] })
    expect(snapshot.state?.sessionID).toBeUndefined()
    expect(snapshot.state?.budgetReservation).toBeUndefined()
    expect(snapshot.state?.workspaceRepository).toBeUndefined()
    expect(snapshot.state?.containerStarts).toBeUndefined()
    expect(snapshot.record).toMatchObject({
      schemaVersion: 1, turnID: turn.id, conversation: conv,
      actor: { kind: "api_key", id: keyID, createdBy: "operator:test", route: "mcp" },
      issuer: { kind: "api_key", id: keyID, createdBy: "operator:test", route: "mcp" },
      authority: { actorKind: "api_key", directorClaim: "not_claimed", delegationChain: "unsupported_pending_G1_805" },
      policyRevision: { schemaVersion: 1, id: "delegation-policy-v1" },
      envelope: { version: 1, goal, constraints: ["No network"], acceptanceCriteria: ["Report lists two items"] },
    })
    expect(snapshot.events).toEqual([expect.objectContaining({
      type: "issued", actor: expect.objectContaining({ kind: "api_key", id: keyID }),
      policyRevision: { schemaVersion: 1, id: "delegation-policy-v1" },
    })])
  }, 15_000)

  it("omits causal delegation projection when retained issuance disagrees with the recovered turn", async () => {
    const conv = conversation("retained-identity")
    const token = await defaultTenantKey(env)
    const submitted = toolValue(await mcpTool(token, "submit", {
      conversation: conv, text: goal, idempotencyKey: "retained-identity-1", delegation,
    }))
    const turnID = (submitted.turn as { id: string }).id
    const original = (await storageSnapshot(conv, turnID)).record
    if (!original) throw new Error("missing retained issuance")
    const other = { ...(original.actor as object), id: "other-issuer" }
    const substitutions = [
      { ...original, actor: other, issuer: other },
      { ...original, digest: "substituted-digest" },
      { ...original, issuedAt: Number(original.issuedAt) + 1 },
      { ...original, policyRevision: { schemaVersion: 1, id: "other-policy" } },
      { ...original, actor: { ...(original.actor as object), id: "other-issuer" } },
      { ...original, authority: { actorKind: "api_key", directorClaim: "claimed", delegationChain: "unsupported_pending_G1_805" } },
      { ...original, recipient: { ...(original.recipient as object), agentID: "other-agent" } },
      { ...original, conversation: "tenant:other:agent:other:work:substituted" },
    ]
    for (const substituted of substitutions) {
      await runInDurableObject(env.CONVERSATION.getByName(conv), async (_instance, { storage }) => {
        await storage.put("delegationRecord:" + turnID, substituted)
      })
      const status = await http(conv, token, `/turns/${turnID}`)
      expect(status.status).toBe(200)
      const body = await status.json() as Record<string, unknown>
      expect(body).not.toHaveProperty("delegation")
      expect(body).not.toHaveProperty("handle")
      await runInDurableObject(env.CONVERSATION.getByName(conv), async (_instance, { storage }) => {
        await storage.put("delegationRecord:" + turnID, original)
      })
    }
  }, 15_000)

  it("attributes a session only to the same active delegated turn", async () => {
    const conv = conversation("session-attribution")
    const token = await defaultTenantKey(env)
    const input = { conversation: conv, text: goal, idempotencyKey: "same-session", delegation }
    const submitted = toolValue(await mcpTool(token, "submit", input))
    const turnID = (submitted.turn as { id: string }).id
    await installRuntime(conv, turnID)
    const read = async () => (await http(conv, token, "/turns/" + turnID)).json()
    expect(await read()).toMatchObject({ handle: { turnID, delegation: { executor: "turn_session" } } })
    await patchState(conv, state => { state.sessionID = "ses_unrelated" })
    expect(await read()).toMatchObject({ handle: { turnID, delegation: { executor: "unobserved" } } })
  }, 15_000)

  it("replays identical input, refuses changed digest and missing keys, and survives eviction", async () => {
    const conv = conversation("replay")
    const token = await defaultTenantKey(env)
    const input = { conversation: conv, text: goal, idempotencyKey: "delegation-replay", delegation }
    const first = toolValue(await mcpTool(token, "submit", input))
    const turnID = (first.turn as { id: string }).id
    const replay = toolValue(await mcpTool(token, "submit", input))
    expect(replay).toMatchObject({
      replayed: true, duplicate: true, turn: { id: turnID, state: "queued" },
      handle: { conversation: conv, turnID, state: "queued" },
      delegation: { delegationID: (first.delegation as { delegationID: string }).delegationID },
    })
    expect(replay.handle).toEqual(first.handle)
    for (const changed of [
      { ...delegation, acceptanceCriteria: ["Changed criterion"] },
      { ...delegation, workspace: { class: "kept" } },
      { ...delegation, constraints: ["Different constraint"] },
      { ...delegation, policy: { actionGrants: ["execute"] } },
    ]) {
      const conflict = await mcpTool(token, "submit", { ...input, delegation: changed })
      expect(conflict.status).toBe(200)
      expect(toolText(conflict)).toContain("409 idempotency_conflict")
    }
    const before = await storageSnapshot(conv, turnID)
    expect(before.state?.queue).toHaveLength(1)
    expect(before.state?.turns).toHaveLength(1)

    const missingConv = conversation("missing-key")
    const missing = await mcpTool(token, "submit", { conversation: missingConv, text: goal, delegation })
    expect(toolText(missing)).toContain("400 delegation_idempotency_key_required")
    const missingHttp = await post(missingConv, token, "/messages", { text: goal, delegation })
    expect(missingHttp.status).toBe(400)
    expect(await missingHttp.json()).toMatchObject({ error: "delegation_idempotency_key_required" })
    const empty = await storageSnapshot(missingConv, "turn_missing")
    expect(empty.state?.queue ?? []).toEqual([])

    await evictDurableObject(env.CONVERSATION.getByName(conv))
    const status = toolValue(await mcpTool(token, "status", { conversation: conv, turn: turnID }))
    expect(status).toMatchObject({
      turn: { id: turnID, state: "queued" },
      handle: { conversation: conv, turnID, state: "queued", delegation: {
        direction: "issuer_to_recipient", authorization: "api_key", executor: "unobserved",
        policyRevision: { id: "delegation-policy-v1" },
      } },
      delegation: { authority: { directorClaim: "not_claimed" } },
    })
    const reader = await defaultTenantKey(env, ["conversations:read"], "delegation reader")
    const recovered = await post(conv, reader, "/messages/replay", {
      text: goal, idempotencyKey: "delegation-replay", delegation,
    })
    expect(recovered.status).toBe(200)
    expect(await recovered.json()).toMatchObject({
      replayed: true, turn: { id: turnID, state: "queued" },
      handle: { conversation: conv, turnID, state: "queued" },
      delegation: { schemaVersion: 1, version: 1 },
    })
    const after = await storageSnapshot(conv, turnID)
    expect(after.state?.queue).toHaveLength(1)
    expect(after.state?.turns).toHaveLength(1)
  }, 15_000)

  it("preserves the issuer on authorized replay and denies a revoked caller without redispatch", async () => {
    const conv = conversation("replay-caller")
    const original = await defaultTenantKey(env, [...allCaps], "original caller")
    const other = await defaultTenantKey(env, [...allCaps], "other caller")
    const input = { conversation: conv, text: goal, idempotencyKey: "caller-replay", delegation }
    const accepted = toolValue(await mcpTool(original, "submit", input))
    const turnID = (accepted.turn as { id: string }).id
    expect(toolValue(await mcpTool(other, "submit", input))).toMatchObject({
      replayed: true, duplicate: true, turn: { id: turnID },
    })

    await (env.TENANCY as D1Database).prepare(
      "UPDATE api_keys SET revoked_at = ?1, revoked_by = ?2 WHERE id = ?3",
    ).bind(Date.now(), "test", other.split("_")[2]).run()
    const revoked = await mcpTool(other, "submit", input)
    expect(revoked.kind).toBe("error")
    expect(toolText(revoked)).toContain("revoked")
    const snapshot = await storageSnapshot(conv, turnID)
    expect(snapshot.state?.queue).toHaveLength(1)
    expect(snapshot.state?.turns).toHaveLength(1)
    expect(snapshot.events.filter(event => event.type === "issued")).toMatchObject([
      { actor: { kind: "api_key", id: original.split("_")[2] } },
    ])
  }, 15_000)

  it("rejects repository, budget and host-path fields and never creates repository or reservation work", async () => {
    const conv = conversation("no-repo")
    const token = await defaultTenantKey(env)
    const repoGoal = "Checkout https://github.com/example/private and push a PR"
    const body = {
      text: repoGoal, idempotencyKey: "no-repo-1",
      delegation: { ...delegation, goal: repoGoal },
    }
    const reply = toolValue(await mcpTool(token, "submit", { conversation: conv, ...body }))
    const turnID = (reply.turn as { id: string }).id
    expect(reply).toMatchObject({ handle: { workspace: { reference: null, status: "not_provisioned" } } })
    const snapshot = await storageSnapshot(conv, turnID)
    expect(snapshot.state?.workspaceRepository).toBeUndefined()
    expect(snapshot.state?.budgetReservation).toBeUndefined()
    expect(snapshot.state?.sessionID).toBeUndefined()
    expect(Object.keys(snapshot.record?.envelope as Record<string, unknown>).sort()).toEqual([
      "acceptanceCriteria", "constraints", "context", "goal", "policy", "version", "workspace",
    ])
    expect(JSON.stringify(snapshot.state)).not.toContain("workspaceRepository")

    for (const field of ["repository", "github", "baseBranch"]) {
      const invalidConv = conversation("invalid-" + field)
      const invalid = await post(invalidConv, token, "/messages", {
        text: goal, idempotencyKey: "invalid-" + field,
        delegation: { ...delegation, [field]: { name: "example/repo" } },
      })
      expect(invalid.status).toBe(400)
      expect(await invalid.json()).toMatchObject({ error: "invalid_delegation" })
      const mcpInvalid = await mcpTool(token, "submit", {
        conversation: invalidConv, text: goal, idempotencyKey: "invalid-mcp-" + field,
        delegation: { ...delegation, [field]: { name: "example/repo" } },
      })
      expect(mcpInvalid.kind === "error" || mcpInvalid.result.isError === true).toBe(true)
    }
    const versionConv = conversation("version")
    const version = await post(versionConv, token, "/messages", {
      text: goal, idempotencyKey: "version-2", delegation: { ...delegation, version: 2 },
    })
    expect(version.status).toBe(400)
    expect(await version.json()).toMatchObject({ error: "unsupported_delegation_version" })
    const legacyConv = conversation("legacy")
    const legacy = toolValue(await mcpTool(token, "submit", {
      conversation: legacyConv, text: "legacy work", idempotencyKey: "legacy-1", replaceQueue: true,
      workOrder: { context: "legacy context" },
    }))
    expect(legacy).toMatchObject({ ok: true, queued: true, turn: { workOrder: { goal: "legacy work", context: "legacy context" } } })
    expect(legacy).not.toHaveProperty("handle")
    expect(legacy).not.toHaveProperty("delegation")
    const legacySnapshot = await storageSnapshot(legacyConv, (legacy.turn as { id: string }).id)
    expect(legacySnapshot.record).toBeUndefined()
  }, 15_000)

  it("reflects an existing scoped workspace binding in the immediate handle", async () => {
    const conv = conversation("workspace-binding")
    const token = await defaultTenantKey(env)
    const binding = { bindingID: "00000000-0000-4000-8000-000000000001", status: "bound" }
    await patchState(conv, state => { state.workspaceRepository = binding })
    const reply = toolValue(await mcpTool(token, "submit", {
      conversation: conv, text: goal, idempotencyKey: "binding-1", delegation,
    }))
    const turnID = (reply.turn as { id: string }).id
    expect(reply).toMatchObject({ handle: { workspace: { status: "bound", reference: binding.bindingID } } })
    const status = await http(conv, token, `/turns/${turnID}`)
    expect(status.status).toBe(200)
    expect(await status.json()).toMatchObject({
      handle: { workspace: { status: "bound", reference: binding.bindingID } },
    })
  }, 15_000)

  it("refuses non-queue, replacement and workOrder conflicts through HTTP and MCP", async () => {
    const token = await defaultTenantKey(env)
    const conv = conversation("route-refusals")
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ text: goal, idempotencyKey: "refuse-1", delegation, delivery: "steer" }, "delegation_delivery_unsupported"],
      [{ text: goal, idempotencyKey: "refuse-2", delegation, replaceQueue: true }, "delegation_delivery_unsupported"],
      [{ text: goal, idempotencyKey: "refuse-3", delegation, workOrder: { context: "legacy" } }, "delegation_work_order_conflict"],
    ]
    for (const [body, code] of cases) {
      const httpReply = await post(conv, token, "/messages", body)
      expect(httpReply.status).toBe(400)
      expect(await httpReply.json()).toEqual({ error: code })
      const mcpReply = await mcpTool(token, "submit", { conversation: conv, ...body })
      expect(toolText(mcpReply)).toContain("400 " + code)
    }
    const legacyPermission = await post(conv, token, "/permissions/perm-1", {
      decision: "once", idempotencyKey: "not-supported-here",
    })
    expect(legacyPermission.status).toBe(400)
    expect(await legacyPermission.json()).toEqual({ error: "idempotencyKey is not supported on the permissions route" })
    const snapshot = await storageSnapshot(conv, "turn_missing")
    expect(snapshot.state?.queue ?? []).toEqual([])
    expect(snapshot.state?.turns ?? []).toEqual([])
  }, 15_000)
})

describe("cross-surface questions and answers", () => {
  it("answers once across HTTP and MCP, replays an own ack, rejects other winners and redacts secret metadata", async () => {
    const conv = conversation("answers")
    const tokenA = await defaultTenantKey(env, [...allCaps], "answer key A")
    const tokenB = await defaultTenantKey(env, [...allCaps], "answer key B")
    const keyB = tokenB.split("_")[2]
    const submit = toolValue(await mcpTool(tokenA, "submit", {
      conversation: conv, text: goal, idempotencyKey: "answer-turn", delegation,
    }))
    const turnID = (submit.turn as { id: string }).id
    const replies = await installRuntime(conv, turnID)

    await evictDurableObject(env.CONVERSATION.getByName(conv))
    await bindRuntime(conv, { replyEffects: replies })
    expect((await answerStorage(conv)).pending).toEqual({ "perm-1": "ses_q" })
    const retained = await http(conv, tokenB, `/turns/${turnID}`)
    expect(await retained.json()).toMatchObject({ turn: { id: turnID }, handle: { turnID, conversation: conv } })
    const questions = toolValue(await mcpTool(tokenB, "questions", { conversation: conv }))
    const list = questions.questions as Array<Record<string, unknown>>
    expect(list).toContainEqual(expect.objectContaining({ id: "perm-1", kind: "permission" }))
    const redacted = list.find(question => question.id === "form-secret")
    expect(redacted).toMatchObject({ kind: "question", fields: [], options: [] })
    const questionsText = JSON.stringify(questions)
    expect(questionsText).not.toContain("secret:provider")
    expect(questionsText).not.toContain("Fixture secret key")
    expect(questionsText).not.toContain("private field description")
    expect(questionsText).not.toContain("never-in-view")

    const first = await post(conv, tokenB, "/questions/perm-1", {
      decision: "once", turnID, idempotencyKey: "answer-http-1",
    })
    expect(first.status).toBe(200)
    const firstBody = await first.json() as { ok: boolean; accepted: boolean; replayed: boolean; answer: { digest: string; receiptID: string; disposition: string } }
    expect(firstBody).toMatchObject({
      ok: true, accepted: true, replayed: false,
      answer: { disposition: "accepted", requestID: "perm-1" },
    })
    expect(first.headers.get("x-aboiteau-answer-ack")).toBe(firstBody.answer.digest)
    expect(replies).toHaveLength(1)
    const acceptedStorage = await answerStorage(conv)
    expect(acceptedStorage.receipts).toHaveLength(1)
    await evictDurableObject(env.CONVERSATION.getByName(conv))
    await bindRuntime(conv, { replyEffects: replies })
    expect(await answerStorage(conv)).toEqual(acceptedStorage)
    const otherWinner = await mcpTool(tokenA, "answer", { conversation: conv, questionID: "perm-1", turn: turnID, decision: "once", idempotencyKey: "answer-other" })
    expect(toolText(otherWinner)).toContain("409 not_pending")
    const sameTokenOtherActor = await mcpTool(tokenA, "answer", { conversation: conv, questionID: "perm-1", turn: turnID, decision: "once", idempotencyKey: "answer-http-1" })
    expect(toolText(sameTokenOtherActor)).toContain("409 idempotency_conflict")
    expect(replies).toHaveLength(1)
    const retry = toolValue(await mcpTool(tokenB, "answer", { conversation: conv, questionID: "perm-1", turn: turnID, decision: "once", idempotencyKey: "answer-http-1" }))
    expect(retry).toMatchObject({
      ok: true, accepted: true, replayed: true,
      answer: { digest: firstBody.answer.digest, receiptID: firstBody.answer.receiptID, disposition: "replayed" },
    })
    expect(replies).toHaveLength(1)
    expect((await answerStorage(conv)).receiptRecords).toEqual(acceptedStorage.receiptRecords)

    const changedBody = await mcpTool(tokenB, "answer", {
      conversation: conv, questionID: "perm-1", turn: turnID, decision: "reject", message: "changed after acceptance", idempotencyKey: "answer-http-1",
    })
    expect(toolText(changedBody)).toContain("409 idempotency_conflict")
    expect(replies).toHaveLength(1)

    const reader = await defaultTenantKey(env, ["conversations:read"], "answer reader")
    const deniedCapability = await mcpTool(reader, "answer", {
      conversation: conv, questionID: "perm-1", turn: turnID, decision: "once",
    })
    expect(toolText(deniedCapability)).toContain("insufficient_capability")
    const foreignTenant = await issueTestTenantKey(env, tenantKeyScope("other-tenant", "other-agent"), [...allCaps], "foreign")
    const deniedScope = await mcpTool(foreignTenant, "answer", {
      conversation: conv, questionID: "perm-1", turn: turnID, decision: "once",
    })
    expect(toolText(deniedScope)).toContain("conversation_scope_denied")
    expect(replies).toHaveLength(1)

    await patchState(conv, state => { state.pending = { "perm-1": "ses_q" } })
    const foreignTurn = await mcpTool(tokenA, "answer", {
      conversation: conv, questionID: "perm-1", turn: "turn_other", decision: "once",
    })
    expect(toolText(foreignTurn)).toContain("409 foreign_turn")
    await patchState(conv, state => { delete state.sessionID })
    const stale = await post(conv, tokenB, "/questions/perm-1", { decision: "once", turnID })
    expect(stale.status).toBe(409)
    expect(await stale.json()).toEqual({ error: "stale" })
    expect(replies).toHaveLength(1)

    // A keyed retry still replays its stored ack after session close/reset.
    const replayAfterReset = await post(conv, tokenB, "/questions/perm-1", {
      decision: "once", turnID, idempotencyKey: "answer-http-1",
    })
    expect(replayAfterReset.status).toBe(200)
    expect(await replayAfterReset.json()).toMatchObject({
      ok: true, accepted: true, replayed: true,
      answer: { digest: firstBody.answer.digest, disposition: "replayed" },
    })
    expect(replayAfterReset.headers.get("x-aboiteau-answer-ack")).toBe(firstBody.answer.digest)
    expect(replies).toHaveLength(1)

    const snapshot = await storageSnapshot(conv, turnID)
    expect(snapshot.events).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: "question_answered",
        actor: expect.objectContaining({ kind: "api_key", id: keyB, route: "http" }),
        decision: expect.objectContaining({ requestID: "perm-1", outcome: "accepted", receiptID: firstBody.answer.receiptID }),
      }),
    ]))
    expect(JSON.stringify(snapshot.events)).not.toContain("echo")
  }, 15_000)

  it("serializes concurrent identical keyed answers into one accept and one replay ack", async () => {
    const conv = conversation("answer-concurrency")
    const token = await defaultTenantKey(env, [...allCaps], "concurrency answer key")
    const submit = toolValue(await mcpTool(token, "submit", {
      conversation: conv, text: goal, idempotencyKey: "concurrency-turn", delegation,
    }))
    const turnID = (submit.turn as { id: string }).id
    const entered = deferred()
    const release = deferred()
    const replies = await installRuntime(conv, turnID, {
      replyGate: { entered: () => entered.resolve(), release: release.promise },
    })
    const readPost = async (body: unknown) => {
      const response = await post(conv, token, "/questions/perm-1", body)
      return {
        status: response.status,
        ack: response.headers.get("x-aboiteau-answer-ack"),
        body: await response.json() as { answer: { digest: string } },
      }
    }
    const body = { decision: "once", turnID, idempotencyKey: "concurrent-answer-1" }
    const firstPromise = readPost(body)
    await entered.promise
    const secondPromise = readPost(body)
    await new Promise(resolve => setTimeout(resolve, 20))
    release.resolve()
    const [first, second] = await Promise.all([firstPromise, secondPromise])
    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    expect(first.body).toMatchObject({
      ok: true, accepted: true, replayed: false,
      answer: { disposition: "accepted" },
    })
    expect(second.body).toMatchObject({
      ok: true, accepted: true, replayed: true,
      answer: { disposition: "replayed", digest: first.body.answer.digest },
    })
    expect(first.ack).toBe(first.body.answer.digest)
    expect(second.ack).toBe(first.body.answer.digest)
    expect(replies).toHaveLength(1)
    expect(await answerStorage(conv)).toMatchObject({ receipts: [expect.stringMatching(/^answerReceipt:/)] })
  }, 15_000)

  it.each(["put", "list"] as const)("returns typed 503 when keyed ack persistence fails after acceptance (%s)", async (mode) => {
    const conv = conversation("answer-receipt-fault-" + mode)
    const token = await defaultTenantKey(env, [...allCaps], "fault answer key " + mode)
    const submit = toolValue(await mcpTool(token, "submit", {
      conversation: conv, text: goal, idempotencyKey: "fault-turn-" + mode, delegation,
    }))
    const turnID = (submit.turn as { id: string }).id
    const replies = await installRuntime(conv, turnID, {
      storageFault: { on: mode, prefix: "answerReceipt:" },
    })
    const body = { decision: "once", turnID, idempotencyKey: "fault-answer-1" }
    const first = await post(conv, token, "/questions/perm-1", body)
    expect(first.status).toBe(503)
    expect(await first.json()).toEqual({ ok: false, error: "answer_ack_pending" })
    expect(first.headers.get("x-aboiteau-answer-ack")).toBeNull()
    expect(replies).toHaveLength(1)
    expect(await answerStorage(conv)).toMatchObject({
      receipts: [], intents: [expect.stringMatching(/^answerIntent:/)],
    })
    const retry = await post(conv, token, "/questions/perm-1", body)
    expect(retry.status).toBe(503)
    expect(await retry.json()).toEqual({ ok: false, error: "answer_ack_pending" })
    expect(retry.headers.get("x-aboiteau-answer-ack")).toBeNull()
    expect(replies).toHaveLength(1)
  }, 15_000)

  it("returns 503 permission_dispatch_unknown without minting a keyed accepted ack", async () => {
    const conv = conversation("ambiguous-answer")
    const token = await defaultTenantKey(env, [...allCaps], "ambiguous answer key")
    const submit = toolValue(await mcpTool(token, "submit", {
      conversation: conv, text: goal, idempotencyKey: "ambiguous-answer-turn", delegation,
    }))
    const turnID = (submit.turn as { id: string }).id
    const replies = await installRuntime(conv, turnID, { failReply: true })
    const first = await post(conv, token, "/questions/perm-1", {
      decision: "once", turnID, idempotencyKey: "ambiguous-answer-1",
    })
    expect(first.status).toBe(503)
    expect(await first.json()).toEqual({ error: "permission_dispatch_unknown" })
    expect(first.headers.get("x-aboiteau-answer-ack")).toBeNull()
    const retry = await mcpTool(token, "answer", {
      conversation: conv, questionID: "perm-1", turn: turnID, decision: "once", idempotencyKey: "ambiguous-answer-1",
    })
    expect(toolText(retry)).toContain("503 permission_dispatch_unknown")
    expect(await answerStorage(conv)).toEqual({ receipts: [], receiptRecords: [], intents: [], pending: { "perm-1": "ses_q" } })
    expect(replies).toHaveLength(0)
  }, 15_000)

  it("reflects cancellation on another client and keeps unknown accounting honest", async () => {
    const conv = conversation("cancel")
    const tokenA = await defaultTenantKey(env, [...allCaps], "cancel key A")
    const tokenB = await defaultTenantKey(env, [...allCaps], "cancel key B")
    const keyB = tokenB.split("_")[2]
    const submit = toolValue(await mcpTool(tokenA, "submit", {
      conversation: conv, text: goal, idempotencyKey: "cancel-turn", delegation,
    }))
    const turnID = (submit.turn as { id: string }).id
    const cancelled = toolValue(await mcpTool(tokenB, "cancel", { conversation: conv, turn: turnID }))
    expect(cancelled).toMatchObject({
      ok: true, cancellation: { requested: true, queuedCleared: true, observedStop: false, settled: true },
    })
    const status = await http(conv, tokenA, `/turns/${turnID}`)
    expect(status.status).toBe(200)
    const body = await status.json() as { turn: { state: string; cancellation: Record<string, boolean> }; handle: Record<string, unknown> }
    expect(body.turn).toMatchObject({
      state: "cancelled", cancellation: { requested: true, observedStop: false, settled: true },
    })
    expect(body.handle).toMatchObject({
      state: "cancelled", lifecycle: { terminal: true },
      nextAction: { action: "read", mcpTool: "read" },
    })
    const mcpStatus = toolValue(await mcpTool(tokenA, "status", { conversation: conv, turn: turnID }))
    expect(mcpStatus).toMatchObject({ turn: { id: turnID, state: "cancelled" }, handle: { turnID, state: "cancelled" } })
    const snapshot = await storageSnapshot(conv, turnID)
    expect(snapshot.state?.queue).toEqual([])
    expect(snapshot.events).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: "cancel_requested",
        actor: expect.objectContaining({ id: keyB, route: "mcp" }),
        decision: { kind: "cancel", outcome: "requested" },
      }),
    ]))

    const unknownConv = conversation("unknown-usage")
    const unknownSubmit = toolValue(await mcpTool(tokenA, "submit", {
      conversation: unknownConv, text: goal, idempotencyKey: "unknown-turn", delegation,
    }))
    const unknownID = (unknownSubmit.turn as { id: string }).id
    await runInDurableObject(env.CONVERSATION.getByName(unknownConv), async (_instance, runtime) => {
      await new ConversationStore(runtime.storage).transitionTurn(unknownID, { state: "unknown" })
    })
    const unknownStatus = await http(unknownConv, tokenA, `/turns/${unknownID}`)
    expect(unknownStatus.status).toBe(200)
    expect(await unknownStatus.json()).toMatchObject({
      turn: { state: "unknown", accounting: { state: "unknown" } },
      handle: { state: "unknown", blocker: "outcome_unknown" },
    })
  }, 15_000)
})

describe("retention, revocation and host parity", () => {
  it("exposes bounded retention, returns typed expired/unknown handles and refuses revoked keys without leaking turn ids", async () => {
    const conv = conversation("retention")
    const token = await defaultTenantKey(env)
    const keyID = token.split("_")[2]
    const submit = toolValue(await mcpTool(token, "submit", {
      conversation: conv, text: goal, idempotencyKey: "retention-1", delegation,
    }))
    const turnID = (submit.turn as { id: string }).id
    const handle = submit.handle as { retention: { expiresAt: string; keyWindowExpiresAt: string }; delegation: { issuedAt: string } }
    const issued = Date.parse(handle.delegation.issuedAt)
    expect(Date.parse(handle.retention.expiresAt)).toBe(issued + 72 * 60 * 60 * 1000)
    expect(Date.parse(handle.retention.keyWindowExpiresAt)).toBe(issued + 7 * 24 * 60 * 60 * 1000)
    await runInDurableObject(env.CONVERSATION.getByName(conv), (_instance, runtime) =>
      new ConversationStore(runtime.storage).transitionTurn(turnID, { state: "completed", finishedAt: Date.now() }))
    const terminalStatus = await http(conv, token, `/turns/${turnID}`)
    expect(await terminalStatus.json()).toMatchObject({
      handle: { state: "completed", nextAction: {
        action: "read", mcpTool: "read",
        path: `/api/conversations/${encodeURIComponent(conv)}/turns/${turnID}/reply`,
      } },
    })

    await patchState(conv, state => {
      state.turns = []
      state.turnKeys = {}
      state.queue = []
      delete state.turnID
    })
    const expired = await http(conv, token, `/turns/${turnID}`)
    expect(expired.status).toBe(410)
    expect(await expired.json()).toEqual({ ok: false, error: "handle_expired" })
    const expiredMcp = await mcpTool(token, "status", { conversation: conv, turn: turnID })
    expect(toolText(expiredMcp)).toContain("410 handle_expired")
    expect(toolText(expiredMcp)).not.toContain("delegationRecord")
    const expiredReply = await http(conv, token, `/turns/${turnID}/reply`)
    expect(expiredReply.status).toBe(410)
    expect(await expiredReply.json()).toEqual({ ok: false, error: "handle_expired" })
    const unknown = await http(conv, token, "/turns/turn_missing")
    expect(unknown.status).toBe(404)
    expect(await unknown.json()).toEqual({ error: "unknown_turn" })
    const pruning = await runInDurableObject(env.CONVERSATION.getByName(conv), async (_instance, runtime) => {
      const stored = await runtime.storage.get<{ expiresAt: number }>("delegationRecord:" + turnID)
      if (!stored) throw new Error("missing delegation record")
      const eventsBefore = await runtime.storage.list({ prefix: "delegationEvent:" + turnID + ":" })
      const removed = await pruneExpiredDelegationRecords(runtime.storage, stored.expiresAt)
      const recordAfter = await runtime.storage.get("delegationRecord:" + turnID)
      const eventsAfter = await runtime.storage.list({ prefix: "delegationEvent:" + turnID + ":" })
      return { eventsBefore: eventsBefore.size, removed, recordAfter, eventsAfter: eventsAfter.size }
    })
    expect(pruning).toEqual({ eventsBefore: 1, removed: 1, recordAfter: undefined, eventsAfter: 0 })
    const pruned = await http(conv, token, `/turns/${turnID}`)
    expect(pruned.status).toBe(404)
    expect(await pruned.json()).toEqual({ error: "unknown_turn" })
    const prunedReply = await http(conv, token, `/turns/${turnID}/reply`)
    expect(prunedReply.status).toBe(404)
    expect(await prunedReply.json()).toEqual({ error: "unknown_turn" })

    const revokedConv = conversation("revoked")
    const issuedTurn = toolValue(await mcpTool(token, "submit", {
      conversation: revokedConv, text: goal, idempotencyKey: "revoked-1", delegation,
    }))
    const revokedTurnID = (issuedTurn.turn as { id: string }).id
    await (env.TENANCY as unknown as D1Database).prepare("UPDATE api_keys SET revoked_at = ?1, revoked_by = ?2 WHERE id = ?3")
      .bind(Date.now(), "test", keyID).run()
    for (const response of [
      await mcpRoute(rpc({
        jsonrpc: "2.0", id: 2, method: "tools/call",
        params: { name: "status", arguments: { conversation: revokedConv, turn: revokedTurnID } },
      }, token), runtime(), ctx) as Response,
      await http(revokedConv, token, `/turns/${revokedTurnID}`),
    ]) {
      expect(response.status).toBe(401)
      const refusal = await response.json()
      expect(refusal).toMatchObject({ code: "revoked" })
      expect(JSON.stringify(refusal)).not.toContain(revokedTurnID)
    }
  }, 15_000)

  it.each(["reset", "delete"] as const)("removes delegation records, events and answer receipts on %s", async (action) => {
    const conv = conversation("clear-" + action)
    const token = await defaultTenantKey(env, [...allCaps], "clear key " + action)
    const submit = toolValue(await mcpTool(token, "submit", {
      conversation: conv, text: goal, idempotencyKey: "clear-" + action, delegation,
    }))
    const turnID = (submit.turn as { id: string }).id
    const result = await runInDurableObject(env.CONVERSATION.getByName(conv), async (instance, runtime) => {
      const state = await runtime.storage.get<Record<string, unknown>>("state") ?? {}
      const turns = Array.isArray(state.turns)
        ? state.turns.map(turn => typeof turn === "object" && turn ? { ...(turn as object), state: "completed", finishedAt: Date.now() } : turn)
        : []
      await runtime.storage.put("state", { ...state, phase: "idle", queue: [], turnID: undefined, turnKeys: {}, turns })
      await recordAnswerReceipt(runtime.storage, {
        scope: conv, requestID: "perm-1", turnID, sessionID: "ses_q",
        idempotencyKey: "clear-ack", requestDigest: "digest",
        actor: { kind: "api_key", id: "key", route: "http" }, now: Date.now(),
      })
      const counts = async () => ({
        records: (await runtime.storage.list({ prefix: "delegationRecord:" })).size,
        events: (await runtime.storage.list({ prefix: "delegationEvent:" })).size,
        receipts: (await runtime.storage.list({ prefix: "answerReceipt:" })).size,
      })
      const before = await counts()
      const cleanup = await instance.fetch(new Request(`https://conversation/${action}`, {
        method: action === "reset" ? "POST" : "DELETE",
      }))
      return { status: cleanup.status, before, after: await counts(), exported: await exportDelegationLedger(runtime.storage) }
    })
    expect(result.status).toBe(200)
    expect(result.before).toEqual({ records: 1, events: 1, receipts: 1 })
    expect(result.after).toEqual({ records: 0, events: 0, receipts: 0 })
    expect(result.exported).toEqual({ records: [], events: [] })
    const status = await http(conv, token, `/turns/${turnID}`)
    expect(status.status).toBe(404)
    expect(await status.json()).toEqual({ error: "unknown_turn" })
    const reply = await http(conv, token, `/turns/${turnID}/reply`)
    expect(reply.status).toBe(404)
    expect(await reply.json()).toEqual({ error: "unknown_turn" })
  }, 15_000)

  it("runs the same delegation, handle and answer semantics across HTTP and MCP", async () => {
    const token = await defaultTenantKey(env)
    const surfaces = ["http", "mcp"] as const
    for (const surface of surfaces) {
      const conv = conversation("parity-" + surface)
      const input = { text: goal, idempotencyKey: "parity-1", delegation }
      let normalized: { status: number; value: Record<string, unknown> }
      if (surface === "http") {
        const accepted = await post(conv, token, "/messages", input)
        normalized = { status: accepted.status, value: await accepted.json() as Record<string, unknown> }
      } else {
        const value = toolValue(await mcpTool(token, "submit", { conversation: conv, ...input }))
        normalized = { status: value.queued ? 202 : 500, value }
      }
      expect(normalized.status).toBe(202)
      expect(normalized.value).toMatchObject({
        ok: true, queued: true, replayed: false,
        turn: { state: "queued" },
        handle: { conversation: conv, state: "queued", workspace: { requestedClass: "disposable", status: "not_provisioned" } },
        delegation: { schemaVersion: 1, version: 1, authority: { directorClaim: "not_claimed" } },
      })
      const turnID = (normalized.value.turn as { id: string }).id
      let replayValue: Record<string, unknown>
      if (surface === "http") {
        replayValue = await (await post(conv, token, "/messages", input)).json() as Record<string, unknown>
      } else {
        replayValue = toolValue(await mcpTool(token, "submit", { conversation: conv, ...input }))
      }
      expect(replayValue).toMatchObject({ replayed: true, turn: { id: turnID, state: "queued" }, handle: { turnID } })
      const conflictBody = { ...input, delegation: { ...delegation, constraints: ["parity changed"] } }
      if (surface === "http") {
        const conflict = await post(conv, token, "/messages", conflictBody)
        expect(conflict.status).toBe(409)
        expect(await conflict.json()).toMatchObject({ error: "idempotency_conflict" })
        const missing = await post(conv, token, "/messages", { text: goal, delegation })
        expect(missing.status).toBe(400)
        expect(await missing.json()).toMatchObject({ error: "delegation_idempotency_key_required" })
      } else {
        expect(toolText(await mcpTool(token, "submit", { conversation: conv, ...conflictBody }))).toContain("409 idempotency_conflict")
        expect(toolText(await mcpTool(token, "submit", { conversation: conv, text: goal, delegation }))).toContain("400 delegation_idempotency_key_required")
      }
    }
  }, 15_000)
})
