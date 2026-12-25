import { callJson, callOut, wasm } from "./runtime.js"

export interface WorkspacePreflightRoutePlanJson {
  action: "inspect" | "method_not_allowed"
  status: number
  cacheControl: string
  body: string
  allow: string
}

export interface WorkspacePreflightGateJson {
  action: "proceed" | "reply"
  status: number
  cacheControl: string
  body: string
  allow: string
}

export interface WorkspacePreflightControlPlanJson {
  url: string
  method: "GET"
  timeoutMs: number
  redirect: "manual"
  maxBodyBytes: number
  readTimeoutMs: number
  cacheControl: string
}

export interface WorkspacePreflightResponseGateJson {
  action: "parse" | "passthrough"
}

export interface WorkspacePreflightResponseClassifyJson {
  action: "validate" | "passthrough"
}

export interface WorkspacePreflightResponsePlanJson {
  action: "report" | "error" | "passthrough"
  error: string
  body: string
  cacheControl: string
  contentType: string
  deleteContentLength: boolean
}

export interface WorkspacePreflightReplyJson {
  status: number
  cacheControl: string
  body: string
  allow: string
}

export const workspacePreflightRouteBackend = {
  workspacePreflightRoute(input: { method: string }): WorkspacePreflightRoutePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_preflight_route(p, l, o, ol))
  },
  workspacePreflightGate(input: { warm: boolean; controlToken: string }): WorkspacePreflightGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_preflight_gate(p, l, o, ol))
  },
  workspacePreflightControlPlan(): WorkspacePreflightControlPlanJson {
    return JSON.parse(callOut((out, outLength) => wasm.workspace_preflight_control_plan(out, outLength))) as WorkspacePreflightControlPlanJson
  },
  workspacePreflightResponseGate(input: { status: number; bodyPresent: boolean }): WorkspacePreflightResponseGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_preflight_response_gate(p, l, o, ol))
  },
  workspacePreflightResponseClassify(input: { value: unknown }): WorkspacePreflightResponseClassifyJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_preflight_response_classify(p, l, o, ol))
  },
  workspacePreflightResponsePlan(input: { value: unknown; feedback: unknown }): WorkspacePreflightResponsePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_preflight_response_plan(p, l, o, ol))
  },
  workspacePreflightFailure(input: { warm: boolean; running: boolean }): WorkspacePreflightReplyJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_preflight_failure(p, l, o, ol))
  },
}
