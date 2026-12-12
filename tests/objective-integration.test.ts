import { expect, test } from "bun:test"
import { reviewObjectiveIntegration, type ObjectiveCheck } from "../src/objective-integration"

const candidate = {
  commit: "1".repeat(40), tree: "2".repeat(40), consumerTree: "3".repeat(40),
  contractSHA256: "a".repeat(64), checkerSHA256: "c".repeat(64),
}
const passed: ObjectiveCheck = { ...candidate, consumerInputSHA256: candidate.contractSHA256, accepted: true, findings: [] }
const stale = { ...passed, consumerInputSHA256: "b".repeat(64) }

test("an input contradiction blocks the integration even behind a passing checker flag", () => {
  expect(reviewObjectiveIntegration(candidate, [stale])).toMatchObject({
    status: "stale", path: ["integration", "consumer", "contract"], cause: "consumer-0",
  })
  expect(reviewObjectiveIntegration(candidate, [stale, { ...passed, accepted: false }]).status).toBe("stale")
  expect(reviewObjectiveIntegration(candidate, [stale, passed]).status).toBe("current")
  expect(reviewObjectiveIntegration(candidate, [passed, stale]).status).toBe("stale")
})

test("a missing check, changed checker, newer failure or unbounded history cannot prove readiness", () => {
  for (const history of [
    [], [{ ...passed, consumerTree: "" }], [{ ...passed, checkerSHA256: "d".repeat(64) }],
    [passed, { ...passed, accepted: false }], [passed, { ...passed, findings: ["wrong amount"] }],
    [passed, passed, passed, passed, passed],
  ]) expect(reviewObjectiveIntegration(candidate, history).status).toBe("unknown")
})

test("only the current exact commit, tree, consumer output and input contract match", () => {
  for (const field of ["commit", "tree", "consumerTree", "contractSHA256"] as const) {
    const changed = { ...candidate, [field]: "d".repeat(candidate[field].length) }
    expect(reviewObjectiveIntegration(changed, [passed])).toMatchObject({ status: "stale", reason: "candidate_changed" })
  }
})
