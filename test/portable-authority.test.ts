import { createHash } from "node:crypto"
import { env, runInDurableObject, SELF } from "cloudflare:test"
import { afterEach, beforeAll, expect, it, vi } from "vitest"
import { inspectRetained } from "../bench/hybrid/authority/reader"
import type { Conversation } from "../src/conversation"
import type { ControlReceipt } from "../src/conversation/control-receipts"
import { ConversationStore } from "../src/state"
import { newTurn, TURN_KEY_WINDOW_MS, TURN_RETENTION_COUNT, TURN_RETENTION_MS } from "../src/turns"
import { accountingPolicyConfig, accountingPolicyStart } from "./helpers/accounting-policy"
import { defaultConversationKey, defaultTenantAuth } from "./helpers/tenant-api-key"

const conversation = defaultConversationKey("causal-work")
let authHeader = ""
beforeAll(async () => { authHeader = (await defaultTenantAuth(env)).authorization })
const first = { text: "synthetic request", delivery: "queue", idempotencyKey: "initial" }
const later = { text: "synthetic guidance", delivery: "steer", idempotencyKey: "revision" }
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const steerKey = "controlReceipt:" + hash(later.idempotencyKey)
const submitKey = "submissionReceipt:" + hash(first.idempotencyKey)
const object = () => env.CONVERSATION.getByName(conversation)

function send(body: typeof first, replay = false, authorized = true) {
  return SELF.fetch("https://harness.test/api/conversations/" + encodeURIComponent(conversation) + "/messages" + (replay ? "/replay" : ""), {
    method: "POST", body: JSON.stringify(body),
    headers: { "content-type": "application/json", ...(authorized ? { authorization: authHeader } : {}) },
  })
}

function fixtureSDK(instance: Conversation, prompts: string[]) {
  instance.transport = port => ({ async fetch(input, init) {
    const path = new URL(new Request(input, init).url).pathname
    if (port === 4001 && path === "/status") return Response.json({ initialized: true })
    if (port === 4001 && path === "/start") return Response.json(accountingPolicyStart)
    if (port === 4001 && path === "/configure") return Response.json({ ok: true })
    if (path === "/api/config") return Response.json(accountingPolicyConfig)
    if (path.endsWith("/prompt")) {
      prompts.push(path)
      return Response.json({ data: {} })
    }
    return Response.json({ data: [] })
  } })
}

const hold = { reservationID: "fixture", date: new Date().toISOString().slice(0, 10), dispatched: true }

// Exercise actual HTTP admission and steering. Dispatch and completion of
// the original request are state fixtures, not observations of model work.
async function admit(prompts: string[]) {
  await runInDurableObject(object(), async (instance, { storage }) => {
    fixtureSDK(instance, prompts)
    await new ConversationStore(storage).patch({ phase: "running", sessionID: "ses_busy", budgetReservation: hold })
  })
  const response = await send(first)
  expect(response.status).toBe(202)
  const { turn } = await response.json<{ turn: { id: string; state: string } }>()
  expect(turn.state).toBe("queued")
  await runInDurableObject(object(), async (_instance, { storage }) => {
    const store = new ConversationStore(storage)
    const startedAt = Date.now()
    await store.transitionTurn(turn.id, { state: "running", startedAt, sessionID: "ses_work", reservationID: hold.reservationID })
    await store.patch({ turnID: turn.id, sessionID: "ses_work", queue: [], runStartedAt: startedAt })
  })
  const control = await send(later)
  expect(control.status).toBe(200)
  expect(await control.json()).toMatchObject({ turnID: turn.id, outcome: "acknowledged", consumed: null })
  expect(prompts).toEqual(["/api/session/ses_work/prompt"])
  return turn.id
}

async function rollover(turnID: string, at: number) {
  return runInDurableObject(object(), async (_instance, { storage }) => {
    const store = new ConversationStore(storage)
    const row = await storage.get<ControlReceipt>(steerKey)
    if (!row) throw new Error("Control receipt missing")
    await store.transitionTurn(turnID, { state: "completed", finishedAt: Date.now() })
    await store.patch({ phase: "idle", turnID: undefined, sessionID: undefined, budgetReservation: undefined, runStartedAt: undefined })
    vi.spyOn(Date, "now").mockReturnValue(at)
    for (let index = 0; index <= TURN_RETENTION_COUNT; index++) {
      const other = newTurn({ delivery: "queue", state: "completed", digest: hash(index).slice(0, 32) })
      expect((await store.beginTurn(other, { key: "other-" + index })).kind).toBe("created")
    }
    expect(await store.getTurn(turnID)).toBeUndefined()
    expect((await store.get()).turnKeys?.[first.idempotencyKey]).toBeUndefined()
    return { generation: row.generation, commitment: hash([await storage.get(submitKey), row]) }
  })
}

afterEach(() => { vi.restoreAllMocks() })

it("links the retained steer after actor restart and detail rollover without inventing human authority", async () => {
  const prompts: string[] = []
  const turnID = await admit(prompts)
  const now = Date.now()
  const at = now + TURN_RETENTION_MS + 1000
  const { generation, commitment } = await rollover(turnID, at)
  await expect(runInDurableObject(object(), (_instance, state) => state.abort())).rejects.toThrow(/called abort/i)
  const selected = { generation, commitment, turnID, intentDigest: hash([null, "queue", first.text]).slice(0, 32), steerDigest: hash([later.text, "steer", false]) }
  const before = await runInDurableObject(object(), async (instance, { storage }) => {
    fixtureSDK(instance, prompts)
    expect(Date.now()).toBe(at)
    const submission = await storage.get<{ acceptedAt: number }>(submitKey)
    if (!submission) throw new Error("Missing original submission")
    expect(at - submission.acceptedAt).toBeGreaterThan(TURN_RETENTION_MS)
    expect(at - submission.acceptedAt).toBeLessThan(TURN_KEY_WINDOW_MS)
    const control = await storage.get<ControlReceipt>(steerKey)
    if (!control) throw new Error("Missing steering record")
    expect(inspectRetained({ submission, control }, selected)).toMatchObject({
      turn: "completed", steer: "acknowledged", sameTurn: true, consumed: "unknown", usage: "unknown",
      director: "unknown", authorizer: "unknown", executor: "unknown", acceptor: "unknown", authorizedNow: false,
    })
    const other = { ...control, target: { ...control.target, turnID: "another" } }
    expect(() => inspectRetained({ submission, control: other }, selected)).toThrow("Different turn")
    expect(() => inspectRetained({ submission, control: { ...control, director: "invented" } }, selected)).toThrow("invalid")
    expect(() => inspectRetained({ submission, control }, { ...selected, generation: crypto.randomUUID() })).toThrow("Different operation")
    for (const target of [{ ...control.target, sessionID: "ses_other" }, { ...control.target, reservationID: "other" }]) {
      expect(() => inspectRetained({ submission, control: { ...control, target } }, selected)).toThrow("commitment")
    }
    expect(() => inspectRetained({ submission, control: undefined }, selected)).toThrow("invalid")
    const report = inspectRetained({ submission, control }, selected)
    for (const value of [turnID, generation, first.text, later.text, commitment, selected.intentDigest, selected.steerDigest]) {
      expect(JSON.stringify(report).includes(value)).toBe(false)
    }
    return storage.list()
  })
  expect((await send(first, true, false)).status).toBe(401)
  expect((await send({ ...first, text: "changed" }, true)).status).toBe(409)
  expect(await (await send(first, true)).json()).toMatchObject({ replayed: true, turn: { id: turnID } })
  expect(await (await send(later)).json()).toMatchObject({ replayed: true, turnID, consumed: null })
  expect(prompts).toHaveLength(1)
  await runInDurableObject(object(), async (_instance, { storage }) => {
    expect(await storage.list()).toEqual(before)
  })
  vi.spyOn(Date, "now").mockReturnValue(now + TURN_KEY_WINDOW_MS + 1000)
  expect((await send(first, true)).status).toBe(410)
  expect((await send(later, true)).status).toBe(410)
  expect(prompts).toHaveLength(1)
}, 20_000)
