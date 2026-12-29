import type { ConversationState } from "./conversation-state"

interface DeadlineDurations {
  warnAfterMs: number | null
  steerAfterMs: number | null
  stopAfterMs: number
  wallAfterMs: number
}

export type TurnDeadlinePolicy = Readonly<DeadlineDurations>

/** Strict persisted administrator configuration accepted by resolveTurnDeadline. */
export interface TurnDeadlineAdminConfig {
  enabled: boolean
  maxActiveMs?: number
  maxWallMs?: number
  warnAfterMs?: number | null
  steerAfterMs?: number | null
  stopAfterMs?: number
  wallAfterMs?: number
}

/** Strict per-agent defaults or trusted work-order overrides; never authority or caps. */
export interface TurnDeadlineOverride {
  warnAfterMs?: number | null
  steerAfterMs?: number | null
  stopAfterMs?: number
  wallAfterMs?: number
}

/** Trusted dispatch evidence. Only the result of resolveTurnDeadline belongs in policy. */
export interface TurnDeadlineContext {
  policy: TurnDeadlinePolicy | null
  reservationID: string
  runStartedAt: number
  /** Preserve the original dispatch ID if present. Never reconstruct it from a later snapshot. */
  turnID?: string
  previousNowMs?: number
  /** Disjoint completed human waits for this dispatch, excluding waits opened at or after either limit expired. */
  completedWaitMs?: number
  waiting?: { kind: "question" | "approval"; sinceMs: number }
}

export interface TurnDeadlinePreview {
  enforced: false
  asOfMs: number
  activeElapsedMs: number
  wallElapsedMs: number
  remainingActiveMs: number
  remainingWallMs: number
  remainingMs: number
  due: "warn" | "steer" | "stop" | null
  stopReason: "active" | "wall" | null
}

const durationFields = ["warnAfterMs", "steerAfterMs", "stopAfterMs", "wallAfterMs"] as const
const adminFields = [...durationFields, "enabled", "maxActiveMs", "maxWallMs"]
const maxDateMs = 8_640_000_000_000_000
// Leave room for an epoch timestamp inside the representable Date range.
const maxDeadlineMs = maxDateMs / 2

function readFields(input: unknown, allowed: readonly string[]) {
  const fields: Record<string, unknown> = Object.create(null)
  if (input === undefined || input === null) return fields
  const prototype = Object.getPrototypeOf(input)
  if (typeof input !== "object" || (prototype !== Object.prototype && prototype !== null)) {
    throw new RangeError("deadline settings must be an object")
  }
  for (const name of Reflect.ownKeys(input)) {
    if (typeof name !== "string" || !allowed.includes(name)) throw new RangeError("unknown field in deadline settings")
    fields[name] = Object.getOwnPropertyDescriptor(input, name)?.value
  }
  return fields
}

function positiveMs(name: string, value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer in ms`)
  }
  return value
}

function durations(fields: Record<string, unknown>, maxActiveMs?: number, maxWallMs?: number) {
  const result: Partial<DeadlineDurations> = {}
  for (const name of durationFields) {
    if (!Object.hasOwn(fields, name)) continue
    if ((name === "warnAfterMs" || name === "steerAfterMs") && fields[name] === null) {
      result[name] = null
      continue
    }
    const ms = positiveMs(name, fields[name])
    const cap = name === "wallAfterMs" ? maxWallMs : maxActiveMs
    if (cap !== undefined && ms > cap) throw new RangeError(`${name} exceeds the admin limit in ms`)
    result[name] = ms
  }
  return result
}

function usableDeadline(name: string, ms: number) {
  if (ms > maxDeadlineMs) throw new RangeError(`${name} exceeds the usable clock range in ms`)
  return ms
}

function adminSettings(admin: unknown) {
  const fields = readFields(admin, adminFields)
  if (admin !== null && admin !== undefined && typeof fields.enabled !== "boolean") {
    throw new RangeError("enabled must be a boolean")
  }
  const cap = (name: string) => fields.enabled || Object.hasOwn(fields, name)
    ? usableDeadline(name, positiveMs(name, fields[name])) : undefined
  return { fields, maxActiveMs: cap("maxActiveMs"), maxWallMs: cap("maxWallMs") }
}

function agentDurations(agent: unknown, admin: ReturnType<typeof adminSettings>) {
  const fields = readFields(agent, durationFields)
  // Settings retains agent defaults while disabled and rechecks them against caps on enable.
  return admin.fields.enabled ? durations(fields, admin.maxActiveMs, admin.maxWallMs) : durations(fields)
}

/** Only the administrator can opt in and supply caps. No default or override is clipped. */
export function resolveTurnDeadline(admin: unknown, agent?: unknown, workOrder?: unknown): TurnDeadlinePolicy | null {
  const settings = adminSettings(admin)
  const { fields, maxActiveMs, maxWallMs } = settings
  const defaults = durations(fields, maxActiveMs, maxWallMs)
  const agentDefaults = agentDurations(agent, settings)
  const overrides = durations(readFields(workOrder, durationFields), maxActiveMs, maxWallMs)
  if (!fields.enabled || !maxActiveMs || !maxWallMs) return null

  const { warnAfterMs, steerAfterMs, stopAfterMs, wallAfterMs } = {
    warnAfterMs: 20 * 60_000, steerAfterMs: 30 * 60_000, stopAfterMs: 40 * 60_000, wallAfterMs: maxWallMs,
    ...defaults, ...agentDefaults, ...overrides,
  }
  usableDeadline("stopAfterMs", stopAfterMs)
  usableDeadline("wallAfterMs", wallAfterMs)
  if (stopAfterMs > maxActiveMs) throw new RangeError("stopAfterMs exceeds maxActiveMs in ms")
  if (warnAfterMs !== null && warnAfterMs >= (steerAfterMs ?? stopAfterMs)) {
    throw new RangeError("warnAfterMs must precede steerAfterMs and stopAfterMs in ms")
  }
  if (steerAfterMs !== null && steerAfterMs >= stopAfterMs) {
    throw new RangeError("steerAfterMs must precede stopAfterMs in ms")
  }
  return Object.freeze({ warnAfterMs, steerAfterMs, stopAfterMs, wallAfterMs })
}

function requireDeadlineObject(input: unknown) {
  if (input === undefined || input === null) throw new RangeError("deadline settings must be an object")
}

function validateAdminFields(fields: Record<string, unknown>) {
  const hasDurations = durationFields.some(name => Object.hasOwn(fields, name))
  const hasActiveCap = Object.hasOwn(fields, "maxActiveMs")
  const hasWallCap = Object.hasOwn(fields, "maxWallMs")
  if (fields.enabled || hasDurations) {
    if (!hasActiveCap) positiveMs("maxActiveMs", undefined)
    if (!hasWallCap) positiveMs("maxWallMs", undefined)
  }
  if (fields.enabled || hasDurations || hasActiveCap || hasWallCap) {
    resolveTurnDeadline({ ...fields, enabled: true })
  }
}

/** Validate an operator policy before persistence. Disabled policies are still shape-checked. */
export function parseTurnDeadlineAdmin(input: unknown): TurnDeadlineAdminConfig {
  requireDeadlineObject(input)
  const fields = readFields(input, adminFields)
  if (typeof fields.enabled !== "boolean") throw new RangeError("enabled must be a boolean")
  validateAdminFields(fields)
  const config: TurnDeadlineAdminConfig = { enabled: fields.enabled === true }
  return Object.assign(config, fields)
}

function requiredAdminLimits(admin: unknown) {
  requireDeadlineObject(admin)
  const fields = readFields(admin, adminFields)
  if (fields.enabled !== true) throw new RangeError("enabled admin deadline caps are required in ms")
  usableDeadline("maxActiveMs", positiveMs("maxActiveMs", fields.maxActiveMs))
  usableDeadline("maxWallMs", positiveMs("maxWallMs", fields.maxWallMs))
  resolveTurnDeadline(fields)
  return fields
}

/** Validate lower-layer duration overrides against complete enabled administrator limits. */
export function parseTurnDeadlineOverrides(input: unknown, admin?: unknown): TurnDeadlineOverride {
  requireDeadlineObject(input)
  const fields = readFields(input, durationFields)
  resolveTurnDeadline(requiredAdminLimits(admin), fields)
  const config: TurnDeadlineOverride = {}
  return Object.assign(config, fields)
}

function closesDispatch(marker: { at: number } | undefined, start: number) {
  return Boolean(marker && !(marker.at < start))
}

function executionEnded(state: ConversationState, start: number) {
  if (closesDispatch(state.closedTurn, start)) return true
  const { turnID, turnCompletion, turns } = state
  if (!turnID) return closesDispatch(turnCompletion, start)
  if (turnCompletion?.turnID === turnID) return true
  const cancellation = turns?.find(turn => turn.id === turnID)?.cancellation
  return cancellation?.verified === true && cancellation.observedStop
}

function matchesDispatch(state: ConversationState, context: TurnDeadlineContext) {
  const hold = state.budgetReservation
  return state.phase === "running" && !executionEnded(state, context.runStartedAt) &&
    hold?.dispatched === true && Boolean(hold.reservationID) && hold.reservationID === context.reservationID &&
    state.turnID === context.turnID && state.turnID !== "" &&
    state.runStartedAt !== undefined && Object.is(state.runStartedAt, context.runStartedAt)
}

function checkTime(name: string, value: number, earliest: number, latest = maxDateMs) {
  if (!Number.isSafeInteger(value) || value < earliest || value > latest) {
    throw new RangeError(`${name} is outside the valid clock interval in ms`)
  }
}

function elapsed(now: number, context: TurnDeadlineContext) {
  const { runStartedAt, previousNowMs, completedWaitMs = 0, waiting } = context
  checkTime("runStartedAt", runStartedAt, 0)
  checkTime("now", now, runStartedAt)
  if (previousNowMs !== undefined) checkTime("previousNowMs relative to now", previousNowMs, runStartedAt, now)
  if (waiting !== undefined) {
    if (waiting?.kind !== "question" && waiting?.kind !== "approval") throw new RangeError("invalid waiting.kind")
    checkTime("waiting.sinceMs", waiting.sinceMs, runStartedAt, now)
  }
  const beforeCurrentWait = (waiting?.sinceMs ?? now) - runStartedAt
  checkTime("completedWaitMs", completedWaitMs, 0, beforeCurrentWait)
  return { activeElapsedMs: beforeCurrentWait - completedWaitMs, wallElapsedMs: now - runStartedAt }
}

function activeDue(policy: TurnDeadlinePolicy, activeMs: number, waiting?: TurnDeadlineContext["waiting"]) {
  if (waiting) return null
  if (policy.steerAfterMs !== null && activeMs >= policy.steerAfterMs) return "steer"
  if (policy.warnAfterMs !== null && activeMs >= policy.warnAfterMs) return "warn"
  return null
}

/** A due threshold describes this sample only. It provides no evidence of an action or settlement. */
export function previewTurnDeadline(
  state: ConversationState, now: number, context?: TurnDeadlineContext,
): TurnDeadlinePreview | undefined {
  if (!context?.policy || !matchesDispatch(state, context)) return undefined
  const { policy, runStartedAt } = context
  const { activeElapsedMs, wallElapsedMs } = elapsed(now, context)
  // A wait that began after the active stop was due cannot postpone it retroactively.
  const activeExpired = activeElapsedMs >= policy.stopAfterMs
  const pausedMs = activeExpired ? context.completedWaitMs ?? 0 : wallElapsedMs - activeElapsedMs
  checkTime("wallAfterMs", policy.wallAfterMs, 1, maxDateMs - runStartedAt)
  checkTime("stopAfterMs", policy.stopAfterMs, 1, maxDateMs - runStartedAt - pausedMs)
  const remainingActiveMs = Math.max(0, policy.stopAfterMs - activeElapsedMs)
  const remainingWallMs = Math.max(0, policy.wallAfterMs - wallElapsedMs)
  const activeFirst = activeExpired && policy.stopAfterMs + pausedMs < policy.wallAfterMs
  const stopReason = activeFirst ? "active" : remainingWallMs === 0 ? "wall" : null
  return {
    enforced: false, asOfMs: now, activeElapsedMs, wallElapsedMs, remainingActiveMs, remainingWallMs,
    remainingMs: Math.min(remainingActiveMs, remainingWallMs),
    due: stopReason ? "stop" : activeDue(policy, activeElapsedMs, context.waiting),
    stopReason,
  }
}
