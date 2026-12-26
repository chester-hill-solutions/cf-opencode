import { describe, expect, test } from "bun:test"
import { HttpClient, isEdgeNotReady, isPreRequestConnectionError } from "./http"
import { FakeWebhook } from "./test-fakes"

const encoder = new TextEncoder()

function jsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, { status })
}

async function withServer<T>(
  handler: (request: Request) => Response | Promise<Response>,
  run: (baseUrl: string) => Promise<T>,
): Promise<T> {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler })
  try {
    return await run(`http://127.0.0.1:${server.port}`)
  } finally {
    server.stop(true)
  }
}

describe("HTTP client retry and bounded timeouts", () => {
  test("retries only pre-request edge 404 1042 and records bounded backoff", async () => {
    const hits = new Map<string, number>()
    let authorization = ""
    await withServer(request => {
      const url = new URL(request.url)
      const count = (hits.get(url.pathname) ?? 0) + 1
      hits.set(url.pathname, count)
      if (url.pathname === "/ok") {
        authorization = request.headers.get("authorization") ?? ""
        return jsonResponse({ ok: true, code: "ready" })
      }
      if (url.pathname === "/edge") {
        return count < 3 ? new Response("error code: 1042", { status: 404 }) : jsonResponse({ ok: true })
      }
      if (url.pathname === "/server-error") return jsonResponse({ code: "boom" }, 500)
      if (url.pathname === "/slow") {
        return new Promise<Response>(resolve => setTimeout(() => resolve(jsonResponse({ ok: true })), 200))
      }
      return jsonResponse({ error: "missing" }, 404)
    }, async baseUrl => {
      const delays: number[] = []
      const client = new HttpClient({
        baseUrl,
        sleep: async ms => { delays.push(ms) },
        defaultRetry: { maxAttempts: 3, baseDelayMs: 10, maxDelayMs: 100 },
        defaultTimeoutMs: 500,
      })
      const ok = await client.get("/ok", { token: "synthetic-token-123" })
      expect(ok.status).toBe(200)
      expect(ok.ok).toBe(true)
      expect(ok.code).toBe("ready")
      expect(ok.attempts).toBe(1)
      expect(authorization).toBe("Bearer synthetic-token-123")

      const edge = await client.get("/edge")
      expect(edge.ok).toBe(true)
      expect(edge.attempts).toBe(3)
      expect(hits.get("/edge")).toBe(3)
      expect(delays).toEqual([10, 20])

      delays.length = 0
      const failed = await client.get("/server-error")
      expect(failed.status).toBe(500)
      expect(failed.ok).toBe(false)
      expect(failed.attempts).toBe(1)
      expect(delays).toEqual([])

      const slow = await client.get("/slow", { timeoutMs: 30 })
      expect(slow.ok).toBe(false)
      expect(slow.error).toBe("timeout")
      expect(slow.attempts).toBe(1)
      expect(hits.get("/slow")).toBe(1)
    })
  })

  test("classifies pre-request connection errors and never retries generic failures", async () => {
    const refused = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } })
    expect(isPreRequestConnectionError(refused)).toBe(true)
    expect(isPreRequestConnectionError(new TypeError("fetch failed"))).toBe(false)
    expect(isEdgeNotReady(404, "error code: 1042")).toBe(true)
    expect(isEdgeNotReady(404, '<title>Page not found</title><link rel="icon" href="https://workers.cloudflare.com/favicon.ico">')).toBe(true)
    expect(isEdgeNotReady(404, "not found")).toBe(false)
    expect(isEdgeNotReady(500, '<title>Page not found</title>workers.cloudflare.com/favicon.ico')).toBe(false)

    let calls = 0
    const flakyFetch = (async () => {
      calls += 1
      if (calls === 1) throw refused
      return jsonResponse({ ok: true })
    }) as unknown as typeof fetch
    const client = new HttpClient({
      baseUrl: "https://staging.example.test",
      fetchImpl: flakyFetch,
      sleep: async () => undefined,
      defaultRetry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 2 },
    })
    const retried = await client.get("/ok")
    expect(retried.ok).toBe(true)
    expect(retried.attempts).toBe(2)
    expect(calls).toBe(2)

    let genericCalls = 0
    const genericFetch = (async () => {
      genericCalls += 1
      throw new TypeError("fetch failed")
    }) as unknown as typeof fetch
    const genericClient = new HttpClient({
      baseUrl: "https://staging.example.test",
      fetchImpl: genericFetch,
      sleep: async () => undefined,
      defaultRetry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 2 },
    })
    const generic = await genericClient.get("/ok")
    expect(generic.ok).toBe(false)
    expect(generic.error).toBe("network")
    expect(generic.attempts).toBe(1)
    expect(genericCalls).toBe(1)

    let edgeCalls = 0
    const edgeFetch = (async () => {
      edgeCalls += 1
      return new Response("error code: 1042", { status: 404 })
    }) as unknown as typeof fetch
    const edgeClient = new HttpClient({
      baseUrl: "https://staging.example.test",
      fetchImpl: edgeFetch,
      sleep: async () => undefined,
      defaultRetry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 2 },
    })
    const edge = await edgeClient.get("/ok")
    expect(edge.error).toBe("edge_not_ready")
    expect(edge.attempts).toBe(2)
    expect(edgeCalls).toBe(2)

    const invalid = await genericClient.get("https://other.example.test/steal")
    expect(invalid.error).toBe("invalid_url")
    expect(invalid.attempts).toBe(0)
  })

  test("delivers signed fake webhook requests and does not retry 401", async () => {
    const webhook = new FakeWebhook()
    await withServer(async request => {
      const payload = await request.json().catch(() => undefined)
      return webhook.receive(request, payload)
    }, async baseUrl => {
      const client = new HttpClient({ baseUrl, sleep: async () => undefined })
      const unsigned = await client.post("/webhook", { type: "review" })
      expect(unsigned.status).toBe(401)
      expect(unsigned.attempts).toBe(1)
      const signed = await client.post("/webhook", { type: "review" }, {
        headers: { "x-g1q-signature": webhook.signature },
      })
      expect(signed.status).toBe(202)
      expect(webhook.deliveries).toHaveLength(2)
      expect(webhook.deliveries[0]?.signature).toBeNull()
      expect(webhook.deliveries[1]?.signature).toBe(webhook.signature)
    })
  })
})

describe("SSE client", () => {
  test("parses events with IDs and detects end of stream", async () => {
    await withServer(() => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("event: assistant\ndata: {\"text\":\"one\"}\n\n"))
        controller.enqueue(encoder.encode("id: 7\nevent: assistant\ndata: {\"text\":\"two\"}\n\n"))
        controller.close()
      },
    }), { headers: { "content-type": "text/event-stream" } }), async baseUrl => {
      const client = new HttpClient({ baseUrl, sseIdleTimeoutMs: 500 })
      const opened = await client.openSse({ path: "/events", token: "synthetic-read-token" })
      expect(opened.ok).toBe(true)
      const session = opened.session
      if (!session) throw new Error("missing session")
      try {
        const first = await session.readEvent()
        expect(first.kind).toBe("event")
        if (first.kind === "event") expect(first.event.data).toContain("one")
        const second = await session.readEvent()
        expect(second.kind).toBe("event")
        if (second.kind === "event") {
          expect(second.event.id).toBe("7")
          expect(second.event.data).toContain("two")
        }
        expect((await session.readEvent()).kind).toBe("end")
      } finally {
        await session.cancel()
      }
    })
  })

  test("times out idle reads and closes with terminal error frame on revocation", async () => {
    let idleController: ReadableStreamDefaultController<Uint8Array> | undefined
    let revokeController: ReadableStreamDefaultController<Uint8Array> | undefined
    await withServer(request => {
      const url = new URL(request.url)
      if (url.pathname === "/idle") {
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            idleController = controller
            controller.enqueue(encoder.encode(": connected\n\n"))
          },
        }), { headers: { "content-type": "text/event-stream" } })
      }
      if (url.pathname === "/revoke-stream") {
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            revokeController = controller
            controller.enqueue(encoder.encode(": connected\n\n"))
          },
        }), { headers: { "content-type": "text/event-stream" } })
      }
      if (url.pathname === "/revoke") {
        revokeController?.enqueue(encoder.encode(
          "event: error\ndata: {\"type\":\"error\",\"code\":\"api_key_revoked\",\"message\":\"revoked\"}\n\n",
        ))
        revokeController?.close()
        return jsonResponse({ ok: true })
      }
      return jsonResponse({ error: "missing" }, 404)
    }, async baseUrl => {
      const client = new HttpClient({ baseUrl, sseIdleTimeoutMs: 100, sseMaxDurationMs: 2_000 })
      const idle = await client.openSse({ path: "/idle" })
      const idleSession = idle.session
      if (!idleSession) throw new Error("missing idle session")
      try {
        expect((await idleSession.readEvent(30)).kind).toBe("timeout")
      } finally {
        await idleSession.cancel()
        idleController?.close()
      }
      const opened = await client.openSse({ path: "/revoke-stream" })
      const session = opened.session
      if (!session) throw new Error("missing revoke session")
      try {
        const started = Date.now()
        await client.post("/revoke", {})
        const read = await session.readUntil(event => event.data?.includes("api_key_revoked") === true, 1000)
        expect(read.matched).toBeDefined()
        expect(Date.now() - started).toBeLessThan(1000)
        expect((await session.readEvent(100)).kind).toBe("end")
      } finally {
        await session.cancel()
      }
    })
  })
})
