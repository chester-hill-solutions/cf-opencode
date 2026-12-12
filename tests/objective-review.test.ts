import { expect, test } from "bun:test"
import type { PilotReceipt, PilotWorker } from "../integrations/harness/objective-pilot-types"
import { renderObjectiveReview } from "../scripts/objective-review"

const contractID = "turn_99990000-0000-4000-b000-000000000000"
const consumerID = "turn_88880000-0000-4000-b000-000000000000"

function example(): PilotReceipt {
  function worker(slot: PilotWorker["slot"]): PilotWorker {
    return {
      slot, turnID: slot === "contract" ? contractID : consumerID, workingBranch: "local/" + slot, paths: [slot + ".json"],
      commit: "1".repeat(40), tree: "2".repeat(40), state: "queued", observedContractSHA256: "a".repeat(64),
      workURL: "https://objective.invalid/workspace/?private-link",
    }
  }
  const evidence = { status: "current", reason: "matched", path: [] as string[], cause: null } as const
  const integration = { consumerTree: "2".repeat(40), evidence, commit: "3".repeat(40), tree: "4".repeat(40), checkerSHA256: "b".repeat(64),
    contractSHA256: "a".repeat(64), consumerInputSHA256: "a".repeat(64), accepted: true, findings: [] }
  return {
    kind: "local-objective-pilot", runID: "fixture", repository: "repo", goal: "Check the units",
    workers: [worker("contract"), worker("consumer")], baseCommit: "0".repeat(40), integration,
    history: [{ ...integration, commit: "5".repeat(40), accepted: false, findings: ["Consumer observed old units"] }],
    coordination: {
      planSHA256: "c".repeat(64), turns: [contractID, consumerID],
      message: { turnID: consumerID, digest: "d".repeat(64), deliveries: 1, incorporation: "unknown", modelConsumption: "unknown" },
    },
    recovered: { slot: "contract", turnID: contractID, originalAdmissionCount: 1, oldGrantRejected: true },
    usage: { providerCalls: 0, paidUSD: 0, spendCeilingUSD: 0 },
    publication: "simulated-only", limitations: ["No live execution."],
  }
}

test("the review distinguishes local verification, queued turns, history and recovery", () => {
  const receipt = example()
  const page = renderObjectiveReview(receipt)
  for (const text of [receipt.integration.commit, receipt.integration.tree, receipt.integration.checkerSHA256,
    "Local checks passed", "queued", "Previously blocked", "Consumer observed old units", "Same turn", "Previous grant rejected",
    "$0.00", "unknown", "checkpoint", "Simulated draft only", "Publishing remains on hold"]) {
    expect(page).toContain(text)
  }
  expect(page).not.toContain("private-link")
})

test("a stale worker, missing revision or failed check prevents a positive verdict", () => {
  const receipt = example()
  const worker = receipt.workers.find(item => item.slot === "consumer")
  if (!worker) throw new Error("Missing test consumer")
  worker.observedContractSHA256 = "e".repeat(64)
  const stale = renderObjectiveReview(receipt)
  expect(stale).toContain("Stale input")
  expect(stale).toContain("Consumer needs a fresh check")
  expect(stale).toContain("Integration blocked")
  const failed = example()
  failed.integration.accepted = false
  expect(renderObjectiveReview(failed)).toContain("Integration blocked")
  const incomplete = example()
  incomplete.integration.tree = ""
  expect(renderObjectiveReview(incomplete)).toContain("Evidence incomplete")
  expect(renderObjectiveReview({ ...example(), workers: [] })).not.toContain("Local checks passed")
})

test("the same revision can have a historical stale check and a refreshed current observation", () => {
  const receipt = example()
  const stale = "d".repeat(64)
  receipt.history = [{ ...receipt.integration, accepted: false, consumerInputSHA256: stale }]
  const page = renderObjectiveReview(receipt)
  expect(page).toContain("Local checks passed")
  expect(page).toContain("Same commit and tree as the current check")
  expect(page).toContain("Stale consumer input")
  expect(page).toContain(stale)
  receipt.integration.consumerInputSHA256 = stale
  expect(renderObjectiveReview(receipt)).toContain("Integration blocked")
})

test("a mismatched handoff or missing dependency check holds the review", () => {
  const receipt = example()
  expect(renderObjectiveReview(receipt)).toContain("Handoff evidence")
  receipt.coordination.message.turnID = contractID
  expect(renderObjectiveReview(receipt)).toContain("Integration blocked")
  const unchecked = example()
  delete unchecked.integration.evidence
  expect(renderObjectiveReview(unchecked)).toContain("Integration blocked")
  const moved = example()
  moved.integration.consumerTree = "9".repeat(40)
  expect(renderObjectiveReview(moved)).toContain("Integration blocked")
})

test("unknown usage and unconfirmed recovery stay explicit", () => {
  const receipt = example()
  receipt.recovered.turnID = "a-different-turn"
  receipt.recovered.oldGrantRejected = false
  const page = renderObjectiveReview({ ...receipt, usage: undefined } as unknown as PilotReceipt)
  expect(page).toContain("Integration blocked")
  expect(page).toContain("Unconfirmed")
  expect(page).not.toContain("Same turn")
  expect(page).toContain("Previous grant rejection unconfirmed")
  expect(page).toContain("Unknown")
  expect(page).not.toContain("$0.00")
})

test("receipt content remains text and no credential, action or script is emitted", () => {
  const receipt = example()
  const hostile = '</style><script>alert(1)</script><img src="https://example.invalid">'
  receipt.integration.findings.push(hostile)
  const page = renderObjectiveReview({ ...receipt, goal: hostile, token: "forbidden-placeholder" } as PilotReceipt)
  expect(page).toContain("&lt;script&gt;")
  expect(page).not.toMatch(/<(script|img|link|form|button|iframe)[ >]/i)
  expect(page).not.toContain("forbidden-placeholder")
  expect(page).toContain("default-src 'none'")
  expect(() => renderObjectiveReview({ ...receipt, publication: "live" } as unknown as PilotReceipt)).toThrow()
})
