import { digest } from "../integrations/harness/objective-git"
import { objectiveMessageDigest } from "../src/objective-context-message"
import { prepareObjective } from "../src/objective-plan"
import { objective, origin, pilot } from "../integrations/harness/objective-spec"
import { offlineManifest, verifiedWitness } from "../integrations/harness/objective-witness"
import { branchScope } from "../src/branch-grant"
import { workTurnURL } from "../src/work-turn-link"

export async function example() {
  const receipts = await Promise.all(offlineManifest.map(async grant => {
    const target = (await branchScope(grant)).branches[0]
    if (!target) throw new Error("Missing fixture slot")
    const turnID = "turn_" + crypto.randomUUID()
    return { slot: target.slot, turnID, workingBranch: target.selection.workingBranch, state: "queued",
      workURL: workTurnURL(new URL(origin), target.key, turnID) }
  }))
  const coordination = {
    planSHA256: (await prepareObjective(objective)).fingerprint, turns: receipts.map(row => row.turnID),
    message: { turnID: receipts[1]?.turnID, digest: "a".repeat(64), deliveries: 1, incorporation: "unknown", modelConsumption: "unknown" },
  }
  return { ...pilot, receipts, coordination, providerCalls: 0,
    recovered: { slot: "contract", turnID: receipts[0]?.turnID, originalAdmissionCount: 1, oldGrantRejected: true } }
}

export async function contextInput(text = "Recheck the consumer after changing the contract.", lifetime = 90_000) {
  const sample = await example()
  const turnID = sample.coordination.message.turnID
  if (!turnID) throw new Error("Missing consumer")
  const scope = { objectiveID: pilot.runID, tenantID: pilot.tenantID, senderID: "supervisor", recipientID: "consumer",
    turnID, taskID: "consumer", grantID: "message" }
  const deliveredAt = Date.now() + Math.min(lifetime, 0) - 1000
  const message = { deliveryID: "update", expiresAt: Date.now() + lifetime, text }
  const hash = await objectiveMessageDigest(scope, message)
  sample.coordination.message.digest = hash
  const receipt = { taskID: scope.taskID, turnID, deliveryID: message.deliveryID, expiresAt: message.expiresAt, deliveredAt,
    acceptedAt: deliveredAt - 1, digest: hash, incorporation: "unknown" as const, modelConsumption: "unknown" as const }
  return {
    witness: await verifiedWitness(sample), slot: "consumer" as const, turnID, delivery: { receipt, text },
    baseContractSHA256: digest('{"unit":"cent","scale":100}\n'), contractSHA256: digest('{"unit":"mill","scale":1000}\n'),
  }
}
