import { callJson, wasm } from "./runtime.js"
import { callFlag } from "./stored-json.js"

export interface WorkspaceProjectSetupRoutesMethodJson {
  kind: "proceed" | "method_not_allowed"
  status: number
  message: string
  allow: string
  cacheControl: string
}

export interface WorkspaceProjectSetupRoutesGateJson {
  kind: "proceed" | "refused"
  status: number
  code: string
  error: string
  cacheControl: string
}

export interface WorkspaceProjectSetupRoutesRequestJson {
  requestID: string
  expectedBindingID: string
  commitOID: string
  argv: string[]
  imageID: string
  timeoutMs: number
}

export interface WorkspaceProjectSetupRoutesIntentGateJson extends WorkspaceProjectSetupRoutesGateJson {
  startedAt: number
  finishedAt: number
  createdAt: number
  timeoutMs: number
}

export interface WorkspaceProjectSetupRoutesIntentInputJson {
  ok: boolean
  status: number
  code: string
  request: WorkspaceProjectSetupRoutesRequestJson | null
}

export const workspaceProjectSetupRoutesBackend = {
  workspaceSetupPolicy(token: string, alias: boolean, collectorID: string, bytes: number): boolean {
    const invalidChar = [...token].some(c => wasm.workspace_collector_invalid_char(c.charCodeAt(0)) !== 0)
    return callFlag({ units: token.length, alias, invalidChar, collectorID, bytes }, wasm.workspace_setup_policy)
  },
  workspaceSetupPlatform(checker: string, runner?: string): boolean {
    return callFlag({ checker, runner }, wasm.workspace_setup_platform)
  },
  workspaceProjectSetupMethod(input: { method: string }): WorkspaceProjectSetupRoutesMethodJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_project_setup_routes_method(p, l, o, ol))
  },
  workspaceProjectSetupConfigGate(input: { configPresent: boolean }): WorkspaceProjectSetupRoutesGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_project_setup_routes_config_gate(p, l, o, ol))
  },
  workspaceProjectSetupStillApproved(input: { current: unknown; approvalSHA256: string; collectorID: string }): boolean {
    return callFlag(input, wasm.workspace_project_setup_routes_still_approved)
  },
  workspaceProjectSetupIntentInput(input: {
    input: unknown
    approvalSHA256: string
    commitOID: string
    imageID: string
  }): WorkspaceProjectSetupRoutesIntentInputJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_project_setup_routes_intent_input(p, l, o, ol))
  },
  workspaceProjectSetupReportGate(input: {
    report: unknown
    collectorID: string
    approvalSHA256: string
  }): WorkspaceProjectSetupRoutesGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_project_setup_routes_report_gate(p, l, o, ol))
  },
  workspaceProjectSetupIntentGate(input: { report: unknown; intent: unknown }): WorkspaceProjectSetupRoutesIntentGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_project_setup_routes_intent_gate(p, l, o, ol))
  },
  workspaceProjectSetupReportTimeGate(input: {
    startedAt: number
    finishedAt: number
    createdAt: number
    timeoutMs: number
    now: number
  }): WorkspaceProjectSetupRoutesGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_project_setup_routes_time_gate(p, l, o, ol))
  },
  workspaceProjectSetupCreateErrorPlan(input: {
    isCheckError: boolean
    status: number
    code: string
  }): WorkspaceProjectSetupRoutesGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_project_setup_routes_create_error_plan(p, l, o, ol))
  },
  workspaceProjectSetupRetainErrorPlan(input: {
    isIntakeError: boolean
    status: number
    code: string
  }): WorkspaceProjectSetupRoutesGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_project_setup_routes_retain_error_plan(p, l, o, ol))
  },
}
