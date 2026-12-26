import { isContainerIdleRecord } from "./idle-state"
import { parseConversationJobPayload, type ConversationJobKind, type ConversationJobPayload } from "./job-descriptors"
import type { LegacyAlarmMigration } from "./job-state"

export const CHECKPOINT_RETRY_LIMIT = 3
export const CHECKPOINT_RETRY_MS = 30_000

type DomainOutcome = { rescheduleAt: number } | undefined
type DomainHandler = (payload: ConversationJobPayload) => Promise<DomainOutcome>

// Bind the same recovery-locked checkpoint, quota-aware renewal and admission-locked
// idle handlers as ConversationScheduler. Lease work must repair missing wakes first.
interface LifecycleWork {
  rehydrateConversationJobs(): Promise<void>
  checkpointRetry: DomainHandler
  leaseRenew: DomainHandler
  idleClose: DomainHandler
}

interface Delivery {
  kind: ConversationJobKind
  token: string
  time: number
  payload: unknown
}

/** Read under the dispatcher's owner/revision fence. Receipt is for this operation, not just this kind. */
interface LifecycleSnapshot {
  now: number
  epoch: number
  sealed: boolean
  currentToken?: string
  receipt: "new" | "completed" | "unresolved"
  checkpointPending?: boolean
  checkpointRetryAt?: number
  idle?: unknown
  migration?: LegacyAlarmMigration
}

type Decision =
  | { action: "unsupported" | "invalid" | "stale" | "acknowledge" | "reconcile" }
  | { action: "defer"; rescheduleAt: number }
  | { action: "bootstrap" | "consume-only"; consumed: LegacyAlarmMigration }
  | { action: "claim"; run: (work: LifecycleWork) => Promise<DomainOutcome> }

/**
 * One wake only. #458 must persist the operation before calling run outside the
 * transaction, then fence completion again. A missing completion is not a retry.
 * Commit the v1 marker with acknowledgement in one transaction. Only bootstrap
 * rehydrates local jobs in that transaction; sealed consume-only does not.
 */
export function prepareLifecycleJob(job: Delivery, state: LifecycleSnapshot): Decision {
  const payload = parseConversationJobPayload(job.payload)
  switch (job.kind) {
    case "checkpoint:retry":
      return fence(job, payload, state) ?? checkpoint(payload, state)
    case "legacy:bootstrap":
      return fence(job, payload, state) ?? bootstrap(state, job.time)
    case "lease:renew":
      return fence(job, payload, state) ?? {
        action: "claim",
        async run(work) {
          await work.rehydrateConversationJobs()
          return work.leaseRenew(payload)
        },
      }
    case "container:idle":
      return fence(job, payload, state) ?? closeIdle(payload, state)
    default:
      return { action: "unsupported" }
  }
}

function validDelivery(job: Delivery, payload: ConversationJobPayload): boolean {
  if (typeof job.token !== "string" || !job.token || !payload.epoch || payload.dueAt === undefined) return false
  const keys = Object.keys(job.payload as object)
  return payload.dueAt === job.time && keys.length === Object.keys(payload).length &&
    keys.every(key => ["epoch", "dueAt", "reason", "claimID"].includes(key) ||
      (job.kind === "container:idle" && (key === "idleID" || key === "runtimeGeneration")))
}

function fence(job: Delivery, payload: ConversationJobPayload, state: LifecycleSnapshot): Decision | undefined {
  if (!validDelivery(job, payload)) return { action: "invalid" }
  if (job.token !== state.currentToken || payload.epoch !== state.epoch) return { action: "stale" }
  if (state.sealed && job.kind !== "legacy:bootstrap") return { action: "stale" }
  if (state.receipt === "completed") return { action: "acknowledge" }
  if (state.receipt !== "new") return { action: "reconcile" }
  if (job.time > state.now) return { action: "defer", rescheduleAt: job.time }
  return undefined
}

function checkpoint(payload: ConversationJobPayload, state: LifecycleSnapshot): Decision {
  if (!state.checkpointPending) return { action: "stale" }
  const due = state.checkpointRetryAt
  if (due !== undefined && (!Number.isSafeInteger(due) || due < 0)) return { action: "invalid" }
  if (due !== undefined && due > state.now) return { action: "defer", rescheduleAt: due }
  return { action: "claim", run: work => work.checkpointRetry(payload) }
}

function closeIdle(payload: ConversationJobPayload, state: LifecycleSnapshot): Decision {
  if (!payload.idleID || !payload.runtimeGeneration) return { action: "invalid" }
  const idle = state.idle
  if (!isContainerIdleRecord(idle) || idle.id !== payload.idleID || idle.generation !== payload.runtimeGeneration) {
    return { action: "stale" }
  }
  if (idle.phase === "waiting" && idle.dueAt > state.now) return { action: "defer", rescheduleAt: idle.dueAt }
  return { action: "claim", run: work => work.idleClose(payload) }
}

function exactMarkerFields(marker: LegacyAlarmMigration) {
  if (typeof marker !== "object" || Array.isArray(marker)) return false
  const keys = Object.keys(marker)
  return keys.length === 4 && keys.every(key => ["version", "scheduled", "consumed", "dueAt"].includes(key))
}

function bootstrap(state: LifecycleSnapshot, time: number): Decision {
  const marker = state.migration
  if (!marker || !exactMarkerFields(marker) || marker.version !== 1 ||
    marker.scheduled !== true || marker.consumed !== false || marker.dueAt !== time) {
    return { action: "stale" }
  }
  return {
    action: state.sealed ? "consume-only" : "bootstrap",
    consumed: { ...marker, scheduled: false, consumed: true },
  }
}
