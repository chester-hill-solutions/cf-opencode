import type { BranchTarget } from "../branch-grant"
import type { ObjectivePlan } from "../objective-plan"
import { callJson, wasm } from "./runtime.js"

declare module "./wasm-exports.js" {
  interface BloodExports {
    objective_plan(input: number, length: number, out: number, outLength: number): number
  }
}

type Projection = { input: ObjectivePlan; contract: BranchTarget; consumer: BranchTarget }
type Shape = { [key: string]: Shape | null }
const order = { goal: null, acceptanceCriteria: null, context: null, constraints: null }
const shape = {
  runID: null, tenantID: null, agentID: null, repository: null, baseBranch: null, expectedBaseCommit: null,
  subjectID: null, policyRevision: null, goal: null, checkerSHA256: null, spendCeilingUSD: null,
  orders: { contract: order, consumer: order },
} satisfies Record<keyof ObjectivePlan, Shape | null>

function scalar(value: unknown) {
  return typeof value === "string" || typeof value === "number" ? value : null
}

// Read known properties in schema order, including inherited/non-enumerable
// ones. Keep enumerable extras visible without invoking getters or toJSON.
function snapshot(value: unknown, fields: Shape): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const result: Record<string, unknown> = Object.create(null)
  for (const [key, nested] of Object.entries(fields)) {
    const item: unknown = Reflect.get(value, key)
    if (nested) result[key] = snapshot(item, nested)
    else if (item === undefined) {
      if (key in value) result[key] = true
    } else result[key] = scalar(item)
  }
  for (const key in value) if (!Object.hasOwn(fields, key)) result[key] = null
  return result
}

// JSON decoding maps lone surrogates to U+FFFD. Restore the original
// UTF-16 units over the span Blood selected before hashing in JS.
function restore(text: string, original: unknown) {
  if (typeof original !== "string") return text
  const start = original.replace(/[\ud800-\udfff]/gu, "\ufffd").indexOf(text)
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
