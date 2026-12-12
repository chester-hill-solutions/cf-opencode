import { z } from "zod"
import { webhookCredentials, webhookResponse } from "../automation-webhook-route"
import { reservedWebhookFields, webhookEventPattern, webhookFieldPattern, type AutomationWebhook } from "../workspace-automation"
import type { StoredAutomation } from "./automations"

export type SavedHook = AutomationWebhook & { owner: string }

const event = z.string().regex(webhookEventPattern)
const field = z.string().regex(webhookFieldPattern).refine(value => !reservedWebhookFields.has(value.toLowerCase()))
const fields = z.array(field).max(8).refine(names => new Set(names).size === names.length)
const fence = {
  expectedRuleID: z.string().uuid(),
  expectedRevision: z.number().int().min(1),
  expectedWebhookVersion: z.string().uuid().nullable(),
}
const edit = z.union([
  z.strictObject({ ...fence, action: z.enum(["create", "update"]), enabled: z.boolean(), event, fields }),
  z.strictObject({ ...fence, action: z.enum(["rotate", "revoke"]) }),
  z.strictObject({ ...fence, action: z.literal("test"), sample: z.record(z.string(), z.unknown()) }),
])
type Edit = z.infer<typeof edit>
type Context = { owner: string; key: string; master?: string; save(stored: StoredAutomation): Promise<void> }
const stale = () => webhookResponse({ error: "The automation changed. Reload it before editing." }, 409)
const invalid = () => webhookResponse({ error: "Check the event name and selected scalar fields." }, 400)
const scalar = z.union([z.string().max(1024), z.number().finite(), z.boolean(), z.null()])

/** Keep only the explicitly mapped top-level scalar data. Never persist a raw payload. */
export function mapHookData(hook: SavedHook, payload: unknown) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return
  const object = payload as Record<string, unknown>
  if (!Object.hasOwn(object, "event") || !event.safeParse(object.event).success) return
  const data: Record<string, unknown> = {}
  if (object.event !== hook.event) return { matched: false, data }
  for (const name of hook.fields) {
    if (!Object.hasOwn(object, name)) return
    const value = scalar.safeParse(object[name])
    if (!value.success) return
    data[name] = value.data
  }
  return { matched: true, data }
}

function view(hook?: SavedHook): AutomationWebhook | null {
  if (!hook) return null
  const { version, path, enabled, event, fields } = hook
  return { version, path, enabled, event, fields }
}

function current(input: Edit, stored: StoredAutomation, prior?: SavedHook) {
  return stored.rule.ruleID === input.expectedRuleID && stored.rule.revision === input.expectedRevision &&
    input.expectedWebhookVersion === (prior?.version ?? null) && (input.action === "create") === !prior
}

async function change(input: Edit, context: Context, prior?: SavedHook) {
  if (input.action === "revoke") return {}
  const config = "fields" in input ? { event: input.event, enabled: input.enabled, fields: input.fields } : prior
  if (!config) throw new Error("Missing webhook")
  const credentials = prior && input.action === "update" ? { path: prior.path, secret: undefined }
    : await webhookCredentials(context.master, context.key)
  const webhook: SavedHook = {
    ...config, path: credentials.path, owner: context.owner, version: crypto.randomUUID(),
  }
  return { webhook, secret: credentials.secret }
}

export async function manageHook(stored: StoredAutomation, value: unknown, context: Context) {
  const prior = stored.webhook?.owner === context.owner ? stored.webhook : undefined
  if (value === undefined) return webhookResponse({ webhook: view(prior) })
  const input = edit.safeParse(value)
  if (!input.success) return invalid()
  if (!current(input.data, stored, prior)) return stale()
  if (input.data.action === "test") {
    const preview = prior && mapHookData(prior, input.data.sample)
    return preview ? webhookResponse({ webhook: view(prior), preview }) : invalid()
  }
  const { webhook, secret } = await change(input.data, context, prior)
  if (webhook) stored.webhook = webhook
  else delete stored.webhook
  await context.save(stored)
  return webhookResponse({ webhook: view(webhook), secret })
}
