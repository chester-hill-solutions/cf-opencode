import { describe, expect, test } from "bun:test"
import { parseObjectJson, readBoundedJsonResponse } from "../src/http-json"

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
