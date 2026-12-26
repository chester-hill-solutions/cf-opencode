import { slackIngressBackend } from "./blood/api-slack-ingress.js"

export const SLACK_CANARY_CHANNEL = "C0A5YNXLP6C"
export interface SlackCanaryOptions {
  channel?: string
  newThreads?: string
  startTS?: string
  botUserID?: string
  ownership(action: "claim" | "lookup", channel: string, threadTs: string): Promise<boolean>
}
export interface SlackCanaryDecision { route: "canary" | "legacy"; channel: string | null; threadTs: string | null }
const record = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value))
const reply = (value: SlackCanaryDecision) => Response.json(value, { headers: { "cache-control": "no-store" } })
const legacy = () => reply({ route: "legacy", channel: null, threadTs: null })
const unavailable = () => Response.json({ error: "Canary thread ownership is unavailable." }, { status: 503, headers: { "cache-control": "no-store" } })

const invalid = () => new Response("Invalid canary probe.", { status: 400 })
const plan = slackIngressBackend.slackCanaryPlan

// Project only scalar fields. Missing and explicitly malformed fields have
// different meanings; opaque Slack text and file contents stay on the host.
function text(value: unknown) {
  if (value === undefined) return undefined
  if (typeof value !== "string") return null
  // Quote ill-formed UTF-16 without merging distinct bot/user IDs. Reserve
  // the leading quote for this encoding; no accepted Slack token uses it.
  return /^"|[\uD800-\uDFFF]/u.test(value) ? JSON.stringify(value) : value
}

function field(value: unknown, name: string) {
  return record(value) ? text(value[name]) : undefined
}

function eventCandidate(payload: unknown, bot?: string) {
  const envelope = record(payload) ? payload : {}
  const event = record(envelope.event) ? envelope.event : {}
  return plan("events", {
    target: SLACK_CANARY_CHANNEL, type: text(envelope.type), eventType: text(event.type),
    botPresent: event.bot_id !== undefined, bot: text(bot), user: text(event.user),
    subtype: text(event.subtype), files: Array.isArray(event.files) ? event.files.length : 0,
    channel: text(event.channel), channelType: text(event.channel_type), ts: text(event.ts), thread: text(event.thread_ts),
  })
}

function interactionCandidate(body: string) {
  const values = new URLSearchParams(body).getAll("payload")
  if (values.length !== 1 || values[0] === undefined) throw new Error("invalid interaction")
  const parsed: unknown = JSON.parse(values[0])
  const payload = record(parsed) ? parsed : {}
  const actions = Array.isArray(payload.actions) ? payload.actions : []
  const action = record(actions[0]) ? actions[0] : {}
  // Coercion and nested JSON errors only matter after the outer gates pass.
  let id: string | undefined, embedded: unknown
  try {
    id = String(action.action_id)
    if (typeof action.value === "string") embedded = JSON.parse(action.value)
  } catch { /* Blood checks the missing ID or embedded record in order. */ }
  return plan("interactivity", {
    target: SLACK_CANARY_CHANNEL, type: text(payload.type), actions: actions.length, id: text(id),
    channel: field(payload.channel, "id"),
    thread: field(payload.message, "thread_ts"),
    hasValue: typeof action.value === "string", embedded: record(embedded),
    embeddedChannel: field(embedded, "channel"),
    key: field(embedded, "key"),
  })
}

/** Called only after the existing Slack HMAC middleware verifies the raw body.
 * This probe neither dispatches conversations nor calls Slack/model services. */
export async function handleSlackCanaryRoute(body: string, kind: string | null, options: SlackCanaryOptions): Promise<Response> {
  const gate = plan("gate", {
    target: SLACK_CANARY_CHANNEL, channel: text(options.channel), newThreads: text(options.newThreads),
    kind: text(kind), bytes: new TextEncoder().encode(body).byteLength,
  })
  if (gate.action === "unavailable") return unavailable()
  if (gate.action === "invalid") return invalid()
  let selected: ReturnType<typeof eventCandidate>
  try { selected = gate.action === "events" ? eventCandidate(JSON.parse(body), options.botUserID) : interactionCandidate(body) }
  catch { return invalid() }
  if (selected.action === "invalid") return invalid()
  if (selected.action !== "lookup") return legacy()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const decision = (async (): Promise<SlackCanaryDecision> => {
      const { channel, threadTs } = selected
      const owned = await options.ownership("lookup", channel, threadTs)
      let { action } = plan("lookup", {
        owned: typeof owned === "boolean" ? owned : null, mayClaim: selected.mayClaim,
        threadTs, newThreads: text(options.newThreads), startTS: text(options.startTS),
      })
      if (action === "claim") {
        const claimed = await options.ownership("claim", channel, threadTs)
        action = plan("claim", { owned: typeof claimed === "boolean" ? claimed : null }).action
      }
      if (action !== "legacy" && action !== "canary") throw new Error("ownership unavailable")
      return { route: action, channel, threadTs }
    })()
    return reply(await Promise.race([decision, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("ownership deadline")), selected.timeout)
    })]))
  } catch { return unavailable() }
  finally { if (timer) clearTimeout(timer) }
}
