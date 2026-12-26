import type { ConversationEvent } from "../events"
import type { ContainerPort } from "../opencode"
import { ConversationStore, type ConversationState, type KeyValueStorage } from "../state"
import { quotaBlockFromRefusal, type QuotaBlock, type QuotaRefusal } from "../tenancy-quota-contract"
import { keyFingerprint, writeState } from "../turn-receipts"
import { hasVerifiedStop, transitionedTurn, turnByID } from "../turns"
import type { ConversationLeaseRecord } from "./lease-state"
import type { ConversationTransactionStorage } from "./mutation"
import { dispatchOwner, exhaustedProgress } from "./session-recheck"

export const QUOTA_STOP_PENDING = "quotaStopPending"

interface Runtime {
  container?: { running: boolean }
  native: boolean
  generation?: string
  port?: ContainerPort
}

export interface QuotaStopPorts {
  storage(): ConversationTransactionStorage
  key(): string | undefined
  runtime(): Runtime
  locked<T>(task: () => Promise<T>): Promise<T>
  stopRuntime(): Promise<boolean>
  releaseLease(): Promise<boolean>
  event(event: ConversationEvent, owns: (state: ConversationState) => boolean): Promise<void>
  count(name: string): Promise<void>
}

interface ConfirmedStop {
  token: string
  owner: string
  destination: string
  leaseAt?: number
  block: QuotaBlock
}

function ownerOf(state: ConversationState, epoch?: number) {
  const turn = state.turnID ? turnByID(state, state.turnID) : undefined
  return keyFingerprint(JSON.stringify([epoch, dispatchOwner(state), state.phase, state.closedTurn, turn?.state, turn?.runtimeGeneration]))
}

function destination(key: string | undefined, state: ConversationState) {
  return keyFingerprint(JSON.stringify([key, state.transport, state.slack?.channel, state.slack?.replyTs]))
}

async function read(storage: KeyValueStorage) {
  const [state, epoch, lease, pending] = await Promise.all([
    new ConversationStore(storage).recoveryState(), storage.get<number>("conversationJobEpoch"),
    storage.get<ConversationLeaseRecord>("containerLease"), storage.get<ConfirmedStop>(QUOTA_STOP_PENDING),
  ])
  return { state, epoch, lease, pending, owner: ownerOf(state, epoch) }
}

export async function captureStopOwner(ports: QuotaStopPorts, requireLease: boolean) {
  const runtime = ports.runtime()
  const key = ports.key()
  const { state, owner, pending } = await read(ports.storage())
  return { runtime, owner, pending, requireLease, destination: destination(key, state) }
}

type Snapshot = Awaited<ReturnType<typeof captureStopOwner>>

function unchanged(before: Runtime, current: Runtime) {
  return before.container === current.container && current.container?.running === true &&
    before.generation === current.generation && before.port === current.port
}

function stopped(before: Runtime, current: Runtime) {
  return before.container === current.container && current.container?.running === false &&
    current.generation === undefined && current.port === undefined
}

function capacityDenied(lease: ConversationLeaseRecord | undefined) {
  return lease?.desired === "held" && lease.status === "pending" && lease.errorCode === "capacity"
}

async function stopOwner(ports: QuotaStopPorts, original: Snapshot, refusal: QuotaRefusal) {
  const { owner, lease, pending } = await read(ports.storage())
  if (pending || owner !== original.owner || !unchanged(original.runtime, ports.runtime())) return undefined
  if ((original.requireLease || lease) && !capacityDenied(lease)) return undefined
  const confirmed = await ports.stopRuntime().catch(() => false)
  const token = crypto.randomUUID()
  const saved = await ports.storage().transaction(async txn => {
    const current = await read(txn)
    const leaseAt = lease?.requestStartedAt
    if (current.pending || owner !== current.owner || current.lease?.requestStartedAt !== leaseAt) return false
    if (!confirmed && unchanged(original.runtime, ports.runtime())) {
      await writeState(txn, current.state, { ...current.state, blocked: quotaBlockFromRefusal(refusal, "blocked") }, {})
      return true
    }
    if (!confirmed || !stopped(original.runtime, ports.runtime())) return false
    // A retry can complete only a confirmed shutdown, never an intent or a refusal alone.
    await txn.put(QUOTA_STOP_PENDING, {
      token, owner, destination: original.destination, leaseAt, block: quotaBlockFromRefusal(refusal, "stopped"),
    } satisfies ConfirmedStop)
    return true
  })
  if (!saved) return undefined
  if (!confirmed) await ports.count("quota.lease.stop_failed").catch(() => undefined)
  return confirmed ? token : undefined
}

function activeTurn(state: ConversationState) {
  const turn = state.turnID ? turnByID(state, state.turnID) : undefined
  if (!turn || turn.sessionID !== state.sessionID || (turn.state !== "running" && turn.state !== "dispatched")) return undefined
  if (state.budgetReservation?.dispatched && state.budgetReservation.reservationID !== turn.reservationID) return undefined
  return turn
}

function stoppedTurn(state: ConversationState, blocked: QuotaBlock, finishedAt: number) {
  const turn = activeTurn(state)
  if (!turn) return undefined
  const cancelled = hasVerifiedStop(turn)
  if (!cancelled && state.turnCompletion?.turnID === turn.id) return undefined
  return transitionedTurn(state, turn.id, { state: cancelled ? "cancelled" : "failed", finishedAt, blocked })
}

function activeDispatch(state: ConversationState): boolean {
  return Boolean(state.turnID) || state.phase === "running" || state.phase === "settling" ||
    (state.phase === "admitting" && state.budgetReservation?.dispatched === true)
}

function closure(state: ConversationState, blocked: QuotaBlock): ConversationState {
  if (state.closedTurn || !activeDispatch(state)) return { ...state, blocked }
  const at = blocked.at ?? Date.now()
  const moved = stoppedTurn(state, blocked, at)
  // A container shutdown cannot override another turn's evidence or close an unproven owner.
  if (state.turnID && !moved) return { ...state, blocked }
  return closeDispatch(moved?.next ?? state, blocked, at)
}

function closeDispatch(state: ConversationState, blocked: QuotaBlock, at: number): ConversationState {
  const held = state.budgetReservation?.dispatched === true
  return {
    ...state, blocked, phase: "idle", runStartedAt: undefined, turnID: undefined, turnRetry: undefined,
    settlementError: held ? "container stopped by quota; usage reservation retained for reconciliation" : undefined,
    settlementProgress: held && state.settlementProgress ? exhaustedProgress(state) : undefined,
    closedTurn: held ? { at, reason: "quota_stopped", sessionID: state.sessionID } : undefined,
    lastTurnError: "quota exceeded: " + blocked.limit,
  }
}

function validLease(stop: ConfirmedStop, lease: ConversationLeaseRecord | undefined) {
  if (!lease) return stop.leaseAt === undefined
  return capacityDenied(lease) && stop.leaseAt === lease.requestStartedAt
}

/** The refused renewal already scheduled a retry. Leave its evidence intact until closure commits. */
export async function pendingQuotaStop(ports: QuotaStopPorts): Promise<boolean> {
  const runtime = ports.runtime()
  if (!runtime.native || runtime.container?.running !== false) return false
  const storage = ports.storage()
  if (!await storage.get(QUOTA_STOP_PENDING)) return false
  const { owner, pending, lease } = await read(storage)
  return Boolean(pending?.token && pending.owner === owner && lease && validLease(pending, lease) &&
    stopped(runtime, ports.runtime()))
}

async function commitStop(ports: QuotaStopPorts, original: Snapshot, token: string) {
  return ports.storage().transaction(async txn => {
    const { owner, state, pending, lease, epoch } = await read(txn)
    if (pending?.token !== token) return undefined
    await txn.delete(QUOTA_STOP_PENDING)
    if (owner !== original.owner || pending.owner !== owner || !validLease(pending, lease)) return undefined
    if (!stopped(original.runtime, ports.runtime())) return undefined
    const next = closure(state, pending.block)
    await writeState(txn, state, next, {})
    return { pending, epoch, closed: ownerOf(next, epoch), turnID: state.turnID, held: state.budgetReservation?.dispatched === true,
      notify: next.turnID === undefined }
  })
}

async function complete(ports: QuotaStopPorts, original: Snapshot, refusal?: QuotaRefusal) {
  const token = refusal ? await stopOwner(ports, original, refusal) : original.pending?.token
  if (!token) return undefined
  const result = await commitStop(ports, original, token)
  if (!result) return undefined
  const current = await read(ports.storage())
  if (current.owner !== result.closed || !validLease(result.pending, current.lease) || !stopped(original.runtime, ports.runtime())) return undefined
  const released = await ports.releaseLease().catch(() => false)
  return { ...result, released }
}

/** Delivery runs outside both locks, retaining the original turn and Slack destination. */
export async function finishQuotaStop(ports: QuotaStopPorts, original: Snapshot, refusal?: QuotaRefusal) {
  const result = await ports.locked(() => complete(ports, original, refusal))
  if (!result) return false
  const { pending, closed, epoch, held, turnID, released } = result
  await Promise.allSettled([
    ports.count("quota.stopped"), ports.count("quota.stopped." + pending.block.limit),
    ports.count(released ? "quota.lease.stopped.released" : "quota.lease.stopped.release_pending"),
    ...(held ? [ports.count("quota.lease.stopped.hold_retained")] : []),
  ])
  const message = "Container stopped: tenant quota exceeded (" + pending.block.limit + ")." +
    (held ? " The usage hold remains active." : "") + (released ? "" : " Lease release is pending.")
  const owns = (state: ConversationState) => ownerOf(state, epoch) === closed && destination(ports.key(), state) === pending.destination
  if (result.notify && (await read(ports.storage())).owner === closed) await ports.event({ type: "error", turnID, message }, owns).catch(() => undefined)
  return true
}
