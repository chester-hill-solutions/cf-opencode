import type { KeyValueStorage } from "../src/state"
import type { ConversationTransactionStorage } from "../src/conversation/mutation"
import {
  coalescedConversationJobTime, conversationJobDescriptor, parseConversationJobPayload,
  type ConversationJobKind, type ConversationJobPayload,
} from "../src/conversation/job-descriptors"
import {
  isScopedJob, type ScopedJob, isSupportedSessionJobKind, sessionJobPolicies, type SupportedSessionJobKind,
} from "../src/conversation/job-policies"
import {
  validScopedPayload, validStandaloneWakeToken, WAKE_INDEX_TRANSACTION, type WakeIndexAware,
} from "./standalone-session-wake-index"

export {
  sessionJobCapabilities, sessionJobPolicies, sessionJobPoliciesExhaustive,
  type SessionJobPolicy, type SessionJobPolicyExhaustive, type SessionJobRefusalCode,
} from "../src/conversation/job-policies"

export type ScopedJobs = readonly ScopedJob[]
type SessionJobKind = SupportedSessionJobKind | ScopedJob
const kinds = (Object.keys(sessionJobPolicies) as ConversationJobKind[])
  .filter((kind): kind is SessionJobKind => isSupportedSessionJobKind(kind))
type JobStorage = KeyValueStorage & Partial<Pick<ConversationTransactionStorage, "transaction">>

export interface StandaloneSessionWake {
  version: 1
  kind: SessionJobKind
  token: string
  time: number
  fn: string
  payload: ConversationJobPayload
}

function jobKey(kind: ConversationJobKind, enabled: ScopedJobs): string {
  if (isScopedJob(kind) && enabled.includes(kind)) return "sessionJob:" + kind
  const policy = sessionJobPolicies[kind]
  if (!policy.supported) throw new Error(`Unsupported standalone session job: ${kind} (${policy.code}: ${policy.requires})`)
  return "sessionJob:" + kind
}

function validTime(time: unknown): time is number {
  return typeof time === "number" && Number.isSafeInteger(time) && time >= 0
}

function validWake(wake: StandaloneSessionWake, kind: ConversationJobKind): boolean {
  return wake.version === 1 && wake.kind === kind && wake.fn === conversationJobDescriptor(kind).fn &&
    validStandaloneWakeToken(wake.token) && validTime(wake.time)
}

function scopedPayload(payload: unknown, time: number): ConversationJobPayload {
  if (!validScopedPayload(payload, time)) throw new Error("Invalid standalone session job payload")
  return payload
}

async function getWake(storage: KeyValueStorage, kind: ConversationJobKind, enabled: ScopedJobs): Promise<StandaloneSessionWake | undefined> {
  const row = await storage.get<StandaloneSessionWake>(jobKey(kind, enabled))
  if (row === undefined) return undefined
  if (!row || !validWake(row, kind)) throw new Error("Invalid standalone session job")
  if (isScopedJob(kind)) return { ...row, payload: scopedPayload(row.payload, row.time) }
  const payload = parseConversationJobPayload(row.payload)
  if (payload.dueAt !== row.time || Object.keys(payload).length !== Object.keys(row.payload).length) {
    throw new Error("Invalid standalone session job payload")
  }
  return { ...row, payload }
}

function wakeIndex(storage: KeyValueStorage) {
  return (storage as KeyValueStorage & WakeIndexAware)[WAKE_INDEX_TRANSACTION]
}

/** Bind to the admission transaction, or open a fresh transaction for an independent wake. */
export function standaloneSessionJobs(storage: JobStorage, enabled: ScopedJobs = []) {
  const write = <T>(run: (tx: KeyValueStorage) => Promise<T>) =>
    storage.transaction ? storage.transaction(run) : run(storage)

  const enqueue = (kind: ConversationJobKind, at: number, payload: ConversationJobPayload = {}) => write(async tx => {
    const key = jobKey(kind, enabled)
    if (!validTime(at)) throw new Error("Invalid standalone session job deadline")
    if (isScopedJob(kind)) scopedPayload(payload, at)
    const prior = isScopedJob(kind) ? undefined : await getWake(tx, kind, enabled)
    const { fn } = conversationJobDescriptor(kind)
    const time = isScopedJob(kind) ? at : coalescedConversationJobTime(prior, { fn, time: at, payload }, Date.now())
    const token = crypto.randomUUID()
    await tx.put(key, { version: 1, kind, fn, token, time, payload: { ...payload, dueAt: time } })
    await wakeIndex(tx)?.write({ kind, token, time })
    return token
  })

  const schedule = async (...args: Parameters<typeof enqueue>) => { await enqueue(...args) }
  const pending = () => write(async tx => {
    const rows = await Promise.all([...kinds, ...enabled].map(kind => getWake(tx, kind, enabled)))
    return rows.filter(row => row !== undefined).sort((a, b) => a.time - b.time)
  })

  return {
    schedule,
    scheduleScoped: (kind: ScopedJob, at: number, payload: ConversationJobPayload) => enqueue(kind, at, payload),
    pending,
    current: (wake: StandaloneSessionWake) => write(async tx => (await getWake(tx, wake.kind, enabled))?.token === wake.token),
    observe: (at: number, payload: ConversationJobPayload) => schedule("turn:observe", at, payload),
    async cancelQueuedAdmission(token?: string): Promise<void> {
      await write(async tx => {
        const wake = await getWake(tx, "admission:retry", enabled)
        if (!wake || (token !== undefined && wake.token !== token)) return
        if (await tx.delete(jobKey("admission:retry", enabled))) await wakeIndex(tx)?.remove("admission:retry", wake.token)
      })
    },
    /** Reading a wake never consumes it. A replacement or restart can discover the same owner. */
    async next(): Promise<StandaloneSessionWake | undefined> { return (await pending())[0] },
    /** A completed handler cannot remove a wake that another transaction scheduled in the meantime. */
    acknowledge(kind: SessionJobKind, token: string): Promise<boolean> {
      return write(async tx => {
        if (isScopedJob(kind) && !validStandaloneWakeToken(token)) return false
        if ((await getWake(tx, kind, enabled))?.token !== token) return false
        const deleted = await tx.delete(jobKey(kind, enabled))
        if (deleted) await wakeIndex(tx)?.remove(kind, token)
        return deleted
      })
    },
  }
}
