import { slackInteractivityBackend as backend } from "./blood/api-slack-interactivity"
import { slackAccess, type ActorEnv } from "./slack-access"
import type { SlackInteractionPayload } from "./adapters/slack"
import { mrkdwnEscape } from "./adapters/slack"
import type { Env } from "./env"
import { logEvent } from "./log"
import { approvalVerdict, fetchChannelMembers } from "./slack-auth"
import { channelOwnsConversation } from "./workspace-access-ingress"

const plan = backend.slackInteractionPlan
const config = plan("config", undefined)

type Options = {
  env: ActorEnv & Pick<Env, "TENANCY">
  dispatch(key: string, path: "/form" | "/permission", body: Record<string, unknown>): Promise<Response>
}

/** Runs after Slack's acknowledgement; only confirmed responses retire the controls. */
export async function handleSlackInteraction(payload: SlackInteractionPayload | undefined, options: Options): Promise<void> {
  const action = payload?.actions?.[0]
  if (!action?.value || !action.action_id) return
  if (!Object.hasOwn(config.buttons, action.action_id)) return
  const button = config.buttons[action.action_id]
  if (!button || (button.path === "/form" && typeof action.action_id !== "string")) return
  let parsed: Record<string, unknown>
  try {
    const value: unknown = JSON.parse(action.value)
    if (!value || typeof value !== "object" || Array.isArray(value)) return
    parsed = value as Record<string, unknown>
  } catch { return }
  if (typeof parsed.key !== "string" || !parsed.key || typeof parsed.requestID !== "string" || !parsed.requestID) return

  const channel = payload?.channel?.id
  const user = payload?.user?.id
  const token = options.env.SLACK_BOT_TOKEN
  const slack = async (method: "chat.update" | "chat.postEphemeral", body: Record<string, unknown>) => {
    const response = await fetch(`https://slack.com/api/${method}`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(config.timeout),
    })
    const result = await response.json() as { ok?: boolean }
    if (!response.ok || result?.ok !== true) throw new Error(config.unacknowledged)
  }
  const notify = async (text: string) => {
    if (!channel || !user || !token) return
    try { await slack("chat.postEphemeral", { channel, user, text }) }
    catch { logEvent("slack.interaction.feedback_failed", { action: action.action_id }) }
  }

  try {
    if (!await canAnswer(options.env, payload?.team?.id, { user, channel }, parsed.key)) {
      logEvent("permission.tenant_mismatch", { channel })
      await notify(config.tenant)
      return
    }
    const membershipSignal = AbortSignal.timeout(config.timeout)
    const members = await fetchChannelMembers(channel ?? "", token ?? "", (input, init) =>
      fetch(input, { ...init, signal: membershipSignal }),
    )
    const verdict = approvalVerdict({ userId: user, channelId: channel,
      buttonChannel: typeof parsed.channel === "string" ? parsed.channel : undefined, members })
    const refusal = plan("gate", {
      verdict, form: button.path === "/form", session: typeof parsed.sessionID === "string" && !!parsed.sessionID,
      channel: typeof parsed.channel === "string",
    })
    if (refusal) {
      if (refusal.log) logEvent("permission.unverified", { verdict })
      await notify(refusal.text)
      return
    }
    const response = await options.dispatch(parsed.key, button.path, button.path === "/form" ? {
      sessionID: parsed.sessionID, formID: parsed.requestID, channel,
      ...(button.cancel ? { cancel: true } : { field: parsed.field, value: parsed.value }),
    } : { requestID: parsed.requestID, decision: button.decision })
    const result = await response.json().catch(() => undefined) as { ok?: boolean; error?: string } | undefined
    if (!response.ok || result?.ok !== true) {
      logEvent("slack.interaction.rejected", { action: action.action_id, status: response.status })
      // Upstream error bodies may contain credentials; expose only known local errors.
      const error = result?.error
      await notify(typeof error === "string" && Object.hasOwn(config.errors, error)
        ? config.errors[error] ?? config.unconfirmed : config.unconfirmed)
      return
    }
  } catch {
    logEvent("slack.interaction.failed", { action: action.action_id })
    await notify(config.unconfirmed)
    return
  }

  const label = action.text?.text ?? String(parsed.value ?? "")
  const confirmation = button.confirmation ?? config.answerPrefix + mrkdwnEscape(label.slice(0, 100))
  const ts = payload?.message?.ts ?? payload?.container?.message_ts
  if (!ts) { await notify(confirmation); return }
  const original = payload?.message?.text ?? ""
  const blocks = (payload?.message?.blocks ?? []).filter(block => block.type !== "actions").slice(0, 48)
  if (!blocks.length && original) {
    blocks.push({ ...config.section, text: { ...config.section.text, text: original.slice(0, 2800) } })
  }
  blocks.push({ ...config.context, elements: [{ ...config.context.elements[0], text: confirmation }] })
  try {
    await slack("chat.update", { channel, ts, text: `${original}\n${confirmation}`.trim(), blocks, attachments: [] })
  } catch {
    logEvent("slack.interaction.update_failed", { action: action.action_id })
    await notify(config.updateFailed)
  }
}

async function canAnswer(env: Options["env"], team: string | undefined, actor: { user?: string; channel?: string }, key: string) {
  if (!await channelOwnsConversation(env, team, actor.channel, key)) return false
  return await slackAccess(env, { ...actor, team }, key, "approval") === "allowed"
}
