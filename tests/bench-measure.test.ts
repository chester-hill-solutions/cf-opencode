import { expect, test } from "bun:test"
import { measureTurn, stats, turnCount } from "../bench/measure"
import { offlineTurn } from "../bench/offline-turns"

test("offline short and long turns deliver text, settle and release the subscriber", async () => {
  for (const frames of [1, 128]) {
    const marks = await offlineTurn(frames)
    expect(marks.firstTextMs).toBeGreaterThanOrEqual(0)
    expect(marks.settledMs).toBeGreaterThanOrEqual(marks.firstTextMs)
  }
  await expect(offlineTurn(129)).rejects.toThrow()
})

function event(type: string, text?: string, turnID = "current") {
  return `event: ${type}\ndata: ${JSON.stringify({ type, turnID, text })}\n\n`
}

function synthetic(chunks: string[], id = "current") {
  const requests: string[] = []
  let time = 0
  let finish: () => void = () => {}
  const closed = new Promise<void>(resolve => { finish = resolve })
  const replay = event("assistant", "old", "previous") + event("settled", undefined, "previous")
  const input = [replay + ": con", "nected\r\n\r", "\n", ...chunks]
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = input.shift()
      if (chunk === undefined) {
        controller.close()
        finish()
      } else {
        controller.enqueue(new TextEncoder().encode(chunk))
      }
    },
    cancel: finish,
  }, { highWaterMark: 0 })
  const result = measureTurn({
    url: "https://offline.invalid",
    headers: {},
    now: () => time++,
    async fetcher(url, init) {
      requests.push(`${init.method ?? "GET"} ${new URL(url).pathname}`)
      if (url.endsWith("/events")) return new Response(body)
      // The receipt arrives after settlement. It must not move the SSE marks.
      await closed
      return Response.json({ turn: { id } })
    },
  })
  return { result, requests }
}

test("live reader skips replay, handles fragmented frames and times text independently of POST", async () => {
  const { result, requests } = synthetic([
    ": heartbeat\n\n" + event("assistant", "") + "eve",
    event("assistant", "o").slice(3),
    event("assistant", "ok"),
    event("settled"),
  ])
  expect(await result).toEqual({ connectMs: 3, postMs: 5, firstTextMs: 2, lastTextToSettledMs: 1, settledMs: 4 })
  expect(requests).toEqual(["GET /events", "POST /messages"])
})

test("Unicode separators in assistant text stay inside the JSON field", async () => {
  const { result } = synthetic([event("assistant", "a\u2028b\u2029c"), event("settled")])
  expect((await result).firstTextMs).toBe(1)
})

test("no fabricated first text or settlement, and no cross-turn samples", async () => {
  await expect(synthetic([event("settled")]).result).rejects.toThrow("without assistant text")
  await expect(synthetic([event("assistant", "o")]).result).rejects.toThrow("before settled")
  await expect(synthetic([event("error")]).result).rejects.toThrow("SSE error")
  await expect(synthetic([event("assistant", "ok") + event("settled")], "other").result).rejects.toThrow("IDs differ")
})

test("turns default to one; repeats require an explicit key and bounded decimal count", () => {
  expect(turnCount(undefined)).toBe(1)
  expect(turnCount("100", "isolated")).toBe(100)
  expect(() => turnCount("2")).toThrow("isolated")
  for (const value of ["0", "-1", "101", "2.5", "1e2", ""]) {
    expect(() => turnCount(value, "isolated")).toThrow("BENCH_TURNS")
  }
})

test("preserves the harness percentile convention and reports sample count", () => {
  expect(stats(Array.from({ length: 200 }, (_, i) => 199 - i))).toEqual({
    n: 200, min: 0, p50: 100, p95: 190, p99: 198, max: 199,
  })
})
