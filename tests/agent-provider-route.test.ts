import { expect, spyOn, test } from "bun:test"
import { baseBackend as backend } from "../src/blood/api-base"

type SettingsHandle = { fetch(input: string, init?: RequestInit): Promise<Response> }
type ProviderEnv = ReturnType<typeof mockEnv>
type Agent = typeof agent

// Load the Worker host without pulling Workers globals into Bun's type graph.
const { agentProviderRoute, liveAgentModels, liveModelHeader, providerRevisionHeader, saveWithLiveModel } =
  await import("../src/agent-provider-route" as string) as {
    agentProviderRoute(request: Request, env: ProviderEnv, agent: Agent, session: string): Promise<Response>
    liveAgentModels(env: ProviderEnv, agent: Agent, revision: number): Promise<string[]>
    saveWithLiveModel(env: ProviderEnv, agent: Agent, settings: SettingsHandle, update: object): Promise<Response>
    liveModelHeader: string
    providerRevisionHeader: string
  }

const agent = { tenantID: "t", agentID: "a" }

function mockEnv(fetch: SettingsHandle["fetch"]) {
  return { CONVERSATION: { getByName: () => ({ fetch }) } }
}

test("only syntactically valid connect paths consume a submission", async () => {
  const env = mockEnv(async () => { throw new Error("unexpected send") })
  for (const suffix of ["oauth/x/unknown", "key", "%ff", "key/"]) {
    const request = new Request(`https://mock/api/agent/integrations/a/connect/${suffix}`, {
      method: "POST", body: JSON.stringify({ key: "test", replace: null }),
    })
    const result = await agentProviderRoute(request, env, agent, "session")
    expect(request.bodyUsed).toBe(suffix === "key" || suffix === "oauth/x/unknown")
    expect(result.status).toBe(400)
    expect(await result.json()).toEqual({ error: "Unsupported provider request." })
  }
})

test("binds the original key after decoding identifiers and omits absent replacement on the wire", async () => {
  const env = mockEnv(async (_, init) => {
    expect(init?.body).toBe('{"operation":"key","integrationID":"a:b","key":"!~"}')
    return new Response("{}", { status: 201 })
  })
  const request = new Request("https://mock/api/agent/integrations/a%3Ab/connect/key", {
    method: "POST", body: '{"key":"!~"}',
  })
  const response = await agentProviderRoute(request, env, agent, "session")
  expect(response.status).toBe(201)
  expect(response.headers.get("cache-control")).toBe("private, no-store")
})

test("settings waits for the live catalogue and carries revision plus approved model", async () => {
  const calls: string[] = []
  const env = mockEnv(async (_, init) => {
    calls.push(String(init?.body))
    return Response.json({ models: [{ enabled: true, ref: "a/b" }, null] }, { headers: { [providerRevisionHeader]: "4" } })
  })
  const settings: SettingsHandle = { async fetch(_, init) {
    calls.push(init?.method ?? "GET")
    if (!init) return Response.json({ version: 3, model: "a/c" })
    const headers = new Headers(init.headers)
    expect(headers.get(providerRevisionHeader)).toBe("4")
    expect(headers.get(liveModelHeader)).toBe("a/b")
    return Response.json({})
  } }
  await saveWithLiveModel(env, agent, settings, { expectedVersion: 3, model: "a/b" })
  expect(calls).toEqual(["GET", '{"operation":"models"}', "PUT"])
})

test("revision mismatch skips JSON and live results preserve duplicates and order", async () => {
  const headers = { [providerRevisionHeader]: "3" }
  const bad = mockEnv(async () => new Response("{", { headers }))
  expect(await liveAgentModels(bad, agent, 4)).toEqual([])
  const models = ["a/b", "a/c", "a/b"].map(ref => ({ ref, enabled: true }))
  const env = mockEnv(async () => Response.json({ models: [{ enabled: false }, ...models] }, { headers }))
  expect(await liveAgentModels(env, agent, 3)).toEqual(["a/b", "a/c", "a/b"])
})

test("session digest stays in the host, including hex encoding", async () => {
  const hex = spyOn(backend, "bytesToHex")
  try {
    const env = mockEnv(async (_, init) => {
      expect(init?.body).toBe('{"operation":"models","owner":"3f3af1ecebbd1410ab417ec0d27bbfcb5d340e177ae159b59fc8626c2dfd9175","refresh":false}')
      return Response.json({})
    })
    await agentProviderRoute(new Request("https://mock/api/agent/models"), env, agent, "session")
    expect(hex).not.toHaveBeenCalled()
  } finally {
    hex.mockRestore()
  }
})
