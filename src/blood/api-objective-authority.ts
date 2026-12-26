import { fields } from "./device-credentials.js"
import { bool, callOut, wasm } from "./runtime.js"

export const authority: {
  pinned: string
  settings: string
  usage: string
  branch: "branch_denied"
  unavailable: "authority_unavailable"
  slot: "slot_denied"
  owner: "subject_mismatch"
  budget: [null, "budget_unavailable", "budget_exhausted"]
} = Object.freeze(JSON.parse(callOut(wasm.objective_live_layout)))

export function scopeRefusal(status: number) {
  return wasm.objective_live_gate(1, status) ? authority.unavailable : authority.branch
}

function amount(value: unknown) {
  return typeof value === "number" ? value : NaN
}

export function needsHeadroom(requested: number) {
  return bool(wasm.objective_live_gate(2, amount(requested)))
}

export function budgetOverrides(denied: boolean) {
  return bool(wasm.objective_live_gate(4, Number(denied)))
}

// Keep unknown Settings fields and account data off the ABI. Read the cap
// first: an invalid configuration must not touch the usage record.
export function dailyHeadroom(config: unknown, usage: unknown, requested: number) {
  const cap = amount(fields(config).dailyBudgetUSD)
  if (!wasm.objective_live_gate(3, cap)) return authority.budget[1]
  const totals = fields(usage)
  const date = totals.date
  const admitted = amount(totals.admittedUSD)
  const reconciled = totals.historicalUsageUnreconciled === false
  const current = date === new Date().toISOString().slice(0, 10)
  const code = wasm.objective_live_headroom(cap, admitted, amount(requested), Number(current), Number(reconciled))
  return authority.budget[code] ?? undefined
}
