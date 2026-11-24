import type { SlackEventEnvelope } from "../adapters/slack"
import type { SlackTarget, Transport } from "../state"

export interface MessageRequest {
  text: string
  delivery?: "queue" | "steer" | "interrupt"
  replaceQueue?: boolean
  user?: string
  transport?: Transport
  slack?: SlackTarget
  /** Optional client key; a retry with the same key is not a second turn. */
  idempotencyKey?: string
  /** Parsed only on the revision admission path. */
  revision?: unknown
  /** Optional model for a new queued turn. Validated at HTTP or MCP admission. */
  model?: unknown
}

export interface SlackEventRequest {
  eventID?: string
  replyTs?: string
  appUrl?: string
  event: NonNullable<SlackEventEnvelope["event"]>
}
