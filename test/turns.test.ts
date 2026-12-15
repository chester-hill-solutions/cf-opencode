import { beforeAll, describe, expect, it } from "vitest"
import { env, runInDurableObject, SELF } from "cloudflare:test"
import { ConversationStore, TURN_REPLY_PREFIX, type ConversationState } from "../src/state"
import {
  abandonedTurn, admitTurn, newTurn, transitionedTurn, turnDigest,
  TURN_KEY_LIMIT, TURN_KEY_WINDOW_MS, TURN_RETENTION_COUNT, TURN_RETENTION_MS,
} from "../src/turns"
import { defaultConversationKey, defaultTenantAuth } from "./helpers/tenant-api-key"

/**
 * R1-4a D1: one turn reference per accepted request, replayable, conflict
 * checked, retained and pruned without breaking a live reference.
 */

const auth = { authorization: "Bearer test-token", "content-type": "application/json" }

beforeAll(async () => { auth.authorization = (await defaultTenantAuth(env)).authorization })

function send(key: string, body: Record<string, unknown>) {
  return SELF.fetch(`https://harness.test/api/conversations/${encodeURIComponent(defaultConversationKey(key))}/messages`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify(body),
  })
}

function status(key: string, turnID: string) {
  return SELF.fetch(`https://harness.test/api/conversations/${encodeURIComponent(defaultConversationKey(key))}/turns/${turnID}`, {
    headers: auth,
  })
}

async function queuedConversation(key: string) {
  const stub = env.CONVERSATION.getByName(defaultConversationKey(key))
  await runInDurableObject(stub, async (_instance, runtime) => {
    await runtime.storage.put("state", {
      phase: "running",
      sessionID: "ses_turns",
      budgetReservation: { reservationID: "turn-hold", date: "2026-11-16", dispatched: true },
    })
  })
  return stub
}

describe("turn identity", () => {
  it("includes an explicit native-check grant in the idempotency identity", async () => {
    const base = { text: "edit then test", delivery: "queue" }
    const ordinary = await turnDigest(base)
    const granted = await turnDigest({ ...base, nativeCheckGrant: "workspace-test-v1" })
    expect(await turnDigest({ ...base, nativeCheckGrant: "workspace-test-v1" })).toBe(granted)
    expect(granted).not.toBe(ordinary)
  })

  it("returns a turn for a queued submission and serves it from status", async () => {
    await queuedConversation("turns:identity")
    const first = await send("turns:identity", { text: "work", idempotencyKey: "k1" })
    expect(first.status).toBe(202)
    const body = await first.json() as {
      replayed: boolean
      queue: { position: number; id: string }
      turn: { id: string; state: string; queuePosition: number }
    }
    expect(body.replayed).toBe(false)
    expect(body.turn.id).toMatch(/^turn_/)
    expect(body.turn).toMatchObject({ state: "queued", queuePosition: body.queue.position })

    const response = await status("turns:identity", body.turn.id)
    expect(response.status).toBe(200)
    const text = await response.text()
    expect(JSON.parse(text).turn).toMatchObject({
      id: body.turn.id,
      state: "queued",
      accounting: { state: "unknown" },
      configuration: { settingsVersion: null, fingerprint: null },
      cancellation: { requested: false, observedStop: false, settled: false },
      recovery: { available: false, fromTurnID: null, restored: false },
    })
    // The digest, the queue entry and the R2 key never reach the caller.
    expect(text).not.toContain("digest")
    expect(text).not.toContain(body.queue.id)
    expect(text).not.toContain("checkpointKey")
  })

  it("replays the same turn for a repeated key and rejects different content", async () => {
    await queuedConversation("turns:replay")
    const first = await send("turns:replay", { text: "work", idempotencyKey: "same" })
    const body = await first.json() as { turn: { id: string } }

    const replay = await send("turns:replay", { text: "work", idempotencyKey: "same" })
    expect(replay.status).toBe(200)
    expect(await replay.json()).toMatchObject({
      replayed: true,
      duplicate: true,
      turn: { id: body.turn.id },
    })

    const conflict = await send("turns:replay", { text: "different", idempotencyKey: "same" })
    expect(conflict.status).toBe(409)
    expect(await conflict.json()).toMatchObject({ error: "idempotency_conflict", turnID: body.turn.id })

    const state = await runInDurableObject(env.CONVERSATION.getByName(defaultConversationKey("turns:replay")), async (_instance, runtime) =>
      runtime.storage.get<ConversationState>("state"))
    // The conflict and the replay never added a second queue entry.
    expect(state?.queue).toHaveLength(1)
  })

  it("reports an unknown turn as 404 and a pruned replay as 410", async () => {
    const stub = await queuedConversation("turns:pruned")
    expect((await status("turns:pruned", "turn_missing")).status).toBe(404)

    const digest = await turnDigest({ text: "gone", delivery: "queue" })
    await runInDurableObject(stub, async (_instance, runtime) => {
      await runtime.storage.put("state", {
        phase: "running",
        turns: [],
        turnKeys: { pruned: { turnID: "turn_pruned", digest, at: Date.now() } },
      })
    })
    const replay = await send("turns:pruned", { text: "gone", idempotencyKey: "pruned" })
    expect(replay.status).toBe(410)
    expect(await replay.json()).toMatchObject({ error: "turn_expired" })
  })
})

describe("turn retention", () => {
  it("protects a legacy admission on rollover without renewing its key or blocking an abandoned retry", () => {
    const start = Date.now()
    // Simulate a pre-upgrade record with the key-to-turn mapping only in the bounded index.
    const turns = Array.from({ length: TURN_KEY_LIMIT }, (_, index) => newTurn({
      delivery: "queue", state: index === 0 ? "accepted" : "completed", digest: `digest-${index}`, acceptedAt: start + index,
    }))
    const turnKeys = Object.fromEntries(turns.map(turn => [`key-${turn.digest}`, {
      turnID: turn.id, digest: turn.digest, at: turn.acceptedAt,
    }]))
    const first = turns[0]
    if (!first) throw new Error("Expected a legacy admission")
    const key = `key-${first.digest}`
    const now = start + TURN_KEY_LIMIT
    const fresh = (digest: string, acceptedAt = now) => newTurn({ delivery: "queue", state: "accepted", digest, acceptedAt })
    const { next } = admitTurn({ seen: [], pending: {}, turns, turnKeys }, fresh("rollover"), { key: "next", now })
    if (!next) throw new Error("Expected a distinct admission")
    expect(next.turnKeys?.[key]).toBeUndefined()
    const retry = admitTurn(next, fresh(first.digest), { key, now })
    expect(retry.result).toMatchObject({ kind: "replayed", turn: { id: first.id } })
    expect(retry.next).toBeUndefined()
    expect(admitTurn(next, fresh("changed"), { key, now }).result).toEqual({ kind: "conflict", turnID: first.id })

    const released = abandonedTurn(next, first.id, key)
    if (!released) throw new Error("Expected pre-dispatch abandonment")
    expect(admitTurn(released, fresh(first.digest), { key, now }).result.kind).toBe("created")
    const completed = transitionedTurn(next, first.id, { state: "completed", finishedAt: now })
    if (!completed) throw new Error("Expected retained turn")
    // Isolate the key boundary from detail pruning (covered by the store tests).
    const retained = { ...completed.next, turns: [completed.turn], turnKeys: {} }
    const boundary = start + TURN_KEY_WINDOW_MS
    expect(admitTurn(retained, fresh(first.digest, boundary - 1), { key, now: boundary - 1 }).result.kind).toBe("replayed")
    expect(admitTurn(retained, fresh(first.digest, boundary), { key, now: boundary }).result.kind).toBe("created")
  })

  it("keeps missing legacy turns closed on rollover and replays a newly accepted key", () => {
    const now = Date.now()
    const turnKeys = Object.fromEntries(Array.from({ length: TURN_KEY_LIMIT }, (_, i) =>
      [`legacy-${i}`, { turnID: `pruned-${i}`, digest: "prior", at: now - 1 }]))
    const fresh = newTurn({ delivery: "queue", state: "accepted", digest: "new", acceptedAt: now })
    const { next } = admitTurn({ seen: [], pending: {}, turnKeys }, fresh, { key: "constructor", now })
    if (!next) throw new Error("Expected a distinct admission")
    expect(Object.keys(next.turnKeys ?? {})).toHaveLength(TURN_KEY_LIMIT)
    expect(admitTurn(next, { ...fresh, digest: "prior" }, { key: "legacy-0", now }).result.kind).toBe("expired")
    expect(admitTurn(next, fresh, { key: "constructor", now }).result.kind).toBe("replayed")
  })

  it("keeps the newest window and never prunes a referenced turn", async () => {
    const stub = env.CONVERSATION.getByName("turns:retention")
    const result = await runInDurableObject(stub, async (_instance, runtime) => {
      const store = new ConversationStore(runtime.storage)
      const old = Date.now() - TURN_RETENTION_MS - 60_000
      let oldest = ""
      let expired = ""
      for (let index = 0; index < TURN_RETENTION_COUNT + 10; index++) {
        const turn = newTurn({
          delivery: "queue",
          digest: `digest-${index}`,
          state: "completed",
          acceptedAt: old - index * 1_000,
        })
        if (index === TURN_RETENTION_COUNT + 9) oldest = turn.id
        await store.beginTurn(turn, index === 0 ? { active: true } : {})
        if (index < 2) {
          await runtime.storage.put(TURN_REPLY_PREFIX + turn.id, `Archived reply ${index}`)
          if (index === 1) expired = turn.id
        }
      }
      const kept = await store.get()
      expect(await runtime.storage.get(TURN_REPLY_PREFIX + expired)).toBeUndefined()
      expect(await store.readTurnOutput(expired)).toBeUndefined()
      expect(await runtime.storage.get(TURN_REPLY_PREFIX + kept.turnID)).toBe("Archived reply 0")
      return { count: kept.turns?.length ?? 0, active: kept.turnID, hasOldest: kept.turns?.some((turn) => turn.id === oldest) }
    })
    expect(result.count).toBe(TURN_RETENTION_COUNT + 1)
    expect(result.hasOldest).toBe(true)
    expect(result.active).toBeDefined()
  })
})
