import type { OperatorReconciliationProposal as Proposal, OperatorReconciliationReceipt as Receipt } from "../operator-reconciliation.js"
import {
  isStoredUsageDate, legacyUsageReservationOwner, positiveUsageAmount, usageHasPositiveAmounts,
} from "../settings-reservations.js"
import { validUsageDate, type UsageCutoverSnapshot, type UsageHoldRecord, type UsageRow } from "../settings-usage-ledger.js"
import { callOut, wasm } from "./runtime.js"

type Owner = ["conversationID", "reservationID"]
type Scope = Pick<Proposal, Owner[number] | "sessionID">
type Guard = "hold" | "expired" | "extra" | "epoch" | "foreign"
type Preview = { snapshotID: string; originDate: string | null; blockers: string[]; observedActualBlockers: string[] }
type Conflict = { conflict: string; blockers?: string[] }
interface Policy {
  basis: "historical_origin_date_attribution"
  day: [string, string]
  ledger: string
  legacy: string
  owner: Owner
  scope: (keyof Scope)[]
  holdKind: "reservation"
  blockers: [Guard, string][]
  preview: ["changed" | "blocked" | "date", string][]
  measured: ["sources" | "invalid", string][]
  observed: "observed_actual"
  conflicts: Record<"receipt" | "ownerReceipt" | "hold" | "retirement" | "aggregate" | "source" | "coverage" | "overflow", string>
  prefix: string
  status: number
  invalidStatus: number
  sourcePrefix: string
  sourceKind: "operator_observed"
  import: ["aggregate", "source", "coverage"]
  finish: ["release", "retirement", "receipt", "owner"]
  reason: "released"
  released: true
  sourced: true
}

export const operatorPolicy: Policy = JSON.parse(callOut(wasm.settings_operator_policy))

function amount(value: unknown) {
  return typeof value === "number" ? value : NaN
}

function valid(value: unknown) {
  return wasm.settings_budget_valid(amount(value)) !== 0
}

function malformed(row: UsageRow) {
  return [row?.costUSD, row?.input, row?.output].some(value => value !== undefined && !valid(value))
}

export function projectedDay(date: string | null) {
  let actualUSD = 0
  let reservedUSD = 0
  const blockers: string[] = []
  function reserve(row: UsageHoldRecord | undefined) {
    if (row?.costUSD !== undefined && !valid(row.costUSD)) blockers.push(operatorPolicy.day[1])
    reservedUSD = wasm.settings_budget_add(reservedUSD, positiveUsageAmount(row?.costUSD))
  }
  function usage(key: string, row: UsageRow) {
    const legacy = legacyUsageReservationOwner(key) !== undefined
    const target = wasm.settings_operator_day(Number(legacy), Number(!legacy && row?.reserved === true))
    if (target === -1) return
    if (target === 1) return reserve(row)
    if (malformed(row)) blockers.push(operatorPolicy.day[target])
    actualUSD = wasm.settings_budget_add(actualUSD, positiveUsageAmount(row?.costUSD))
  }
  return {
    blockers,
    usage(rows: ReadonlyMap<string, UsageRow>) {
      for (const [key, row] of rows) usage(key, row)
    },
    holds(rows: ReadonlyMap<string, UsageHoldRecord>) {
      for (const row of rows.values()) if (row.date === date) reserve(row)
    },
    basis: () => ({
      basis: operatorPolicy.basis, date, actualUSD, reservedUSD,
      attributedUSD: wasm.settings_budget_admitted(actualUSD, reservedUSD),
    }),
  }
}

function matching(hold: UsageHoldRecord | undefined, scope: Pick<Scope, Owner[number]>) {
  return hold && operatorPolicy.owner.every(field => hold[field] === scope[field])
}

interface Inventory {
  ledger: UsageCutoverSnapshot
  hold?: UsageHoldRecord
  originDate: string | null
  receipt?: Receipt
  sourceBlockers: string[]
  basisBlockers: string[]
  observedActualBlockers: string[]
}

export function operatorBlockers(scope: Scope, inventory: Inventory) {
  const { ledger, hold, originDate, receipt, sourceBlockers, basisBlockers, observedActualBlockers } = inventory
  const blockers = [...ledger.blockers.flatMap(row => row.invalidFields.map(field =>
    `${operatorPolicy.ledger}${row.date}:${field}`)), ...sourceBlockers, ...basisBlockers]
  for (const row of ledger.rows) {
    if (row.sourced !== true && usageHasPositiveAmounts(row)) observedActualBlockers.push(`${operatorPolicy.legacy}${row.date}`)
  }
  const checks = {
    hold: () => !hold || !matching(hold, scope) || !isStoredUsageDate(hold.date) || !valid(hold.costUSD),
    expired: () => originDate && !validUsageDate(originDate),
    extra: () => ledger.holds.length !== 1 || ledger.holds[0]?.kind !== operatorPolicy.holdKind ||
      ledger.holds[0]?.reservationID !== scope.reservationID,
    epoch: () => ledger.receipt,
    foreign: () => receipt && operatorPolicy.scope.some(field => receipt[field] !== scope[field]),
  }
  for (const [guard, blocker] of operatorPolicy.blockers) {
    if (checks[guard]()) blockers.push(blocker)
  }
  return blockers
}

export function replayOperator(
  path: "receipt" | "ownerReceipt", receipt: Receipt | undefined, digest: string, proposal: Proposal,
): Conflict | { receipt: Receipt; replayed: true; retirement?: never } {
  const same = receipt?.requestDigest === digest
  const fields: Owner | ["receiptID"] | null = JSON.parse(callOut((out, length) =>
    wasm.settings_operator_replay(Number(path === "ownerReceipt"), Number(same), out, length)))
  if (receipt && fields?.every(field => receipt[field] === proposal[field])) {
    return { receipt, replayed: true }
  }
  return { conflict: operatorPolicy.conflicts[path] }
}

export function operatorPreview(snapshot: Preview, proposal: Proposal): Conflict | undefined {
  const checks = {
    changed: () => snapshot.snapshotID !== proposal.expectedLedgerSnapshotID,
    blocked: () => snapshot.blockers.length > 0,
    date: () => snapshot.originDate !== proposal.originDate,
    sources: () => snapshot.observedActualBlockers.length > 0,
    invalid: () => !proposal.usageDate || !validUsageDate(proposal.usageDate),
  }
  for (const [guard, conflict] of operatorPolicy.preview) {
    if (checks[guard]()) return guard === "blocked" ? { conflict, blockers: snapshot.blockers } : { conflict }
  }
  if (proposal.kind !== operatorPolicy.observed) return
  for (const [guard, conflict] of operatorPolicy.measured) {
    if (checks[guard]()) return guard === "sources" ? { conflict, blockers: snapshot.observedActualBlockers } : { conflict }
  }
  return undefined
}

export function operatorOwns(hold: UsageHoldRecord | undefined, proposal: Proposal) {
  return hold && matching(hold, proposal) && hold.date === proposal.originDate && valid(hold.costUSD)
}

function amounts(row: UsageRow | undefined) {
  return { costUSD: row?.costUSD ?? 0, input: row?.input ?? 0, output: row?.output ?? 0 }
}

function opening(row: UsageRow | undefined) {
  if (row?.sourced === true) return row.legacyOpening
  return usageHasPositiveAmounts(row) ? amounts(row) : row?.legacyOpening
}

export function operatorAggregate(row: UsageRow | undefined, proposal: Proposal) {
  const next = {
    ...row,
    costUSD: (row?.costUSD ?? 0) + (proposal.actualCostUSD as number),
    input: (row?.input ?? 0) + (proposal.input as number),
    output: (row?.output ?? 0) + (proposal.output as number),
  }
  if (!wasm.settings_operator_finite(amount(next.costUSD), amount(next.input), amount(next.output))) return
  const legacyOpening = opening(row)
  return { ...next, sourced: operatorPolicy.sourced, ...(legacyOpening ? { legacyOpening } : {}) }
}

export function operatorConflict(result: Conflict) {
  const status = result.conflict === operatorPolicy.conflicts.overflow ? operatorPolicy.invalidStatus : operatorPolicy.status
  return Response.json({
    error: operatorPolicy.prefix + result.conflict,
    ...(result.blockers ? { blockers: result.blockers } : {}),
  }, { status })
}
