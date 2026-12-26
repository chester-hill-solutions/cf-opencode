import type { BranchTarget } from "../branch-grant"
import type { ObjectivePlan } from "../objective-plan"
import { callJson, scalarText, wasm } from "./runtime.js"

type Projection = { input: ObjectivePlan; contract: BranchTarget; consumer: BranchTarget }
type Shape = { [key: string]: Shape | "boolean" | null }
const order = { goal: null, acceptanceCriteria: null, context: null, constraints: null }
const shape = {
  runID: null, tenantID: null, agentID: null, repository: null, baseBranch: null, expectedBaseCommit: null,
  subjectID: null, policyRevision: null, goal: null, checkerSHA256: null, spendCeilingUSD: null,
  orders: { contract: order, consumer: order },
} satisfies Record<keyof ObjectivePlan, Shape | null>

function scalar(value: unknown, boolean: boolean) {
  if (boolean) return typeof value === "boolean" ? value : null
  return typeof value === "string" || typeof value === "number" ? value : null
}

function markExtras(value: object, fields: Shape, result: Record<string, unknown>) {
  for (const key in value) if (!Object.hasOwn(fields, key)) Object.defineProperty(result, key, { value: null, enumerable: true })
}

// Read known properties in schema order, including inherited/non-enumerable
// ones. Keep enumerable extras visible without invoking getters or toJSON.
export function snapshot(value: unknown, fields: Shape): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const result: Record<string, unknown> = {}
  for (const [key, nested] of Object.entries(fields)) {
    const item: unknown = Reflect.get(value, key)
    if (nested && nested !== "boolean") result[key] = snapshot(item, nested)
    else if (item === undefined && !nested) {
      if (key in value) result[key] = true
    } else result[key] = scalar(item, nested === "boolean")
  }
  markExtras(value, fields, result)
  return result
}

// JSON decoding maps lone surrogates to U+FFFD. Restore the original
// UTF-16 units over the span Blood selected before hashing in JS.
function restore(text: string, original: unknown) {
  if (typeof original !== "string") return text
  const start = scalarText(original).indexOf(text)
  return original.slice(start, start + text.length)
}

function restoreFields(value: object, source: unknown) {
  if (!source || typeof source !== "object") return
  for (const [key, item] of Object.entries(value)) {
    if (item === null) Reflect.set(value, key, undefined)
    else if (typeof item === "object") restoreFields(item, Reflect.get(source, key))
    else if (typeof item === "string" && item.includes("\ufffd")) {
      Reflect.set(value, key, restore(item, Reflect.get(source, key)))
    }
  }
}

export function projectObjective(value: ObjectivePlan) {
  const source = snapshot(value, shape)
  const result = callJson<Projection | string>(source, wasm.objective_plan)
  if (typeof result === "string") throw new Error(result)
  restoreFields(result.input, source)
  return result
}
