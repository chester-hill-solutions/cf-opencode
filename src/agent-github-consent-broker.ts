/**
 * Durable hosted delegation for one fixed GitHub repository inspection.
 *
 * The existing GitHub connection DO owns the connection metadata, ciphertext
 * and now the CHS durable delegation ledger. Every consent transition runs in
 * one DO storage transaction; approval and admission recheck the current
 * connection revision and credential expiry inside that transaction through
 * the host callback. No raw credential leaves this module and no caller input
 * is trusted as identity or authority.
 */

import { inspectGitHubRepository } from "@chester-hill-solutions/credential-catalog"
import {
  classifyInspectResult,
  createGitHubInspectExecutor,
  describeCredentialReference,
  normalizeGitHubRepositoryResource,
  GITHUB_INSPECT_OPERATION,
  parseGitHubInspectRequest,
  PILOT_REFERENCE,
  SAFE_INSPECT_REASONS,
  type SafeInspectReason,
  type SafeInspectResult,
} from "@chester-hill-solutions/credential-broker"
import {
  createCredentialOperation,
  createDelegationLedger,
  createKeyValueDelegationStore,
  PILOT_PENDING_TTL_MS,
  sameDelegationBinding,
  type CredentialOperationAdmissionDecision,
  type DelegationAttempt,
  type DelegationBinding,
  type DelegationCurrent,
  type DelegationIdentity,
  type DelegationLedger,
  type DelegationRefusal,
  type DelegationStatus,
  type DelegationStorePort,
  type VaultKeyValueStorage,
} from "@chester-hill-solutions/vault/core"

import {
  agentGithubConsentStatus,
  boundIdentityMatches,
  consentLeaseId,
  GITHUB_CONSENT_CREDENTIAL_REF,
  GITHUB_CONSENT_DELEGATION_PREFIX,
  GITHUB_CONSENT_METADATA_KEY,
  GITHUB_CONSENT_OPERATION,
  GITHUB_CONSENT_POLICY_REVISION,
  githubConsentView,
  parseGithubConsentCommand,
  type GithubConsentAuthority,
  type GithubConsentCommand,
  type GithubConsentView,
} from "./agent-credential-consent"
import {
  currentGithubConsentAccess,
  githubResponse,
  type GithubConnection,
} from "./agent-github"
import type { GithubAppBinding } from "./agent-github-flow"
import { githubAppSelected } from "./github-app"
import type { Env } from "./env"
import { logEvent } from "./log"
import type { AgentRef } from "./tenancy"
import { accountVault } from "./vault"

export type StoredGithubConnection = GithubConnection & { binding?: GithubAppBinding }

interface ConsentBroker {
  env: Env
  agent: AgentRef
  workspaceId: string
  storage: DurableObjectStorage
  value: unknown
}

interface RefusalSpec {
  status: number
  error: string
  code?: string
}

interface UseOutcome {
  refusal?: DelegationRefusal
  attemptId?: string
}

const consentDenied = () => githubResponse(403, { error: "GitHub access denied." })
const consentNotFound = () => githubResponse(404, { error: "Consent request not found." })
const consentUnavailable = () => githubResponse(503, { error: "GitHub inspection is unavailable." })
const consentDisabled = () => githubResponse(404, { error: "Not found." })
const consentStale = () => githubResponse(409, { error: "The GitHub connection or your approval changed. Reload and try again.", code: "stale" })
const consentSetupRequired = () => githubResponse(409, {
  error: "Connect GitHub in Settings before requesting repository inspection.",
  code: "github_setup_required",
})

const REFUSAL_SPECS: Record<DelegationRefusal, RefusalSpec> = {
  not_found: { status: 404, error: "Consent request not found." },
  wrong_approver: { status: 403, error: "GitHub access denied." },
  binding_mismatch: { status: 403, error: "GitHub access denied." },
  stale: { status: 409, error: "The GitHub connection or your approval changed. Reload and try again.", code: "stale" },
  expired: { status: 410, error: "This consent request expired.", code: "expired" },
  consumed: { status: 409, error: "This consent was already used.", code: "consumed" },
  revoked: { status: 403, error: "Access was revoked.", code: "revoked" },
  not_pending: { status: 409, error: "This request is no longer pending.", code: "not_pending" },
  not_approved: { status: 403, error: "This request does not have active approval.", code: "lease_inactive" },
  lease_inactive: { status: 403, error: "This request does not have active approval.", code: "lease_inactive" },
  duplicate_operation: { status: 409, error: "This operation ID was already used with different bindings.", code: "duplicate_operation" },
  duplicate_request: { status: 409, error: "This request ID already exists.", code: "duplicate_request" },
  already_finished: { status: 409, error: "This attempt is already finished.", code: "already_finished" },
}

async function metadata(storage: Pick<DurableObjectStorage, "get">): Promise<StoredGithubConnection> {
  return await storage.get<StoredGithubConnection>(GITHUB_CONSENT_METADATA_KEY) ?? { revision: "initial", connection: null }
}

function expiryAllows(connection: NonNullable<GithubConnection["connection"]>, now: number): boolean {
  return connection.expiresAt === undefined || connection.expiresAt > now
}

function appGrantApplies(
  env: Env,
  binding: GithubAppBinding | undefined,
  connection: NonNullable<GithubConnection["connection"]>,
): binding is GithubAppBinding {
  return Boolean(binding && binding.appID === env.GITHUB_APP_ID && connection.expiresAt && connection.expiresAt > Date.now())
}

/** Existing PAT/App inspection contract, shared with the browser check route. */
export async function inspectGrant(env: Env, saved: StoredGithubConnection, token: string) {
  const { connection, binding } = saved
  const refused = { ok: false, reason: "insufficient_scope" } as const
  if (!connection) return refused
  if (!binding && !connection.expiresAt && token.startsWith("github_pat_")) {
    const inspected = await inspectGitHubRepository(token, connection.resource)
    return inspected.ok ? { ok: true } as const : { ok: false, reason: inspected.reason } as const
  }
  if (!appGrantApplies(env, binding, connection)) return refused
  const selected = await githubAppSelected(env, token, connection.resource, binding)
  return selected ? { ok: true } as const : refused
}

function connectionState(
  saved: StoredGithubConnection,
  binding: DelegationBinding,
  now: number,
): "ok" | "stale" | "expired" {
  const connection = saved.connection
  if (!connection || saved.revision !== binding.credentialRevision ||
    connection.resource.toLowerCase() !== binding.resource) return "stale"
  return expiryAllows(connection, now) ? "ok" : "expired"
}

function bindingChecks(
  saved: StoredGithubConnection,
  binding: DelegationBinding,
  agent: AgentRef,
  workspaceId: string,
): boolean {
  return [
    Boolean(saved.connection),
    saved.revision === binding.credentialRevision,
    binding.policyRevision === GITHUB_CONSENT_POLICY_REVISION,
    binding.operation === GITHUB_CONSENT_OPERATION,
    binding.reference === PILOT_REFERENCE,
    binding.credentialRef === GITHUB_CONSENT_CREDENTIAL_REF,
    binding.identity.tenantId === agent.tenantID,
    binding.identity.agentId === agent.agentID,
    binding.identity.workspaceId === workspaceId,
  ].every(Boolean)
}

function validStoredConnection(input: {
  saved: StoredGithubConnection
  binding: DelegationBinding
  agent: AgentRef
  workspaceId: string
  now: number
}): boolean {
  const { saved, binding, agent, workspaceId, now } = input
  return bindingChecks(saved, binding, agent, workspaceId) && connectionState(saved, binding, now) === "ok"
}

function createConsentLedger(
  agent: AgentRef,
  workspaceId: string,
  storage: DurableObjectStorage,
): DelegationLedger {
  const recheckCurrent = async (binding: DelegationBinding, txn: VaultKeyValueStorage) => {
    const saved = await txn.get<StoredGithubConnection>(GITHUB_CONSENT_METADATA_KEY)
    const valid = saved ? validStoredConnection({ saved, binding, agent, workspaceId, now: Date.now() }) : false
    if (!saved || !valid) return null
    const connection = saved.connection
    const credentialExpiresAt = connection ? connection.expiresAt ?? null : null
    return {
      identity: { ...binding.identity },
      credentialRevision: saved.revision,
      policyRevision: binding.policyRevision,
      credentialExpiresAt,
    } satisfies DelegationCurrent
  }
  const port: DelegationStorePort = createKeyValueDelegationStore(storage, {
    scope: workspaceId,
    prefix: GITHUB_CONSENT_DELEGATION_PREFIX,
    recheckCurrent,
  })
  return createDelegationLedger(port)
}

function callerIdentity(broker: ConsentBroker, authority: GithubConsentAuthority, authorityExpiresAt: number): DelegationIdentity {
  return {
    tenantId: broker.agent.tenantID,
    workspaceId: broker.workspaceId,
    agentId: broker.agent.agentID,
    userId: authority.userID,
    sessionId: authority.sessionID,
    authorityExpiresAt,
  }
}

function currentFor(broker: ConsentBroker, command: GithubConsentCommand, binding: DelegationBinding): DelegationCurrent {
  return {
    identity: callerIdentity(broker, command.authority, binding.identity.authorityExpiresAt),
    credentialRevision: binding.credentialRevision,
    policyRevision: binding.policyRevision,
    credentialExpiresAt: binding.credentialExpiresAt ?? null,
  }
}

function safeReason(value: string | undefined): SafeInspectReason {
  return value !== undefined && (SAFE_INSPECT_REASONS as readonly string[]).includes(value)
    ? value as SafeInspectReason : "bad_response"
}

function refusalResponse(reason: DelegationRefusal): Response {
  const spec = REFUSAL_SPECS[reason]
  return githubResponse(spec.status, { error: spec.error, ...(spec.code === undefined ? {} : { code: spec.code }) })
}

function replayAttemptResponse(attempt: DelegationAttempt): Response {
  if (attempt.state === "succeeded") return githubResponse(200, { accessible: true, receiptId: attempt.id })
  if (attempt.state === "refused") {
    return githubResponse(200, { accessible: false, reason: safeReason(attempt.reason), receiptId: attempt.id })
  }
  return githubResponse(202, { outcome: "uncertain", receiptId: attempt.id })
}

function ownedStatus(status: DelegationStatus, authority: GithubConsentAuthority, agent: AgentRef, workspaceId: string): boolean {
  return boundIdentityMatches(status.request.binding.identity, authority, agent, workspaceId)
}

function ownedByAgent(status: DelegationStatus, agent: AgentRef, workspaceId: string): boolean {
  const identity = status.request.binding.identity
  return identity.tenantId === agent.tenantID && identity.agentId === agent.agentID && identity.workspaceId === workspaceId
}

async function listConsents(
  ledger: DelegationLedger,
  now: number,
): Promise<Response> {
  const history = await ledger.history(now)
  const items: GithubConsentView[] = history.map(githubConsentView).reverse()
  return githubResponse(200, { items } satisfies { items: GithubConsentView[] })
}

/** Local metadata only: availability is not authorization or a live GitHub check. */
async function discoverConsent(broker: ConsentBroker): Promise<Response> {
  const descriptor = describeCredentialReference(PILOT_REFERENCE)
  if (!descriptor?.operations.includes(GITHUB_INSPECT_OPERATION)) return consentUnavailable()
  const { connection } = await metadata(broker.storage)
  const resource = connection && normalizeGitHubRepositoryResource(connection.resource)
  if (connection && !resource) return consentUnavailable()
  const state = !connection ? "missing" : expiryAllows(connection, Date.now()) ? "approval_required" : "expired"
  return githubResponse(200, {
    ref: descriptor.ref, provider: descriptor.provider, operation: GITHUB_INSPECT_OPERATION,
    state, resource, setupPath: "/settings/#github",
  })
}

async function requestConsent(
  broker: ConsentBroker,
  command: GithubConsentCommand,
  action: Extract<GithubConsentCommand["action"], { method: "CONSENT_REQUEST" }>,
): Promise<Response> {
  const parsed = parseGitHubInspectRequest({
    ref: action.ref, operation: action.operation, resource: action.resource,
  }, broker.workspaceId)
  if (!parsed.ok) return githubResponse(400, { error: "Invalid GitHub inspection request.", code: parsed.reason })
  const saved = await metadata(broker.storage)
  if (!saved.connection) return consentSetupRequired()
  if (saved.connection.resource.toLowerCase() !== parsed.request.resource) {
    return githubResponse(409, {
      error: "The requested repository does not match the saved GitHub connection.",
      code: "resource_mismatch",
    })
  }
  const now = Date.now()
  if (!expiryAllows(saved.connection, now)) return consentStale()
  if (action.sessionExpiresAt <= now) return refusalResponse("expired")
  const identity = callerIdentity(broker, command.authority, Math.min(action.sessionExpiresAt, now + PILOT_PENDING_TTL_MS))
  const binding: DelegationBinding = {
    identity,
    approverId: command.authority.userID,
    issuer: "aboiteau-host",
    reference: parsed.request.reference.ref,
    credentialRef: parsed.request.reference.credentialRef,
    credentialRevision: saved.revision,
    policyRevision: GITHUB_CONSENT_POLICY_REVISION,
    operation: parsed.request.operation,
    resource: parsed.request.resource,
    credentialExpiresAt: saved.connection.expiresAt ?? null,
  }
  const ledger = createConsentLedger(broker.agent, broker.workspaceId, broker.storage)
  const issued = await ledger.issue({ id: action.requestId, binding, now })
  if (!issued.ok) return refusalResponse(issued.reason)
  const status = await ledger.status(action.requestId, now)
  return status ? githubResponse(200, agentGithubConsentStatus(githubConsentView(status))) : consentUnavailable()
}

async function loadConsentStatus(input: {
  broker: ConsentBroker
  command: GithubConsentCommand
  requestId: string
  now: number
  check: "authority" | "agent"
}): Promise<{ ledger: DelegationLedger; status: DelegationStatus } | Response> {
  const { broker, command, requestId, now, check } = input
  const ledger = createConsentLedger(broker.agent, broker.workspaceId, broker.storage)
  const status = await ledger.status(requestId, now)
  const owned = status && (check === "authority"
    ? ownedStatus(status, command.authority, broker.agent, broker.workspaceId)
    : ownedByAgent(status, broker.agent, broker.workspaceId))
  if (!status || !owned) return consentNotFound()
  return { ledger, status }
}

async function statusConsent(
  broker: ConsentBroker,
  command: GithubConsentCommand,
  requestId: string,
): Promise<Response> {
  const loaded = await loadConsentStatus({ broker, command, requestId, now: Date.now(), check: "authority" })
  if (loaded instanceof Response) return loaded
  return githubResponse(200, agentGithubConsentStatus(githubConsentView(loaded.status)))
}

function ledgerRefusal(result: { ok: true } | { ok: false; reason: DelegationRefusal }): DelegationRefusal | undefined {
  return result.ok ? undefined : result.reason
}

function closedLeaseRefusal(lease: DelegationStatus["lease"], refuseExpired: boolean): DelegationRefusal | undefined {
  const state = lease?.state
  if (state === "consumed") return "consumed"
  if (refuseExpired && state === "expired") return "expired"
  return undefined
}

async function closeConsent(
  ledger: DelegationLedger,
  status: DelegationStatus,
  now: number,
  options: { refuseExpired: boolean },
): Promise<DelegationRefusal | undefined> {
  if (status.request.state === "pending") {
    return ledgerRefusal(await ledger.cancel({ requestId: status.request.id, now }))
  }
  const lease = status.lease
  if (lease && lease.state === "active") {
    return ledgerRefusal(await ledger.release({ leaseId: lease.id, now }))
  }
  if (status.request.state !== "approved") return undefined
  return closedLeaseRefusal(lease, options.refuseExpired)
}

async function closeConsentFor(input: {
  broker: ConsentBroker
  command: GithubConsentCommand
  requestId: string
  check: "authority" | "agent"
  refuseExpired: boolean
  ownerView: boolean
}): Promise<Response> {
  const { broker, command, requestId, check, refuseExpired, ownerView } = input
  const now = Date.now()
  const loaded = await loadConsentStatus({ broker, command, requestId, now, check })
  if (loaded instanceof Response) return loaded
  const refusal = await closeConsent(loaded.ledger, loaded.status, now, { refuseExpired })
  if (refusal) return refusalResponse(refusal)
  const after = await loaded.ledger.status(requestId, now)
  if (!after) return consentUnavailable()
  const view = githubConsentView(after)
  return githubResponse(200, ownerView ? view : agentGithubConsentStatus(view))
}

function consentLeaseRefusal(status: DelegationStatus): DelegationRefusal | undefined {
  if (status.request.state !== "approved") {
    if (status.request.state === "pending") return "not_approved"
    return status.request.state === "expired" ? "expired" : "lease_inactive"
  }
  if (!status.lease) return "lease_inactive"
  if (status.lease.state === "active") return undefined
  if (status.lease.state === "revoked") return "revoked"
  return status.lease.state === "expired" ? "expired" : "consumed"
}

async function replayExistingAttempt(
  broker: ConsentBroker,
  status: DelegationStatus,
  action: Extract<GithubConsentCommand["action"], { method: "CONSENT_USE" }>,
  now: number,
): Promise<Response | undefined> {
  const existing = status.attempts.find(attempt => attempt.operationId === action.operationId)
  if (!existing) return undefined
  if (existing.requestId !== status.request.id || !sameDelegationBinding(existing.binding, status.request.binding)) {
    return refusalResponse("duplicate_operation")
  }
  const saved = await metadata(broker.storage)
  if (!validStoredConnection({ ...broker, saved, binding: status.request.binding, now })) return consentStale()
  return replayAttemptResponse(existing)
}

async function consentConnectionCurrent(
  broker: ConsentBroker,
  command: GithubConsentCommand,
  binding: DelegationBinding,
): Promise<boolean> {
  if (!await currentGithubConsentAccess(broker.env, broker.agent, command.authority, "CONSENT_USE")) return false
  return connectionState(await metadata(broker.storage), binding, Date.now()) === "ok"
}

async function consentAuthorize(input: {
  broker: ConsentBroker
  command: GithubConsentCommand
  ledger: DelegationLedger
  action: Extract<GithubConsentCommand["action"], { method: "CONSENT_USE" }>
  binding: DelegationBinding
}): Promise<boolean> {
  const { broker, command, ledger, action, binding } = input
  if (!await consentConnectionCurrent(broker, command, binding)) return false
  const current = await ledger.status(action.requestId, Date.now())
  if (!current || current.request.state !== "approved") return false
  if (current.lease?.state === "active") return true
  return current.lease?.state === "consumed" &&
    current.attempts.some(attempt => attempt.operationId === action.operationId)
}

function replayDecision(attempt: DelegationAttempt): CredentialOperationAdmissionDecision<SafeInspectResult> {
  if (attempt.state === "succeeded") {
    return { kind: "replay", result: { ok: true, value: { accessible: true } } }
  }
  if (attempt.state === "refused") {
    return {
      kind: "replay",
      result: { ok: true, value: { accessible: false, reason: safeReason(attempt.reason) } },
    }
  }
  return { kind: "replay", result: { ok: false, reason: "uncertain" } }
}

function createConsentOperation(input: {
  broker: ConsentBroker
  command: GithubConsentCommand
  action: Extract<GithubConsentCommand["action"], { method: "CONSENT_USE" }>
  ledger: DelegationLedger
  binding: DelegationBinding
  lease: NonNullable<DelegationStatus["lease"]>
  saved: StoredGithubConnection
  outcome: UseOutcome
}) {
  const { broker, command, action, ledger, binding, lease, saved, outcome } = input
  const vault = accountVault(broker.env, broker.storage)
  if (!vault) return undefined
  const grantRequest = {
    actorId: binding.identity.userId,
    workspaceId: binding.identity.workspaceId,
    operation: binding.operation,
    credentialRef: binding.credentialRef,
    resource: binding.resource,
    revision: binding.credentialRevision,
  }
  const executor = createGitHubInspectExecutor(
    async context => inspectGrant(broker.env, saved, context.secret),
    {
      operation: GITHUB_INSPECT_OPERATION,
      resource: binding.resource,
      workspaceId: binding.identity.workspaceId,
      credentialRef: binding.credentialRef,
      revision: binding.credentialRevision,
    },
  )
  const operation = createCredentialOperation<SafeInspectResult>({
    vault,
    grant: { ...grantRequest, expiresAt: lease.expiresAt },
    authorize: () => consentAuthorize({ broker, command, ledger, action, binding }),
    audit: event => logEvent("github.consent.use", { ...event }),
    execute: executor,
    classify: classifyInspectResult,
    admission: {
      admit: async () => {
        const admitted = await ledger.admit({
          requestId: action.requestId,
          operationId: action.operationId,
          attemptId: action.attemptId,
          now: Date.now(),
          current: currentFor(broker, command, binding),
        })
        if (!admitted.ok) {
          outcome.refusal = admitted.reason
          throw new Error(admitted.reason)
        }
        outcome.attemptId = admitted.attempt.id
        return admitted.kind === "replay" ? replayDecision(admitted.attempt) : undefined
      },
      complete: async (result, _grant, reason) => {
        if (!outcome.attemptId) throw new Error("missing admission")
        const finished = await ledger.finish({
          requestId: action.requestId,
          attemptId: outcome.attemptId,
          state: result,
          now: Date.now(),
          ...(reason === undefined ? {} : { reason }),
        })
        if (!finished.ok) throw new Error(finished.reason)
      },
    },
  })
  return { operation, grantRequest }
}

function stateRefusal(saved: StoredGithubConnection, binding: DelegationBinding, now: number): Response | undefined {
  const state = connectionState(saved, binding, now)
  if (state === "ok") return undefined
  return state === "expired" ? refusalResponse("expired") : consentStale()
}

async function finishConsentUse(input: {
  broker: ConsentBroker
  command: GithubConsentCommand
  ledger: DelegationLedger
  action: Extract<GithubConsentCommand["action"], { method: "CONSENT_USE" }>
  binding: DelegationBinding
  outcome: UseOutcome
  value: SafeInspectResult
}): Promise<Response> {
  const { broker, command, ledger, action, binding, outcome, value } = input
  if (!await consentConnectionCurrent(broker, command, binding)) return consentStale()
  const visible = await ledger.status(action.requestId, Date.now())
  if (!visible || !ownedStatus(visible, command.authority, broker.agent, broker.workspaceId)) return consentNotFound()
  if (visible.lease?.state === "revoked") return refusalResponse("revoked")
  if (visible.request.state !== "approved") return refusalResponse("lease_inactive")
  if (!outcome.attemptId) return consentUnavailable()
  return value.accessible
    ? githubResponse(200, { accessible: true, receiptId: outcome.attemptId })
    : githubResponse(200, { accessible: false, reason: value.reason, receiptId: outcome.attemptId })
}

function consentFailure(
  outcome: UseOutcome,
  result: { readonly reason: "denied" | "unavailable" | "uncertain" },
): Response {
  if (outcome.refusal) return refusalResponse(outcome.refusal)
  if (result.reason === "denied") return consentDenied()
  if (result.reason === "unavailable") return consentUnavailable()
  return githubResponse(202, {
    outcome: "uncertain",
    ...(outcome.attemptId ? { receiptId: outcome.attemptId } : {}),
  })
}

async function useConsent(
  broker: ConsentBroker,
  command: GithubConsentCommand,
  action: Extract<GithubConsentCommand["action"], { method: "CONSENT_USE" }>,
): Promise<Response> {
  const now = Date.now()
  const loaded = await loadConsentStatus({ broker, command, requestId: action.requestId, now, check: "authority" })
  if (loaded instanceof Response) return loaded
  const { ledger, status } = loaded
  const replay = await replayExistingAttempt(broker, status, action, now)
  if (replay) return replay
  const leaseRefusal = consentLeaseRefusal(status)
  if (leaseRefusal) return refusalResponse(leaseRefusal)
  const binding = status.request.binding
  const saved = await metadata(broker.storage)
  const refused = stateRefusal(saved, binding, now)
  if (refused) return refused
  const lease = status.lease
  if (!lease) return refusalResponse("lease_inactive")
  const outcome: UseOutcome = {}
  const prepared = createConsentOperation({ broker, command, action, ledger, binding, lease, saved, outcome })
  if (!prepared) return consentUnavailable()
  const result = await prepared.operation(prepared.grantRequest)
  if (result.ok) {
    return finishConsentUse({ broker, command, ledger, action, binding, outcome, value: result.value })
  }
  return consentFailure(outcome, result)
}

async function decideConsent(
  broker: ConsentBroker,
  command: GithubConsentCommand,
  action: Extract<GithubConsentCommand["action"], { method: "CONSENT_DECISION" }>,
): Promise<Response> {
  const now = Date.now()
  const loaded = await loadConsentStatus({ broker, command, requestId: action.requestId, now, check: "agent" })
  if (loaded instanceof Response) return loaded
  const { ledger, status } = loaded
  const decided = action.decision === "allow"
    ? await ledger.decide({
        requestId: action.requestId,
        approverId: command.authority.userID,
        decision: "approve",
        leaseId: consentLeaseId(),
        now,
        current: currentFor(broker, command, status.request.binding),
      })
    : await ledger.decide({
        requestId: action.requestId,
        approverId: command.authority.userID,
        decision: "deny",
        now,
        current: currentFor(broker, command, status.request.binding),
      })
  if (!decided.ok) return refusalResponse(decided.reason)
  const after = await ledger.status(action.requestId, now)
  return after ? githubResponse(200, githubConsentView(after)) : consentUnavailable()
}

function dispatchConsent(broker: ConsentBroker, command: GithubConsentCommand): Promise<Response> {
  const action = command.action
  switch (action.method) {
    case "CONSENT_DISCOVER":
      return discoverConsent(broker)
    case "CONSENT_REQUEST":
      return requestConsent(broker, command, action)
    case "CONSENT_STATUS":
      return statusConsent(broker, command, action.requestId)
    case "CONSENT_USE":
      return useConsent(broker, command, action)
    case "CONSENT_RELEASE":
      return closeConsentFor({ broker, command, requestId: action.requestId, check: "authority", refuseExpired: true, ownerView: false })
    case "CONSENT_LIST":
      return listConsents(
        createConsentLedger(broker.agent, broker.workspaceId, broker.storage),
        Date.now(),
      )
    case "CONSENT_DECISION":
      return decideConsent(broker, command, action)
    case "CONSENT_REVOKE":
      return closeConsentFor({ broker, command, requestId: action.requestId, check: "agent", refuseExpired: false, ownerView: true })
  }
}

export async function handleGithubConsentBroker(broker: ConsentBroker): Promise<Response> {
  if (broker.env.VAULT_GITHUB_CONSENT !== "1") return consentDisabled()
  const command = parseGithubConsentCommand(broker.value)
  if (!command) return githubResponse(400, { error: "Invalid GitHub consent command." })
  if (
    command.authority.home.tenantID !== broker.agent.tenantID ||
    command.authority.home.agentID !== broker.agent.agentID
  ) return consentDenied()
  if (!await currentGithubConsentAccess(broker.env, broker.agent, command.authority, command.action.method)) {
    return consentDenied()
  }
  try {
    return await dispatchConsent(broker, command)
  } catch {
    return consentUnavailable()
  }
}
