import { beforeEach, describe, expect, it, vi } from "vitest"
import { env, runInDurableObject, SELF } from "cloudflare:test"
import { accountingPolicyConfig, accountingPolicyStart } from "./helpers/accounting-policy"
import { usageLogResponse } from "./helpers/usage-log"
import { driveConversationJobs, makeConversationJobsDue } from "./helpers/conversation-jobs"
import type { ConversationAdmissions } from "../src/conversation/admissions"
import { LEGACY_ALARM_MIGRATION_KEY } from "../src/conversation/job-state"
import { defaultConversationKey, defaultTenantAuth, issueTestTenantKey, tenantKeyScope } from "./helpers/tenant-api-key"

const origin = "https://harness.test"
const headers = { authorization: "Bearer test-token", "content-type": "application/json" }
const runID = "11111111-1111-4111-8111-111111111111"
const lookupPath = "automation/run?lookup=1"

function futureAnchor() {
  const date = new Date()
  date.setUTCDate(date.getUTCDate() + 2)
  date.setUTCHours(12, 0, 0, 0)
  return { at: date.getTime(), localDate: date.toISOString().slice(0, 10) }
}

function api(key: string, path: string, options: {
  method?: string; body?: unknown; auth?: Record<string, string>
} = {}) {
  const { method = "GET", body, auth = headers } = options
  return SELF.fetch(`${origin}/api/conversations/${encodeURIComponent(key)}/workspace/${path}`, {
    method,
    headers: auth,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

async function profile(key: string) {
  const response = await api(key, "profile")
  return (await response.json() as { workspace: { profileID: string; revision: number } }).workspace
}

async function save(key: string, scope: { profileID: string; revision: number }, input: Partial<{
  cron: string | null; scheduleEnabled: boolean; expectedRuleID: string | null;
  expectedRevision: number | null; expectedBindingID: string | null; task: string; localTime: string; timeZone: string; enabled: boolean;
}>) {
  return api(key, "automation", { method: "PUT", body: {
    expectedRevision: null,
    expectedProfileID: scope.profileID,
    expectedBindingID: null,
    task: "Summarize the workspace status",
    localTime: "09:00",
    timeZone: "UTC",
    enabled: false,
    ...input,
  } })
}

function fakeContainer() {
  const counters = { prompts: 0, bodies: [] as unknown[] }
  const json = (body: unknown, status = 200) => Response.json(body, { status })
  const notFound = () => json({ error: "not found" }, 404)
  const controlRoutes = new Map<string, () => Response>([
    ["/status", () => json({ initialized: true })],
    ["/configure", () => json({ ok: true })],
    ["/start", () => json(accountingPolicyStart)],
    ["/checkpoint", () => new Response(null, { status: 204 })],
  ])
  const apiRoutes = new Map<string, () => Response>([
    ["/api/config", () => json(accountingPolicyConfig)],
    ["/api/session", () => json({ data: { id: "ses_automation" } })],
    ["/api/session/ses_automation", () => json({ data: { id: "ses_automation" } })],
    ["/api/session/ses_automation/model", () => new Response(null, { status: 204 })],
    ["/api/session/ses_automation/context", () => json({ data: [] })],
    ["/api/session/ses_automation/permission", () => json({ data: [] })],
    ["/api/event", () => new Response("", { status: 200 })],
  ])
  const transport = (port: number) => ({
    async fetch(input: Request | string | URL): Promise<Response> {
      const request = input instanceof Request ? input : new Request(input)
      const path = new URL(request.url).pathname
      if (port === 4001) return controlRoutes.get(path)?.() ?? notFound()
      if (path === "/api/session/ses_automation/prompt") {
        counters.prompts++
        counters.bodies.push(await request.json())
        return json({ data: {} })
      }
      if (path === "/api/experimental/session/ses_automation/log") return usageLogResponse(input, "ses_automation", [])
      return apiRoutes.get(path)?.() ?? notFound()
    },
  })
  return { transport, counters }
}

async function clearSettings() {
  headers.authorization = (await defaultTenantAuth(env)).authorization
  const settings = env.SETTINGS.getByName("tenant:default:agent:default")
  await runInDurableObject(settings, async (_instance, state) => state.storage.deleteAll())
  await settings.fetch("https://settings/put", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ streaming: false, dailyBudgetUSD: 1 }),
  })
}

beforeEach(clearSettings)

describe("workspace automation Worker API", () => {
  it("previews a named-zone occurrence without saving a rule or arming an alarm", async () => {
    const key = defaultConversationKey("automation:preview")
    const now = Date.UTC(2026, 0, 15, 13)
    const clock = vi.spyOn(Date, "now").mockReturnValue(now)
    try {
      const body = { localTime: "09:00", timeZone: "America/Toronto" }
      const preview = await api(key, "automation/preview", { method: "POST", body })
      expect(preview.status).toBe(200)
      expect(await preview.json()).toEqual({ nextRun: { localDate: "2026-01-15", dueAt: Date.UTC(2026, 0, 15, 14) } })
      expect((await api(key, "automation/preview", { method: "POST", body: { ...body, timeZone: "+05" } })).status).toBe(400)
      expect(await (await api(key, "automation")).json()).toMatchObject({ rule: null, runs: [] })
      await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, runtime) => {
        expect(await runtime.storage.getAlarm()).toBeNull()
      })
    } finally { clock.mockRestore() }
  })

  it("requires the owner bearer, saves with scope and revision fences, and keeps manual run replay idempotent while paused", async () => {
    const key = defaultConversationKey("automation:owner-api")
    expect((await api(key, "automation", { auth: { "content-type": "application/json" } })).status).toBe(401)

    const current = await profile(key)
    const initial = await api(key, "automation")
    expect(await initial.json()).toEqual({ rule: null, scope: { profileID: current.profileID, bindingID: null }, nextRun: null, runs: [], slackDelivery: false })

    const created = await save(key, current, {})
    expect(created.status).toBe(200)
    const saved = await created.json() as { rule: { ruleID: string; revision: number; enabled: boolean }; scope: unknown; runs: unknown[] }
    expect(saved).toMatchObject({ rule: { revision: 1, enabled: false }, scope: { profileID: current.profileID, bindingID: null }, runs: [] })
    expect((await (await api(key, "automation")).json())).toMatchObject({ rule: saved.rule, scope: saved.scope })

    expect((await save(key, current, { expectedRevision: 2 })).status).toBe(409)
    expect((await save(key, { ...current, profileID: "stale-profile" }, { expectedRevision: 1 })).status).toBe(409)

    const first = await api(key, "automation/run", { method: "POST", body: { requestID: runID } })
    const replay = await api(key, "automation/run", { method: "POST", body: { requestID: runID } })
    expect(first.status).toBe(200)
    expect(await replay.json()).toEqual(await first.clone().json())
    const accepted = await first.json() as { run: { turnID?: string } }
    expect(accepted).toMatchObject({ run: { trigger: "manual", status: "queued", localDate: null, dueAt: null } })
    const turnID = accepted.run.turnID
    expect(turnID).toBeTruthy()
    expect(await (await api(key, "automation")).json()).toMatchObject({ runs: [{ turnID, executionState: "queued",
      turnHistoryPath: `/workspace/?conversation=${encodeURIComponent(key)}&turn=${turnID}` }] })
    await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, state) => {
      expect((await state.storage.get<{ queue?: unknown[] }>("state"))?.queue).toHaveLength(1)
      const current = await state.storage.get<{ turns?: { id: string; state: string; reservationID?: string }[] }>("state")
      const at = Date.now()
      await state.storage.put("state", { ...current, phase: "settling", turnID, sessionID: "ses_automation",
        queue: [], budgetReservation: { reservationID: "reservation_automation", dispatched: true },
        turnCompletion: { turnID, at, outcome: "completed" },
        turns: current?.turns?.map((turn) => turn.id === turnID ? { ...turn, state: "running", reservationID: "reservation_automation" } : turn) })
    })
    await expect(runInDurableObject(env.CONVERSATION.getByName(key), (_instance, state) => state.abort())).rejects.toThrow(/called abort/i)
    expect(await (await api(key, "automation")).json()).toMatchObject({ runs: [{ turnID, executionState: "completed",
      turnHistoryPath: `/workspace/?conversation=${encodeURIComponent(key)}&turn=${turnID}` }] })
    const workTurnResponse = await SELF.fetch(`${origin}/api/conversations/${encodeURIComponent(key)}/turns/${encodeURIComponent(turnID ?? "")}`, { headers })
    expect(await workTurnResponse.json()).toMatchObject({ turn: { state: "completed", accounting: { state: "held" } } })
    await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, state) => {
      const current = await state.storage.get<{ turns?: { id: string; state: string }[] }>("state")
      await state.storage.put("state", { ...current, turnCompletion: undefined,
        turns: current?.turns?.map((turn) => turn.id === turnID ? { ...turn, state: "unknown" } : turn) })
    })
    await expect(runInDurableObject(env.CONVERSATION.getByName(key), (_instance, state) => state.abort())).rejects.toThrow(/called abort/i)
    expect(await (await api(key, "automation")).json()).toMatchObject({ runs: [{ turnID, executionState: "unknown",
      turnHistoryPath: `/workspace/?conversation=${encodeURIComponent(key)}&turn=${turnID}` }] })
    await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, state) => {
      const current = await state.storage.get<{ turns?: { id: string; state: string }[] }>("state")
      await state.storage.put("state", { ...current, turns: current?.turns?.filter((turn) => turn.id !== turnID) })
    })
    await expect(runInDurableObject(env.CONVERSATION.getByName(key), (_instance, state) => state.abort())).rejects.toThrow(/called abort/i)
    const expired = await (await api(key, "automation")).json() as { runs: { executionState?: string; turnHistoryPath?: string }[] }
    expect(expired.runs[0]).toMatchObject({ executionState: "unknown" })
    expect(expired.runs[0]?.turnHistoryPath).toBeUndefined()
  })

  it("checks an exact manual run through the authorized public path without starting it", async () => {
    const key = defaultConversationKey("automation:manual-lookup")
    const saved = await save(key, await profile(key), {})
    const { rule } = await saved.json<{ rule: { ruleID: string; revision: number } }>()
    const fence = { expectedRuleID: rule.ruleID, expectedRevision: rule.revision }
    const lookup = { method: "POST", body: { ...fence, lookupRequestID: runID } }
    const readOnly = await defaultTenantAuth(env, ["conversations:read"])
    const foreign = await issueTestTenantKey(env, tenantKeyScope("automation-foreign", "fixture-agent"))

    expect((await api(key, lookupPath, { ...lookup, auth: { "content-type": "application/json" } })).status).toBe(401)
    expect((await api(key, lookupPath, { ...lookup, auth: readOnly })).status).toBe(403)
    expect((await api(key, lookupPath, { ...lookup, auth: { authorization: `Bearer ${foreign}` } })).status).toBe(403)

    const before = await (await api(key, "automation")).json()
    const notConfirmed = await api(key, lookupPath, lookup)
    expect(notConfirmed.status).toBe(404)
    expect(await notConfirmed.json()).toMatchObject({ code: "AUTOMATION_RUN_UNCONFIRMED" })
    expect(await (await api(key, "automation")).json()).toEqual(before)

    const original = { method: "POST", body: { ...fence, requestID: runID } }
    const first = await api(key, "automation/run", original)
    expect(first.status).toBe(200)
    const admitted = await first.json()
    const found = await api(key, lookupPath, lookup)
    expect(found.status).toBe(200)
    expect(await found.json()).toEqual(admitted)
    expect(await (await api(key, "automation/run", original)).json()).toEqual(admitted)
    await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, state) => {
      expect((await state.storage.get<{ queue?: unknown[] }>("state"))?.queue).toHaveLength(1)
    })
  })

  it("does not initialize or restore automation wakes when a lookup reaches a cold object", async () => {
    const key = defaultConversationKey("automation:cold-manual-lookup")
    const saved = await save(key, await profile(key), { enabled: true })
    const { rule } = await saved.json<{ rule: { ruleID: string; revision: number } }>()
    const stub = env.CONVERSATION.getByName(key)
    const before = await runInDurableObject(stub, async (_instance, { storage }) => {
      const jobs = storage.sql.exec<{ id: string }>("SELECT id FROM cf_agents_jobs WHERE id = 'automation:run'").toArray()
      expect(jobs).toEqual([{ id: "automation:run" }])
      storage.sql.exec("DELETE FROM cf_agents_jobs WHERE id IN ('automation:run', 'reply:deliver')")
      await storage.deleteAlarm()
      await storage.delete(LEGACY_ALARM_MIGRATION_KEY)
      return storage.sql.exec<{ id: string }>("SELECT id FROM cf_agents_jobs ORDER BY id").toArray()
    })
    await expect(runInDurableObject(stub, (_instance, state) => state.abort())).rejects.toThrow(/called abort/i)

    const body = { lookupRequestID: runID, expectedRuleID: rule.ruleID, expectedRevision: rule.revision }
    const oversized = await api(key, lookupPath, { method: "POST", body: { ...body, padding: "x".repeat(1024) } })
    expect(oversized.status).toBe(400)
    const lookup = await api(key, lookupPath, { method: "POST", body })
    expect(lookup.status).toBe(404)
    expect(await lookup.json()).toMatchObject({ code: "AUTOMATION_RUN_UNCONFIRMED" })
    await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, { storage }) => {
      expect(storage.sql.exec<{ id: string }>("SELECT id FROM cf_agents_jobs ORDER BY id").toArray()).toEqual(before)
      expect(await storage.getAlarm()).toBeNull()
      expect(await storage.get(LEGACY_ALARM_MIGRATION_KEY)).toBeUndefined()
    })
  })

  it("projects the stopped turn without changing its admitted automation receipt after restart", async () => {
    const key = defaultConversationKey("automation:stop-after-admission")
    const stub = env.CONVERSATION.getByName(key)
    expect((await save(key, await profile(key), {})).status).toBe(200)
    const started = await api(key, "automation/run", { method: "POST", body: { requestID: runID } })
    expect(started.status).toBe(200)
    const accepted = await started.json<{ run: { runID: string; turnID: string } }>()
    const { run: { turnID } } = accepted

    const stopped = await SELF.fetch(origin + "/api/conversations/" + encodeURIComponent(key) + "/turns/" + turnID + "/cancel", {
      method: "POST", headers, body: "{}",
    })
    expect(stopped.status).toBe(202)
    expect(await stopped.json()).toMatchObject({ ok: true, cancellation: { queuedCleared: true, settled: true } })
    await expect(runInDurableObject(stub, (_instance, runtime) => runtime.abort())).rejects.toThrow(/called abort/i)

    const history = await (await api(key, "automation")).json()
    expect(history).toMatchObject({ runs: [{ ...accepted.run, status: "queued", executionState: "cancelled",
      turnHistoryPath: "/workspace/?conversation=" + encodeURIComponent(key) + "&turn=" + turnID }] })
    const duplicate = await api(key, "automation/run", { method: "POST", body: { requestID: runID } })
    expect(await duplicate.json()).toEqual(accepted)
    expect(await (await api(key, "automation")).json()).toEqual(history)
  })

  it("blocks an occurrence after scope changes and retires the rule on workspace discard", async () => {
    const key = defaultConversationKey("automation:discard-scope")
    const fixedNow = futureAnchor().at
    const clock = vi.spyOn(Date, "now").mockReturnValue(fixedNow)
    try {
      const current = await profile(key)
      const first = await save(key, current, {})
      const { rule: original } = await first.json<{ rule: { ruleID: string; revision: number } }>()
      const stub = env.CONVERSATION.getByName(key)
      await runInDurableObject(stub, async instance => {
        const admissions = Reflect.get(instance, "admissions") as ConversationAdmissions
        vi.spyOn(admissions, "enqueueOwned").mockResolvedValueOnce({ kind: "queue_full", depth: 5, limit: 5 })
      })
      const blocked = await api(key, "automation/run", { method: "POST", body: { requestID: runID } })
      expect(await blocked.json()).toMatchObject({ run: { status: "blocked", reason: "queue_full" } })
      const removed = await api(key, "automation", { method: "DELETE", body: {
        expectedRuleID: original.ruleID, expectedRevision: original.revision,
      } })
      expect(removed.status).toBe(200)
      await runInDurableObject(stub, async (_instance, { storage }) => {
        expect(await storage.get("automationManualOutcome:" + runID)).toMatchObject({ retired: true })
        expect(await storage.get("removedAutomationRule")).toBe(true)
        // Cross the 128-entry cleanup batch boundary without generating extra Work turns.
        const extra = Array.from({ length: 128 }, () => {
          const requestID = crypto.randomUUID()
          return ["automationManualOutcome:" + requestID, { schemaVersion: 1, requestID, retired: true }] as const
        })
        await storage.put(Object.fromEntries(extra))
        expect((await storage.list({ prefix: "automationManualOutcome:" })).size).toBe(129)
      })
      const created = await save(key, current, { enabled: true, localTime: "12:01", expectedRuleID: null })
      const rule = (await created.json() as { rule: { ruleID: string; revision: number } }).rule
      const changed = await api(key, "profile", { method: "PUT", body: {
        expectedProfileID: current.profileID, expectedRevision: current.revision, retention: "disposable", name: null,
      } })
      expect(changed.status).toBe(200)
      const disposable = (await changed.json() as { workspace: { profileID: string; revision: number } }).workspace

      clock.mockReturnValue(fixedNow + 2 * 60_000)
      await runInDurableObject(env.CONVERSATION.getByName(key), async (instance) => {
        const automations = Reflect.get(instance, "automations") as { automatic(wake: unknown): Promise<void> }
        await automations.automatic({ automationRuleID: rule.ruleID, automationRevision: rule.revision })
        const runs = await (await instance.fetch(new Request("https://conversation/workspace/automation"))).json() as {
          runs: { status: string; reason?: string }[]
        }
        expect(runs.runs[0]).toMatchObject({ status: "blocked", reason: "scope_changed" })
      })

      const discarded = await api(key, "discard", { method: "POST", body: {
        requestID: "22222222-2222-4222-8222-222222222222",
        expectedProfileID: disposable.profileID, expectedRevision: disposable.revision,
      } })
      expect(discarded.status).toBe(200)
      await runInDurableObject(stub, async (_instance, { storage }) => {
        expect((await storage.list({ prefix: "automationManualOutcome:" })).size).toBe(0)
        expect(await storage.get("removedAutomationRule")).toBeUndefined()
      })
      const fresh = await api(key, "repository", { method: "PUT", body: {
        repository: "https://github.com/example/selected", baseBranch: "main", workingBranch: "task/example",
      } })
      expect(fresh.status).toBe(201)
      expect(await (await api(key, "automation")).json()).toMatchObject({ rule: null, scope: expect.objectContaining({ profileID: expect.any(String) }), runs: [] })
    } finally {
      clock.mockRestore()
    }
  })
})

describe("workspace automation durable admission", () => {
  it("retries an occurrence after a cold restart before the receipt transaction commits", async () => {
    const key = defaultConversationKey("automation:restart-before-commit")
    const fixedNow = futureAnchor().at
    const clock = vi.spyOn(Date, "now").mockReturnValue(fixedNow)
    try {
      const current = await profile(key)
      const response = await save(key, current, { enabled: true, localTime: "12:01" })
      const rule = (await response.json() as { rule: { ruleID: string; revision: number } }).rule
      clock.mockReturnValue(fixedNow + 2 * 60_000)

      await expect(runInDurableObject(env.CONVERSATION.getByName(key), async (instance, runtime) => {
        const automations = Reflect.get(instance, "automations") as object
        const options = Reflect.get(automations, "options") as { enqueueOwned: (...args: unknown[]) => Promise<unknown> }
        const enqueueOwned = options.enqueueOwned
        options.enqueueOwned = async () => { throw new Error("synthetic failure before receipt commit") }
        await expect((automations as { automatic(wake: unknown): Promise<void> }).automatic({
          automationRuleID: rule.ruleID, automationRevision: rule.revision,
        })).rejects.toThrow("synthetic failure before receipt commit")
        options.enqueueOwned = enqueueOwned
        expect((await runtime.storage.get<{ queue?: unknown[] }>("state"))?.queue ?? []).toEqual([])
        const rolledBack = await (await instance.fetch(new Request("https://conversation/workspace/automation"))).json() as { runs: unknown[] }
        expect(rolledBack.runs).toEqual([])
        await runtime.abort()
      })).rejects.toThrow(/called abort/)

      await runInDurableObject(env.CONVERSATION.getByName(key), async (instance, runtime) => {
        const automations = Reflect.get(instance, "automations") as { automatic(wake: unknown): Promise<void> }
        await automations.automatic({ automationRuleID: rule.ruleID, automationRevision: rule.revision })
        const state = await runtime.storage.get<{ queue?: unknown[] }>("state")
        expect(state?.queue).toHaveLength(1)
        const committed = await (await instance.fetch(new Request("https://conversation/workspace/automation"))).json() as { runs: unknown[] }
        expect(committed.runs).toHaveLength(1)
      })
    } finally {
      clock.mockRestore()
    }
  })

  it("consumes one due date across a cold object restart, then uses ordinary admission for one prompt and hold", async () => {
    const key = defaultConversationKey("automation:daily-replay")
    const anchor = futureAnchor()
    const fixedNow = anchor.at
    const clock = vi.spyOn(Date, "now").mockReturnValue(fixedNow)
    try {
      const current = await profile(key)
      const enabled = await save(key, current, { enabled: true, localTime: "12:01" })
      expect(enabled.status).toBe(200)
      const savedRule = (await enabled.json() as { rule: { ruleID: string; revision: number } }).rule

      await runInDurableObject(env.CONVERSATION.getByName(key), async (instance) => {
        const automations = Reflect.get(instance, "automations") as {
          automatic(wake: { automationRuleID: string; automationRevision: number }): Promise<void>
        }
        await automations.automatic({ automationRuleID: savedRule.ruleID, automationRevision: savedRule.revision + 1 })
        await automations.automatic({ automationRuleID: savedRule.ruleID, automationRevision: savedRule.revision })
        const early = await (await instance.fetch(new Request("https://conversation/workspace/automation"))).json() as { runs: unknown[] }
        expect(early.runs).toEqual([])
      })

      clock.mockReturnValue(fixedNow + 2 * 60_000)
      await expect(runInDurableObject(env.CONVERSATION.getByName(key), async (instance, runtime) => {
        await driveConversationJobs(instance, runtime.storage, ["automation:run"])
        const state = await runtime.storage.get<{ queue?: unknown[] }>("state")
        expect(state?.queue).toHaveLength(1)
        const body = await (await instance.fetch(new Request("https://conversation/workspace/automation"))).json() as { runs: { trigger: string; status: string; localDate: string }[] }
        expect(body.runs).toHaveLength(1)
        expect(body.runs[0]).toMatchObject({ trigger: "scheduled", status: "queued", localDate: anchor.localDate })
        await runtime.abort()
      })).rejects.toThrow(/called abort/)

      const fake = fakeContainer()
      await runInDurableObject(env.CONVERSATION.getByName(key), async (instance, runtime) => {
        instance.transport = fake.transport
        // Wake again after loading a fresh Conversation instance. Its saved
        // processed-date cursor must make this duplicate harmless.
        await driveConversationJobs(instance, runtime.storage, ["automation:run"])
        await makeConversationJobsDue(runtime.storage, [], { queued: true })
        const admissions = Reflect.get(instance, "admissions") as Pick<ConversationAdmissions, "drainQueue">
        expect(await admissions.drainQueue()).toBe(true)
        const state = await runtime.storage.get<{ queue?: unknown[]; phase?: string }>("state")
        expect(state?.queue ?? []).toHaveLength(0)
        expect(state?.phase).toBe("running")
        const saved = await (await instance.fetch(new Request("https://conversation/workspace/automation"))).json() as { runs: { turnID: string }[] }
        expect(saved.runs).toHaveLength(1)
        const work = await (await instance.fetch(new Request("https://conversation/turns"))).json() as { turns: { id: string }[] }
        expect(work.turns).toHaveLength(1)
        expect(work.turns[0]?.id).toBe(saved.runs[0]?.turnID)
      })
      const usage = await (await env.SETTINGS.getByName("tenant:default:agent:default").fetch("https://settings/usage/today")).json() as { reservedUSD?: number }
      expect(fake.counters.prompts).toBe(1)
      expect(fake.counters.bodies[0]).toMatchObject({ metadata: { aboiteau: { v: 1, source: "automation", branch: false, timeoutMinutes: 30 } } })
      expect(usage.reservedUSD).toBe(0.1)
    } finally {
      clock.mockRestore()
    }
  })

  it("records budget denial on the scheduled receipt without prompting", async () => {
    const key = defaultConversationKey("automation:budget-denied")
    const fixedNow = futureAnchor().at
    const clock = vi.spyOn(Date, "now").mockReturnValue(fixedNow)
    const fake = fakeContainer()
    try {
      const current = await profile(key)
      const enabled = await save(key, current, { enabled: true, localTime: "12:01" })
      expect(enabled.status).toBe(200)
      clock.mockReturnValue(fixedNow + 2 * 60_000)
      await runInDurableObject(env.CONVERSATION.getByName(key), async (instance, runtime) => {
        instance.transport = fake.transport
        await driveConversationJobs(instance, runtime.storage, ["automation:run"])
      })
      const budget = await env.SETTINGS.getByName("tenant:default:agent:default").fetch("https://settings/put", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ streaming: false, dailyBudgetUSD: 0.01 }),
      })
      expect(budget.ok).toBe(true)
      await runInDurableObject(env.CONVERSATION.getByName(key), async (instance, runtime) => {
        instance.transport = fake.transport
        await makeConversationJobsDue(runtime.storage, [], { queued: true })
        const admissions = Reflect.get(instance, "admissions") as Pick<ConversationAdmissions, "drainQueue">
        expect(await admissions.drainQueue()).toBe(false)
        const receipt = await (await instance.fetch(new Request("https://conversation/workspace/automation"))).json() as {
          runs: { status: string; reason?: string }[]
        }
        expect(receipt.runs).toHaveLength(1)
        expect(receipt.runs[0]).toMatchObject({ status: "blocked", reason: "budget_denied" })
        expect((await runtime.storage.get<{ queue?: unknown[] }>("state"))?.queue ?? []).toEqual([])
      })
      const usage = await (await env.SETTINGS.getByName("tenant:default:agent:default").fetch("https://settings/usage/today")).json() as { reservedUSD?: number }
      expect(fake.counters.prompts).toBe(0)
      expect(usage.reservedUSD ?? 0).toBe(0)
    } finally {
      clock.mockRestore()
    }
  })
})

describe("cron scheduling on the existing conversation alarm", () => {
  it("previews three local runs, migrates daily only when requested, and fences legacy rewrites", async () => {
    const key = defaultConversationKey("automation:cron-preview")
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2030, 0, 4, 13))
    try {
      const current = await profile(key)
      const timing = { localTime: "09:00", timeZone: "America/Toronto", cron: "0 9 * * MON-FRI" }
      const preview = await api(key, "automation/preview", { method: "POST", body: { ...timing, count: 3 } })
      expect(await preview.json()).toEqual({
        description: "09:00 · weekdays", nextRun: { localDate: "2030-01-04", dueAt: Date.UTC(2030, 0, 4, 14) },
        nextRuns: [4, 7, 8].map(day => ({ localDate: "2030-01-0" + day, dueAt: Date.UTC(2030, 0, day, 14) })),
      })
      expect(await (await api(key, "automation")).json()).toMatchObject({ rule: null, nextRun: null, runs: [] })
      expect((await save(key, current, { cron: "0 0 31 FEB *" })).status).toBe(400)
      const initial = await (await save(key, current, {})).json() as { rule: { ruleID: string; schemaVersion: number } }
      expect(initial.rule.schemaVersion).toBe(1)
      const update = { ...timing, expectedRuleID: initial.rule.ruleID, expectedRevision: 1, enabled: true, scheduleEnabled: true }
      const migrated = await (await save(key, current, update)).json() as { rule: { revision: number } }
      expect(migrated.rule).toMatchObject({ revision: 2, schemaVersion: 2, cron: timing.cron })
      expect((await save(key, current, { expectedRevision: 2 })).status).toBe(409)
      const same = await save(key, current, { ...update, expectedRevision: 2, cron: " 0  9 * * mon-fri " })
      expect(await same.json()).toMatchObject({ rule: migrated.rule })
      const paused = await save(key, current, { ...update, expectedRevision: 2, scheduleEnabled: false })
      expect(await paused.json()).toMatchObject({ rule: { enabled: true, scheduleEnabled: false, revision: 3 }, nextRun: null })
      const restored = await save(key, current, { ...update, expectedRevision: 3, cron: null })
      expect(await restored.json()).toMatchObject({ rule: { revision: 4, schemaVersion: 1, ruleID: initial.rule.ruleID } })
    } finally { clock.mockRestore() }
  })

  it("admits each minute once through duplicate wakes and persistent queue storage", async () => {
    const key = defaultConversationKey("automation:cron-wakes")
    const anchor = futureAnchor()
    const clock = vi.spyOn(Date, "now").mockReturnValue(anchor.at + 1)
    try {
      const current = await profile(key)
      const created = await save(key, current, { cron: "*/5 * * * *", enabled: true })
      const { rule } = await created.json() as { rule: { ruleID: string; revision: number } }
      const wake = { automationRuleID: rule.ruleID, automationRevision: rule.revision }
      for (const minute of [5, 10]) {
        clock.mockReturnValue(anchor.at + minute * 60_000)
        await runInDurableObject(env.CONVERSATION.getByName(key), async (instance, state) => {
          const automations = Reflect.get(instance, "automations") as { automatic(wake: unknown): Promise<void> }
          await Promise.all([automations.automatic(wake), automations.automatic(wake)])
          expect((await state.storage.get<{ queue?: unknown[] }>("state"))?.queue).toHaveLength(minute / 5)
        })
      }
      const status = await (await api(key, "automation")).json() as { runs: { dueAt: number }[]; nextRun: { dueAt: number } }
      expect(status.runs.map(run => run.dueAt).sort()).toEqual([anchor.at + 300_000, anchor.at + 600_000])
      expect(status.nextRun.dueAt).toBe(anchor.at + 900_000)
    } finally { clock.mockRestore() }
  })
})
