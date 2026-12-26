import { bearerFacts } from "./device-credentials.js"
import { callJson, wasm } from "./runtime.js"

export interface WorkspaceCheckRegistrationSettingsGateInput {
  tenancyPresent: boolean
  tenancyMode?: string | null
  key?: string | null
}

export interface WorkspaceCheckRegistrationSettingsGate {
  allow: boolean
}

export interface WorkspaceCheckRegistrationOfflinePin {
  imageID: string
  platform: "linux/amd64" | "linux/arm64"
}

export interface WorkspaceCheckRegistrationRegisterPlan {
  url: string
  method: string
  contentType: string
  body: string
  error: string
}

export interface WorkspaceCheckRegistrationNotifyPlanInput {
  token?: string | null
  target: { channel?: string; replyTs?: string } | null
  text: string
}

export interface WorkspaceCheckRegistrationNotifyPlan {
  action: "skip" | "post"
  url: string
  method: string
  authorization: string
  contentType: string
  body: string
  timeoutMs: number
  redirect: string
}

export interface WorkspaceCheckRegistrationNotifyResult {
  acknowledged: boolean
}

export const workspaceCheckRegistrationBackend = {
  workspaceCheckRegistrationSettingsGate(input: WorkspaceCheckRegistrationSettingsGateInput): WorkspaceCheckRegistrationSettingsGate {
    const tenancyMode = input.tenancyMode === undefined ? null : input.tenancyMode === null ? "" : input.tenancyMode
    return callJson({ tenancyPresent: input.tenancyPresent, tenancyMode, key: input.key ?? null },
      (p, l, o, ol) => wasm.workspace_check_registration_github_ci_settings(p, l, o, ol))
  },
  workspaceCheckRegistrationOfflinePin(input: { pin: unknown }): WorkspaceCheckRegistrationOfflinePin | null {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_registration_offline_pin(p, l, o, ol))
  },
  workspaceCheckRegistrationRegisterPlan(input: { key: string }): WorkspaceCheckRegistrationRegisterPlan {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_registration_register_plan(p, l, o, ol))
  },
  workspaceCheckRegistrationNotifyPlan(input: WorkspaceCheckRegistrationNotifyPlanInput): WorkspaceCheckRegistrationNotifyPlan {
    const { facts, restore } = bearerFacts(input, "root")
    const plan = callJson<WorkspaceCheckRegistrationNotifyPlan>(facts, wasm.workspace_check_registration_notify_plan)
    plan.authorization = restore(plan.authorization)
    return plan
  },
  workspaceCheckRegistrationNotifyResult(input: { responseOk: boolean; json: unknown }): boolean {
    return (callJson<WorkspaceCheckRegistrationNotifyResult>(input,
      (p, l, o, ol) => wasm.workspace_check_registration_notify_result(p, l, o, ol))).acknowledged
  },
}