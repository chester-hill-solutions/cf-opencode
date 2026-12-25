import { callJson, jsonForBlood, wasm, writeText } from "./runtime.js"
import { callDecodedJson } from "./undefined-json.js"

export interface WorkspaceReviewErrorPlanJson {
  status: number
  error: string
  cacheControl: string
}

export interface WorkspaceReviewRefusalPlanJson {
  status: number
  code: string
  error: string
  cacheControl: string
}

export interface WorkspaceReviewMethodPlanJson {
  status: number
  message: string
  allow: string
  cacheControl: string
}

export interface WorkspaceReviewRequestPlanJson {
  action: "error" | "method_not_allowed" | "summary" | "revision" | "public"
  status: number
  message: string
  allow: string
  cacheControl: string
}

export interface WorkspaceReviewResultJson {
  outcome: "passed" | "failed" | "timeout" | "oom" | "collector_error" | "not_run" | "cleanup_unknown"
  exitCode: number | null
  finishedAt: number
  provenance: "local_operator"
  cleanup: "confirmed" | "reconciled" | "unconfirmed"
}

export interface WorkspaceReviewCheckJson {
  requestID: string
  argv: string[]
  commit: string
  tree: string | null
  status: "requested" | "exported" | "queued" | "claimed" | "completed"
  comparison: "matches" | "different" | "unknown"
  result: WorkspaceReviewResultJson | null
}

export interface WorkspaceReviewResultPlanJson {
  ok: boolean
  error: string
  result: WorkspaceReviewResultJson | null
}

export interface WorkspaceReviewCheckPlanJson {
  ok: boolean
  error: string
  check: WorkspaceReviewCheckJson | null
}

export interface WorkspaceReviewRepositoryJson {
  bindingID: string
  repository: string
  baseBranch: string
  baseCommit: string | null
  workingBranch: string
  status: "pending" | "bound"
}

export interface WorkspaceReviewRevisionSelectionJson {
  ok: boolean
  error: string
  bindingID: string
  revision: { base: string; commit: string; tree: string } | null
}

export interface WorkspaceReviewSummarySelectionJson extends WorkspaceReviewRevisionSelectionJson {
  turnID: string | null
}

export interface WorkspaceReviewBindingJson {
  kind: "none" | "binding" | "invalid" | "empty" | "read"
  binding: unknown
  identity: string | null
}

export interface WorkspaceReviewBindingEqualJson {
  kind: "ok" | "invalid"
  same: boolean
}

export interface WorkspaceReviewSlackPlanJson {
  kind: "none" | "binding" | "invalid"
  binding: unknown
  identity: string | null
  publication: boolean
}

export interface WorkspaceReviewCopyJson {
  selection: string
  stale: string
  limit: string
  unavailable: string
  changes: boolean
}

export interface WorkspaceReviewResponsePlanJson {
  kind: "changes" | "patch"
  cacheControl: string
  contentType: string
  contentDisposition: string
  nosniff: string
}

export interface WorkspaceReviewSummaryResponseJson {
  ok: boolean
  error: string
  cacheControl: string
  contentType: string
  contentDisposition: string
  nosniff: string
}

export interface WorkspaceReviewOrderJson {
  kind: "none" | "unavailable" | "order"
  order: unknown
}

export interface WorkspaceReviewRestorePlanJson {
  kind: "method" | "json"
  status: number
  code: string
  error: string
  allow: string
  cacheControl: string
}

export interface WorkspaceReviewActionJson {
  action: string
}

export interface WorkspaceReviewBindingIDJson {
  ok: boolean
  bindingID: string
}

export interface WorkspaceReviewAvailabilityJson {
  set: boolean
  value: string
}

export interface WorkspaceReviewIndicesJson {
  indices: number[]
}

export interface WorkspaceReviewChecksStatusJson {
  enrich: boolean
  requestID: string
}

function flag(input: unknown, invoke: (input: number, length: number) => number): boolean {
  const encoded = writeText(jsonForBlood(input))
  return invoke(encoded.pointer, encoded.length) === 1
}

export const workspaceReviewBackend = {
  workspaceReviewCheckPath(path: string): boolean {
    return flag({ path }, wasm.workspace_review_check_path)
  },
  workspaceReviewCheckRoute(input: unknown): { kind: "github_ci" | "restore" | "review" | "checks" } {
    return callJson(input, (p, l, o, ol) => wasm.workspace_review_check_route(p, l, o, ol))
  },
  workspaceReviewRequestPlan(input: unknown): WorkspaceReviewRequestPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_review_request_plan(p, l, o, ol))
  },
  workspaceReviewErrorPlan(input: unknown): WorkspaceReviewErrorPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_review_error_plan(p, l, o, ol))
  },
  workspaceReviewRefusalPlan(input: unknown): WorkspaceReviewRefusalPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_review_refusal_plan(p, l, o, ol))
  },
  workspaceReviewMethodPlan(input: unknown): WorkspaceReviewMethodPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_review_method_plan(p, l, o, ol))
  },
  workspaceReviewPublicError(input: unknown): WorkspaceReviewErrorPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_review_public_error(p, l, o, ol))
  },
  workspaceReviewComparison(input: unknown): "matches" | "different" | "unknown" {
    return callJson(input, (p, l, o, ol) => wasm.workspace_review_comparison(p, l, o, ol))
  },
  workspaceReviewResult(input: unknown): WorkspaceReviewResultPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_review_result(p, l, o, ol))
  },
  workspaceReviewCheck(input: unknown): WorkspaceReviewCheckPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_review_check(p, l, o, ol))
  },
  workspaceReviewRepository(binding: unknown): WorkspaceReviewRepositoryJson | null {
    return callJson({ binding }, (p, l, o, ol) => wasm.workspace_review_repository(p, l, o, ol))
  },
  workspaceReviewRevisionSelection(input: unknown): WorkspaceReviewRevisionSelectionJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_review_revision_selection(p, l, o, ol))
  },
  workspaceReviewSummarySelection(input: unknown): WorkspaceReviewSummarySelectionJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_review_summary_selection(p, l, o, ol))
  },
  workspaceReviewSelectedBinding(input: unknown): WorkspaceReviewBindingJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_review_selected_binding(p, l, o, ol))
  },
  workspaceReviewBinding(input: unknown): WorkspaceReviewBindingJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_review_binding(p, l, o, ol))
  },
  workspaceReviewSlackPlan(input: unknown): WorkspaceReviewSlackPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_review_slack_plan(p, l, o, ol))
  },
  workspaceReviewBindingEqual(input: unknown): WorkspaceReviewBindingEqualJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_review_binding_equal(p, l, o, ol))
  },
  workspaceReviewBindingMatches(input: unknown): WorkspaceReviewBindingEqualJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_review_binding_matches(p, l, o, ol))
  },
  workspaceReviewRawMatches(input: unknown): boolean {
    return flag(input, wasm.workspace_review_raw_matches)
  },
  workspaceReviewHasCheckpoint(input: unknown): boolean {
    return flag(input, wasm.workspace_review_has_checkpoint)
  },
  workspaceReviewFilterIntents(input: unknown): WorkspaceReviewIndicesJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_review_filter_intents(p, l, o, ol))
  },
  workspaceReviewSetupReports(input: unknown): WorkspaceReviewIndicesJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_review_setup_reports(p, l, o, ol))
  },
  workspaceReviewGithubCiAuthority(input: unknown): boolean {
    return flag(input, wasm.workspace_review_github_ci_authority)
  },
  workspaceReviewRevisionCopy(input: unknown): WorkspaceReviewCopyJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_review_revision_copy(p, l, o, ol))
  },
  workspaceReviewRevisionResponse(input: unknown): WorkspaceReviewResponsePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_review_revision_response(p, l, o, ol))
  },
  workspaceReviewRevisionError(input: unknown): WorkspaceReviewErrorPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_review_revision_error(p, l, o, ol))
  },
  workspaceReviewPatchExportError(input: unknown): WorkspaceReviewErrorPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_review_patch_export_error(p, l, o, ol))
  },
  workspaceReviewSummaryOrder(input: unknown): WorkspaceReviewOrderJson {
    return callDecodedJson(input, (p, l, o, ol) => wasm.workspace_review_summary_order(p, l, o, ol))
  },
  workspaceReviewSummaryError(input: unknown): WorkspaceReviewErrorPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_review_summary_error(p, l, o, ol))
  },
  workspaceReviewSummaryResponse(input: unknown): WorkspaceReviewSummaryResponseJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_review_summary_response(p, l, o, ol))
  },
  workspaceReviewRestoreBindingId(input: unknown): WorkspaceReviewBindingIDJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_review_restore_binding_id(p, l, o, ol))
  },
  workspaceReviewRestoreBindingGate(input: unknown): WorkspaceReviewActionJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_review_restore_binding_gate(p, l, o, ol))
  },
  workspaceReviewRestoreBlocked(input: unknown): boolean {
    return flag(input, wasm.workspace_review_restore_blocked)
  },
  workspaceReviewRestoreGate(input: unknown): WorkspaceReviewActionJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_review_restore_gate(p, l, o, ol))
  },
  workspaceReviewRestoreCheckpoint(input: unknown): WorkspaceReviewActionJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_review_restore_checkpoint(p, l, o, ol))
  },
  workspaceReviewRestorePlan(input: unknown): WorkspaceReviewRestorePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_review_restore_plan(p, l, o, ol))
  },
  workspaceReviewRestoreAvailability(input: unknown): WorkspaceReviewAvailabilityJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_review_restore_availability(p, l, o, ol))
  },
  workspaceReviewMatchesHead(input: unknown): boolean {
    return flag(input, wasm.workspace_review_matches_head)
  },
  workspaceReviewSlackError(input: unknown = {}): string {
    return callJson(input, (p, l, o, ol) => wasm.workspace_review_slack_error(p, l, o, ol))
  },
  workspaceReviewChecksTarget(input: unknown): WorkspaceReviewBindingJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_review_checks_target(p, l, o, ol))
  },
  workspaceReviewChecksStatus(input: unknown): WorkspaceReviewChecksStatusJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_review_checks_status(p, l, o, ol))
  },
  workspaceReviewChecksStatusFailure(input: unknown = {}): WorkspaceReviewErrorPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_review_checks_status_failure(p, l, o, ol))
  },
}
