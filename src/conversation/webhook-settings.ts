import { webhookCredentials, webhookResponse } from "../automation-webhook-route"
import type { AutomationWebhook } from "../workspace-automation"
import { webhookSettingsBackend as backend } from "../blood/api-webhook-settings"
import type { StoredAutomation } from "./automations"

export type SavedHook = AutomationWebhook & { owner: string }

type Context = { owner: string; key: string; master?: string; save(stored: StoredAutomation): Promise<void> }

/** Keep only the explicitly mapped top-level scalar data. Never persist a raw payload. */
export function mapHookData(hook: SavedHook, payload: unknown) {
  const result = backend.webhookSettingsMapData(hook, payload)
  if (!result) return
  return { matched: result.matched, data: result.data }
}

export async function manageHook(stored: StoredAutomation, value: unknown, context: Context) {
  const plan = backend.webhookSettingsManage(stored, value, value !== undefined, context.owner)
  if (plan.kind === "response") return webhookResponse(plan.body, plan.status)
  if (plan.kind === "throw") throw new Error(plan.message)
  if (plan.kind === "revoke") {
    delete stored.webhook
    await context.save(stored)
    return webhookResponse(plan.body, plan.status)
  }
  const credentials = plan.reusePath ? { path: plan.priorPath ?? "", secret: undefined }
    : await webhookCredentials(context.master, context.key)
  const applied = backend.webhookSettingsApply<SavedHook>({
    action: plan.action, prior: plan.prior, config: plan.config,
    path: credentials.path ?? null, owner: context.owner, version: crypto.randomUUID(),
    hasSecret: credentials.secret !== undefined, secret: credentials.secret ?? null,
  })
  stored.webhook = applied.webhook
  await context.save(stored)
  return webhookResponse(applied.body)
}
