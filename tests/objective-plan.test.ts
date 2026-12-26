import { expect, test } from "bun:test"
import { objective } from "../integrations/harness/objective-spec"
import { prepareObjective, type ObjectivePlan } from "../src/objective-plan"

const { contract, consumer } = objective.orders

test("objective hashes follow schema order and preserve present undefined", async () => {
  const prepared = await prepareObjective({ ...objective, goal: `\ufeff${objective.goal}\u2029`,
    orders: { consumer, contract: { context: undefined, acceptanceCriteria: contract.acceptanceCriteria, goal: ` ${contract.goal} ` } } })
  expect(prepared.fingerprint).toBe("50944747b6985aa26daac399dd0e234bd6d4dd107c3872ea52361d000f82cc52")
  expect(prepared.tasks.contract.digest).toBe("81fe48a80eb29463f8efe1e904ea6cde3760f7ad834ea1752c5366618b9849f9")
  expect(prepared.tasks.consumer.expectedTurn).toBe("73d69f759686f4e076df6afe1bf09eba")
  expect(Object.keys(prepared.tasks.contract.order)).toEqual(["slot", "goal", "acceptanceCriteria", "context"])
  expect(prepared.tasks.contract.order.context).toBeUndefined()
})

test("objective preserves UTF-16 text and Zod 4.6 code point limits", async () => {
  const goal = "😀".repeat(2000)
  const context = "😀".repeat(1200)
  const orders = { contract: { ...contract, context: ` ${context} ` }, consumer }
  const result = await prepareObjective({ ...objective, goal, orders })
  expect(result.tasks.contract.order.context).toBe(context)
  await expect(prepareObjective({ ...objective, goal: goal + "x" })).rejects.toThrow("objective_invalid_plan")
  await expect(prepareObjective({ ...objective, orders: { consumer, contract: { ...contract, context: context + "x" } } }))
    .rejects.toThrow("objective_invalid_plan")
  const lone = await prepareObjective({ ...objective, goal: " \ud800 " })
  expect(lone.fingerprint).toBe("9ca1ec71db8d9e3f0f52b656001cb3563f7fe14bf59065d752c0cf3e05c973f1")
})

test("strict plan and both orders precede repository validation", async () => {
  const invalid = { ...objective, repository: "bad" }
  for (const fields of [
    { extra: undefined }, { subjectID: ".a" }, { policyRevision: "a".repeat(129) }, { checkerSHA256: "A".repeat(64) },
    { orders: { contract, consumer, extra: undefined } }, { orders: { contract, consumer: { ...consumer, extra: undefined } } },
    { orders: { consumer, contract: { ...contract, constraints: " " } } },
  ]) {
    await expect(prepareObjective({ ...invalid, ...fields })).rejects.toThrow("objective_invalid_plan")
  }
  for (const context of [true, null, 1n, { toJSON: () => "valid" }]) {
    const plan: ObjectivePlan = structuredClone(objective)
    Object.assign(plan.orders.consumer, { context })
    await expect(prepareObjective(plan)).rejects.toThrow("objective_invalid_plan")
  }
  await expect(prepareObjective(invalid)).rejects.toThrow("Workspace repository metadata is invalid or unsupported.")
  await expect(prepareObjective({ ...objective, repository: objective.repository + ".git" }))
    .rejects.toThrow("objective_noncanonical_repository")
})
