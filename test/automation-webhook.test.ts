import { beforeAll, beforeEach, expect, it, vi } from "vitest"
import { env, evictDurableObject, runInDurableObject, SELF } from "cloudflare:test"
// @ts-expect-error The test harness loads the production migration as text.
import migration from "../migrations/0002_auth_identity.sql?raw"
import { ensureSessionBinding } from "../src/auth-session"
import { browserWorkBoundary } from "../src/browser-work-scope"
import type { StoredAutomation } from "../src/conversation/automations"
import type { ConversationAdmissions } from "../src/conversation/admissions"
import { webhookManagement } from "../src/automation-webhook-route"
import { verifiedAutomationScope } from "../src/conversation/webhook-delivery"
import { bytesToHex } from "../src/control-auth"
import { conversationKey } from "../src/tenancy"
import type { AutomationStatus, AutomationWebhook } from "../src/workspace-automation"
import { applyMigration } from "./helpers/tenancy-schema"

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
  await runInDurableObject(stub, async (_instance, { storage }) => {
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
  expect(runs.some(entry => entry.runID === first.run.runID)).toBe(false)
  await evictDurableObject(stub)
  expect(await (await manual()).json()).toEqual(first)
  await runInDurableObject(stub, async (_instance, { storage }) => {
    const state = await storage.get<{ queue?: unknown[] }>("state")
    expect(state?.queue ?? []).toHaveLength(0)
  })
})
