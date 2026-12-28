/** Shared validation for OpenCode's durable session log envelope, versions and execution order. */

type UnknownRecord = Record<string, unknown>

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Durable event versions this product reader understands. */
export const SUPPORTED_DURABLE_VERSIONS = new Set([1, 2])

// Pinned @opencode/schema 2.6.4 defines exactly these durable event types at
// schema version 2 (DurableEventManifest.Durable). session.tool.durable is
// version 1 in this pin. The contract test derives the same set from the
// installed schema so pin drift fails loudly.
const V2_EVENT_TYPES = new Set([
  "session.deleted",
  "session.forked",
  "session.instructions.updated",
  "session.tool.success",
  "session.tool.failed",
])

export const executionTerminalTypes = [
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
] as const
const EXECUTION_TERMINALS = new Set<string>(executionTerminalTypes)

const SYNC_MARKER_KEYS = new Set(["type", "aggregateID", "seq"])

/**
 * The stored durable log cannot satisfy the acknowledged cursor or contract
 * (unsupported version, missing or invalid sync marker, gap, malformed or
 * foreign/out-of-order rows). Replaying the same session returns the same
 * broken log, so the caller may replace the session. Transport, settings,
 * report and storage failures are deliberately not wrapped: they are transient
 * or unknown and must surface instead of discarding a healthy session.
 */
export class DurableLogUnreplayable extends Error {
  constructor(message: string) {
    super(message)
    this.name = "DurableLogUnreplayable"
  }
}

function unreplayable(message: string): never {
  throw new DurableLogUnreplayable(message)
}

export interface DurableLogEvent {
  id: string
  type: string
  seq: number
  version: 1 | 2
  data: UnknownRecord
  raw: UnknownRecord
}

export type ExecutionTerminalOutcome = "succeeded" | "failed" | "interrupted"

/** Expected durable schema version for an event type at the pinned runtime. */
export function expectedDurableVersion(type: string): 1 | 2 {
  return V2_EVENT_TYPES.has(type) ? 2 : 1
}

function eventIdentity(raw: UnknownRecord): { id: string; type: string } {
  const { id, type } = raw
  if (typeof id !== "string" || id.length === 0) unreplayable("durable event ID is unreadable")
  if (typeof type !== "string" || type.length === 0) unreplayable("durable event type is unreadable")
  return { id, type }
}

function eventEnvelope(raw: UnknownRecord): { durable: UnknownRecord; data: UnknownRecord } {
  const durable = isRecord(raw.durable) ? raw.durable : undefined
  const data = isRecord(raw.data) ? raw.data : undefined
  if (!durable || !data) unreplayable("durable event envelope is unreadable")
  return { durable, data }
}

function eventSequence(durable: UnknownRecord): number {
  const seq = durable.seq
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1) {
    unreplayable("durable event sequence is unreadable")
  }
  return seq
}

function eventVersion(durable: UnknownRecord, type: string): 1 | 2 {
  const version = durable.version
  const supported = typeof version === "number" && Number.isInteger(version) && SUPPORTED_DURABLE_VERSIONS.has(version)
  if (!supported || version !== expectedDurableVersion(type)) unreplayable("unsupported durable version")
  return version as 1 | 2
}

/** Validate one durable event's identity, version, session and data envelope. */
export function validateDurableEvent(raw: unknown, sessionID: string): DurableLogEvent {
  if (!isRecord(raw)) unreplayable("durable session log is unreadable")
  const { id, type } = eventIdentity(raw)
  const { durable, data } = eventEnvelope(raw)
  const seq = eventSequence(durable)
  if (durable.aggregateID !== sessionID || data.sessionID !== sessionID) {
    unreplayable("durable event session does not match")
  }
  const version = eventVersion(durable, type)
  return { id, type, seq, version, data, raw }
}

/**
 * Classify a durable execution terminal. Every interruption reason is a
 * terminal fence, but only the explicit user reason proves a user stop. A
 * non-user interrupt (for example shutdown) keeps terminalOutcome unset so
 * stop confirmation remains unconfirmed instead of widening interruption
 * semantics.
 */
export function durableExecutionTerminal(
  type: unknown,
  reason: unknown,
): { terminalOutcome?: ExecutionTerminalOutcome } | undefined {
  switch (type) {
    case "session.execution.succeeded": return { terminalOutcome: "succeeded" }
    case "session.execution.failed": return { terminalOutcome: "failed" }
    case "session.execution.interrupted": return { terminalOutcome: reason === "user" ? "interrupted" : undefined }
    default: return undefined
  }
}

export interface DurableLogValidatorOptions {
  /** Last acknowledged sequence; the first returned event must be after it. */
  afterSeq?: number
  /** A watermark the sync marker must not fall behind. */
  requiredWatermark?: number
  /** Stored execution start fence for a suffix replay. */
  startedSeq?: number
  /** Stored execution terminal fence for a suffix replay. */
  terminalSeq?: number
}

export interface DurableLogSummary {
  watermark: number
  latestSeq: number
  startedSeq: number
  terminalSeq: number
}

function markerSequence(seq: unknown): number | undefined {
  if (seq === undefined) return undefined
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) {
    unreplayable("durable session log sync marker is invalid")
  }
  return seq
}

function nonNegativeInteger(value: unknown, message: string): number {
  const resolved = value === undefined ? 0 : value
  if (typeof resolved !== "number" || !Number.isSafeInteger(resolved) || resolved < 0) unreplayable(message)
  return resolved
}

/**
 * Validate one incremental durable session log stream: contiguous unique
 * events from the acknowledged cursor, supported versions/types, explicit
 * start-before-terminal execution ordering and a final sync marker.
 */
export class DurableLogValidator {
  private readonly sessionID: string
  private readonly requiredWatermark: number
  private readonly ids = new Set<string>()
  private lastSeq: number
  private syncSeen = false
  private syncSeq: number | undefined
  startedSeq: number
  terminalSeq: number

  constructor(sessionID: string, options: DurableLogValidatorOptions = {}) {
    if (typeof sessionID !== "string" || sessionID.length === 0) unreplayable("durable session id is unreadable")
    this.sessionID = sessionID
    this.requiredWatermark = nonNegativeInteger(
      options.requiredWatermark, "durable session log requirement is unreadable")
    this.lastSeq = nonNegativeInteger(options.afterSeq, "durable session log cursor is unreadable")
    this.startedSeq = nonNegativeInteger(options.startedSeq, "durable execution start fence is unreadable")
    this.terminalSeq = nonNegativeInteger(options.terminalSeq, "durable execution terminal fence is unreadable")
  }

  get synced(): boolean {
    return this.syncSeen
  }

  get latestSeq(): number {
    return this.lastSeq
  }

  get watermark(): number {
    return this.syncSeq ?? this.lastSeq
  }

  private validateSyncMarker(raw: UnknownRecord): number | undefined {
    if (this.syncSeen || raw.aggregateID !== this.sessionID) {
      unreplayable("durable session log sync marker is invalid")
    }
    for (const key of Object.keys(raw)) {
      if (!SYNC_MARKER_KEYS.has(key)) unreplayable("durable session log sync marker is invalid")
    }
    const seq = markerSequence(raw.seq)
    if (seq === undefined) {
      if (this.lastSeq !== 0 || this.requiredWatermark > 0) {
        unreplayable("durable session log sync marker is invalid")
      }
    } else if (seq < this.lastSeq || seq < this.requiredWatermark) {
      unreplayable("durable session log sync marker is invalid")
    }
    return seq
  }

  private acceptOrder(event: DurableLogEvent): void {
    // Upstream reserveSequence deliberately leaves forward gaps for forks,
    // imports and migration, so only non-increasing/duplicate sequences fail.
    if (event.seq <= this.lastSeq) unreplayable("durable event sequence is out of order or duplicate")
    if (this.ids.has(event.id)) unreplayable("durable session log has a duplicate event ID")
    this.ids.add(event.id)
    if (event.type === "session.execution.started") {
      this.startedSeq = event.seq
      return
    }
    if (!EXECUTION_TERMINALS.has(event.type)) return
    if (this.startedSeq <= 0 || this.startedSeq >= event.seq) {
      unreplayable("durable execution terminal has no preceding start")
    }
    this.terminalSeq = event.seq
  }

  /** Validate and record one row. Returns the event, or undefined for log.synced. */
  push(raw: unknown): DurableLogEvent | undefined {
    if (!isRecord(raw)) unreplayable("durable session log is unreadable")
    if (raw.type === "log.synced") {
      this.syncSeq = this.validateSyncMarker(raw)
      this.syncSeen = true
      return undefined
    }
    if (this.syncSeen) unreplayable("durable session log has rows after log.synced")
    const event = validateDurableEvent(raw, this.sessionID)
    this.acceptOrder(event)
    this.lastSeq = event.seq
    return event
  }

  /** Require the sync marker and a watermark at or beyond the acknowledged cursor. */
  finish(): DurableLogSummary {
    if (!this.syncSeen) unreplayable("durable session log ended without log.synced")
    if (this.watermark < this.requiredWatermark) unreplayable("durable log watermark fell behind the acknowledged cursor")
    return {
      watermark: this.watermark,
      latestSeq: this.lastSeq,
      startedSeq: this.startedSeq,
      terminalSeq: this.terminalSeq,
    }
  }
}
