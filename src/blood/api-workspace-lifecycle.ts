import { callText, jsonForBlood, wasm } from "./runtime.js"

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

function decode<T>(invoke: (p: number, l: number, o: number, ol: number) => number, input: unknown): T {
  return JSON.parse(callText(invoke, jsonForBlood(input))) as T
}

export const workspaceLifecycleBackend = {
  workspaceLifecycleConstants(): WorkspaceLifecycleConstants {
    return decode((p, l, o, ol) => wasm.workspace_lifecycle_constants(p, l, o, ol), {})
  },
  workspaceLifecycleParseUpdate(value: unknown): WorkspaceLifecycleUpdateParse {
    return decode((p, l, o, ol) => wasm.workspace_lifecycle_parse_update(p, l, o, ol), value)
  },
  workspaceLifecycleUpdateDecision(input: unknown): WorkspaceLifecycleUpdateDecision {
    return decode((p, l, o, ol) => wasm.workspace_lifecycle_update_decision(p, l, o, ol), input)
  },
  workspaceLifecycleProfileCheck(profile: unknown): WorkspaceLifecycleStatus {
    return decode((p, l, o, ol) => wasm.workspace_lifecycle_profile_check(p, l, o, ol), { profile })
  },
  workspaceLifecycleNewProfile(profileID: string): WorkspaceLifecycleProfile {
    return decode((p, l, o, ol) => wasm.workspace_lifecycle_new_profile(p, l, o, ol), { profileID })
  },
  workspaceLifecycleProfileView(profile: unknown, pending: boolean): WorkspaceLifecycleProfile {
    return decode((p, l, o, ol) => wasm.workspace_lifecycle_profile_view(p, l, o, ol), { profile, pending })
  },
  workspaceLifecycleParseDiscard(value: unknown): WorkspaceLifecycleDiscardParse {
    return decode((p, l, o, ol) => wasm.workspace_lifecycle_parse_discard(p, l, o, ol), value)
  },
  workspaceLifecycleParseLegacy(value: unknown): WorkspaceLifecycleLegacyParse {
    return decode((p, l, o, ol) => wasm.workspace_lifecycle_parse_legacy(p, l, o, ol), value)
  },
  workspaceLifecycleLegacyIntent(operation: "reset" | "delete", profile: unknown): WorkspaceLifecycleLegacyParse {
    return decode((p, l, o, ol) => wasm.workspace_lifecycle_legacy_intent(p, l, o, ol), { operation, profile })
  },
  workspaceLifecycleLegacyCheck(operation: "reset" | "delete", profile: unknown, record: unknown): WorkspaceLifecycleStatus {
    return decode((p, l, o, ol) => wasm.workspace_lifecycle_legacy_check(p, l, o, ol), { operation, profile, record })
  },
  workspaceLifecycleCanonicalCheck(input: unknown): WorkspaceLifecycleCanonicalCheck {
    return decode((p, l, o, ol) => wasm.workspace_lifecycle_canonical_check(p, l, o, ol), input)
  },
  workspaceLifecycleDiscardRecordCheck(input: unknown): WorkspaceLifecycleRecordCheck {
    return decode((p, l, o, ol) => wasm.workspace_lifecycle_discard_record_check(p, l, o, ol), input)
  },
  workspaceLifecyclePendingIdCheck(present: boolean, value: unknown): WorkspaceLifecyclePendingIdCheck {
    return decode((p, l, o, ol) => wasm.workspace_lifecycle_pending_id_check(p, l, o, ol),
      { present, value: value ?? null })
  },
  workspaceLifecycleHasPendingRecordCheck(present: boolean, record: unknown): WorkspaceLifecycleStatus {
    return decode((p, l, o, ol) => wasm.workspace_lifecycle_has_pending_record_check(p, l, o, ol),
      { present, record: record ?? null })
  },
  workspaceLifecycleDiscardGetPlan(input: unknown): WorkspaceLifecycleGetPlan {
    return decode((p, l, o, ol) => wasm.workspace_lifecycle_discard_get_plan(p, l, o, ol), input)
  },
  workspaceLifecycleDiscardPrevious(input: unknown): WorkspaceLifecyclePreviousDecision {
    return decode((p, l, o, ol) => wasm.workspace_lifecycle_discard_previous(p, l, o, ol), input)
  },
  workspaceLifecycleDiscardCurrentCheck(request: unknown, current: unknown): WorkspaceLifecycleStatus {
    return decode((p, l, o, ol) => wasm.workspace_lifecycle_discard_current_check(p, l, o, ol), { request, current })
  },
  workspaceLifecycleDiscardLegacyCheck(present: boolean): WorkspaceLifecycleStatus {
    return decode((p, l, o, ol) => wasm.workspace_lifecycle_discard_legacy_check(p, l, o, ol), { present })
  },
  workspaceLifecycleDiscardRecord(input: unknown): WorkspaceLifecycleDiscardRecord {
    return decode((p, l, o, ol) => wasm.workspace_lifecycle_discard_record(p, l, o, ol), input)
  },
  workspaceLifecycleDiscardPending(input: unknown): WorkspaceLifecyclePendingDecision {
    return decode((p, l, o, ol) => wasm.workspace_lifecycle_discard_pending(p, l, o, ol), input)
  },
  workspaceLifecycleBeforeCleanup(input: unknown): WorkspaceLifecycleBeforeCleanup {
    return decode((p, l, o, ol) => wasm.workspace_lifecycle_before_cleanup(p, l, o, ol), input)
  },
  workspaceLifecycleDiscardSavedCheck(present: boolean, record: unknown): WorkspaceLifecycleStatus {
    return decode((p, l, o, ol) => wasm.workspace_lifecycle_discard_saved_check(p, l, o, ol),
      { present, record: record ?? null })
  },
  workspaceLifecycleDiscardCompletion(input: unknown): WorkspaceLifecycleCompletion {
    return decode((p, l, o, ol) => wasm.workspace_lifecycle_discard_completion(p, l, o, ol), input)
  },
  workspaceLifecycleAliasCompletion(input: unknown): WorkspaceLifecycleAliasCompletion {
    return decode((p, l, o, ol) => wasm.workspace_lifecycle_alias_completion(p, l, o, ol), input)
  },
  workspaceLifecyclePendingValueMatches(value: unknown, canonicalID: string): boolean {
    return decode((p, l, o, ol) => wasm.workspace_lifecycle_pending_value_matches(p, l, o, ol),
      { value: value ?? null, canonicalID })
  },
  workspaceLifecyclePendingFence(value: unknown, canonicalID: string): WorkspaceLifecycleStatus {
    return decode((p, l, o, ol) => wasm.workspace_lifecycle_pending_fence(p, l, o, ol),
      { value: value ?? null, canonicalID })
  },
  workspaceLifecycleDiscardPendingGuard(present: boolean): WorkspaceLifecycleStatus {
    return decode((p, l, o, ol) => wasm.workspace_lifecycle_discard_pending_guard(p, l, o, ol), { present })
  },
  workspaceLifecycleFetchError(input: unknown): WorkspaceLifecycleErrorResponse {
    return decode((p, l, o, ol) => wasm.workspace_lifecycle_fetch_error(p, l, o, ol), input)
  },
  workspaceLifecycleLegacyError(input: unknown): WorkspaceLifecycleErrorResponse {
    return decode((p, l, o, ol) => wasm.workspace_lifecycle_legacy_error(p, l, o, ol), input)
  },
  workspaceLifecycleRoute(pathname: string, method: string): WorkspaceLifecycleRoute {
    return decode((p, l, o, ol) => wasm.workspace_lifecycle_route(p, l, o, ol), { pathname, method })
  },
}