import { env, runInDurableObject } from "cloudflare:test"
import { describe, expect, it } from "vitest"
import { forgetCandidates, listCandidates, rememberCandidate, updateCandidates } from "../src/recent-request-index"
import { conversationKey } from "../src/tenancy"
import { TURN_KEY_WINDOW_MS } from "../src/turn-policy"
import { keyFingerprint } from "../src/turn-receipts"
import { agentSettingsName } from "../src/vault"

const creator = keyFingerprint("creator")
const peer = keyFingerprint("peer")
const fingerprint = keyFingerprint("private-idempotency-key")
const empty = { candidates: [], limited: false }

function fixture() {
  const agent = { tenantID: "tenant", agentID: crypto.randomUUID() }
  const name = agentSettingsName(agent)
  const conversation = conversationKey(agent, "chat")
  const stub = () => env.SETTINGS.getByName("recent:" + name)
  const read = () => listCandidates(env, agent, creator)
  const remember = (value = fingerprint) => rememberCandidate(env, agent, creator, conversation, value)
  const snapshot = () => runInDurableObject(stub(), async (_, { storage }) => ({
    alarm: await storage.getAlarm(),
    rows: storage.sql.exec("SELECT * FROM recent_request ORDER BY id DESC").toArray(),
  }))
  return { agent, conversation, name, stub, read, remember, snapshot }
}

describe("private creator index", () => {
  it("survives restart, stores only opaque locators and never refreshes a replay", async () => {
    const { agent, conversation, read, remember, snapshot, stub } = fixture()
    expect(await read()).toEqual(empty)
    const start = Date.now()
    await Promise.all([remember(), remember()])
    const first = await snapshot()
    expect(first.rows).toEqual([{ id: 1, creator, conversation, fingerprint, expires: first.alarm }])
    expect(first.alarm).toBeGreaterThanOrEqual(start + TURN_KEY_WINDOW_MS)
    expect(first.alarm).toBeLessThanOrEqual(Date.now() + TURN_KEY_WINDOW_MS)
    expect(await listCandidates(env, agent, peer)).toEqual(empty)
    expect(await listCandidates(env, { ...agent, tenantID: "other" }, creator)).toEqual(empty)
    expect(await listCandidates(env, { ...agent, agentID: "other" }, creator)).toEqual(empty)
    await expect(runInDurableObject(stub(), (_, state) => state.abort())).rejects.toThrow(/abort/i)
    await remember()
    expect(await snapshot()).toEqual(first)
    expect(await read()).toEqual({ candidates: [{ conversation, fingerprint }], limited: false })
  })

  it("keeps 60 newest hints per creator, independent of the registry and traffic for others", async () => {
    const { agent, conversation, read, remember, snapshot } = fixture()
    await rememberCandidate(env, agent, peer, conversation, fingerprint)
    const keys = Array.from({ length: 63 }, (_, i) => keyFingerprint(String(i)))
    for (const value of keys.slice(0, 60)) await remember(value)
    expect((await read()).limited).toBe(false)
    for (const value of keys.slice(60)) await remember(value)
    const before = await snapshot()
    await remember(keys[3])
    expect(await snapshot()).toEqual(before)
    expect(before.rows).toHaveLength(62)
    expect(await read()).toEqual({
      candidates: keys.slice(-60).reverse().map(value => ({ conversation, fingerprint: value })), limited: true,
    })
    expect(await listCandidates(env, agent, peer)).toEqual({ candidates: [{ conversation, fingerprint }], limited: false })
  })

  it("excludes expired rows before cleanup and schedules the next idle purge", async () => {
    const { agent, conversation, remember, snapshot, stub, read } = fixture()
    await remember()
    await rememberCandidate(env, agent, peer, conversation, fingerprint)
    await runInDurableObject(stub(), (_, { storage }) => {
      storage.sql.exec("UPDATE recent_request SET expires=? WHERE creator=?", Date.now(), creator)
    })
    expect(await read()).toEqual(empty)
    expect((await snapshot()).rows).toHaveLength(2)
    await runInDurableObject(stub(), instance => instance.alarm())
    const next = await snapshot()
    expect(next.rows).toEqual([{ id: 2, creator: peer, conversation, fingerprint, expires: next.alarm }])
    await runInDurableObject(stub(), (instance, { storage }) => {
      storage.sql.exec("UPDATE recent_request SET expires=?", Date.now())
      return instance.alarm()
    })
    expect(await snapshot()).toEqual({ rows: [], alarm: null })
  })

  it("purges all creators for only the deleted conversation, including the final alarm", async () => {
    const { agent, conversation, read, remember, snapshot } = fixture()
    const other = conversationKey(agent, "another")
    await remember()
    await rememberCandidate(env, agent, peer, conversation, fingerprint)
    await rememberCandidate(env, agent, creator, other, fingerprint)
    await forgetCandidates(env, conversation)
    expect(await read()).toEqual({ candidates: [{ conversation: other, fingerprint }], limited: false })
    expect(await listCandidates(env, agent, peer)).toEqual(empty)
    await forgetCandidates(env, other)
    expect(await snapshot()).toEqual({ rows: [], alarm: null })
  })

  it("rolls back the SQL locators and alarm together on storage failure", async () => {
    const { remember, conversation, stub, snapshot } = fixture()
    await remember()
    const before = await snapshot()
    await runInDurableObject(stub(), async (_, { storage }) => {
      const failing: Pick<DurableObjectStorage, "sql" | "transaction"> = {
        sql: storage.sql,
        transaction: change => storage.transaction(async txn => {
          await change(txn)
          throw new Error("simulated storage failure")
        }),
      }
      await expect(updateCandidates(failing, { action: "forget", conversation })).rejects.toThrow("simulated storage failure")
    })
    expect(await snapshot()).toEqual(before)
  })

  it("rejects forged scope, raw identifiers and provider, Slack or ordinary Settings calls", async () => {
    const { agent, conversation, name, stub, read, remember } = fixture()
    await expect(remember("private-idempotency-key")).rejects.toThrow()
    await expect(listCandidates(env, agent, "creator")).rejects.toThrow()
    await expect(rememberCandidate(env, agent, creator, conversation + "/", fingerprint)).rejects.toThrow()
    await expect(rememberCandidate(env, agent, creator, conversationKey({ ...agent, tenantID: "other" }, "chat"), fingerprint)).rejects.toThrow()
    const request = { method: "POST", body: JSON.stringify({ action: "list", creator }) }
    const url = "https://settings/recent-request-index"
    expect((await env.SETTINGS.getByName(name).fetch(url, request)).ok).toBe(false)
    expect((await stub().fetch(url, { ...request, body: JSON.stringify({ action: "list", creator, cursor: "forged" }) })).status).toBe(400)
    for (const route of ["/internal/provider-job", "/slack/intake", "/put", "/get"]) {
      expect((await stub().fetch("https://settings" + route, request)).status).toBe(403)
    }
    expect(await read()).toEqual(empty)
  })
})
