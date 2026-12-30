import { env, runInDurableObject } from "cloudflare:test"
import { expect, it, onTestFinished, vi } from "vitest"
import type { Conversation } from "../src/conversation"
import type { ConversationAdmissions, ConversationAdmissionsOptions } from "../src/conversation/admissions"
import type { ConversationScheduler, ConversationSchedulerOptions } from "../src/conversation/scheduler"
import { TURN_DEADLINE_CLOCK_KEY } from "../src/conversation/turn-deadline-clock"
import { conversationKey } from "../src/tenancy"
import { newTurn, turnDigest } from "../src/turns"
import { agentSettingsName, DEFAULT_AGENT, type SettingsHandle } from "../src/vault"
import { driveConversationJobs } from "./helpers/conversation-jobs"
import { assertNoAccountingWrite, qualificationLedger, scopedAccountingRows } from "./helpers/qualification-ledger"

const minute = 60_000
const settings = () => env.SETTINGS.getByName(agentSettingsName(DEFAULT_AGENT))
const restored = { enabled: true, maxActiveMs: 75 * minute, maxWallMs: 120 * minute, stopAfterMs: 50 * minute }
type Prompt = ConversationAdmissionsOptions["prompt"]

async function configure(turnDeadline: typeof restored) {
  const response = await settings().fetch("https://settings/put", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ streaming: false, turnDeadline }),
  })
  await response.arrayBuffer()
  expect(response.status).toBe(200)
}

function refusePolicyRead(instance: Conversation) {
  const real = Reflect.get(instance, "settingsDO") as SettingsHandle
  const refusal = vi.fn(() => new Response(null, { status: 503 }))
  const proxy: SettingsHandle = {
    async fetch(input, init) {
      const url = new URL(input instanceof Request ? input.url : input.toString())
      return url.pathname === "/get" ? refusal() : real.fetch(input, init)
    },
  }
  Object.defineProperty(instance, "settingsDO", { configurable: true, value: proxy })
  return refusal
}

async function open(instance: Conversation, prompt: Prompt) {
  const admissions = Reflect.get(instance, "admissions") as ConversationAdmissions
  const options = Reflect.get(admissions, "options") as ConversationAdmissionsOptions
  const scheduler = Reflect.get(instance, "scheduler") as ConversationScheduler
  const { work } = Reflect.get(scheduler, "options") as ConversationSchedulerOptions
  options.session.ensure = async () => {
    await options.store.patch({ sessionID: "ses_retry" })
    return "ses_retry"
  }
  options.session.baseline = async () => undefined
  options.prompt = prompt
  await (await instance.fetch(new Request("https://conversation/health"))).arrayBuffer()
  return { admissions, store: options.store, scheduler, work, retry: () => scheduler.capability.getPayload("admission:retry") }
}

async function enqueue(admissions: ConversationAdmissions, text: string) {
  const digest = await turnDigest({ text, delivery: "queue" })
  const turn = newTurn({ state: "queued", delivery: "queue", digest })
  const idempotencyKey = "queued-" + text
  const receipt = await admissions.enqueue(text, undefined, { turn, idempotencyKey })
  if (receipt.kind !== "enqueued") throw new Error("Expected queued turn")
  return { entry: { id: receipt.id, text, idempotencyKey, turnID: turn.id }, key: { turnID: turn.id, digest } }
}

async function refuseHead(instance: Conversation, storage: DurableObjectStorage, prompt: Prompt) {
  const { admissions, store, retry } = await open(instance, prompt)
  const refused = refusePolicyRead(instance)
  const a = await enqueue(admissions, "A")
  await driveConversationJobs(instance, storage, ["admission:retry"], { queued: true })
  expect(refused).toHaveBeenCalled()
  const wake = retry()
  const hold = (await store.get()).budgetReservation
  if (!wake || !hold?.date) throw new Error("Expected a dated hold and retry")
  expect(hold).toMatchObject({ dispatched: false, queueID: a.entry.id, date: new Date().toISOString().slice(0, 10) })
  expect(wake).toMatchObject({ queueID: a.entry.id, reason: "queue-session-retry" })
  expect(wake.dueAt).toBeGreaterThan(Date.now())
  const b = await enqueue(admissions, "B")
  const c = await enqueue(admissions, "C")
  const { queue, turnKeys, budgetReservation, phase } = await store.get()
  expect(phase).toBe("queued")
  expect(budgetReservation).toEqual(hold)
  expect(queue).toMatchObject([{ ...a.entry, attempts: 1, nextAttemptAt: wake.dueAt }, b.entry, c.entry])
  expect(turnKeys).toMatchObject({ "queued-A": a.key, "queued-B": b.key, "queued-C": c.key })
  expect(retry()).toEqual(wake)
  expect(await storage.get(TURN_DEADLINE_CLOCK_KEY)).toBeUndefined()
  return { a: a.entry, b: b.entry, queue, turnKeys, hold, wake, date: hold.date }
}

it("recovers a queued deadline read failure after restart on the original hold and ignores the old head's retry", async () => {
  onTestFinished(() => { vi.useRealTimers() })
  // Round forward so both samples share a UTC day without backdating native alarms.
  const enqueuedAt = Math.ceil(vi.getRealSystemTime() / 1000) * 1000
  const dispatchedAt = enqueuedAt + 500
  vi.setSystemTime(enqueuedAt)
  const name = conversationKey(DEFAULT_AGENT, "C1:deadline-retry-" + crypto.randomUUID())
  const fresh = () => env.CONVERSATION.getByName(name)
  const conversationID = fresh().id.toString()
  const ledger = () => runInDurableObject(settings(), async (_, { storage }) =>
    scopedAccountingRows(await storage.list({ limit: 1000 }), conversationID))
  const prompts: Parameters<Prompt>[] = []
  const prompt: Prompt = async (...args) => { prompts.push(args) }
  await configure({ enabled: true, maxActiveMs: 60 * minute, maxWallMs: 90 * minute, stopAfterMs: 40 * minute })
  const saved = await runInDurableObject(fresh(), (instance, { storage }) => refuseHead(instance, storage, prompt))
  const { a, b, queue, turnKeys, hold, date, wake } = saved
  const [savedA, savedB] = queue ?? []
  if (!savedA || !savedB) throw new Error("Missing saved queue head or successor")
  expect(savedA.enqueuedAt).toBe(enqueuedAt)
  const { reservationID } = hold
  const before = await ledger()
  qualificationLedger(before, { conversationID, reservationID, date }, "held")
  expect(prompts).toEqual([])
  await expect(runInDurableObject(fresh(), (_, state) => state.abort())).rejects.toThrow(/called abort/i)
  await configure(restored)
  assertNoAccountingWrite(before, await ledger())
  await runInDurableObject(fresh(), async (instance, { storage }) => {
    const { store, scheduler, work, retry } = await open(instance, prompt)
    expect(await store.get()).toMatchObject({ phase: "queued", queue, turnKeys, budgetReservation: hold })
    expect(retry()).toEqual(wake)
    expect(await storage.get(TURN_DEADLINE_CLOCK_KEY)).toBeUndefined()
    expect(prompts).toEqual([])
    vi.setSystemTime(dispatchedAt)
    await driveConversationJobs(instance, storage, ["admission:retry"], { queued: true })
    const state = await store.get()
    expect(state).toMatchObject({
      phase: "running", turnID: a.turnID, runStartedAt: dispatchedAt, turnKeys, queue: queue?.slice(1),
      budgetReservation: { reservationID, date, dispatched: true },
    })
    expect(await store.getTurn(a.turnID)).toMatchObject({ state: "running", reservationID, id: a.turnID })
    const clock = await storage.get(TURN_DEADLINE_CLOCK_KEY)
    expect(clock).toMatchObject({
      turnID: a.turnID, reservationID, reservationDate: date, runStartedAt: state.runStartedAt,
      maxActiveMs: restored.maxActiveMs,
      policy: { warnAfterMs: 20 * minute, steerAfterMs: 30 * minute, stopAfterMs: restored.stopAfterMs, wallAfterMs: restored.maxWallMs },
    })
    const next = retry()
    if (!next) throw new Error("Missing next admission wake")
    expect(next.queueID).toBe(b.id)
    expect(prompts).toEqual([["ses_retry", a.text, reservationID, "http", date]])
    // Replay at the domain handler without replacing B's durable job. Only B is eligible for rescheduling.
    expect(await scheduler.isCurrent(wake)).toBe(true)
    const later = { rescheduleAt: savedB.nextAttemptAt }
    expect(await work.admissionRetry(next)).toEqual(later)
    expect(await work.admissionRetry({ ...wake, queueID: b.id })).toEqual(later)
    expect(await work.admissionRetry(wake)).toBeUndefined()
    expect(retry()).toEqual(next)
    expect(await store.get()).toEqual(state)
    expect(await storage.get(TURN_DEADLINE_CLOCK_KEY)).toEqual(clock)
    expect(prompts).toEqual([["ses_retry", a.text, reservationID, "http", date]])
  })
  assertNoAccountingWrite(before, await ledger())
})
