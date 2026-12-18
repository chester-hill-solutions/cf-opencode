import type { KeyValueStorage } from "../src/state"
import type { ConversationTransactionStorage } from "../src/conversation/mutation"
import {
  coalescedConversationJobTime, conversationJobDescriptor, parseConversationJobPayload,
  type ConversationJobKind, type ConversationJobPayload,
} from "../src/conversation/job-descriptors"

// #487 owns lifecycle handlers. A new descriptor must be classified before it builds.
// Each refusal names the portable host or producer that is still missing; none is authority.
export type SessionJobRefusalCode = "host-only" | "dependency-blocked" | "delivery-unported" | "provider-unported"
export type SessionJobPolicy =
  | { readonly supported: true }
  | { readonly supported: false; readonly code: SessionJobRefusalCode; readonly requires: string }

export const sessionJobPolicies = {
  "turn:observe": { supported: true },
  "admission:retry": { supported: true },
  "recovery:wake": { supported: true },
  "checkpoint:retry": { supported: false, code: "dependency-blocked", requires: "trusted checkpoint retry producer, durable checkpoint store and #456/#458 integration" },
  "legacy:bootstrap": { supported: false, code: "host-only", requires: "Worker legacy alarm migration; standalone has no legacy alarm to migrate" },
  "lease:renew": { supported: false, code: "host-only", requires: "container lease authority and quota renewal host binding" },
  "container:idle": { supported: false, code: "host-only", requires: "managed container idle-close, quiescence proof and shutdown host" },
  "check:notify": { supported: false, code: "delivery-unported", requires: "workspace check delivery outbox and Slack notify host" },
  "reply:deliver": { supported: false, code: "delivery-unported", requires: "Slack final-reply outbox and Slack delivery host" },
  "workspace:sync": { supported: false, code: "delivery-unported", requires: "bound repository sync control and GitHub credential host" },
  "automation:run": { supported: false, code: "delivery-unported", requires: "automation rule store, wake restoration, delivery host and #160 terminal receipts" },
  "github-review:run": { supported: false, code: "provider-unported", requires: "GitHub review journal, provider credential and accounting host" },
  "harness-feedback:verify": { supported: false, code: "provider-unported", requires: "GitHub feedback approval lookup and assistant tool host" },
} as const satisfies Record<ConversationJobKind, SessionJobPolicy>

export const sessionJobCapabilities = Object.fromEntries(
  Object.entries(sessionJobPolicies).map(([kind, policy]) => [kind, policy.supported]),
) as { readonly [K in ConversationJobKind]: typeof sessionJobPolicies[K]["supported"] }

type SessionJobKind = { [K in ConversationJobKind]: typeof sessionJobPolicies[K] extends { readonly supported: true } ? K : never }[ConversationJobKind]
const kinds = (Object.keys(sessionJobPolicies) as ConversationJobKind[])
  .filter((kind): kind is SessionJobKind => sessionJobPolicies[kind].supported)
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
