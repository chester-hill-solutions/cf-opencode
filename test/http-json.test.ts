import { afterEach, expect, test, vi } from "vitest"
import { readBoundedJsonResponse, readBoundedResponseBytes } from "../src/http-json"

const payload = new TextEncoder().encode('{"value":"🧪"}')
const pending = () => new Promise<void>(() => {})

afterEach(() => { vi.useRealTimers() })

test("preserves exact binary bytes across chunks with nonzero offsets", async () => {
  const cancel = vi.fn()
  const response = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([7, 0, 255, 8]).subarray(1, 3))
      controller.enqueue(new Uint8Array([9, 128, 1]).subarray(1))
      controller.close()
    },
    cancel,
  }))
  expect(await readBoundedResponseBytes(response, 4, 1000)).toEqual(new Uint8Array([0, 255, 128, 1]))
  expect(cancel).not.toHaveBeenCalled()
  expect(response.body?.locked).toBe(false)
})

test("accepts an exact-limit body at EOF with a multibyte character split across chunks", async () => {
  const cancel = vi.fn()
  const response = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(payload.slice(0, -3))
      controller.enqueue(payload.slice(-3))
      controller.close()
    },
    cancel,
  }))
  expect(await readBoundedJsonResponse(response, payload.length, 1000)).toEqual({ value: "🧪" })
  expect(cancel).not.toHaveBeenCalled()
  expect(response.body?.locked).toBe(false)
})

test("malformed JSON after EOF leaves the reader unlocked without canceling a closed stream", async () => {
  const cancel = vi.fn()
  const response = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"value":'))
      controller.close()
    },
    cancel,
  }))
  await expect(readBoundedJsonResponse(response, 16, 1000)).rejects.toBeInstanceOf(SyntaxError)
  expect(cancel).not.toHaveBeenCalled()
  expect(response.body?.locked).toBe(false)
})

test("a silent stream with no pull handler is canceled once at timeout", async () => {
  const cancel = vi.fn()
  const response = new Response(new ReadableStream({ cancel }))
  await expect(readBoundedResponseBytes(response, 16, 25)).rejects.toThrow(/^Response exceeded its read deadline$/)
  expect(cancel).toHaveBeenCalledOnce()
  expect(response.body?.locked).toBe(false)
})

test("a real read timeout cancels a stalled first pull even when cleanup rejects", async () => {
  const pull = vi.fn(pending)
  const cancel = vi.fn(async () => { throw new Error("cleanup failed") })
  const response = new Response(new ReadableStream({ pull, cancel }))
  await expect(readBoundedResponseBytes(response, 16, 25)).rejects.toThrow(/^Response exceeded its read deadline$/)
  expect(pull).toHaveBeenCalledOnce()
  expect(cancel).toHaveBeenCalledOnce()
  expect(response.body?.locked).toBe(false)
})

test("one deadline covers all chunks and a pending pull after valid JSON at the exact limit", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
  const cancel = vi.fn(pending)
  const pull = vi.fn(pending)
  const response = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(payload.slice(0, 1))
      setTimeout(() => controller.enqueue(payload.slice(1)), 75)
    },
    pull,
    cancel,
  }))
  const rejected = vi.fn()
  const result = readBoundedJsonResponse(response, payload.length, 100).catch(rejected)
  await vi.advanceTimersByTimeAsync(99)
  expect(pull).toHaveBeenCalledOnce()
  expect(rejected).not.toHaveBeenCalled()
  expect(cancel).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(rejected).toHaveBeenCalledWith(new Error("Response exceeded its read deadline"))
  await result
  expect(cancel).toHaveBeenCalledOnce()
  expect(response.body?.locked).toBe(false)
  expect(vi.getTimerCount()).toBe(0)
})

test("JSON reads reject even one extra whitespace byte after a valid exact-limit value", async () => {
  const cancel = vi.fn()
  const response = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(payload)
      controller.enqueue(new Uint8Array([32]))
    },
    cancel,
  }))
  await expect(readBoundedJsonResponse(response, payload.length, 1000)).rejects.toThrow(/^Response exceeds its size limit$/)
  expect(cancel).toHaveBeenCalledOnce()
  expect(response.body?.locked).toBe(false)
})

test("stream overflow rejects before the deadline without waiting for cleanup", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
  const cancel = vi.fn(pending)
  const response = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(payload)
      controller.enqueue(new Uint8Array([0]))
    },
    cancel,
  }))
  const rejected = vi.fn()
  const result = readBoundedResponseBytes(response, payload.length, 100).catch(rejected)
  await vi.advanceTimersByTimeAsync(0)
  expect(rejected).toHaveBeenCalledWith(new Error("Response exceeds its size limit"))
  await result
  expect(cancel).toHaveBeenCalledOnce()
  expect(response.body?.locked).toBe(false)
  expect(vi.getTimerCount()).toBe(0)
})
