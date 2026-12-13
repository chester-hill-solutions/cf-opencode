import { expect, it, vi } from "vitest"
import { AgentProviderStore } from "../../src/agent-provider-store"
import { sha256Hex } from "../../src/control-auth"
import type { Env } from "../../src/env"
import type { ObjectiveExecution } from "../../src/objective-execution"
import type { AgentRef } from "../../src/tenancy"
import { agentSettingsName } from "../../src/vault"
import { browser } from "./agent-switch"

type Owner = Parameters<typeof browser>[1] & AgentRef
const order = { goal: "Check six plus seven", acceptanceCriteria: "Answer 13", constraints: "No tools" }
const initial = { schemaVersion: 1, expectedRevision: 0, workOrder: order, spendCeilingUSD: 0.266, unresolvedDecisions: [] }
const submit = { schemaVersion: 1, expectedRevision: 1, profile: "one-response-v1" }
const key = "synthetic-accountable-owner-key"

async function setup(base: Env, owner: Owner) {
  const env: Env = { ...base, PROVIDER_CHANNEL_MODES: "model" }
  const settings = env.SETTINGS.getByName(agentSettingsName(owner))
  const edit = (input: object) => settings.fetch("https://settings/put", { method: "POST", body: JSON.stringify(input) })
  const creds = new AgentProviderStore(settings, owner, env.VAULT_MASTER_KEY)
  await creds.save(await creds.load(), "openai", { id: "cred_fixture", integrationID: "openai", active: true,
    label: "Fixture", value: { type: "key", key } })
  expect((await edit({ model: "openai/gpt-6-luna", dailyBudgetUSD: 1 })).ok).toBe(true)
  const user = browser(env, owner)
  const view = await user.read()
  const path = "/api/objectives/" + crypto.randomUUID()
  return {
    call: (suffix = "", body?: object, method?: string) => user.call(view, path + suffix, body, method),
    usage: async () => (await user.call(view, "/api/usage")).json(), edit,
  }
}

function response() {
  return Response.json({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: "13" } }],
    usage: { prompt_tokens: 20, completion_tokens: 1, total_tokens: 21 } })
}

async function snapshot(response: Response, status = 200) {
  expect(response.status).toBe(status)
  const value = await response.json<{ execution: ObjectiveExecution; availability: string }>()
  expect(JSON.stringify(value)).not.toContain(key)
  return value
}

async function verifyReview(call: Awaited<ReturnType<typeof setup>>["call"], execution: ObjectiveExecution) {
  const { turnID, replySHA256 } = execution
  const review = { schemaVersion: 1, expectedRevision: 1, turnID, replySHA256, verdict: "accept", rationale: "Checked 6+7 myself." }
  expect((await call("/review", { ...review, replySHA256: "f".repeat(64) })).status).toBe(409)
  expect((await call("/review", { ...review, role: "owner" })).status).toBe(422)
  const decision = await snapshot(await call("/review", review))
  expect(decision.execution.review).toMatchObject(review)
  expect(await snapshot(await call("/review", review))).toEqual(decision)
  expect((await call("/review", { ...review, verdict: "refuse" })).status).toBe(409)
  const revised = await snapshot(await call("", { ...initial, expectedRevision: 1, workOrder: { ...order, goal: "Updated" } }, "PUT"))
  expect(revised.execution.current).toBe(false)
  expect(revised.execution.review).toEqual(decision.execution.review)
  expect((await call("/dispatch", { ...submit, expectedRevision: 2 })).status).toBe(409)
  expect((await call("/review", { ...review, expectedRevision: 2 })).status).toBe(409)
}

export function objectiveDispatchTests(environment: () => Env, login: () => Promise<Owner>) {
  it("rejects conflicting, injected and unaffordable requests before any effect or hold", async () => {
    const { call, edit, usage } = await setup(environment(), await login())
    const fake = vi.fn(async () => response())
    vi.stubGlobal("fetch", fake)
    try {
      await snapshot(await call("", { ...initial, unresolvedDecisions: ["Check?"] }, "PUT"), 201)
      expect((await call("/dispatch", submit)).status).toBe(409)
      await snapshot(await call("", { ...initial, expectedRevision: 1, spendCeilingUSD: 0.265 }, "PUT"))
      expect((await call("/dispatch", { ...submit, expectedRevision: 2 })).status).toBe(409)
      const third = { ...submit, expectedRevision: 3 }
      await snapshot(await call("", { ...initial, expectedRevision: 2 }, "PUT"))
      expect((await call("/dispatch", submit)).status).toBe(409)
      expect((await call("/dispatch", { ...third, workOrder: order })).status).toBe(422)
      expect((await edit({ dailyBudgetUSD: 0.1 })).ok).toBe(true)
      expect((await call("/dispatch", third)).status).toBe(429)
      expect((await snapshot(await call())).execution).toBeNull()
      expect(await usage()).toMatchObject({ costUSD: 0, reservedUSD: 0 })
      expect(fake).not.toHaveBeenCalled()
    } finally { vi.unstubAllGlobals() }
  })

  it("runs one private Work turn and independently reviews the exact text, retaining the decision on edits", async () => {
    const { call, usage } = await setup(environment(), await login())
    const fake = vi.fn(async (_request: Request) => response())
    vi.stubGlobal("fetch", fake)
    try {
      expect((await snapshot(await call("", initial, "PUT"), 201)).availability).toBe("ready")
      const submitted = await Promise.all([call("/dispatch", submit), call("/dispatch", submit)])
      for (const result of submitted) expect(result.status).toBe(200)
      const { execution } = await snapshot(await call())
      expect(execution).toMatchObject({ state: "completed", settlement: "settled", costUSD: 0.0000025,
        replySHA256: await sha256Hex("13"), current: true, review: null })
      expect(await (await call("/result")).json()).toMatchObject({ turnID: execution.turnID, reply: "13" })
      expect((await snapshot(await call("/dispatch", submit))).execution).toEqual(execution)
      expect(await usage()).toMatchObject({ costUSD: execution.costUSD, reservedUSD: 0 })
      await verifyReview(call, execution)
      expect(fake).toHaveBeenCalledTimes(1)
      const outbound = fake.mock.calls[0]?.[0]
      if (!outbound) throw new Error("Missing provider request")
      expect(outbound.url).toBe("https://api.openai.com/v1/chat/completions")
      const sent = await outbound.text()
      expect(sent).toContain(order.acceptanceCriteria)
      expect(sent).not.toContain('"tools"')
    } finally { vi.unstubAllGlobals() }
  })
}
