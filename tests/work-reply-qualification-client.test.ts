import { describe, expect, test } from "bun:test"
import assert from "node:assert/strict"
import { createQualificationClient } from "../scripts/work-reply-qualification/client"
import { WORK_REPLY_QUALIFICATION_ORIGIN, WORK_REPLY_QUALIFICATION_PATH } from "../scripts/work-reply-qualification/route"

describe("qualification client", () => {
  test("keeps API and fixture credentials on their dedicated paths", async () => {
    const calls: Array<{ url: URL; init: RequestInit }> = []
    const client = createQualificationClient("api-secret", "fixture-secret", async (url, init) => {
      calls.push({ url, init })
      return Response.json({ cursor: 17 })
    })

    await client.api("/api/models")
    await client.fixture("inspect", { turnID: "turn" })
    const [apiCall, fixtureCall] = calls
    assert(apiCall && fixtureCall, "expected an API call and a fixture call")
    expect(apiCall.url.href).toBe(`${WORK_REPLY_QUALIFICATION_ORIGIN}/api/models`)
    expect(apiCall.init.headers).toMatchObject({ authorization: "Bearer api-secret", "user-agent": "Codex Work Reply Rehearsal/1.0" })
    expect(fixtureCall.url.pathname).toBe(`${WORK_REPLY_QUALIFICATION_PATH}inspect`)
    expect(fixtureCall.init.headers).toMatchObject({ authorization: "Bearer fixture-secret" })
    expect(apiCall.init.redirect).toBe("error")
    expect(() => client.api("//attacker.example/api/models")).toThrow()
    expect(() => client.api("/api/../private")).toThrow()
  })

  test("handles HTML errors and 204 without leaking response bodies", async () => {
    const client = createQualificationClient("api-secret", "fixture-secret", async () =>
      new Response("sensitive upstream html", { status: 500, headers: { "content-type": "text/html" } }))
    const failed = await client.api("/api/models")
    expect(failed).toEqual({ status: 500, data: {}, cursor: null })

    const empty = createQualificationClient("api-secret", "fixture-secret", async () =>
      new Response(null, { status: 204 }))
    expect(await empty.api("/api/models")).toEqual({ status: 204, data: {}, cursor: null })
  })

  test("prefers a valid snapshot response cursor header and falls back to fixture body cursor", async () => {
    let calls = 0
    const client = createQualificationClient("api-secret", "fixture-secret", async () => {
      calls++
      return Response.json({ cursor: 17 }, { headers: { "x-aboiteau-reply-cursor": calls === 1 ? "23" : "99" } })
    })

    expect((await client.api("/api/work/snapshot")).cursor).toBe(23)
    expect((await client.fixture("inspect", { turnID: "turn" })).cursor).toBe(17)
  })
})
