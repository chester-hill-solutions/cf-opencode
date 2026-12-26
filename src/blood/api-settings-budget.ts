import { callJson, callOut, wasm, writeText } from "./runtime.js"

type Entry = { costUSD?: unknown; reserved?: unknown }
type Sum = { total: number; malformed: boolean }

function include(key: string, day: boolean) {
  const { pointer, length } = writeText(key)
  return wasm.settings_budget_include(pointer, length, Number(day))
}

function valid(value: unknown) {
  return typeof value === "number" && wasm.settings_budget_valid(value)
}

// Presence, validation and accumulation are distinct reads. For unexpected
// stored types retain the existing JSON conversion, including native errors.
function add(sum: Sum, entry: Entry) {
  if (entry.costUSD !== undefined && !valid(entry.costUSD)) sum.malformed = true
  const cost = entry.costUSD
  const value = typeof cost === "number" ? cost : callJson<number>(cost, wasm.settings_positive_usage_amount)
  sum.total = wasm.settings_budget_add(sum.total, value)
}

function remainingUSD(budget: number, admitted: number) {
  // Malformed host values need JS comparison and subtraction coercions in
  // sequence (including the native mixed BigInt/number error).
  if (typeof budget !== "number") return budget > 0 ? Math.max(0, budget - admitted) : null
  const amount = wasm.settings_budget_remaining(budget, admitted)
  return amount === -1 ? null : amount
}

interface BudgetEntries {
  dayEntries: ReadonlyMap<string, Entry>
  allUsage: ReadonlyMap<string, Entry>
  reservations: ReadonlyMap<string, Entry>
}

export function currentBudget(date: string, entries: BudgetEntries, settings: { dailyBudgetUSD: number }) {
  const { dayEntries, allUsage, reservations } = entries
  const day = { total: 0, malformed: false }
  const hold = { total: 0, malformed: false }
  for (const [key, entry] of dayEntries) {
    if (include(key, true) && entry.reserved !== true) add(day, entry)
  }
  for (const [key, entry] of allUsage) {
    if (include(key, false)) add(hold, entry)
  }
  for (const entry of reservations.values()) add(hold, entry)

  const budgetUSD = settings.dailyBudgetUSD
  const admittedUSD = wasm.settings_budget_admitted(day.total, hold.total)
  const remaining = remainingUSD(budgetUSD, admittedUSD)
  const blockers: string[] = JSON.parse(callOut((out, length) =>
    wasm.settings_budget_blockers(Number(day.malformed), Number(hold.malformed), out, length)))
  return {
    date, actualUSD: day.total, reservedUSD: hold.total, budgetUSD, admittedUSD,
    remainingUSD: remaining, blockers,
  }
}

export function activeLease(expiry: number, now: number) {
  // Retain JS relational coercion for malformed legacy storage values.
  return typeof expiry === "number" ? wasm.settings_lease_active(expiry, now) !== 0 : expiry > now
}

export function leaseLimits(maxContainers?: number, ttlMs?: number) {
  const cap = wasm.settings_lease_cap(Number(maxContainers !== undefined && maxContainers !== null), +(maxContainers ?? 0))
  const ttl = wasm.settings_lease_duration(Number(ttlMs))
  return { cap, ttl }
}
