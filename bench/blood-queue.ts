import assert from "node:assert/strict"
import { conversationAdmissionsBackend } from "../src/blood/api-conversation-admissions"
import { DEFAULT_QUEUE_CAPACITY } from "../src/queue"
import { ConversationStore, type KeyValueStorage, type QueuedMessage } from "../src/state"

export function conversation(tenantID: string, index: number) {
  const data = new Map<string, unknown>()
  const storage: KeyValueStorage = {
    async get<T>(key: string) { return structuredClone(data.get(key)) as T | undefined },
    async put(key, value) { data.set(key, structuredClone(value)) },
    async delete(key) { return data.delete(key) },
  }
  return {
    tenantID, storage, store: new ConversationStore(storage), sent: 0, done: 0,
    id(sequence: number) { return `${tenantID}-${index}-${sequence}` },
  }
}

export async function enqueue(store: ConversationStore, id: string, now: number) {
  const turn = { id, queueID: id, digest: id, delivery: "queue", state: "queued", acceptedAt: now } as const
  const { entry, plan } = conversationAdmissionsBackend.admissionEnqueuePrepare<QueuedMessage>({
    id, planNow: now, entryNow: now, text: id, slack: null, options: { turn }, queueLimit: DEFAULT_QUEUE_CAPACITY,
  })
  assert.equal((await store.enqueue(entry, plan.queueLimit)).kind, "enqueued")
  assert.equal((await store.beginTurn(turn)).kind, "created")
  return performance.now()
}

export async function settle(store: ConversationStore, id: string, now: number) {
  const day = new Date(now).toISOString().slice(0, 10)
  await store.ensureBudgetReservation(id, id)
  assert(await store.setBudgetReservationDate(id, day, id))
  assert(await store.markBudgetReservationDispatched(id, day, undefined, { queueID: id }))
  assert.equal((await store.getTurn(id))?.state, "dispatched")
  await store.settleTurnRecord(id, false)
  assert.equal((await store.getTurn(id))?.state, "completed")
  assert(await store.clearBudgetReservation(id, day))
}
