import { z } from "zod"
import { authorizedDigest, control, objectiveStep, reviewObjectiveState } from "./blood/api-objective-control"
import { branchReceipt } from "./conversation/branch-receipt"
import type { ConversationState } from "./conversation-state"
import { prepareObjective, type ObjectiveOrder, type ObjectivePlan, type ObjectiveSlot } from "./objective-plan"
import { parseWorkspaceRepositoryBinding, sameWorkspaceRepositorySelection } from "./workspace-repository"

// Preserve the caller-visible ZodError for a malformed newly discovered
// receipt, including its nested field path. Stored records are checked in Blood.
const receiptFields = z.object({ bindingID: z.uuid(), turnID: z.string().regex(/^turn_[a-zA-Z0-9_-]{1,120}$/) })
type Prepared = Awaited<ReturnType<typeof prepareObjective>>
type Storage = Pick<DurableObjectStorage, "transaction">
export type ObjectiveOperation = "claim" | "recover" | "cancel"
export type ObjectiveAuthorizer = (
  intent: { objectiveID: string; slot: ObjectiveSlot; digest: string; operation: ObjectiveOperation },
  txn: Pick<DurableObjectTransaction, "get">,
) => Promise<{ decision: "allow" | "deny" | "require_approval"; fingerprint: string | null }>

type RecoveredClaim = { status: "ready" } | ReturnType<typeof reviewObjectiveState>[ObjectiveSlot]
const { key, slots } = control

function original(task: Prepared["tasks"][ObjectiveSlot], state: ConversationState) {
  const receipt = branchReceipt(state)
  if (receipt.status !== "claimed" || state.branchTask?.digest !== task.expectedTurn) {
    throw new Error(control.unconfirmed)
  }
  const binding = parseWorkspaceRepositoryBinding(receipt.binding)
  if (!sameWorkspaceRepositorySelection(binding, task.target.selection)) throw new Error(control.conflict)
  return { bindingID: binding.bindingID, turnID: receipt.turn.id }
}

/**
 * Internal zero-spend fixture only, one storage namespace per objective.
 * The host supplies the same approved plan after eviction and checks live
 * grants on each access. Only pure, repeatable checks may run inside a
 * transaction. The branch's original turn owns execution and accounting.
 */
export class ObjectiveControl {
  private constructor(
    private readonly storage: Storage,
    private readonly plan: Prepared,
    private readonly authorize: ObjectiveAuthorizer,
  ) {}

  static async open(storage: Storage, input: ObjectivePlan, authorize: ObjectiveAuthorizer) {
    return new ObjectiveControl(storage, await prepareObjective(input), authorize)
  }

  private async require(txn: DurableObjectTransaction, slot: ObjectiveSlot, operation: ObjectiveOperation) {
    const task = this.plan.tasks[slot]
    if (!task || task.order.slot !== slot) throw new Error(control.unknown)
    const result = await this.authorize({ objectiveID: this.plan.objectiveID, slot, operation, digest: task.digest }, txn)
    if (result.decision !== "allow" || !result.fingerprint || !authorizedDigest(result.fingerprint)) {
      throw new Error(control.denied)
    }
    return result.fingerprint
  }

  async admit() {
    return this.storage.transaction(async txn => {
      await this.require(txn, slots[0], "claim")
      await this.require(txn, slots[1], "claim")
      const { action, state } = objectiveStep(await txn.get(key), this.plan.fingerprint, { op: "admit" })
      if (action === "create") await txn.put(key, state)
      return state
    })
  }

  /** Only the CAS winner may submit. Even a lost response before enqueue
   * leaves the claim uncertain. Neither restart nor repeated clicks resend. */
  async queueOnce(slot: ObjectiveSlot, enqueue: (order: ObjectiveOrder) => Promise<void>): Promise<boolean> {
    const won = await this.storage.transaction(async txn => {
      const [decision, previous] = await Promise.all([this.require(txn, slot, "claim"), txn.get(key)])
      const { action, state } = objectiveStep(previous, this.plan.fingerprint, { op: "queue", slot })
      if (action !== "enqueue") return false
      state[slot] = { status: control.pending, decision }
      await txn.put(key, state)
      return true
    })
    if (won) await enqueue({ ...this.plan.tasks[slot].order })
    return won
  }

  /** Only a host read of the exact existing branch can settle an uncertain
   * claim. Never infer it from a matching branch name or the newest turn. */
  async recover(slot: ObjectiveSlot, lookup: (key: string) => Promise<ConversationState>) {
    const prior = await this.storage.transaction(async txn => {
      await this.require(txn, slot, "recover")
      return objectiveStep(await txn.get(key), this.plan.fingerprint, { op: "recover", slot })
    })
    const before = prior.state[slot]
    if (prior.action !== "lookup" || before.status === "ready") return before as RecoveredClaim
    const task = this.plan.tasks[slot]
    const found = original(task, await lookup(task.target.key))
    return this.storage.transaction(async txn => {
      await this.require(txn, slot, "recover")
      const { action, state } = objectiveStep(await txn.get(key), this.plan.fingerprint, {
        op: "settle", slot, decision: before.decision, ...found,
      })
      if (action === "keep") return state[slot] as RecoveredClaim
      if (action === "invalid_receipt") z.object({ [slot]: receiptFields }).parse({ [slot]: found })
      state[slot] = { status: control.settled, decision: before.decision, ...found }
      await txn.put(key, state)
      return state[slot]
    })
  }

  /** Release only the exact parent identities for independent review. These
   * prove admission, never completion, settlement or permission to publish. */
  async reviewInputs() {
    return this.storage.transaction(async txn => {
      await this.require(txn, slots[0], "recover")
      await this.require(txn, slots[1], "recover")
      const state = reviewObjectiveState(await txn.get(key), this.plan.fingerprint)
      const { contract, consumer } = state
      return { planSHA256: state.fingerprint, turns: [contract.turnID, consumer.turnID] as const }
    })
  }

  /** Stop further claims. A caller still needs the original per-turn
   * cancellation and settlement receipts for claims already made. */
  async stopClaims() {
    await this.storage.transaction(async txn => {
      await this.require(txn, slots[0], "cancel")
      await this.require(txn, slots[1], "cancel")
      const { state } = objectiveStep(await txn.get(key), this.plan.fingerprint, { op: "stop" })
      await txn.put(key, { ...state, cancelled: true })
    })
  }
}
