import { env, runInDurableObject } from "cloudflare:test"
import { expect, it } from "vitest"
import { cancelAgent, observeAgent, startAgent } from "../src/provider-channel/agent"
import { ConversationStore } from "../src/state"
import { conversationKey } from "../src/tenancy"
import { newTurn } from "../src/turns"

function fixture() {
  const agent = { tenantID: "fixture", agentID: "primary" }
  const execution = crypto.randomUUID()
  const key = conversationKey(agent, "/provider-turn-" + execution)
  const grant = { agent, mode: "agent" as const, id: crypto.randomUUID(), alias: "fixture", hash: "fixture", createdAt: Date.now() }
  return { stub: env.CONVERSATION.getByName(key), task: { execution, grant, model: "fixture/test" } }
}

it("queues a real isolated conversation turn and replays the admission without dispatching another", async () => {
  const { stub, task } = fixture()
  const accepted = await startAgent(env, task, "One prompt", false)
  const turn = accepted.turn
  if (!turn) throw new Error("Expected an accepted turn")
  expect(await startAgent(env, task, "One prompt", true)).toEqual({ turn })
  expect(await startAgent(env, task, "A different prompt", true)).toEqual({ failed: 409 })
  const queue = await runInDurableObject(stub, async (_instance, runtime) => (await new ConversationStore(runtime.storage).get()).queue)
  expect(queue).toHaveLength(1)
  expect(queue?.[0]).toMatchObject({ idempotencyKey: task.execution, turnID: turn })
  expect(await observeAgent(env, { ...task, turn })).toEqual({ state: "pending" })
  await cancelAgent(env, { ...task, turn })
  expect(await observeAgent(env, { ...task, turn })).toEqual({ state: "cancelled" })
})

it("returns only the matching settled assistant reply from durable conversation history", async () => {
  const { stub, task } = fixture()
  const turn = await runInDurableObject(stub, async (_instance, runtime) => {
    const store = new ConversationStore(runtime.storage)
    const finishedAt = Date.now()
    const selected = { ...newTurn({ state: "completed", delivery: "queue", digest: "fixture", acceptedAt: finishedAt - 500 }), finishedAt }
    await store.beginTurn(selected)
    await store.appendEvent({ type: "assistant", turnID: selected.id, text: "selected" })
    const other = newTurn({ state: "running", delivery: "queue", digest: "second" })
    await store.beginTurn(other)
    await store.appendEvent({ type: "assistant", turnID: other.id, text: "unrelated" })
    return selected.id
  })
  expect(await observeAgent(env, { ...task, turn })).toEqual({ state: "completed", result: { content: "selected", finishReason: "stop" } })
})
