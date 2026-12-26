import { expect, it } from "vitest"
import { env, runInDurableObject, SELF } from "cloudflare:test"
import { ConversationStore } from "../src/state"
import { reservationRetirementKey } from "../src/settings-reservations"
import { defaultConversationKey, defaultTenantAuth } from "./helpers/tenant-api-key"
import { accountingPolicyStart } from "./helpers/accounting-policy"
import { driveConversationJobs } from "./helpers/conversation-jobs"
import { assistant, failed, fakeContainer, json, user, type Message } from "./helpers/retry-runtime"

const workspaceRepository = {
  schemaVersion: 1, bindingID: crypto.randomUUID(), repository: "https://github.com/example/deny-interrupt",
  baseBranch: "main", workingBranch: "task/deny-interrupt", status: "bound", baseCommit: "e".repeat(40),
} as const
const sessionID = "ses_retry"
const permission = { id: "perm-optional-read", sessionID, action: "shell", resources: ["optional-summary"] }
const goal = "Review the supplied summary"
const acceptanceCriteria = "Report missing evidence to the supervisor"
const guidance = "Use the supplied figures only; continue if the optional read is declined."
const feedback = "Use the supplied summary instead of the optional read."

function runtimeFixture() {
  const messages: Message[] = [user("u0", "start")]
  const counters = { prompts: 0, sent: [] as unknown[] }
  const replies: unknown[] = []
  const stops: string[] = []
  const transport = fakeContainer({
    beforePrompt: messages.slice(), afterPrompt: () => messages, counters,
    onPrompt() {
      const prompt = counters.sent.at(-1) as { id?: string; text: string }
      messages.push(user(prompt.id ?? "u" + counters.prompts, prompt.text))
    },
  })
  const session = "/api/session/" + sessionID
  const handle = async (request: Request) => {
    const path = new URL(request.url).pathname
    if (path === "/start") return json({ ...accountingPolicyStart, workspaceRepository })
    if (path === session + "/permission") return json({ data: replies.length ? [] : [permission] })
    if (path === session + "/permission/" + permission.id) return json({ data: permission })
    if (path === session + "/permission/" + permission.id + "/reply" && request.method === "POST") {
      replies.push(await request.json())
      return new Response(null, { status: 204 })
    }
    if (path.endsWith("/interrupt")) {
      stops.push(path)
      return json({ data: {} })
    }
    return undefined
  }
  return {
    messages, counters, replies, stops,
    transport: (port: number) => ({ async fetch(input: Request | string | URL, init?: RequestInit) {
      const request = input instanceof Request ? input : new Request(input, init)
      return await handle(request) ?? transport(port).fetch(request)
    } }),
  }
}

it("Work continues the original turn after acknowledged steering, denial with feedback and a runtime interruption", async () => {
  const key = defaultConversationKey("steer-deny-interrupt-continue")
  const stub = env.CONVERSATION.getByName(key)
  const settings = env.SETTINGS.getByName("tenant:default:agent:default")
  const headers = { ...await defaultTenantAuth(env), "content-type": "application/json" }
  const call = (path: string, body?: unknown) => SELF.fetch(`https://harness.test/api/conversations/${encodeURIComponent(key)}/${path}`, {
    method: body === undefined ? "GET" : "POST", headers, body: JSON.stringify(body),
  })
  const fixture = runtimeFixture()
  const { messages, counters, replies, stops } = fixture
  const configured = await settings.fetch("https://settings/put", { method: "POST", body: JSON.stringify({ streaming: false }) })
  expect(configured.ok).toBe(true)
  await runInDurableObject(stub, async (instance, { storage }) => {
    await storage.put("state", { ...await new ConversationStore(storage).get(), workspaceRepository })
    instance.transport = fixture.transport
  })
  const state = () => runInDurableObject(stub, (_, { storage }) => new ConversationStore(storage).get())
  const observe = () => runInDurableObject(stub, async (instance, { storage }) => {
    await driveConversationJobs(instance, storage, ["turn:observe"])
  })
  const submit = await call("messages", { text: goal, workOrder: { acceptanceCriteria } })
  expect(submit.status).toBe(202)
  const { turn } = await submit.json() as { turn: { id: string } }
  const turnID = turn.id
  await runInDurableObject(stub, async (instance, { storage }) => {
    await driveConversationJobs(instance, storage, ["admission:retry"], { queued: true })
  })
  const { budgetReservation } = await state()
  if (!budgetReservation?.dispatched) throw Error("Missing original dispatch")
  const original = goal + "\n\nAcceptance criteria:\n" + acceptanceCriteria
  await observe()
  expect((await state()).pending[permission.id]).toBe(sessionID)
  const steer = await call("messages", { text: guidance, delivery: "steer" })
  expect(steer.status).toBe(200)
  expect(await steer.json()).toMatchObject({ outcome: "acknowledged" })
  const steeringID = (await state()).turnSteering?.messageID
  if (!steeringID) throw Error("Missing steering acknowledgement")
  expect(counters.sent).toMatchObject([{ text: original }, { id: steeringID, text: guidance, delivery: "steer" }])
  const denied = await call("questions/" + permission.id, { decision: "reject", message: feedback, turnID })
  expect(denied.status).toBe(204)
  expect(replies).toEqual([{ decision: "reject", message: feedback }])
  expect((await state()).pending).toEqual({})

  // The runtime stopped independently of the rejected operation. No user stop was sent.
  const interruption = { type: "session.step_interrupted", reason: "shutdown", message: "Step interrupted" }
  messages.push({ ...failed("a1", interruption.message), error: interruption, content: [{ type: "text", text: "Interrupted narration" }] })
  await observe()
  await runInDurableObject(stub, async (_, { storage }) => {
    const store = new ConversationStore(storage)
    const { turnRetry } = await store.get()
    expect(turnRetry).toMatchObject({ turnID, afterMessageID: "a1", attempts: 1 })
    if (!turnRetry) throw Error("Missing scheduled retry")
    await store.patch({ turnRetry: { ...turnRetry, nextAttemptAt: 0 } })
  })
  await observe()
  await observe()
  expect(await state()).toMatchObject({ turnID, sessionID, workspaceRepository, budgetReservation })
  expect(counters.sent[2]).toMatchObject({ text: expect.stringContaining("Continue the original task"), delivery: "queue", metadata: { aboiteau: { source: "retry" } } })
  expect(stops).toEqual([])
  messages.push({
    ...assistant("a2", "Missing evidence: receipts"),
    time: { created: Date.now() + 3, completed: Date.now() + 4 }, cost: 0.01,
  })
  await observe()
  await observe()
  const target = "turns/" + turnID
  expect(await (await call(target)).json()).toMatchObject({
    turn: { id: turnID, state: "completed", workOrder: { goal, acceptanceCriteria }, accounting: { state: "settled" } },
  })
  const answer = { available: true, reply: "Missing evidence: receipts" }
  expect(await (await call(target + "/reply")).json()).toMatchObject(answer)
  const settled = await state()
  expect(settled.budgetReservation).toBeUndefined()
  expect(settled.turnRetry).toBeUndefined()
  expect(counters.prompts).toBe(3)
  const rows = await runInDurableObject(settings, (_, { storage }) => storage.list({ prefix: "reservation-retired:" }))
  expect([...rows.keys()]).toEqual([reservationRetirementKey(stub.id.toString(), budgetReservation.reservationID)])
  expect(await (await settings.fetch("https://settings/usage/today")).json()).toMatchObject({ costUSD: 0.02, reservedUSD: 0 })

  const next = await call("messages", { text: "Review a separate item" })
  expect(next.status).toBe(200)
  const successor = (await state()).turnID
  if (!successor || successor === turnID) throw Error("Missing active successor")
  expect((await call(target + "/cancel", {})).status).toBe(409)
  expect(stops).toEqual([])
  expect((await state()).turnID).toBe(successor)
  expect((await call(`turns/${successor}/cancel`, {})).status).toBe(202)
  expect(stops).toEqual(["/api/session/ses_retry/interrupt"])
  expect(await (await call(target + "/reply")).json()).toMatchObject(answer)
  expect(counters.prompts).toBe(4)
  expect(replies).toHaveLength(1)
  const decisions = await runInDurableObject(stub, (_, { storage }) => storage.list({ prefix: "permissionDecision:" }))
  expect([...decisions.values()]).toMatchObject([{ turnID, sessionID, requestID: permission.id, decision: "deny", outcome: "sent", reasonCode: "operator_deny" }])
})