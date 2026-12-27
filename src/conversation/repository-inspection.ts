import { approvalRefusal, dispatchApproval, dispatchRejection, rejectionRefusal } from "./permission-dispatch"
import { browserQuestionTurn } from "./browser-questions"
import { turnByID } from "../turns"
import {
  ALLOW_REPOSITORY_INSPECTION, USE_REPOSITORY_TOOLS,
  type RepositoryInspectionGrant, type RepositoryPermissionSummary,
} from "../repository-inspection"
import type { ConversationState, ConversationStore, KeyValueStorage } from "../state"
import type { makeClient } from "../opencode"
import { repositoryInspectionBackend as backend } from "../blood/api-repository-inspection"

type Client = ReturnType<typeof makeClient>
type Owner = { sessionID: string; turnID: string; browser?: boolean }
export type RepositoryInspectionDecision = typeof ALLOW_REPOSITORY_INSPECTION | typeof USE_REPOSITORY_TOOLS

interface InspectionPorts {
  storage: KeyValueStorage
  store: Pick<ConversationStore, "get" | "transitionTurn" | "clearPermission">
  withClient<T>(task: (client: Client) => Promise<T>, recoverOnRejection?: boolean): Promise<T>
  withAdmissionLock<T>(task: () => Promise<T>): Promise<T>
  hasPendingRuntimeUpgrade(): Promise<boolean>
}

function refusalResponse(plan: { status: number; error: string }): Response {
  return Response.json({ error: plan.error }, { status: plan.status })
}

function browserOwnerUnavailable(state: ConversationState, owner: Owner) {
  return owner.browser && !browserQuestionTurn(state)
}

function inspectionTurn(state: ConversationState, owner: Owner) {
  return owner.browser ? browserQuestionTurn(state) : turnByID(state, owner.turnID)
}

function liveInspectionTurn(state: ConversationState, owner: Owner) {
  if (state.phase !== "running" || state.turnID !== owner.turnID || state.sessionID !== owner.sessionID) return undefined
  const turn = inspectionTurn(state, owner)
  return turn?.state === "running" ? turn : undefined
}

function redirectOwner(state: ConversationState, owner: Owner) {
  const turn = liveInspectionTurn(state, owner)
  return state.workspaceRepository?.status === "bound" ? turn : undefined
}

function refusal(error: string): Response { return Response.json({ error }, { status: 409 }) }
function dispatchUnknown(): Response { return Response.json({ error: "permission_dispatch_unknown" }, { status: 503 }) }

export class ConversationRepositoryInspection {
  constructor(private readonly ports: InspectionPorts) {}

  answer(owner: Owner, requestID: string, decision: RepositoryInspectionDecision): Promise<Response> {
    return this.ports.withAdmissionLock(async () => {
      const upgrade = backend.repositoryInspectionUpgradeGate({
        pending: await this.ports.hasPendingRuntimeUpgrade(),
      })
      if (upgrade.action !== "continue") return refusalResponse(upgrade)
      const state = await this.ports.store.get()
      return decision === USE_REPOSITORY_TOOLS
        ? this.answerRedirect(owner, requestID, state)
        : this.answerApproval(owner, requestID, state)
    })
  }

  private async answerRedirect(owner: Owner, requestID: string, state: ConversationState): Promise<Response> {
    if (!redirectOwner(state, owner) || state.pending[requestID] !== owner.sessionID) return refusal("not_pending")
    // The shell redirect is a non-effectful rejection: it may clear a stopped
    // pending request, but an unresolved dispatch stays unknown.
    const fence = await rejectionRefusal(this.ports.storage, state, { sessionID: owner.sessionID, requestID })
    if (fence === "unknown") return dispatchUnknown()
    if (fence) return refusal("not_pending")
    return this.withLiveRequest(owner, requestID, USE_REPOSITORY_TOOLS)
  }

  private async answerApproval(owner: Owner, requestID: string, state: ConversationState): Promise<Response> {
    if (browserOwnerUnavailable(state, owner)) return refusal("not_pending")
    const gate = backend.repositoryInspectionOwnerGate({ state, owner, requestID })
    if (gate.action !== "continue") return refusalResponse(gate)
    // Do not mint a grant from a stale or unresolved ordinary approval.
    const blocked = await approvalRefusal(this.ports.storage, state, { sessionID: owner.sessionID, requestID })
    if (blocked === "unknown") return dispatchUnknown()
    if (blocked) return refusal("not_pending")
    return this.withLiveRequest(owner, requestID, ALLOW_REPOSITORY_INSPECTION,
      { bindingID: gate.bindingID, prior: gate.prior ?? undefined })
  }

  private withLiveRequest(owner: Owner, requestID: string, decision: RepositoryInspectionDecision,
    scope?: { bindingID: string; prior?: RepositoryInspectionGrant }): Promise<Response> {
    return this.ports.withClient(async client => {
      const request = await client.permission.get({ sessionID: owner.sessionID, requestID })
      const clientGate = backend.repositoryInspectionClientGate({
        request, requestID, sessionID: owner.sessionID, decision,
      })
      if (clientGate.action === "invalid_request") {
        throw new TypeError("Cannot read properties of null or undefined (reading 'id')")
      }
      if (clientGate.action === "reply") return refusalResponse(clientGate)
      if (clientGate.action === "redirect") return this.redirectShell(client, owner, request)
      if (!scope) return refusal("not_pending")
      return this.approve(client, owner, request, scope)
    }, false)
  }

  private async redirectShell(client: Client, owner: Owner, request: RepositoryPermissionSummary): Promise<Response> {
    const precheck = backend.repositoryInspectionRedirectGate({ request })
    if (precheck.action !== "continue") return refusalResponse(precheck)
    const state = await this.ports.store.get()
    if (!redirectOwner(state, owner) || state.pending[request.id] !== owner.sessionID) return refusal("not_pending")
    const plan = backend.repositoryInspectionRedirectPlan({ sessionID: owner.sessionID, requestID: request.id })
    const outcome = await dispatchRejection(this.ports.storage, state, { sessionID: owner.sessionID, requestID: request.id },
      () => client.permission.reply(plan.permissionReply))
    if (outcome === "unknown") return dispatchUnknown()
    if (outcome === "blocked") return refusal("not_pending")
    await this.ports.store.clearPermission(plan.clearPermission)
    return new Response(null, { status: plan.status })
  }

  private async approve(
    client: Client,
    owner: Owner,
    request: RepositoryPermissionSummary,
    scope: { bindingID: string; prior?: RepositoryInspectionGrant },
  ): Promise<Response> {
    const requestGate = backend.repositoryInspectionRequestGate({ request })
    if (requestGate.action !== "continue") return refusalResponse(requestGate)
    const now = Date.now()
    const grantPlan = backend.repositoryInspectionGrantPlan({
      prior: scope.prior ?? null,
      bindingID: scope.bindingID,
      sessionID: owner.sessionID,
      now,
    })
    const ok = await this.reply(client, owner, request, grantPlan.grant)
    if (ok === "unknown") return dispatchUnknown()
    const result = backend.repositoryInspectionResultPlan({ ok: ok === true })
    return result.action === "no_content"
      ? new Response(null, { status: result.status })
      : refusalResponse(result)
  }

  async apply(owner: Owner, request: RepositoryPermissionSummary): Promise<boolean> {
    const applyGate = backend.repositoryInspectionApplyGate({ request, sessionID: owner.sessionID })
    if (!applyGate.ok) return false
    return this.ports.withAdmissionLock(async () => {
      const upgrade = backend.repositoryInspectionUpgradeGate({
        pending: await this.ports.hasPendingRuntimeUpgrade(),
      })
      if (upgrade.action !== "continue") return false
      const state = await this.ports.store.get()
      if (browserOwnerUnavailable(state, owner)) return false
      const gate = backend.repositoryInspectionOwnerGate({ state, owner, requestID: request.id })
      if (gate.action !== "continue") return false
      const active = backend.repositoryInspectionActiveGrant({
        grant: gate.prior ?? null,
        bindingID: gate.bindingID,
        sessionID: owner.sessionID,
        now: Date.now(),
      })
      const prior = gate.prior
      if (!active.active || !prior) return false
      return (await this.ports.withClient(client => this.reply(client, owner, request, prior), false)) === true
    })
  }

  private async reply(
    client: Client,
    owner: Owner,
    request: RepositoryPermissionSummary,
    grant: RepositoryInspectionGrant,
  ): Promise<boolean | "unknown" | "blocked"> {
    const plan = backend.repositoryInspectionReplyPlan({
      request, grant, sessionID: owner.sessionID, now: Date.now(),
    })
    if (plan.action === "failed") return false
    if (plan.action === "acknowledged") return true
    if (!plan.repositoryInspection || !plan.permissionReply) return false
    if (!await this.ports.store.transitionTurn(owner.turnID, { repositoryInspection: plan.repositoryInspection })) return false
    const state = await this.ports.store.get()
    if (browserOwnerUnavailable(state, owner)) return false
    const gate = backend.repositoryInspectionReplyGate({
      state, owner, requestID: request.id, grant, now: Date.now(),
    })
    if (!gate.ok) return false
    const reply = plan.permissionReply
    const outcome = await dispatchApproval(this.ports.storage, state, { sessionID: owner.sessionID, requestID: request.id },
      () => client.permission.reply(reply))
    if (outcome !== "sent") return outcome
    const ack = backend.repositoryInspectionAckPlan({
      grant: plan.repositoryInspection, requestID: request.id, now: Date.now(),
    })
    if (!ack.repositoryInspection) return false
    await this.ports.store.transitionTurn(owner.turnID, { repositoryInspection: ack.repositoryInspection })
    await this.ports.store.clearPermission(request.id)
    return true
  }
}
