/** Minimal SSE frame parser (works for OpenCode's event stream). */

export interface SseMessage {
  event?: string
  data?: string
  id?: string
}

function parseFrame(frame: string) {
  const message: SseMessage = {}
  const data: string[] = []
  for (const line of frame.split("\n")) {
    if (line.startsWith(":")) continue
    const colon = line.indexOf(":")
    if (colon < 0) {
      if (line === "data") data.push("")
      continue
    }
    const field = line.slice(0, colon)
    const value = line.slice(colon + 1).replace(/^ /, "")
    if (field === "event") message.event = value
    else if (field === "data") data.push(value)
    else if (field === "id") message.id = value
  }
  if (data.length > 0) message.data = data.join("\n")
  return message
}

export function createSseParser(onMessage: (message: SseMessage) => void) {
  let buffer = ""
  function parse(chunk: string) {
    // Normalize after appending so a CRLF split between chunks is preserved.
    buffer = (buffer + chunk).replace(/\r\n/g, "\n")
    let index: number
    while ((index = buffer.indexOf("\n\n")) >= 0) {
      const frame = buffer.slice(0, index)
      buffer = buffer.slice(index + 2)
      const message = parseFrame(frame)
      if (message.event || message.data !== undefined) onMessage(message)
    }
  }
  // Only a caller that knows the input is complete should opt in. A lost connection can truncate a frame.
  function flush() {
    if (buffer) parse(buffer.endsWith("\n") ? "\n" : "\n\n")
  }
  return Object.assign(parse, { flush })
}
