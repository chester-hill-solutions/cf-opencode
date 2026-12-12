import { z } from "zod"
import { branchReceipt } from "./conversation/branch-receipt"
import type { ConversationState } from "./conversation-state"
import { prepareObjective, type ObjectiveOrder, type ObjectivePlan, type ObjectiveSlot } from "./objective-plan"
import { parseWorkspaceRepositoryBinding, sameWorkspaceRepositorySelection } from "./workspace-repository"

const digest = z.string().regex(/^[0-9a-f]{64}$/)
const claim = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("ready") }),
  z.strictObject({ status: z.literal("uncertain"), decision: digest }),
  z.strictObject({ status: z.literal("recorded"), decision: digest, bindingID: z.uuid(), turnID: z.string().regex(/^turn_[a-zA-Z0-9_-]{1,120}$/) }),
])
const stored = z.strictObject({
  version: z.literal(1), fingerprint: digest, cancelled: z.boolean(), contract: claim, consumer: claim,
})
type Record = z.infer<typeof stored>
type Prepared = Awaited<ReturnType<typeof prepareObjective>>
type Storage = Pick<DurableObjectStorage, "transaction">
export type ObjectiveOperation = "claim" | "recover" | "cancel"
export type ObjectiveAuthorizer = (
  intent: { objectiveID: string; slot: ObjectiveSlot; digest: string; operation: ObjectiveOperation },
  txn: Pick<DurableObjectTransaction, "get">,
) => Promise<{ decision: "allow" | "deny" | "require_approval"; fingerprint: string | null }>

const key = "objective:v1"

function read(value: unknown, plan: Prepared): Record {
  const parsed = stored.safeParse(value)
  if (!parsed.success) throw new Error("objective_unavailable")
  if (parsed.data.fingerprint !== plan.fingerprint) throw new Error("objective_plan_conflict")
  return parsed.data
}

function original(task: Prepared["tasks"][ObjectiveSlot], state: ConversationState) {
  const receipt = branchReceipt(state)
  if (receipt.status !== "claimed" || state.branchTask?.digest !== task.expectedTurn) {
    throw new Error("objective_unconfirmed_order")
  }
  const binding = parseWorkspaceRepositoryBinding(receipt.binding)
  if (!sameWorkspaceRepositorySelection(binding, task.target.selection)) throw new Error("objective_branch_conflict")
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
    if (!task || task.order.slot !== slot) throw new Error("objective_unknown_slot")
    const result = await this.authorize({ objectiveID: this.plan.objectiveID, slot, operation, digest: task.digest }, txn)
    if (result.decision !== "allow" || !result.fingerprint || !digest.safeParse(result.fingerprint).success) {
      throw new Error("objective_denied")
    }
    return result.fingerprint
  }

  async admit() {
    return this.storage.transaction(async txn => {
      await this.require(txn, "contract", "claim")
      await this.require(txn, "consumer", "claim")
      const prior = await txn.get(key)
      if (prior !== undefined) return read(prior, this.plan)
      const state: Record = {
        version: 1, fingerprint: this.plan.fingerprint, cancelled: false,
        contract: { status: "ready" }, consumer: { status: "ready" },
      }
      await txn.put(key, state)
      return state
    })
  }

  /** Only the CAS winner may submit. Even a lost response before enqueue
   * leaves the claim uncertain. Neither restart nor repeated clicks resend. */
  async queueOnce(slot: ObjectiveSlot, enqueue: (order: ObjectiveOrder) => Promise<void>): Promise<boolean> {
    const won = await this.storage.transaction(async txn => {
      const [decision, previous] = await Promise.all([this.require(txn, slot, "claim"), txn.get(key)])
      const state = read(previous, this.plan)
      if (state.cancelled) throw new Error("objective_cancelled")
      if (state[slot].status !== "ready") return false
      state[slot] = { status: "uncertain", decision }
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
      return read(await txn.get(key), this.plan)[slot]
    })
    if (prior.status === "ready") return prior
    const task = this.plan.tasks[slot]
    const found = original(task, await lookup(task.target.key))
    return this.storage.transaction(async txn => {
      await this.require(txn, slot, "recover")
      const state = read(await txn.get(key), this.plan)
      const claim = state[slot]
      if (claim.status === "ready" || claim.decision !== prior.decision) throw new Error("objective_claim_changed")
      if (claim.status === "recorded") {
        if (found.turnID !== claim.turnID || found.bindingID !== claim.bindingID) throw new Error("objective_receipt_conflict")
        return claim
      }
      state[slot] = { status: "recorded", decision: prior.decision, ...found }
      await txn.put(key, stored.parse(state))
      return state[slot]
    })
  }

  /** Release only the exact parent identities for independent review. These
   * prove admission, never completion, settlement or permission to publish. */
  async reviewInputs() {
    return this.storage.transaction(async txn => {
      await this.require(txn, "contract", "recover")
      await this.require(txn, "consumer", "recover")
      const { cancelled, fingerprint, contract, consumer } = read(await txn.get(key), this.plan)
      if (cancelled) throw new Error("objective_cancelled")
      if (contract.status !== "recorded" || consumer.status !== "recorded" ||
        contract.turnID === consumer.turnID || contract.bindingID === consumer.bindingID) {
        throw new Error("objective_incomplete")
      }
      return { planSHA256: fingerprint, turns: [contract.turnID, consumer.turnID] as const }
    })
  }

  /** Stop further claims. A caller still needs the original per-turn
   * cancellation and settlement receipts for claims already made. */
  async stopClaims() {
    await this.storage.transaction(async txn => {
      await this.require(txn, "contract", "cancel")
      await this.require(txn, "consumer", "cancel")
      const state = read(await txn.get(key), this.plan)
      await txn.put(key, { ...state, cancelled: true })
    })
  }
}
