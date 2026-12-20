import { env, runInDurableObject } from "cloudflare:test"
import { expect, it } from "vitest"
import { ConversationStore } from "../src/state"
import { newTurn } from "../src/turns"
import { brokerState, claimRepositoryEffect, sealRepositoryTurn, type Session } from "../src/provider-channel/repository-turn"

const generation = "runtime_generation_one"

function session(sessionID: string, turnID: string, callID: string, currentGeneration = generation): Session {
  return {
    sessionID,
    allocation: { objectiveID: "objective_fixture", turnID, slot: "slot_fixture", envelopeUSD: 0.266 },
    scope: { version: 1, conversationID: "fixture", model: "fixture", tokenSHA256: "a".repeat(64), expiresAt: Date.now() + 60_000 },
    image: "fixture", fingerprint: "a".repeat(64),
    actor: { tenantID: "fixture", agentID: "fixture" }, revision: 1, generation: currentGeneration,
    calls: [{ id: callID, digest: "b".repeat(64), phase: "uncertain", hold: { reservationID: callID, conversationID: "fixture", date: "2026-12-20" } }],
  }
}

async function running(stub: ReturnType<typeof env.CONVERSATION.getByName>, turnID: string, sessionID: string) {
  const turn = { ...newTurn({ state: "running", digest: "fixture", delivery: "queue" }), id: turnID, sessionID }
  await runInDurableObject(stub, async (_instance, ctx) => {
    await new ConversationStore(ctx.storage).patch({ phase: "running", sessionID, turnID, turns: [turn] })
  })
}

it("serializes the final effect claim with stop and keeps a later turn generation live after restart", async () => {
  const stoppedTurnID = "turn_stop_generation"
  const stoppedSessionID = "ses_stop_generation"
  const stoppedCallID = "call_stop_generation"
  const open = () => env.CONVERSATION.getByName("repo-stop-generation-stale")
  const stoppedStub = open()
  await running(stoppedStub, stoppedTurnID, stoppedSessionID)
  await runInDurableObject(stoppedStub, async (_instance, ctx) => {
    await ctx.storage.put(brokerState, session(stoppedSessionID, stoppedTurnID, stoppedCallID))
    const claim = { turnID: stoppedTurnID, sessionID: stoppedSessionID, generation, callID: stoppedCallID }
    expect(await claimRepositoryEffect(ctx.storage, { ...claim, generation: "runtime_generation_two" })).toBe(false)
    await ctx.storage.transaction(async txn => {
      await new ConversationStore(txn).markTurnStopRequested(stoppedTurnID)
      await sealRepositoryTurn(txn, { turnID: stoppedTurnID, sessionID: stoppedSessionID })
    })
  })

  await expect(runInDurableObject(stoppedStub, (_instance, ctx) => ctx.abort())).rejects.toThrow(/abort/i)
  await runInDurableObject(open(), async (_instance, ctx) => {
    const claim = { turnID: stoppedTurnID, sessionID: stoppedSessionID, generation, callID: stoppedCallID }
    expect((await ctx.storage.get<Session>(brokerState))?.stop).toBe("requested")
    expect(await claimRepositoryEffect(ctx.storage, claim)).toBe(false)
    expect(await new ConversationStore(ctx.storage).getTurn(stoppedTurnID)).toMatchObject({ cancellation: { requested: true } })
  })

  // A different Work turn and broker generation are not poisoned by the old stop.
  const nextTurnID = "turn_stop_generation_successor"
  const nextSessionID = "ses_stop_generation_successor"
  const nextCallID = "call_stop_generation_successor"
  const nextStub = open()
  await running(nextStub, nextTurnID, nextSessionID)
  await runInDurableObject(nextStub, async (_instance, ctx) => {
    await ctx.storage.put(brokerState, session(nextSessionID, nextTurnID, nextCallID, "runtime_generation_two"))
    const next = { turnID: nextTurnID, sessionID: nextSessionID, generation: "runtime_generation_two", callID: nextCallID }
    await sealRepositoryTurn(ctx.storage, { turnID: stoppedTurnID, sessionID: stoppedSessionID })
    expect(await claimRepositoryEffect(ctx.storage, { ...next, generation })).toBe(false)
    expect(await claimRepositoryEffect(ctx.storage, next)).toBe(true)
    expect(await claimRepositoryEffect(ctx.storage, next)).toBe(false)
  })
})
