import { credentialSnapshot, fields } from "./device-credentials.js"
import { callJson, isolatedJson, wasm } from "./runtime.js"
import { callFlag } from "./stored-json.js"

export interface WorkspacePublishReplyJson {
  status: number
  cacheControl: string
  body: string
}

export interface WorkspacePublishRequestPlanJson {
  action: "status" | "publish" | "method_not_allowed"
  status: number
  message: string
  allow: string
}

export interface WorkspacePublishAccessJson {
  blocked: string | null
  error: string
  token: string | null
}

export interface WorkspacePublishSelectionJson {
  bindingID: string
  base: string
  commit: string
  tree: string
  remoteHead: string | null
}

export interface WorkspacePublishSelectionPlanJson {
  kind: "none" | "observe" | "selection"
  selection: WorkspacePublishSelectionJson | null
}

export interface WorkspacePublishReviewProjectionJson {
  pending: unknown
  publication: unknown
  stale: unknown
  publicationPresent: boolean
}

export type EvidenceCheckStatusJson = "requested" | "exported" | "queued" | "claimed" | "completed"
export type EvidenceCheckOutcomeJson =
  "passed" | "failed" | "timeout" | "oom" | "collector_error" | "not_run" | "cleanup_unknown"
export type EvidenceCleanupJson = "confirmed" | "reconciled" | "unconfirmed"

export interface EvidenceCheckJson {
  requestID: string
  argv: string[]
  status: EvidenceCheckStatusJson
  outcome: EvidenceCheckOutcomeJson | null
  exitCode: number | null
  finishedAt: number | null
  provenance: string | null
  cleanup: EvidenceCleanupJson | null
}

export interface EvidencePullRequestJson {
  number: number
  url: string
  draft: boolean
}

export interface EvidenceRecordJson {
  schemaVersion: 1
  requestID: string
  repository: string
  branch: string
  baseBranch: string
  base: string
  commit: string
  tree: string
  pullRequest: EvidencePullRequestJson
  publishedAt: number
  checksState: "available" | "unavailable"
  checks: EvidenceCheckJson[]
  delivery: "pending" | "delivered" | "failed"
  commentID: number | null
  commentURL: string | null
  attempts: number
  updatedAt: number
}

export interface EvidenceSummaryJson {
  state: "pending" | "delivered" | "failed"
  commit: string
  tree: string
  commentURL: string | null
}

export interface EvidenceRecordsJson {
  records: EvidenceRecordJson[]
}

export interface EvidenceSummaryPlanJson {
  found: boolean
  summary: EvidenceSummaryJson | null
}

export interface EvidenceSelectionJson {
  existingFound: boolean
  existing: EvidenceRecordJson | null
  reusable: boolean
  delivered: boolean
  deliveredSummary: EvidenceSummaryJson | null
}

export interface EvidenceComposePlanJson {
  ok: boolean
  record: EvidenceRecordJson | null
}

export interface PublishPlanJson {
  action: "conflict" | "resume" | "legacy_replay" | "start"
  requestID: string
  prior: unknown
  publication: unknown
}

export interface StartPlanJson {
  action: "pending" | "review_required" | "stale" | "nothing_to_publish" | "proceed"
  requestID: string
  intent: unknown
}

export interface RemotePlanJson {
  action: string
  requestID: string
  effect: string | null
}

export interface ResumePlanJson {
  action: "conflict" | "completed" | "stale" | "reconcile"
  requestID: string
  effect: string | null
  binding: unknown
  revision: unknown
  receipt: unknown
  intent: unknown
}

export interface EntryOutJson {
  entry: unknown
}

export interface ControlPushJson {
  kind: "unsupported" | "verified" | "stale" | "restore-unavailable" | "unknown"
}

export interface PushResultPlanJson {
  action: "stale" | "unsupported" | "pending" | "confirm"
  requestID: string
  effect: string | null
  restoreUnavailable: boolean
  recordEntry: unknown
  hasRecord: boolean
}

export interface ConfirmGateJson {
  action: "pending" | "stale" | "proceed"
  effect: string | null
}

export interface PullRequestRequestJson {
  repository: string
  branch: string
  baseBranch: string
  commit: string
  title: string
  body: string
}

export interface ReceiptJson {
  schemaVersion: 1
  requestID: string
  repository: string
  branch: string
  baseBranch: string
  commit: string
  pullRequest: EvidencePullRequestJson
  publishedAt: number
}

export interface JournalReceiptJson {
  found: boolean
  receipt: unknown
}

export const workspacePublishBackend = {
  workspacePublishRequestPlan(input: unknown): WorkspacePublishRequestPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_publish_request_plan(p, l, o, ol))
  },
  workspacePublishErrorPlan(input: unknown): WorkspacePublishReplyJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_publish_error_plan(p, l, o, ol))
  },
  workspacePublishStatusReply(input: unknown): WorkspacePublishReplyJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_publish_status_reply(p, l, o, ol))
  },
  workspacePublishPublicationReply(input: unknown): WorkspacePublishReplyJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_publish_publication_reply(p, l, o, ol))
  },
  workspacePublishRetainedMetadata(input: unknown): boolean {
    return callFlag(input, wasm.workspace_publish_retained_metadata)
  },
  workspacePublishBinding(input: unknown): { kind: "none" | "binding"; binding: unknown } {
    return callJson(input, (p, l, o, ol) => wasm.workspace_publish_binding(p, l, o, ol))
  },
  workspacePublishSameBinding(input: unknown): boolean {
    return callFlag(input, wasm.workspace_publish_same_binding)
  },
  workspacePublishBindingEqual(input: unknown): boolean {
    return callFlag(input, wasm.workspace_publish_binding_equal)
  },
  workspacePublishPublicationAccess(input: unknown): WorkspacePublishAccessJson {
    const facts = credentialSnapshot(input)
    const row = fields(facts)
    const token = row.token
    if (typeof token !== "string") {
      if (token !== undefined && token !== null) return isolatedJson(facts, local => local.workspace_publish_publication_access)
      return callJson(facts, wasm.workspace_publish_publication_access)
    }
    // Keep only the whitespace class. Blood decides whether access is
    // blocked and whether the untrimmed token belongs in the result.
    row.token = token.trim() ? "x" : ""
    const result = callJson<WorkspacePublishAccessJson>(facts, wasm.workspace_publish_publication_access)
    if (result.token !== null) result.token = token
    return result
  },
  workspacePublishSelectionPlan(input: unknown): WorkspacePublishSelectionPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_publish_selection_plan(p, l, o, ol))
  },
  workspacePublishReviewProjection(input: unknown): WorkspacePublishReviewProjectionJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_publish_review_projection(p, l, o, ol))
  },
  workspacePublishEvidenceRecords(input: unknown): EvidenceRecordsJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_publish_evidence_records(p, l, o, ol))
  },
  workspacePublishEvidenceBindingMatches(input: unknown): boolean {
    return callFlag(input, wasm.workspace_publish_evidence_binding_matches)
  },
  workspacePublishEvidenceSummary(input: unknown): EvidenceSummaryPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_publish_evidence_summary(p, l, o, ol))
  },
  workspacePublishEvidenceSelection(input: unknown): EvidenceSelectionJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_publish_evidence_selection(p, l, o, ol))
  },
  workspacePublishEvidenceRecordMatch(input: unknown): boolean {
    return callFlag(input, wasm.workspace_publish_evidence_record_match)
  },
  workspacePublishEvidenceCheck(input: unknown): { ok: boolean; check: unknown } {
    return callJson(input, (p, l, o, ol) => wasm.workspace_publish_evidence_check(p, l, o, ol))
  },
  workspacePublishComposeEvidence(input: unknown): EvidenceComposePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_publish_compose_evidence(p, l, o, ol))
  },
  workspacePublishEvidenceAttempt(input: unknown): EvidenceRecordJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_publish_evidence_attempt(p, l, o, ol))
  },
  workspacePublishEvidenceDelivery(input: unknown): EvidenceRecordJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_publish_evidence_delivery(p, l, o, ol))
  },
  workspacePublishEvidenceSave(input: unknown): EvidenceRecordsJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_publish_evidence_save(p, l, o, ol))
  },
  workspacePublishPublishPlan(input: unknown): PublishPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_publish_publish_plan(p, l, o, ol))
  },
  workspacePublishJournalRecord(input: unknown): { history: unknown[] } {
    return callJson(input, (p, l, o, ol) => wasm.workspace_publish_journal_record(p, l, o, ol))
  },
  workspacePublishStartPlan(input: unknown): StartPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_publish_start_plan(p, l, o, ol))
  },
  workspacePublishStartRemotePlan(input: unknown): RemotePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_publish_start_remote_plan(p, l, o, ol))
  },
  workspacePublishResumePlan(input: unknown): ResumePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_publish_resume_plan(p, l, o, ol))
  },
  workspacePublishMatchesRequest(input: unknown): boolean {
    return callFlag(input, wasm.workspace_publish_matches_request)
  },
  workspacePublishReconcilePlan(input: unknown): RemotePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_publish_reconcile_plan(p, l, o, ol))
  },
  workspacePublishEntryStage(input: unknown): EntryOutJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_publish_entry_stage(p, l, o, ol))
  },
  workspacePublishControlPush(input: unknown): ControlPushJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_publish_control_push(p, l, o, ol))
  },
  workspacePublishPushResultPlan(input: unknown): PushResultPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_publish_push_result_plan(p, l, o, ol))
  },
  workspacePublishConfirmGate(input: unknown): ConfirmGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_publish_confirm_gate(p, l, o, ol))
  },
  workspacePublishPullRequest(input: unknown): PullRequestRequestJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_publish_pull_request(p, l, o, ol))
  },
  workspacePublishReceipt(input: unknown): ReceiptJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_publish_receipt(p, l, o, ol))
  },
  workspacePublishJournalReceipt(input: unknown): JournalReceiptJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_publish_journal_receipt(p, l, o, ol))
  },
}