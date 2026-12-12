import { expect, test } from "bun:test"
import { runObjectiveExecution } from "../scripts/objective-execution"
import { activeHandoff } from "../integrations/harness/objective-execution-bridge"
import { contextInput } from "./objective-fixture"

test("aborted execution cannot start a lifecycle", async () => {
  await expect(runObjectiveExecution(AbortSignal.abort(new Error("cancelled")))).rejects.toThrow("cancelled")
})

test("a missing capability, racing handoff or lost acknowledgement cannot replay the callback", async () => {
  const { witness, delivery } = await contextInput()
  let calls = 0
  const handoff = activeHandoff(new AbortController().signal, async () => {
    calls++
    throw new Error("uncertain handoff")
  })
  const post = (token: string) => handoff.fetch(new Request("http://127.0.0.1" + token, {
    method: "POST", body: JSON.stringify({ witness, delivery }),
  }))
  expect((await post("/wrong")).status).toBe(404)
  const [first, second] = await Promise.all([post(handoff.token), post(handoff.token)])
  expect([first.status, second.status]).toEqual([422, 409])
  await expect(handoff.result(witness)).rejects.toThrow("uncertain handoff")
  expect((await post(handoff.token)).status).toBe(409)
  expect(calls).toBe(1)
  await handoff.close()
})

test("a late return after disconnect or cancellation cannot acknowledge an interrupted handoff", async () => {
  const { witness, delivery } = await contextInput()
  for (const when of ["disconnect", "cancel", "after-response"]) {
    const disconnect = new AbortController()
    const stop = new AbortController()
    const handoff = activeHandoff(stop.signal, async () => {
      if (when === "disconnect") disconnect.abort()
      if (when === "cancel") stop.abort()
      return "late success"
    })
    const response = await handoff.fetch(new Request("http://127.0.0.1" + handoff.token, {
      method: "POST", signal: disconnect.signal, body: JSON.stringify({ witness, delivery }),
    }))
    if (when === "after-response") disconnect.abort()
    else expect(response.ok).toBe(false)
    await expect(handoff.result(witness)).rejects.toThrow()
    await handoff.close()
  }
})

test("finishing against a different assignment cannot release a result", async () => {
  const { witness, delivery } = await contextInput()
  const handoff = activeHandoff(new AbortController().signal, async () => "fixture")
  const response = await handoff.fetch(new Request("http://127.0.0.1" + handoff.token, {
    method: "POST", body: JSON.stringify({ witness, delivery }),
  }))
  expect(await response.text()).toBe(delivery.receipt.digest)
  const changed = (await contextInput()).witness
  await expect(handoff.result(changed)).rejects.toThrow("assignment changed")
  await handoff.close()
})

test("both active assignments produce one real edit before cleanup and pass only against fresh inputs", async () => {
  const run = await runObjectiveExecution()
  expect(run.execution.status).toBe("accepted")
  expect(run.execution.metrics).toMatchObject({
    successfulTasks: 2, localProviderCalls: 6, externalProviderCalls: 0, paidUSD: 0,
  })
  expect(run.execution.contexts.map(context => context.inclusion)).toEqual(["observed", "observed"])
  expect(run.execution.contexts[1]?.deliveryDigest).toBe(run.coordination.message.digest)
  expect(run.workers.map(row => row.turnID)).toEqual(run.coordination.turns)
  expect(run.coordination.message).toMatchObject({ deliveries: 1, incorporation: "unknown", modelConsumption: "unknown" })
  expect(run.execution.incorporation).toBe("confirmed")
  for (const worker of run.workers) {
    const attempt = run.execution.metrics.attempts.find(item => item.slot === worker.slot)
    expect(attempt).toMatchObject({ turnID: worker.turnID, sessionID: worker.sessionID, localProviderCalls: 3 })
    expect(attempt?.recoveryMs).toBeGreaterThanOrEqual(0)
    const proof = run.execution.recoveredSessions.find(row => row.slot === worker.slot)
    expect(proof).toMatchObject({
      turnID: worker.turnID, sessionID: worker.sessionID, toolCallID: worker.toolCallID, messageID: "msg_" + worker.turnID,
      originalPrompts: 1, completedEdits: 1, coldReplay: "matched",
    })
    expect(proof?.verifiedEvents).toBeGreaterThan(0)
    expect(proof?.historySHA256).toMatch(/^[0-9a-f]{64}$/)
    expect(worker.toolCallID).toBe("edit_" + worker.slot)
  }
  expect(run.history).toHaveLength(1)
  expect(run.history[0]).toMatchObject({
    accepted: false, commit: run.integration.commit, tree: run.integration.tree,
    evidence: { status: "stale", path: ["integration", "consumer", "contract"] },
  })
  expect(run.integration).toMatchObject({
    accepted: true, tree: "f6b33aa0ad84aabb17a75c7288f27c3e2166405b", evidence: { status: "current" },
  })
  expect(JSON.stringify(run)).not.toMatch(/127\.0\.0\.1|tokenSHA256|apiKey|Authorization|Bearer |\/tmp\//)
}, 210_000)
