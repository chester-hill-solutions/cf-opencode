import type { KeyValueStorage } from "../src/state"
import type { ConversationTransactionStorage } from "../src/conversation/mutation"
import {
  coalescedConversationJobTime, conversationJobDescriptor, parseConversationJobPayload,
  type ConversationJobKind, type ConversationJobPayload,
} from "../src/conversation/job-descriptors"
import {
  isSupportedSessionJobKind, sessionJobPolicies, type SupportedSessionJobKind,
} from "../src/conversation/job-policies"
import {
  validStandaloneWakeToken, WAKE_INDEX_TRANSACTION, type WakeIndexAware,
} from "./standalone-session-wake-index"

export {
  sessionJobCapabilities, sessionJobPolicies, sessionJobPoliciesExhaustive,
  type SessionJobPolicy, type SessionJobPolicyExhaustive, type SessionJobRefusalCode,
} from "../src/conversation/job-policies"

type SessionJobKind = SupportedSessionJobKind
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

function jobKey(kind: ConversationJobKind): string {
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

async function getWake(storage: KeyValueStorage, kind: ConversationJobKind): Promise<StandaloneSessionWake | undefined> {
  const row = await storage.get<StandaloneSessionWake>(jobKey(kind))
  if (row === undefined) return undefined
  if (!row || !validWake(row, kind)) throw new Error("Invalid standalone session job")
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
export function standaloneSessionJobs(storage: JobStorage) {
  const write = <T>(run: (tx: KeyValueStorage) => Promise<T>) =>
    storage.transaction ? storage.transaction(run) : run(storage)

  const schedule = (kind: ConversationJobKind, at: number, payload: ConversationJobPayload = {}) => write(async tx => {
    const key = jobKey(kind)
    if (!validTime(at)) throw new Error("Invalid standalone session job deadline")
    const prior = await getWake(tx, kind)
    const { fn } = conversationJobDescriptor(kind)
    const time = coalescedConversationJobTime(prior, { fn, time: at, payload }, Date.now())
    const token = crypto.randomUUID()
    await tx.put(key, { version: 1, kind, fn, token, time, payload: { ...payload, dueAt: time } })
    await wakeIndex(tx)?.write({ kind, token, time })
  })

  const pending = () => write(async tx => {
    const rows = await Promise.all(kinds.map(kind => getWake(tx, kind)))
    return rows.filter(row => row !== undefined).sort((a, b) => a.time - b.time)
  })

  return {
    schedule,
    pending,
    current: (wake: StandaloneSessionWake) => write(async tx => (await getWake(tx, wake.kind))?.token === wake.token),
    observe: (at: number, payload: ConversationJobPayload) => schedule("turn:observe", at, payload),
    async cancelQueuedAdmission(token?: string): Promise<void> {
      await write(async tx => {
        const wake = await getWake(tx, "admission:retry")
        if (!wake || (token !== undefined && wake.token !== token)) return
        if (await tx.delete(jobKey("admission:retry"))) await wakeIndex(tx)?.remove("admission:retry", wake.token)
      })
    },
    /** Reading a wake never consumes it. A replacement or restart can discover the same owner. */
    async next(): Promise<StandaloneSessionWake | undefined> { return (await pending())[0] },
    /** A completed handler cannot remove a wake that another transaction scheduled in the meantime. */
    acknowledge(kind: SessionJobKind, token: string): Promise<boolean> {
      return write(async tx => {
        if ((await getWake(tx, kind))?.token !== token) return false
        const deleted = await tx.delete(jobKey(kind))
        if (deleted) await wakeIndex(tx)?.remove(kind, token)
        return deleted
      })
    },
  }
}
