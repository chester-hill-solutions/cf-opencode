import { z } from "zod"
import { KEY_PATTERN } from "./conversation-key"
import type { SlackEventRequest } from "./conversation/requests"
import { conversationKey, parseConversationKey } from "./tenancy"
import type { SlackHistorySource } from "./turns"

const timestamp = z.string().max(32).regex(/^\d+(?:\.\d+)?$/).regex(/[1-9]/)
const identity = z.object({
  teamID: z.string().regex(/^T[A-Z0-9]{1,63}$/),
  // The intake fallback slack:<channel>:<ts> is not an original event ID.
  eventID: z.string().regex(/^[A-Za-z0-9._-]{1,256}$/),
  replyTs: timestamp.optional(),
  event: z.object({
    type: z.enum(["message", "app_mention"]),
    user: z.string().regex(/^[UW][A-Z0-9]{1,63}$/),
    channel: z.string().regex(/^[CGD][A-Z0-9]{1,63}$/),
    channel_type: z.enum(["im", "channel", "group"]).optional(),
    ts: timestamp,
    thread_ts: timestamp.optional(),
    bot_id: z.never().optional(),
    subtype: z.literal("file_share").optional(),
    files: z.array(z.object({})).optional(),
  }).refine(event => !event.subtype || Boolean(event.files?.length))
    .refine(event => !event.thread_ts || timestampOrder(event.thread_ts) <= timestampOrder(event.ts)),
})

// Compare decimal Slack timestamps without rounding adjacent messages together.
function timestampOrder(ts: string) {
  const [seconds = "", fraction = ""] = ts.split(".")
  return seconds.padStart(32, "0") + fraction.padEnd(32, "0")
}

function matchesTarget({ event, replyTs }: z.infer<typeof identity>) {
  if (event.channel_type === "im") {
    return event.channel.startsWith("D") && event.type === "message" && replyTs === undefined
  }
  if (event.channel.startsWith("D")) return false
  if (event.type === "message" && !event.thread_ts) return false
  return replyTs === (event.thread_ts ?? event.ts)
}

/** Capture only an admitted Slack event that agrees with its original conversation owner. */
export function slackHistorySource(key: string | undefined, input: SlackEventRequest): SlackHistorySource | undefined {
  if (typeof key !== "string" || !KEY_PATTERN.test(key)) return
  const owner = parseConversationKey(key)
  if (!owner) return
  const parsed = identity.safeParse(input)
  if (!parsed.success || !matchesTarget(parsed.data)) return
  const { teamID, eventID, event } = parsed.data
  const { user, channel, ts, thread_ts: threadTs } = event
  const isDm = event.channel_type === "im"
  const suffix = isDm ? "dm" : threadTs ?? ts
  if (key !== conversationKey(owner, channel + ":" + suffix)) return
  return { key, teamID, user, channel, eventID, ts, ...(threadTs ? { threadTs } : {}), isDm }
}
