import { env, evictDurableObject, runInDurableObject, SELF } from "cloudflare:test"
import { expect, it } from "vitest"
import { ConversationStore } from "../src/state"
import { conversationKey } from "../src/tenancy"
import { input, localName, sessionRequest } from "../tests/fixtures/fetch-session"
import { issueTestTenantKey, tenantKeyScope } from "./helpers/tenant-api-key"

it("Worker Fetch: authenticated queued receipt and scheduled intent survive actor eviction", async () => {
  const body = { ...input, replaceQueue: true }
  const scopes = await Promise.all(["default", "second"].map(async tenant => {
    const key = conversationKey({ tenantID: tenant, agentID: "default" }, localName)
    const stub = env.CONVERSATION.getByName(key)
    const token = await issueTestTenantKey(env, tenantKeyScope(tenant), ["conversations:submit", "conversations:read"])
    return { tenant, stub, token }
  }))
  const ids = new Set<string>()
  for (const { tenant, stub, token } of scopes) {
    const send = (action: string, credential = token) => SELF.fetch(sessionRequest(tenant, credential, action, { body }))
    const other = scopes.find(scope => scope.tenant !== tenant)
    if (!other) throw new Error("Missing peer")
    const response = await send("messages")
    expect(response.status).toBe(202)
    const { turn, queue } = await response.json<{ turn: { id: string }; queue: { id: string } }>()
    ids.add(turn.id)
    const snapshot = () => runInDurableObject(stub, async (_, state) => {
      const saved = await new ConversationStore(state.storage).get()
      const jobs = state.storage.sql.exec("SELECT id, time FROM cf_agents_jobs WHERE id = 'admission:retry'").toArray()
      return { jobs, turns: saved.turns, queue: saved.queue, hold: saved.budgetReservation }
    })
    const committed = await snapshot()
    expect(committed.jobs).toHaveLength(1)
    expect(committed.turns).toMatchObject([{ id: turn.id, state: "queued" }])
    expect(committed.queue).toMatchObject([{ id: queue.id, turnID: turn.id }])
    expect(committed.hold).toBeUndefined()
    await evictDurableObject(stub)
    expect([403, 404]).toContain((await send("messages/replay", other.token)).status)
    for (const path of ["messages/replay", "messages"]) {
      const replay = await send(path)
      expect(await replay.json()).toMatchObject({ replayed: true, turn: { id: turn.id } })
    }
    expect(await snapshot()).toEqual(committed)
  }
  expect(ids.size).toBe(2)
})
