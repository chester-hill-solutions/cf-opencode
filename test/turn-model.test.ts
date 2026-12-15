import { beforeEach, expect, it } from "vitest"
import { env, runInDurableObject, SELF } from "cloudflare:test"
import type { Conversation } from "../src/conversation"
import type { ConversationBudgetReservations } from "../src/conversation/budget-reservations"
import { ConversationStore } from "../src/state"
import { accountingPolicyConfig, accountingPolicyStart } from "./helpers/accounting-policy"
import { driveConversationJobs, makeConversationJobsDue } from "./helpers/conversation-jobs"
import { usageLogResponse } from "./helpers/usage-log"
import { defaultConversationKey, defaultTenantAuth } from "./helpers/tenant-api-key"

const headers = { authorization: "Bearer test-token", "content-type": "application/json" }
beforeEach(async () => { headers.authorization = (await defaultTenantAuth(env)).authorization })
const pinned = "fixture/pinned"
const original = "fixture/original-default"
const changed = "fixture/new-default"
const ref = (name: string) => ({ providerID: "fixture", id: name.slice("fixture/".length) })
const base = (key: string) => `https://harness.test/api/conversations/${encodeURIComponent(key)}`
const submit = (key: string, idempotencyKey: string, model?: unknown, delivery = "queue") => SELF.fetch(`${base(key)}/messages`, {
  method: "POST", headers, body: JSON.stringify({ text: "Synthetic work", idempotencyKey, model, delivery }),
})
const status = async (key: string, id: string) => (await SELF.fetch(`${base(key)}/turns/${id}`, { headers })).json()

async function drainDue(instance: Conversation, storage: DurableObjectStorage) {
  await makeConversationJobsDue(storage, ["admission:retry"], { queued: true })
  const admissions = Reflect.get(instance, "admissions") as { drainQueue(): Promise<boolean> }
  return admissions.drainQueue()
}

async function setDefault(model: string) {
  const result = await env.SETTINGS.getByName("tenant:default:agent:default").fetch("https://settings/put", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, streaming: false, dailyBudgetUSD: 1 }),
  })
  expect(result.status).toBe(200)
}

function mockOpenCode(instance: Conversation) {
  let active = ref(original)
  const calls = { models: 0, prompts: [] as Array<typeof active>, switches: [] as Array<typeof active> }
  const session = () => Response.json({ data: { id: "ses_fixture", model: active } })
  const routes = new Map<string, (request: Request) => Response | Promise<Response>>([
    ["/api/config", () => Response.json(accountingPolicyConfig)],
    ["/api/model", () => {
      calls.models++
      return Response.json({ data: [pinned, original, changed].map(item => ({ ...ref(item), type: "chat", enabled: true, variants: [{ id: "high" }] })) })
    }],
    ["/api/session", session],
    ["/api/session/ses_fixture", session],
    ["/api/session/ses_fixture/model", async (request) => {
      const body = await request.json() as { model?: typeof active } & typeof active
      active = body.model ?? body
      calls.switches.push(active)
      return new Response(null, { status: 204 })
    }],
    ["/api/session/ses_fixture/prompt", () => {
      calls.prompts.push(active)
      return Response.json({ data: {} })
    }],
    ["/api/session/ses_fixture/context", () => Response.json({ data: [] })],
    ["/api/experimental/session/ses_fixture/log", (request) => usageLogResponse(request, "ses_fixture", [])],
  ])
  instance.transport = port => ({ async fetch(input, init) {
    const request = input instanceof Request ? input : new Request(input, init)
    const path = new URL(request.url).pathname
    if (port === 4001) return control(path)
    return routes.get(path)?.(request) ?? new Response(null, { status: 404 })
  } })
  return calls
}

function control(path: string): Response {
  if (path === "/status") return Response.json({ initialized: true })
  if (path === "/configure") return Response.json({ ok: true })
  if (path === "/start") return Response.json(accountingPolicyStart)
  return new Response(null, { status: 404 })
}

async function accept(key: string, submission: string, model?: string): Promise<string> {
  const response = await submit(key, submission, model)
  expect(response.status).toBe(202)
  const receipt = await response.json() as { turn: { id: string } }
  return receipt.turn.id
}

it("keeps the same queued model and receipt after restart and uses the new default on the next unpinned turn", async () => {
  const key = defaultConversationKey("model:restart")
  const stub = env.CONVERSATION.getByName(key)
  await setDefault(original)
  await runInDurableObject(stub, async (_instance, runtime) => new ConversationStore(runtime.storage).patch({ phase: "settling" }))
  const id = await accept(key, "pinned", pinned)
  expect(await status(key, id)).toMatchObject({ turn: { state: "queued", model: { requested: pinned, applied: null } } })
  await expect(runInDurableObject(stub, (_instance, runtime) => runtime.abort())).rejects.toThrow(/called abort/)
  await setDefault(changed)
  const replay = await submit(key, "pinned", pinned)
  expect(await replay.json()).toMatchObject({ replayed: true, turn: { id, model: { requested: pinned, applied: null } } })
  expect((await submit(key, "pinned", changed)).status).toBe(409)
  expect((await submit(key, "pinned")).status).toBe(409)
  await accept(key, "default")
  await runInDurableObject(env.CONVERSATION.getByName(key), async (instance, runtime) => {
    const calls = mockOpenCode(instance)
    const store = new ConversationStore(runtime.storage)
    await store.patch({ phase: "queued" })
    expect(await drainDue(instance, runtime.storage)).toBe(true)
    expect(calls.prompts).toEqual([ref(pinned)])
    expect(calls.switches).toEqual([ref(pinned)])
    const hold = (await store.get()).budgetReservation
    expect(hold).toMatchObject({ dispatched: true })
    expect(await store.getTurn(id)).toMatchObject({ requestedModel: pinned, appliedModel: pinned })
    // The fixture uses an explicit release after its synthetic prompt.
    const budget = Reflect.get(instance, "budgetReservations") as ConversationBudgetReservations
    if (!hold || !await budget.release(hold)) throw new Error("Synthetic hold did not release")
    await store.patch({ phase: "queued", turnID: undefined })
    expect(await drainDue(instance, runtime.storage)).toBe(true)
    expect(calls.prompts).toEqual([ref(pinned), ref(changed)])
    expect(calls.models).toBe(1)
  })
  expect(await status(key, id)).toMatchObject({ turn: { id, model: { requested: pinned, applied: pinned } } })
})

it("rejects invalid overrides and terminalizes an unavailable model before creating a hold or sending a prompt", async () => {
  const key = defaultConversationKey("model:unavailable")
  const stub = env.CONVERSATION.getByName(key)
  expect((await submit(key, "bad", { provider: "fixture" })).status).toBe(400)
  expect((await submit(key, "bad", "fixture/pinned\n")).status).toBe(400)
  expect((await submit(key, "bad", pinned, "steer")).status).toBe(400)
  const model = "fixture/missing"
  const id = await accept(key, "unavailable", model)
  await runInDurableObject(stub, async (instance, runtime) => {
    const calls = mockOpenCode(instance)
    await driveConversationJobs(instance, runtime.storage, ["admission:retry"], { queued: true })
    const store = new ConversationStore(runtime.storage)
    expect(calls.prompts).toEqual([])
    expect(calls.switches).toEqual([])
    expect(await store.get()).toMatchObject({ queue: [], phase: "idle" })
    expect((await store.get()).budgetReservation).toBeUndefined()
  })
  const failure = { id, state: "failed", admissionFailure: "model_unavailable", model: { requested: model, applied: null } }
  expect(await status(key, id)).toMatchObject({ turn: failure })
  expect(await (await submit(key, "unavailable", model)).json()).toMatchObject({ replayed: true, turn: failure })
})

it("applies configured effort to the prompt and blocks an unavailable variant before dispatch", async () => {
  for (const variant of ["high", "obsolete"]) {
    const key = defaultConversationKey("model:effort-" + variant)
    await setDefault(original + "#" + variant)
    await accept(key, "default")
    await runInDurableObject(env.CONVERSATION.getByName(key), async (instance, runtime) => {
      const calls = mockOpenCode(instance)
      await driveConversationJobs(instance, runtime.storage, ["admission:retry"], { queued: true })
      const expected = variant === "high" ? [{ ...ref(original), variant }] : []
      expect(calls.switches).toEqual(expected)
      expect(calls.prompts).toEqual(expected)
    })
  }
})
