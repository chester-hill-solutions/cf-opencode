import { requireUnretiredScope } from "./standalone-disposable-fence"
import { z } from "zod"
import { isConversationLeaseRecord } from "../src/conversation/lease-state"
import { prepareLifecycleJob } from "../src/conversation/lifecycle-handlers"
import { isEmbeddedSessionOwnerMetadata, SESSION_OWNER_KEY } from "../src/conversation/session-owner"
import type { ConversationState } from "../src/state"
import { parseConversationKey } from "../src/tenancy"
import { activePinnedQuotaLease, LEASE_TTL_MS, renewPinnedQuotaLease } from "../src/tenancy-quota"
import type { StandaloneConversationStorage, StandaloneConversationTransaction as Tx } from "./standalone-conversation-storage"
import { leaseRequest, type LeaseRequest, type LeaseStatus, type LeaseWakeBinding, type LeaseWakeControl, type ScheduledLease } from "./standalone-lease-binding"
import { repairLeaseWakes } from "./standalone-session-recovery"
import { standaloneSessionJobs, type StandaloneSessionWake } from "./standalone-session-jobs"
import { settingsActivationCurrent, type StandaloneSettingsActivation } from "./standalone-settings-authority"
import { boundWorkspaceTransaction } from "./standalone-workspace-ownership"

const kind = "lease:renew"
const epochKey = "conversationJobEpoch"
const pendingKey = "standalone:lease-renew:v1:pending"
type Receipt = { request: LeaseRequest; outcome: LeaseStatus; delivery?: ScheduledLease }
export type StandaloneLeaseBinding = Omit<LeaseWakeBinding, "conversationID"> & { activation: StandaloneSettingsActivation }

function held(value: unknown, pin: LeaseRequest, now: number) {
  return isConversationLeaseRecord(value) && value.desired === "held" && value.status === "acknowledged" &&
    !value.errorCode && value.requestStartedAt <= pin.renewedAt && value.acknowledgedUntil === pin.expiresAt && pin.expiresAt > now &&
    pin.acquiredAt <= pin.renewedAt && pin.renewedAt < now && pin.expiresAt < now + LEASE_TTL_MS
}

async function session(tx: Tx, pin: LeaseRequest) {
  const state = await tx.get<ConversationState>("state")
  if (!state || state.sessionID !== pin.turn.sessionID || state.lifecycleJobsSealed || await tx.get("lifecycleJobsSealed") ||
    !isEmbeddedSessionOwnerMetadata(SESSION_OWNER_KEY, await tx.get(SESSION_OWNER_KEY))) throw new Error("Lease session unavailable")
  if (state.turnID && state.turnID !== pin.turn.turnID) throw new Error("Lease turn changed")
  return state
}

async function selected(tx: Tx, pin: LeaseRequest, row: ScheduledLease) {
  const jobs = standaloneSessionJobs(tx, [kind])
  const wake = (await jobs.pending()).find(job => job.kind === kind)
  if (!wake || row.token !== wake.token || wake.time !== row.dueAt || wake.payload.claimID !== pin.requestID ||
    wake.payload.epoch !== row.epoch || row.epoch !== await tx.get(epochKey)) return
  const state = await session(tx, pin)
  return { jobs, wake, state }
}

/** One host-selected renewal. Never binds a workspace or acquires a lease. */
export function standaloneLeaseRenewal(handle: StandaloneConversationStorage, binding?: StandaloneLeaseBinding) {
  const conversationID = handle.scopeID
  const agent = parseConversationKey(conversationID)
  if (!agent || !binding?.quota?.prepare || !binding.activation) throw new Error("Standalone capability is unsupported: lease:renew")
  const { activation, quota } = binding
  const pin = leaseRequest.parse(binding.request)
  const identity = { ...agent, leaseID: conversationID }
  const current = settingsActivationCurrent(activation, conversationID)
  const receiptKey = "standalone:lease-renew:v1:receipt:" + pin.requestID
  const run = boundWorkspaceTransaction(handle)
  const transaction = <T>(work: (tx: Tx) => Promise<T>) => run(pin.turn, String(handle.fence.generation), current, async tx => {
    await requireUnretiredScope(tx)
    return work(tx)
  })

  async function read(tx: Tx) {
    const saved = await tx.get<Receipt>(receiptKey)
    if (!saved) return
    if (JSON.stringify(leaseRequest.parse(saved.request)) !== JSON.stringify(pin)) throw new Error("Lease request identity conflict")
    return saved.outcome
  }

  async function save(tx: Tx, outcome: LeaseStatus) {
    const delivery = outcome.kind === "scheduled" ? outcome : (await tx.get<Receipt>(receiptKey))?.delivery
    await tx.put(receiptKey, { request: pin, outcome, delivery })
    return outcome
  }

  async function schedule(at = Date.now()) {
    return transaction(async tx => {
      const saved = await read(tx)
      if (saved) return saved
      await session(tx, pin)
      const jobs = standaloneSessionJobs(tx, [kind])
      if (await tx.get(pendingKey) !== undefined || (await jobs.pending()).some(job => job.kind === kind)) {
        throw new Error("Lease renewal already pending")
      }
      if (at >= pin.expiresAt || !held(await tx.get("containerLease"), pin, Date.now()) ||
        !await activePinnedQuotaLease(quota, identity, pin)) throw new Error("Active lease required")
      const stored = await tx.get(epochKey)
      const epoch = stored === undefined ? 1 : z.int().positive().parse(stored)
      if (stored === undefined) await tx.put(epochKey, epoch)
      const token = await jobs.scheduleScoped(kind, at, { epoch, claimID: pin.requestID, dueAt: at })
      return save(tx, { kind: "scheduled", token, epoch, dueAt: at })
    })
  }

  async function cancel() {
    return transaction(async tx => {
      const row = await read(tx)
      if (row?.kind !== "scheduled") return row
      const match = await selected(tx, pin, row)
      if (!match || !await match.jobs.acknowledge(kind, row.token)) throw new Error("Lease wake replaced")
      return save(tx, { kind: "cancelled" })
    })
  }

  async function consume(tx: Tx, row: ScheduledLease, due: StandaloneSessionWake) {
    const match = await selected(tx, pin, row)
    if (!match || due.token !== row.token) return false
    const decision = prepareLifecycleJob(match.wake, {
      now: Date.now(), epoch: row.epoch, sealed: false, currentToken: due.token, receipt: "new",
    })
    if (decision.action !== "claim") return false
    await repairLeaseWakes(tx, match.state)
    return match.jobs.acknowledge(kind, row.token)
  }

  async function replay(tx: Tx, due: StandaloneSessionWake) {
    const row = (await tx.get<Receipt>(receiptKey))?.delivery
    if (!row || due.token !== row.token) return false
    const match = await selected(tx, pin, row)
    return match ? match.jobs.acknowledge(kind, row.token) : false
  }

  async function claim(tx: Tx, due?: StandaloneSessionWake) {
    const saved = await read(tx)
    if (due) {
      if (saved?.kind !== "scheduled") return saved && await replay(tx, due) ? saved : false
      if (!await consume(tx, saved, due)) return false
    } else if (saved) return saved
    if (await tx.get(pendingKey) !== undefined) return save(tx, { kind: "unknown" })
    if (!held(await tx.get("containerLease"), pin, Date.now())) return save(tx, { kind: "not_found" })
    // Retire only this wake, atomically with uncertainty. A crash cannot authorize a resend.
    await tx.put(pendingKey, pin.requestID)
    await save(tx, { kind: "unknown" })
    return true
  }

  async function apply(tx: Tx, due?: StandaloneSessionWake) {
    if (await tx.get(pendingKey) !== pin.requestID) throw new Error("Lease renewal intent changed")
    if (due) {
      await session(tx, pin)
      if (due.payload.epoch !== await tx.get(epochKey)) throw new Error("Lease epoch changed")
    }
    const lease = await tx.get("containerLease")
    const now = Date.now()
    if (!current()) throw new Error("Settings activation retired")
    const outcome = held(lease, pin, now)
      ? await renewPinnedQuotaLease(quota, identity, pin, now)
      : { kind: "not_found" } as const
    if (outcome.kind === "unknown") return outcome
    if (outcome.kind === "renewed") {
      await tx.put("containerLease", {
        version: 1, desired: "held", status: "acknowledged",
        requestStartedAt: outcome.renewedAt, acknowledgedUntil: outcome.expiresAt,
      })
    }
    await tx.delete(pendingKey)
    return save(tx, outcome)
  }

  async function renew() {
    const result = await transaction(tx => claim(tx))
    if (result === false) throw new Error("Lease renewal refused")
    return result === true ? transaction(tx => apply(tx)) : result
  }

  async function dispatch(due: StandaloneSessionWake) {
    if (due.payload.claimID !== pin.requestID) return false
    const claimed = await transaction(tx => claim(tx, due))
    if (claimed === true) await transaction(tx => apply(tx, due))
    return claimed !== false
  }
  const control: LeaseWakeControl = { schedule, cancel, status: () => transaction(read) }
  return { renew, dispatch, control }
}
