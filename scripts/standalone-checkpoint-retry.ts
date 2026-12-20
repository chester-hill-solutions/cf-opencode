import { z } from "zod"
import { CHECKPOINT_RETRY_LIMIT, CHECKPOINT_RETRY_MS, prepareLifecycleJob } from "../src/conversation/lifecycle-handlers"
import { isEmbeddedSessionOwnerMetadata, SESSION_OWNER_KEY } from "../src/conversation/session-owner"
import type { ConversationState } from "../src/state"
import { requireCheckpointAuthorization, writeStandaloneCheckpointInTransaction, type Capture, type Receipt } from "./standalone-checkpoint"
import type { StandaloneConversationTransaction as Tx } from "./standalone-conversation-storage"
import { standaloneSessionJobs, type StandaloneSessionWake } from "./standalone-session-jobs"
import { resumeWorkspaceBinding, type StandaloneWorkspaceOwnershipGate } from "./standalone-workspace-ownership"

const kind = "checkpoint:retry"
const epochKey = "conversationJobEpoch"
const pin = z.strictObject({ workspaceID: z.uuid(), revisionID: z.uuid(), sha256: z.string().regex(/^[a-f0-9]{64}$/) })
const ownerID = z.string().regex(/^[A-Za-z0-9_.:-]{1,256}$/)
const identity = z.strictObject({
  requestID: z.uuid().lowercase(),
  turn: z.strictObject({ sessionID: ownerID, turnID: ownerID, operationID: ownerID }),
  checkpoint: pin,
})
const operation = z.strictObject({
  identity, token: z.uuid(), epoch: z.int().positive(), attempts: z.int().min(0).max(CHECKPOINT_RETRY_LIMIT),
  status: z.enum(["pending", "cancelled", "exhausted", "verified"]),
  receipt: z.strictObject({ checkpoint: pin, key: z.string(), size: z.int().positive(), version: z.string() }).optional(),
})
type Operation = z.infer<typeof operation>

/** Host-only authority for one original request. Never reconstructed from a wake or archive. */
export type CheckpointRetryBinding = Pick<Capture, "source" | "archive" | "key" | "turn" | "checkpoint"> & {
  conversationID: string
  requestID: string
}

export interface CheckpointRetryControl {
  schedule(at?: number): Promise<Operation>
  cancel(): Promise<Operation | undefined>
  status(): Promise<Operation | undefined>
}

type Host = {
  handle: Capture["handle"]
  ownership: StandaloneWorkspaceOwnershipGate
  conversationID: string
  current(): boolean
  blocked(): Promise<boolean>
  lock<T>(run: () => Promise<T>): Promise<T>
  arm(): void
}

function checkedIdentity(binding: CheckpointRetryBinding, scope: string) {
  if (binding.conversationID !== scope || !binding.key || !binding.source?.get ||
    !binding.archive?.get || !binding.archive.head || !binding.archive.put) {
    throw new Error("Incomplete or mismatched checkpoint binding")
  }
  return identity.parse({ requestID: binding.requestID, turn: binding.turn, checkpoint: binding.checkpoint })
}

async function readState(tx: Tx, sessionID: string) {
  const state = await tx.get<ConversationState>("state")
  if (!isEmbeddedSessionOwnerMetadata(SESSION_OWNER_KEY, await tx.get(SESSION_OWNER_KEY)) ||
    !state || state.sessionID !== sessionID || state.lifecycleJobsSealed || await tx.get("lifecycleJobsSealed")) {
    throw new Error("Checkpoint owner unavailable")
  }
  return state
}

function idle(state: ConversationState) {
  return state.phase === "idle" && !state.turnID && !state.admissionID && !state.budgetReservation &&
    !state.turnRetry && !state.queue?.length && !Object.keys(state.pending ?? {}).length
}

function matchesPending(state: ConversationState, wake: StandaloneSessionWake, row: Operation) {
  return row.token === wake.token && state.checkpointPending === true && state.checkpointRetryAt === wake.time && state.checkpointAttempts === row.attempts
}

export function checkpointRetryHost(host: Host, binding: CheckpointRetryBinding) {
  const { handle, current, conversationID } = host
  const id = checkedIdentity(binding, conversationID)
  requireCheckpointAuthorization(binding.key, current)
  const recordKey = "standalone:checkpoint-retry:v1:" + id.requestID
  const capture = { ...binding, ...id, handle, fence: handle.fence, current }
  const transaction = <T>(run: (tx: Tx) => Promise<T>) => handle.transaction(run, current, handle.fence)

  async function read(tx: Tx) {
    const value = await tx.get(recordKey)
    if (value === undefined) return
    const row = operation.parse(value)
    if (JSON.stringify(row.identity) !== JSON.stringify(id)) throw new Error("Checkpoint request identity conflict")
    return row
  }

  async function enqueue(tx: Tx, state: ConversationState, row: Omit<Operation, "token">, at: number) {
    const jobs = standaloneSessionJobs(tx, true)
    await jobs.schedule(kind, at, { claimID: id.requestID, epoch: row.epoch, dueAt: at })
    const wake = (await jobs.pending()).find(item => item.kind === kind)
    if (!wake) throw new Error("Checkpoint wake missing")
    const pending = { ...row, token: wake.token }
    await tx.put("state", { ...state, checkpointPending: true, checkpointRetryAt: at, checkpointAttempts: row.attempts })
    await tx.put(recordKey, pending)
    return pending
  }

  async function schedule(at = Date.now()) {
    if (!current() || await host.blocked()) throw new Error("Checkpoint admission blocked")
    await host.ownership.acquire()
    const result = await transaction(async tx => {
      const state = await readState(tx, id.turn.sessionID)
      const existing = await read(tx)
      if (existing) return existing
      if (!idle(state) || state.checkpointPending || (await tx.list({ prefix: "sessionJob:", limit: 1 })).size) {
        throw new Error("Checkpoint admission busy")
      }
      await resumeWorkspaceBinding(tx, handle.fence, id.turn)
      const stored = await tx.get(epochKey)
      const epoch = stored === undefined ? 1 : z.int().positive().parse(stored)
      if (stored === undefined) await tx.put(epochKey, epoch)
      return enqueue(tx, state, { identity: id, epoch, attempts: 0, status: "pending" }, at)
    })
    host.arm()
    return result
  }

  async function selected(tx: Tx, due?: StandaloneSessionWake) {
    const row = await read(tx)
    if (row?.status !== "pending" || row.epoch !== await tx.get(epochKey)) return
    const jobs = standaloneSessionJobs(tx, true)
    const wake = (await jobs.pending()).find(job => job.kind === kind)
    if (!wake || wake.payload.claimID !== id.requestID || wake.payload.epoch !== row.epoch ||
      (due && due.token !== wake.token)) return
    const state = await readState(tx, id.turn.sessionID)
    if (!matchesPending(state, wake, row)) return
    return { state, row, wake, jobs }
  }

  type Selection = NonNullable<Awaited<ReturnType<typeof selected>>>
  async function finish(tx: Tx, { state, row }: Selection, status: Operation["status"], receipt?: Receipt) {
    const result = { ...row, status, receipt }
    await tx.put(recordKey, result)
    await tx.put("state", { ...state, checkpointPending: undefined, checkpointRetryAt: undefined, checkpointAttempts: undefined })
    return result
  }

  async function cancel() {
    if (!current()) throw new Error("Checkpoint owner retired")
    await host.ownership.acquire()
    return transaction(async tx => {
      const match = await selected(tx)
      if (!match) return read(tx)
      await resumeWorkspaceBinding(tx, handle.fence, id.turn)
      if (!await match.jobs.acknowledge(kind, match.wake.token)) throw new Error("Checkpoint wake replaced")
      return finish(tx, match, "cancelled")
    })
  }

  async function claim(tx: Tx, due: StandaloneSessionWake): Promise<false | "retry" | "reconcile"> {
    const match = await selected(tx, due)
    if (!match || !idle(match.state)) return false
    const { state, row, wake } = match
    const decision = prepareLifecycleJob(wake, {
      now: Date.now(), epoch: row.epoch, sealed: false, currentToken: due.token, receipt: "new",
      checkpointPending: state.checkpointPending, checkpointRetryAt: state.checkpointRetryAt,
    })
    if (decision.action !== "claim") return false
    await resumeWorkspaceBinding(tx, handle.fence, id.turn)
    if (row.attempts === CHECKPOINT_RETRY_LIMIT) return "reconcile"
    // Count before I/O: interrupted activations cannot reset the attempt budget.
    await tx.put(recordKey, { ...row, attempts: row.attempts + 1 })
    await tx.put("state", { ...state, checkpointAttempts: row.attempts + 1 })
    return "retry"
  }

  async function dispatch(due: StandaloneSessionWake) {
    if (!current() || due.payload.claimID !== id.requestID || await host.blocked()) return false
    await host.ownership.acquire()
    const claimed = await transaction(tx => claim(tx, due))
    if (!claimed) return false
    return transaction(async tx => {
      const match = await selected(tx, due)
      if (!match) return false
      await resumeWorkspaceBinding(tx, handle.fence, id.turn)
      // This removal is provisional until the verified receipt or replacement wake commits.
      if (!await match.jobs.acknowledge(kind, due.token)) return false
      let receipt: Receipt
      try {
        receipt = await writeStandaloneCheckpointInTransaction(tx, capture, { operationID: id.requestID, conversationID, mode: claimed })
      } catch {
        if (claimed === "reconcile") await finish(tx, match, "exhausted")
        else await enqueue(tx, match.state, match.row, Date.now() + CHECKPOINT_RETRY_MS)
        return true
      }
      await finish(tx, match, "verified", receipt)
      return true
    })
  }

  const control: CheckpointRetryControl = {
    schedule: at => host.lock(() => schedule(at)),
    cancel: () => host.lock(cancel),
    status: () => transaction(read),
  }
  return { control, dispatch: (due: StandaloneSessionWake) => host.lock(() => dispatch(due)) }
}
