import type { OperatorReconciliationProposal as Proposal, OperatorReconciliationReceipt as Receipt } from "../operator-reconciliation.js"
import {
  isStoredUsageDate, legacyUsageReservationOwner, positiveUsageAmount, usageHasPositiveAmounts,
} from "../settings-reservations.js"
import { validUsageDate, type UsageCutoverSnapshot, type UsageHoldRecord, type UsageRow } from "../settings-usage-ledger.js"
import { callJson, callOut, wasm } from "./runtime.js"

type Owner = ["conversationID", "reservationID"]
type Scope = Pick<Proposal, Owner[number] | "sessionID">
type Ownership = "present" | "owner" | "cost"
type Guard = Ownership | "stored" | "retained" | "single" | "reservation" | "sameID" | "noEpoch" | "local"
type Stage = "hold" | "retirement" | "aggregate" | "source" | "coverage" | "overflow"
type PreviewRule = ["changed" | "blocked" | "date" | "sources" | "invalid", string, ("blockers" | "observedActualBlockers")?]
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
  owned: (Ownership | "origin")[]
  rejectWhen: Record<Stage, boolean>
  historical: ["sourced" | "positive", boolean][]
  amounts: [["costUSD", "actualCostUSD"], ["input", "input"], ["output", "output"]]
  blockers: [Guard[], string][]
  preview: PreviewRule[]
  measured: PreviewRule[]
  observed: "observed_actual"
  conflicts: Record<"receipt" | "ownerReceipt" | Stage, string>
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

export function canonicalBlockers(blockers: readonly string[]) {
  const values = [...blockers]
  if (values.length < 2) return values
  // Map each surrogate unit (even in pairs) to an ordered scalar in the
  // same UTF-16 sort interval, between U+D7FF and U+E000.
  const keys = values.map(value => value.replace(/[\ud800-\udfff]/g,
    unit => String.fromCodePoint(0x10000 + unit.charCodeAt(0) - 0xd800)))
  return callJson<number[]>(keys, wasm.settings_operator_blockers).map(index => values[index] as string)
}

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
  return {
    present: () => Boolean(hold),
    owner: () => operatorPolicy.owner.every(field => hold?.[field] === scope[field]),
    cost: () => valid(hold?.costUSD),
  }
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
    if (historical(row, row.sourced)) observedActualBlockers.push(`${operatorPolicy.legacy}${row.date}`)
  }
  const checks = {
    ...matching(hold, scope),
    stored: () => isStoredUsageDate(hold?.date),
    retained: () => !originDate || validUsageDate(originDate),
    single: () => ledger.holds.length === 1,
    reservation: () => ledger.holds[0]?.kind === operatorPolicy.holdKind,
    sameID: () => ledger.holds[0]?.reservationID === scope.reservationID,
    noEpoch: () => !ledger.receipt,
    local: () => !receipt || operatorPolicy.scope.every(field => receipt[field] === scope[field]),
  }
  for (const [required, blocker] of operatorPolicy.blockers) {
    if (!required.every(key => checks[key]())) blockers.push(blocker)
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
  function refusal(rules: PreviewRule[]) {
    for (const [guard, conflict, evidence] of rules) {
      if (checks[guard]()) return evidence ? { conflict, blockers: snapshot[evidence] } : { conflict }
    }
    return undefined
  }
  const conflict = refusal(operatorPolicy.preview)
  if (conflict || proposal.kind !== operatorPolicy.observed) return conflict
  return refusal(operatorPolicy.measured)
}

export function operatorGuard(stage: Stage, fact: unknown) {
  if (Boolean(fact) === operatorPolicy.rejectWhen[stage]) return { conflict: operatorPolicy.conflicts[stage] }
  return undefined
}

export function operatorOwns(hold: UsageHoldRecord | undefined, proposal: Proposal) {
  const checks = { ...matching(hold, proposal), origin: () => hold?.date === proposal.originDate }
  return operatorPolicy.owned.every(key => checks[key]())
}

function historical(row: UsageRow | undefined, sourced: boolean | undefined) {
  const checks = { sourced: () => sourced === true, positive: () => usageHasPositiveAmounts(row) }
  return operatorPolicy.historical.every(([key, expected]) => checks[key]() === expected)
}

function amounts(row: UsageRow | undefined) {
  return { costUSD: row?.costUSD ?? 0, input: row?.input ?? 0, output: row?.output ?? 0 }
}

export function operatorAggregate(row: UsageRow | undefined, proposal: Proposal) {
  // Keep spread and each JS addition in order, including coercion and throws.
  const [cost, input, output] = operatorPolicy.amounts
  function add([field, increment]: Policy["amounts"][number]) {
    return (row?.[field] ?? 0) + (proposal[increment] as number)
  }
  const next = { ...row, [cost[0]]: add(cost), [input[0]]: add(input), [output[0]]: add(output) }
  if (!wasm.settings_operator_finite(amount(next.costUSD), amount(next.input), amount(next.output))) return
  const legacyOpening = historical(row, row?.sourced) ? amounts(row) : row?.legacyOpening
  return { ...next, sourced: operatorPolicy.sourced, ...(legacyOpening ? { legacyOpening } : {}) }
}

export function operatorConflict(result: Conflict) {
  const status = result.conflict === operatorPolicy.conflicts.overflow ? operatorPolicy.invalidStatus : operatorPolicy.status
  return Response.json({
    error: operatorPolicy.prefix + result.conflict,
    ...(result.blockers ? { blockers: result.blockers } : {}),
  }, { status })
}
