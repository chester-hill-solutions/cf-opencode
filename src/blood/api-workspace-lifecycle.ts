import { callJson, wasm } from "./runtime.js"

export interface WorkspaceLifecycleProfile {
  schemaVersion: 1
  profileID: string
  revision: number
  retention: "persistent" | "disposable"
  name: string | null
  status: "active" | "discarding"
}

export interface WorkspaceLifecycleDiscardRecord {
  schemaVersion: 1
  requestID: string
  expectedProfileID: string
  expectedRevision: number
  status: "prepared" | "pending" | "complete"
  createdAt: number
  completedAt: number | null
}

export interface WorkspaceLifecycleDiscardAliasRecord extends WorkspaceLifecycleDiscardRecord {
  canonicalRequestID: string
}

export interface WorkspaceLifecycleStatus {
  ok: boolean
  code: string
  status: number
}

export interface WorkspaceLifecycleConstants {
  pendingKey: string
  legacyKey: string
}

export interface WorkspaceLifecycleUpdateParse extends WorkspaceLifecycleStatus {
  expectedProfileID: string
  expectedRevision: number
  retention: string
  keepName: boolean
  name: string | null
}

export interface WorkspaceLifecycleUpdateDecision extends WorkspaceLifecycleStatus {
  kind: "unchanged" | "updated" | ""
  workspace: WorkspaceLifecycleProfile
}

export interface WorkspaceLifecycleDiscardParse extends WorkspaceLifecycleStatus {
  requestID: string
  expectedProfileID: string
  expectedRevision: number
}

export interface WorkspaceLifecycleLegacyRecord {
  schemaVersion: 1
  operation: "reset" | "delete"
  profileID: string
  revision: number
}

export interface WorkspaceLifecycleLegacyParse extends WorkspaceLifecycleStatus {
  record: WorkspaceLifecycleLegacyRecord
}

export interface WorkspaceLifecycleCanonicalCheck extends WorkspaceLifecycleStatus {
  canonical: string
}

export interface WorkspaceLifecycleRecordCheck extends WorkspaceLifecycleStatus {
  present: boolean
  record: WorkspaceLifecycleDiscardRecord
}

export interface WorkspaceLifecyclePendingIdCheck extends WorkspaceLifecycleStatus {
  candidate: boolean
}

export interface WorkspaceLifecycleGetPlan extends WorkspaceLifecycleStatus {
  hasSelection: boolean
  selection: string
}

export interface WorkspaceLifecyclePreviousDecision extends WorkspaceLifecycleStatus {
  kind: "continue" | "complete" | ""
  previous: WorkspaceLifecycleDiscardRecord | null
}

export interface WorkspaceLifecyclePendingDecision extends WorkspaceLifecycleStatus {
  canonicalID: string
  pendingActive: boolean
}

export interface WorkspaceLifecycleBeforeCleanup extends WorkspaceLifecycleStatus {
  kind: "new" | "none" | "alias" | ""
  alias: WorkspaceLifecycleDiscardAliasRecord | null
}

export interface WorkspaceLifecycleCompletion extends WorkspaceLifecycleStatus {
  complete: WorkspaceLifecycleDiscardRecord
  responseDiscard: WorkspaceLifecycleDiscardRecord
  successor: WorkspaceLifecycleProfile
}

export interface WorkspaceLifecycleAliasCompletion {
  updated: boolean
  alias: WorkspaceLifecycleDiscardAliasRecord
}

export interface WorkspaceLifecycleErrorResponse {
  error: string
  code: string
  status: number
}

export interface WorkspaceLifecycleRoute {
  kind: "profile_get" | "profile_put" | "discard_get" | "discard_post" | "method_not_allowed" | "not_found"
  status: number
  message: string
  allow: string
  jsonError: string
}

export const workspaceLifecycleBackend = {
  workspaceLifecycleConstants(): WorkspaceLifecycleConstants {
    return callJson({}, wasm.workspace_lifecycle_constants)
  },
  workspaceLifecycleParseUpdate(value: unknown): WorkspaceLifecycleUpdateParse {
    return callJson(value, wasm.workspace_lifecycle_parse_update)
  },
  workspaceLifecycleUpdateDecision(input: unknown): WorkspaceLifecycleUpdateDecision {
    return callJson(input, wasm.workspace_lifecycle_update_decision)
  },
  workspaceLifecycleProfileCheck(profile: unknown): WorkspaceLifecycleStatus {
    return callJson({ profile }, wasm.workspace_lifecycle_profile_check)
  },
  workspaceLifecycleNewProfile(profileID: string): WorkspaceLifecycleProfile {
    return callJson({ profileID }, wasm.workspace_lifecycle_new_profile)
  },
  workspaceLifecycleProfileView(profile: unknown, pending: boolean): WorkspaceLifecycleProfile {
    return callJson({ profile, pending }, wasm.workspace_lifecycle_profile_view)
  },
  workspaceLifecycleParseDiscard(value: unknown): WorkspaceLifecycleDiscardParse {
    return callJson(value, wasm.workspace_lifecycle_parse_discard)
  },
  workspaceLifecycleParseLegacy(value: unknown): WorkspaceLifecycleLegacyParse {
    return callJson(value, wasm.workspace_lifecycle_parse_legacy)
  },
  workspaceLifecycleLegacyIntent(operation: "reset" | "delete", profile: unknown): WorkspaceLifecycleLegacyParse {
    return callJson({ operation, profile }, wasm.workspace_lifecycle_legacy_intent)
  },
  workspaceLifecycleLegacyCheck(operation: "reset" | "delete", profile: unknown, record: unknown): WorkspaceLifecycleStatus {
    return callJson({ operation, profile, record }, wasm.workspace_lifecycle_legacy_check)
  },
  workspaceLifecycleCanonicalCheck(input: unknown): WorkspaceLifecycleCanonicalCheck {
    return callJson(input, wasm.workspace_lifecycle_canonical_check)
  },
  workspaceLifecycleDiscardRecordCheck(input: unknown): WorkspaceLifecycleRecordCheck {
    return callJson(input, wasm.workspace_lifecycle_discard_record_check)
  },
  workspaceLifecyclePendingIdCheck(present: boolean, value: unknown): WorkspaceLifecyclePendingIdCheck {
    return callJson({ present, value: value ?? null }, wasm.workspace_lifecycle_pending_id_check)
  },
  workspaceLifecycleHasPendingRecordCheck(present: boolean, record: unknown): WorkspaceLifecycleStatus {
    return callJson({ present, record: record ?? null }, wasm.workspace_lifecycle_has_pending_record_check)
  },
  workspaceLifecycleDiscardGetPlan(input: unknown): WorkspaceLifecycleGetPlan {
    return callJson(input, wasm.workspace_lifecycle_discard_get_plan)
  },
  workspaceLifecycleDiscardPrevious(input: unknown): WorkspaceLifecyclePreviousDecision {
    return callJson(input, wasm.workspace_lifecycle_discard_previous)
  },
  workspaceLifecycleDiscardCurrentCheck(request: unknown, current: unknown): WorkspaceLifecycleStatus {
    return callJson({ request, current }, wasm.workspace_lifecycle_discard_current_check)
  },
  workspaceLifecycleDiscardLegacyCheck(present: boolean): WorkspaceLifecycleStatus {
    return callJson({ present }, wasm.workspace_lifecycle_discard_legacy_check)
  },
  workspaceLifecycleDiscardRecord(input: unknown): WorkspaceLifecycleDiscardRecord {
    return callJson(input, wasm.workspace_lifecycle_discard_record)
  },
  workspaceLifecycleDiscardPending(input: unknown): WorkspaceLifecyclePendingDecision {
    return callJson(input, wasm.workspace_lifecycle_discard_pending)
  },
  workspaceLifecycleBeforeCleanup(input: unknown): WorkspaceLifecycleBeforeCleanup {
    return callJson(input, wasm.workspace_lifecycle_before_cleanup)
  },
  workspaceLifecycleDiscardSavedCheck(present: boolean, record: unknown): WorkspaceLifecycleStatus {
    return callJson({ present, record: record ?? null }, wasm.workspace_lifecycle_discard_saved_check)
  },
  workspaceLifecycleDiscardCompletion(input: unknown): WorkspaceLifecycleCompletion {
    return callJson(input, wasm.workspace_lifecycle_discard_completion)
  },
  workspaceLifecycleAliasCompletion(input: unknown): WorkspaceLifecycleAliasCompletion {
    return callJson(input, wasm.workspace_lifecycle_alias_completion)
  },
  workspaceLifecyclePendingValueMatches(value: unknown, canonicalID: string): boolean {
    return callJson({ value: value ?? null, canonicalID }, wasm.workspace_lifecycle_pending_value_matches)
  },
  workspaceLifecyclePendingFence(value: unknown, canonicalID: string): WorkspaceLifecycleStatus {
    return callJson({ value: value ?? null, canonicalID }, wasm.workspace_lifecycle_pending_fence)
  },
  workspaceLifecycleDiscardPendingGuard(present: boolean): WorkspaceLifecycleStatus {
    return callJson({ present }, wasm.workspace_lifecycle_discard_pending_guard)
  },
  workspaceLifecycleFetchError(input: unknown): WorkspaceLifecycleErrorResponse {
    return callJson(input, wasm.workspace_lifecycle_fetch_error)
  },
  workspaceLifecycleLegacyError(input: unknown): WorkspaceLifecycleErrorResponse {
    return callJson(input, wasm.workspace_lifecycle_legacy_error)
  },
  workspaceLifecycleRoute(pathname: string, method: string): WorkspaceLifecycleRoute {
    return callJson({ pathname, method }, wasm.workspace_lifecycle_route)
  },
}