/**
 * Transport-neutral conversation events.
 *
 * The Durable Object emits these; adapters decide how to deliver them. Slack
 * posts messages, HTTP streams them as SSE.
 */

type ConversationEventBody =
  | { type: "assistant"; text: string }
  | { type: "settled" }
  | { type: "steered"; sessionID: string }
  | { type: "permission"; requestID: string; action?: string; resources?: string[] }
  | { type: "error"; message: string }
  | { type: "reset" }

/** Every replayable frame names the turn that produced it, when one exists. */
export type ConversationEvent = ConversationEventBody & { turnID?: string }

export const WORK_REPLY_CURSOR_HEADER = "x-aboiteau-reply-cursor"

/** A subscriber this far behind (bytes queued) is dropped instead of buffered. */
export const SLOW_SUBSCRIBER_BYTES = -64 * 1024

export function isSlowSubscriber(desiredSize: number | null): boolean {
  return (desiredSize ?? 0) < SLOW_SUBSCRIBER_BYTES
}

/** One SSE frame: an `event:` name plus the JSON payload. */
export function formatSse(event: ConversationEvent, seq?: number): string {
  const id = seq === undefined ? "" : `id: ${seq}\n`
  return `${id}event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
}

export interface StoredEvent {
  seq: number
  event: ConversationEvent
}
