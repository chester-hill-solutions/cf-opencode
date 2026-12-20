/** Portable conversation job vocabulary and dispatch metadata. This module has no runtime dependencies. */
export type ConversationJobKind = keyof typeof JOBS

export interface ConversationJobPayload {
  idleID?: string
  epoch?: number
  claimID?: string
  admissionID?: string
  queueID?: string
  reservationID?: string
  reservationDate?: string
  sessionID?: string
  runtimeGeneration?: string
  automationRuleID?: string
  automationRevision?: number
  /** Due-time fence; stale jobs must not run work before the domain deadline. */
  dueAt?: number
  /** Optional reason for telemetry and narrowly scoped recovery. */
  reason?: string
  /** Bounded count of unresolved receipt observations for one dispatched hold. */
  unknownRetries?: number
}

interface ConversationJobIntent {
  fn: string
  time: number
  payload: unknown
}

const JOBS = {
  "turn:observe": { id: "turn:observe", fn: "turnObserve" },
  "admission:retry": { id: "admission:retry", fn: "admissionRetry" },
  "checkpoint:retry": { id: "checkpoint:retry", fn: "checkpointRetry" },
  "recovery:wake": { id: "recovery:wake", fn: "recoveryWake" },
  "legacy:bootstrap": { id: "legacy:bootstrap", fn: "legacyBootstrap" },
  "lease:renew": { id: "lease:renew", fn: "leaseRenew" },
  "container:idle": { id: "container:idle", fn: "idleClose" },
  "check:notify": { id: "check:notify", fn: "checkNotify" },
  "reply:deliver": { id: "reply:deliver", fn: "replyDeliver" },
  "workspace:sync": { id: "workspace:sync", fn: "workspaceSync" },
  "automation:run": { id: "automation:run", fn: "automationRun" },
  "github-review:run": { id: "github-review:run", fn: "githubReviewRun" },
  "harness-feedback:verify": { id: "harness-feedback:verify", fn: "harnessFeedbackVerify" },
} as const

const KIND_BY_FUNCTION = new Map<string, ConversationJobKind>(
  Object.values(JOBS).map(({ id, fn }) => [fn, id]),
)

const OWNER_FIELDS = [
  "idleID", "epoch", "claimID", "admissionID", "queueID", "reservationID", "reservationDate",
  "sessionID", "runtimeGeneration", "automationRuleID", "automationRevision",
] as const

export function conversationJobDescriptor<K extends ConversationJobKind>(kind: K) {
  return JOBS[kind]
}

/** Unknown handlers stay unclaimed so adapters can safely ignore stale SDK jobs. */
export function conversationJobKindForFunction(fn: string): ConversationJobKind | undefined {
  return KIND_BY_FUNCTION.get(fn)
}

export function parseConversationJobPayload(value: unknown): ConversationJobPayload {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {}
  const raw = value as Record<string, unknown>
  return {
    ...parseOwnerPayload(raw),
    ...parseAutomationPayload(raw),
    ...(validEpoch(raw.dueAt) ? { dueAt: raw.dueAt } : {}),
    ...(typeof raw.reason === "string" ? { reason: raw.reason } : {}),
    ...(validEpoch(raw.unknownRetries) ? { unknownRetries: raw.unknownRetries } : {}),
  }
}

function parseOwnerPayload(raw: Record<string, unknown>): Pick<ConversationJobPayload,
  "idleID" | "epoch" | "claimID" | "admissionID" | "queueID" | "reservationID" | "reservationDate" | "sessionID" | "runtimeGeneration"> {
  return {
    ...(validEpoch(raw.epoch) ? { epoch: raw.epoch } : {}),
    ...(typeof raw.idleID === "string" ? { idleID: raw.idleID } : {}),
    ...(typeof raw.claimID === "string" ? { claimID: raw.claimID } : {}),
    ...(typeof raw.admissionID === "string" ? { admissionID: raw.admissionID } : {}),
    ...(typeof raw.queueID === "string" ? { queueID: raw.queueID } : {}),
    ...(typeof raw.reservationID === "string" ? { reservationID: raw.reservationID } : {}),
    ...(typeof raw.reservationDate === "string" ? { reservationDate: raw.reservationDate } : {}),
    ...(typeof raw.sessionID === "string" ? { sessionID: raw.sessionID } : {}),
    ...(typeof raw.runtimeGeneration === "string" ? { runtimeGeneration: raw.runtimeGeneration } : {}),
  }
}

function parseAutomationPayload(raw: Record<string, unknown>): Pick<ConversationJobPayload, "automationRuleID" | "automationRevision"> {
  return {
    ...(typeof raw.automationRuleID === "string" ? { automationRuleID: raw.automationRuleID } : {}),
    ...(validEpoch(raw.automationRevision) ? { automationRevision: raw.automationRevision } : {}),
  }
}

function validEpoch(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

export function sameConversationJobOwner(left: ConversationJobPayload, right: ConversationJobPayload): boolean {
  return OWNER_FIELDS.every(field => left[field] === right[field])
}

/** Preserve the nearest future wake only while its function and owner still match. */
export function coalescedConversationJobTime(
  prior: ConversationJobIntent | undefined,
  next: { fn: string; time: number; payload: ConversationJobPayload },
  now: number,
): number {
  const sameOwner = prior?.fn === next.fn && sameConversationJobOwner(parseConversationJobPayload(prior.payload), next.payload)
  return sameOwner && prior.time > now ? Math.min(prior.time, next.time) : next.time
}
