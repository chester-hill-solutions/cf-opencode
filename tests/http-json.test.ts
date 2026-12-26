import { describe, expect, test } from "bun:test"
import { parseObjectJson, readBoundedJsonResponse, readBoundedResponseBytes } from "../src/http-json"

describe("public object JSON parsing", () => {
  test("accepts objects and rejects malformed, null, and array bodies", async () => {
    expect(await parseObjectJson(new Request("https://test", { method: "POST", body: '{"x":1}' })))
      .toEqual({ ok: true, value: { x: 1 } })
    for (const [body, error] of [["{", "invalid json"], ["null", "body must be an object"], ["[]", "body must be an object"]] as const) {
      const parsed = await parseObjectJson(new Request("https://test", { method: "POST", body }))
      expect(parsed).toEqual({ ok: false, error })
    }
  })
})

describe("bounded JSON responses", () => {
  test("reads complete JSON and rejects oversize and invalid UTF-8", async () => {
    expect(await readBoundedJsonResponse(Response.json({ value: "🧪" }), 64, 1000)).toEqual({ value: "🧪" })
    await expect(readBoundedJsonResponse(new Response('"12345"'), 6, 1000)).rejects.toThrow("size limit")
    await expect(readBoundedJsonResponse(new Response(new Uint8Array([34, 255, 34])), 6, 1000)).rejects.toThrow()
  })

  test("enforces a single deadline even when the source cancellation stalls", async () => {
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      cancel() { cancelled = true; return new Promise<void>(() => {}) },
    })
    await expect(readBoundedJsonResponse(new Response(body), 64, 10)).rejects.toThrow("read deadline")
    expect(cancelled).toBe(true)
  })
})

test("bounded responses distinguish missing bodies, exact capacity and declared overflow", async () => {
  await expect(readBoundedJsonResponse(new Response(null, { headers: { "content-length": "99" } }), 2, 500))
    .rejects.toThrow("Response has no body")
  for (const length of ["2", "NaN", "-1"]) {
    expect(await readBoundedJsonResponse(new Response("{}", { headers: { "content-length": length } }), 2, 500)).toEqual({})
  }
  let cancelled = false
  const stream = new ReadableStream<Uint8Array>({ cancel() { cancelled = true } })
  await expect(readBoundedJsonResponse(new Response(stream, { headers: { "content-length": "Infinity" } }), 2, 500))
    .rejects.toThrow("Response exceeds its size limit")
  expect(cancelled).toBe(true)
})

function chunked(...chunks: Uint8Array[]) {
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    },
  }))
}

describe("bounded response streams", () => {
  test("keeps exact-limit binary bytes including invalid UTF-8 and subarray offsets", async () => {
    const bytes = new Uint8Array([42, 0, 255, 128, 1, 42])
    const response = chunked(bytes.subarray(1, 3), bytes.subarray(3, 5))
    expect(await readBoundedResponseBytes(response, 4, 1000)).toEqual(bytes.slice(1, 5))
    expect(response.body?.locked).toBe(false)
  })

  test("counts a split BOM and UTF-8 sequence in the limit and rejects incomplete UTF-8", async () => {
    const bytes = new TextEncoder().encode('\uFEFF"🧪"')
    const response = () => chunked(bytes.slice(0, 2), bytes.slice(2, 6), bytes.slice(6))
    expect(await readBoundedJsonResponse(response(), bytes.length, 1000)).toBe("🧪")
    await expect(readBoundedJsonResponse(response(), bytes.length - 1, 1000)).rejects.toThrow("size limit")
    const malformed = chunked(bytes.slice(0, 6), new Uint8Array([34]))
    await expect(readBoundedJsonResponse(malformed, bytes.length, 1000)).rejects.toThrow(TypeError)
    expect(malformed.body?.locked).toBe(false)
  })

  for (const mode of ["rejecting", "pending"] as const) {
    for (const overflow of ["declared", "streamed"] as const) {
      test(`${overflow} overflow keeps the size error with ${mode} cancellation`, async () => {
        const cleanup = Promise.withResolvers<void>()
        let cancellations = 0
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("{}"))
            if (overflow === "streamed") controller.enqueue(new Uint8Array([32]))
          },
          cancel() {
            cancellations++
            return mode === "pending" ? cleanup.promise : Promise.reject(new Error("cleanup failed"))
          },
        })
        const response = new Response(body, { headers: { "content-length": overflow === "declared" ? "3" : "2" } })
        try {
          await expect(readBoundedJsonResponse(response, 2, 100)).rejects.toThrow("Response exceeds its size limit")
          expect(cancellations).toBe(1)
          expect(body.locked).toBe(false)
        } finally {
          cleanup.resolve()
        }
      })
    }

    test(`a pending pull after valid JSON times out and releases the reader despite ${mode} cancellation`, async () => {
      const pull = Promise.withResolvers<void>()
      const cleanup = Promise.withResolvers<void>()
      let pulls = 0, cancellations = 0
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls++
          controller.enqueue(new TextEncoder().encode("{}"))
          return pull.promise
        },
        cancel() {
          cancellations++
          return mode === "pending" ? cleanup.promise : Promise.reject(new Error("cleanup failed"))
        },
      })
      try {
        await expect(readBoundedJsonResponse(new Response(body), 2, 20)).rejects.toThrow("Response exceeded its read deadline")
        expect(pulls).toBe(1)
        expect(cancellations).toBe(1)
        expect(body.locked).toBe(false)
      } finally {
        pull.resolve()
        cleanup.resolve()
      }
    })
  }

  test("preserves a source error after valid JSON instead of returning the prefix", async () => {
    const failure = new Error("source failed")
    let cancellations = 0
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode("{}")) },
      pull(controller) { controller.error(failure) },
      cancel() { cancellations++ },
    })
    await expect(readBoundedJsonResponse(new Response(body), 2, 1000)).rejects.toBe(failure)
    expect(cancellations).toBe(0)
    expect(body.locked).toBe(false)
  })
})
