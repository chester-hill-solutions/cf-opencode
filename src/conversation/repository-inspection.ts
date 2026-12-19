import { approvalRefusal, dispatchApproval, dispatchRejection, rejectionRefusal } from "./permission-dispatch"
import {
  ALLOW_REPOSITORY_INSPECTION, USE_REPOSITORY_TOOLS, repositoryInspectionRequest,
  type RepositoryInspectionGrant, type RepositoryInspectionUse, type RepositoryPermissionSummary,
} from "../repository-inspection"
import type { ConversationState, ConversationStore, KeyValueStorage } from "../state"
import type { makeClient } from "../opencode"
import { browserQuestionTurn } from "./browser-questions"
import { turnByID } from "../turns"

type Client = ReturnType<typeof makeClient>
type Owner = { sessionID: string; turnID: string; browser?: boolean }
export type RepositoryInspectionDecision = typeof ALLOW_REPOSITORY_INSPECTION | typeof USE_REPOSITORY_TOOLS
const grantLifetimeMs = 30 * 60_000
const maxAuditedReads = 200

interface InspectionPorts {
  storage: KeyValueStorage
  store: Pick<ConversationStore, "get" | "transitionTurn" | "clearPermission">
  withClient<T>(task: (client: Client) => Promise<T>, recoverOnRejection?: boolean): Promise<T>
  withAdmissionLock<T>(task: () => Promise<T>): Promise<T>
  hasPendingRuntimeUpgrade(): Promise<boolean>
}

function inspectionTurn(state: ConversationState, owner: Owner) {
  return owner.browser ? browserQuestionTurn(state) : turnByID(state, owner.turnID)
}

function liveInspectionTurn(state: ConversationState, owner: Owner) {
  if (state.phase !== "running" || state.turnID !== owner.turnID || state.sessionID !== owner.sessionID) return undefined
  const turn = inspectionTurn(state, owner)
  return turn?.state === "running" ? turn : undefined
}

function inspectionOwner(state: ConversationState, owner: Owner) {
  const binding = state.workspaceRepository
  const turn = liveInspectionTurn(state, owner)
  return binding?.status === "bound" && turn && !turn.cancellation?.requested ? { binding, turn } : undefined
}

function redirectOwner(state: ConversationState, owner: Owner) {
  const turn = liveInspectionTurn(state, owner)
  return state.workspaceRepository?.status === "bound" ? turn : undefined
}

function activeGrant(grant: RepositoryInspectionGrant | undefined, bindingID: string, sessionID: string, now: number) {
  return grant?.bindingID === bindingID && grant.sessionID === sessionID && grant.expiresAt > now ? grant : undefined
}

function refusal(error: string): Response { return Response.json({ error }, { status: 409 }) }
function dispatchUnknown(): Response { return Response.json({ error: "permission_dispatch_unknown" }, { status: 503 }) }

function authorizeUse(grant: RepositoryInspectionGrant, request: RepositoryPermissionSummary): RepositoryInspectionUse | undefined {
  const inspection = repositoryInspectionRequest(request)
  if (!inspection || grant.expiresAt <= Date.now()) return undefined
  const prior = grant.uses.find(use => use.requestID === request.id)
  if (prior) return prior.operation === inspection.operation && prior.path === inspection.path ? prior : undefined
  return grant.uses.length < maxAuditedReads ? { ...inspection, requestID: request.id, authorizedAt: Date.now() } : undefined
}

export class ConversationRepositoryInspection {
  constructor(private readonly ports: InspectionPorts) {}

  answer(owner: Owner, requestID: string, decision: RepositoryInspectionDecision): Promise<Response> {
    return this.ports.withAdmissionLock(async () => {
      if (await this.ports.hasPendingRuntimeUpgrade()) return refusal("runtime_upgrade_pending")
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
    return this.withLiveRequest(owner, requestID, (client, request) => this.redirectShell(client, owner, request))
  }

  private async answerApproval(owner: Owner, requestID: string, state: ConversationState): Promise<Response> {
    const current = inspectionOwner(state, owner)
    if (!current || state.pending[requestID] !== owner.sessionID) return refusal("not_pending")
    // Do not mint a grant from a stale or unresolved ordinary approval.
    const blocked = await approvalRefusal(this.ports.storage, state, { sessionID: owner.sessionID, requestID })
    if (blocked === "unknown") return dispatchUnknown()
    if (blocked) return refusal("not_pending")
    return this.withLiveRequest(owner, requestID, (client, request) => this.approve(client, owner, request,
      { bindingID: current.binding.bindingID, prior: current.turn.repositoryInspection }))
  }

  private withLiveRequest(
    owner: Owner, requestID: string,
    handle: (client: Client, request: RepositoryPermissionSummary) => Promise<Response>,
  ): Promise<Response> {
    return this.ports.withClient(async client => {
      const request = await client.permission.get({ sessionID: owner.sessionID, requestID })
      if (request.id !== requestID || request.sessionID !== owner.sessionID) return refusal("not_pending")
      return handle(client, request)
    }, false)
  }

  private async redirectShell(client: Client, owner: Owner, request: RepositoryPermissionSummary): Promise<Response> {
    if (request.action !== "shell") return refusal("not_shell_permission")
    const state = await this.ports.store.get()
    if (!redirectOwner(state, owner) || state.pending[request.id] !== owner.sessionID) return refusal("not_pending")
    const outcome = await dispatchRejection(this.ports.storage, state, { sessionID: owner.sessionID, requestID: request.id },
      () => client.permission.reply({ sessionID: owner.sessionID, requestID: request.id, decision: "reject",
        message: "Use OpenCode read, grep, or glob for checkout inspection. If repository_inspect is available, use that structured tool. Keep paths inside the bound repository. Continue the original task." }))
    if (outcome === "unknown") return dispatchUnknown()
    if (outcome === "blocked") return refusal("not_pending")
    await this.ports.store.clearPermission(request.id)
    return new Response(null, { status: 204 })
  }

  private async approve(client: Client, owner: Owner, request: RepositoryPermissionSummary, scope: { bindingID: string; prior?: RepositoryInspectionGrant }): Promise<Response> {
    if (!repositoryInspectionRequest(request)) return refusal("not_repository_inspection")
    const now = Date.now()
    const prior = activeGrant(scope.prior, scope.bindingID, owner.sessionID, now)
    const grant = prior ?? { bindingID: scope.bindingID, sessionID: owner.sessionID, grantedAt: now, expiresAt: now + grantLifetimeMs, uses: scope.prior?.uses ?? [] }
    const result = await this.reply(client, owner, request, grant)
    if (result === "unknown") return dispatchUnknown()
    return result === true ? new Response(null, { status: 204 }) : refusal("repository_inspection_limit")
  }

  async apply(owner: Owner, request: RepositoryPermissionSummary): Promise<boolean> {
    if (!repositoryInspectionRequest(request) || request.sessionID !== owner.sessionID) return false
    return this.ports.withAdmissionLock(async () => {
      if (await this.ports.hasPendingRuntimeUpgrade()) return false
      const state = await this.ports.store.get()
      const current = inspectionOwner(state, owner)
      if (!current || state.pending[request.id] !== owner.sessionID) return false
      const grant = activeGrant(current.turn.repositoryInspection, current.binding.bindingID, owner.sessionID, Date.now())
      if (!grant) return false
      return (await this.ports.withClient(client => this.reply(client, owner, request, grant), false)) === true
    })
  }

  private async reply(client: Client, owner: Owner, request: RepositoryPermissionSummary, grant: RepositoryInspectionGrant): Promise<boolean | "unknown" | "blocked"> {
    const use = authorizeUse(grant, request)
    if (!use) return false
    if (use.acknowledgedAt !== undefined) return true
    const uses = grant.uses.includes(use) ? grant.uses : [...grant.uses, use]
    if (!await this.ports.store.transitionTurn(owner.turnID, { repositoryInspection: { ...grant, uses } })) return false
    const state = await this.ports.store.get()
    const current = inspectionOwner(state, owner)
    if (current?.binding.bindingID !== grant.bindingID || state.pending[request.id] !== owner.sessionID || grant.expiresAt <= Date.now()) return false
    const outcome = await dispatchApproval(this.ports.storage, state, { sessionID: owner.sessionID, requestID: request.id },
      () => client.permission.reply({ sessionID: owner.sessionID, requestID: request.id, decision: "once" }))
    if (outcome !== "sent") return outcome
    await this.ports.store.transitionTurn(owner.turnID, { repositoryInspection: {
      ...grant, uses: uses.map(item => item.requestID === request.id ? { ...item, acknowledgedAt: Date.now() } : item),
    } })
    await this.ports.store.clearPermission(request.id)
    return true
  }
}
