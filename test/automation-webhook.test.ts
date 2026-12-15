import { beforeAll, beforeEach, expect, it, vi } from "vitest"
import { env, evictDurableObject, runInDurableObject, SELF } from "cloudflare:test"
// @ts-expect-error The test harness loads the production migration as text.
import migration from "../migrations/0002_auth_identity.sql?raw"
import { ensureSessionBinding } from "../src/auth-session"
import { browserWorkBoundary } from "../src/browser-work-scope"
import type { StoredAutomation } from "../src/conversation/automations"
import type { ConversationState } from "../src/conversation-state"
import type { ConversationAdmissions } from "../src/conversation/admissions"
import { webhookManagement } from "../src/automation-webhook-route"
import { verifiedAutomationScope } from "../src/conversation/webhook-delivery"
import { bytesToHex, sha256Hex } from "../src/control-auth"
import { ConversationStore } from "../src/state"
import { newTurn, TURN_RETENTION_COUNT, TURN_RETENTION_MS } from "../src/turns"
import { conversationKey } from "../src/tenancy"
import type { AutomationStatus, AutomationWebhook } from "../src/workspace-automation"
import { applyMigration } from "./helpers/tenancy-schema"
import { issueTestTenantKey, tenantKeyScope } from "./helpers/tenant-api-key"

const db = env.TENANCY as D1Database
const origin = "https://harness.test"
const agent = { tenantID: "mine", agentID: "personal" }
const user = "owner"
const credentials = { authorization: "Bearer test-token", "content-type": "application/json" }
const event = { event: "issue.updated", number: 18, password: "excluded" }
const config = { event: event.event, fields: ["number"], enabled: true }
type Created = { webhook: AutomationWebhook; secret: string }
let key: string
let url: string
let fence: { expectedRuleID: string; expectedRevision: number }

function api(method: string, body?: object) {
  return SELF.fetch(url, { method, body: JSON.stringify(body), headers: credentials })
}

async function status() {
  return (await api("GET")).json<AutomationStatus>()
}

function manage(change?: object, actor = user, scope = agent) {
  const request = new Request(url + "/webhook", { method: change ? "POST" : "GET",
    body: change && JSON.stringify({ ...fence, expectedWebhookVersion: null, ...change }) })
  return webhookManagement(request, env, scope, actor)
}

async function create() {
  const response = await manage({ ...config, action: "create" })
  expect(response.status).toBe(200)
  return response.json<Created>()
}

async function sign(secret: string, text: string) {
  const encoder = new TextEncoder()
  const material = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  return "sha256=" + bytesToHex(new Uint8Array(await crypto.subtle.sign("HMAC", material, encoder.encode(text))))
}

async function send(target: Created, id = "delivery-a", body = JSON.stringify(event), time = Date.now()) {
  const stamp = String(Math.floor(time / 1000))
  const signature = await sign(target.secret, stamp + "." + id + "." + body)
  return SELF.fetch(origin + target.webhook.path, { method: "POST", body, headers: {
    "content-type": "application/json", "x-aboiteau-delivery": id,
    "x-aboiteau-timestamp": stamp, "x-aboiteau-signature": signature,
  } })
}

beforeAll(async () => {
  await applyMigration(db, migration)
  await db.prepare(`INSERT INTO "user" (id,name,email,email_verified) VALUES ('owner','Owner','owner@example.test',1)`).run()
  await db.prepare(`INSERT INTO tenants (id,slack_team_id,name,created_at,owner_user_id) VALUES ('mine',NULL,'Mine',1,'owner')`).run()
  await db.prepare(`INSERT INTO agents (id,tenant_id,name,created_at) VALUES ('personal','mine','Original',1)`).run()
  const token = await issueTestTenantKey(env, tenantKeyScope("mine", "personal"), undefined, "automation webhook fixture")
  credentials.authorization = "Bearer " + token
})

beforeEach(async () => {
  key = conversationKey(agent, "webhook-" + crypto.randomUUID())
  url = origin + "/api/conversations/" + encodeURIComponent(key) + "/workspace/automation"
  await db.prepare("UPDATE agents SET created_at=1 WHERE id='personal'").run()
  await db.prepare(`UPDATE "user" SET email_verified=1 WHERE id='owner'`).run()
  const { scope } = await status()
  const saved = await api("PUT", { expectedRevision: null, expectedRuleID: null, expectedProfileID: scope?.profileID,
    expectedBindingID: null, task: "Review issue", localTime: "10:00", timeZone: "UTC", enabled: true, scheduleEnabled: false })
  expect(saved.status).toBe(200)
  const { rule } = await saved.json<AutomationStatus>()
  if (!rule) throw new Error("No saved rule")
  fence = { expectedRevision: rule.revision, expectedRuleID: rule.ruleID }
})

it("allows only the verified scoped owner to provision or read and never reveals the signing secret again", async () => {
  expect((await manage(undefined, "foreign")).status).toBe(403)
  expect((await manage(undefined, user, { ...agent, agentID: "other" })).status).toBe(403)
  expect((await SELF.fetch(url + "/webhook", { headers: credentials })).ok).toBe(false)
  for (const fields of [["token"], ["__proto__"], ["bad.name"], ["a", "a"]]) {
    expect((await manage({ action: "create", ...config, fields })).status).toBe(400)
  }
  const issued = await create()
  expect(issued.secret).toHaveLength(64)
  expect(issued.webhook.path).not.toContain(key)
  expect(await (await manage()).json()).toEqual({ webhook: issued.webhook })
  expect((await manage({ action: "create", ...config })).status).toBe(409)
  expect(JSON.stringify(await status())).not.toContain(issued.webhook.path)
  expect(JSON.stringify(await status())).not.toContain(issued.secret)
})

it("tests a mapping without dispatch and admits one turn through concurrent and replayed signed deliveries", async () => {
  const issued = await create()
  const preview = await manage({ action: "test", expectedWebhookVersion: issued.webhook.version, sample: event })
  expect(await preview.json()).toMatchObject({ preview: { matched: true, data: { number: 18 } } })
  expect((await status()).runs).toEqual([])
  const requests = await Promise.all([send(issued), send(issued)])
  expect(requests.map(response => response.status)).toEqual([202, 202])
  const replies = await Promise.all(requests.map(response => response.json<{ runID: string; replayed: boolean }>()))
  expect(replies[0]?.runID).toBe(replies[1]?.runID)
  expect(replies.filter(response => response.replayed)).toHaveLength(1)
  expect((await send(issued, "delivery-a", JSON.stringify({ ...event, number: 22 }))).status).toBe(409)
  const state = await status()
  expect(state.runs).toMatchObject([{ trigger: "webhook", status: "queued", webhookDuplicates: 1 }])
  expect(state.nextRun).toBeNull()
  await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, runtime) => {
    const current = await runtime.storage.get<{ queue: unknown[] }>("state")
    expect(current?.queue).toHaveLength(1)
    const text = JSON.stringify(current?.queue)
    expect(text).toContain("Review issue")
    expect(text).toContain("number")
    expect(text).not.toContain("excluded")
    expect(text).not.toContain(issued.secret)
  })
})

it("rejects bad signatures, stale requests, malformed identifiers and oversized streams before admission", async () => {
  const issued = await create()
  expect((await send({ ...issued, secret: "wrong" })).status).toBe(401)
  expect((await send(issued, "bad/id")).status).toBe(401)
  expect((await send(issued, "late", "{}", Date.now() - 301_000)).status).toBe(401)
  expect((await send(issued, "huge", "x".repeat(65_537))).status).toBe(413)
  expect((await status()).runs).toEqual([])
})

it("records skips and failures without forwarding malformed or unselected values", async () => {
  const issued = await create()
  await send(issued, "other", JSON.stringify({ event: "unrelated" }))
  await send(issued, "invalid", JSON.stringify({ ...event, number: { command: "invalid" } }))
  await send(issued, "broken", "{")
  const update = await manage({ ...config, action: "update", enabled: false, expectedWebhookVersion: issued.webhook.version })
  expect(update.status).toBe(200)
  await send(issued, "paused")
  const reasons = (await status()).runs.map(run => run.reason).sort()
  expect(reasons).toEqual(["event_filtered", "invalid_mapping", "invalid_mapping", "webhook_paused"])
})

it("rotates and revokes atomically, rejects stale updates and preserves delivery identity across rotation", async () => {
  const issued = await create()
  await send(issued, "ignored", JSON.stringify({ event: "skip" }))
  const rotate = { action: "rotate", expectedWebhookVersion: issued.webhook.version }
  const replacement = await (await manage(rotate)).json<Created>()
  expect(replacement.webhook.path).not.toEqual(issued.webhook.path)
  expect(replacement.secret).not.toEqual(issued.secret)
  expect((await manage(rotate)).status).toBe(409)
  expect((await send(issued)).status).toBe(403)
  expect(await (await send(replacement, "ignored", JSON.stringify({ event: "skip" }))).json()).toMatchObject({ replayed: true })
  const revoked = await manage({ action: "revoke", expectedWebhookVersion: replacement.webhook.version })
  expect(await revoked.json()).toEqual({ webhook: null })
  expect((await send(replacement)).status).toBe(403)
})

it("rechecks owner and agent identity at delivery and rejects recycled IDs", async () => {
  const issued = await create()
  await db.prepare(`UPDATE "user" SET email_verified=0 WHERE id='owner'`).run()
  expect((await send(issued)).status).toBe(403)
  await db.prepare(`UPDATE "user" SET email_verified=1 WHERE id='owner'`).run()
  await db.prepare("UPDATE agents SET created_at=123 WHERE id='personal'").run()
  expect((await send(issued)).status).toBe(403)
  expect((await status()).runs).toEqual([])
})

it("limits signed requests without multiplying duplicate admissions", async () => {
  const issued = await create()
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now())
  try {
    const batch = await Promise.all(Array.from({ length: 31 }, () => send(issued, "same", JSON.stringify({ event: "skip" }))))
    expect(batch.filter(reply => reply.status === 429)).toHaveLength(1)
    expect((await status()).runs).toHaveLength(1)
    clock.mockReturnValue(Date.now() + 60_001)
    expect((await send(issued, "same", JSON.stringify({ event: "skip" }))).status).toBe(200)
  } finally { clock.mockRestore() }
})

it("requires exact active browser session and scope for webhook management", async () => {
  const sessionID = crypto.randomUUID()
  const binding = await ensureSessionBinding(env, { id: sessionID, userId: user })
  expect(binding).not.toBeNull()
  const actor = { kind: "session" as const, userID: user, sessionID, binding, email: "owner@example.test", setCookieHeaders: new Headers() }
  const path = new URL(url + "/webhook")
  const scoped = async (headers: Record<string, string>) => {
    const result = await browserWorkBoundary(new Request(path, { headers }), env, path, actor)
    if (!(result instanceof Response)) throw new Error("Expected a webhook response")
    return result
  }
  expect((await scoped({}))?.status).toBe(403)
  const headers = { "x-aboiteau-session-id": sessionID, "x-aboiteau-agent-scope": "initial" }
  expect((await scoped({ ...headers, "x-aboiteau-agent-scope": "changed" }))?.ok).toBe(false)
  expect((await scoped({ ...headers, "x-aboiteau-session-id": "changed" }))?.ok).toBe(false)
  expect(await (await scoped(headers))?.json()).toEqual({ webhook: null })
})

it("keeps delivery replay fences across manual pause and resume and retires the hook on removal", async () => {
  const issued = await create()
  const { scope } = await status()
  const edit = { ...fence, expectedProfileID: scope?.profileID, expectedBindingID: null,
    task: "Review issue", localTime: "10:00", timeZone: "UTC", scheduleEnabled: false, cron: null }
  expect((await api("PUT", { ...edit, enabled: false })).ok).toBe(true)
  const paused = await send(issued)
  expect(await paused.json()).toMatchObject({ status: "skipped", replayed: false })
  expect((await api("PUT", { ...edit, expectedRevision: 2, enabled: true })).ok).toBe(true)
  expect(await (await send(issued)).json()).toMatchObject({ status: "skipped", replayed: true })
  expect((await manage({ ...config, action: "update", expectedWebhookVersion: issued.webhook.version })).status).toBe(409)
  expect((await api("DELETE", { ...fence, expectedRevision: 3 })).ok).toBe(true)
  expect((await send(issued, "after-revoke")).status).toBe(403)
})

it("retains dedupe receipts outside the visible run list and expires them after the retry period", async () => {
  const issued = await create()
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now())
  try {
    const repeat = () => send(issued, "delayed", JSON.stringify({ event: "skip" }))
    const first = await (await repeat()).json<{ runID: string }>()
    await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, runtime) => {
      const stored = await runtime.storage.get<object>("conversationAutomation")
      await runtime.storage.put("conversationAutomation", { ...stored, runs: [] })
    })
    clock.mockReturnValue(Date.now() + 6 * 86_400_000)
    expect(await (await repeat()).json()).toMatchObject({ runID: first.runID, replayed: true })
    clock.mockReturnValue(Date.now() + 86_400_001)
    const renewed = await (await repeat()).json<{ runID: string; replayed: boolean }>()
    expect(renewed.replayed).toBe(false)
    expect(renewed.runID).not.toEqual(first.runID)
  } finally { clock.mockRestore() }
})

it("rechecks a queued webhook's exact authority before spending on a delayed turn", async () => {
  const issued = await create()
  expect((await send(issued)).status).toBe(202)
  const scope = (await status()).scope
  const owner = await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, runtime) => {
    const state = await runtime.storage.get<{ queue: { automation?: { webhookOwner?: string } }[] }>("state")
    return state?.queue[0]?.automation?.webhookOwner
  })
  expect(owner).toHaveLength(64)
  expect(await verifiedAutomationScope(Promise.resolve(scope), env, key, owner)).toEqual(scope)
  await db.prepare("UPDATE agents SET created_at=123 WHERE id='personal'").run()
  expect(await verifiedAutomationScope(Promise.resolve(scope), env, key, owner)).toBeNull()
})

it("rolls back a failed receipt commit and accepts a retry just once across eviction", async () => {
  const issued = await create()
  const stub = env.CONVERSATION.getByName(key)
  await runInDurableObject(stub, async instance => {
    const { admissions } = instance as unknown as { admissions: ConversationAdmissions }
    const enqueue = admissions.enqueueOwned.bind(admissions)
    vi.spyOn(admissions, "enqueueOwned").mockImplementationOnce(async (...args) => {
      await enqueue(...args)
      throw new Error("simulated receipt failure")
    })
  })
  expect((await send(issued)).status).toBe(503)
  expect((await status()).runs).toEqual([])
  await runInDurableObject(stub, async (_instance, runtime) => {
    const state = await runtime.storage.get<{ queue?: unknown[] }>("state")
    expect(state?.queue ?? []).toHaveLength(0)
  })
  const first = await (await send(issued)).json<{ runID: string; replayed: boolean }>()
  expect(first.replayed).toBe(false)
  await evictDurableObject(stub)
  const duplicate = await send(issued)
  expect(await duplicate.json()).toMatchObject({ status: "accepted", runID: first.runID, replayed: true })
  expect((await status()).runs).toHaveLength(1)
})

it("keeps a manual receipt when a signed event displaces it from run history", async () => {
  const issued = await create()
  const requestID = crypto.randomUUID()
  const manual = () => SELF.fetch(url + "/run", {
    method: "POST", headers: credentials, body: JSON.stringify({ requestID, ...fence }),
  })
  const stub = env.CONVERSATION.getByName(key)
  await runInDurableObject(stub, async instance => {
    const { admissions } = instance as unknown as { admissions: ConversationAdmissions }
    vi.spyOn(admissions, "enqueueOwned").mockResolvedValueOnce({ kind: "queue_full", depth: 5, limit: 5 })
  })
  const first = await (await manual()).json<{ run: { runID: string } }>()
  expect(first.run).toMatchObject({ trigger: "manual", status: "blocked", reason: "queue_full" })
  await rollRunHistory(issued, first.run.runID)
  await evictDurableObject(stub)
  expect(await (await manual()).json()).toEqual(first)
  await runInDurableObject(stub, async (_instance, { storage }) => {
    const state = await storage.get<{ queue?: unknown[] }>("state")
    expect(state?.queue ?? []).toHaveLength(0)
  })
})

const week = 7 * 86_400_000
const filteredBody = JSON.stringify({ event: "unrelated" })
const changedBody = JSON.stringify({ ...event, number: 27 })
type Acknowledgement = { runID: string; status: string; replayed: boolean }

function withStorage<T>(inspect: (storage: DurableObjectStorage) => Promise<T>) {
  return runInDurableObject(env.CONVERSATION.getByName(key), (_instance, { storage }) => inspect(storage))
}

async function expectOnlyTurn(runID: string, queued: boolean) {
  const run = (await status()).runs.find(entry => entry.runID === runID)
  expect(run?.turnID).toBeTruthy()
  await withStorage(async storage => {
    const state = await storage.get<ConversationState>("state")
    expect(state?.queue?.map(entry => entry.turnID)).toEqual(queued ? [run?.turnID] : [])
    expect(state?.turns?.map(turn => turn.id)).toEqual([run?.turnID])
    expect(state?.budgetReservation).toBeUndefined()
  })
}

it("keeps a queued delivery across eviction and concurrent retries at exactly seven days", async () => {
  const issued = await create()
  const start = Date.now()
  const clock = vi.spyOn(Date, "now").mockReturnValue(start)
  try {
    const first = await (await send(issued)).json<Acknowledgement>()
    expect(first).toMatchObject({ status: "accepted", replayed: false })
    const replay = { ...first, replayed: true }
    clock.mockReturnValue(start + week - 1)
    expect(await (await send(issued)).json()).toEqual(replay)
    await evictDurableObject(env.CONVERSATION.getByName(key))
    clock.mockReturnValue(start + week)
    const [left, right, conflict] = await Promise.all([send(issued), send(issued), send(issued, "delivery-a", changedBody)])
    expect([left.status, right.status, conflict.status]).toEqual([202, 202, 409])
    expect(await left.json()).toEqual(replay)
    expect(await right.json()).toEqual(replay)
    expect(await conflict.json()).toMatchObject({ error: "Delivery ID already used for another body." })
    expect((await status()).runs).toMatchObject([{ runID: first.runID, executionState: "queued", webhookDuplicates: 3 }])
    await expectOnlyTurn(first.runID, true)
  } finally { clock.mockRestore() }
})

async function setExecution(state: "completed" | "unknown") {
  await withStorage(async storage => {
    const current = await storage.get<ConversationState>("state")
    if (!current?.turns?.length) throw new Error("Expected an admitted turn")
    await storage.put("state", { ...current, phase: "idle", queue: [], turns: current.turns.map(turn => ({
      ...turn, state, finishedAt: Date.now(),
    })) })
  })
}

async function pruneRun(runID: string) {
  await withStorage(async storage => {
    const current = await storage.get<StoredAutomation>("conversationAutomation")
    if (!current) throw new Error("Missing saved automation")
    await storage.put("conversationAutomation", { ...current, runs: current.runs.filter(run => run.runID !== runID) })
  })
}

it.each(["completed", "unknown"] as const)("an unrelated sweep protects a retained %s turn past seven days", async state => {
  const issued = await create()
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now())
  try {
    const first = await (await send(issued)).json<Acknowledgement>()
    await setExecution(state)
    clock.mockReturnValue(Date.now() + week + 1)
    expect(await (await send(issued, "sweep", filteredBody)).json()).toMatchObject({ status: "skipped" })
    expect((await status()).runs.find(entry => entry.runID === first.runID)?.executionState).toBe(state)
    expect((await send(issued, "delivery-a", changedBody)).status).toBe(409)
    expect(await (await send(issued)).json()).toEqual({ ...first, replayed: true })
    await expectOnlyTurn(first.runID, false)
    if (state === "completed") {
      await pruneRun(first.runID)
      const renewed = await (await send(issued)).json<Acknowledgement>()
      expect(renewed).toMatchObject({ status: "accepted", replayed: false })
      expect(renewed.runID).not.toBe(first.runID)
    }
  } finally { clock.mockRestore() }
})

it("cleans expired receipts behind a full batch of protected rows without admitting blocked work", async () => {
  const issued = await create()
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now())
  try {
    const invalid = JSON.stringify({ ...event, number: {} })
    const first = await (await send(issued, "blocked", invalid)).json<Acknowledgement>()
    expect(first.status).toBe("failed")
    for (let index = 0; index < 7; index++) await (await send(issued, "keep-" + index, filteredBody)).json()
    clock.mockReturnValue(Date.now() + 1)
    const expired = await (await send(issued, "pruned", filteredBody)).json<Acknowledgement>()
    await pruneRun(expired.runID)
    clock.mockReturnValue(Date.now() + week)
    const receiptIDs = () => withStorage(async storage => {
      const receipts = await storage.list<{ runID: string }>({ prefix: "hook-receipt:" })
      return [...receipts.values()].map(receipt => receipt.runID)
    })
    await (await send(issued, "sweep-a", filteredBody)).json()
    expect(await receiptIDs()).toContain(expired.runID)
    await (await send(issued, "sweep-b", filteredBody)).json()
    const retained = await receiptIDs()
    expect(retained).toContain(first.runID)
    expect(retained).not.toContain(expired.runID)
    expect(await (await send(issued, "blocked", invalid)).json()).toEqual({ ...first, replayed: true })
    expect((await send(issued, "blocked")).status).toBe(409)
    expect((await send(issued, "keep-0")).status).toBe(409)
    expect((await status()).runs.some(entry => entry.turnID)).toBe(false)
  } finally { clock.mockRestore() }
})

it("ignores a stale expiry marker after renewing a pruned delivery at the seven-day boundary", async () => {
  const issued = await create()
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now())
  try {
    const first = await (await send(issued, "renew", filteredBody)).json<Acknowledgement>()
    const marker = await withStorage(async storage => Object.fromEntries(await storage.list<string>({ prefix: "hook-expiry:" })))
    expect(Object.keys(marker)).toHaveLength(1)
    await pruneRun(first.runID)
    clock.mockReturnValue(Date.now() + week)
    const renewed = await (await send(issued, "renew")).json<Acknowledgement>()
    expect(renewed).toMatchObject({ replayed: false, status: "accepted" })
    expect(renewed.runID).not.toBe(first.runID)
    await withStorage(storage => storage.put(marker))
    expect(await (await send(issued, "renew")).json()).toEqual({ ...renewed, replayed: true })
    await expectOnlyTurn(renewed.runID, true)
  } finally { clock.mockRestore() }
})

it.each(["receipt", "digest"])("fails closed on a retained legacy delivery with a missing %s", async missing => {
  const issued = await create()
  const first = await (await send(issued)).json<Acknowledgement>()
  await withStorage(async storage => {
    const receipts = await storage.list<{ digest?: string }>({ prefix: "hook-receipt:" })
    expect(receipts.size).toBe(1)
    for (const [receiptKey, row] of receipts) {
      if (missing === "receipt") await storage.delete(receiptKey)
      else {
        delete row.digest
        await storage.put(receiptKey, row)
      }
    }
  })
  for (const body of [JSON.stringify(event), changedBody]) {
    const retry = await send(issued, "delivery-a", body)
    expect(retry.status).toBe(409)
    expect(await retry.json()).toEqual({
      error: "Cannot verify the original delivery. No new run started. Check automation history before sending a new event.",
    })
  }
  await expectOnlyTurn(first.runID, true)
})

// Seed 199 intervening inactive rows, then use signed ingestion for the run that crosses the limit.
async function rollRunHistory(issued: Created, runID: string) {
  await withStorage(async storage => {
    const stored = await storage.get<StoredAutomation>("conversationAutomation")
    if (!stored) throw new Error("Missing automation")
    const newer = Array.from({ length: 199 }, (_, index) => ({
      trigger: "scheduled", ruleID: fence.expectedRuleID, ruleRevision: 1, runID: crypto.randomUUID(),
      at: Date.now() + index, localDate: "2030-01-01", dueAt: Date.now() + index, status: "skipped", reason: "missed",
    }))
    await storage.put("conversationAutomation", { ...stored, runs: [...stored.runs, ...newer] })
  })
  const filtered = await send(issued, "filtered", JSON.stringify({ event: "skip" }))
  expect(await filtered.json()).toMatchObject({ status: "skipped", replayed: false })
  const { runs } = await status()
  expect(runs).toHaveLength(200)
  expect(runs.some(entry => entry.runID === runID)).toBe(false)
}

async function pruneTurnHistory(turnID: string) {
  await withStorage(async storage => {
    const store = new ConversationStore(storage)
    for (let index = 0; index < TURN_RETENTION_COUNT; index++) {
      const recent = newTurn({ state: "completed", delivery: "queue", digest: "later-" + index })
      expect((await store.beginTurn(recent)).kind).toBe("created")
    }
    expect(await store.getTurn(turnID)).toBeUndefined()
  })
}

async function checkUnresolved(issued: Created, first: Acknowledgement, suffix: string) {
  const repeat = await send(issued)
  expect(repeat.status).toBe(202)
  expect(await repeat.json()).toEqual({ ...first, replayed: true })
  expect((await send(issued, "delivery-a", changedBody)).status).toBe(409)
  const receiptKey = "hook-receipt:" + suffix
  await withStorage(async storage => {
    const receipt = await storage.get<{ runID: string }>(receiptKey)
    expect(receipt?.runID).toBe(first.runID)
    await storage.put(receiptKey, { ...receipt, runID: crypto.randomUUID() })
  })
  expect((await send(issued)).status).toBe(409)
  await withStorage(storage => storage.delete(receiptKey))
  expect((await send(issued)).status).toBe(409)
  await runInDurableObject(env.CONVERSATION.getByName(key), async (instance, { storage }) => {
    const state = await storage.get<ConversationState>("state")
    expect(state?.queue).toEqual([])
    expect(state?.budgetReservation).toBeUndefined()
    const reset = await instance.fetch(new Request("https://conversation/reset", { method: "POST" }))
    expect(reset.status).toBe(200)
    expect(await storage.get("hook-unresolved:" + suffix)).toBeUndefined()
  })
}

it.each(["unknown", "completed"] as const)("remembers whether a %s delivery can renew after both histories roll over", async phase => {
  const issued = await create()
  const start = Date.now()
  const clock = vi.spyOn(Date, "now").mockReturnValue(start)
  try {
    const first = await (await send(issued)).json<Acknowledgement>()
    const [original] = (await status()).runs
    if (!original?.turnID) throw new Error("Expected a queued webhook turn")
    // Simulate a detached turn with no active hold or queue reference keeping it in history.
    await setExecution(phase)
    expect((await status()).runs[0]?.executionState).toBe(phase)
    clock.mockReturnValue(start + TURN_RETENTION_MS + 1)
    await pruneTurnHistory(original.turnID)
    await rollRunHistory(issued, first.runID)
    const suffix = fence.expectedRuleID + ":" + await sha256Hex("delivery-a")
    const marker = await withStorage(storage => storage.get("hook-unresolved:" + suffix))
    expect(marker).toBe(phase === "unknown" ? first.runID : undefined)
    clock.mockReturnValue(start + week - 1)
    expect(await (await send(issued)).json()).toEqual({ ...first, replayed: true })
    clock.mockReturnValue(start + week)
    expect(await (await send(issued, "sweep", filteredBody)).json()).toMatchObject({ status: "skipped" })
    if (phase === "unknown") {
      clock.mockReturnValue(start + week + 86_400_000)
      return await checkUnresolved(issued, first, suffix)
    }
    const renewed = await (await send(issued)).json<Acknowledgement>()
    expect(renewed).toMatchObject({ replayed: false, status: "accepted" })
    expect(renewed.runID).not.toBe(first.runID)
  } finally { clock.mockRestore() }
})

type ProfileResponse = { workspace: { profileID: string; revision: number } }

function workspace(action: string, method = "GET", body?: object) {
  return SELF.fetch(url.replace(/automation$/, action), { method, body: JSON.stringify(body), headers: credentials })
}

function bindRepository() {
  return workspace("repository", "PUT", {
    repository: "https://github.com/example/selected", baseBranch: "main", workingBranch: "task/example",
  })
}

function discardRequest(profile: ProfileResponse["workspace"]) {
  return { requestID: crypto.randomUUID(), expectedProfileID: profile.profileID, expectedRevision: profile.revision }
}

async function prepareDiscard() {
  const { workspace: initial } = await (await workspace("profile")).json<ProfileResponse>()
  const profile = await workspace("profile", "PUT", { expectedProfileID: initial.profileID,
    expectedRevision: initial.revision, retention: "disposable", name: null })
  expect(profile.status).toBe(200)
  return discardRequest((await profile.json<ProfileResponse>()).workspace)
}

function hookRecords() {
  return withStorage(storage => storage.list({ prefix: "hook-" }))
}

async function filteredDelivery(issued: Created) {
  const first = await (await send(issued, "filtered", filteredBody)).json<Acknowledgement>()
  expect(first).toMatchObject({ status: "skipped", replayed: false })
  return first
}

it.each(["unused", "filtered", "removed"])("allows fresh binding after discard of a workspace with a %s hook", async kind => {
  const issued = await create()
  if (kind !== "unused") await filteredDelivery(issued)
  if (kind === "removed") {
    expect((await api("DELETE", fence)).status).toBe(200)
    expect(await withStorage(storage => storage.get("conversationAutomation"))).toBeUndefined()
  }
  expect((await hookRecords()).size).toBe(kind === "unused" ? 0 : 3)
  const body = await prepareDiscard()
  const discard = await workspace("discard", "POST", body)
  expect(discard.status).toBe(200)
  const { workspace: successor } = await discard.json<ProfileResponse>()
  expect(successor.profileID).not.toBe(body.expectedProfileID)
  expect((await send(issued)).status).toBe(403)
  expect((await hookRecords()).size).toBe(0)
  const fresh = await bindRepository()
  expect(fresh.status).toBe(201)
  const binding = await fresh.json()
  expect(await (await workspace("discard", "POST", body)).json()).toMatchObject({ workspace: successor, discard: { status: "complete" } })
  expect(await (await workspace("repository")).json()).toEqual(binding)
})

it("preserves live webhook retry protection when a persistent workspace refuses discard", async () => {
  const issued = await create()
  const first = await filteredDelivery(issued)
  const current = await (await workspace("profile")).json<ProfileResponse>()
  expect((await workspace("discard", "POST", discardRequest(current.workspace))).status).toBe(409)
  expect(await (await send(issued, "filtered", filteredBody)).json()).toEqual({ ...first, replayed: true })
  expect((await send(issued, "filtered", changedBody)).status).toBe(409)
  expect((await status()).runs).toHaveLength(1)
})

async function seedOlderDeliveries(storage: DurableObjectStorage) {
  // One real delivery plus 128 historical rows in each index requires two batches per prefix.
  const rule = crypto.randomUUID()
  const at = Date.now() - 60_000
  const receipts: Record<string, object> = {}, expiry: Record<string, string> = {}
  for (let index = 0; index < 128; index++) {
    const runID = crypto.randomUUID()
    const receipt = "hook-receipt:" + rule + ":" + index.toString(16).padStart(64, "0")
    receipts[receipt] = { at, runID, status: "skipped", digest: "a".repeat(64) }
    expiry["hook-expiry:" + String(at + week).padStart(15, "0") + ":" + runID] = receipt
  }
  await storage.put(receipts)
  await storage.put(expiry)
}

it("rolls back all delivery batches on interrupted discard and resumes the frozen request", async () => {
  const issued = await create()
  await filteredDelivery(issued)
  const body = await prepareDiscard()
  await withStorage(seedOlderDeliveries)
  const before = await hookRecords()
  expect(before.size).toBe(259)
  await runInDurableObject(env.CONVERSATION.getByName(key), async instance => {
    const automation = Reflect.get(instance, "automations")
    const options = Reflect.get(automation, "options") as { cancel(): Promise<void> }
    // Cancellation is the last step inside the automation cleanup transaction.
    vi.spyOn(options, "cancel").mockRejectedValueOnce(new Error("synthetic cancellation failure"))
  })
  expect((await workspace("discard", "POST", body)).status).toBe(503)
  expect(await hookRecords()).toEqual(before)
  expect(await withStorage(async storage => await storage.get("conversationAutomation") !== undefined)).toBe(true)
  expect(await (await workspace("discard?requestID=" + body.requestID)).json()).toMatchObject({ discard: { ...body, status: "pending" } })
  expect(await (await workspace("profile")).json()).toMatchObject({ workspace: { status: "discarding" } })
  expect((await send(issued)).status).toBe(403)
  const refused = await bindRepository()
  expect(refused.status).toBe(409)
  expect(refused.headers.get("cache-control")).toBe("no-store")
  expect(await refused.json()).toEqual({
    code: "WORKSPACE_DISCARD_PENDING",
    error: "Workspace discard is pending. Check its status and resume the original discard request before retrying repository selection in this conversation.",
  })
  const unbound = await workspace("repository")
  expect(unbound.status).toBe(200)
  expect(await unbound.json()).toEqual({ workspaceRepository: null })
  expect((await workspace("discard", "POST", body)).status).toBe(200)
  expect((await hookRecords()).size).toBe(0)
  expect((await bindRepository()).status).toBe(201)
})

it.each(["reset", "delete"])("%s retires hook records but unrelated lookalikes still block rebinding", async action => {
  const issued = await create()
  await filteredDelivery(issued)
  const unrelated = { "hook-rate-other": 1, "hook-expiry-other": 2, "hook-receipt-other": 3 }
  await runInDurableObject(env.CONVERSATION.getByName(key), async (instance, { storage }) => {
    await storage.put(unrelated)
    const cleanup = await instance.fetch(new Request("https://conversation/" + action, {
      method: action === "reset" ? "POST" : "DELETE",
    }))
    expect(cleanup.status).toBe(200)
  })
  expect((await send(issued)).status).toBe(403)
  expect(Object.fromEntries(await hookRecords())).toEqual(unrelated)
  expect((await bindRepository()).status).toBe(409)
  await withStorage(storage => storage.delete(Object.keys(unrelated)))
  expect((await bindRepository()).status).toBe(201)
})
