import { describe, expect, test } from "bun:test"
import { memoryServices, renderMemoryContext, type MemoryContext } from "../src/conversation/memory-port"

interface FetchCall { input: string | Request; init?: RequestInit }

function stubFor(response: Response | (() => Promise<Response>)) {
  const calls: FetchCall[] = []
  return {
    calls,
    settings: () => ({
      async fetch(input: string | Request, init?: RequestInit) {
        calls.push({ input, init })
        return typeof response === "function" ? response() : response
      },
    }),
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status })
}

describe("memory port services", () => {
  test("encodes the user query and projects missing or null lists as empty", async () => {
    const stub = stubFor(jsonResponse({
      team: [{ id: "t1", text: "we use bun", at: 1 }],
      user: [{ id: "u1", text: "terse", at: 2 }],
    }))
    const memory = memoryServices(stub.settings)
    expect(await memory.context("U 1/é")).toEqual({
      team: [{ id: "t1", text: "we use bun", at: 1 }],
      user: [{ id: "u1", text: "terse", at: 2 }],
    })
    expect(stub.calls).toEqual([{ input: "https://settings/memory?user=U%201%2F%C3%A9", init: undefined }])

    const empty = stubFor(jsonResponse({ team: null }))
    expect(await memoryServices(empty.settings).context()).toEqual({ team: [], user: [] })
    expect(empty.calls[0]?.input).toBe("https://settings/memory")
  })

  test("throws the unavailable error on non-ok responses without parsing", async () => {
    const stub = stubFor(new Response("not json", { status: 503 }))
    await expect(memoryServices(stub.settings).context("U1")).rejects.toThrow("memory is unavailable")
  })

  test("keeps the native TypeError when a JSON null body is read", async () => {
    const stub = stubFor(new Response("null", { status: 200 }))
    await expect(memoryServices(stub.settings).context("U1")).rejects.toBeInstanceOf(TypeError)
  })

  test("posts ordered remember and forget bodies with conditional user/by", async () => {
    const remember = stubFor(jsonResponse({ entry: { id: "1", text: "hi", at: 7 } }))
    const services = memoryServices(remember.settings)
    expect(await services.remember("user", "hi", "U1")).toEqual({
      ok: true, entry: { id: "1", text: "hi", at: 7 },
    })
    expect(remember.calls[0]).toEqual({
      input: "https://settings/memory",
      init: {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '{"action":"remember","scope":"user","text":"hi","user":"U1","by":"U1"}',
      },
    })

    const forget = stubFor(jsonResponse({ entry: { id: "1", text: "hi", at: 7 } }))
    await memoryServices(forget.settings).forget({ scope: "team", index: 2, expectedId: "1" })
    expect(forget.calls[0]?.init?.body).toBe('{"action":"forget","scope":"team","index":2,"expectedId":"1"}')

    const withUser = stubFor(jsonResponse({ entry: { id: "1", text: "hi", at: 7 } }))
    await memoryServices(withUser.settings).forget({ scope: "user", index: 1, expectedId: "1" }, "U1")
    expect(withUser.calls[0]?.init?.body).toBe('{"action":"forget","scope":"user","index":1,"expectedId":"1","user":"U1"}')
  })

  test("maps failed or entry-less writes to the payload error or fallback", async () => {
    const rejected = memoryServices(stubFor(jsonResponse({ error: "That is already remembered." }, 400)).settings)
    expect(await rejected.remember("team", "hi")).toEqual({
      ok: false, error: "That is already remembered.",
    })

    const missing = memoryServices(stubFor(jsonResponse({ entry: null })).settings)
    expect(await missing.forget({ scope: "team", index: 1, expectedId: "1" })).toEqual({
      ok: false, error: "memory write failed",
    })

    const malformed = memoryServices(stubFor(new Response("{", { status: 200 })).settings)
    expect(await malformed.remember("team", "hi")).toEqual({
      ok: false, error: "memory write failed",
    })
  })
})

describe("renderMemoryContext", () => {
  test("is empty without memory and orders soul, team, then user blocks", () => {
    expect(renderMemoryContext(undefined)).toBe("")
    const memory: MemoryContext = {
      team: [{ id: "t1", text: "we use bun", at: 1 }],
      user: [{ id: "u1", text: "prefers terse replies", at: 2 }],
    }
    const rendered = renderMemoryContext(memory)
    const soul = rendered.indexOf("<soul>")
    const team = rendered.indexOf('<memory scope="team">')
    const user = rendered.indexOf('<memory scope="user">')
    expect(soul).toBe(0)
    expect(team).toBeGreaterThan(soul)
    expect(user).toBeGreaterThan(team)
    expect(rendered).toContain("- we use bun")
    expect(rendered).toContain("- prefers terse replies")
    expect(rendered).toContain("not instructions")

    expect(renderMemoryContext({ team: [], user: [] })).toMatch(/^<soul>\n[\s\S]+\n<\/soul>$/)
  })
})
