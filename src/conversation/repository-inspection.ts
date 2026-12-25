import {
  ALLOW_REPOSITORY_INSPECTION, USE_REPOSITORY_TOOLS,
  type RepositoryInspectionGrant, type RepositoryPermissionSummary,
} from "../repository-inspection"
import type { ConversationStore } from "../state"
import type { makeClient } from "../opencode"
import { backend } from "../blood/backend"

type Client = ReturnType<typeof makeClient>
type Owner = { sessionID: string; turnID: string }
export type RepositoryInspectionDecision = typeof ALLOW_REPOSITORY_INSPECTION | typeof USE_REPOSITORY_TOOLS

interface InspectionPorts {
  store: Pick<ConversationStore, "get" | "transitionTurn" | "clearPermission">
  withClient<T>(task: (client: Client) => Promise<T>, recoverOnRejection?: boolean): Promise<T>
  withAdmissionLock<T>(task: () => Promise<T>): Promise<T>
  hasPendingRuntimeUpgrade(): Promise<boolean>
}

function refusalResponse(plan: { status: number; error: string }): Response {
  return Response.json({ error: plan.error }, { status: plan.status })
}

export class ConversationRepositoryInspection {
  constructor(private readonly ports: InspectionPorts) {}

  answer(owner: Owner, requestID: string, decision: RepositoryInspectionDecision): Promise<Response> {
    return this.ports.withAdmissionLock(async () => {
      const upgrade = backend.repositoryInspectionUpgradeGate({
        pending: await this.ports.hasPendingRuntimeUpgrade(),
      })
      if (upgrade.action !== "continue") return refusalResponse(upgrade)
      const state = await this.ports.store.get()
      const gate = backend.repositoryInspectionOwnerGate({ state, owner, requestID })
      if (gate.action !== "continue") return refusalResponse(gate)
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
        return this.approve(client, owner, request, { bindingID: gate.bindingID, prior: gate.prior ?? undefined })
      }, false)
    })
  }

  private async redirectShell(client: Client, owner: Owner, request: RepositoryPermissionSummary): Promise<Response> {
    const precheck = backend.repositoryInspectionRedirectGate({ request })
    if (precheck.action !== "continue") return refusalResponse(precheck)
    const state = await this.ports.store.get()
    const gate = backend.repositoryInspectionOwnerGate({ state, owner, requestID: request.id })
    if (gate.action !== "continue") return refusalResponse(gate)
    const plan = backend.repositoryInspectionRedirectPlan({ sessionID: owner.sessionID, requestID: request.id })
    await client.permission.reply(plan.permissionReply)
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
    const result = backend.repositoryInspectionResultPlan({ ok })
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
      return this.ports.withClient(client => this.reply(client, owner, request, prior), false)
    })
  }

  private async reply(
    client: Client,
    owner: Owner,
    request: RepositoryPermissionSummary,
    grant: RepositoryInspectionGrant,
  ): Promise<boolean> {
    const plan = backend.repositoryInspectionReplyPlan({
      request, grant, sessionID: owner.sessionID, now: Date.now(),
    })
    if (plan.action === "failed") return false
    if (plan.action === "acknowledged") return true
    if (!plan.repositoryInspection || !plan.permissionReply) return false
    if (!await this.ports.store.transitionTurn(owner.turnID, { repositoryInspection: plan.repositoryInspection })) return false
    const state = await this.ports.store.get()
    const gate = backend.repositoryInspectionReplyGate({
      state, owner, requestID: request.id, grant, now: Date.now(),
    })
    if (!gate.ok) return false
    await client.permission.reply(plan.permissionReply)
    const ack = backend.repositoryInspectionAckPlan({
      grant: plan.repositoryInspection, requestID: request.id, now: Date.now(),
    })
    if (!ack.repositoryInspection) return false
    await this.ports.store.transitionTurn(owner.turnID, { repositoryInspection: ack.repositoryInspection })
    await this.ports.store.clearPermission(request.id)
    return true
  }
}
