import { z } from "zod"
import type { ConversationState, KeyValueStorage } from "../state"
import {
  parseTurnDeadlineAdmin, previewTurnDeadline, resolveTurnDeadline,
  type TurnDeadlineContext, type TurnDeadlinePolicy,
} from "../turn-deadline"
import type { ConversationTransactionStorage } from "./mutation"

// One private record per conversation. Neither state nor replay receipts carry this evidence.
export const TURN_DEADLINE_CLOCK_KEY = "turnDeadlineClock"
export interface DispatchDeadlinePolicy { admin: unknown; agent?: unknown; workOrder?: unknown }

const count = z.number().int().nonnegative()
const maxDateMs = 8_640_000_000_000_000
const time = count.max(maxDateMs)
const duration = z.number().int().positive()
const identity = z.strictObject({
  reservationID: z.string().min(1), reservationDate: z.string().min(1),
  runStartedAt: time, turnID: z.string().min(1).optional(),
})
const counts = { openQuestions: count, openApprovals: count }
const sampleSchema = z.strictObject({ version: duration, atMs: time, complete: z.literal(true), ...counts })
const waitChange = z.strictObject({
  requestID: z.string().min(1).max(128), kind: z.enum(["approval", "question"]),
  action: z.enum(["open", "close"]), atMs: time,
})
const waitReceipt = waitChange.extend({ dispatch: identity, sessionID: z.string().min(1).max(256), sequence: duration })
const waitHistory = z.strictObject({ sessionID: waitReceipt.shape.sessionID, changes: z.array(waitChange).min(1).max(128) })
export const extensionRequest = z.strictObject({
  requestID: z.uuid(), minutes: z.union([z.literal(15), z.literal(30)]),
  runtimeGeneration: z.string().min(1).max(256), sessionID: waitReceipt.shape.sessionID,
})
const clockSchema = z.strictObject({
  ...identity.shape, ...counts, schemaVersion: z.literal(1), version: count,
  policy: z.strictObject({
    warnAfterMs: duration.nullable(), steerAfterMs: duration.nullable(), stopAfterMs: duration, wallAfterMs: duration,
  }),
  maxActiveMs: duration.optional(),
  extension: extensionRequest.extend({ requestedAt: time,
    decline: z.strictObject({ owner: z.hex().length(64), at: time }).optional(),
    grant: z.strictObject({ owner: z.hex().length(64), at: time, originalStopMs: duration }).optional(),
  }).optional(),
  previousNowMs: time, completedWaitMs: count, history: waitHistory.optional(),
  waitHistoryVersion: z.literal(1).optional(),
  waiting: z.strictObject({ kind: z.enum(["question", "approval"]), sinceMs: time }).optional(),
})

export type TurnDeadlineBinding = z.infer<typeof identity>
export type TurnDeadlineSample = z.infer<typeof sampleSchema>
export type TurnDeadlineClock = z.infer<typeof clockSchema>

const dispatchPolicyFields = ["admin", "agent", "workOrder"]

function dispatchPolicyInput(input: unknown) {
  if (typeof input !== "object" || input === null) throw new RangeError("Invalid dispatch deadline settings")
  const prototype = Object.getPrototypeOf(input)
  if (prototype !== Object.prototype && prototype !== null) throw new RangeError("Invalid dispatch deadline settings")
  const fields: Record<string, unknown> = Object.create(null)
  for (const name of Reflect.ownKeys(input)) {
    if (typeof name !== "string" || !dispatchPolicyFields.includes(name)) {
      throw new RangeError("Invalid dispatch deadline settings")
    }
    fields[name] = Object.getOwnPropertyDescriptor(input, name)?.value
  }
  if (!Object.hasOwn(fields, "admin")) throw new RangeError("Invalid dispatch deadline settings")
  return fields
}

export function dispatchClockLimits(input?: DispatchDeadlinePolicy) {
  if (input === undefined) return { policy: null, maxActiveMs: undefined }
  const fields = dispatchPolicyInput(input)
  const policy = resolveTurnDeadline(fields.admin, fields.agent, fields.workOrder)
  return { policy, maxActiveMs: policy ? parseTurnDeadlineAdmin(fields.admin).maxActiveMs : undefined }
}

export function resolveDispatchDeadline(input?: DispatchDeadlinePolicy) {
  return dispatchClockLimits(input).policy
}

/** Build trusted dispatch input only from persisted settings or a trusted caller. */
export function dispatchDeadlinePolicy(
  settings?: { turnDeadline?: unknown; turnDeadlineAgent?: unknown },
): DispatchDeadlinePolicy | undefined {
  if (!settings || (settings.turnDeadline === undefined && settings.turnDeadlineAgent === undefined)) return undefined
  return {
    admin: settings.turnDeadline,
    ...(settings.turnDeadlineAgent !== undefined ? { agent: settings.turnDeadlineAgent } : {}),
  }
}

/** A missing settings read never downgrades an enabled policy to observation-only dispatch. */
export async function settingsDispatchDeadline(
  deadlinePolicy: DispatchDeadlinePolicy | undefined,
  load: () => Promise<{ turnDeadline?: unknown; turnDeadlineAgent?: unknown }>,
): Promise<{ ok: true; policy: DispatchDeadlinePolicy | undefined } | { ok: false }> {
  if (deadlinePolicy !== undefined) return { ok: true, policy: deadlinePolicy }
  try {
    return { ok: true, policy: dispatchDeadlinePolicy(await load()) }
  } catch {
    return { ok: false }
  }
}

function ownsTurn(state: ConversationState, binding: TurnDeadlineBinding) {
  if (!binding.turnID) return true
  const turn = state.turns?.find(item => item.id === binding.turnID)
  return turn?.reservationID === binding.reservationID && (turn.state === "running" || turn.state === "dispatched")
}

function dispatchBinding(state: ConversationState, policy: TurnDeadlinePolicy) {
  const hold = state.budgetReservation
  if (!hold?.dispatched || state.phase !== "admitting") throw new RangeError("Invalid deadline dispatch")
  const binding = identity.safeParse({
    reservationID: hold.reservationID, reservationDate: hold.date, runStartedAt: state.runStartedAt,
    ...(state.turnID !== undefined ? { turnID: state.turnID } : {}),
  })
  if (!binding.success || !ownsTurn(state, binding.data) ||
      Math.max(policy.stopAfterMs, policy.wallAfterMs) > maxDateMs - binding.data.runStartedAt) {
    throw new RangeError("Invalid deadline dispatch")
  }
  return binding.data
}

/** Called only inside the dispatch transaction, after the queue head and hold have been bound. */
export async function bindTurnDeadlineClock(tx: KeyValueStorage, state: ConversationState, policy: TurnDeadlinePolicy | null, maxActiveMs?: number) {
  if (!policy) {
    if (await tx.get(TURN_DEADLINE_CLOCK_KEY) !== undefined) await tx.delete(TURN_DEADLINE_CLOCK_KEY)
    return
  }
  const binding = dispatchBinding(state, policy)
  await tx.put(TURN_DEADLINE_CLOCK_KEY, {
    schemaVersion: 1, ...binding, policy, ...(maxActiveMs ? { maxActiveMs } : {}), previousNowMs: binding.runStartedAt,
    version: 0, completedWaitMs: 0, openQuestions: 0, openApprovals: 0,
  } satisfies TurnDeadlineClock)
}

function waitKind(snapshot: Pick<TurnDeadlineSample, "openQuestions" | "openApprovals">) {
  if (snapshot.openQuestions) return "question"
  if (snapshot.openApprovals) return "approval"
  return undefined
}

function sameBinding(binding: TurnDeadlineBinding, clock: TurnDeadlineClock) {
  return binding.reservationID === clock.reservationID && binding.reservationDate === clock.reservationDate &&
    binding.runStartedAt === clock.runStartedAt && binding.turnID === clock.turnID
}

function ownsClock(state: ConversationState, clock: TurnDeadlineClock, binding: TurnDeadlineBinding) {
  return validExtension(clock) && sameBinding(binding, clock) && state.budgetReservation?.date === clock.reservationDate && ownsTurn(state, clock)
}

function possibleWaitHistory(clock: TurnDeadlineClock) {
  const { version, completedWaitMs, previousNowMs, waiting, policy } = clock
  // A credited interval needs an open and a close. A subsequent wait needs another open.
  const completedSamples = completedWaitMs > 0 ? 2 : 0
  if (waiting) return version >= completedSamples + (waiting.sinceMs === previousNowMs ? 1 : 2)
  if (version < completedSamples) return false
  if (version !== 2 || !completedWaitMs) return true
  // With just two samples the last one closed the only wait, at or before the wall limit.
  const end = Math.min(previousNowMs - clock.runStartedAt, policy.wallAfterMs)
  return end - completedWaitMs < policy.stopAfterMs
}

function validHistory(clock: TurnDeadlineClock, expired: boolean) {
  if (clock.version === 0 && (clock.previousNowMs !== clock.runStartedAt || waitKind(clock))) return false
  if (clock.completedWaitMs > clock.policy.wallAfterMs || !possibleWaitHistory(clock)) return false
  return clock.waiting?.kind === (expired ? undefined : waitKind(clock))
}

function validDecisionTime(at: number, requestedAt: number, clock: TurnDeadlineClock) {
  return at >= requestedAt && at < clock.runStartedAt + clock.policy.wallAfterMs
}

function validExtension(clock: TurnDeadlineClock) {
  const { extension, maxActiveMs, policy } = clock
  if (maxActiveMs !== undefined && policy.stopAfterMs > maxActiveMs) return false
  if (!extension) return true
  if (!maxActiveMs || extension.requestedAt < clock.runStartedAt) return false
  const { grant, decline, minutes } = extension
  if (decline) return !grant && validDecisionTime(decline.at, extension.requestedAt, clock)
  return !grant || (validDecisionTime(grant.at, extension.requestedAt, clock) &&
    grant.originalStopMs + minutes * 60_000 === policy.stopAfterMs)
}

export async function currentClock(tx: KeyValueStorage, binding: TurnDeadlineBinding) {
  const [state, raw] = await Promise.all([tx.get<ConversationState>("state"), tx.get(TURN_DEADLINE_CLOCK_KEY)])
  const parsed = clockSchema.safeParse(raw)
  if (!state || !parsed.success || !ownsClock(state, parsed.data, binding)) return undefined
  const clock = parsed.data
  try {
    if (!consistentHistory(clock, state)) return undefined
    // Validate the persisted effective thresholds without consulting current settings or adding defaults.
    const { stopAfterMs: maxActiveMs, wallAfterMs: maxWallMs } = clock.policy
    const policy = resolveTurnDeadline({ enabled: true, maxActiveMs, maxWallMs }, clock.policy)
    if (!policy) return undefined
    clock.policy = policy
    const preview = previewTurnDeadline(state, clock.previousNowMs, clock)
    if (preview && validHistory(clock, preview.due === "stop")) return { state, clock }
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
  }
  return undefined
}

export function loadTurnDeadlineClock(storage: ConversationTransactionStorage, binding: TurnDeadlineBinding) {
  return storage.transaction(async tx => (await currentClock(tx, binding))?.clock)
}

function nonemptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0
}

function validStart(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

export function stateBinding(state: ConversationState): TurnDeadlineBinding | undefined {
  const hold = state.budgetReservation
  if (!hold?.dispatched || !nonemptyString(hold.reservationID) || !nonemptyString(hold.date)) return undefined
  if (!validStart(state.runStartedAt)) return undefined
  if (state.turnID !== undefined && !nonemptyString(state.turnID)) return undefined
  return {
    reservationID: hold.reservationID, reservationDate: hold.date, runStartedAt: state.runStartedAt,
    ...(state.turnID !== undefined ? { turnID: state.turnID } : {}),
  }
}

function clockContext(clock: TurnDeadlineClock): TurnDeadlineContext {
  return {
    policy: clock.policy, reservationID: clock.reservationID, runStartedAt: clock.runStartedAt,
    ...(clock.turnID !== undefined ? { turnID: clock.turnID } : {}),
    previousNowMs: clock.previousNowMs, completedWaitMs: clock.completedWaitMs,
    ...(clock.waiting !== undefined ? { waiting: clock.waiting } : {}),
  }
}

/** Read-only, fail-closed context for status; never exposes clock fields. */
export async function loadTurnDeadlineContext(
  storage: ConversationTransactionStorage, state: ConversationState, now: number,
): Promise<TurnDeadlineContext | undefined> {
  const binding = stateBinding(state)
  if (!binding || !Number.isSafeInteger(now) || now < binding.runStartedAt) return undefined
  const clock = await loadTurnDeadlineClock(storage, binding)
  if (!clock || clock.previousNowMs > now) return undefined
  return clockContext(clock)
}

/** A valid bound clock owns the turn's deadlines instead of the legacy 30-minute close. */
export async function hasTurnDeadlineClock(
  storage: ConversationTransactionStorage, state: ConversationState,
): Promise<boolean> {
  const binding = stateBinding(state)
  if (!binding) return false
  // Malformed/mismatched records already load as undefined; storage failures propagate fail-closed.
  return (await loadTurnDeadlineClock(storage, binding)) !== undefined
}

function replay(clock: TurnDeadlineClock, sample: TurnDeadlineSample) {
  if (sample.version === clock.version + 1) return false
  if (sample.version === clock.version && sample.atMs === clock.previousNowMs &&
      sample.openQuestions === clock.openQuestions && sample.openApprovals === clock.openApprovals) return true
  throw new RangeError("Conflicting or out-of-order deadline sample")
}

function nextClock(clock: TurnDeadlineClock, sample: TurnDeadlineSample, expired: boolean): TurnDeadlineClock {
  const { waiting, ...prior } = clock
  const { version, atMs, openQuestions, openApprovals } = sample
  const next = { ...prior, version, previousNowMs: atMs, openQuestions, openApprovals }
  // The union of all open human waits is one pause, even when its representative kind changes.
  const kind = expired ? undefined : waitKind(sample)
  if (kind) return { ...next, waiting: { kind, sinceMs: waiting?.sinceMs ?? atMs } }
  if (waiting) {
    const end = Math.min(atMs, clock.runStartedAt + clock.policy.wallAfterMs)
    next.completedWaitMs += end - waiting.sinceMs
  }
  return next
}

/** Sessionless samples only. Live runtime counts cannot prove ordered wait continuity. */
export async function advanceTurnDeadlineClock(
  storage: ConversationTransactionStorage, binding: TurnDeadlineBinding, sample: unknown,
) {
  const parsed = sampleSchema.safeParse(sample)
  if (!parsed.success) throw new RangeError("Invalid deadline sample")
  return storage.transaction(async tx => {
    const current = await currentClock(tx, binding)
    if (!current) return undefined
    const { clock, state } = current
    if (state.sessionID !== undefined || clock.history) throw new RangeError("Expected ordered wait receipts")
    if (replay(clock, parsed.data)) return clock
    const preview = previewTurnDeadline(state, parsed.data.atMs, clock)
    if (!preview) return undefined
    const next = nextClock(clock, parsed.data, preview.due === "stop")
    await tx.put(TURN_DEADLINE_CLOCK_KEY, next)
    return next
  })
}

// Rebuild the union from the complete dispatch-local prefix. Retain closed IDs
// too: a repeated opening at a later sequence must not earn a second pause.
function replayWaits(clock: TurnDeadlineClock, state: ConversationState, changes: z.infer<typeof waitChange>[]) {
  let replayed: TurnDeadlineClock = {
    ...clock, waiting: undefined, version: 0, previousNowMs: clock.runStartedAt,
    completedWaitMs: 0, openQuestions: 0, openApprovals: 0,
  }
  const requests = new Map<string, "approval" | "question" | "closed">()
  let previous = 0
  let openQuestions = 0
  let openApprovals = 0
  for (const { requestID, kind, action, atMs } of changes) {
    if (atMs < previous) throw new RangeError("Wait time regressed")
    previous = atMs
    const opening = action === "open"
    if (requests.get(requestID) !== (opening ? undefined : kind)) throw new RangeError("Invalid wait lifecycle")
    requests.set(requestID, opening ? kind : "closed")
    if (kind === "question") openQuestions += opening ? 1 : -1
    else openApprovals += opening ? 1 : -1
    const preview = previewTurnDeadline(state, atMs, replayed)
    if (!preview) throw new RangeError("Invalid wait dispatch")
    replayed = nextClock(replayed, {
      complete: true, version: replayed.version + 1, atMs, openQuestions, openApprovals,
    }, preview.due === "stop")
  }
  return replayed
}

function consistentHistory(clock: TurnDeadlineClock, state: ConversationState) {
  const { history } = clock
  // Once lifecycle receipts have been used, their absence is evidence loss,
  // not a legacy sample-only clock. Keep that distinction across eviction.
  if (!history) return clock.waitHistoryVersion === undefined
  const { changes } = history
  const counts = replayWaits(clock, state, changes)
  return counts.completedWaitMs === clock.completedWaitMs && counts.waiting?.sinceMs === clock.waiting?.sinceMs &&
    history.sessionID === state.sessionID && changes.length === clock.version &&
    (changes[0]?.atMs ?? -1) >= clock.runStartedAt && changes.at(-1)?.atMs === clock.previousNowMs &&
    counts.openQuestions === clock.openQuestions && counts.openApprovals === clock.openApprovals
}

function nextHistory(clock: TurnDeadlineClock, receipt: z.infer<typeof waitReceipt>) {
  const { sessionID, sequence, dispatch: _dispatch, ...change } = receipt
  const changes = clock.history?.changes ?? []
  if (changes.length !== clock.version || (clock.history && clock.history.sessionID !== sessionID)) {
    throw new RangeError("Missing wait history")
  }
  if (sequence <= changes.length && JSON.stringify(changes[sequence - 1]) === JSON.stringify(change)) return
  if (sequence !== changes.length + 1 || change.atMs < clock.previousNowMs) throw new RangeError("Invalid wait sequence")
  return waitHistory.parse({ sessionID, changes: [...changes, change] })
}

/** Trusted lifecycle ingress only. Never feed list snapshots or ephemeral events here. */
export async function recordTurnWait(storage: ConversationTransactionStorage, input: unknown) {
  const receipt = waitReceipt.parse(input)
  return storage.transaction(async tx => {
    const current = await currentClock(tx, receipt.dispatch)
    if (!current || current.state.sessionID !== receipt.sessionID) return undefined
    const { clock, state } = current
    const history = nextHistory(clock, receipt)
    if (!history) return clock
    const next = { ...replayWaits(clock, state, history.changes), waitHistoryVersion: 1 as const, history }
    await tx.put(TURN_DEADLINE_CLOCK_KEY, next)
    return next
  })
}
