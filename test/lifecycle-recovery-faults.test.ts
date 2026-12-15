import { describe, expect, it } from "vitest"
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test"
import type { Conversation } from "../src/conversation"
import { ConversationStore, type ConversationState, type KeyValueStorage } from "../src/state"
import { newTurn } from "../src/turns"
import { TURN_TIMEOUT_MS } from "../src/lifecycle"
import { operatorQuiescenceDigest } from "../src/operator-reconciliation"
import { brokerState } from "../src/provider-channel/repository-turn"
import { accountingPolicyConfig, accountingPolicyStart } from "./helpers/accounting-policy"
import { driveConversationJobs } from "./helpers/conversation-jobs"

const settings = () => env.SETTINGS.getByName("tenant:default:agent:default")
const stub = (key: string) => env.CONVERSATION.getByName(`C1:${key}`)

function queueTransport(prompts: { count: number }) {
  return (port: number) => ({
    async fetch(input: Request | string | URL): Promise<Response> {
      const request = input instanceof Request ? input : new Request(input)
      const url = new URL(request.url)
      const json = (body: unknown, status = 200) => Response.json(body, { status })
      if (port === 4001) {
        if (url.pathname === "/status") return json({ initialized: true })
        if (url.pathname === "/configure") return json({ ok: true })
        if (url.pathname === "/start") return json(accountingPolicyStart)
        if (url.pathname === "/checkpoint") return new Response(null, { status: 204 })
        return json({ error: "not found" }, 404)
      }
      if (url.pathname === "/api/config") return json(accountingPolicyConfig)
      if (url.pathname === "/api/model") return json({ data: { model: [] } })
      if (url.pathname === "/api/session") return json({ data: { id: "ses_queue_recovery" } })
      if (url.pathname === "/api/session/ses_queue_recovery/model") return new Response(null, { status: 204 })
      if (url.pathname === "/api/session/ses_queue_recovery/prompt") {
        prompts.count++
        return json({ data: {} })
      }
      if (url.pathname.endsWith("/context")) return json({ data: [] })
      if (url.pathname.endsWith("/permission")) return json({ data: [] })
      if (url.pathname === "/api/event") return new Response(null, { status: 200 })
      return json({ error: "not found" }, 404)
    },
  })
}

async function reserve(conversationID: string, reservationID: string) {
  const response = await settings().fetch("https://settings/usage/reserve", {
    method: "POST",
    body: JSON.stringify({ conversationID, reservationID, costUSD: 0.1 }),
  })
  if (!response.ok) throw new Error(`hold setup failed: ${response.status}`)
  return await response.json() as { date: string }
}

async function recovery(instance: Conversation, action?: string, expectedSnapshotID?: string) {
  return instance.fetch(new Request("https://conversation/recovery", action === undefined
    ? { method: "GET" }
    : {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action, expectedSnapshotID }),
      }))
}

function recoveryContainer(instance: Conversation) {
  const container = { running: true, async destroy() { this.running = false }, async setInactivityTimeout() {} }
  Object.defineProperty((instance as unknown as { ctx: object }).ctx, "container", { configurable: true, value: container })
  return container
}

async function trackedHold(instance: Conversation, runtime: DurableObjectState) {
  const conversationID = runtime.id.toString()
  const sessionID = "ses_tracked_recovery"
  const runStartedAt = Date.now() - TURN_TIMEOUT_MS - 60_000
  const turn = newTurn({ delivery: "queue", digest: "tracked", state: "running", acceptedAt: runStartedAt })
  const reservationID = "reservation-" + turn.id
  const { date } = await reserve(conversationID, reservationID)
  const prompts = { count: 0 }
  instance.transport = queueTransport(prompts)
  const container = recoveryContainer(instance)
  await runtime.storage.put("state", {
    sessionID, phase: "running", runStartedAt, turnID: turn.id,
    turns: [{ ...turn, startedAt: runStartedAt, reservationID, sessionID }],
    budgetReservation: { reservationID, date, dispatched: true },
    seen: [], pending: {},
  } satisfies ConversationState)
  const ledger = async (owner = reservationID) => {
    const query = new URLSearchParams({ conversationID, reservationID: owner })
    const result = await settings().fetch("https://settings/usage/cutover?" + query)
    expect(result.status).toBe(200)
    return result.json<{ rows: unknown[]; holds: unknown[]; retirement?: unknown }>()
  }
  const inspect = await (await recovery(instance)).json<{ snapshotID: string; actions: string[] }>()
  expect(inspect.actions).toContain("abandon")
  return { turnID: turn.id, conversationID, sessionID, reservationID, date, container, prompts, ledger, snapshotID: inspect.snapshotID }
}

async function reconcileTrackedUsage(f: Awaited<ReturnType<typeof trackedHold>>, receiptID: string) {
  const { conversationID, sessionID, reservationID, date } = f
  const endpoint = "https://settings/usage/reconciliation"
  const query = new URLSearchParams({ conversationID, sessionID, reservationID })
  const preview = await settings().fetch(endpoint + "?" + query)
  const { snapshotID } = await preview.json<{ snapshotID: string }>()
  const quiescence = {
    sessionID, runtimeGeneration: "test-generation", contextDigest: "c".repeat(64),
    waited: true, inboxEmpty: true, permissionsEmpty: true, formsEmpty: true,
  } as const
  const result = await settings().fetch(endpoint, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      receiptID, conversationID, sessionID, reservationID, originDate: date, usageDate: date,
      expectedLedgerSnapshotID: snapshotID, expectedLocalSnapshotID: f.snapshotID,
      quiescence, quiescenceDigest: await operatorQuiescenceDigest(quiescence),
      kind: "observed_actual", actualCostUSD: 0.02, input: 20, output: 5, assistantMessageID: "msg-observed",
      evidenceReference: "fixture", evidenceSHA256: "b".repeat(64), operator: "test", approvalReference: "synthetic",
    }),
  })
  expect(result.status).toBe(200)
  expect(await result.json()).toMatchObject({ receipt: { receiptID, kind: "observed_actual" } })
}

async function expectAbandoned(instance: Conversation, id: string, text?: string) {
  const get = (path: string) => instance.fetch(new Request("https://conversation/turns" + path))
  const expected = {
    id, state: "failed", failureReason: "operator_abandoned", accounting: { state: "unknown" },
    cancellation: { requested: true, observedStop: false, settled: true },
    recovery: { available: false, restored: false },
  }
  const output = text ? { available: true, replay: "retained" } : { available: false, replay: text === "" ? "none" : "expired" }
  const detail = await (await get("/" + id)).json()
  const list = await (await get("")).json()
  const reply = await get("/" + id + "/reply")
  expect(reply.headers.get("cache-control")).toBe("no-store")
  expect(await reply.json()).toEqual({ ...output, reply: text ?? "" })
  expect({ detail, list }).toMatchObject({
    detail: { turn: { ...expected, output } },
    list: { phase: "idle", activeTurnID: null, turns: [expected] },
  })
}

function interceptRetirement(instance: Conversation, afterRelease?: () => Promise<void>) {
  const original = Reflect.get(instance, "settingsDO") as ReturnType<typeof settings>
  let attempts = 0
  Object.defineProperty(instance, "settingsDO", { configurable: true, value: {
    async fetch(input: Request | string | URL, init?: RequestInit) {
      if (new URL(input instanceof Request ? input.url : input).pathname === "/usage/release") {
        attempts++
        if (!afterRelease) return Response.json({ error: "release refused" }, { status: 503 })
        const response = await original.fetch(input, init)
        if (response.ok) await afterRelease()
        return response
      }
      return original.fetch(input, init)
    },
  } })
  return () => attempts
}

async function failTerminalWriteOnce(instance: Conversation, id: string, snapshotID: string) {
  const store = Reflect.get(instance, "store") as { storage: KeyValueStorage }
  const storage = store.storage
  let injected = false
  store.storage = {
    get: <T>(key: string) => storage.get<T>(key),
    delete: key => storage.delete(key),
    async put(key, value) {
      const state = key === "state" ? value as ConversationState : undefined
      if (!injected && !state?.budgetReservation && state?.turns?.some(turn => turn.id === id && turn.state === "failed")) {
        injected = true
        throw new Error("terminal state persistence refused")
      }
      await storage.put(key, value)
    },
  }
  try {
    const response = await recovery(instance, "abandon", snapshotID)
    expect(injected).toBe(true)
    return response
  } finally {
    store.storage = storage
  }
}

describe("Conversation recovery fault regressions", () => {
  it.each([
    { kind: "absent", text: undefined },
    { kind: "empty", text: "" },
    { kind: "partial", text: "unfinished answer" },
  ])("abandons a tracked dispatch without asserting final usage (reply=$kind)", async ({ kind, text }) => {
    await runInDurableObject(stub("tracked-abandon-" + kind), async (instance, runtime) => {
      const f = await trackedHold(instance, runtime)
      const store = new ConversationStore(runtime.storage)
      if (text !== undefined) await store.appendEvent({ type: "assistant", text, turnID: f.turnID })
      expect(await f.ledger()).toMatchObject({ rows: [], holds: [{ reservationID: f.reservationID, costUSD: 0.1 }] })
      const response = await recovery(instance, "abandon", f.snapshotID)
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ ok: true, abandoned: true })
      expect(f.container.running).toBe(false)
      expect((await store.get()).budgetReservation).toBeUndefined()
      expect(await f.ledger()).toMatchObject({
        rows: [], holds: [],
        retirement: { conversationID: f.conversationID, reservationID: f.reservationID, date: f.date, reason: "released", released: true },
      })
      expect((await recovery(instance, "abandon", f.snapshotID)).status).toBe(409)
      expect(f.prompts.count).toBe(0)
      await expectAbandoned(instance, f.turnID, text)
    })
  })

  it("preserves a verified interruption when an operator retires an exhausted settlement", async () => {
    await runInDurableObject(stub("tracked-verified-stop"), async (instance, runtime) => {
      const f = await trackedHold(instance, runtime)
      const store = new ConversationStore(runtime.storage)
      const turn = await store.transitionTurn(f.turnID, { executionBaseline: 4 })
      if (!turn?.sessionID) throw new Error("missing tracked session")
      const sessionID = turn.sessionID
      await store.markTurnStopRequested(f.turnID)
      await store.patch({ usageExecution: { sessionID, startedSeq: 5, latestStepSeq: 6, terminalSeq: 7, terminalOutcome: "interrupted" } })
      await store.observeTurnStop(f.turnID)
      const stop = (await store.getTurn(f.turnID))?.cancellation
      expect(stop).toMatchObject({ verified: true, observedStop: true, settled: false })
      const now = Date.now()
      await store.patch({
        phase: "idle", runStartedAt: undefined, settlementError: "release was not acknowledged",
        settlementProgress: { pausedAt: now, lastAttemptAt: now, attempts: 2, exhausted: true },
        closedTurn: { at: now, reason: "settlement_expired", sessionID },
      })
      const preview = await (await recovery(instance)).json<{ snapshotID: string; actions: string[] }>()
      expect(preview.actions).toContain("abandon")
      expect((await recovery(instance, "abandon", preview.snapshotID)).status).toBe(200)
      expect((await store.getTurn(f.turnID))?.cancellation).toEqual({ ...stop, settled: true })
      expect(await f.ledger()).toMatchObject({ rows: [], holds: [], retirement: { reason: "released", released: true } })
      const url = "https://conversation/turns"
      const list = await (await instance.fetch(new Request(url))).json()
      const detail = await (await instance.fetch(new Request(url + "/" + f.turnID))).json()
      const progress = { turnID: f.turnID, kind: "stop_confirmed" }
      const expected = {
        id: f.turnID, state: "cancelled", accounting: { state: "unknown" },
        cancellation: { requested: true, observedStop: true, settled: true },
      }
      expect(list).toMatchObject({ lastProgress: progress, turns: [expected] })
      expect(detail).toMatchObject({ turn: { ...expected, progress } })
      expect(list).not.toHaveProperty("turns.0.failureReason")
      expect(detail).not.toHaveProperty("turn.failureReason")
    })
  })

  it.each([
    { condition: "stale snapshot", status: 409 },
    { condition: "failed stop", status: 503 },
    { condition: "failed lease release", status: 503 },
    { condition: "failed retirement", status: 503 },
    { condition: "force_stop only", status: 200 },
  ])("keeps the tracked turn and hold intact after $condition", async ({ condition, status }) => {
    await runInDurableObject(stub("tracked-" + condition), async (instance, runtime) => {
      const f = await trackedHold(instance, runtime)
      const store = new ConversationStore(runtime.storage)
      const original = await store.getTurn(f.turnID)
      if (condition === "failed stop") f.container.destroy = async () => { throw new Error("stop refused") }
      if (condition === "failed lease release") {
        const leases = Reflect.get(instance, "leases") as { releaseAfterStop(): Promise<boolean> }
        leases.releaseAfterStop = async () => false
      }
      const attempts = condition === "failed retirement" ? interceptRetirement(instance) : undefined
      const snapshot = condition === "stale snapshot" ? "0".repeat(64) : f.snapshotID
      const action = condition === "force_stop only" ? "force_stop" : "abandon"
      const response = await recovery(instance, action, snapshot)
      expect(response.status).toBe(status)
      expect(await response.json()).not.toHaveProperty("abandoned", true)
      if (attempts) expect(attempts()).toBe(1)
      expect(f.container.running).toBe(condition === "failed stop" || condition === "stale snapshot")
      expect(await store.getTurn(f.turnID)).toEqual(original)
      expect(await store.get()).toMatchObject({ turnID: f.turnID, budgetReservation: { reservationID: f.reservationID } })
      expect(await f.ledger()).toMatchObject({ rows: [], holds: [{ reservationID: f.reservationID, costUSD: 0.1 }] })
      expect(f.prompts.count).toBe(0)
    })
  })

  it.each(["turn ID", "start time"])("rejects a stale %s even if the hold is unchanged and still overdue", async change => {
    await runInDurableObject(stub("tracked-drift-" + change), async (instance, runtime) => {
      const f = await trackedHold(instance, runtime)
      const store = new ConversationStore(runtime.storage)
      const turn = await store.getTurn(f.turnID)
      if (!turn?.startedAt) throw new Error("missing tracked dispatch")
      const id = change === "turn ID" ? "turn_replacement" : turn.id
      const startedAt = change === "start time" ? turn.startedAt + 1000 : turn.startedAt
      const replacement = { ...turn, id, startedAt }
      await store.patch({ turnID: id, runStartedAt: startedAt, turns: [replacement] })
      expect((await recovery(instance, "abandon", f.snapshotID)).status).toBe(409)
      expect(f.container.running).toBe(true)
      expect(await store.get()).toMatchObject({ turnID: id, turns: [replacement], budgetReservation: { reservationID: f.reservationID } })
      expect(await f.ledger()).toMatchObject({ rows: [], holds: [{ reservationID: f.reservationID }] })
    })
  })

  it.each(["stop", "release"])("does not abandon the successor that takes ownership during %s", async boundary => {
    await runInDurableObject(stub("tracked-swap-" + boundary), async (instance, runtime) => {
      const f = await trackedHold(instance, runtime)
      const store = new ConversationStore(runtime.storage)
      const original = await store.getTurn(f.turnID)
      if (!original) throw new Error("missing original dispatch")
      const reservationID = "next-" + f.reservationID
      const next = { ...original, id: "turn_successor", reservationID, startedAt: Date.now() }
      const turns = [{ ...original, state: "completed" as const, finishedAt: Date.now() }, next]
      const installNext = async () => {
        const { date } = await reserve(f.conversationID, reservationID)
        await store.patch({
          turnID: next.id, turns, phase: "running", runStartedAt: next.startedAt,
          budgetReservation: { reservationID, date, dispatched: true },
        })
      }
      if (boundary === "stop") {
        f.container.destroy = async () => {
          f.container.running = false
          const release = await settings().fetch("https://settings/usage/release", {
            method: "POST", body: JSON.stringify({ conversationID: f.conversationID, reservationID: f.reservationID, date: f.date }),
          })
          if (!release.ok) throw new Error("original release failed")
          await installNext()
        }
      } else interceptRetirement(instance, installNext)
      const response = await recovery(instance, "abandon", f.snapshotID)
      expect(boundary === "stop" ? [409] : [409, 503]).toContain(response.status)
      expect(await response.json()).not.toHaveProperty("abandoned", true)
      const state = await store.get()
      expect(state).toMatchObject({ phase: "running", turnID: next.id, budgetReservation: { reservationID, dispatched: true } })
      expect(state.turns).toEqual(turns)
      expect(await f.ledger(reservationID)).toMatchObject({ rows: [], holds: [{ reservationID, costUSD: 0.1 }] })
      expect(f.prompts.count).toBe(0)
    })
  })

  it("refuses false success and retries a failed terminal write against the original retirement", async () => {
    await runInDurableObject(stub("tracked-write-retry"), async (instance, runtime) => {
      const f = await trackedHold(instance, runtime)
      const store = new ConversationStore(runtime.storage)
      const original = await store.getTurn(f.turnID)
      const response = await failTerminalWriteOnce(instance, f.turnID, f.snapshotID)
      expect(response.status).toBe(503)
      expect(await response.json()).toMatchObject({ retryable: true })
      expect(await store.getTurn(f.turnID)).toEqual(original)
      expect(await store.get()).toMatchObject({ turnID: f.turnID, budgetReservation: { reservationID: f.reservationID } })
      const ledger = await f.ledger()
      expect(ledger).toMatchObject({ rows: [], holds: [], retirement: { reservationID: f.reservationID, reason: "released", released: true } })
      const fresh = await (await recovery(instance)).json<{ snapshotID: string; actions: string[] }>()
      expect(fresh.actions).toContain("abandon")
      expect((await recovery(instance, "abandon", fresh.snapshotID)).status).toBe(200)
      await expectAbandoned(instance, f.turnID)
      expect((await f.ledger()).retirement).toEqual(ledger.retirement)
      expect(f.prompts.count).toBe(0)
    })
  })

  it.each(["before", "during"])("respects usage reconciled %s the stop instead of recording abandonment", async timing => {
    await runInDurableObject(stub("tracked-reconciled-" + timing), async (instance, runtime) => {
      const f = await trackedHold(instance, runtime)
      const receiptID = crypto.randomUUID()
      const store = new ConversationStore(runtime.storage)
      const original = await store.getTurn(f.turnID)
      if (timing === "before") await reconcileTrackedUsage(f, receiptID)
      else f.container.destroy = async () => {
        f.container.running = false
        await reconcileTrackedUsage(f, receiptID)
      }
      const { snapshotID } = await (await recovery(instance)).json<{ snapshotID: string }>()
      const response = await recovery(instance, "abandon", snapshotID)
      expect(response.status).toBe(timing === "before" ? 409 : 503)
      expect(f.container.running).toBe(timing === "before")
      expect(await store.getTurn(f.turnID)).toEqual(original)
      expect(await store.get()).toMatchObject({ turnID: f.turnID, budgetReservation: { reservationID: f.reservationID } })
      expect(await f.ledger()).toMatchObject({
        rows: [{ costUSD: 0.02, input: 20, output: 5 }], holds: [],
        retirement: { reservationID: f.reservationID, operatorReceiptID: receiptID },
      })
    })
  })

  it.each([
    { kind: "absent reservation", patch: { reservationID: undefined } },
    { kind: "other reservation", patch: { reservationID: "unrelated" } },
    { kind: "other session", patch: { sessionID: "ses_unrelated" } },
  ])("refuses attribution to a tracked dispatch with $kind", async ({ kind, patch }) => {
    await runInDurableObject(stub("tracked-unlinked-" + kind), async (instance, runtime) => {
      const f = await trackedHold(instance, runtime)
      const store = new ConversationStore(runtime.storage)
      const changed = await store.transitionTurn(f.turnID, patch)
      const { snapshotID } = await (await recovery(instance)).json<{ snapshotID: string }>()
      const refusal = await recovery(instance, "abandon", snapshotID)
      expect(refusal.status).toBe(409)
      expect(await refusal.json()).toEqual({ error: "Cannot verify this turn owns the reservation. No turn was abandoned." })
      expect(f.container.running).toBe(true)
      expect(await store.getTurn(f.turnID)).toEqual(changed)
      expect(await store.get()).toMatchObject({ turnID: f.turnID, budgetReservation: { reservationID: f.reservationID } })
      expect(await f.ledger()).toMatchObject({ rows: [], holds: [{ reservationID: f.reservationID }] })
    })
  })

  it.each([false, true])("cleans orphan prompts without rewriting an unrelated terminal turn (hold=%s)", async held => {
    await runInDurableObject(stub("orphan-terminal-" + held), async (instance, runtime) => {
      recoveryContainer(instance)
      instance.transport = queueTransport({ count: 0 })
      const sessionID = "ses_orphan"
      const reservationID = "orphan-reservation"
      const hold = held ? await reserve(runtime.id.toString(), reservationID) : undefined
      const terminal = {
        ...newTurn({ delivery: "queue", digest: "prior", state: "cancelled" }),
        sessionID, reservationID: "prior-reservation", startedAt: 1, finishedAt: 2,
        cancellation: { requested: true, observedStop: true, verified: true, settled: true },
      } as const
      const store = new ConversationStore(runtime.storage)
      await runtime.storage.put("state", {
        phase: "idle", sessionID, turnID: terminal.id, turns: [terminal], seen: [], pending: { orphan: sessionID },
        budgetReservation: hold ? { reservationID, date: hold.date, dispatched: false } : undefined,
        workspaceRepository: {
          schemaVersion: 1, bindingID: crypto.randomUUID(), status: "bound", baseCommit: "a".repeat(40),
          repository: "https://github.com/example/fixture", baseBranch: "main", workingBranch: "work",
        },
      } satisfies ConversationState)
      const broker = { sessionID, allocation: { turnID: terminal.id }, calls: [{ phase: "uncertain" }] }
      await runtime.storage.put(brokerState, broker)
      // The broker masks settlement for readers. The stored stop is still verified and settled.
      expect((await store.get()).turns?.[0]?.cancellation?.settled).toBe(false)
      const preview = await (await recovery(instance)).json<{ snapshotID: string; kind: string }>()
      expect(preview.kind).toBe("orphaned")
      expect((await recovery(instance, "abandon", preview.snapshotID)).status).toBe(200)
      const raw = await runtime.storage.get<ConversationState>("state")
      expect(raw?.pending).toEqual({})
      expect(raw?.budgetReservation).toBeUndefined()
      expect(raw?.turns).toEqual([terminal])
      expect(await runtime.storage.get(brokerState)).toEqual(broker)
    })
  })

  it("recovers a cold stale admission independently, then drains its queued item once", async () => {
    const conversation = stub("recovery-stale-admission-and-queue")
    await runInDurableObject(conversation, async (_instance, runtime) => {
      const admissionAt = Date.now() - 60_000
      const queueDueAt = Date.now() + 60_000
      await runtime.storage.put("state", {
        phase: "admitting",
        admissionID: "admission-stale-1",
        admissionStartedAt: admissionAt,
        queue: [{ id: "queue-stale-1", enqueuedAt: 1, source: "http", text: "queued after recovery", attempts: 0, nextAttemptAt: queueDueAt }],
        seen: [],
        pending: {},
      } satisfies ConversationState)
      // Model an archive created by a pre-Lifecycle version: it still has its
      // physical alarm but no one-time migration marker.
      await runtime.storage.setAlarm(Date.now() + 60_000)
      await runtime.storage.delete("lifecycleLegacyAlarmMigration")
    })

    await evictDurableObject(conversation)
    const result = await runInDurableObject(conversation, async (instance, runtime) => {
      const prompts = { count: 0 }
      instance.transport = queueTransport(prompts)
      // Cold startup must translate the old alarm before state-derived typed
      // deadlines are relied on. Run that one-time bootstrap explicitly.
      await (await instance.fetch(new Request("https://conversation/health"))).text()
      await driveConversationJobs(instance, runtime.storage, ["legacy:bootstrap"])
      const before = runtime.storage.sql.exec<{ id: string; payload: string }>(
        "SELECT id, payload FROM cf_agents_jobs WHERE capability = ? ORDER BY id",
        "conversation-jobs",
      ).toArray()
      await driveConversationJobs(instance, runtime.storage, ["recovery:wake"])
      const afterRecovery = await runtime.storage.get<ConversationState>("state")
      const queueJob = runtime.storage.sql.exec<{ id: string; payload: string }>(
        "SELECT id, payload FROM cf_agents_jobs WHERE id = ? AND capability = ?",
        "admission:retry",
        "conversation-jobs",
      ).toArray()[0]
      await driveConversationJobs(instance, runtime.storage, ["admission:retry"], { queued: true })
      const afterQueue = await runtime.storage.get<ConversationState>("state")
      // A duplicate wake after the queue was consumed must not send it again.
      await driveConversationJobs(instance, runtime.storage, ["admission:retry"], { queued: true })
      return {
        before: before.map((row) => ({ id: row.id, payload: JSON.parse(row.payload) as Record<string, unknown> })),
        afterRecovery,
        queueJob: queueJob ? { id: queueJob.id, payload: JSON.parse(queueJob.payload) as Record<string, unknown> } : undefined,
        afterQueue,
        prompts: prompts.count,
      }
    })

    expect(result.before.map((row) => row.id)).toEqual(["admission:retry", "recovery:wake"])
    expect(result.before.find((row) => row.id === "recovery:wake")?.payload).toMatchObject({
      admissionID: "admission-stale-1",
      reason: "stale-admission-recovery",
    })
    expect(result.before.find((row) => row.id === "admission:retry")?.payload).toMatchObject({
      queueID: "queue-stale-1",
    })
    expect(result.afterRecovery).toMatchObject({ phase: "queued", queue: [{ id: "queue-stale-1" }] })
    expect(result.afterRecovery?.admissionID).toBeUndefined()
    expect(result.queueJob?.payload).toMatchObject({ queueID: "queue-stale-1" })
    expect(result.prompts).toBe(1)
    expect(result.afterQueue?.queue).toEqual([])
  })

  it("unseals and safely rearms dispatched recovery without losing its hold or usage evidence", async () => {
    const conversation = stub("recovery-rearm-sealed-turn")
    const result = await runInDurableObject(conversation, async (instance, runtime) => {
      const conversationID = runtime.id.toString()
      const sessionID = "ses_sealed_recovery"
      const reservationID = "reservation-sealed-recovery"
      const date = new Date().toISOString().slice(0, 10)
      const hold = await reserve(conversationID, reservationID)
      await settings().fetch("https://settings/usage", {
        method: "POST",
        body: JSON.stringify({ conversationID, sessionID, sourceID: "prior-sealed-usage", date, costUSD: 0.025, input: 120, output: 8 }),
      })
      await runtime.storage.put("state", {
        phase: "settling",
        sessionID,
        runStartedAt: Date.now() - 30_000,
        budgetReservation: { reservationID, date: hold.date, dispatched: true },
        usageExecution: { sessionID, startedSeq: 8, terminalSeq: 5, latestStepSeq: 7 },
        usageCursor: { sessionID, seq: 5 },
        seen: [],
        pending: {},
      } satisfies ConversationState)
      await runtime.storage.put("lifecycleJobsSealed", true)

      const preview = await (await recovery(instance)).json() as { kind: string; actions: string[]; snapshotID: string }
      const stale = await recovery(instance, "retry", "0".repeat(64))
      const original = await runtime.storage.get<ConversationState>("state")
      await runtime.storage.put("state", {
        ...original!,
        budgetReservation: { ...original!.budgetReservation!, reservationID: "reservation-stale-owner" },
      })
      const staleOwner = await recovery(instance, "retry", preview.snapshotID)
      await runtime.storage.put("state", original!)
      const first = await recovery(instance, "retry", preview.snapshotID)
      const duplicate = await recovery(instance, "retry", preview.snapshotID)
      const sealed = await runtime.storage.get<boolean>("lifecycleJobsSealed")
      const local = await runtime.storage.get<ConversationState>("state")
      const jobs = runtime.storage.sql.exec<{ id: string; fn: string; payload: string }>(
        "SELECT id, fn, payload FROM cf_agents_jobs WHERE capability = ? ORDER BY id",
        "conversation-jobs",
      ).toArray()
      const ledgerResponse = await settings().fetch(
        `https://settings/usage/cutover?conversationID=${encodeURIComponent(conversationID)}&reservationID=${encodeURIComponent(reservationID)}`,
      )
      const ledger = await ledgerResponse.json() as { rows: Array<Record<string, unknown>>; holds: Array<Record<string, unknown>> }
      const prompts = { count: 0 }
      instance.transport = queueTransport(prompts)
      await driveConversationJobs(instance, runtime.storage, ["recovery:wake"])
      return {
        preview,
        staleStatus: stale.status,
        staleOwnerStatus: staleOwner.status,
        firstStatus: first.status,
        firstBody: await first.json(),
        duplicateStatus: duplicate.status,
        duplicateBody: await duplicate.json(),
        sealed,
        local,
        jobs: jobs.map((row) => ({ ...row, payload: JSON.parse(row.payload) as Record<string, unknown> })),
        ledger,
        prompts: prompts.count,
      }
    })

    expect(result.preview).toMatchObject({ kind: "dispatched", actions: ["retry"] })
    expect(result.staleStatus).toBe(409)
    expect(result.staleOwnerStatus).toBe(409)
    expect(result.firstStatus).toBe(202)
    expect(result.firstBody).toEqual({ ok: true, scheduled: true })
    expect(result.duplicateStatus).toBe(202)
    expect(result.duplicateBody).toEqual({ ok: true, scheduled: true })
    expect(result.sealed).toBeUndefined()
    expect(result.local).toMatchObject({
      phase: "settling",
      sessionID: "ses_sealed_recovery",
      budgetReservation: { reservationID: "reservation-sealed-recovery", dispatched: true },
      usageExecution: { startedSeq: 8, terminalSeq: 5, latestStepSeq: 7 },
      usageCursor: { seq: 5 },
    })
    // Startup may restore unrelated lifecycle jobs; the duplicate retry must
    // still produce exactly one recovery wake, not a second queued row.
    const wakes = result.jobs.filter((job) => job.id === "recovery:wake")
    expect(wakes).toHaveLength(1)
    expect(wakes[0]).toMatchObject({
      id: "recovery:wake",
      fn: "recoveryWake",
      payload: { reservationID: "reservation-sealed-recovery", sessionID: "ses_sealed_recovery" },
    })
    expect(result.ledger.rows).toEqual([expect.objectContaining({ costUSD: 0.025, input: 120, output: 8 })])
    expect(result.ledger.holds).toEqual([expect.objectContaining({ reservationID: "reservation-sealed-recovery", costUSD: 0.1 })])
    expect(result.prompts).toBe(0)
  })

  it.each([false, true])("retries an exact lost-release-ack retirement without restoring a hold (sealed=%s)", async (sealed) => {
    const conversation = stub(`recovery-released-retirement-${sealed ? "sealed" : "open"}`)
    const result = await runInDurableObject(conversation, async (instance, runtime) => {
      const conversationID = runtime.id.toString()
      const sessionID = "ses_released_retirement"
      const reservationID = "reservation-released-retirement"
      const prompts = { count: 0 }
      instance.transport = queueTransport(prompts)
      const hold = await reserve(conversationID, reservationID)
      const date = hold.date
      await settings().fetch("https://settings/usage", {
        method: "POST",
        body: JSON.stringify({ conversationID, sessionID, sourceID: "actual-before-release-retry", date, costUSD: 0.04, input: 90, output: 6 }),
      })
      const release = await settings().fetch("https://settings/usage/release", {
        method: "POST",
        body: JSON.stringify({ conversationID, reservationID, date }),
      })
      if (!release.ok) throw new Error(`release setup failed: ${release.status}`)
      const releaseReceipt = await release.json() as { retirement?: Record<string, unknown> }
      await runtime.storage.put("state", {
        phase: "settling",
        sessionID,
        runStartedAt: Date.now() - 20_000,
        budgetReservation: { reservationID, date, dispatched: true },
        usageExecution: { sessionID, startedSeq: 5, terminalSeq: 2, latestStepSeq: 4 },
        usageCursor: { sessionID, seq: 2 },
        seen: [],
        pending: {},
      } satisfies ConversationState)
      if (sealed) await runtime.storage.put("lifecycleJobsSealed", true)

      // Unsealed cold startup rehydrates an immediate observation job. Let that
      // harmless read finish before testing the operator retry fence.
      await instance.fetch(new Request("https://conversation/health"))
      if (!sealed) await instance.alarm()
      for (let attempt = 0; attempt < 500; attempt++) {
        const claims = await runtime.storage.get<Record<string, unknown>>("conversationJobClaims")
        if (!claims || Object.keys(claims).length === 0) break
        if (attempt === 499) throw new Error("startup observation did not finish")
        await new Promise((resolve) => setTimeout(resolve, 10))
      }

      const preview = await (await recovery(instance)).json() as { kind: string; actions: string[]; snapshotID: string }
      const retry = await recovery(instance, "retry", preview.snapshotID)
      const retryBody = await retry.json()
      const current = await runtime.storage.get<ConversationState>("state")
      const sealAfter = await runtime.storage.get<boolean>("lifecycleJobsSealed")
      const jobs = runtime.storage.sql.exec<{ id: string; payload: string }>(
        "SELECT id, payload FROM cf_agents_jobs WHERE id = ? AND capability = ?",
        "recovery:wake",
        "conversation-jobs",
      ).toArray()
      const authority = await settings().fetch(
        `https://settings/usage/cutover?conversationID=${encodeURIComponent(conversationID)}&reservationID=${encodeURIComponent(reservationID)}`,
      )
      const ledger = await authority.json() as { rows: Array<Record<string, unknown>>; holds: unknown[]; retirement?: Record<string, unknown> }
      return {
        preview,
        retryStatus: retry.status,
        retryBody,
        current,
        sealAfter,
        jobs: jobs.map((job) => ({ id: job.id, payload: JSON.parse(job.payload) as Record<string, unknown> })),
        ledger,
        releaseReceipt,
      }
    })

    expect(result.releaseReceipt.retirement).toMatchObject({
      conversationID: expect.any(String),
      reservationID: "reservation-released-retirement",
      reason: "released",
      released: true,
    })
    expect(result.preview).toMatchObject({ kind: "dispatched", actions: ["retry"] })
    expect(result.retryStatus, JSON.stringify({ preview: result.preview, retryBody: result.retryBody })).toBe(202)
    expect(result.retryBody).toEqual({ ok: true, scheduled: true })
    expect(result.sealAfter).toBeUndefined()
    expect(result.current).toMatchObject({
      phase: "settling",
      sessionID: "ses_released_retirement",
      budgetReservation: { reservationID: "reservation-released-retirement", dispatched: true },
      usageExecution: { startedSeq: 5, terminalSeq: 2, latestStepSeq: 4 },
      usageCursor: { seq: 2 },
    })
    expect(result.jobs).toHaveLength(1)
    expect(result.jobs[0]).toMatchObject({
      id: "recovery:wake",
      payload: { reservationID: "reservation-released-retirement", sessionID: "ses_released_retirement" },
    })
    expect(result.ledger.rows).toEqual([expect.objectContaining({ costUSD: 0.04, input: 90, output: 6 })])
    expect(result.ledger.holds).toEqual([])
    expect(result.ledger.retirement).toMatchObject({ reason: "released", released: true, reservationID: "reservation-released-retirement" })
  })

  it("offers force_stop for a wedged dispatched turn and refuses when the stop is unconfirmed", async () => {
    const conversation = stub("recovery-force-stop")
    const outcome = await runInDurableObject(conversation, async (instance, runtime) => {
      const id = (instance as unknown as { ctx: { id: { toString(): string } } }).ctx.id.toString()
      const { date } = await reserve(id, "force-stop-reservation")
      await runtime.storage.put("state", {
        sessionID: "ses_wedged",
        phase: "running",
        runStartedAt: Date.now() - 60 * 60_000,
        settlementError: "turn exceeded its time limit; dispatched reservation retained while context is checked",
        budgetReservation: { reservationID: "force-stop-reservation", date, dispatched: true },
        seen: [],
        pending: {},
      } satisfies ConversationState)
      // A container that cannot be destroyed must not be reported as stopped.
      Object.defineProperty((instance as unknown as { ctx: object }).ctx, "container", {
        configurable: true,
        value: { running: true, async destroy() { throw new Error("destroy refused") }, async setInactivityTimeout() {} },
      })
      const inspect = await (await recovery(instance)).json() as { snapshotID: string; actions: string[] }
      const response = await recovery(instance, "force_stop", inspect.snapshotID)
      return { actions: inspect.actions, status: response.status }
    })
    expect(outcome.actions).toContain("force_stop")
    expect(outcome.status).toBe(503)
  })

  it("offers abandon for a wedged dispatched turn and settles it back to idle", async () => {
    const conversation = stub("recovery-abandon")
    const outcome = await runInDurableObject(conversation, async (instance, runtime) => {
      const id = (instance as unknown as { ctx: { id: { toString(): string } } }).ctx.id.toString()
      const { date } = await reserve(id, "abandon-reservation")
      await runtime.storage.put("state", {
        sessionID: "ses_wedged",
        phase: "running",
        runStartedAt: Date.now() - 60 * 60_000,
        settlementError: "turn exceeded its time limit; dispatched reservation retained while context is checked",
        budgetReservation: { reservationID: "abandon-reservation", date, dispatched: true },
        seen: [],
        pending: {},
      } satisfies ConversationState)
      Object.defineProperty((instance as unknown as { ctx: object }).ctx, "container", {
        configurable: true,
        value: { running: true, async destroy() { this.running = false }, async setInactivityTimeout() {} },
      })
      const inspect = await (await recovery(instance)).json() as { snapshotID: string; actions: string[] }
      const response = await recovery(instance, "abandon", inspect.snapshotID)
      const after = await runtime.storage.get<ConversationState>("state")
      return { actions: inspect.actions, status: response.status, phase: after?.phase, reservation: after?.budgetReservation ?? null }
    })
    expect(outcome.actions).toContain("abandon")
    expect(outcome.status).toBe(200)
    expect(outcome.phase).toBe("idle")
    expect(outcome.reservation).toBeNull()
  })
})
