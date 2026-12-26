import { describe, expect, it } from "vitest"
import { env } from "cloudflare:test"
import { defaultTenantKey } from "./helpers/tenant-api-key"
import { allCaps, conversation, deferred, delegation, drainDelegation, goal, mcpTool, post, storageSnapshot, toolText, toolValue } from "./helpers/delegation-fixture"

const expected = { preflight: [], session: ["session"], reserve: ["session", "reserve"], "lost-grant": ["session", "reserve"] }

describe("delegation cancellation across admission", () => {
  it.each(["preflight", "session", "reserve", "lost-grant"] as const)("withdraws a claimed delegation during %s", async boundary => {
    const conv = conversation(boundary)
    const token = await defaultTenantKey(env, [...allCaps], "withdraw " + boundary)
    const input = { conversation: conv, text: goal, idempotencyKey: "early-" + boundary, delegation }
    const accepted = toolValue(await mcpTool(token, "submit", input))
    const turnID = (accepted.turn as { id: string }).id
    const gate = deferred()
    const resume = deferred()
    const effects: string[] = []
    const drain = drainDelegation(conv, boundary, { entered: gate.resolve, resume: resume.promise }, effects)
    try {
      await Promise.race([gate.promise, drain.then(() => { throw new Error("missed admission boundary") })])
      const before = (await storageSnapshot(conv, turnID)).state
      if (!before) throw new Error("missing admission")
      expect(before.phase).toBe("admitting")
      if (boundary === "preflight" || boundary === "session") expect(before.budgetReservation).toBeUndefined()
      else expect(before.budgetReservation).toMatchObject({ dispatched: false, reservationID: expect.any(String) })
      expect(before.budgetReservation?.date).toBeUndefined()
      const cancelled = await post(conv, token, `/turns/${turnID}/cancel`, {})
      expect(cancelled.status).toBe(202)
      expect(await cancelled.json()).toMatchObject({ cancellation: { queuedCleared: true, observedStop: false } })
      resume.resolve()
      await drain
      expect(effects).toEqual(expected[boundary])
      const snapshot = (await storageSnapshot(conv, turnID)).state
      if (!snapshot) throw new Error("missing cancellation")
      expect(snapshot.queue).toEqual([])
      if (boundary === "lost-grant") expect(snapshot.budgetReservation).toEqual({ ...before.budgetReservation, cancelled: true })
      else expect(snapshot.budgetReservation).toBeUndefined()
      expect(toolValue(await mcpTool(token, "submit", input))).toMatchObject({
        replayed: true, handle: { turnID }, turn: { id: turnID, state: "cancelled",
          accounting: { state: boundary === "lost-grant" ? "held" : "settled" } },
      })
    } finally {
      resume.resolve()
      await drain
    }
  }, 15_000)

  it("retains one accepted delegation when prompt and interrupt replies are lost", async () => {
    const conv = conversation("accepted")
    const token = await defaultTenantKey(env, [...allCaps], "accepted delegation")
    const body = { text: goal, idempotencyKey: "lost-ack", delegation }
    const response = await post(conv, token, "/messages", body)
    expect(response.status).toBe(202)
    const { turn: { id: turnID } } = await response.json() as { turn: { id: string } }
    const effects: string[] = []
    const gate = deferred()
    const resume = deferred()
    const drain = drainDelegation(conv, "accepted", { entered: gate.resolve, resume: resume.promise }, effects)
    try {
      await Promise.race([gate.promise, drain.then(() => { throw new Error("missed runtime acceptance") })])
      const inFlight = await post(conv, token, `/turns/${turnID}/cancel`, {})
      expect(inFlight.status).toBe(409)
      expect(await inFlight.json()).toMatchObject({ error: "admission_in_progress" })
    } finally {
      resume.resolve()
      await drain
    }
    const before = (await storageSnapshot(conv, turnID)).state
    expect(before?.budgetReservation).toMatchObject({ dispatched: true })
    const cancel = await mcpTool(token, "cancel", { conversation: conv, turn: turnID })
    expect(toolText(cancel)).toContain("interrupt outcome is unknown")
    const repeat = await post(conv, token, `/turns/${turnID}/cancel`, {})
    expect(repeat.status).toBe(409)
    expect(await repeat.json()).toMatchObject({ error: "interrupt_pending" })
    const replay = toolValue(await mcpTool(token, "submit", { conversation: conv, ...body }))
    expect(replay).toMatchObject({ replayed: true, handle: { turnID, lifecycle: { terminal: false } },
      turn: { id: turnID, accounting: { state: "held" },
        cancellation: { requested: true, observedStop: false, settled: false } } })
    const after = await storageSnapshot(conv, turnID)
    expect(after.state?.budgetReservation).toEqual(before?.budgetReservation)
    expect(after.state?.queue).toEqual([])
    expect(after.interrupt).toMatchObject({ turnID, status: "ambiguous" })
    expect(effects).toEqual(["session", "reserve", `prompt:${before?.budgetReservation?.reservationID}`, "interrupt:ses_early"])
  })
})
