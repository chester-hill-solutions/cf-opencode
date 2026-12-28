import { callJson, wasm } from "./runtime.js"

export type NativeCheckMaintenanceProbe = "upgrade" | "workspace" | "provider_repair"

export interface NativeCheckRegistrationPlanJson {
  action: "register" | "skip"
  writeAvailable: boolean
}

export interface NativeCheckMaintenancePlanJson {
  action: "result" | "probe"
  value: boolean
  order: NativeCheckMaintenanceProbe[]
}

export interface NativeCheckMaintenanceStepJson {
  action: "result" | "continue"
  value: boolean
}

export interface NativeCheckConnectEffectJson {
  kind: "checks" | "writer"
}

export interface NativeCheckConnectPlanJson {
  effects: NativeCheckConnectEffectJson[]
}

export interface NativeCheckErrorBodyJson {
  error: string
}

export interface NativeCheckRevokeGateJson {
  action: "reply" | "read"
  status: number
  body: NativeCheckErrorBodyJson
}

export interface NativeCheckRevokePlanJson {
  action: "reply" | "revoke"
  status: number
  body: NativeCheckErrorBodyJson
  turnID: string
}

export interface NativeCheckRevokeResultJson {
  status: number
  body: { revoked: boolean }
}

export type NativeCheckPassiveRouteAction =
  | "revoke"
  | "project_setup_intent"
  | "project_setup_report"
  | "offline_setup_report"
  | "collector"
  | "workspace_check"
  | "none"

export interface NativeCheckPassiveRouteJson {
  action: NativeCheckPassiveRouteAction
}

export const nativeCheckRegistrationBackend = {
  nativeCheckRegistrationPlan(input: { hasSource: boolean; hasWriter: boolean }): NativeCheckRegistrationPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.native_check_registration_plan(p, l, o, ol))
  },
  nativeCheckMaintenancePlan(input: { active: boolean }): NativeCheckMaintenancePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.native_check_maintenance_plan(p, l, o, ol))
  },
  nativeCheckMaintenanceStep(input: { probe: NativeCheckMaintenanceProbe; pending: boolean }): NativeCheckMaintenanceStepJson {
    return callJson(input, (p, l, o, ol) => wasm.native_check_maintenance_step(p, l, o, ol))
  },
  nativeCheckConnectPlan(input: { hasHost: boolean; hasGrants: boolean; hasWriter: boolean }): NativeCheckConnectPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.native_check_connect_plan(p, l, o, ol))
  },
  nativeCheckRevokeGate(input: { available: boolean }): NativeCheckRevokeGateJson {
    return callJson(input, (p, l, o, ol) => wasm.native_check_revoke_gate(p, l, o, ol))
  },
  nativeCheckRevokePlan(input: { body: unknown }): NativeCheckRevokePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.native_check_revoke_plan(p, l, o, ol))
  },
  nativeCheckRevokeResult(input: { revoked: boolean }): NativeCheckRevokeResultJson {
    return callJson(input, (p, l, o, ol) => wasm.native_check_revoke_result(p, l, o, ol))
  },
  nativeCheckPassiveRoute(input: { path: string; method: string }): NativeCheckPassiveRouteJson {
    return callJson(input, (p, l, o, ol) => wasm.native_check_passive_route(p, l, o, ol))
  },
}
