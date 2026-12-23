/** Portable conversation job vocabulary and dispatch metadata. Tables and decisions run in blood/backend/job_descriptors.blood. */
import { backend } from "../blood/backend"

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
}

interface ConversationJobIntent {
  fn: string
  time: number
  payload: unknown
}

export function conversationJobDescriptor<K extends ConversationJobKind>(
  kind: K,
): { id: K; fn: JobFunctionByKind[K] } {
  const descriptor = backend.jobDescriptor(kind)
  if (descriptor === undefined) throw new Error(`Unknown conversation job kind: ${kind}`)
  return { id: kind, fn: descriptor.fn as JobFunctionByKind[K] }
}

/** Unknown handlers stay unclaimed so adapters can safely ignore stale SDK jobs. */
export function conversationJobKindForFunction(fn: string): ConversationJobKind | undefined {
  return backend.jobKindForFunction(fn) as ConversationJobKind | undefined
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
