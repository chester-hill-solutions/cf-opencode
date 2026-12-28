import { assessObjectiveEvidence, type ObjectiveEvidenceReceipt } from "../src/objective-evidence"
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

test("integration matches direct evidence assessment across ordered refreshes", () => {
  const variants = [passed, stale, { ...passed, accepted: false }, { ...passed, findings: ["\ud800"] }]
  for (const first of variants) for (const last of variants) {
    const checks = [first, last]
    const { outputs } = assessObjectiveEvidence({
      facts: [
        { kind: "input", id: "contract", revision: candidate.contractSHA256 },
        { kind: "output", id: "consumer", revision: candidate.consumerTree },
        { kind: "output", id: "integration", revision: candidate.tree },
      ],
      history: checks.flatMap((check, index): ObjectiveEvidenceReceipt[] => {
        const source = check.accepted && !check.findings.length ? "verified" : "observed"
        const consumer = { id: "consumer", revision: check.consumerTree }
        return [
          { id: `consumer-${index}`, source, output: consumer,
            builtFrom: [{ id: "contract", revision: check.consumerInputSHA256 }] },
          { id: `integration-${index}`, source, output: { id: "integration", revision: check.tree },
            builtFrom: [consumer] },
        ]
      }),
    })
    const output = outputs.find(item => item.id === "integration")
    if (!output) throw new Error("missing reference output")
    expect(reviewObjectiveIntegration(candidate, checks)).toStrictEqual({
      status: output.status, reason: output.reason, path: output.path, cause: output.causeReceiptID,
    })
  }
})

test("validation precedes checker drift and candidate drift; only evidence results own cause", () => {
  const drift = { ...passed, checkerSHA256: "d".repeat(64) }
  for (const invalid of [
    { commit: "0".repeat(40) }, { tree: "A".repeat(64) }, { contractSHA256: "a".repeat(63) },
    { consumerInputSHA256: "F".repeat(64) }, { findings: Array<string>(17).fill("") },
    { findings: Array<string>(1) },
  ]) {
    expect(reviewObjectiveIntegration(candidate, [drift, { ...passed, ...invalid }])).toStrictEqual({
      status: "unknown", reason: "missing_evidence", path: [],
    })
  }
  const moved = { ...passed, tree: "b".repeat(64) }
  expect(reviewObjectiveIntegration(candidate, [drift, moved])).toStrictEqual({
    status: "unknown", reason: "checker_changed", path: [],
  })
  expect(reviewObjectiveIntegration(candidate, [moved])).toStrictEqual({
    status: "stale", reason: "candidate_changed", path: ["integration"],
  })
  expect(reviewObjectiveIntegration(candidate, [moved, stale, stale, passed])).toStrictEqual({
    status: "current", reason: "matched", path: [], cause: null,
  })
})

test("reads inherited fields in order, ignores extras and propagates late getter errors", () => {
  const reads: PropertyKey[] = []
  const inherited = Object.create(passed, {
    toJSON: { enumerable: true, get() { throw new Error("extra") } },
  })
  const check = new Proxy<ObjectiveCheck>(inherited, {
    get(target, key) { reads.push(key); return Reflect.get(target, key) },
  })
  expect(reviewObjectiveIntegration(check, [check]).status).toBe("current")
  expect(reads).toEqual([...Object.keys(candidate), ...Object.keys(passed)])
  const failure = new Error("late")
  const late = { ...passed, get findings(): string[] { throw failure } }
  expect(() => reviewObjectiveIntegration({ ...candidate, commit: "" }, [passed, passed, passed, passed, late]))
    .toThrow(failure)
})
