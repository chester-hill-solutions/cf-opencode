/** Portable conversation job vocabulary and dispatch metadata. Tables and decisions run in blood/backend/job_descriptors.blood. */
import { jobDescriptors as backend } from "../blood/api-job-descriptors"

type JobFunctionByKind = {
  "turn:observe": "turnObserve"
  "admission:retry": "admissionRetry"
  "checkpoint:retry": "checkpointRetry"
  "recovery:wake": "recoveryWake"
  "legacy:bootstrap": "legacyBootstrap"
  "lease:renew": "leaseRenew"
  "container:idle": "idleClose"
  "check:notify": "checkNotify"
  "reply:deliver": "replyDeliver"
  "workspace:sync": "workspaceSync"
  "automation:run": "automationRun"
  "github-review:run": "githubReviewRun"
  "harness-feedback:verify": "harnessFeedbackVerify"
}

export type ConversationJobKind = keyof JobFunctionByKind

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

type JobDescriptor<K extends ConversationJobKind = ConversationJobKind> = {
  [P in ConversationJobKind]: { readonly id: P; readonly fn: JobFunctionByKind[P] }
}[K]

// Preserve the original shared descriptor identity and ordinary object lookup.
const descriptors: Record<PropertyKey, JobDescriptor> = {}
export function conversationJobDescriptor<K extends ConversationJobKind>(kind: K): JobDescriptor<K> {
  // A computed property performs ToPropertyKey once, including for untyped callers.
  const key = typeof kind === "string" ? kind : Reflect.ownKeys({ [kind]: true })[0] as PropertyKey
  const cached = descriptors[key]
  if (cached !== undefined || typeof key !== "string") return cached as JobDescriptor<K>
  const descriptor = backend.jobDescriptor(key) as JobDescriptor
  if (descriptor) descriptors[key] = descriptor
  return descriptor as JobDescriptor<K>
}

/** Unknown handlers stay unclaimed so adapters can safely ignore stale SDK jobs. */
export function conversationJobKindForFunction(fn: string): ConversationJobKind | undefined {
  return typeof fn === "string" ? backend.jobKindForFunction(fn) as ConversationJobKind | undefined : undefined
}

function assign<K extends keyof ConversationJobPayload>(
  target: ConversationJobPayload,
  key: K,
  value: ConversationJobPayload[K] | null,
): void {
  if (value !== null) target[key] = value
}

export function parseConversationJobPayload(value: unknown): ConversationJobPayload {
  const result = backend.parseJobPayload(value)
  const payload: ConversationJobPayload = {}
  assign(payload, "epoch", result.epoch)
  assign(payload, "idleID", result.idleID)
  assign(payload, "claimID", result.claimID)
  assign(payload, "admissionID", result.admissionID)
  assign(payload, "queueID", result.queueID)
  assign(payload, "reservationID", result.reservationID)
  assign(payload, "reservationDate", result.reservationDate)
  assign(payload, "sessionID", result.sessionID)
  assign(payload, "runtimeGeneration", result.runtimeGeneration)
  assign(payload, "automationRuleID", result.automationRuleID)
  assign(payload, "automationRevision", result.automationRevision)
  assign(payload, "dueAt", result.dueAt)
  assign(payload, "reason", result.reason)
  return withUnknownRetries(payload, value)
}

/** The dispatch plan normalizes the original fields; retain the bounded retry counter too. */
export function withUnknownRetries(payload: ConversationJobPayload, value: unknown): ConversationJobPayload {
  if (value && typeof value === "object" && !Array.isArray(value) && "unknownRetries" in value) {
    const retries = value.unknownRetries
    if (typeof retries === "number" && Number.isSafeInteger(retries) && retries >= 0) payload.unknownRetries = retries
  }
  return payload
}

export function sameConversationJobOwner(left: ConversationJobPayload, right: ConversationJobPayload): boolean {
  return backend.sameJobOwner(left, right)
}

/** Preserve the nearest future wake only while its function and owner still match. */
export function coalescedConversationJobTime(
  prior: ConversationJobIntent | undefined,
  next: { fn: string; time: number; payload: ConversationJobPayload },
  now: number,
): number {
  return backend.coalescedJobTime(prior, next, now)
}
