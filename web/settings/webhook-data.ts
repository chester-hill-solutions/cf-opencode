import { reservedWebhookFields, webhookEventPattern, webhookFieldPattern, type AutomationWebhook } from "../../src/workspace-automation"
import { sameBinding, scopeKey } from "../shared/agent-scope"
import { ApiError } from "../shared/api"
import { sessionSnapshot } from "../shared/session"
import { automationPath } from "../workspace/work-data"
import { agentApi } from "./agent-api"
import type { Schedule } from "./automation-data"

export type HookFields = Pick<AutomationWebhook, "enabled" | "event" | "fields">
export type HookPreview = { matched: boolean; data: Record<string, unknown> }
type Result = { webhook: AutomationWebhook | null; secret?: string; preview?: HookPreview }
type Change = ({ action: "create" | "update" } & HookFields) | { action: "test"; sample: Record<string, unknown> } | { action: "rotate" | "revoke" }
export function hookFields(enabled: boolean, event: string, text: string): HookFields {
  return { enabled, event, fields: text.trim().split(/[\s,]+/).filter(Boolean) }
}

export function hookProblem({ event, fields }: HookFields) {
  if (!webhookEventPattern.test(event)) return "Enter an exact event name using up to 64 letters, digits, periods, underscores, colons or hyphens."
  if (fields.length > 8 || new Set(fields).size !== fields.length) return "Choose up to eight distinct fields."
  if (fields.some(name => reservedWebhookFields.has(name.toLowerCase()))) return "Remove reserved names, credentials and the event field."
  if (fields.some(name => !webhookFieldPattern.test(name))) return "Each field must start with a letter and use up to 48 letters, digits, underscores or hyphens."
  return undefined
}

function validatePath(path: string) {
  if (!/^\/api\/automations\/webhooks\/[a-f0-9]+$/.test(path)) throw new Error()
}

export function hookURL(path: string, origin: string) {
  validatePath(path)
  const url = new URL(path, origin)
  if (url.origin !== origin || url.pathname !== path) throw new Error()
  return url.href
}

export function hookOwner(scope: string) {
  const state = sessionSnapshot()
  if (state.status !== "signed-in" || scopeKey(state.session) !== scope) return false
  const agent = state.session.agents?.find(item => sameBinding(state.session, item))
  return !!agent && "role" in agent && agent.role === "owner"
}

function checkHook(result: Result) {
  const hook = result.webhook
  if (hook !== null) {
    if (!hook.version || !Array.isArray(hook.fields) || hookProblem(hook)) throw new Error()
    validatePath(hook.path)
  }
  return result
}

export async function readHook(item: Schedule, scope: string) {
  if (!hookOwner(scope)) throw new ApiError(403, "Access changed.")
  const response = await agentApi<Result>(automationPath(item.conversation) + "/webhook", { signal: AbortSignal.timeout(15_000) })
  if (!hookOwner(scope)) throw new ApiError(403, "Access changed.")
  return checkHook(response).webhook
}

export async function changeHook(item: Schedule, scope: string, hook: AutomationWebhook | null, change: Change) {
  const { rule } = item.status
  if (!rule || !hookOwner(scope)) throw new ApiError(403, "Access changed.")
  const body = { ...change, expectedRuleID: rule.ruleID, expectedRevision: rule.revision, expectedWebhookVersion: hook?.version ?? null }
  const result = await agentApi<Result>(automationPath(item.conversation) + "/webhook", {
    method: "POST", body, signal: AbortSignal.timeout(15_000),
  })
  if (!hookOwner(scope)) throw new ApiError(403, "Access changed.")
  if ((change.action === "create" || change.action === "rotate") && !result.secret) throw new Error()
  return checkHook(result)
}
