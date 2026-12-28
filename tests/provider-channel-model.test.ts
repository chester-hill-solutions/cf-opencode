import { channelHoldPricing } from "../src/provider-channel/pricing"
import { expect, spyOn, test } from "bun:test"
import { wasm } from "../src/blood/runtime"
import { channelModelBackend as backend } from "../src/blood/api-channel-model"

const agent = { tenantID: "tenant-1", agentID: "agent-1" }
const secret = 'synthetic-"credential'
const hold = { conversationID: "provider-job", reservationID: "job", date: "2026-01-01" }
const charge = { input: 5, output: 1, costUSD: 0.000001 }
const { infer, reserveModel, settleModel, modelReservationUSD } = await import("../src/provider-channel/model" as string) as {
  infer(env: object, ref: typeof agent & { beforeSend?: () => Promise<boolean> }, id: string, input: object): Promise<object>
  reserveModel(env: object, ref: typeof agent, execution: string): Promise<typeof hold | number>
  settleModel(env: object, ref: typeof agent, reservation: typeof hold, amounts?: typeof charge): Promise<void>
  modelReservationUSD: number
}
const { AgentProviderStore } = await import("../src/agent-provider-store" as string) as {
  AgentProviderStore: { prototype: { load(): Promise<object> } }
}

function settings(fetch: (url: string, init: { body: string }) => Promise<Response>) {
  return { SETTINGS: { getByName: () => ({
    fetch: (url: string, init: { body: string }) => url === "https://settings/get"
      ? Response.json({ dailyBudgetUSD: 0 })
      : fetch(url, init),
  }) } }
}

test("model billing matches JS binary64 at context and cache boundaries", () => {
  expect(modelReservationUSD).toBe(0.266)
  for (const input of [0, 1, 99, 272000, 272001, 1045904, 1050000]) {
    for (const output of [0, 1, 4096]) {
      const cached = Math.floor(input / 3)
      const written = Math.floor(input / 5)
      const prompt = (input - cached - written) * 0.10 + cached * 0.01 + written * 0.125
      const usd = (input > 272000 ? prompt * 2 + output * 0.75 : prompt + output * 0.50) / 1_000_000
      expect(backend.channelModelCost(input, output, input + output, cached, written))
        .toBe(input + output > 1050000 ? -1 : usd)
    }
  }
})

test("proxy keeps original rejection status, checks authority before fetch and filters secret echoes", async () => {
  const order: string[] = []
  const load = spyOn(AgentProviderStore.prototype, "load").mockImplementation(async () => {
    order.push("vault")
    return { managed: ["openai"], credentials: [{ active: true, integrationID: "openai", value: { type: "key", key: secret } }] }
  })
  const env = settings(async () => { throw new Error("unexpected ledger") })
  const send = (allow = true) => infer(env, { ...agent, beforeSend: async () => {
    order.push("authority")
    return allow
  } }, "job", {})
  const usage = { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 }
  const tool = { id: "a_b", type: "function", function: { name: "call-1", arguments: "private-arguments" } }
  const message = { role: "assistant", content: "private-content", tool_calls: [tool] }
  const reply = (fields: object = {}, amounts: object = {}) => Response.json({
    choices: [{ finish_reason: "stop", message: { ...message, ...fields } }], usage: { ...usage, ...amounts }, ignored: secret,
  })
  let response = reply()
  const plan = spyOn(backend, "channelModelPlan")
  const host: { fetch(request: Request): Promise<Response> } = globalThis
  const outbound = spyOn(host, "fetch").mockImplementation(async () => {
    order.push("fetch")
    return response
  })
  try {
    expect(await send(false)).toEqual({ outcome: "rejected" })
    expect(order).toEqual(["vault", "authority"])
    expect(await send()).toEqual({ outcome: "reported", charge,
      result: { finishReason: "stop", content: message.content, toolCalls: [tool], usage } })
    expect(order.slice(2)).toEqual(["vault", "authority", "fetch"])
    for (const invalid of [
      reply({ content: secret }), reply({ tool_calls: [{ ...tool, function: { name: "f", arguments: secret } }] }),
      reply({ role: "user" }), reply({ tool_calls: [] }), reply({ tool_calls: [{ ...tool, id: "x".repeat(129) }] }),
      reply({ tool_calls: [{ ...tool, id: "x!" }] }), reply({}, { total_tokens: 7 }),
      reply({}, { prompt_tokens_details: { cached_tokens: 4, cache_write_tokens: 2 } }),
      reply({}, { prompt_tokens_details: { cached_tokens: null } }), new Response("bad"),
    ]) {
      response = invalid
      expect(await send()).toEqual({ outcome: "unknown" })
    }
    for (const status of [400, 401, 403, 404, 408, 422, 429, 500, 502]) {
      response = new Response(null, { status })
      expect(await send()).toEqual({ outcome: [408, 500, 502].includes(status) ? "unknown" : "rejected" })
    }
    expect(JSON.stringify(plan.mock.calls)).not.toMatch(/private-|synthetic-|call-1/)
  } finally {
    outbound.mockRestore()
    load.mockRestore()
    plan.mockRestore()
  }
})

test("reservation status and acknowledgement gate usage before release", async () => {
  const effects: unknown[] = []
  let response = () => Response.json({ ok: true, ...hold })
  const env = settings(async (url, init) => {
    effects.push([new URL(url).pathname, JSON.parse(init.body)])
    return response()
  })
  expect(await reserveModel(env, agent, "job")).toEqual(hold)
  await settleModel(env, agent, hold, charge)
  expect(effects).toEqual([
    ["/usage/reserve", { conversationID: hold.conversationID, reservationID: "job", costUSD: 0.266, pricing: channelHoldPricing("broker-call") }],
    ["/usage", { conversationID: hold.conversationID, date: hold.date, ...charge, sourceID: "job", sessionID: "job" }],
    ["/usage/release", hold],
  ])
  response = () => new Response("bad", { status: 429 })
  expect(await reserveModel(env, agent, "job")).toBe(429)
  response = () => Response.json({ ok: true, ...hold, reservationID: "other" })
  await expect(reserveModel(env, agent, "job")).rejects.toThrow("Reservation unavailable")
  response = () => Response.json({ ok: false })
  effects.length = 0
  await expect(settleModel(env, agent, hold, charge)).rejects.toThrow("Usage write unavailable")
  expect(effects).toHaveLength(1)
  await expect(settleModel(env, agent, hold)).rejects.toThrow("Release unavailable")
  expect(effects.slice(1)).toEqual([["/usage/release", hold]])
})

test("completion projection validates every choice, preserves own undefined and strips nested extras", () => {
  const usage = { prompt_tokens: -0, completion_tokens: 1, total_tokens: 1 }
  const message = { role: "assistant", content: "\ud800", tool_calls: undefined }
  const choice = { finish_reason: "stop", message }
  const project = (choices: unknown[], details?: unknown) => backend.channelModelProjection({
    choices, usage: { ...usage, prompt_tokens_details: details },
  })
  for (const finish_reason of ["stop", "length", "tool_calls", "content_filter"] as const) {
    const result = project([{ finish_reason, message }], null)?.result
    expect(result).toStrictEqual({ content: "\ud800", finishReason: finish_reason, toolCalls: undefined, usage })
    expect(Object.keys(result ?? {})).toEqual(["content", "finishReason", "toolCalls", "usage"])
    expect(Object.is(result?.usage?.prompt_tokens, -0)).toBe(true)
  }
  const tool = { id: "case_id", type: "function", function: { name: "test", arguments: "{}", ignored: secret }, ignored: secret }
  const withTools = (tool_calls: unknown) => ({ ...choice, message: { ...message, content: null, tool_calls } })
  expect(project([withTools([tool])], { cached_tokens: undefined })?.result).toStrictEqual({
    content: null, finishReason: "stop", toolCalls: [{ id: "case_id", type: "function", function: { name: "test", arguments: "{}" } }], usage,
  })
  expect(project([choice, choice])?.facts.choices).toBe(2)
  for (const extra of [
    null, {}, { ...choice, finish_reason: secret }, { ...choice, message: { role: "assistant" } },
    { ...choice, message: { ...message, role: null } }, withTools(null), withTools({}), withTools([null]),
    withTools([{ ...tool, type: 1 }]), withTools([{ ...tool, id: false }]),
    withTools([{ ...tool, function: { name: "f", arguments: {} } }]),
  ]) expect(project([choice, extra])).toBeNull()
  for (const details of [[], false, { cached_tokens: null }, { cache_write_tokens: "0" }]) {
    expect(project([choice], details)).toBeNull()
  }
  expect(project([])).toBeNull()
  expect(project([choice], { cached_tokens: Infinity })).toBeNull()
  expect(backend.channelModelProjection({ choices: [choice], usage: { ...usage, total_tokens: NaN } })).toBeNull()
  expect(backend.channelModelProjection({ choices: [choice], usage: { ...usage, total_tokens: "1" } })).toBeNull()
})

test("completion data never enters reusable Wasm memory", () => {
  const marker = "private_probe_8e169cd24e"
  const tool = { id: marker, type: "function", function: { name: marker, arguments: marker } }
  const message = { role: "assistant", content: marker, tool_calls: [tool] }
  const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
  for (const finish_reason of ["stop", marker]) {
    backend.channelModelProjection({ choices: [{ finish_reason, message }], usage, [marker]: marker })
    expect(Buffer.from(wasm.memory.buffer).includes(marker)).toBe(false)
  }
})
