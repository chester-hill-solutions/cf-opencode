import { isolatedJson } from "./runtime.js"

export interface WebhookSettingsMapResult {
  matched: boolean
  data: Record<string, unknown>
}

export interface WebhookSettingsFieldConfig {
  event: string
  enabled: boolean
  fields: string[]
}

export interface WebhookSettingsApplyPlan {
  kind: "apply"
  action: "create" | "update" | "rotate"
  reusePath: boolean
  priorPath: string | null
  config: WebhookSettingsFieldConfig | null
  prior: Record<string, unknown> | null
}

export interface WebhookSettingsResponsePlan {
  kind: "response"
  status: number
  body: unknown
}

export interface WebhookSettingsRevokePlan {
  kind: "revoke"
  status: number
  body: unknown
}

export interface WebhookSettingsThrowPlan {
  kind: "throw"
  message: string
}

export type WebhookSettingsPlan =
  | WebhookSettingsApplyPlan
  | WebhookSettingsResponsePlan
  | WebhookSettingsRevokePlan
  | WebhookSettingsThrowPlan

export interface WebhookSettingsApplyInput {
  action: "create" | "update" | "rotate"
  prior: unknown
  config: unknown
  path: string | null
  owner: string
  version: string
  hasSecret: boolean
  secret: string | null
}

export interface WebhookSettingsApplied<T> {
  webhook: T
  body: unknown
}

export const webhookSettingsBackend = {
  webhookSettingsMapData(hook: unknown, payload: unknown): WebhookSettingsMapResult | null {
    return isolatedJson({ hook, payload: payload ?? null }, local => local.webhook_settings_map_data)
  },
  webhookSettingsManage(stored: unknown, input: unknown, hasInput: boolean, owner: string): WebhookSettingsPlan {
    return isolatedJson({ stored, input: input ?? null, hasInput, owner }, local => local.webhook_settings_manage)
  },
  webhookSettingsApply<T = Record<string, unknown>>(input: WebhookSettingsApplyInput): WebhookSettingsApplied<T> {
    return isolatedJson(input, local => local.webhook_settings_apply)
  },
}
