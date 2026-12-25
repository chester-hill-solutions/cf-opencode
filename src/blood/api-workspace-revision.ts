import { callJson, wasm } from "./runtime.js"

export interface WorkspaceRevisionReviewJson {
  bindingID: string
  base: string
  commit: string
  tree: string
  remoteHead: string | null
}

export type WorkspaceRevisionSubmitPlanJson =
  | {
    action: "reply"
    status: number
    error: string
    code: string
    cacheControl: string
    key: null
    review: null
    prompt: ""
    digestText: ""
  }
  | {
    action: "proceed"
    status: 0
    error: ""
    code: ""
    cacheControl: string
    key: unknown
    review: WorkspaceRevisionReviewJson
    prompt: string
    digestText: string
  }

export type WorkspaceRevisionSessionPlanJson =
  | {
    action: "reply"
    status: number
    error: string
    code: string
    cacheControl: string
    sessionID: null
  }
  | {
    action: "continue"
    status: 0
    error: ""
    code: ""
    cacheControl: string
    sessionID: string
  }

export type WorkspaceRevisionReceiptActionJson = "conflict" | "accepted" | "refused" | "queue_refusal"

export interface WorkspaceRevisionReceiptPlanJson {
  action: WorkspaceRevisionReceiptActionJson
  status: number
  error: string
  code: string
  cacheControl: string
}

export type WorkspaceRevisionGateCodeJson =
  | "WORKSPACE_REVISION_SESSION_CHANGED"
  | "WORKSPACE_REVISION_BINDING_CHANGED"
  | "WORKSPACE_REVISION_CHECKOUT_UNVERIFIED"
  | "WORKSPACE_REVISION_CHECKOUT_CHANGED"
  | "WORKSPACE_REVISION_REMOTE_CHANGED"

export type WorkspaceRevisionGateJson =
  | { action: "continue"; code: "" }
  | { action: "block"; code: WorkspaceRevisionGateCodeJson }

export const workspaceRevisionBackend = {
  workspaceRevisionSubmitPlan(input: {
    text: string
    key?: unknown
    replaceQueue?: unknown
    delivery?: unknown
    user?: unknown
    revision?: unknown
  }): WorkspaceRevisionSubmitPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_revision_submit_plan(p, l, o, ol))
  },
  workspaceRevisionSessionPlan(input: { sessionID?: unknown }): WorkspaceRevisionSessionPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_revision_session_plan(p, l, o, ol))
  },
  workspaceRevisionReceiptPlan(input: {
    kind?: unknown
    duplicate?: unknown
    turn?: unknown
  }): WorkspaceRevisionReceiptPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_revision_receipt_plan(p, l, o, ol))
  },
  workspaceRevisionBindingGate(input: { state: unknown; revision: unknown }): WorkspaceRevisionGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_revision_binding_gate(p, l, o, ol))
  },
  workspaceRevisionCheckoutGate(input: { head: unknown; revision: unknown }): WorkspaceRevisionGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_revision_checkout_gate(p, l, o, ol))
  },
  workspaceRevisionRemoteGate(input: {
    remote: unknown
    remotePresent: boolean
    revision: unknown
  }): WorkspaceRevisionGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_revision_remote_gate(p, l, o, ol))
  },
}
