import { sha256Hex } from "../control-auth"
import { objectiveVersions } from "../objective-acceptance"
import { objectiveWorkOrder, type ObjectiveRecord } from "../objective-record"
import { approvalSchema, repositoryBinding, type RepositoryApproval } from "../objective-repository"
import { isTerminalTurn, turnDigest } from "../turn-policy"
import { TURN_WORK_ORDER_PREFIX } from "../turn-receipts"
import type { ConversationState } from "../conversation-state"
import type { AgentRef } from "../tenancy"
import { agentSettingsName } from "../vault"
import type { RepositoryHost, repositoryGrant } from "./repository-broker-authority"

type Grant = Awaited<ReturnType<typeof repositoryGrant>>
type Inspection = { record: ObjectiveRecord; repository?: ReturnType<typeof repositoryBinding.parse> }

export const admissionKey = "repository-admission:v1"

export function approvalStore(host: RepositoryHost, grant: Grant) {
  const { actor, allocation } = grant.authority
  return readApproval(host, actor, grant.owner.userID, allocation.objectiveID)
}

export async function readApproval(host: Pick<RepositoryHost, "env">, actor: AgentRef, userID: string, objectiveID: string) {
  const subject = await sha256Hex(JSON.stringify(["objective-owner-v1", actor.tenantID, actor.agentID, userID]))
  const service = host.env.SETTINGS.getByName(agentSettingsName(actor))
  async function send<T>(mode: "review" | "inspect" | "admit", approval?: RepositoryApproval, replacesApprovalID?: string) {
    const response = await service.fetch("https://settings/agent-objectives", {
      method: "POST",
      body: JSON.stringify({ tenantID: actor.tenantID, agentID: actor.agentID, objectiveID, subject, repositoryAction: { mode, approval, replacesApprovalID } }),
    })
    if (!response.ok) throw new Error("Repository broker unavailable")
    return response.json<T>()
  }
  const { record, repository } = await send<Inspection>("inspect")
  return {
    record, repository,
    save: (mode: "review" | "admit", approval: RepositoryApproval, replacesApprovalID?: string) =>
      send<{ approval: RepositoryApproval; created: boolean }>(mode, approval, replacesApprovalID),
  }
}

const digestOrder = (workOrder: ObjectiveRecord["current"]["workOrder"]) =>
  turnDigest({ delivery: "queue", text: workOrder.goal, workOrder })

export async function approvalFor(grant: Grant, record: ObjectiveRecord, pin: Pick<RepositoryApproval, "approvalID" | "sessionID">) {
  const { authority, settingsVersion, owner, digest, budgetUSD } = grant
  const { key, fingerprint, allocation, revision } = authority
  const [version, orderDigest] = await Promise.all([objectiveVersions(record), digestOrder(record.current.workOrder)])
  if (digest !== await sha256Hex(JSON.stringify([version.inputSHA256, version.criteriaSHA256]))) {
    throw new Error("Repository broker unavailable")
  }
  return approvalSchema.parse({
    ...version, approvalID: pin.approvalID, sessionID: pin.sessionID, ownerHash: owner.hash, settingsVersion,
    objectiveID: allocation.objectiveID, turnID: allocation.turnID, key, providerRevision: revision,
    fingerprint, digest, budgetUSD, orderDigest,
  })
}

export function sameApproval(left: RepositoryApproval, right: RepositoryApproval) {
  return JSON.stringify(approvalSchema.parse(left)) === JSON.stringify(approvalSchema.parse(right))
}

function matchingTurn(state: ConversationState | undefined, approval: RepositoryApproval) {
  const turn = state?.turns?.find(row => row.id === approval.turnID)
  if (!turn?.hasWorkOrder || turn.delivery !== "queue") return
  if (approval.sessionID !== turn.sessionID || turn.digest !== approval.orderDigest) return
  return turn
}

export async function repositoryStatus(storage: Pick<RepositoryHost["storage"], "get">, approval: RepositoryApproval) {
  const { turnID } = approval
  const [state, order, marker] = await Promise.all([
    storage.get<ConversationState>("state"), storage.get(TURN_WORK_ORDER_PREFIX + turnID), storage.get(admissionKey),
  ])
  const turn = matchingTurn(state, approval)
  if (!turn || marker !== approval.approvalID) return "unresolved"
  const parsed = objectiveWorkOrder.safeParse(order)
  if (!parsed.success || await digestOrder(parsed.data) !== approval.orderDigest) return "unresolved"
  if (isTerminalTurn(turn.state)) return "closed"
  return activeTurn(state, turn.state, approval) ? "running" : "unresolved"
}

function activeTurn(state: ConversationState | undefined, status: string, approval: RepositoryApproval) {
  return state?.sessionID === approval.sessionID && state.turnID === approval.turnID && state.phase === "running" &&
    (status === "running" || status === "dispatched")
}

/** Re-read both stores at the broker boundary, including immediately before
 * each provider send. Neither the host's proposed digest nor a slot is proof. */
export async function verifyRepositoryWork(host: RepositoryHost, grant: Grant) {
  const { record, repository } = await approvalStore(host, grant)
  if (!repository?.claimed) throw new Error("Repository broker unavailable")
  const approved = repository.approval
  const [expected, status] = await Promise.all([
    approvalFor(grant, record, approved), repositoryStatus(host.storage, approved),
  ])
  if (!sameApproval(expected, approved) || status !== "running") throw new Error("Repository broker unavailable")
}
