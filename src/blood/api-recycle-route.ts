import { callJson, wasm } from "./runtime.js"

export type RecycleRouteStepName = "upgradesPending" | "blocked" | "stopStream" | "capture" | "stop" | "releaseLease" | "clearSnapshot" | "restart"
export type RecycleRouteStepMode = "await" | "sync"
export type RecycleRouteAction = "continue" | "blocked" | "respond"

export interface RecycleRouteReplyJson {
  action: RecycleRouteAction
  status: number
  body: unknown
}

export interface RecycleRouteStepJson {
  name: RecycleRouteStepName
  mode: RecycleRouteStepMode
  onTrue: RecycleRouteReplyJson
  onFalse: RecycleRouteReplyJson
}

export interface RecycleRoutePlanInputJson {
  restart: boolean
}

export interface RecycleRoutePlanJson {
  locked: boolean
  usageLifecycle: boolean
  lockSteps: RecycleRouteStepJson[]
  usageSteps: RecycleRouteStepJson[]
  success: RecycleRouteReplyJson
}

/** Ordered recycle decisions live in blood/backend/recycle_route.blood. */
export const recycleRouteBackend = {
  recycleRoutePlan(input: RecycleRoutePlanInputJson): RecycleRoutePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.recycle_route_plan(p, l, o, ol))
  },
}
