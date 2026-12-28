import { conversationTelemetryBackend as backend } from "../blood/api-conversation-telemetry"
import { logEvent } from "../log"

export type ConversationTelemetryEventName =
  | "admission.started"
  | "admission.settled"
  | "queue.enqueued"
  | "queue.capacity"
  | "queue.failed"
  | "queue.dispatch_ambiguous"
  | "queue.drained"
  | "turn.started"
  | "turn.start.failed"
  | "turn.settled"
  | "checkpoint.started"
  | "checkpoint.saved"
  | "checkpoint.skipped"
  | "checkpoint.failed"
  | "checkpoint.retry"
  | "checkpoint.recovered"
  | "checkpoint.abandoned"
  | "checkpoint.pruned"
  | "checkpoint.missing"
  | "checkpoint.manifest.missing"
  | "recovery.started"
  | "recovery.scheduled"
  | "recovery.settled"
  | "recovery.blocked"
  | "lease.renewed"
  | "lease.failed"
  | "lease.released"
  | "permission.requested"
  | "permission.resolved"
  | "permission.reply.blocked"
  | "permission.reply.failed"
  | "container.started"
  | "container.start.failed"
  | "container.stopped"
  | "container.stop.failed"
  | "usage.replay.missing_session"
  | "idle.scheduled"
  | "idle.deferred"
  | "idle.skipped"

export type ConversationTelemetryResult =
  | "started"
  | "scheduled"
  | "settled"
  | "succeeded"
  | "failed"
  | "blocked"
  | "skipped"
  | "renewed"
  | "released"
  | "requested"
  | "approved"
  | "denied"
  | "stopped"

export interface ConversationTelemetryInput {
  event: ConversationTelemetryEventName
  conversationID?: string
  sessionID?: string
  turnID?: string
  jobID?: string
  runtimeGeneration?: string | number
  attempt?: number
  result?: ConversationTelemetryResult
  durationMs?: number
  bytes?: number
  count?: number
  reasonCode?: string
}

export interface ConversationTelemetryEnvelope {
  schemaVersion: 1
  at: string
  event: ConversationTelemetryEventName
  component: "admission" | "turns" | "checkpoints" | "recovery" | "leases" | "permissions" | "runtime"
  conversationID?: string
  sessionID?: string
  turnID?: string
  jobID?: string
  runtimeGeneration?: string | number
  attempt?: number
  result?: ConversationTelemetryResult
  durationMs?: number
  bytes?: number
  count?: number
  reasonCode?: string
  traceId?: string
}

export type ConversationTelemetrySink = (envelope: ConversationTelemetryEnvelope) => void
export type ConversationTelemetryTraceId = () => string | undefined

function traceIdOf(getTraceId: ConversationTelemetryTraceId): string | undefined {
  let value: unknown
  try {
    value = getTraceId()
  } catch {
    return undefined
  }
  if (value === undefined) return undefined
  try {
    const trace = backend.conversationTelemetryTraceId(value)
    return trace.present ? trace.traceId : undefined
  } catch {
    return undefined
  }
}

/**
 * Emit a versioned, allowlisted lifecycle event. Logging and tracing are
 * observational only: provider/runtime transitions must not depend on them.
 * Supplying a sink replaces console logging, which keeps tests deterministic.
 * Event/field validation and envelope field ordering live in
 * blood/backend/conversation_telemetry.blood.
 */
export function emitConversationTelemetry(
  input: ConversationTelemetryInput,
  sink?: ConversationTelemetrySink,
  getTraceId?: ConversationTelemetryTraceId,
): void {
  try {
    const plan = backend.conversationTelemetryPlan(input)
    if (!plan.emit) return
    const envelope: ConversationTelemetryEnvelope = {
      schemaVersion: 1,
      at: new Date().toISOString(),
      event: plan.event as ConversationTelemetryEventName,
      component: plan.component,
    }
    Object.assign(envelope, Object.fromEntries(plan.fields))
    const traceId = getTraceId ? traceIdOf(getTraceId) : undefined
    if (traceId !== undefined) envelope.traceId = traceId
    if (sink) sink(envelope)
    else logEvent(envelope.event, { ...envelope })
  } catch {
    // Telemetry must never change the result of the transition being observed.
  }
}

/** Validate offline traces against the live telemetry vocabulary. */
export function isConversationEventName(value: unknown): value is ConversationTelemetryEventName {
  return typeof value === "string" && backend.conversationTelemetryPlan({ event: value }).emit
}

export function isConversationResult(value: unknown): value is ConversationTelemetryResult {
  if (typeof value !== "string") return false
  const plan = backend.conversationTelemetryPlan({ event: "turn.started", result: value })
  return plan.emit && plan.fields.some(([key]) => key === "result")
}
