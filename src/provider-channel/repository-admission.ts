import { approvalSchema, type RepositoryApproval } from "../objective-repository"
import { parseConversationKey, type AgentRef } from "../tenancy"
import { ownerIdentity } from "../workspace-owner-identity"
import { ConversationStore } from "../state"
import { newTurn } from "../turns"
import { sameWorkspaceRepositorySelection, type WorkspaceRepositoryBinding, type WorkspaceRepositoryReceipt } from "../workspace-repository"
import { admissionKey, approvalFor, approvalStore, readApproval, repositoryStatus, sameApproval } from "./repository-approval"
import { denied, repositoryGrant, type RepositoryHost } from "./repository-broker-authority"
import { brokerState } from "./repository-turn"

export type { RepositoryApproval }
type Review = { userID: string; expectedRevision: number; sessionID: string; replacesApprovalID?: string }

/** Private host boundary. The verifier supplies the signed-in owner's identity
 * and reviewed revision independently of the delegated branch credential. */
export async function reviewRepository(host: RepositoryHost, review: Review): Promise<RepositoryApproval> {
  const grant = await repositoryGrant(host)
  if (review.userID !== grant.owner.userID) throw denied()
  const store = await approvalStore(host, grant)
  if (review.expectedRevision !== store.record.current.revision) throw denied()
  const pin = { approvalID: crypto.randomUUID(), sessionID: review.sessionID }
  const approval = await approvalFor(grant, store.record, pin)
  const saved = await store.save("review", approval, review.replacesApprovalID)
  return approvalSchema.parse(saved.approval)
}

function sameCheckout(receipt: WorkspaceRepositoryBinding | undefined, target: WorkspaceRepositoryReceipt) {
  return receipt?.status === "bound" && receipt.bindingID === target.bindingID && receipt.baseCommit === target.baseCommit &&
    sameWorkspaceRepositorySelection(receipt, target)
}

async function freshCheckout(txn: DurableObjectTransaction, target: WorkspaceRepositoryReceipt) {
  const store = new ConversationStore(txn)
  const [state, existing] = await Promise.all([store.get(), txn.get(brokerState)])
  if (existing || state.turnID || state.sessionID || state.turns?.length || state.queue?.length) throw denied()
  if (!sameCheckout(state.workspaceRepository, target)) throw denied()
  return store
}

function checkedApproval(reviewed: RepositoryApproval) {
  const parsed = approvalSchema.safeParse(reviewed)
  if (!parsed.success) throw denied()
  return parsed.data
}

/** Consume exactly once in Settings before Work. An interruption between
 * stores leaves a spent attempt. Reopening cannot create a second Work turn. */
export async function admitRepository(host: RepositoryHost, reviewed: RepositoryApproval) {
  const approval = checkedApproval(reviewed)
  const grant = await repositoryGrant(host)
  const saved = await approvalStore(host, grant)
  if (!saved.repository || !sameApproval(saved.repository.approval, approval)) throw denied()
  if (!sameApproval(await approvalFor(grant, saved.record, approval), approval)) throw denied()
  const { turnID, sessionID } = approval
  const original = { turnID, sessionID, created: false }
  if (saved.repository.claimed) return original
  const { receipt } = grant.authority
  try {
    await host.storage.transaction(async txn => { await freshCheckout(txn, receipt) })
  } catch {
    // A competing admission may already have installed the exact same turn.
    const latest = await approvalStore(host, grant)
    if (latest.repository?.claimed && sameApproval(approval, latest.repository.approval)) return original
    throw denied()
  }
  const claim = await saved.save("admit", approval)
  if (!claim.created) return original
  await host.storage.transaction(async txn => {
    const store = await freshCheckout(txn, receipt)
    const turn = newTurn({ delivery: "queue", state: "running", digest: approval.orderDigest })
    const result = await store.beginTurn({ ...turn, id: turnID, sessionID }, { active: true, workOrder: saved.record.current.workOrder })
    if (result.kind !== "created") throw denied()
    await txn.put(admissionKey, approval.approvalID)
    await store.patch({ phase: "running", sessionID })
  })
  return { turnID, sessionID, created: true }
}

type RecoveryHost = Pick<RepositoryHost, "env"> & {
  storageFor(key: string): Pick<RepositoryHost["storage"], "get">
}

function inScope(approval: RepositoryApproval, agent: AgentRef, objectiveID: string) {
  const scope = parseConversationKey(approval.key)
  return scope?.agentID === agent.agentID && scope.tenantID === agent.tenantID && approval.objectiveID === objectiveID
}

/** Read-only recovery via the original owner and goal. A receipt grants
 * neither provider access nor permission to reconstruct absent Work. */
export async function recoverRepository(host: RecoveryHost,
  { agent, userID, objectiveID }: { agent: AgentRef; userID: string; objectiveID: string }) {
  const owner = await ownerIdentity(host.env, agent)
  if (!owner || owner.userID !== userID) throw denied()
  const { repository } = await readApproval(host, agent, userID, objectiveID)
  if (!repository?.claimed || repository.approval.ownerHash !== owner.hash) throw denied()
  if (!inScope(repository.approval, agent, objectiveID)) throw denied()
  const state = await repositoryStatus(host.storageFor(repository.approval.key), repository.approval)
  if ((await ownerIdentity(host.env, agent))?.hash !== owner.hash) throw denied()
  return { turnID: repository.approval.turnID, state }
}
