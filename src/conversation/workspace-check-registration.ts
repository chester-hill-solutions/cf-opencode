import type { Env } from "../env"
import type { SlackTarget } from "../state"
import { checkCollectorConfig, checkOfflineSetupCollectorConfig } from "../workspace-check-collector"
import { conversationSettings, legacySettings } from "../vault"
import type { ConversationWorkspaceChecks } from "./workspace-checks"
import { workspaceOfflineSetupReportRequest } from "./workspace-offline-setup-reports"
import { createProjectSetupIntent, retainProjectSetupReport } from "./workspace-project-setup-routes"
import { workspaceProjectSetupConfig } from "../workspace-project-setup-policy"
import { backend } from "../blood/backend"

export function workspaceGitHubCISettings(env: Env, key: string | undefined) {
  const decision = backend.workspaceCheckRegistrationSettingsGate({
    tenancyPresent: Boolean(env.TENANCY), tenancyMode: env.TENANCY_MODE, key,
  })
  if (!decision.allow) return undefined
  return conversationSettings(env, key)
}

export function workspaceCheckDispatcherServices(env: Env, key: () => string, schedule: (at: number) => Promise<void>, checks: ConversationWorkspaceChecks) {
  return { config: () => checkCollectorConfig(env), offlineSetupPin: () => {
    const pin = checkOfflineSetupCollectorConfig(env)
    return backend.workspaceCheckRegistrationOfflinePin({ pin: pin ?? null }) ?? undefined
  }, offlineSetupReport: (request: Request) => workspaceOfflineSetupReportRequest({ request, checks, config: checkOfflineSetupCollectorConfig(env), env }),
  projectSetup: { create: (request: Request) => createProjectSetupIntent(request, checks, env),
    report: (request: Request) => retainProjectSetupReport(request, checks, env),
    approvalSHA256: () => workspaceProjectSetupConfig(env)?.approvalSHA256 },
  schedule, register: () => registerCheckConversation(env, key), notify: (target: SlackTarget, text: string) => notifyCheck(env, target, text) }
}

async function registerCheckConversation(env: Env, key: () => string): Promise<void> {
  const settings = legacySettings(env)
  const plan = backend.workspaceCheckRegistrationRegisterPlan({ key: key() })
  const result = await settings.fetch(plan.url, {
    method: plan.method, headers: { "content-type": plan.contentType }, body: plan.body,
  })
  if (!result.ok) throw new Error(plan.error)
}

async function notifyCheck(env: Env, target: SlackTarget, text: string): Promise<boolean> {
  const plan = backend.workspaceCheckRegistrationNotifyPlan({ token: env.SLACK_BOT_TOKEN, target, text })
  if (plan.action !== "post") return false
  const result = await fetch(plan.url, {
    method: plan.method, headers: { authorization: plan.authorization, "content-type": plan.contentType },
    body: plan.body, signal: AbortSignal.timeout(plan.timeoutMs), redirect: plan.redirect,
  })
  const ok = result.ok
  const json: unknown = ok ? await result.json() : null
  return backend.workspaceCheckRegistrationNotifyResult({ responseOk: ok, json })
}
