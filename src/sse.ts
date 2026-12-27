/** Minimal SSE frame parser (works for OpenCode's event stream). Framing and field parsing run in blood/backend/sse.blood. */
import { baseBackend as backend } from "./blood/api-base"

export interface SseMessage {
  event?: string
  data?: string
  id?: string
}

export function createSseParser(onMessage: (message: SseMessage) => void) {
  let buffer = ""
  function parse(chunk: string) {
    const result = backend.sseParse(buffer, chunk)
    buffer = result.rest
    for (const message of result.messages) {
      const parsed: SseMessage = {}
      if (message.event !== null) parsed.event = message.event
      if (message.id !== null) parsed.id = message.id
      if (message.data !== null) parsed.data = message.data
      onMessage(parsed)
    }
  }
  // Only a caller that knows the input is complete should opt in. A lost connection can truncate a frame.
  function flush() {
    if (buffer) parse(buffer.endsWith("\n") ? "\n" : "\n\n")
  }
  return Object.assign(parse, { flush })
}
