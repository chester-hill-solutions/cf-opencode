import { env, runInDurableObject } from "cloudflare:test"
import { expect } from "vitest"
import { objective, pilot, slots, type Slot } from "../../integrations/harness/objective-spec"
import { branchScope, type BranchScope } from "../../src/branch-grant"
import { ObjectiveControl, type ObjectiveAuthorizer } from "../../src/objective"
import { decideObjectiveAuthority, type ObjectiveIntent, type ObjectiveParent } from "../../src/objective-authority"
import { ObjectiveMailbox, objectiveMessageDigest } from "../../src/objective-mailbox"
import { prepareObjective } from "../../src/objective-plan"
import type { ConversationState } from "../../src/conversation-state"
import { ConversationStore } from "../../src/state"
import { admit, type grant } from "./objective-branches"

type Grant = Awaited<ReturnType<typeof grant>>
type Admission = Awaited<ReturnType<typeof admit>>
const actor = { tenantID: pilot.tenantID, agentID: pilot.agentID }
const objectiveID = pilot.runID
const owner = () => env.CONVERSATION.getByName("objective:" + objectiveID)

// Synthetic, zero-cost permissions only. MCP still authenticates each branch
// request using its separate short-lived credential and current D1 binding.
function decisions(scope: BranchScope, slot: Slot, grantID: string, limit: { digest: string; expiresAt: number }) {
  const { digest: allowed, expiresAt } = limit
  const { subjectID, policyRevision, repository, baseBranch, expectedBaseCommit } = objective
  const identity = { actor, subjectID, policyRevision }
  const operations: ObjectiveParent["operations"] = grantID === "message" ? ["accept", "deliver", "incorporate", "receipt"] : ["claim", "recover"]
  const limits = { ...identity, objectiveID, operations, expiresAt, revoked: false, audience: "objective", budgetUSD: 0 }
  const parent: ObjectiveParent = { ...limits, operations: ["claim", "recover", "accept", "deliver", "incorporate", "receipt"], id: "supervisor", runID: objectiveID, slots: [...slots], repository, baseBranch, expectedBaseCommit }
  const child = { ...limits, id: grantID, taskID: slot, parentID: parent.id, slot, digest: allowed }
  return (operation: ObjectiveIntent["operation"], digest: string) => decideObjectiveAuthority({
    ...identity, scope, now: Date.now(), parent, grant: child,
    intent: { operation, objectiveID, taskID: slot, slot, digest, grantID, audience: limits.audience },
    budget: { spentUSD: 0, reservedUSD: 0, requestedUSD: 0 },
  })
}

export async function pilotHost(grants: Record<Slot, Grant>, expiresAt: number) {
  const [prepared, contract, consumer] = await Promise.all([
    prepareObjective(objective), branchScope(grants.contract.scope), branchScope(grants.consumer.scope),
  ])
  const scopes = { contract, consumer }
  const authorize: ObjectiveAuthorizer = async ({ slot, operation, digest }) =>
    decisions(scopes[slot], slot, slot, { digest: prepared.tasks[slot].digest, expiresAt })(operation, digest)
  const control = <T>(run: (coordinator: ObjectiveControl) => Promise<T>) =>
    runInDurableObject(owner(), async (_instance, state) => run(await ObjectiveControl.open(state.storage, objective, authorize)))
  return {
    control,
    abort: () => expect(runInDurableObject(owner(), (_instance, state) => state.abort())).rejects.toThrow(/called abort/i),
    async queue(slot: Slot) {
      let receipt: Admission | undefined
      await control(c => c.queueOnce(slot, async order => {
        receipt = await admit(slot, grants[slot], grants[slot === "contract" ? "consumer" : "contract"])
        expect(receipt.order).toEqual(order)
      }))
      if (!receipt) throw new Error("Slot already claimed")
      return receipt
    },
    async recover(slot: Slot) {
      const task = await control(c => c.recover(slot, key =>
        runInDurableObject(env.CONVERSATION.getByName(key), (_instance, state) => new ConversationStore(state.storage).get())))
      if (task.status !== "recorded") throw new Error("Missing original receipt")
      return task
    },
    async message(turnID: string) {
      const recipient = prepared.tasks.consumer.target.key
      const scope = { objectiveID, tenantID: actor.tenantID, senderID: "supervisor", recipientID: "consumer",
        turnID, taskID: "consumer", grantID: "message" }
      const message = { deliveryID: "update", expiresAt, text: "Recheck the consumer after changing the contract." }
      const digest = await objectiveMessageDigest(scope, message)
      const decide = decisions(consumer, "consumer", scope.grantID, { digest, expiresAt })
      const access = <T>(run: (mailbox: ObjectiveMailbox) => Promise<T>) =>
        runInDurableObject(env.CONVERSATION.getByName(recipient), (_instance, state) =>
          run(new ObjectiveMailbox(state.storage, scope, async (_, operation, txn, intent) => {
            const bound = await txn.get<ConversationState>("state")
            if (bound?.branchTask?.turnID !== turnID || intent.deliveryID !== message.deliveryID) return false
            return (await decide(operation, intent.digest ?? digest)).decision === "allow"
          })))
      return {
        accept: () => access(m => m.accept(message)),
        deliver: () => access(m => m.deliver(message.deliveryID, digest)),
        incorporate: () => access(m => m.incorporate(message.deliveryID, digest)),
        abort: () => expect(runInDurableObject(env.CONVERSATION.getByName(recipient), (_instance, state) =>
          state.abort())).rejects.toThrow(/called abort/i),
      }
    },
  }
}
