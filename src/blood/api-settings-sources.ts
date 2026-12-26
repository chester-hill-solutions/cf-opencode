import type { OperatorReconciliationSource } from "../operator-reconciliation.js"
import type { UsageSource } from "../settings-usage-ledger.js"
import { callJson, callOut, wasm, writeText, writeTriple } from "./runtime.js"

interface SourcePlan {
  required: ["date", "costUSD", "input", "output"]
  references: ["assistantMessageID", "sourceKind", "operatorReceiptID"]
  kinds: ["native", "operator_observed"]
  invalid: string
  positive: string
}

const plan: SourcePlan = JSON.parse(callOut(wasm.settings_source_plan))
const [message, kind, receipt] = plan.references

function classify(key: string, conversationID: string, sessionID: string) {
  const args = writeTriple(key, conversationID, sessionID)
  return callOut((out, length) => wasm.settings_source_key(
    args.firstPointer, args.firstLength, args.secondPointer, args.secondLength,
    args.thirdPointer, args.thirdLength, out, length,
  ))
}

const surrogate = /\\ud[89a-f]|[\ud800-\udfff]/iu

// Quote potentially unpaired UTF-16 units for exact scope comparisons, and
// restore the original ID after Blood has checked its UTF-16 length and trim.
function classifyUTF16(key: string, conversationID: string, sessionID: string) {
  let parts: unknown
  try { parts = JSON.parse(key) } catch { return "" }
  if (!Array.isArray(parts) || parts.length !== 3) return ""
  const [owner, session, id] = parts
  const quote = (part: unknown) => typeof part === "string" ? JSON.stringify(part) : null
  const decision = classify(JSON.stringify([quote(owner), quote(session), typeof id === "string" ? id : null]),
    JSON.stringify(conversationID), JSON.stringify(sessionID))
  return decision.startsWith("+") ? `+${id}` : decision
}

function validID(value: unknown) {
  if (typeof value !== "string") return false
  const { pointer, length } = writeText(value)
  return wasm.settings_source_id(pointer, length) !== 0
}

function amount(value: unknown) {
  return typeof value === "number" ? value : NaN
}

// The presence tests and comparisons are separate observable getter reads.
function validReferences(source: UsageSource) {
  return (source[message] === undefined || validID(source[message])) &&
    (source[kind] === undefined || source[kind] === plan.kinds[0] || source[kind] === plan.kinds[1]) &&
    (source[receipt] === undefined || validID(source[receipt]))
}

function validDate(value: unknown) {
  if (typeof value !== "string") return callJson<boolean>(value, wasm.settings_is_stored_usage_date)
  const { pointer, length } = writeText(value)
  return wasm.settings_source_date(pointer, length) !== 0
}

function project(sourceID: string, source: UsageSource): OperatorReconciliationSource {
  const [date, cost, input, output] = plan.required
  const row: OperatorReconciliationSource = {
    sourceID, [date]: source[date], [cost]: source[cost], [input]: source[input], [output]: source[output],
  }
  for (const field of plan.references) {
    if (source[field]) Reflect.set(row, field, source[field])
  }
  return row
}

function positive(row: OperatorReconciliationSource) {
  return callJson<boolean>(row, wasm.settings_usage_has_positive_amounts)
}

export function operatorInventory(entries: Map<string, UsageSource>, conversationID: string, sessionID: string) {
  const sources: OperatorReconciliationSource[] = []
  const sourceBlockers: string[] = []
  const exact = surrogate.test(conversationID) || surrogate.test(sessionID)
  for (const [key, source] of entries) {
    const parse = exact || surrogate.test(key) ? classifyUTF16 : classify
    const result = parse(key.slice("usage-source:".length), conversationID, sessionID)
    if (result === "-") continue
    if (result && source && validRow(source)) sources.push(project(result.slice(1), source))
    else sourceBlockers.push(plan.invalid)
  }
  sources.sort((a, b) => a.date.localeCompare(b.date) || a.sourceID.localeCompare(b.sourceID))
  const observedActualBlockers = sources.some(positive) ? [plan.positive] : []
  return { sources, sourceBlockers, observedActualBlockers }
}

function validRow(source: UsageSource) {
  return validDate(source.date) &&
    wasm.settings_source_amounts(amount(source.costUSD), amount(source.input), amount(source.output)) &&
    validReferences(source)
}
