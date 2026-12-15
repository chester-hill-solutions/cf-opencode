import { afterAll, beforeAll, describe, expect, test } from "vitest"
import { env, runInDurableObject, SELF } from "cloudflare:test"
import { client, CliError } from "../tools/cli/client"
import { ConversationStore } from "../src/state"
import { newTurn, turnDigest } from "../src/turns"
import { waitCanReturn } from "../src/work-progress"
import { defaultConversationKey, defaultTenantKey } from "./helpers/tenant-api-key"

/**
 * R1-4c conformance: the reference client's own code, unchanged, against the
 * real Worker routes. The unit test pins request shapes against a fake server;
 * this one proves the shapes are the ones the service actually serves.
 */

const realFetch = globalThis.fetch
let tenantToken = ""

beforeAll(async () => {
  tenantToken = await defaultTenantKey(env)
  // Route the client's global fetch at the Worker under test.
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
    SELF.fetch(input as string, init)) as typeof fetch
})

afterAll(() => {
  globalThis.fetch = realFetch
})

const api = () => client({ baseUrl: "https://harness.test", token: tenantToken })

async function queued(key: string) {
  await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, runtime) => {
    await runtime.storage.put("state", {
      phase: "running",
      sessionID: "ses_cli",
      budgetReservation: { reservationID: "cli-hold", date: "2026-11-16", dispatched: true },
    })
  })
}

describe("CLI against the public API", () => {
  test("submit returns a turn, status and questions answer from it", async () => {
    await queued(defaultConversationKey("cli:submit"))
    const submitted = await api().submit(defaultConversationKey("cli:submit"), { text: "work", idempotencyKey: "cli-1" }) as {
      turn: { id: string; state: string }
    }
    expect(submitted.turn.id).toMatch(/^turn_/)
    expect(submitted.turn.state).toBe("queued")

    const status = await api().status(defaultConversationKey("cli:submit"), submitted.turn.id) as { turn: { id: string; output: unknown } }
    expect(status.turn.id).toBe(submitted.turn.id)
    expect(status.turn.output).toEqual({ available: false, replay: "none" })

  })

  test("questions distinguishes nothing-asked from cannot-tell", async () => {
    // No session: nothing can be blocked, so the answer is an empty list.
    const idle = await api().questions(defaultConversationKey("cli:idle")) as { questions: unknown[] }
    expect(idle.questions).toEqual([])
    // A running turn with no reachable runtime is a 503, never [].
    await queued(defaultConversationKey("cli:blocked"))
    const unavailable = await api().questions(defaultConversationKey("cli:blocked")).catch((error: unknown) => error)
    expect(unavailable).toBeInstanceOf(CliError)
    expect((unavailable as InstanceType<typeof CliError>).status).toBe(503)
  })

  test("lists durable work and reads the latest reply through the public routes", async () => {
    const key = defaultConversationKey("cli:work")
    const older = newTurn({ delivery: "queue", digest: "private-digest", state: "queued" })
    const active = newTurn({ delivery: "queue", digest: "private-digest", state: "running" })
    const completed = newTurn({ delivery: "queue", digest: "private-digest", state: "completed" })
    const history = Array.from({ length: 20 }, () =>
      newTurn({ delivery: "queue", digest: "private-digest", state: "completed" }))
    const stub = env.CONVERSATION.getByName(key)
    await runInDurableObject(stub, async (_instance, runtime) => {
      const store = new ConversationStore(runtime.storage)
      await store.patch({
        phase: "running",
        sessionID: "ses_current",
        pending: { current: "ses_current", stale: "ses_old" },
        turnID: active.id,
        turns: [older, active, ...history, completed],
        queue: [{ id: "private-entry", turnID: older.id, source: "http", text: "private-prompt", attempts: 0, enqueuedAt: 1 }],
        budgetReservation: { reservationID: "private-hold", dispatched: true },
      })
      await store.appendEvent({ type: "assistant", turnID: completed.id, text: "First" })
      await store.appendEvent({ type: "assistant", turnID: completed.id, text: "First and final." })
      await store.appendEvent({ type: "assistant", turnID: active.id, text: "Other turn" })
    })

    const work = await api().turns(key)
    expect(work).toMatchObject({
      activeTurnID: active.id, phase: "running", queueDepth: 1, pendingApprovals: 1,
      lastProgress: { turnID: active.id, kind: "running", observedAt: null },
      attention: "approval",
      turns: expect.arrayContaining([
        expect.objectContaining({ id: older.id, state: "queued", queuePosition: 1 }),
        expect.objectContaining({ id: active.id, state: "running", queuePosition: null }),
      ]),
    })
    const { turns } = work as { turns: { id: string }[] }
    expect(turns).toHaveLength(22)
    expect(turns[0]?.id).toBe(completed.id)
    expect(JSON.stringify(work)).not.toMatch(/private-|Other turn/)
    const activeStatus = await api().status(key, active.id) as { turn: { attention: "approval" } }
    expect(activeStatus.turn.attention).toBe("approval")
    expect(waitCanReturn(activeStatus.turn)).toBe(true)
    expect(await api().reply(key, completed.id)).toEqual({
      reply: "First and final.", available: true, replay: "retained",
    })
    expect(await runInDurableObject(stub, async (_instance, runtime) => runtime.storage.getAlarm())).toBeNull()
  })

  test("turn inspection requires the API token", async () => {
    const denied = await client({ baseUrl: "https://harness.test", token: "invalid" })
      .turns(defaultConversationKey("cli:work")).catch((error: unknown) => error)
    expect(denied).toMatchObject({ status: 401 })
  })

  test("a repeated key replays and different content is a contract error", async () => {
    await queued(defaultConversationKey("cli:replay"))
    const first = await api().submit(defaultConversationKey("cli:replay"), { text: "work", idempotencyKey: "same" }) as { turn: { id: string } }
    const replay = await api().submit(defaultConversationKey("cli:replay"), { text: "work", idempotencyKey: "same" }) as {
      replayed: boolean
      turn: { id: string }
    }
    expect(replay.replayed).toBe(true)
    expect(replay.turn.id).toBe(first.turn.id)

    const conflict = await api().submit(defaultConversationKey("cli:replay"), { text: "different", idempotencyKey: "same" }).catch((error: unknown) => error)
    expect(conflict).toBeInstanceOf(CliError)
    expect((conflict as InstanceType<typeof CliError>).status).toBe(409)
    expect((conflict as InstanceType<typeof CliError>).code).toBe("idempotency_conflict")
  })

  test("a legacy orphaned queue receipt reports a failed turn and replays without starting a runtime", async () => {
    const key = defaultConversationKey("cli:orphaned-receipt")
    const digest = await turnDigest({ text: "follow up", delivery: "queue" })
    const turn = newTurn({ delivery: "queue", digest, state: "queued", queueID: "dropped-queue-entry" })
    const stub = env.CONVERSATION.getByName(key)
    await runInDurableObject(stub, async (_instance, runtime) => {
      await runtime.storage.put("state", { phase: "idle", queue: [], turns: [turn], turnKeys: {
        "request-key": { digest, turnID: turn.id, at: turn.acceptedAt },
      } })
    })
    const failure = { id: turn.id, state: "failed", admissionFailure: "queue_entry_lost" }
    expect(await api().status(key, turn.id)).toMatchObject({ turn: failure })
    expect(await api().submit(key, { text: "follow up", idempotencyKey: "request-key" })).toMatchObject({ replayed: true, turn: failure })
    expect(await api().turns(key)).toMatchObject({ phase: "idle", queueDepth: 0, activeTurnID: null })
  })

  test("cancel targets the queued turn the client named", async () => {
    await queued(defaultConversationKey("cli:cancel"))
    const { turn } = await api().submit(defaultConversationKey("cli:cancel"), { text: "work" }) as { turn: { id: string } }
    const cancelled = await api().cancel(defaultConversationKey("cli:cancel"), turn.id) as {
      cancellation: { queuedCleared: boolean; settled: boolean }
    }
    expect(cancelled.cancellation).toMatchObject({ queuedCleared: true, settled: true })
  })

  test("an unknown turn is a 404 the client surfaces as a contract error", async () => {
    const missing = await api().status(defaultConversationKey("cli:missing"), "turn_nope").catch((error: unknown) => error)
    expect(missing).toBeInstanceOf(CliError)
    expect((missing as InstanceType<typeof CliError>).status).toBe(404)
  })
})

  test("a turn survives a fresh handle and reports recovery without internal ids", async () => {
    // Reconnect-after-reset is covered in test/worker.test.ts; what the client
    // adds is reading persisted state rather than anything held in memory.
    await queued(defaultConversationKey("cli:restart"))
    const { turn } = await api().submit(defaultConversationKey("cli:restart"), { text: "work" }) as { turn: { id: string } }
    await runInDurableObject(env.CONVERSATION.getByName(defaultConversationKey("cli:restart")), async (_instance, runtime) => {
      await new ConversationStore(runtime.storage).transitionTurn(turn.id, {
        recovery: { available: true, fromTurnID: "turn_prev", verifiedAt: Date.now(), restored: false },
      })
    })

    const reread = await api().status(defaultConversationKey("cli:restart"), turn.id) as {
      turn: { id: string; recovery: { available: boolean; fromTurnID: string | null; restored: boolean } }
    }
    expect(reread.turn.id).toBe(turn.id)
    expect(reread.turn.recovery).toMatchObject({ available: true, fromTurnID: "turn_prev", restored: false })

    // The caller sees the pointer, never the storage identity behind it.
    const text = JSON.stringify(reread)
    expect(text).not.toContain("snapshotID")
    expect(text).not.toContain("checkpointKey")
  })
