/**
 * Hosted Vault GitHub-consent contract shared by the Worker, Conversation DO,
 * GitHub connection DO and Settings UI.
 *
 * Identity and authority never come from this module or its payloads: the
 * Worker signs the browser session binding into the Conversation DO, and the
 * GitHub connection DO rechecks live session, role, scope, connection revision
 * and policy inside every transaction before acting.
 */

import { GITHUB_INSPECT_OPERATION, PILOT_REFERENCE, SAFE_INSPECT_REASONS, type SafeInspectReason } from "@chester-hill-solutions/credential-broker"
import { hasControl } from "./accountability/canonical"
import type {
  DelegationAttempt,
  DelegationAttemptState,
  DelegationLeaseState,
  DelegationRequestState,
  DelegationStatus,
} from "@chester-hill-solutions/vault/core"
export interface GithubConsentAuthority {
  readonly userID: string
  readonly sessionID: string
  readonly home: { readonly tenantID: string; readonly agentID: string }
  readonly agentScope: string
  readonly expiresAt: number
}

export const GITHUB_CONSENT_POLICY_REVISION = "aboiteau/github-inspect/v1"
export const GITHUB_CONSENT_METADATA_KEY = "github:metadata"
export const GITHUB_CONSENT_CREDENTIAL_REF = "connection.github"
export const GITHUB_CONSENT_DELEGATION_PREFIX = "delegation:"
export const GITHUB_CONSENT_REQUEST_PREFIX = "req_"
export const GITHUB_CONSENT_ATTEMPT_PREFIX = "att_"
export const GITHUB_CONSENT_LEASE_PREFIX = "lease_"
export const GITHUB_CONSENT_REFERENCE = PILOT_REFERENCE
export const GITHUB_CONSENT_OPERATION = GITHUB_INSPECT_OPERATION

export const githubConsentBrokerURL = "https://settings/github/consent"
export const githubConsentPath = "/api/agent/credential-consents"
export const githubConsentDecisionPath = githubConsentPath + "/decision"
export const agentCredentialConsentPath = "/agent/credential-consent"
export const agentCredentialConsentApiPath = "/api/agent/credential-consent"

export type GithubConsentDecision = "allow" | "deny" | "revoke"

export type ConsentActionMethod =
  | "CONSENT_DISCOVER"
  | "CONSENT_REQUEST"
  | "CONSENT_STATUS"
  | "CONSENT_USE"
  | "CONSENT_RELEASE"
  | "CONSENT_LIST"
  | "CONSENT_DECISION"
  | "CONSENT_REVOKE"

export type GithubConsentCommandAction =
  | { readonly method: "CONSENT_DISCOVER" }
  | { readonly method: "CONSENT_REQUEST"; readonly sessionExpiresAt: number; readonly ref: string; readonly operation: string; readonly resource: string; readonly requestId: string }
  | { readonly method: "CONSENT_STATUS"; readonly requestId: string }
  | { readonly method: "CONSENT_USE"; readonly requestId: string; readonly operationId: string; readonly attemptId: string }
  | { readonly method: "CONSENT_RELEASE"; readonly requestId: string }
  | { readonly method: "CONSENT_LIST" }
  | { readonly method: "CONSENT_DECISION"; readonly requestId: string; readonly decision: "allow" | "deny" }
  | { readonly method: "CONSENT_REVOKE"; readonly requestId: string }

export interface GithubConsentCommand {
  readonly authority: GithubConsentAuthority
  readonly action: GithubConsentCommandAction
}

/** Owner-visible and safe receipt projection; no credential, ref key or free text. */
export interface GithubConsentView {
  readonly requestId: string
  readonly leaseId: string | null
  readonly attemptId: string | null
  readonly receiptId: string | null
  readonly agentId: string
  readonly actorId: string
  readonly decidedBy: string | null
  readonly operation: string
  readonly resource: string
  readonly revision: string
  readonly state: DelegationRequestState
  readonly leaseState: DelegationLeaseState | null
  readonly attemptState: DelegationAttemptState | null
  readonly reason: SafeInspectReason | null
  readonly createdAt: number
  readonly decidedAt: number | null
  readonly expiresAt: number
  readonly unresolved: boolean
}

/** Agent-limited status for one owned request. */
export interface AgentGithubConsentStatus {
  readonly requestId: string
  readonly state: DelegationRequestState
  readonly leaseState: DelegationLeaseState | null
  readonly outcome: DelegationAttemptState | "pending" | "approved" | "denied" | "cancelled" | "expired"
  readonly operation: string
  readonly resource: string
  readonly expiresAt: number
  readonly receiptId: string | null
  readonly reason: SafeInspectReason | null
}

export interface GithubConsentList {
  readonly items: GithubConsentView[]
}

const REQUEST_ID = /^[A-Za-z0-9_.:-]{1,128}$/
const OPERATION_ID = /^[A-Za-z0-9_.:-]{1,128}$/
const REVISION_ID = /^(?:initial|[a-f0-9-]{36})$/

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value)
  return own.length === keys.length && keys.every(key => Object.hasOwn(value, key))
}

function bounded(value: unknown, pattern: RegExp, max: number): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= max && pattern.test(value) ? value : undefined
}

function identityId(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && !hasControl(value) ? value : undefined
}

function agentRef(value: unknown): { tenantID: string; agentID: string } | undefined {
  if (!record(value) || !exactKeys(value, ["tenantID", "agentID"])) return undefined
  const tenantID = identityId(value.tenantID)
  const agentID = identityId(value.agentID)
  return tenantID && agentID ? { tenantID, agentID } : undefined
}

export function parseGithubAuthority(value: unknown): GithubConsentAuthority | undefined {
  if (!record(value) || !exactKeys(value, ["userID", "sessionID", "home", "agentScope", "expiresAt"])) return undefined
  const userID = identityId(value.userID)
  const sessionID = identityId(value.sessionID)
  const home = agentRef(value.home)
  const agentScope = identityId(value.agentScope)
  const expiresAt = value.expiresAt
  if (!userID || !sessionID || !home || !agentScope || typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt)) return undefined
  return { userID, sessionID, home, agentScope, expiresAt }
}

function actionRecord(value: unknown): Record<string, unknown> | undefined {
  return record(value) && typeof value.method === "string" ? value : undefined
}

function requestIdAction<M extends "CONSENT_STATUS" | "CONSENT_RELEASE" | "CONSENT_REVOKE">(
  action: Record<string, unknown>,
  method: M,
): { method: M; requestId: string } | undefined {
  if (!exactKeys(action, ["method", "requestId"])) return undefined
  const requestId = bounded(action.requestId, REQUEST_ID, 128)
  return requestId ? { method, requestId } : undefined
}

function requestConsentAction(action: Record<string, unknown>) {
  if (!exactKeys(action, ["method", "ref", "operation", "resource", "requestId", "sessionExpiresAt"])) return undefined
  const { sessionExpiresAt } = action
  if (typeof sessionExpiresAt !== "number" || !Number.isSafeInteger(sessionExpiresAt)) return undefined
  const ref = identityId(action.ref)
  const operation = identityId(action.operation)
  const resource = identityId(action.resource)
  const requestId = bounded(action.requestId, REQUEST_ID, 128)
  if (!ref || !operation || !resource || !requestId) return undefined
  return { method: "CONSENT_REQUEST" as const, sessionExpiresAt, ref, operation, resource, requestId }
}

function useConsentAction(action: Record<string, unknown>) {
  if (!exactKeys(action, ["method", "requestId", "operationId", "attemptId"])) return undefined
  const requestId = bounded(action.requestId, REQUEST_ID, 128)
  const operationId = bounded(action.operationId, OPERATION_ID, 128)
  const attemptId = bounded(action.attemptId, REQUEST_ID, 128)
  if (!requestId || !operationId || !attemptId) return undefined
  return { method: "CONSENT_USE" as const, requestId, operationId, attemptId }
}

function decisionConsentAction(action: Record<string, unknown>) {
  if (!exactKeys(action, ["method", "requestId", "decision"])) return undefined
  const requestId = bounded(action.requestId, REQUEST_ID, 128)
  const decision: "allow" | "deny" | undefined = action.decision === "allow" ? "allow" : action.decision === "deny" ? "deny" : undefined
  if (!requestId || !decision) return undefined
  return { method: "CONSENT_DECISION" as const, requestId, decision }
}

type ConsentActionParser = (action: Record<string, unknown>) => GithubConsentCommandAction | undefined

const CONSENT_ACTION_PARSERS = new Map<string, ConsentActionParser>([
  ["CONSENT_DISCOVER", action => exactKeys(action, ["method"]) ? { method: "CONSENT_DISCOVER" } : undefined],
  ["CONSENT_REQUEST", requestConsentAction],
  ["CONSENT_STATUS", action => requestIdAction(action, "CONSENT_STATUS")],
  ["CONSENT_USE", useConsentAction],
  ["CONSENT_RELEASE", action => requestIdAction(action, "CONSENT_RELEASE")],
  ["CONSENT_LIST", action => exactKeys(action, ["method"]) ? { method: "CONSENT_LIST" } : undefined],
  ["CONSENT_DECISION", decisionConsentAction],
  ["CONSENT_REVOKE", action => requestIdAction(action, "CONSENT_REVOKE")],
])

function parseConsentAction(action: Record<string, unknown>): GithubConsentCommandAction | undefined {
  const parser = typeof action.method === "string" ? CONSENT_ACTION_PARSERS.get(action.method) : undefined
  return parser?.(action)
}

/** Strict internal broker command parser. Unknown fields are rejected. */
export function parseGithubConsentCommand(value: unknown): GithubConsentCommand | undefined {
  if (!record(value) || !exactKeys(value, ["authority", "action"])) return undefined
  const authority = parseGithubAuthority(value.authority)
  const action = actionRecord(value.action)
  if (!authority || !action) return undefined
  const parsed = parseConsentAction(action)
  return parsed ? { authority, action: parsed } : undefined
}

export function parseGithubConsentDecision(value: unknown): { requestId: string; decision: GithubConsentDecision } | undefined {
  if (!record(value) || !exactKeys(value, ["requestId", "decision"])) return undefined
  const requestId = bounded(value.requestId, REQUEST_ID, 128)
  const decision = value.decision === "allow" || value.decision === "deny" || value.decision === "revoke" ? value.decision : undefined
  return requestId && decision ? { requestId, decision } : undefined
}

export type AgentConsentInput =
  | { readonly action: "discover" }
  | { readonly action: "request"; readonly ref: string; readonly operation: string; readonly resource: string }
  | { readonly action: "status"; readonly requestId: string }
  | { readonly action: "use"; readonly requestId: string; readonly operationId: string }
  | { readonly action: "release"; readonly requestId: string }

function requestAgentConsent(value: Record<string, unknown>): AgentConsentInput | undefined {
  if (!exactKeys(value, ["action", "ref", "operation", "resource"])) return undefined
  const ref = identityId(value.ref)
  const operation = identityId(value.operation)
  const resource = identityId(value.resource)
  if (!ref || !operation || !resource) return undefined
  return { action: "request", ref, operation, resource }
}

function simpleAgentConsent(value: Record<string, unknown>, action: "status" | "release"): AgentConsentInput | undefined {
  if (!exactKeys(value, ["action", "requestId"])) return undefined
  const requestId = bounded(value.requestId, REQUEST_ID, 128)
  return requestId ? { action, requestId } : undefined
}

function useAgentConsent(value: Record<string, unknown>): AgentConsentInput | undefined {
  if (!exactKeys(value, ["action", "requestId", "operationId"])) return undefined
  const requestId = bounded(value.requestId, REQUEST_ID, 128)
  const operationId = bounded(value.operationId, OPERATION_ID, 128)
  return requestId && operationId ? { action: "use", requestId, operationId } : undefined
}

/** Strict agent tool payload parser; identity is never part of this input. */
export function parseAgentConsentInput(value: unknown): AgentConsentInput | undefined {
  if (!record(value) || typeof value.action !== "string") return undefined
  switch (value.action) {
    case "discover": return exactKeys(value, ["action"]) ? { action: "discover" } : undefined
    case "request": return requestAgentConsent(value)
    case "status": return simpleAgentConsent(value, "status")
    case "use": return useAgentConsent(value)
    case "release": return simpleAgentConsent(value, "release")
    default: return undefined
  }
}

export function consentAttemptId(): string {
  return GITHUB_CONSENT_ATTEMPT_PREFIX + crypto.randomUUID()
}

export function consentRequestId(): string {
  return GITHUB_CONSENT_REQUEST_PREFIX + crypto.randomUUID()
}

export function consentLeaseId(): string {
  return GITHUB_CONSENT_LEASE_PREFIX + crypto.randomUUID()
}

function safeReason(value: string | undefined): SafeInspectReason | null {
  if (value === undefined) return null
  return (SAFE_INSPECT_REASONS as readonly string[]).includes(value) ? value as SafeInspectReason : "bad_response"
}

function nullable<T>(value: T | undefined): T | null {
  return value ?? null
}

function attemptReason(attempt: DelegationAttempt | undefined): SafeInspectReason | null {
  return attempt ? safeReason(attempt.reason) : null
}

function expiryAt(status: DelegationStatus): number {
  return status.lease ? status.lease.expiresAt : status.request.expiresAt
}

export function githubConsentView(status: DelegationStatus): GithubConsentView {
  const { request, lease, attempts, unresolved } = status
  const latest: DelegationAttempt | undefined = attempts.at(-1)
  const binding = request.binding
  return {
    requestId: request.id,
    leaseId: nullable(lease?.id),
    attemptId: nullable(latest?.id),
    receiptId: nullable(latest?.id),
    agentId: binding.identity.agentId,
    actorId: binding.identity.userId,
    decidedBy: nullable(request.decidedBy),
    operation: binding.operation,
    resource: binding.resource,
    revision: binding.credentialRevision,
    state: request.state,
    leaseState: nullable(lease?.state),
    attemptState: nullable(latest?.state),
    reason: attemptReason(latest),
    createdAt: request.createdAt,
    decidedAt: nullable(request.decidedAt),
    expiresAt: expiryAt(status),
    unresolved: unresolved.length > 0,
  }
}

export function agentGithubConsentStatus(view: GithubConsentView): AgentGithubConsentStatus {
  return {
    requestId: view.requestId,
    state: view.state,
    leaseState: view.leaseState,
    outcome: view.attemptState ?? view.state,
    operation: view.operation,
    resource: view.resource,
    expiresAt: view.expiresAt,
    receiptId: view.receiptId,
    reason: view.reason,
  }
}

export function validAuthorityFor(agent: { tenantID: string; agentID: string }, workspaceId: string, authority: GithubConsentAuthority): boolean {
  return authority.home.tenantID === agent.tenantID && authority.home.agentID === agent.agentID &&
    authority.agentScope.length > 0 && workspaceId.length > 0 && authority.expiresAt > Date.now()
}

export function boundIdentityMatches(
  binding: { tenantId: string; workspaceId: string; agentId: string; userId: string; sessionId: string },
  authority: GithubConsentAuthority,
  agent: { tenantID: string; agentID: string },
  workspaceId: string,
): boolean {
  return binding.workspaceId === workspaceId &&
    binding.tenantId === agent.tenantID && binding.agentId === agent.agentID &&
    binding.userId === authority.userID && binding.sessionId === authority.sessionID &&
    authority.home.tenantID === agent.tenantID && authority.home.agentID === agent.agentID
}

export function validCredentialRevision(value: unknown): value is string {
  return typeof value === "string" && REVISION_ID.test(value)
}
