import { baseBackend } from "../src/blood/api-base"
import { describe, expect, spyOn, test } from "bun:test"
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

test("fragmented unfinished frames are retained once across every CRLF boundary", () => {
  const source = "id: 雪\r\nevent: update\r\ndata: café 🦀\r\n\r\ndata: second\r\n\r\n"
  const expected = [{ id: "雪", event: "update", data: "café 🦀" }, { data: "second" }]
  for (let split = 0; split <= source.length; split++) {
    const { messages, parse } = collect()
    parse(source.slice(0, split))
    parse(source.slice(split))
    expect(messages).toEqual(expected)
  }
})

test("one-code-unit fragments handle CRLF split pathologically and flush only the suffix", () => {
  const { messages, parse } = collect()
  for (const unit of "event: snow\r\ndata: 東京 🦀\r\n\r\ndata: unfinished\r".split("")) parse(unit)
  expect(messages).toEqual([{ event: "snow", data: "東京 🦀" }])
  parse("\n")
  expect(messages).toEqual([{ event: "snow", data: "東京 🦀" }])
  parse("data: tail")
  parse.flush()
  parse.flush()
  expect(messages).toEqual([{ event: "snow", data: "東京 🦀" }, { data: "unfinished\ntail" }])
})

test("a reentrant callback sees the saved suffix before the next batch message", () => {
  const seen: string[] = []
  const parse = createSseParser(({ data }) => {
    seen.push(data ?? "")
    if (data === "one") parse("\ude80\n\n")
  })
  parse("data: one\n\ndata: two\n\ndata: \ud83d")
  expect(seen).toEqual(["one", "🚀", "two"])
})

test("a throwing callback leaves only the unfinished suffix to flush", () => {
  const seen: string[] = []
  const parse = createSseParser(({ data }) => {
    seen.push(data ?? "")
    if (data === "one") throw new Error("stop")
  })
  expect(() => parse("data: one\n\ndata: two\n\ndata: tail")).toThrow("stop")
  parse.flush()
  expect(seen).toEqual(["one", "tail"])
})

test("unfinished fragments stay off the ABI until a whole batch can be dispatched", () => {
  const spy = spyOn(baseBackend, "sseParse")
  try {
    const { messages, parse } = collect()
    parse("data: ")
    for (let i = 0; i < 4096; i++) parse("x")
    parse("\r")
    parse("\n")
    parse("\r")
    expect(spy).not.toHaveBeenCalled()
    parse("\ndata: next\n\n")
    expect(spy).toHaveBeenCalledTimes(1)
    expect(messages).toEqual([{ data: "x".repeat(4096) }, { data: "next" }])
  } finally {
    spy.mockRestore()
  }
})

test("fragmentation agrees with eager Blood parsing after every call and flush", () => {
  // Include empty chunks and redundant CRs: one normalization pass per call matters.
  const delimiters = ["", "\r", "\n", "\r\n", "\r\r", "\r\r\n", "\n\n", "\n\r\n"]
  const triples = delimiters.flatMap(a => delimiters.flatMap(b => delimiters.map(c => ({ a, b, c }))))
  for (const { a, b, c } of triples) {
    const { parse, messages } = collect()
    const expected: SseMessage[] = []
    let rest = ""
    function eager(chunk: string) {
      const result = baseBackend.sseParse(rest, chunk)
      rest = result.rest
      for (const { data } of result.messages) expected.push({ data: data ?? "" })
    }
    for (const chunk of ["data: café" + a, b, c, "data: 雪", a, c]) {
      eager(chunk)
      parse(chunk)
      expect(messages).toEqual(expected)
    }
    if (rest) eager(rest.endsWith("\n") ? "\n" : "\n\n")
    parse.flush()
    parse.flush()
    expect(messages).toEqual(expected)
  }
})
