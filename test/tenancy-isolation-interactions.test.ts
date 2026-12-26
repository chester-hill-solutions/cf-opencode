import { env, runInDurableObject } from "cloudflare:test"
import { beforeEach, describe, expect, it } from "vitest"
import { agentSettingsName } from "../src/vault"
import { API_KEY_SSE_MAX_LIFETIME_MS, API_KEY_SSE_REVALIDATE_INTERVAL_MS } from "../src/api-key-sse"
import {
  A1, B1, CHANNEL_A1, CHANNEL_B1, FULL_CAPABILITIES, TENANT_A, agentScope,
  bearer, callWorker, conversation, conversationPath, conversationSpy,
  faultyTenancy, issueKey, keyID, prepareIsolationMatrix, tenantScope, type ConversationCall,
} from "./helpers/isolation-matrix"

const KEY_A1 = conversation(A1, `${CHANNEL_A1}:hold`)
const KEY_B1 = conversation(B1, `${CHANNEL_B1}:hold`)

beforeEach(async () => {
  await prepareIsolationMatrix()
})

async function seedHoldAndState(key: string): Promise<void> {
  const settings = env.SETTINGS.getByName(agentSettingsName(A1))
  expect((await settings.fetch("https://settings/put", {
    method: "POST", body: JSON.stringify({ dailyBudgetUSD: 5 }),
  })).status).toBe(200)
  const reserve = await settings.fetch("https://settings/usage/reserve", {
    method: "POST", body: JSON.stringify({ conversationID: "conv-hold-1", reservationID: "res-hold-1", costUSD: 0.25 }),
  })
  expect(reserve.status, await reserve.clone().text()).toBe(200)
  await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, state) => {
    await state.storage.put("state", {
      seen: ["running-marker"], pending: {}, phase: "running", sessionID: "ses_running",
      budgetReservation: { reservationID: "res-hold-1", date: new Date().toISOString().slice(0, 10), dispatched: true },
    })
  })
}

async function readBounded(reader: ReadableStreamDefaultReader<Uint8Array>, predicate: (text: string) => boolean, timeoutMs = 4_000) {
  const decoder = new TextDecoder()
  let text = ""
  let done = false
  const deadline = Date.now() + timeoutMs
  let pending = reader.read()
  while (Date.now() < deadline) {
    const step = await Promise.race([
      pending.then(result => ({ kind: "read" as const, result })),
      new Promise<{ kind: "timeout" }>(resolve => setTimeout(() => resolve({ kind: "timeout" }), 250)),
    ])
    if (step.kind === "timeout") {
      if (predicate(text)) break
      continue
    }
    if (step.result.value) text += decoder.decode(step.result.value)
    if (step.result.done) { done = true; break }
    if (predicate(text)) break
    pending = reader.read()
  }
  return { text, done }
}

describe("R1-9 interactions and revocation", () => {
  it("denies cross-tenant answer, deny, cancel, steer, interrupt, clear and delete before the conversation DO", async () => {
    const calls: ConversationCall[] = []
    const spy = { CONVERSATION: conversationSpy(calls) }
    const tenantA = await issueKey(tenantScope(TENANT_A), FULL_CAPABILITIES)
    const tenantB = await issueKey(tenantScope("iso-b"), FULL_CAPABILITIES)
    const interactions: Array<{ suffix: string; method: string; body?: unknown }> = [
      { suffix: "questions/q1", method: "POST", body: { turnID: "turn_1", decision: "once" } },
      { suffix: "permissions/p1", method: "POST", body: { decision: "reject" } },
      { suffix: "turns/turn_1/cancel", method: "POST", body: {} },
      { suffix: "messages", method: "POST", body: { text: "steer", delivery: "steer" } },
      { suffix: "messages", method: "POST", body: { text: "interrupt", delivery: "interrupt", replaceQueue: true } },
      { suffix: "messages", method: "POST", body: { text: "queued" } },
      { suffix: "", method: "DELETE" },
    ]
    for (const interaction of interactions) {
      const response = await callWorker(
        conversationPath(KEY_B1, interaction.suffix),
        bearer(tenantA, interaction.method, interaction.body),
        spy,
      )
      expect(response.status).toBe(403)
      expect(await response.json()).toMatchObject({ code: "conversation_scope_denied" })
    }
    expect(calls).toHaveLength(0)

    for (const interaction of interactions) {
      const response = await callWorker(
        conversationPath(KEY_A1, interaction.suffix),
        bearer(tenantA, interaction.method, interaction.body),
        spy,
      )
      expect(response.status).toBe(200)
    }
    expect(calls.map(call => `${call.method} ${call.path}`)).toEqual([
      "POST /questions/q1",
      "POST /permission",
      "POST /turns/turn_1/cancel",
      "POST /message",
      "POST /message",
      "POST /message",
      "DELETE /delete",
    ])
    expect(calls.every(call => call.key === KEY_A1)).toBe(true)
    expect((await callWorker(conversationPath(KEY_B1), bearer(tenantB, "DELETE"), spy)).status).toBe(200)
  })

  it("blocks new work, further interactions, reads and listings immediately on revocation while the hold stays truthful", async () => {
    await seedHoldAndState(KEY_A1)
    const calls: ConversationCall[] = []
    const spy = { CONVERSATION: conversationSpy(calls) }
    const token = await issueKey(agentScope(A1), FULL_CAPABILITIES)
    const kid = keyID(token)
    const path = conversationPath(KEY_A1)

    const revoked = await callWorker(`/api/tenants/${TENANT_A}/keys/${kid}/revoke`, bearer("test-token", "POST", {}))
    expect(revoked.status).toBe(200)

    const attempts: Array<[string, RequestInit]> = [
      [path, bearer(token)],
      [`${path}/context`, bearer(token)],
      [`${path}/turns`, bearer(token)],
      [`${path}/turns/turn_1`, bearer(token)],
      [`${path}/turns/turn_1/reply`, bearer(token)],
      [`${path}/questions`, bearer(token)],
      [`${path}/events`, { ...bearer(token), headers: { ...bearer(token).headers, "last-event-id": "9" } }],
      [`${path}/messages`, bearer(token, "POST", { text: "new", delivery: "queue" })],
      [`${path}/messages`, bearer(token, "POST", { text: "steer", delivery: "steer" })],
      [`${path}/messages`, bearer(token, "POST", { text: "stop", delivery: "interrupt", replaceQueue: true })],
      [`${path}/turns/turn_1/cancel`, bearer(token, "POST", {})],
      [`${path}/questions/q1`, bearer(token, "POST", { turnID: "turn_1", decision: "once" })],
      [`${path}/permissions/p1`, bearer(token, "POST", { decision: "reject" })],
      [path, bearer(token, "DELETE")],
      ["/api/usage", bearer(token)],
      ["/api/agent/preferences", bearer(token)],
      ["/api/conversations", bearer(token)],
    ]
    for (const [attemptPath, init] of attempts) {
      const response = await callWorker(attemptPath, init, spy)
      expect(response.status).toBe(401)
      expect(await response.json()).toMatchObject({ code: "revoked" })
    }
    expect(calls).toHaveLength(0)

    const settingsHandle = env.SETTINGS.getByName(agentSettingsName(A1))
    const usage = await settingsHandle.fetch("https://settings/usage/today")
    expect(usage.status).toBe(200)
    expect(await usage.json()).toMatchObject({ reservedUSD: 0.25 })
    const budget = await settingsHandle.fetch("https://settings/get")
    expect(await budget.json()).toMatchObject({ dailyBudgetUSD: 5 })
    const state = await runInDurableObject(env.CONVERSATION.getByName(KEY_A1), async (_instance, storage) =>
      storage.storage.get<{ phase?: string; budgetReservation?: { reservationID?: string } }>("state"))
    expect(state).toMatchObject({
      phase: "running",
      budgetReservation: { reservationID: "res-hold-1" },
    })
  })

  it("closes an open SSE stream with a bounded revocation error and leaks no post-revocation events", async () => {
    expect(API_KEY_SSE_REVALIDATE_INTERVAL_MS).toBeLessThanOrEqual(30_000)
    expect(API_KEY_SSE_MAX_LIFETIME_MS).toBeLessThanOrEqual(15 * 60_000)
    const token = await issueKey(agentScope(A1), ["conversations:read"])
    const kid = keyID(token)
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const upstream = new ReadableStream<Uint8Array>({
      start(value) { controller = value },
    })
    const calls: ConversationCall[] = []
    const spy = {
      CONVERSATION: conversationSpy(calls, () => new Response(upstream, {
        headers: { "content-type": "text/event-stream" },
      })),
    }
    const response = await callWorker(conversationPath(KEY_A1, "events"), {
      ...bearer(token), headers: { ...bearer(token).headers, accept: "text/event-stream" },
    }, spy)
    expect(response.status).toBe(200)
    const reader = response.body?.getReader()
    if (!reader) throw new Error("missing stream")
    controller.enqueue(new TextEncoder().encode("event: assistant\ndata: {\"text\":\"before\"}\n\n"))
    const first = await readBounded(reader, text => text.includes("before"), 1_500)
    expect(first.text).toContain("before")

    const revokedAt = Date.now()
    const revoked = await callWorker(`/api/tenants/${TENANT_A}/keys/${kid}/revoke`, bearer("test-token", "POST", {}))
    expect(revoked.status).toBe(200)

    const rest = await readBounded(reader, text => text.includes("api_key_revoked"), 4_000)
    expect(rest.text).toContain("api_key_revoked")
    expect(Date.now() - revokedAt).toBeLessThanOrEqual(3_000)
    // The upstream cancellation is terminal; a late event can no longer be delivered.
    try {
      controller.enqueue(new TextEncoder().encode("event: assistant\ndata: {\"text\":\"after-revocation-marker\"}\n\n"))
    } catch { /* stream already closed */ }
    const late = await readBounded(reader, () => false, 300)
    expect(rest.text + late.text).not.toContain("after-revocation-marker")
    await reader.cancel().catch(() => {})
  })

  it("closes SSE with an unavailable error when D1 fails during stream revalidation", async () => {
    const token = await issueKey(agentScope(A1), ["conversations:read"])
    let fail = false
    const flaky = faultyTenancy(sql => fail && sql.includes("FROM api_keys")) as unknown as D1Database
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const upstream = new ReadableStream<Uint8Array>({ start(value) { controller = value } })
    const spy = {
      TENANCY: flaky,
      CONVERSATION: conversationSpy([], () => new Response(upstream, {
        headers: { "content-type": "text/event-stream" },
      })),
    }
    const response = await callWorker(conversationPath(KEY_A1, "events"), {
      ...bearer(token), headers: { ...bearer(token).headers, accept: "text/event-stream" },
    }, spy)
    expect(response.status).toBe(200)
    const reader = response.body?.getReader()
    if (!reader) throw new Error("missing stream")
    controller.enqueue(new TextEncoder().encode("event: assistant\ndata: {\"text\":\"before-failure\"}\n\n"))
    expect((await readBounded(reader, text => text.includes("before-failure"), 1_500)).text).toContain("before-failure")
    const failedAt = Date.now()
    fail = true
    const rest = await readBounded(reader, text => text.includes("api_keys_unavailable"), 4_000)
    expect(rest.text).toContain("api_keys_unavailable")
    expect(Date.now() - failedAt).toBeLessThanOrEqual(3_000)
    try {
      controller.enqueue(new TextEncoder().encode("event: assistant\ndata: {\"text\":\"after-failure-marker\"}\n\n"))
    } catch { /* stream already closed */ }
    const late = await readBounded(reader, () => false, 300)
    expect(rest.text + late.text).not.toContain("after-failure-marker")
    await reader.cancel().catch(() => {})
  })
})
