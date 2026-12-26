import { describe, expect, it, vi } from "vitest"
import { runScopedProviderCall, type ScopedProviderCall } from "../src/provider-channel/scoped-provider-call"

const scope: ScopedProviderCall = {
  conversationID: "conversation:synthetic",
  principal: { tenantID: "tenant-synthetic", agentID: "agent-synthetic" },
  audience: "provider",
  model: "gpt-6-luna",
  operationID: "call-synthetic-1",
  revision: 7,
}
const hold = { reservationID: scope.operationID }
const charge = { input: 3, output: 2, costUSD: 0.00001 }
const result = { content: "synthetic", finishReason: "stop" as const }

describe("host-neutral scoped provider call", () => {
  it("rejects a substituted principal before reserving or dispatching", async () => {
    const reserve = vi.fn(async () => ({ kind: "reserved" as const, hold }))
    const infer = vi.fn(async () => ({ outcome: "unknown" as const }))
    const outcome = await runScopedProviderCall({
      scope: { ...scope, principal: { tenantID: "tenant-other", agentID: "agent-other" } },
      admit: async () => false,
      reserve,
      beforeSend: async () => true,
      infer,
      settle: vi.fn(),
    })
    expect(outcome).toEqual({ outcome: "refused", status: 403 })
    expect(reserve).not.toHaveBeenCalled()
    expect(infer).not.toHaveBeenCalled()
  })

  it("refuses at the actual send boundary without sending or attributing usage", async () => {
    const send = vi.fn()
    const settle = vi.fn()
    const outcome = await runScopedProviderCall({
      scope,
      admit: async () => true,
      reserve: async () => ({ kind: "reserved" as const, hold }),
      beforeSend: async () => false,
      async infer(_current, beforeSend) {
        if (!await beforeSend()) return { outcome: "rejected" as const }
        send()
        return { outcome: "reported" as const, result, charge }
      },
      settle,
    })
    expect(outcome).toEqual({ outcome: "rejected" })
    expect(send).not.toHaveBeenCalled()
    expect(settle).toHaveBeenCalledTimes(1)
    expect(settle).toHaveBeenCalledWith(scope, hold, scope.operationID)
  })

  it("attributes a sent result once to the admitted operation ID", async () => {
    const authorize = vi.fn(async (current: ScopedProviderCall) => current === scope)
    const settle = vi.fn()
    const outcome = await runScopedProviderCall({
      scope,
      admit: authorize,
      reserve: async current => ({ kind: "reserved" as const, hold: { reservationID: current.operationID } }),
      beforeSend: authorize,
      async infer(_current, beforeSend) {
        expect(await beforeSend()).toBe(true)
        return { outcome: "reported" as const, result, charge }
      },
      settle,
    })
    expect(outcome).toEqual({ outcome: "reported", result })
    expect(authorize).toHaveBeenCalledTimes(2)
    expect(settle).toHaveBeenCalledTimes(1)
    expect(settle).toHaveBeenCalledWith(scope, hold, scope.operationID, charge)
  })

  it("keeps ambiguous attempts unsettled and refuses reported usage without a send check", async () => {
    const settle = vi.fn()
    const ambiguous = await runScopedProviderCall({
      scope,
      admit: async () => true,
      reserve: async () => ({ kind: "reserved" as const, hold }),
      beforeSend: async () => true,
      infer: async () => ({ outcome: "unknown" as const }),
      settle,
    })
    const fabricated = await runScopedProviderCall({
      scope,
      admit: async () => true,
      reserve: async () => ({ kind: "reserved" as const, hold }),
      beforeSend: async () => true,
      infer: async () => ({ outcome: "reported" as const, result, charge }),
      settle,
    })
    expect(ambiguous).toEqual({ outcome: "unknown" })
    expect(fabricated).toEqual({ outcome: "unknown" })
    expect(settle).not.toHaveBeenCalled()
  })
})
