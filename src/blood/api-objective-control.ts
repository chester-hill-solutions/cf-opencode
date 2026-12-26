import type { ObjectiveSlot } from "../objective-plan"
import { snapshot } from "./api-objective-plan.js"
import { bool, callOut, callText, jsonForBlood, wasm, writeText } from "./runtime.js"

export const control: {
  key: string
  slots: readonly ["contract", "consumer"]
  denied: string
  unknown: string
  unconfirmed: string
  conflict: string
  version: 1
  initial: "ready"
  pending: "uncertain"
  settled: "recorded"
} = JSON.parse(callOut(wasm.objective_control_layout))

Object.freeze(control.slots)
Object.freeze(control)

type Receipt = { bindingID: string; turnID: string }
type Claim = { status: "ready" } | { status: "uncertain"; decision: string } |
  { status: "recorded"; decision: string; bindingID: string; turnID: string }
export type ObjectiveState = {
  version: 1; fingerprint: string; cancelled: boolean; contract: Claim; consumer: Claim
}
const claim = { status: null, decision: null, bindingID: null, turnID: null }
const shape = { version: null, fingerprint: null, cancelled: "boolean", contract: claim, consumer: claim } as const

type Step = { op: "admit" | "stop" | "review" } | { op: "queue" | "recover"; slot: ObjectiveSlot } |
  ({ op: "settle"; slot: ObjectiveSlot; decision: string } & Receipt)
type Action = "create" | "keep" | "enqueue" | "lookup" | "record" | "review" | "cancel" | "invalid_receipt"

export function reviewObjectiveState(value: unknown, fingerprint: string) {
  const { state } = objectiveStep(value, fingerprint, { op: "review" })
  return state as ObjectiveState & Record<ObjectiveSlot, Extract<Claim, { status: "recorded" }>>
}

export function objectiveStep(value: unknown, fingerprint: string, step: Step) {
  const state = value === undefined ? undefined : snapshot(value, shape)
  const action = callText(wasm.objective_control_step, jsonForBlood({ ...step, fingerprint, state }))
  if (action.startsWith("objective_")) throw new Error(action)
  if (action === "create") {
    const initial: ObjectiveState = {
      version: control.version, fingerprint, cancelled: false,
      contract: { status: control.initial }, consumer: { status: control.initial },
    }
    return { action, state: initial } as const
  }
  // Blood accepted the exact schema, including both discriminated claims.
  return { action: action as Action, state: state as ObjectiveState }
}

export function authorizedDigest(value: unknown) {
  if (typeof value !== "string") return false
  const digest = writeText(value)
  return bool(wasm.objective_control_authorized(digest.pointer, digest.length))
}
