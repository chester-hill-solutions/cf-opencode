import { expect, test } from "bun:test"
import {
  GITHUB_CONSENT_OPERATION,
  GITHUB_CONSENT_REFERENCE,
  agentGithubConsentStatus,
  boundIdentityMatches,
  githubConsentView,
  parseAgentConsentInput,
  parseGithubConsentCommand,
  parseGithubConsentDecision,
  validAuthorityFor,
} from "../src/agent-credential-consent"

const authority = {
  userID: "user-1", sessionID: "session-1", home: { tenantID: "tenant-a", agentID: "agent-1" },
  agentScope: "initial", expiresAt: Date.now() + 30_000,
}
const binding = {
  identity: {
    tenantId: "tenant-a", workspaceId: "tenant-a:agent-1", agentId: "agent-1",
    userId: "user-1", sessionId: "session-1", authorityExpiresAt: Date.now() + 300_000,
  },
  approverId: "user-1", issuer: "aboiteau-host", reference: GITHUB_CONSENT_REFERENCE,
  credentialRef: "connection.github", credentialRevision: "initial",
  policyRevision: "aboiteau/github-inspect/v1", operation: GITHUB_CONSENT_OPERATION,
  resource: "chester-hill-solutions/vault", credentialExpiresAt: null,
}
const status = {
  request: { id: "req_1", binding, createdAt: 1, expiresAt: 2, state: "approved", decidedAt: 1, decidedBy: "user-1", leaseId: "lease_1" },
  lease: { id: "lease_1", requestId: "req_1", binding, issuedAt: 1, expiresAt: 2, remainingUses: 0, state: "consumed", consumedAt: 1 },
  attempts: [{
    id: "att_1", operationId: "op-1", requestId: "req_1", leaseId: "lease_1", binding,
    admittedAt: 1, state: "refused", finishedAt: 2, reason: "insufficient_scope",
  }],
  unresolved: [],
}

test("agent consent input is exact and never accepts caller identity or extra fields", () => {
  expect(parseAgentConsentInput({ action: "request", ref: GITHUB_CONSENT_REFERENCE, operation: GITHUB_CONSENT_OPERATION, resource: "owner/repo" }))
    .toEqual({ action: "request", ref: GITHUB_CONSENT_REFERENCE, operation: GITHUB_CONSENT_OPERATION, resource: "owner/repo" })
  expect(parseAgentConsentInput({ action: "use", requestId: "req_1", operationId: "op-1" }))
    .toEqual({ action: "use", requestId: "req_1", operationId: "op-1" })
  for (const invalid of [
    null,
    [],
    { action: "request", ref: GITHUB_CONSENT_REFERENCE, operation: GITHUB_CONSENT_OPERATION, resource: "owner/repo", userId: "attacker" },
    { action: "request", ref: GITHUB_CONSENT_REFERENCE, operation: GITHUB_CONSENT_OPERATION, resource: "owner/repo", userId: "attacker", action2: "x" },
    { action: "status", requestId: "req_1", sessionId: "attacker" },
    { action: "use", requestId: "req_1", operationId: "op bad" },
    { action: "discover", ref: "vault://connection/other" },
    { action: "discover", agentId: "other" },
    { action: "release", requestId: "" },
    { action: "approve", requestId: "req_1" },
  ]) expect(parseAgentConsentInput(invalid)).toBeUndefined()
})

test("internal broker commands and decisions reject unknown fields and invalid authority", () => {
  const command = parseGithubConsentCommand({ authority, action: { method: "CONSENT_USE", requestId: "req_1", operationId: "op-1", attemptId: "att_1" } })
  expect(command?.action.method).toBe("CONSENT_USE")
  for (const invalid of [
    null,
    { authority, action: { method: "CONSENT_DISCOVER", resource: "other/repo" } },
    { authority, action: { method: "CONSENT_LIST" }, extra: true },
    { authority: { ...authority, userID: "" }, action: { method: "CONSENT_LIST" } },
    { authority: { ...authority, role: "owner" }, action: { method: "CONSENT_LIST" } },
    { authority, action: { method: "CONSENT_DECISION", requestId: "req_1", decision: "revoke" } },
    { authority, action: { method: "CONSENT_USE", requestId: "req_1", operationId: "op-1" } },
    { authority, action: { method: "CONSENT_REVOKE", requestId: "req_1", decision: "allow" } },
  ]) expect(parseGithubConsentCommand(invalid)).toBeUndefined()
  expect(parseGithubConsentDecision({ requestId: "req_1", decision: "allow" })).toEqual({ requestId: "req_1", decision: "allow" })
  expect(parseGithubConsentDecision({ requestId: "req_1", decision: "revoke" })).toEqual({ requestId: "req_1", decision: "revoke" })
  expect(parseGithubConsentDecision({ requestId: "req_1", decision: "allow", userId: "attacker" })).toBeUndefined()
  expect(parseGithubConsentDecision({ requestId: "req_1", decision: "approve" })).toBeUndefined()
})

test("receipt projection is safe and status exposure is limited for agents", () => {
  const projected = githubConsentView(status as never)
  expect(projected).toMatchObject({
    requestId: "req_1", leaseId: "lease_1", attemptId: "att_1", receiptId: "att_1",
    state: "approved", leaseState: "consumed", attemptState: "refused",
    reason: "insufficient_scope", unresolved: false, resource: "chester-hill-solutions/vault",
    operation: GITHUB_CONSENT_OPERATION, revision: "initial",
  })
  const serialized = JSON.stringify(projected)
  expect(serialized).not.toContain("connection.github")
  expect(serialized).not.toContain("credentialRef")
  const agent = agentGithubConsentStatus(projected)
  expect(Object.keys(agent).sort()).toEqual([
    "expiresAt", "leaseState", "operation", "outcome", "reason", "receiptId", "requestId", "resource", "state",
  ])
  expect(agent).not.toHaveProperty("actorId")
  expect(agent).not.toHaveProperty("decidedBy")
  expect(agent).not.toHaveProperty("revision")
})

test("binding checks reject changed identity fields and expired authority", () => {
  const agent = { tenantID: "tenant-a", agentID: "agent-1" }
  const workspaceId = "tenant-a:agent-1"
  expect(boundIdentityMatches(binding.identity, authority, agent, workspaceId)).toBe(true)
  for (const [field, value] of Object.entries({
    tenantId: "tenant-b", workspaceId: "tenant-b:agent-1", agentId: "agent-2", userId: "user-2", sessionId: "session-2",
  })) {
    expect(boundIdentityMatches({ ...binding.identity, [field]: value }, authority, agent, workspaceId)).toBe(false)
  }
  expect(boundIdentityMatches(binding.identity, { ...authority, sessionID: "session-2" }, agent, workspaceId)).toBe(false)
  expect(validAuthorityFor(agent, workspaceId, authority)).toBe(true)
  expect(validAuthorityFor(agent, workspaceId, { ...authority, expiresAt: 0 })).toBe(false)
})
