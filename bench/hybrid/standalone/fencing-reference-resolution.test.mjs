import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test"
import { join } from "node:path"
import {
  FencingPreconditionError, beginOperation, openFencedAuthority, provisionFencedAuthority, reconcileOperation,
  resolveNotDispatchedOperation, startupSweep,
} from "./fencing-reference.mjs"
import { createProviderAdapter } from "./fencing-reference-adapters.mjs"
import {
  cleanupRoots, entries, fenceOf, newRoot, privateDir, readJson, spawnFixtureChild, waitForJson, writeJson,
} from "./fencing-reference-test-helpers.mjs"

afterEach(async () => {
  setSystemTime()
  await cleanupRoots()
})

const TURN_DATE = "2026-12-17"
const TURN_NOW = Date.parse(TURN_DATE + "T12:00:00.000Z")

// Pin test-process time; wait helpers must rely on a monotonic clock instead of Date.now.
beforeEach(() => setSystemTime(new Date(TURN_NOW)))

test("resolveNotDispatchedOperation refuses empty, unknown, committed and mixed operations without mutation", async () => {
  const root = await newRoot("fencing-resolution-")
  const stateDir = await privateDir(root, "state")
  const adapterRoot = await privateDir(root, "adapters")
  const scope = "synthetic-scope-resolution"
  await provisionFencedAuthority(stateDir)
  const authority = await openFencedAuthority(stateDir, { scope })
  try {
    const owner = await authority.claimOwner({ expectedGeneration: 0, ownerNonce: "resolution-owner", now: TURN_NOW })
    const fence = fenceOf(owner)

    const beforeEmpty = entries(await authority.readSettingsRows())
    await expect(resolveNotDispatchedOperation(authority, fence, {
      operationID: "op-res-missing", conversationID: "conv-res-missing", now: TURN_NOW,
    })).rejects.toBeInstanceOf(FencingPreconditionError)
    expect(entries(await authority.readSettingsRows())).toEqual(beforeEmpty)
    expect(await authority.listOperationEffects("op-res-missing")).toEqual([])
    expect(await authority.getWake("op-res-missing")).toBeNull()

    await beginOperation(authority, fence, {
      conversationID: "conv-res-unknown", reservationID: "op-res-unknown", costUSD: 0.1, budgetUSD: 1,
      effects: [{ kind: "provider-charge", operationID: "op-res-unknown", request: { amount: 1 }, lookup: { amount: 1 } }],
      sessionID: "ses-res-unknown", now: TURN_NOW,
    })
    await authority.markDispatched(fence, { kind: "provider-charge", operationID: "op-res-unknown" }, { now: TURN_NOW })
    const provider = createProviderAdapter(authority, { directory: adapterRoot, idempotentReadback: false })
    await startupSweep(authority, fence, { "provider-charge": provider })
    const unknownReconcile = await reconcileOperation(authority, fence, { "provider-charge": provider }, {
      operationID: "op-res-unknown", conversationID: "conv-res-unknown", now: TURN_NOW,
    })
    expect(unknownReconcile.effects[0]?.state).toBe("unknown")
    const rowsUnknown = entries(await authority.readSettingsRows())
    const effectsUnknown = await authority.listOperationEffects("op-res-unknown")
    const wakeUnknown = await authority.getWake("op-res-unknown")
    await expect(resolveNotDispatchedOperation(authority, fence, {
      operationID: "op-res-unknown", conversationID: "conv-res-unknown", now: TURN_NOW + 1000,
    })).rejects.toBeInstanceOf(FencingPreconditionError)
    expect(await authority.listOperationEffects("op-res-unknown")).toEqual(effectsUnknown)
    expect(entries(await authority.readSettingsRows())).toEqual(rowsUnknown)
    expect(await authority.getWake("op-res-unknown")).toEqual(wakeUnknown)

    await beginOperation(authority, fence, {
      conversationID: "conv-res-committed", reservationID: "op-res-committed", costUSD: 0.1, budgetUSD: 1,
      effects: [{
        kind: "prompt", operationID: "op-res-committed",
        request: { sessionID: "ses-res-c", messageID: "msg_op-res-committed", text: "done" },
        lookup: { sessionID: "ses-res-c", messageID: "msg_op-res-committed" },
      }],
      sessionID: "ses-res-c", now: TURN_NOW,
    })
    await authority.markDispatched(fence, { kind: "prompt", operationID: "op-res-committed" }, { now: TURN_NOW })
    await authority.completeEffect(fence, { kind: "prompt", operationID: "op-res-committed" }, {
      result: { ok: true },
    }, { now: TURN_NOW })
    const rowsCommitted = entries(await authority.readSettingsRows())
    const effectsCommitted = await authority.listOperationEffects("op-res-committed")
    await expect(resolveNotDispatchedOperation(authority, fence, {
      operationID: "op-res-committed", conversationID: "conv-res-committed", now: TURN_NOW + 1000,
    })).rejects.toBeInstanceOf(FencingPreconditionError)
    expect(await authority.listOperationEffects("op-res-committed")).toEqual(effectsCommitted)
    expect(entries(await authority.readSettingsRows())).toEqual(rowsCommitted)

    await beginOperation(authority, fence, {
      conversationID: "conv-res-mixed-dispatched", reservationID: "op-res-mixed-dispatched",
      costUSD: 0.1, budgetUSD: 1,
      effects: [
        { kind: "aaa-intent", operationID: "op-res-mixed-dispatched", request: { kind: "intent" } },
        { kind: "zzz-dispatched", operationID: "op-res-mixed-dispatched", request: { kind: "dispatched" } },
      ],
      sessionID: "ses-res-md", now: TURN_NOW,
    })
    await authority.markDispatched(fence, { kind: "zzz-dispatched", operationID: "op-res-mixed-dispatched" }, { now: TURN_NOW })
    const rowsMixedDispatched = entries(await authority.readSettingsRows())
    const effectsMixedDispatched = await authority.listOperationEffects("op-res-mixed-dispatched")
    const wakeMixedDispatched = await authority.getWake("op-res-mixed-dispatched")
    const stateMixedDispatched = await authority.getConversationState()
    expect(effectsMixedDispatched.map(effect => [effect.kind, effect.state])).toEqual([
      ["aaa-intent", "intent"], ["zzz-dispatched", "dispatched"],
    ])
    await expect(resolveNotDispatchedOperation(authority, fence, {
      operationID: "op-res-mixed-dispatched", conversationID: "conv-res-mixed-dispatched", now: TURN_NOW + 1000,
    })).rejects.toBeInstanceOf(FencingPreconditionError)
    expect(await authority.listOperationEffects("op-res-mixed-dispatched")).toEqual(effectsMixedDispatched)
    expect(entries(await authority.readSettingsRows())).toEqual(rowsMixedDispatched)
    expect(await authority.getWake("op-res-mixed-dispatched")).toEqual(wakeMixedDispatched)
    expect(await authority.getConversationState()).toEqual(stateMixedDispatched)

    await beginOperation(authority, fence, {
      conversationID: "conv-res-mixed-committed", reservationID: "op-res-mixed-committed",
      costUSD: 0.1, budgetUSD: 1,
      effects: [
        { kind: "aaa-intent", operationID: "op-res-mixed-committed", request: { kind: "intent" } },
        { kind: "zzz-committed", operationID: "op-res-mixed-committed", request: { kind: "committed" } },
      ],
      sessionID: "ses-res-mc", now: TURN_NOW,
    })
    await authority.markDispatched(fence, { kind: "zzz-committed", operationID: "op-res-mixed-committed" }, { now: TURN_NOW })
    await authority.completeEffect(fence, { kind: "zzz-committed", operationID: "op-res-mixed-committed" }, {
      result: { committed: true },
    }, { now: TURN_NOW })
    const rowsMixedCommitted = entries(await authority.readSettingsRows())
    const effectsMixedCommitted = await authority.listOperationEffects("op-res-mixed-committed")
    expect(effectsMixedCommitted.map(effect => [effect.kind, effect.state])).toEqual([
      ["aaa-intent", "intent"], ["zzz-committed", "committed"],
    ])
    await expect(resolveNotDispatchedOperation(authority, fence, {
      operationID: "op-res-mixed-committed", conversationID: "conv-res-mixed-committed", now: TURN_NOW + 1000,
    })).rejects.toBeInstanceOf(FencingPreconditionError)
    expect(await authority.listOperationEffects("op-res-mixed-committed")).toEqual(effectsMixedCommitted)
    expect(entries(await authority.readSettingsRows())).toEqual(rowsMixedCommitted)
  } finally {
    await authority.close()
  }
})

test("fixture wait helpers use a monotonic clock when Date.now is pinned", async () => {
  const root = await newRoot("fencing-wait-clock-")
  const started = performance.now()
  await expect(waitForJson(join(root, "missing.json"), { exitCode: null }, 60))
    .rejects.toThrow(/did not reach/)
  expect(performance.now() - started).toBeLessThan(2000)
  expect(Date.now()).toBe(TURN_NOW)

  const requestPath = join(root, "wait-request.json")
  const resultPath = join(root, "wait-result.json")
  await writeJson(requestPath, {
    mode: "wait-file", path: join(root, "missing-trigger"), timeoutMs: 60, resultPath, clockNow: TURN_NOW,
  })
  const child = spawnFixtureChild(requestPath)
  const code = await child.exited
  expect(code).toBe(0)
  const result = await readJson(resultPath)
  expect(result.ok).toBe(false)
  expect(result.error).toMatch(/timed out waiting for/)
  expect(Date.now()).toBe(TURN_NOW)
})
