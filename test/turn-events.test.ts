import { describe, expect, it } from "vitest"
import { env, runInDurableObject } from "cloudflare:test"
import { ConversationStore, TURN_REPLY_PREFIX } from "../src/state"
import { formatSse, WORK_REPLY_CURSOR_HEADER } from "../src/events"
import { turnReplyReceipt, turnStatusReceipt } from "../src/conversation/turn-replies"
import { newTurn } from "../src/turns"

/**
 * R1-4b: replayable frames name the turn that produced them, and turn status
 * reports output availability from the retained log rather than promising a
 * replay it cannot serve.
 */

describe("turn-correlated frames", () => {
  it("serialises turnID into the SSE payload", () => {
    const frame = formatSse({ type: "assistant", text: "hello", turnID: "turn_1" }, 7)
    expect(frame).toContain("id: 7")
    expect(frame).toContain('"turnID":"turn_1"')
    expect(formatSse({ type: "settled" })).not.toContain("turnID")
  })

  it("stamps the active turn when an event is delivered", async () => {
    const stub = env.CONVERSATION.getByName("turn-events:deliver")
    const result = await runInDurableObject(stub, async (instance, runtime) => {
      await runtime.storage.put("state", { phase: "running", sessionID: "ses_e", turnID: "turn_active" })
      const deliver = (event: Parameters<typeof formatSse>[0]) =>
        (instance as unknown as { deliver(event: unknown): Promise<void> }).deliver(event)
      await deliver({ type: "assistant", text: "hello" })
      return new ConversationStore(runtime.storage).eventsAfter(0)
    })

    expect(result).toHaveLength(1)
    expect(result[0]?.event).toEqual({ type: "assistant", text: "hello", turnID: "turn_active" })
  })
})

async function expectUnavailable(store: ConversationStore, id: string, replay: "none" | "expired", cursor: number) {
  const status = await turnStatusReceipt(store, id)
  const { turn } = await status.json<{ turn: { output: unknown } }>()
  const output = { available: false, replay }
  expect(turn.output).toEqual(output)
  expect(turn).not.toHaveProperty("failureReason")
  expect(JSON.stringify(turn)).not.toContain("private-detail")
  const reply = await turnReplyReceipt(store, id)
  expect(reply.headers.get(WORK_REPLY_CURSOR_HEADER)).toBe(String(cursor))
  expect(reply.headers.get("cache-control")).toBe("no-store")
  expect(await reply.json()).toEqual({ ...output, reply: "" })
}

describe("turn output availability", () => {
  it("reports a malformed stored reply as expired while preserving the safe failure reason", async () => {
    const stub = env.CONVERSATION.getByName("turn-events:malformed-reply")
    await runInDurableObject(stub, async (_instance, runtime) => {
      const store = new ConversationStore(runtime.storage)
      const turn = newTurn({ delivery: "queue", digest: "malformed", state: "failed" })
      await store.beginTurn({ ...turn, startedAt: 1, finishedAt: 2, failureReason: "execution_failed" })
      await runtime.storage.put(TURN_REPLY_PREFIX + turn.id, { text: "private-detail" })
      const output = { available: false, replay: "expired" }
      const status = await (await turnStatusReceipt(store, turn.id)).json()
      expect(status).toMatchObject({ turn: { output, failureReason: "execution_failed" } })
      expect(JSON.stringify(status)).not.toContain("private-detail")
      expect(await (await turnReplyReceipt(store, turn.id)).json()).toEqual({ ...output, reply: "" })
    })
  })

  it("does not infer an answer or a reason from legacy errors, permissions or malformed storage", async () => {
    const stub = env.CONVERSATION.getByName("turn-events:legacy")
    await runInDurableObject(stub, async (_instance, runtime) => {
      const store = new ConversationStore(runtime.storage)
      const legacy = { ...newTurn({ delivery: "queue", digest: "legacy", state: "failed" }), startedAt: 1, finishedAt: 2 }
      const invalid = { ...legacy, id: "turn_invalid", failureReason: "private-detail" }
      const refused = { ...legacy, id: "turn_refused", startedAt: undefined, admissionFailure: "session_start_retry_limit" }
      await runtime.storage.put("state", { phase: "idle", turns: [legacy, invalid, refused] })
      await store.appendEvent({ type: "permission", requestID: "private-detail", turnID: legacy.id })
      await store.appendEvent({ type: "error", message: "turn timed out", turnID: legacy.id })
      const cursor = await store.appendEvent({ type: "settled", turnID: legacy.id })
      await expectUnavailable(store, legacy.id, "expired", cursor)
      await expectUnavailable(store, invalid.id, "expired", cursor)
      await expectUnavailable(store, refused.id, "none", cursor)
    })
  })

  it("keeps the latest empty snapshot authoritative through rollover", async () => {
    const stub = env.CONVERSATION.getByName("turn-events:empty")
    await runInDurableObject(stub, async (_instance, runtime) => {
      const store = new ConversationStore(runtime.storage)
      const failed = newTurn({ delivery: "queue", digest: "failed", state: "failed" })
      const completed = newTurn({ delivery: "queue", digest: "completed", state: "completed" })
      let cursor = 0
      for (const turn of [failed, completed]) {
        await store.beginTurn({ ...turn, startedAt: 1, finishedAt: 2 })
        await store.appendEvent({ type: "assistant", text: "older answer", turnID: turn.id })
        cursor = await store.appendEvent({ type: "assistant", text: "", turnID: turn.id })
      }
      await expectUnavailable(store, failed.id, "none", cursor)
      await expectUnavailable(store, completed.id, "expired", cursor)
      for (let i = 0; i < 200; i++) cursor = await store.appendEvent({ type: "settled", turnID: "turn_other" })
      await expectUnavailable(store, failed.id, "none", cursor)
      await expectUnavailable(store, completed.id, "expired", cursor)
    })
  })

  it("keeps a verified stop cancelled even when settlement reports failure", async () => {
    const stub = env.CONVERSATION.getByName("turn-events:cancelled")
    await runInDurableObject(stub, async (_instance, runtime) => {
      const store = new ConversationStore(runtime.storage)
      const turn = newTurn({ delivery: "queue", digest: "stop", state: "running" })
      const cancellation = { requested: true, observedStop: true, verified: true, settled: false } as const
      await store.beginTurn({ ...turn, startedAt: 1, cancellation }, { active: true })
      await store.settleTurnRecord(turn.id, true, "execution_failed")
      const stored = await store.getTurn(turn.id)
      expect(stored).toMatchObject({ state: "cancelled", cancellation: { settled: true } })
      expect(stored).not.toHaveProperty("failureReason")
      await expectUnavailable(store, turn.id, "expired", 0)
    })
  })

  it("distinguishes retained, expired and never-produced output", async () => {
    const stub = env.CONVERSATION.getByName("turn-events:output")
    const result = await runInDurableObject(stub, async (_instance, runtime) => {
      const store = new ConversationStore(runtime.storage)
      const retained = newTurn({ delivery: "queue", digest: "a", state: "completed", acceptedAt: Date.now() - 1000 })
      const expired = newTurn({ delivery: "queue", digest: "b", state: "completed", acceptedAt: Date.now() - 1000 })
      const queued = newTurn({ delivery: "queue", digest: "c", state: "queued", acceptedAt: Date.now() })
      await store.beginTurn(retained)
      await store.beginTurn(expired)
      await store.beginTurn(queued)
      await store.transitionTurn(retained.id, { startedAt: 1, finishedAt: 2 })
      await store.transitionTurn(expired.id, { startedAt: 1, finishedAt: 2 })
      await store.appendEvent({ type: "assistant", text: "kept", turnID: retained.id })
      const read = async (id: string) => {
        const response = await turnStatusReceipt(store, id)
        return (await response.json() as { turn: { output: unknown } }).turn.output
      }
      return { retained: await read(retained.id), expired: await read(expired.id), queued: await read(queued.id) }
    })

    expect(result.retained).toEqual({ available: true, replay: "retained" })
    expect(result.expired).toEqual({ available: false, replay: "expired" })
    expect(result.queued).toEqual({ available: false, replay: "none" })
  })
})
