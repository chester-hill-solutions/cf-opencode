import type { Env } from "../env"
import type { SlackTarget } from "../state"
import { checkCollectorConfig, checkOfflineSetupCollectorConfig } from "../workspace-check-collector"
import { conversationSettings, legacySettings } from "../vault"
import { parseConversationKey, tenancyMode } from "../tenancy"
import type { ConversationWorkspaceChecks } from "./workspace-checks"
import { workspaceOfflineSetupReportRequest } from "./workspace-offline-setup-reports"
import { createProjectSetupIntent, retainProjectSetupReport } from "./workspace-project-setup-routes"
import { workspaceProjectSetupConfig } from "../workspace-project-setup-policy"

export function workspaceGitHubCISettings(env: Env, key: string | undefined) {
  if (tenancyMode(env) === "strict" && !parseConversationKey(key)) return undefined
  return conversationSettings(env, key)
}

export function workspaceCheckDispatcherServices(env: Env, key: () => string, schedule: (at: number) => Promise<void>, checks: ConversationWorkspaceChecks) {
  return { config: () => checkCollectorConfig(env), offlineSetupPin: () => {
    const pin = checkOfflineSetupCollectorConfig(env)
    return pin ? { imageID: pin.imageID, platform: pin.platform } : undefined
  }, offlineSetupReport: (request: Request) => workspaceOfflineSetupReportRequest({ request, checks, config: checkOfflineSetupCollectorConfig(env), env }),
  projectSetup: { create: (request: Request) => createProjectSetupIntent(request, checks, env),
    report: (request: Request) => retainProjectSetupReport(request, checks, env),
    approvalSHA256: () => workspaceProjectSetupConfig(env)?.approvalSHA256 },
  schedule, register: () => registerCheckConversation(env, key), notify: (target: SlackTarget, text: string) => notifyCheck(env, target, text) }
}

async function registerCheckConversation(env: Env, key: () => string): Promise<void> {
  const result = await legacySettings(env).fetch("https://settings/conversations", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: key() }),
  })
  if (!result.ok) throw new Error("check registry unavailable")
}

async function notifyCheck(env: Env, target: SlackTarget, text: string): Promise<boolean> {
  if (!env.SLACK_BOT_TOKEN) return false
  const result = await fetch("https://slack.com/api/chat.postMessage", {
    method: "POST", headers: { authorization: `Bearer ${env.SLACK_BOT_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ channel: target.channel, thread_ts: target.replyTs, text, unfurl_links: false, unfurl_media: false, parse: "none" }),
    signal: AbortSignal.timeout(10_000), redirect: "manual",
  })
  return result.ok && (await result.json() as { ok?: boolean }).ok === true
}
