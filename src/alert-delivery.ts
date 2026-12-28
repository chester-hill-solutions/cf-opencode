import type { Env } from "./env"
import type { Alert } from "./alerts"
import { alertDeliveryBackend as backend } from "./blood/api-alert-delivery"

/**
 * Post one alert to Slack. A human-needed alert goes to the escalation channel
 * and nowhere else; routine notices stay on the alert channel.
 */
export async function postAlert(env: Env, alert: Alert): Promise<void> {
  const severity = alert.severity
  const escalate = backend.alertDeliveryEscalates(severity)
  const escalationChannel = escalate ? env.ESCALATION_CHANNEL : undefined
  const alertChannel = escalate && escalationChannel !== undefined && escalationChannel !== null
    ? undefined
    : env.ALERT_CHANNEL
  const token = env.SLACK_BOT_TOKEN
  const route = backend.alertDeliveryRoute({ severity, token, alertChannel, escalationChannel })
  if (route.action === "skip") return
  try {
    const payload = backend.alertDeliveryPayload({
      escalate: route.escalate,
      channel: route.channel,
      token: env.SLACK_BOT_TOKEN,
      message: alert.message,
    })
    await fetch(route.url, {
      method: route.method,
      headers: {
        authorization: payload.authorization,
        "content-type": route.contentType,
      },
      body: payload.body,
    })
  } catch {
    /* alerts are best effort */
  }
}
