import { callFlag } from "./stored-json.js"
import { callJson, wasm } from "./runtime.js"

export type HarnessFeedbackIssueWorkAction =
  | "ticket"
  | "branch_agent_tools_disabled"
  | "agent_tools"
  | "agent_tools_unavailable"
  | "feedback"

export interface HarnessFeedbackIssueWorkActionJson {
  action: HarnessFeedbackIssueWorkAction
  status: number
  body: unknown
}

export interface HarnessFeedbackWorkRouteJson {
  action: "admit" | "defer"
}

export interface HarnessFeedbackMethodGateJson {
  action: "get" | "post" | "reject"
  status: number
}

export interface HarnessFeedbackDeliveryJson {
  ok: boolean
  key: string
  matches: boolean
  status: number
  prompt: string
}

export interface HarnessFeedbackReceiptJson {
  status: number
  body: unknown
}

export interface HarnessFeedbackPriorPlanJson {
  done: boolean
  status: number
  body: unknown
}

export interface HarnessFeedbackGateJson {
  allowed: boolean
  status: number
}

export interface HarnessFeedbackEnqueueGateJson {
  accepted: boolean
  status: number
}

export interface HarnessFeedbackPendingNewJson {
  pending: unknown
}

export interface HarnessFeedbackDeferResponseJson {
  status: number
  body: unknown
  log: { event: string; fields: Record<string, unknown> }
}

export interface HarnessFeedbackVerifyEntryJson {
  action: "advance" | "reschedule" | "lookup"
  rescheduleAt: number | null
}

export interface HarnessFeedbackRetryJson {
  retryAfterMs: number
  status?: number
}

export interface HarnessFeedbackLookupPlanJson {
  action: "admit" | "advance"
  retry: HarnessFeedbackRetryJson | null
}

export interface HarnessFeedbackAdmitRetryJson {
  retry: { retryAfterMs: number } | null
}

export interface HarnessFeedbackAdvancePlanJson {
  write: boolean
  delete: boolean
  record: unknown
  log: { event: string; fields: Record<string, unknown> } | null
  reschedule: boolean
  rescheduleAt: number | null
}

export const harnessFeedbackWorkBackend = {
  harnessFeedbackWorkPath(input: { path: string }): boolean {
    return callFlag(input, wasm.harness_feedback_work_path)
  },
  harnessFeedbackIssueWorkPath(input: { path: string }): boolean {
    return callFlag(input, wasm.harness_feedback_issue_work_path)
  },
  harnessFeedbackIssueWorkAction(input: {
    path: string
    keyPresent: boolean
    key: string
    hasAgent: boolean
  }): HarnessFeedbackIssueWorkActionJson {
    return callJson(input, (p, l, o, ol) => wasm.harness_feedback_issue_work_action(p, l, o, ol))
  },
  harnessFeedbackWorkRoute(input: { path: string }): HarnessFeedbackWorkRouteJson {
    return callJson(input, (p, l, o, ol) => wasm.harness_feedback_work_route(p, l, o, ol))
  },
  harnessFeedbackMethodGate(input: { route: "admit" | "defer"; method: string }): HarnessFeedbackMethodGateJson {
    return callJson(input, (p, l, o, ol) => wasm.harness_feedback_method_gate(p, l, o, ol))
  },
  harnessFeedbackDelivery(input: { delivery: unknown; expectedKey: string | null }): HarnessFeedbackDeliveryJson {
    return callJson(input, (p, l, o, ol) => wasm.harness_feedback_delivery(p, l, o, ol))
  },
  harnessFeedbackReceiptPlan(input: { key: string; turnID: string }): HarnessFeedbackReceiptJson {
    return callJson(input, (p, l, o, ol) => wasm.harness_feedback_receipt_plan(p, l, o, ol))
  },
  harnessFeedbackGetPlan(input: { key: string | null; turnID: unknown }): HarnessFeedbackReceiptJson {
    return callJson(input, (p, l, o, ol) => wasm.harness_feedback_get_plan(p, l, o, ol))
  },
  harnessFeedbackPriorPlan(input: { key: string; turnID: unknown }): HarnessFeedbackPriorPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.harness_feedback_prior_plan(p, l, o, ol))
  },
  harnessFeedbackVerificationRequired(input: { verificationID: unknown }): boolean {
    return callFlag(input, wasm.harness_feedback_verification_required)
  },
  harnessFeedbackVerificationGate(input: {
    verificationID: unknown
    pending: unknown
  }): HarnessFeedbackGateJson {
    return callJson(input, (p, l, o, ol) => wasm.harness_feedback_verification_gate(p, l, o, ol))
  },
  harnessFeedbackWorkspaceGate(input: { state: unknown; selection: unknown }): HarnessFeedbackGateJson {
    return callJson(input, (p, l, o, ol) => wasm.harness_feedback_workspace_gate(p, l, o, ol))
  },
  harnessFeedbackEnqueueGate(input: { outcome: unknown }): HarnessFeedbackEnqueueGateJson {
    return callJson(input, (p, l, o, ol) => wasm.harness_feedback_enqueue_gate(p, l, o, ol))
  },
  harnessFeedbackPendingReuse(input: { prior: unknown; delivery: unknown; now: number }): boolean {
    return callFlag(input, wasm.harness_feedback_pending_reuse)
  },
  harnessFeedbackPendingNew(input: {
    delivery: unknown
    retryAfterMs: number
    now: number
    newId: string
  }): HarnessFeedbackPendingNewJson {
    return callJson(input, (p, l, o, ol) => wasm.harness_feedback_pending_new(p, l, o, ol))
  },
  harnessFeedbackDeferResponse(input: {
    key: string
    pending: unknown
    reuse: boolean
    status: unknown
  }): HarnessFeedbackDeferResponseJson {
    return callJson(input, (p, l, o, ol) => wasm.harness_feedback_defer_response(p, l, o, ol))
  },
  harnessFeedbackVerifyEntry(input: {
    pending: unknown
    configuration: { repository: string; baseBranch: string } | null
    key: string | null
    now: number
  }): HarnessFeedbackVerifyEntryJson {
    return callJson(input, (p, l, o, ol) => wasm.harness_feedback_verify_entry(p, l, o, ol))
  },
  harnessFeedbackLookupPlan(input: { lookup: unknown }): HarnessFeedbackLookupPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.harness_feedback_lookup_plan(p, l, o, ol))
  },
  harnessFeedbackAdmitRetry(input: { status: number }): HarnessFeedbackAdmitRetryJson {
    return callJson(input, (p, l, o, ol) => wasm.harness_feedback_admit_retry(p, l, o, ol))
  },
  harnessFeedbackAdvancePlan(input: {
    pending: unknown
    latest: unknown
    retry: unknown
    now: number
  }): HarnessFeedbackAdvancePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.harness_feedback_advance_plan(p, l, o, ol))
  },
}
