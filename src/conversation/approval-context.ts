import type {
  PermissionDecisionActor,
  PermissionDecisionRoute,
} from "../accountability/permission-receipts"

export interface PermissionApprovalContext {
  route: PermissionDecisionRoute
  actor: PermissionDecisionActor
}

export const APPROVAL_ROUTE_HEADER = "x-aboiteau-approval-route"
export const APPROVAL_ACTOR_HEADER = "x-aboiteau-approval-actor"

export const UNKNOWN_APPROVAL: PermissionApprovalContext = { route: "unknown", actor: { kind: "unknown", id: null } }
const BROWSER_APPROVAL: PermissionApprovalContext = { route: "browser", actor: { kind: "session", id: null } }
const HTTP_APPROVAL: PermissionApprovalContext = { route: "http", actor: { kind: "unknown", id: null } }
const SLACK_APPROVAL: PermissionApprovalContext = { route: "slack", actor: { kind: "slack_user", id: null } }
const API_APPROVAL: PermissionApprovalContext = { route: "api", actor: { kind: "api_key", id: null } }

/** Trusted internal headers set only by the Worker route producers. */
export const SLACK_APPROVAL_HEADERS = {
  [APPROVAL_ROUTE_HEADER]: "slack",
  [APPROVAL_ACTOR_HEADER]: "slack_user",
} as const

export const API_APPROVAL_HEADERS = {
  [APPROVAL_ROUTE_HEADER]: "api",
  [APPROVAL_ACTOR_HEADER]: "api_key",
} as const

/** Only exact producer pairs are trusted; missing, malformed or mismatched headers stay unknown. */
export function approvalContextFromHeaders(headers: Headers): PermissionApprovalContext {
  const route = headers.get(APPROVAL_ROUTE_HEADER)
  const actor = headers.get(APPROVAL_ACTOR_HEADER)
  if (route === "slack" && actor === "slack_user") return SLACK_APPROVAL
  if (route === "api" && actor === "api_key") return API_APPROVAL
  return UNKNOWN_APPROVAL
}

export function approvalContextFromRequest(request: Request): PermissionApprovalContext {
  return approvalContextFromHeaders(request.headers)
}

export function approvalContextForBrowser(browser?: unknown): PermissionApprovalContext {
  return browser ? BROWSER_APPROVAL : HTTP_APPROVAL
}
