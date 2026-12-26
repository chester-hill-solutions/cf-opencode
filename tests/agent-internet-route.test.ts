import { expect, test } from "bun:test"

// Keep the Worker types out of Bun's DOM-only test graph.
const { updateInternetBounds, operatorInternetRoute } = await import("../src/agent-internet-route" as string) as {
  updateInternetBounds(request: Request, ctx: object, current: object): Promise<Response>
  operatorInternetRoute(request: Request, env: object, db: object, agent: object): Promise<Response>
}
const name = "tenant:acme:agent:dev"
const url = "https://settings/agent-internet"
const off = { mode: "off", hosts: [] }
const current = { version: 7, internetBounds: off, internet: { mode: "on", hosts: [] }, secret: "private" }
const put = (body: string) => new Request(url, { method: "PUT", body })
const ctx = { id: { name }, storage: { async put() { throw new Error("unexpected write") } } }

test("scope and method precede JSON, malformed private JSON still rejects", async () => {
  const request = new Request(url, { method: "POST", body: "{" })
  expect((await updateInternetBounds(request, { id: {} }, current)).status).toBe(403)
  expect((await updateInternetBounds(request, ctx, current)).status).toBe(405)
  expect(request.bodyUsed).toBe(false)
  await expect(updateInternetBounds(put("{"), ctx, current)).rejects.toThrow()
})

test("shape and safe version checks precede policy validation", async () => {
  for (const expectedVersion of [null, "7", 7.000000000000001, 2 ** 53, -(2 ** 53), {}, "\ud800"]) {
    const result = await updateInternetBounds(put(JSON.stringify({ expectedVersion, other: null })), ctx, current)
    expect(result.status).toBe(400)
    expect(await result.text()).toBe('{"error":"Send internetBounds and expectedVersion."}')
  }
  for (const [expectedVersion, status, error] of [
    [-1, 409, "Settings changed."], [7, 400, "Choose an Internet mode and its hostname rules."],
  ] as const) {
    const result = await updateInternetBounds(put(JSON.stringify({ expectedVersion, other: null })), ctx, current)
    expect(result.status).toBe(status)
    expect(await result.text()).toBe(JSON.stringify({ error }))
  }
})

test("GET and unchanged PUT retain public field order, reversed stored keys save once", async () => {
  const update = () => put(JSON.stringify({ expectedVersion: 7, internetBounds: off }))
  for (const request of [new Request(url), update()]) {
    const result = await updateInternetBounds(request, ctx, current)
    expect(result.headers.get("cache-control")).toBe("no-store")
    expect(await result.text()).toBe(JSON.stringify({ version: 7, internetBounds: off, internet: current.internet }))
  }
  const writes: unknown[] = []
  const storage = { async put(...args: unknown[]) { writes.push(args) } }
  const reversed = { ...current, internetBounds: { hosts: [], mode: "off" } }
  const result = await updateInternetBounds(update(), { ...ctx, storage }, reversed)
  expect(writes).toEqual([["settings", { ...current, version: 8, updatedAt: expect.any(Number) }]])
  expect(await result.text()).toBe(JSON.stringify({ version: 8, internetBounds: off, internet: current.internet }))
  await expect(updateInternetBounds(update(), ctx, reversed)).rejects.toThrow("unexpected write")
})

test("operator checks tenancy and binding before reading and forwards truthy JS JSON verbatim after normalization", async () => {
  const agent = { tenantID: "acme", agentID: "dev" }
  const calls: unknown[] = []
  const db = { prepare: () => ({ bind: () => ({ first: async () => ({}) }) }) }
  const env = { SETTINGS: { getByName(key: string) {
    calls.push(key)
    return { async fetch(...args: unknown[]) { calls.push(args); return new Response(null, { status: 204 }) } }
  } } }
  expect((await operatorInternetRoute(new Request(url, { method: "POST" }), env, {}, agent)).status).toBe(405)
  const request = put("true")
  expect((await operatorInternetRoute(request, env, {}, {})).status).toBe(404)
  expect((await operatorInternetRoute(request, {}, db, agent)).status).toBe(503)
  expect(request.bodyUsed).toBe(false)
  expect(calls).toEqual([])
  await operatorInternetRoute(new Request(url), env, db, agent)
  expect(calls).toEqual([name, [url]])
  for (const raw of ["false", "null", '""', "0", "{", " ".repeat(16384) + "1"]) {
    calls.length = 0
    const response = await operatorInternetRoute(put(raw), env, db, agent)
    expect(response.status).toBe(400)
    expect(await response.text()).toBe('{"error":"Expected a bounded JSON object."}')
    expect(calls).toEqual([name])
  }
  for (const raw of ["true", "1e999", "[]", '"\\ud800"', " ".repeat(16383) + "1"]) {
    calls.length = 0
    expect((await operatorInternetRoute(put(raw), env, db, agent)).status).toBe(204)
    expect(calls).toEqual([name, [url, { method: "PUT", body: JSON.stringify(JSON.parse(raw)) }]])
  }
})

test("invalid shapes skip settings reads and a changed PUT reads the version after copying settings", async () => {
  const reads: string[] = []
  const settings = {
    get version() { reads.push("version"); return Number.MAX_SAFE_INTEGER },
    get internetBounds() { reads.push("bounds"); return undefined },
  }
  const storage = { async put() { reads.push("put") } }
  await updateInternetBounds(put("null"), ctx, settings)
  expect(reads).toEqual([])
  const request = put(JSON.stringify({ expectedVersion: Number.MAX_SAFE_INTEGER, internetBounds: off }))
  const response = await updateInternetBounds(request, { ...ctx, storage }, settings)
  expect(reads).toEqual(["version", "bounds", "version", "bounds", "version", "put"])
  expect(await response.text()).toBe(JSON.stringify({ version: 2 ** 53, internetBounds: off }))
})
