import { expect, test } from "bun:test"

const broker = await import("../src/provider-channel/broker" as string) as {
  brokerModel: string
  eligibleBroker(env: object, settings: object): boolean
  brokerAdmission(request: object, ctx: object, env: object): Promise<Response>
  brokerAccess(env: object, key: string): Promise<unknown>
}
const { brokerKey } = await import("../src/provider-channel/broker-key" as string) as {
  brokerKey(agent: object, id: string, execution: string): string
}
const agent = { tenantID: "tenant", agentID: "first" }
const id = "resp_" + "a".repeat(64)
const execution = "12345678-1234-1234-1234-123456789012"
const key = brokerKey(agent, id, execution)
const model = "gpt-6-luna"
const grant = { agent, id: "grant", mode: "agent", hash: "mock" }
const proof = { token: "mock", revision: 1, scope: { model, conversationID: key, expiresAt: 4e12 } }
const job = {
  grant, execution, record: { id, status: "in_progress" }, broker: proof, model: broker.brokerModel, submitted: true,
}
const enabled = { PROVIDER_CHANNEL_MODES: "brokered-agent" }

function fixture(fault = "") {
  const trace: string[] = []
  const settings = { model: "openai/" + model, workspaceRepo: "", onboarding: { providerRevision: fault === "revision" ? 2 : 1 } }
  const env = { ...enabled, SETTINGS: { getByName: () => ({
    async fetch(url: string) {
      const check = url.endsWith("/check")
      trace.push(check ? "grant" : "settings")
      return Response.json(check ? { ...grant, id: fault === "grant" ? "other" : grant.id } : settings)
    },
  }) } }
  let count = 7
  const ctx = { id: { name: "provider-job:" + id }, storage: {
    async get(name: string) {
      trace.push(name)
      if (name === "broker-calls") return count
      if (name === "cancel") return fault === "cancel"
      if (fault === "stop" && trace.includes("broker-calls")) return { ...job, stop: "cancelled" }
      return job
    },
    async put(name: string, value: number) {
      trace.push(`${name}:${value}`)
      if (fault === "write") throw new Error("storage failed")
      count = value
    },
  } }
  return { trace, admit: (consume: boolean, admission?: string) => broker.brokerAdmission({ json: async () => ({ key, consume, admission }) }, ctx, env) }
}

test("broker probes share the cap; only consumption writes the independent counter", async () => {
  const { trace, admit } = fixture()
  const reads = ["provider-job", "grant", "settings", "broker-calls", "provider-job", "cancel"]
  const probe = await admit(false)
  expect(probe.headers.get("cache-control")).toBe("no-store")
  expect(await probe.json()).toEqual(proof)
  expect((await admit(true)).status).toBe(200)
  expect((await admit(false)).status).toBe(403)
  expect(trace).toEqual([...reads, ...reads, "broker-calls:8", ...reads])
})

test("an explicit recheck confirms the last slot without charging twice", async () => {
  const { trace, admit } = fixture()
  expect((await admit(false, "consume")).status).toBe(200)
  expect((await admit(true, "recheck")).status).toBe(200)
  expect((await admit(false, "check")).status).toBe(403)
  expect((await admit(true, "unknown")).status).toBe(403)
  expect(trace.filter(step => step.startsWith("broker-calls:"))).toEqual(["broker-calls:8"])
})

test("authorization precedes fresh reads and a failed write never returns proof", async () => {
  for (const fault of ["grant", "revision", "stop", "cancel"]) {
    const { trace, admit } = fixture(fault)
    expect((await admit(true)).status).toBe(403)
    expect(trace.at(-1)).toBe(fault === "grant" ? "grant" : fault === "revision" ? "settings" : "cancel")
  }
  await expect(fixture("write").admit(true)).rejects.toThrow("storage failed")
})

test("broker skips later reads and private key parsing on early refusal", async () => {
  const settings = { model: "other", get workspaceRepo() { throw new Error("unexpected read") } }
  expect(broker.eligibleBroker(enabled, settings)).toBe(false)
  await expect(broker.brokerAccess(enabled, "bad")).rejects.toThrow("Isolated provider unavailable")
  await expect(broker.brokerAccess({ ...enabled, SETTINGS: {} }, "bad")).rejects.toThrow("Missing private conversation")
})
