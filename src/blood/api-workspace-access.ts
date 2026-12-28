import { callJson, isolatedJson, scalarText, callText, jsonForBlood, wasm } from "./runtime.js"
import { UNDEFINED_MARKER, callBoolJson, callStoredTextJson } from "./stored-json.js"

export interface WorkspaceAccessConstants {
  requestKey: string
  requestLifetimeMs: number
  linkLifetimeMs: number
  promptPendingMs: number
  statusAgentPath: string
  accessInternalPath: string
  migratePath: string
  action: string
  receiptText: string
  expiredContinuation: string
  vaultStorageError: string
  vaultSaveError: string
}

export interface WorkspaceAccessGate {
  ok: boolean
  status: number
  error: string
}

export interface WorkspaceAccessResponse {
  status: number
  body: unknown
}

export interface WorkspaceAccessIssueValue {
  turnID: string
  user: string
  team: string
  channel: string
}

export interface WorkspaceAccessSubmitValue {
  turnID: string
  capability: string
  key: string
  origin: string
}

export type WorkspaceAccessToolInputResult =
  | { ok: true; status: 0; error: ""; value: { sessionID: string; workspace: string | null } }
  | { ok: false; status: number; error: string; value: null }

export interface WorkspaceAccessScope<T = unknown> {
  requester: T
  turnID: string
  sessionID: string
}

export type WorkspaceAccessToolScopeResult<T = unknown> =
  | { ok: true; status: 0; error: ""; scope: WorkspaceAccessScope<T> }
  | { ok: false; status: number; error: string; scope: null }

export type WorkspaceAccessIssueInputResult =
  | { ok: true; value: WorkspaceAccessIssueValue }
  | { ok: false; value: null }

export type WorkspaceAccessSubmitInputResult =
  | { ok: true; value: WorkspaceAccessSubmitValue }
  | { ok: false; value: null }

export interface WorkspaceAccessLookupResult {
  action: "unavailable" | "request" | "ok"
  status: number
  body: unknown
}

export interface WorkspaceAccessRequestAccessPlan {
  action: "error" | "wait"
  response: WorkspaceAccessResponse
}

export interface WorkspaceAccessFinishRememberResult<T = unknown> {
  action: "return" | "remember"
  credential: string
  record: T | null
}

export interface WorkspaceAccessExpireDecision<T = unknown> {
  action: "none" | "existing" | "expire"
  outcome: "verified" | "expired" | null
  record: T | null
}

export interface WorkspaceAccessSyntheticPayload {
  sessionID: string
  id: string
  text: string
  delivery: "queue"
  resume: true
}

function markUndefined(value: unknown, top: boolean, skip: readonly string[]): unknown {
  if (Array.isArray(value)) return value.map(item => markUndefined(item, false, []))
  if (value === null || typeof value !== "object") return value
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined) {
      out[key] = markUndefined(item, false, [])
      continue
    }
    if (!top || !skip.includes(key)) out[key] = { [UNDEFINED_MARKER]: true }
  }
  return out
}

function callStoredJson<T>(
  input: unknown,
  invoke: (input: number, length: number, out: number, outLength: number) => number,
  skip: readonly string[] = [],
): T {
  return callStoredTextJson<T>(jsonForBlood(markUndefined(input, true, skip)), invoke)
}

function callString(
  input: unknown,
  invoke: (input: number, length: number, out: number, outLength: number) => number,
): string {
  return callText(invoke, jsonForBlood(input))
}

export const workspaceAccessBackend = {
  workspaceAccessConstants(): WorkspaceAccessConstants {
    return callJson({}, (p, l, o, ol) => wasm.workspace_access_constants(p, l, o, ol))
  },
  workspaceAccessRoute(input: { path: string }): { kind: "tool" | "intake" | "none" } {
    return callJson(input, (p, l, o, ol) => wasm.workspace_access_route(p, l, o, ol))
  },
  workspaceAccessToolMethod(input: { method: string }): WorkspaceAccessGate {
    return callJson(input, (p, l, o, ol) => wasm.workspace_access_tool_method(p, l, o, ol))
  },
  workspaceAccessToolAuth(input: { tokenPresent: boolean; authorized: boolean }): WorkspaceAccessGate {
    return callJson(input, (p, l, o, ol) => wasm.workspace_access_tool_auth(p, l, o, ol))
  },
  workspaceAccessIssueInput(input: { value: unknown }): WorkspaceAccessIssueInputResult {
    return callJson(input, (p, l, o, ol) => wasm.workspace_access_issue_input(p, l, o, ol))
  },
  workspaceAccessSubmitInput(input: { value: unknown }): WorkspaceAccessSubmitInputResult {
    return isolatedJson(input, local => local.workspace_access_submit_input)
  },
  workspaceAccessToolInput(input: { value: unknown }): WorkspaceAccessToolInputResult {
    return callJson(input, (p, l, o, ol) => wasm.workspace_access_tool_input(p, l, o, ol))
  },
  workspaceAccessScope<T = unknown>(input: unknown): { scope: WorkspaceAccessScope<T> | null } {
    return callJson(input, (p, l, o, ol) => wasm.workspace_access_scope(p, l, o, ol))
  },
  workspaceAccessToolScope<T = unknown>(input: unknown): WorkspaceAccessToolScopeResult<T> {
    return callJson(input, (p, l, o, ol) => wasm.workspace_access_tool_scope(p, l, o, ol))
  },
  workspaceAccessHasLiveLink(input: unknown): boolean {
    return callBoolJson(input, wasm.workspace_access_has_live_link)
  },
  workspaceAccessActiveRequest(input: unknown): boolean {
    return callBoolJson(input, wasm.workspace_access_active_request)
  },
  workspaceAccessCatalogReply(input: unknown): WorkspaceAccessResponse {
    return callJson(input, (p, l, o, ol) => wasm.workspace_access_catalog_reply(p, l, o, ol))
  },
  workspaceAccessErrorReply(input: { kind: string }): WorkspaceAccessResponse {
    return callJson(input, (p, l, o, ol) => wasm.workspace_access_error_reply(p, l, o, ol))
  },
  workspaceAccessLookupResult(input: unknown): WorkspaceAccessLookupResult {
    return callJson(input, (p, l, o, ol) => wasm.workspace_access_lookup_result(p, l, o, ol))
  },
  workspaceAccessSavedStatusAction(input: unknown): { action: "unavailable" | "ok" | "request" } {
    return callJson(input, (p, l, o, ol) => wasm.workspace_access_saved_status_action(p, l, o, ol))
  },
  workspaceAccessWorkspaceSource(input: unknown): { action: "use" | "retry" | "none"; workspace: string } {
    return callJson(input, (p, l, o, ol) => wasm.workspace_access_workspace_source(p, l, o, ol))
  },
  workspaceAccessRequestAccessPlan(input: unknown): WorkspaceAccessRequestAccessPlan {
    return callJson(input, (p, l, o, ol) => wasm.workspace_access_request_access_plan(p, l, o, ol))
  },
  workspaceAccessCredentialInput(input: unknown): string {
    return callString(input, (p, l, o, ol) => wasm.workspace_access_credential_input(p, l, o, ol))
  },
  workspaceAccessConnectionsEqual(input: unknown): boolean {
    return callBoolJson(input, wasm.workspace_access_connections_equal)
  },
  workspaceAccessStageRecord<T = unknown>(input: unknown): T {
    return callStoredJson<T>(input, (p, l, o, ol) => wasm.workspace_access_stage_record(p, l, o, ol))
  },
  workspaceAccessStagePriorMatches(input: unknown): boolean {
    return callBoolJson(input, wasm.workspace_access_stage_prior_matches)
  },
  workspaceAccessPromptClaim<T = unknown>(input: unknown): { action: "claim" | "skip"; record: T | null } {
    return callStoredJson(input, (p, l, o, ol) => wasm.workspace_access_prompt_claim(p, l, o, ol), ["resumeID", "outcome", "prompt"])
  },
  workspaceAccessPromptMessage(input: unknown): Record<string, unknown> {
    return callJson(input, (p, l, o, ol) => wasm.workspace_access_prompt_message(p, l, o, ol))
  },
  workspaceAccessPromptPosted<T = unknown>(input: unknown): { action: "update" | "skip"; record: T | null } {
    return callStoredJson(input, (p, l, o, ol) => wasm.workspace_access_prompt_posted(p, l, o, ol), ["resumeID"])
  },
  workspaceAccessIntakeRoute(input: { method: string; path: string }): {
    action: "method-not-allowed" | "migrate" | "link" | "submit" | "other"
  } {
    return callJson(input, (p, l, o, ol) => wasm.workspace_access_intake_route(p, l, o, ol))
  },
  workspaceAccessIssueLinkGate(input: unknown): { action: "closed" | "forbidden" | "proceed" } {
    return callJson(input, (p, l, o, ol) => wasm.workspace_access_issue_link_gate(p, l, o, ol))
  },
  workspaceAccessIssueLinkResult<T = unknown>(input: unknown): {
    record: T
    reply: { origin: string; thread: string; capability: string }
  } {
    const facts = { ...input as Record<string, unknown> }
    const capability = facts.capability
    if (typeof capability === "string") facts.capability = ""
    const result = callStoredJson<{ record: T; reply: { origin: string; thread: string; capability: string } }>(
      facts, wasm.workspace_access_issue_link_result, ["expiresAt"],
    )
    if (typeof capability === "string") result.reply.capability = scalarText(capability)
    return result
  },
  workspaceAccessSubmitGate(input: unknown): { action: "closed" | "proceed" } {
    // Only the turn and origin are used alongside the capability hash.
    const envelope = input as { input?: WorkspaceAccessSubmitValue }
    const submission = envelope?.input
    const facts = submission ? { ...envelope, input: { turnID: submission.turnID, origin: submission.origin } } : input
    return callJson(facts, wasm.workspace_access_submit_gate)
  },
  workspaceAccessSubmitResult(input: unknown): { ok: boolean; status: number } {
    return callJson(input, (p, l, o, ol) => wasm.workspace_access_submit_result(p, l, o, ol))
  },
  workspaceAccessAcceptGate(input: unknown): boolean {
    return callBoolJson(input, wasm.workspace_access_accept_gate)
  },
  workspaceAccessVerifiedRecord<T = unknown>(input: unknown): T {
    return callStoredJson<T>(input, (p, l, o, ol) => wasm.workspace_access_verified_record(p, l, o, ol))
  },
  workspaceAccessFinishRememberGate<T = unknown>(input: unknown): WorkspaceAccessFinishRememberResult<T> {
    return callStoredJson(input, (p, l, o, ol) => wasm.workspace_access_finish_remember_gate(p, l, o, ol), ["resumeID", "outcome", "verifiedAt"])
  },
  workspaceAccessMigrateVerified(input: unknown): boolean {
    return callBoolJson(input, wasm.workspace_access_migrate_verified)
  },
  workspaceAccessMigrateRemembered(input: unknown): boolean {
    return callBoolJson(input, wasm.workspace_access_migrate_remembered)
  },
  workspaceAccessRememberReply(input: { saved: boolean }): WorkspaceAccessResponse {
    return callJson(input, (p, l, o, ol) => wasm.workspace_access_remember_reply(p, l, o, ol))
  },
  workspaceAccessObserveEntry(input: unknown): boolean {
    return callBoolJson(input, wasm.workspace_access_observe_entry)
  },
  workspaceAccessObserveStart(input: unknown): { action: "prior" | "request-known" } {
    return callJson(input, (p, l, o, ol) => wasm.workspace_access_observe_start(p, l, o, ol))
  },
  workspaceAccessObservePlan(input: unknown): { action: "return" | "delivered" | "resume" | "continue" } {
    return callJson(input, (p, l, o, ol) => wasm.workspace_access_observe_plan(p, l, o, ol))
  },
  workspaceAccessContinueGate(input: unknown): { action: "waiting" | "assigned"; postPrompt: boolean } {
    return callJson(input, (p, l, o, ol) => wasm.workspace_access_continue_gate(p, l, o, ol))
  },
  workspaceAccessExpireDecision<T = unknown>(input: unknown): WorkspaceAccessExpireDecision<T> {
    return callStoredJson(input, (p, l, o, ol) => wasm.workspace_access_expire_decision(p, l, o, ol), ["resumeID", "outcome"])
  },
  workspaceAccessResumeNeedsPatch(input: unknown): boolean {
    return callBoolJson(input, wasm.workspace_access_resume_needs_patch)
  },
  workspaceAccessResumePatch(input: unknown): { slack: { channel: string; replyTs: string } } {
    return callJson(input, (p, l, o, ol) => wasm.workspace_access_resume_patch(p, l, o, ol))
  },
  workspaceAccessVerifiedPrompt(input: unknown): string {
    return callString(input, (p, l, o, ol) => wasm.workspace_access_verified_prompt(p, l, o, ol))
  },
  workspaceAccessUnavailableVerifiedText(input: unknown): string {
    return callString(input, (p, l, o, ol) => wasm.workspace_access_unavailable_verified_text(p, l, o, ol))
  },
  workspaceAccessResumeStatusText(input: unknown): string {
    return callString(input, (p, l, o, ol) => wasm.workspace_access_resume_status_text(p, l, o, ol))
  },
  workspaceAccessResumeRememberGate(input: unknown): { needs: boolean; verifiedAt: number } {
    return callJson(input, (p, l, o, ol) => wasm.workspace_access_resume_remember_gate(p, l, o, ol))
  },
  workspaceAccessCanResume(input: unknown): boolean {
    return callBoolJson(input, wasm.workspace_access_can_resume)
  },
  workspaceAccessSyntheticPayload(input: unknown): WorkspaceAccessSyntheticPayload {
    return callJson(input, (p, l, o, ol) => wasm.workspace_access_synthetic_payload(p, l, o, ol))
  },
}