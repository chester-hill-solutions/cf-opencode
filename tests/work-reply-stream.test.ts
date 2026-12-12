import { afterEach, beforeEach, expect, it, spyOn } from "bun:test"
import { formatSse, WORK_REPLY_CURSOR_HEADER } from "../src/events"
import { readWorkReply, streamWorkReply } from "../web/workspace/work-reply-stream"

const source = { token: "test-token", conversation: "test-work", turnID: "turn_test" }
const signal = new AbortController().signal
const first = "Checking the layout…"
const final = `${first}\nThe layout checks passed.`
const reply = (text: string, id: number, turnID = source.turnID) => formatSse({ type: "assistant", text, turnID }, id)
const streamResponse = (text: string) => new Response(text, { headers: { "content-type": "text/event-stream" } })
let fetchMock: ReturnType<typeof spyOn<typeof globalThis, "fetch">>
beforeEach(() => { fetchMock = spyOn(globalThis, "fetch") })
afterEach(() => fetchMock.mockRestore())

function nextFetch(implementation: (...args: Parameters<typeof fetch>) => Promise<Response>) {
  fetchMock.mockImplementationOnce(Object.assign(implementation, { preconnect() {} }))
}

it("uses the snapshot cursor and replaces text after reconnect even if frames repeat", async () => {
  nextFetch(async () => Response.json({ available: true, reply: first, replay: "retained" }, {
    headers: { [WORK_REPLY_CURSOR_HEADER]: "4" },
  }))
  const snapshot = await readWorkReply(source, signal)
  let cursor = snapshot.cursor
  let visible = snapshot.reply.reply
  const updates: string[] = []
  const observer = { connected() {}, sequence(id: number) { cursor = id }, reply(text: string) { visible = text; updates.push(text) } }
  nextFetch(async (_path, init) => {
    const headers = new Headers(init?.headers)
    expect(headers.get("authorization")).toBe("Bearer test-token")
    expect(headers.get("last-event-id")).toBe("4")
    return streamResponse(reply(first, 4) + reply("An unrelated reply", 5, "other-turn"))
  })
  expect(await streamWorkReply(source, cursor, signal, observer)).toBe("disconnect")
  expect(updates).toEqual([])
  expect(cursor).toBe(5)

  nextFetch(async (_path, init) => {
    expect(new Headers(init?.headers).get("last-event-id")).toBe("5")
    const frame = new TextEncoder().encode(reply(final, 6) + reply(final, 6) + formatSse({ type: "settled", turnID: source.turnID }, 7))
    const split = frame.indexOf(0xe2) + 1
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(frame.subarray(0, split))
      controller.enqueue(frame.subarray(split))
      controller.close()
    } }), { headers: { "content-type": "text/event-stream" } })
  })
  expect(await streamWorkReply(source, cursor, signal, observer)).toBe("settled")
  expect(updates).toEqual([final])
  expect(visible).toBe(final)
  expect(cursor).toBe(7)
})

it("requests a durable reload on reset or a gap, keeping the last known cursor", async () => {
  const observer = { connected() {}, sequence() { throw new Error("Cursor advanced past a gap") }, reply() { throw new Error("Applied an incomplete replay") } }
  nextFetch(async () => streamResponse(formatSse({ type: "reset" }) + reply(final, 8)))
  expect(await streamWorkReply(source, 4, signal, observer)).toBe("reload")
  nextFetch(async () => streamResponse(reply(final, 6)))
  expect(await streamWorkReply(source, 4, signal, observer)).toBe("reload")
})

it("uses fresh authorized reads when the server declines a long-lived subscription", async () => {
  const unexpected = () => { throw new Error("Received a shared stream event") }
  nextFetch(async () => new Response(null, { status: 204 }))
  expect(await streamWorkReply(source, 0, signal, { connected: unexpected, sequence: unexpected, reply: unexpected })).toBe("poll")
})
