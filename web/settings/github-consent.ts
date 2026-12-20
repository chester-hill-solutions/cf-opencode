import type { GithubConsentList, GithubConsentView } from "../../src/agent-credential-consent"

const STATES = ["pending", "approved", "denied", "cancelled", "expired"] as const
const LEASE_STATES = ["active", "consumed", "revoked", "expired"] as const
const ATTEMPT_STATES = ["admitted", "succeeded", "refused", "uncertain"] as const
const REASONS = ["unauthorized", "insufficient_scope", "not_found", "rate_limited", "timeout", "network", "bad_response"] as const
const VIEW_KEYS = [
  "requestId", "leaseId", "attemptId", "receiptId", "agentId", "actorId", "decidedBy",
  "operation", "resource", "revision", "state", "leaseState", "attemptState", "reason",
  "createdAt", "decidedAt", "expiresAt", "unresolved",
]

function isText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512
}

function isNullableText(value: unknown): boolean {
  return value === null || isText(value)
}

function isCount(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

function isNullableCount(value: unknown): boolean {
  return value === null || isCount(value)
}

function oneOf(value: unknown, values: readonly string[]): boolean {
  return typeof value === "string" && values.includes(value)
}

function leaseMatchesState(state: unknown, leaseState: unknown): boolean {
  return state !== "pending" || leaseState === null
}

function hasExactKeys(item: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(item).length === keys.length && keys.every(key => Object.hasOwn(item, key))
}

function isView(value: unknown): value is GithubConsentView {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const item = value as Record<string, unknown>
  if (!hasExactKeys(item, VIEW_KEYS)) return false
  return [
    isText(item.requestId), isNullableText(item.leaseId), isNullableText(item.attemptId),
    isNullableText(item.receiptId), isText(item.agentId), isText(item.actorId),
    isNullableText(item.decidedBy), isText(item.operation), isText(item.resource),
    isText(item.revision), oneOf(item.state, STATES), leaseMatchesState(item.state, item.leaseState),
    item.leaseState === null || oneOf(item.leaseState, LEASE_STATES),
    item.attemptState === null || oneOf(item.attemptState, ATTEMPT_STATES),
    item.reason === null || oneOf(item.reason, REASONS),
    isCount(item.createdAt), isNullableCount(item.decidedAt), isCount(item.expiresAt),
    typeof item.unresolved === "boolean",
  ].every(Boolean)
}

export function parseGithubConsentList(value: unknown): GithubConsentView[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid approval response.")
  const list = value as Partial<GithubConsentList>
  if (!Array.isArray(list.items) || Object.keys(value).length !== 1 || !list.items.every(isView)) {
    throw new Error("Invalid approval response.")
  }
  return list.items
}

export type ConsentAction = "allow" | "deny" | "revoke"

export function consentActions(view: GithubConsentView, paused = false): ConsentAction[] {
  if (paused) {
    if (view.state === "pending" || (view.state === "approved" && view.leaseState === "active")) return ["revoke"]
    return []
  }
  if (view.state === "pending") return ["allow", "deny"]
  if (view.state === "approved" && view.leaseState === "active") return ["revoke"]
  return []
}

export function consentStatusLabel(view: GithubConsentView): string {
  if (view.attemptState === "succeeded") return "Accessible — one inspection completed"
  if (view.attemptState === "refused") return "Provider refused the inspection"
  if (view.attemptState === "uncertain" || view.unresolved) return "Outcome uncertain — reconcile before retrying"
  if (view.state === "pending") return "Waiting for owner"
  if (view.state === "approved") return view.leaseState === "revoked" ? "Revoked" : "Approved — one use available"
  if (view.state === "denied") return "Denied"
  if (view.state === "cancelled") return "Cancelled"
  return "Expired"
}

export function consentStatusTone(view: GithubConsentView): "neutral" | "success" | "warning" | "error" {
  if (view.attemptState === "succeeded") return "success"
  if (view.attemptState === "refused" || view.state === "denied" || view.leaseState === "revoked") return "error"
  if (view.attemptState === "uncertain" || view.unresolved || view.state === "pending" || view.state === "expired" || view.leaseState === "expired") return "warning"
  return "neutral"
}

export function consentFailureMessage(error: unknown): string {
  const status = error && typeof error === "object" && "status" in error ? (error as { status?: unknown }).status : undefined
  switch (status) {
    case 403: return "Only an active workspace owner can manage this approval."
    case 404: return "This approval request is no longer available."
    case 409: return "The request or connection changed. Refresh approvals before trying again."
    case 410: return "This approval expired or was already handled."
    case 423: return "GitHub repository inspection is paused by the operator. Only history review and revoke are available."
  }
  return "Couldn’t update the approval. Refresh and try again."
}
