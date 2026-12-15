import { beforeEach, expect, it } from "vitest"
import { env, runInDurableObject, SELF } from "cloudflare:test"
import { ConversationStore } from "../src/state"
import { newTurn } from "../src/turns"
import { defaultConversationKey, defaultTenantAuth } from "./helpers/tenant-api-key"

const headers = { authorization: "" }
beforeEach(async () => { headers.authorization = (await defaultTenantAuth(env)).authorization })
const base = (key: string) => `https://harness.test/api/conversations/${encodeURIComponent(key)}`

async function readEvents(key: string, lastEventID: number): Promise<string> {
  const response = await SELF.fetch(`${base(key)}/events`, {
    headers: { ...headers, "last-event-id": String(lastEventID) },
  })
  expect(response.status).toBe(200)
  if (!response.body) throw new Error("event stream has no body")
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let result = ""
  try {
    while (!result.includes(": connected\n\n")) {
      const next = await reader.read()
      if (next.done) break
      result += decoder.decode(next.value, { stream: true })
    }
  } finally {
    await reader.cancel()
  }
  return result
}

it("reconnects Work reply and approval state after a Conversation DO abort", async () => {
  const key = defaultConversationKey("work-reply:restart")
  const stub = env.CONVERSATION.getByName(key)
  const turn = newTurn({ delivery: "queue", digest: "active-reply", state: "running" })

  const seededEvents = await runInDurableObject(stub, async (_instance, runtime) => {
    const store = new ConversationStore(runtime.storage)
    await store.patch({ phase: "running", sessionID: "ses_restart", turnID: turn.id })
    await store.beginTurn({ ...turn, sessionID: "ses_restart", startedAt: Date.now() }, { active: true })
    await store.rememberPermission("approval_restart", "ses_restart")
    const assistantSeq = await store.appendEvent({ type: "assistant", text: "First retained reply", turnID: turn.id })
    const approvalSeq = await store.appendEvent({ type: "permission", requestID: "approval_restart", action: "shell", resources: ["synthetic-command"], turnID: turn.id })
    return { assistantSeq, approvalSeq }
  })
  const firstCursor = seededEvents.approvalSeq

  const initialStream = await readEvents(key, 0)
  expect(initialStream).toContain(`id: ${seededEvents.assistantSeq}\nevent: assistant\ndata: {"type":"assistant","text":"First retained reply","turnID":"${turn.id}"}`)
  expect(initialStream).toContain(`id: ${seededEvents.approvalSeq}\nevent: permission\ndata: {"type":"permission","requestID":"approval_restart","action":"shell","resources":["synthetic-command"],"turnID":"${turn.id}"}`)

  const firstReply = await SELF.fetch(`${base(key)}/turns/${turn.id}/reply`, { headers })
  expect(firstReply.headers.get("x-aboiteau-reply-cursor")).toBe(String(firstCursor))
  expect(await firstReply.json()).toEqual({ available: true, reply: "First retained reply", replay: "retained" })

  await expect(runInDurableObject(stub, (_instance, runtime) => runtime.abort())).rejects.toThrow(/called abort/i)

  const afterAbortReply = await SELF.fetch(`${base(key)}/turns/${turn.id}/reply`, { headers })
  expect(afterAbortReply.headers.get("x-aboiteau-reply-cursor")).toBe(String(firstCursor))
  expect(await afterAbortReply.json()).toEqual({ available: true, reply: "First retained reply", replay: "retained" })

  const reopened = await SELF.fetch(base(key), { headers })
  expect(await reopened.json()).toMatchObject({
    phase: "running", sessionID: "ses_restart", turnID: turn.id,
    pending: { approval_restart: "ses_restart" },
  })
  const reopenedTurn = await SELF.fetch(`${base(key)}/turns/${turn.id}`, { headers })
  expect(await reopenedTurn.json()).toMatchObject({ turn: { id: turn.id, state: "running" } })

  const laterCursor = await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, runtime) => {
    const store = new ConversationStore(runtime.storage)
    const assistantSeq = await store.appendEvent({ type: "assistant", text: "Reply after reconnect", turnID: turn.id })
    const settledSeq = await store.appendEvent({ type: "settled", turnID: turn.id })
    await store.transitionTurn(turn.id, { state: "completed", finishedAt: Date.now() })
    return { assistantSeq, settledSeq }
  })
  expect(laterCursor.assistantSeq).toBe(firstCursor + 1)
  expect(laterCursor.settledSeq).toBe(laterCursor.assistantSeq + 1)
  const resumed = await readEvents(key, firstCursor)
  expect([...resumed.matchAll(/^id: (\d+)$/gm)].map((match) => Number(match[1]))).toEqual([
    laterCursor.assistantSeq, laterCursor.settledSeq,
  ])
  expect(resumed).toContain(`id: ${laterCursor.assistantSeq}\nevent: assistant\ndata: {"type":"assistant","text":"Reply after reconnect","turnID":"${turn.id}"}`)
  expect(resumed).toContain(`id: ${laterCursor.settledSeq}\nevent: settled\ndata: {"type":"settled","turnID":"${turn.id}"}`)
  expect(resumed).not.toContain(`id: ${firstCursor}\n`)

  const latestReply = await SELF.fetch(`${base(key)}/turns/${turn.id}/reply`, { headers })
  expect(latestReply.headers.get("x-aboiteau-reply-cursor")).toBe(String(laterCursor.settledSeq))
  expect(await latestReply.json()).toEqual({ available: true, reply: "Reply after reconnect", replay: "retained" })
  const finalTurn = await SELF.fetch(`${base(key)}/turns/${turn.id}`, { headers })
  expect(await finalTurn.json()).toMatchObject({ turn: { id: turn.id, state: "completed" } })
})
