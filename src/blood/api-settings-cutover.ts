import { isStoredUsageDate, type ReservationRetirement } from "../settings-reservations.js"
import type {
  UsageCutoverReceipt, UsageCutoverRow, UsageCutoverSnapshot, UsageHoldRecord, UsageOpeningBalance,
} from "../settings-usage-ledger.js"
import { callOut, wasm } from "./runtime.js"

type Guard = "changed" | "foreign" | "blockers" | "holds"
type Guards = [Guard, string][]
interface Policy {
  status: number
  cancelStart: ["preview", "released"]
  cancel: Guards
  apply: Guards
  kind: "reservation"
  owner: ["conversationID", "reservationID"]
  reason: "cancelled_before_dispatch"
  replay: ["cutoverID", "sessionID", "throughSeq", "expectedSnapshotID"]
  different: string
  amounts: ["costUSD", "input", "output"]
  sourced: true
  historicalUsageUnreconciled: true
}

const policy: Policy = JSON.parse(callOut(wasm.settings_cutover_policy))
export type Cancellation = Pick<ReservationRetirement, "conversationID" | "reservationID"> & { expectedSnapshotID: string }
export type Cutover = Pick<UsageCutoverReceipt, typeof policy.replay[number]> & { conversationID: string }

// A lost acknowledgement replays the stored release result even if the
// ledger changed. Do not inspect the reason, owner, or a new snapshot.
export function replayCancellation(retirement: ReservationRetirement | undefined) {
  const step = policy.cancelStart[retirement ? 1 : 0]
  if (step === "preview" || !retirement) return
  return { retirement, released: retirement[step] }
}

export function previewConflict(action: "cancel" | "apply", snapshot: UsageCutoverSnapshot, input: { expectedSnapshotID: string }) {
  const checks = {
    changed: () => snapshot.snapshotID !== input.expectedSnapshotID,
    foreign: () => snapshot.holds.some(hold => hold.kind !== policy.kind),
    blockers: () => snapshot.blockers.length > 0,
    holds: () => snapshot.holds.length > 0,
  }
  for (const [guard, conflict] of policy[action]) {
    if (checks[guard]()) return { conflict }
  }
  return undefined
}

export function conflictResponse(error: string) {
  return Response.json({ error }, { status: policy.status })
}

function validCost(value: unknown) {
  return wasm.settings_cancel_cost(typeof value === "number" ? value : NaN) !== 0
}

type CancelEffect = { conflict: string } | { released: boolean; effects: ["delete", "put"] | ["put"] }

export function cancellation(input: Cancellation, snapshot: UsageCutoverSnapshot, hold?: UsageHoldRecord) {
  const valid = !hold || (policy.owner.every(field => hold[field] === input[field]) &&
    isStoredUsageDate(hold.date) && validCost(hold.costUSD))
  const count = valid ? snapshot.holds.length : 0
  const effect: CancelEffect = JSON.parse(callOut((out, length) =>
    wasm.settings_cancel_effect(Number(Boolean(hold)), Number(valid), count, out, length)))
  if ("conflict" in effect) return effect
  const retirement: ReservationRetirement = {
    conversationID: input.conversationID,
    reservationID: input.reservationID,
    ...(effect.released ? { date: hold?.date as string } : {}),
    reason: policy.reason,
    retiredAt: Date.now(),
    released: effect.released,
  }
  return { retirement, released: effect.released, effects: effect.effects }
}

export function replayCutover(existing: UsageCutoverReceipt, input: Cutover): { receipt: UsageCutoverReceipt } | { conflict: string } {
  return policy.replay.every(field => existing[field] === input[field])
    ? { receipt: existing } : { conflict: policy.different }
}

export function openingBalance(row: UsageCutoverRow) {
  if (row.sourced === policy.sourced) return
  const [cost, input, output] = policy.amounts
  return { [cost]: row[cost], [input]: row[input], [output]: row[output] }
}

export function cutoverReceipt(input: Cutover, openingBalances: UsageOpeningBalance[]): UsageCutoverReceipt {
  const [id, session, seq, snapshot] = policy.replay
  return {
    [id]: input[id], [session]: input[session], [seq]: input[seq], [snapshot]: input[snapshot],
    openingBalances, createdAt: Date.now(), historicalUsageUnreconciled: policy.historicalUsageUnreconciled,
  }
}

export const sourced = policy.sourced
