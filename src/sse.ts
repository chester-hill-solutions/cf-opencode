/** Minimal SSE frame parser (works for OpenCode's event stream). Framing and field parsing run in blood/backend/sse.blood. */
import { backend } from "./blood/backend"

export interface SseMessage {
  event?: string
  data?: string
  id?: string
}

export function createSseParser(onMessage: (message: SseMessage) => void): (chunk: string) => void {
  let buffer = ""
  return (chunk: string) => {
    const result = backend.sseParse(buffer, chunk)
    buffer = result.rest
    for (const message of result.messages) {
      const parsed: SseMessage = {}
      if (message.event !== null) parsed.event = message.event
      if (message.data !== null) parsed.data = message.data
      if (message.id !== null) parsed.id = message.id
      onMessage(parsed)
    }
  }
}
