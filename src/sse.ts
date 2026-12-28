/** Minimal SSE frame parser (works for OpenCode's event stream). Framing and field parsing run in blood/backend/sse.blood. */
import { baseBackend as backend } from "./blood/api-base"

export interface SseMessage {
  event?: string
  data?: string
  id?: string
}

export function createSseParser(onMessage: (message: SseMessage) => void) {
  // Defer calls that cannot complete a frame. Blood still owns framing,
  // normalization and the entire batch (including the suffix before callbacks).
  const fragments: string[] = []
  let tail = ""
  let renormalize = false

  function endsBatch(chunk: string) {
    return chunk.endsWith("\n\n") || chunk.endsWith("\n\r\n")
  }

  function parse(chunk: string) {
    // Already-delimited network batches need no overlap scan.
    if (!tail && endsBatch(chunk)) {
      dispatch(chunk)
      return
    }
    const probe = tail + chunk
    // CR CR LF loses one CR per Blood call. Preserve those calls, even
    // empty ones, until the returned suffix has no further CRLF to fold.
    if (!renormalize && (!chunk.includes("\n") || !/\n\r?\n|\r\r\n/.test(probe))) {
      if (chunk) fragments.push(chunk)
      tail = probe.slice(-2)
      return
    }
    const text = fragments.length ? fragments.join("") + chunk : chunk
    dispatch(text)
  }

  function dispatch(text: string) {
    // Leave a trailing high surrogate for the next chunk before UTF-8 encoding.
    const last = text.charCodeAt(text.length - 1)
    const split = last >= 0xd800 && last <= 0xdbff
    const result = backend.sseParse("", split ? text.slice(0, -1) : text)
    const rest = split ? result.rest + text.slice(-1) : result.rest
    if (tail) fragments.length = 0
    if (rest) fragments.push(rest)
    tail = rest.slice(-2)
    renormalize = rest.includes("\r\n")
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
    if (tail) parse(tail.endsWith("\n") ? "\n" : "\n\n")
  }
  return Object.assign(parse, { flush })
}
