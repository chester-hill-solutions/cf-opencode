import type { KeyValueStorage } from "../src/state"
import type { ConversationTransactionStorage } from "../src/conversation/mutation"
import {
  coalescedConversationJobTime, conversationJobDescriptor, parseConversationJobPayload,
  type ConversationJobKind, type ConversationJobPayload,
} from "../src/conversation/job-descriptors"

// #487 owns lifecycle handlers. A new descriptor must be classified before it builds.
export const sessionJobCapabilities = {
  "turn:observe": true, "admission:retry": true, "recovery:wake": true,
  "checkpoint:retry": false, "legacy:bootstrap": false, "lease:renew": false, "container:idle": false,
  "check:notify": false, "reply:deliver": false, "workspace:sync": false, "automation:run": false,
  "github-review:run": false, "harness-feedback:verify": false,
} as const satisfies Record<ConversationJobKind, boolean>

type SessionJobKind = { [K in ConversationJobKind]: typeof sessionJobCapabilities[K] extends true ? K : never }[ConversationJobKind]
const kinds = (Object.keys(sessionJobCapabilities) as ConversationJobKind[])
  .filter((kind): kind is SessionJobKind => sessionJobCapabilities[kind])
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
  if (!kinds.some(supported => supported === kind)) throw new Error(`Unsupported standalone session job: ${kind}`)
  return "sessionJob:" + kind
}

function validTime(time: unknown): time is number {
  return typeof time === "number" && Number.isSafeInteger(time) && time >= 0
}

function validWake(wake: StandaloneSessionWake, kind: ConversationJobKind): boolean {
  return wake.version === 1 && wake.kind === kind && wake.fn === conversationJobDescriptor(kind).fn &&
    typeof wake.token === "string" && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(wake.token) && validTime(wake.time)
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
    await tx.put(key, { version: 1, kind, fn, token: crypto.randomUUID(), time, payload: { ...payload, dueAt: time } })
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
    async cancelQueuedAdmission() { await storage.delete(jobKey("admission:retry")) },
    /** Reading a wake never consumes it. A replacement or restart can discover the same owner. */
    async next(): Promise<StandaloneSessionWake | undefined> { return (await pending())[0] },
    /** A completed handler cannot remove a wake that another transaction scheduled in the meantime. */
    acknowledge(kind: SessionJobKind, token: string): Promise<boolean> {
      return write(async tx => {
        if ((await getWake(tx, kind))?.token !== token) return false
        return tx.delete(jobKey(kind))
      })
    },
  }
}
