import { env, runInDurableObject } from "cloudflare:test"
import { expect, it, vi } from "vitest"
import { ConversationAutomations, type AutomationScope, type StoredAutomation } from "../src/conversation/automations"
import type { QueueAdmissionOutcome } from "../src/conversation/admissions"
import { AUTOMATION_RUN_LOOKUP_PATH, type AutomationRun } from "../src/workspace-automation"

const storageKey = "conversationAutomation"
const originalTask = "Synthetic private task"
const deliveryText = "Synthetic private Slack reply"

function fixture(storage: DurableObjectStorage) {
  const scope: AutomationScope = { profileID: crypto.randomUUID(), bindingID: null }
  const requestID = crypto.randomUUID()
  const archive = "automationManualOutcome:" + requestID
  let now = Date.UTC(2030, 0, 1, 8)
  const enqueue = vi.fn(async (_task: string): Promise<QueueAdmissionOutcome> => ({
    kind: "enqueued", id: crypto.randomUUID(), position: 1, depth: 1, limit: 5,
  }))
  const deliver = vi.fn(async () => {})
  const schedule = vi.fn(async () => {})
  const automation = () => new ConversationAutomations({
    storage, scope: async () => scope, now: () => now, withLock: task => task(),
    review: { binding: async () => undefined, token: async () => undefined },
    schedule, cancel: async () => {}, enqueueOwned: enqueue, scheduleDelivery: deliver,
    turnStates: async () => new Map(), queuedRunIDs: async () => [],
  })
  function api(method: string, body: object, path = method === "POST" ? "/workspace/automation/run" : "/workspace/automation") {
    return automation().fetch(new Request("https://conversation" + path, {
      method, body: JSON.stringify(body),
    }))
  }
  async function stored() {
    const current = await storage.get<StoredAutomation>(storageKey)
    if (!current) throw new Error("Missing saved schedule")
    return current
  }
  async function save(edit: object = {}) {
    const response = await api("PUT", {
      enabled: true, localTime: "09:00", timeZone: "UTC", task: originalTask, expectedRevision: null,
      expectedProfileID: scope.profileID, expectedBindingID: scope.bindingID, ...edit,
    })
    expect(response.status).toBe(200)
    const { rule } = await stored()
    return { expectedRuleID: rule.ruleID, expectedRevision: rule.revision }
  }
  const run = (input = {}) => api("POST", { requestID, ...input })
  const lookup = (fence: object) => api("POST", { lookupRequestID: requestID, ...fence }, AUTOMATION_RUN_LOOKUP_PATH)
  return { requestID, archive, scope, api, save, stored, run, lookup, enqueue, deliver, schedule,
    wake: (ruleID: string, day: number) => {
      now = Date.UTC(2030, 0, day, 9, 1)
      return automation().automatic({ automationRuleID: ruleID, automationRevision: 1 })
    } }
}

// Seed just the intervening inactive history. The boundary run goes through production admission.
async function fillHistory(storage: DurableObjectStorage, current: StoredAutomation) {
  const [first] = current.runs
  if (!first) throw new Error("Missing manual run")
  const newer = Array.from({ length: 199 }, (_, index): AutomationRun => ({
    runID: crypto.randomUUID(), ruleID: first.ruleID, ruleRevision: first.ruleRevision,
    trigger: "webhook", at: first.at + index + 1, dueAt: null, localDate: null,
    status: "skipped", reason: "event_filtered",
  }))
  await storage.put(storageKey, { ...current, runs: [first, ...newer] })
}

async function checkReplay(f: ReturnType<typeof fixture>, expected: AutomationRun) {
  const fence = { expectedRuleID: expected.ruleID, expectedRevision: expected.ruleRevision }
  const lookup = await f.lookup(fence)
  expect(lookup.status).toBe(200)
  expect(await lookup.json()).toEqual({ run: expected })
  for (const input of [fence, {}]) {
    const replay = await f.run(input)
    expect(replay.status).toBe(200)
    expect(await replay.json()).toEqual({ run: expected })
  }
  for (const change of [{ expectedRevision: 2 }, { expectedRuleID: crypto.randomUUID() }]) {
    const conflict = await f.run({ ...fence, ...change })
    expect(conflict.status).toBe(409)
    expect(await conflict.json()).toMatchObject({ code: "AUTOMATION_RULE_STALE" })
  }
}

it("only checks a missing manual run and recovers one admission after a late original", async () => {
  await runInDurableObject(env.CONVERSATION.getByName("automation:history:lookup"), async (_instance, { storage }) => {
    const f = fixture(storage)
    const fence = await f.save()
    const recorded = await f.stored()
    f.schedule.mockClear()

    const missing = await f.lookup(fence)
    expect(missing.status).toBe(404)
    expect(await missing.json()).toMatchObject({ code: "AUTOMATION_RUN_UNCONFIRMED" })
    expect((await f.lookup({ ...fence, lookupRequestID: "bad" })).status).toBe(400)
    expect((await f.lookup({ ...fence, requestID: f.requestID })).status).toBe(400)
    expect((await f.api("POST", { ...fence, lookupRequestID: f.requestID })).status).toBe(400)
    expect(await f.stored()).toEqual(recorded)
    expect(await storage.get(f.archive)).toBeUndefined()
    expect(f.enqueue).not.toHaveBeenCalled()
    expect(f.schedule).not.toHaveBeenCalled()
    expect(f.deliver).not.toHaveBeenCalled()

    const explicitRetry = await f.run(fence)
    const admitted = await explicitRetry.json<{ run: AutomationRun }>()
    expect(explicitRetry.status).toBe(200)
    expect(admitted.run).toMatchObject({ status: "queued", turnID: expect.any(String) })
    const lateOriginal = await f.run(fence)
    expect(await lateOriginal.json()).toEqual(admitted)
    await checkReplay(f, admitted.run)
    expect(f.enqueue).toHaveBeenCalledTimes(1)
  })
})

it.each(["queued", "blocked"])("replays a %s manual run across a rule edit and the 200-run history boundary", async status => {
  await runInDurableObject(env.CONVERSATION.getByName("automation:history:" + status), async (_instance, { storage }) => {
    const f = fixture(storage)
    const fence = await f.save()
    const slackDestination = { workspaceHost: "fixture.test", channelID: "CTEST", rootTs: "1.0", url: "https://fixture.test" }
    await storage.put(storageKey, { ...await f.stored(), slackDestination })
    if (status === "blocked") f.enqueue.mockResolvedValueOnce({ kind: "queue_full", depth: 5, limit: 5 })
    const { run } = await (await f.run(fence)).json<{ run: AutomationRun }>()
    expect(run).toMatchObject({ status, ruleRevision: 1, slackDelivery: "pending" })
    expect(f.deliver).toHaveBeenCalledTimes(1)
    const current = await f.stored()
    const delivered = { ...run, slackDelivery: "delivered" as const }
    current.runs[0] = { ...current.runs[0], ...delivered, deliveryText, deliveryAttempts: 1 }
    await fillHistory(storage, current)
    expect((await f.stored()).runs).toHaveLength(200)
    await checkReplay(f, delivered)
    const edited = await f.save({ ...fence, task: "Edited task" })
    await checkReplay(f, delivered)
    const next = await f.run({ ...edited, requestID: crypto.randomUUID() })
    expect(await next.json()).toMatchObject({ run: { status: "queued", ruleRevision: 2 } })
    const { runs } = await f.stored()
    expect(runs).toHaveLength(200)
    expect(runs.some(entry => entry.runID === run.runID)).toBe(false)
    const outcome = JSON.stringify(await storage.get(f.archive))
    expect(outcome).toContain(run.runID)
    for (const field of [originalTask, "Edited task", deliveryText, "deliveryAttempts", slackDestination.url]) {
      expect(outcome).not.toContain(field)
    }
    await checkReplay(f, delivered)
    f.scope.bindingID = crypto.randomUUID()
    expect((await f.lookup(fence)).status).toBe(409)
    const missingInOldScope = await f.lookup({ ...edited, lookupRequestID: crypto.randomUUID() })
    expect(missingInOldScope.status).toBe(409)
    expect((await f.run()).status).toBe(409)
    expect(f.enqueue.mock.calls.map(([task]) => task)).toEqual([originalTask, "Edited task"])
    expect(f.deliver).toHaveBeenCalledTimes(1)
  })
})

it("rolls back archival with a failed wake, then admits each legitimate occurrence once", async () => {
  await runInDurableObject(env.CONVERSATION.getByName("automation:history:wake"), async (_instance, { storage }) => {
    const f = fixture(storage)
    const { expectedRuleID } = await f.save()
    const { run } = await (await f.run()).json<{ run: AutomationRun }>()
    await fillHistory(storage, await f.stored())
    f.schedule.mockRejectedValueOnce(new Error("synthetic wake failure"))
    await expect(f.wake(expectedRuleID, 1)).rejects.toThrow("synthetic wake failure")
    expect(await storage.get(f.archive)).toBeUndefined()
    expect((await f.stored()).runs[0]?.runID).toBe(run.runID)
    await f.wake(expectedRuleID, 1)
    expect(await storage.get(f.archive)).toBeDefined()
    await checkReplay(f, run)
    await f.wake(expectedRuleID, 1)
    await f.wake(expectedRuleID, 2)
    const { runs } = await f.stored()
    expect(runs.filter(entry => entry.trigger === "scheduled").map(entry => entry.localDate)).toEqual(["2030-01-01", "2030-01-02"])
    expect(f.enqueue).toHaveBeenCalledTimes(4) // Manual, rolled-back wake, and two committed dates.
  })
})

it("protects a removed rule's manual ID from a replacement and fails closed on malformed history", async () => {
  await runInDurableObject(env.CONVERSATION.getByName("automation:history:replacement"), async (_instance, { storage }) => {
    const f = fixture(storage)
    const fence = await f.save()
    expect((await f.run(fence)).status).toBe(200)
    expect((await f.api("DELETE", fence)).status).toBe(200)
    expect((await f.lookup(fence)).status).toBe(409)
    const replacement = await f.save({ expectedRuleID: null })
    expect(replacement.expectedRuleID).not.toBe(fence.expectedRuleID)
    expect((await f.lookup(fence)).status).toBe(409)
    expect((await f.run(replacement)).status).toBe(409)
    await storage.put(f.archive, { broken: true })
    const unreadable = await f.lookup(fence)
    expect(unreadable.status).toBe(503)
    const failure = await f.run(replacement)
    expect(failure.status).toBe(503)
    expect(await failure.json()).toMatchObject({ code: "AUTOMATION_HISTORY_UNAVAILABLE" })
    expect(f.enqueue).toHaveBeenCalledTimes(1)
  })
})

it("keeps a legacy manual receipt bound to its original profile through a rebind and rollover", async () => {
  await runInDurableObject(env.CONVERSATION.getByName("automation:history:rebind"), async (_instance, { storage }) => {
    const f = fixture(storage)
    const fence = await f.save()
    expect((await f.run(fence)).status).toBe(200)
    const current = await f.stored()
    const [original] = current.runs
    if (!original) throw new Error("Missing manual run")
    delete original.scopeDigest
    await fillHistory(storage, current)
    f.scope.profileID = crypto.randomUUID()
    const updated = await f.save(fence)
    expect((await f.run(fence)).status).toBe(409)
    expect((await f.run()).status).toBe(409)
    expect((await f.run({ ...updated, requestID: crypto.randomUUID() })).status).toBe(200)
    expect(await storage.get(f.archive)).toBeDefined()
    expect((await f.run()).status).toBe(409)
    expect(f.enqueue).toHaveBeenCalledTimes(2)
  })
})
