import { describe, expect, test } from "bun:test"
import { createSseParser, type SseMessage } from "../src/sse"

function collect() {
  const messages: SseMessage[] = []
  return { messages, parse: createSseParser((message) => messages.push(message)) }
}

describe("createSseParser", () => {
  test("parses a frame with id, event and data", () => {
    const { messages, parse } = collect()
    parse('id: 3\nevent: assistant\ndata: {"type":"assistant","text":"hi"}\n\n')
    expect(messages).toEqual([{ id: "3", event: "assistant", data: '{"type":"assistant","text":"hi"}' }])
  })

  test("handles frames split across chunks", () => {
    const { messages, parse } = collect()
    parse("event: assis")
    parse('tant\ndata: {"type":"assistant","text":"hi"}\n')
    expect(messages).toEqual([])
    parse("\n")
    expect(messages).toHaveLength(1)
    expect(messages[0]!.event).toBe("assistant")
  })

  test("handles a CRLF delimiter split across chunks", () => {
    const { messages, parse } = collect()
    parse("event: assistant\r\ndata: hi\r")
    parse("\n\r\n")
    expect(messages).toEqual([{ event: "assistant", data: "hi" }])
  })

  test("joins repeated data fields with newlines", () => {
    const { messages, parse } = collect()
    parse("data: first\ndata: second\n\n")
    expect(messages).toEqual([{ data: "first\nsecond" }])
  })

  test("parses several frames in one chunk", () => {
    const { messages, parse } = collect()
    parse("event: assistant\ndata: {}\n\nevent: settled\ndata: {}\n\n")
    expect(messages.map((message) => message.event)).toEqual(["assistant", "settled"])
  })

  test("ignores comments and blank frames", () => {
    const { messages, parse } = collect()
    parse(": connected\n\n: heartbeat\n\n")
    expect(messages).toEqual([])
  })

  test("accepts data-only frames", () => {
    const { messages, parse } = collect()
    parse('data: {"type":"settled"}\n\n')
    expect(messages).toEqual([{ data: '{"type":"settled"}' }])
  })

  test("flushes trailing data without a frame delimiter once", () => {
    const { messages, parse } = collect()
    parse("event: settled\ndata: done")
    parse.flush()
    parse.flush()
    expect(messages).toEqual([{ event: "settled", data: "done" }])
  })

  test("flushes a trailing CR as a line ending after split CRLF input", () => {
    const { messages, parse } = collect()
    parse("data: first\r")
    parse("\ndata: done\r")
    parse.flush()
    expect(messages).toEqual([{ data: "first\ndone" }])
  })

  test("flush ignores trailing comments and empty input", () => {
    const { messages, parse } = collect()
    parse.flush()
    parse(": heartbeat")
    parse.flush()
    parse.flush()
    expect(messages).toEqual([])
  })
})

test("large batches preserve empty fields, UTF-8, ordering and one incomplete suffix", () => {
  const { parse, messages } = collect()
  const rows = Array.from({ length: 256 }, (_, i) => `id: ${i}\r\nevent: old\r\nevent: 🦀\r\ndata\r\ndata:  é\r\n\r\n`)
  parse(rows.join("") + "event:\ndata: first\r")
  expect(messages).toEqual(rows.map((_, i) => ({ id: String(i), event: "🦀", data: "\n é" })))
  parse("\n" + "data: 東京\n".repeat(256) + "\n")
  expect(messages[256]).toEqual({ event: "", data: "first" + "\n東京".repeat(256) })
})
