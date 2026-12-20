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
  validCheckpointPayload, validStandaloneWakeToken, WAKE_INDEX_TRANSACTION, type WakeIndexAware,
} from "./standalone-session-wake-index"

export {
  sessionJobCapabilities, sessionJobPolicies, sessionJobPoliciesExhaustive,
  type SessionJobPolicy, type SessionJobPolicyExhaustive, type SessionJobRefusalCode,
} from "../src/conversation/job-policies"

type SessionJobKind = SupportedSessionJobKind | "checkpoint:retry"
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

function jobKey(kind: ConversationJobKind, checkpoint: boolean): string {
  if (kind === "checkpoint:retry" && checkpoint) return "sessionJob:" + kind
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

function checkpointPayload(payload: unknown, time: number): ConversationJobPayload {
  if (!validCheckpointPayload(payload, time)) throw new Error("Invalid standalone session job payload")
  return payload
}

async function getWake(storage: KeyValueStorage, kind: ConversationJobKind, checkpoint: boolean): Promise<StandaloneSessionWake | undefined> {
  const row = await storage.get<StandaloneSessionWake>(jobKey(kind, checkpoint))
  if (row === undefined) return undefined
  if (!row || !validWake(row, kind)) throw new Error("Invalid standalone session job")
  if (kind === "checkpoint:retry") return { ...row, payload: checkpointPayload(row.payload, row.time) }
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
export function standaloneSessionJobs(storage: JobStorage, checkpoint = false) {
  const write = <T>(run: (tx: KeyValueStorage) => Promise<T>) =>
    storage.transaction ? storage.transaction(run) : run(storage)

  const schedule = (kind: ConversationJobKind, at: number, payload: ConversationJobPayload = {}) => write(async tx => {
    const key = jobKey(kind, checkpoint)
    if (!validTime(at)) throw new Error("Invalid standalone session job deadline")
    if (kind === "checkpoint:retry") checkpointPayload(payload, at)
    const prior = kind === "checkpoint:retry" ? undefined : await getWake(tx, kind, checkpoint)
    const { fn } = conversationJobDescriptor(kind)
    const time = kind === "checkpoint:retry" ? at : coalescedConversationJobTime(prior, { fn, time: at, payload }, Date.now())
    const token = crypto.randomUUID()
    await tx.put(key, { version: 1, kind, fn, token, time, payload: { ...payload, dueAt: time } })
    await wakeIndex(tx)?.write({ kind, token, time })
  })

  const pending = () => write(async tx => {
    const rows = await Promise.all([...kinds, ...(checkpoint ? ["checkpoint:retry" as const] : [])].map(kind => getWake(tx, kind, checkpoint)))
    return rows.filter(row => row !== undefined).sort((a, b) => a.time - b.time)
  })

  return {
    schedule,
    pending,
    current: (wake: StandaloneSessionWake) => write(async tx => (await getWake(tx, wake.kind, checkpoint))?.token === wake.token),
    observe: (at: number, payload: ConversationJobPayload) => schedule("turn:observe", at, payload),
    async cancelQueuedAdmission(token?: string): Promise<void> {
      await write(async tx => {
        const wake = await getWake(tx, "admission:retry", checkpoint)
        if (!wake || (token !== undefined && wake.token !== token)) return
        if (await tx.delete(jobKey("admission:retry", checkpoint))) await wakeIndex(tx)?.remove("admission:retry", wake.token)
      })
    },
    /** Reading a wake never consumes it. A replacement or restart can discover the same owner. */
    async next(): Promise<StandaloneSessionWake | undefined> { return (await pending())[0] },
    /** A completed handler cannot remove a wake that another transaction scheduled in the meantime. */
    acknowledge(kind: SessionJobKind, token: string): Promise<boolean> {
      return write(async tx => {
        if (kind === "checkpoint:retry" && !validStandaloneWakeToken(token)) return false
        if ((await getWake(tx, kind, checkpoint))?.token !== token) return false
        const deleted = await tx.delete(jobKey(kind, checkpoint))
        if (deleted) await wakeIndex(tx)?.remove(kind, token)
        return deleted
      })
    },
  }
}
