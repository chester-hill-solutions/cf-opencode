import { env, runInDurableObject } from "cloudflare:test"
import { expect, it, vi } from "vitest"
import type { ConversationState } from "../src/conversation-state"
import { ObjectiveControl, type ObjectiveAuthorizer } from "../src/objective"
import { prepareObjective, type ObjectivePlan, type ObjectiveSlot } from "../src/objective-plan"
import { newTurn } from "../src/turns"

function manifest(): ObjectivePlan {
  return {
    runID: crypto.randomUUID(), tenantID: "internal", agentID: "builder", subjectID: "owner",
    goal: "Prepare the migration", policyRevision: "v1", checkerSHA256: "d".repeat(64),
    repository: "https://github.com/example/repo", baseBranch: "main", expectedBaseCommit: "a".repeat(40),
    spendCeilingUSD: 0,
    orders: {
      contract: { goal: "Change the format", acceptanceCriteria: "Format documented" },
      consumer: { goal: "Read the new format", acceptanceCriteria: "All examples pass" },
    },
  }
}

const allow: ObjectiveAuthorizer = async () => ({ decision: "allow", fingerprint: "b".repeat(64) })

function host(plan: ObjectivePlan, authorize = allow) {
  const owner = () => env.CONVERSATION.getByName("objective:" + plan.runID)
  return {
    operate: <T>(fn: (control: ObjectiveControl) => Promise<T>) => runInDurableObject(owner(), async (_instance, state) =>
      fn(await ObjectiveControl.open(state.storage, plan, authorize))),
    abort: () => expect(runInDurableObject(owner(), (_instance, state) => state.abort())).rejects.toThrow(/called abort/i),
  }
}

/** Host observations only. Public MCP responses alone cannot prove order identity. */
async function branch(plan: ObjectivePlan, slot: ObjectiveSlot): Promise<ConversationState> {
  const { target, expectedTurn } = (await prepareObjective(plan)).tasks[slot]
  const bindingID = crypto.randomUUID()
  const turn = newTurn({ delivery: "queue", digest: expectedTurn, state: "completed" })
  return {
    seen: [], pending: {}, turns: [turn],
    branchTask: { bindingID, digest: turn.digest, turnID: turn.id },
    workspaceRepository: { schemaVersion: 1, bindingID, ...target.selection, status: "pending", baseCommit: null },
  }
}

it("retains one immutable plan without storing task text or opening another spending path", async () => {
  const plan = manifest()
  const { operate } = host(plan)
  const admitted = await operate(c => c.admit())
  expect(JSON.stringify(admitted)).not.toContain(plan.orders.contract.goal)
  expect(await operate(c => c.admit())).toEqual(admitted)
  for (const change of [
    { subjectID: "another" }, { tenantID: "other" }, { agentID: "peer" }, { policyRevision: "v2" },
    { expectedBaseCommit: "b".repeat(40) }, { checkerSHA256: "a".repeat(64) },
    { orders: { ...plan.orders, consumer: plan.orders.contract } },
  ]) {
    await expect(host({ ...plan, ...change }).operate(c => c.admit())).rejects.toThrow("objective_plan_conflict")
  }
  await expect(prepareObjective({ ...plan, expectedBaseCommit: "" })).rejects.toThrow("objective_invalid_plan")
  await expect(prepareObjective({ ...plan, spendCeilingUSD: 1 } as unknown as ObjectivePlan)).rejects.toThrow("objective_invalid_plan")
})

it("persists uncertainty before a lost response, wins each slot once and reconciles after restart", async () => {
  const plan = manifest()
  const { operate, abort } = host(plan)
  const sent = vi.fn(async () => {})
  await operate(c => c.admit())
  const original = await branch(plan, "contract")
  await expect(operate(c => c.queueOnce("contract", async () => { throw new Error("ack lost") }))).rejects.toThrow("ack lost")
  await abort()
  const raced = await operate(c => Promise.all([
    c.queueOnce("contract", sent), c.queueOnce("consumer", sent), c.queueOnce("consumer", sent),
  ]))
  expect(raced.filter(Boolean)).toHaveLength(1)
  expect(sent).toHaveBeenCalledExactlyOnceWith({ slot: "consumer", ...plan.orders.consumer })
  await expect(operate(c => c.reviewInputs())).rejects.toThrow("objective_incomplete")
  expect((await operate(c => c.admit())).contract.status).toBe("uncertain")
  const read = () => operate(c => c.recover("contract", async () => original))
  const recorded = await read()
  expect(recorded).toMatchObject({ status: "recorded", turnID: original.branchTask?.turnID })
  await abort()
  expect(await read()).toEqual(recorded)
  const second = await branch(plan, "consumer")
  await operate(c => c.recover("consumer", async () => second))
  const inputs = await operate(c => c.reviewInputs())
  expect(inputs.turns).toEqual([original.branchTask?.turnID, second.branchTask?.turnID])
  await abort()
  expect(await operate(c => c.reviewInputs())).toEqual(inputs)
  expect(await operate(c => c.queueOnce("contract", sent))).toBe(false)
  expect(sent).toHaveBeenCalledTimes(1)
})

it("rejects wrong pins, content, siblings and even a new matching turn after a recorded receipt", async () => {
  const plan = manifest()
  const { operate } = host(plan)
  await operate(c => c.admit())
  await operate(c => c.queueOnce("consumer", async () => {}))
  const recover = (snapshot: ConversationState) => operate(c => c.recover("consumer", async () => snapshot))
  await expect(recover({ pending: {}, seen: [] })).rejects.toThrow("objective_unconfirmed_order")
  const other = await branch({ ...plan, expectedBaseCommit: "f".repeat(40) }, "consumer")
  await expect(recover(other)).rejects.toThrow("objective_branch_conflict")
  await expect(recover(await branch(plan, "contract"))).rejects.toThrow("objective_unconfirmed_order")
  const changed = await branch({ ...plan, orders: { ...plan.orders, consumer: plan.orders.contract } }, "consumer")
  await expect(recover(changed)).rejects.toThrow("objective_unconfirmed_order")
  await recover(await branch(plan, "consumer"))
  await expect(recover(await branch(plan, "consumer"))).rejects.toThrow("objective_receipt_conflict")
})

it("denies before effect, rechecks during recovery and stops only future claims", async () => {
  const plan = manifest()
  const snapshot = await branch(plan, "contract")
  let revoked = false
  const { operate } = host(plan, async (intent, txn) =>
    revoked ? { decision: "deny", fingerprint: null } : allow(intent, txn))
  await operate(c => c.admit())
  const send = vi.fn(async () => {})
  revoked = true
  await expect(operate(c => c.queueOnce("contract", send))).rejects.toThrow("objective_denied")
  expect(send).not.toHaveBeenCalled()
  revoked = false
  await operate(c => c.queueOnce("contract", send))
  await expect(operate(c => c.recover("contract", async () => {
    revoked = true
    return snapshot
  }))).rejects.toThrow("objective_denied")
  revoked = false
  await operate(c => c.stopClaims())
  await expect(operate(c => c.reviewInputs())).rejects.toThrow("objective_cancelled")
  await expect(operate(c => c.queueOnce("consumer", send))).rejects.toThrow("objective_cancelled")
  expect(await operate(c => c.recover("contract", async () => snapshot))).toMatchObject({ status: "recorded" })
  expect(send).toHaveBeenCalledTimes(1)
})

it("returns ordinary claim objects and refuses extra stored fields before enqueue", async () => {
  const plan = manifest()
  const { operate } = host(plan)
  await operate(c => c.admit())
  const stored = await operate(c => c.admit())
  expect(Object.getPrototypeOf(stored)).toBe(Object.prototype)
  expect(Object.getPrototypeOf(stored.contract)).toBe(Object.prototype)
  await runInDurableObject(env.CONVERSATION.getByName("objective:" + plan.runID), async (_instance, state) => {
    await state.storage.put("objective:v1", { ...stored, contract: { status: "ready", decision: undefined } })
  })
  const send = vi.fn(async () => {})
  await expect(operate(c => c.queueOnce("contract", send))).rejects.toThrow("objective_unavailable")
  expect(send).not.toHaveBeenCalled()
})
