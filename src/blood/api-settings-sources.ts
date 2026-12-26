import type { OperatorReconciliationSource } from "../operator-reconciliation.js"
import type { UsageSource } from "../settings-usage-ledger.js"
import { callJson, wasm } from "./runtime.js"

type Invalid = { kind: "malformed"; blocker: string }
type Identity = Invalid | { kind: "foreign" } | { kind: "local"; sourceID: string }
type Reference = "assistantMessageID" | "sourceKind" | "operatorReceiptID"
type Row = Invalid | { kind: "source"; source: OperatorReconciliationSource; blocker?: string }
type Step = Row | { kind: "amounts" } | { kind: "reference"; field: Reference }

function identity(key: string, conversationID: string, sessionID: string): Identity {
  // Blood strings are Unicode scalars. For potentially unpaired UTF-16 units,
  // compare JSON-quoted owners and retain the original ID after bounds checking.
  if (![key, conversationID, sessionID].some(text => /\\ud[89a-f]|[\ud800-\udfff]/iu.test(text))) {
    return callJson({ key, conversationID, sessionID }, wasm.settings_source_key)
  }
  let parts: unknown
  try { parts = JSON.parse(key) } catch { parts = null }
  const [owner, session, id] = Array.isArray(parts) && parts.length === 3 ? parts : []
  const quote = (part: unknown) => typeof part === "string" ? JSON.stringify(part) : null
  const decision = callJson<Identity>({
    key: JSON.stringify([quote(owner), quote(session), typeof id === "string" ? id : null]),
    conversationID: quote(conversationID), sessionID: quote(sessionID),
  }, wasm.settings_source_key)
  if (decision.kind === "local") decision.sourceID = id
  return decision
}

function amount(value: unknown) {
  return typeof value === "number" ? value : null
}

// true denotes absence; wrong types (including stored booleans) become null.
function reference(value: unknown) {
  return value === undefined ? true : typeof value === "string" ? value : null
}

function project(sourceID: string, source: UsageSource | undefined): Row {
  if (!source) return callJson<Invalid>({ sourceID, date: null }, wasm.settings_source_row)
  const date = source.date
  const facts: Record<string, unknown> = { sourceID, date: typeof date === "string" ? date : null }
  for (;;) {
    const step = callJson<Step>(facts, wasm.settings_source_row)
    if (step.kind === "amounts") {
      facts.costUSD = amount(source.costUSD)
      facts.input = amount(source.input)
      facts.output = amount(source.output)
    } else if (step.kind === "reference") {
      facts[step.field] = reference(source[step.field])
    } else {
      if (step.kind === "source") restoreScalars(step.source, facts)
      return step
    }
  }
}

// JSON round trips replace lone surrogates and convert -0 to 0. Restore only
// fields selected by Blood, without inserting properties or re-reading storage.
function restoreScalars(row: OperatorReconciliationSource, facts: Record<string, unknown>) {
  for (const field of Object.keys(row)) {
    const value = facts[field]
    if (typeof value === "string" || Object.is(value, -0)) Reflect.set(row, field, value)
  }
}

export function operatorInventory(entries: Map<string, UsageSource>, conversationID: string, sessionID: string) {
  const sources: OperatorReconciliationSource[] = []
  const sourceBlockers: string[] = []
  const observedActualBlockers: string[] = []
  for (const [key, source] of entries) {
    const parsed = identity(key.slice("usage-source:".length), conversationID, sessionID)
    if (parsed.kind === "foreign") continue
    const row = parsed.kind === "local" ? project(parsed.sourceID, source) : parsed
    if (row.kind === "malformed") sourceBlockers.push(row.blocker)
    else {
      sources.push(row.source)
      if (row.blocker && !observedActualBlockers.length) observedActualBlockers.push(row.blocker)
    }
  }
  sources.sort((a, b) => a.date.localeCompare(b.date) || a.sourceID.localeCompare(b.sourceID))
  return { sources, sourceBlockers, observedActualBlockers }
}
