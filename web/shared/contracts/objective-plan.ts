import { digest as digestPattern } from "../../../src/workspace-fields"
import { z } from "zod"
import { branchIdentity } from "../../../src/branch-identity"
import { objective, slots, type Slot } from "../../../integrations/harness/objective-spec"
import { sha256Hex } from "../../../src/sha256"
import { objectiveGoal as goal, objectiveWorkOrder as order } from "../../../src/objective-record"
import { conversationKey, validTenantID } from "./tenancy"
import { validBaseCommit } from "./workspace-repository"

// The schema fixes serialization order for the v1 fingerprint. Only the
// bundled pilot is eligible for local review; never derive a plan from a file.
const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/)
const plan = z.strictObject({
  ...branchIdentity(validTenantID, validBaseCommit),
  subjectID: identifier, policyRevision: identifier, goal,
  checkerSHA256: z.string().regex(digestPattern),
  spendCeilingUSD: z.literal(0),
  orders: z.strictObject({ contract: order, consumer: order }),
})

export async function receiptPlan() {
  const input = plan.parse(objective)
  const { runID, tenantID, agentID, repository, baseBranch } = input
  const [fingerprint, scope] = await Promise.all([
    sha256Hex(JSON.stringify(["objective-plan-v1", input])),
    sha256Hex(JSON.stringify([runID, tenantID, agentID, repository, baseBranch])),
  ])
  function target(slot: Slot) {
    return { key: conversationKey(input, `branch:${scope}:${slot}`), workingBranch: `aboiteau/${scope}/${slot}` }
  }
  return { fingerprint, targets: [target(slots[0]), target(slots[1])] as const }
}
