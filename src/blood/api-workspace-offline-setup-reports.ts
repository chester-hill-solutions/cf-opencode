import { bool, callJson, callOut, wasm, writePair } from "./runtime.js"
import { callFlag } from "./stored-json.js"

export interface WorkspaceOfflineSetupReportsReplyJson {
  kind: "" | "json" | "text"
  status: number
  body: string
  allow: string
  cacheControl: string
}

export interface WorkspaceOfflineSetupReportsRequestPlanJson {
  action: "reply" | "continue"
  reply: WorkspaceOfflineSetupReportsReplyJson
}

export interface WorkspaceOfflineSetupReportsGateJson {
  ok: boolean
  status: number
  code: string
}

export interface WorkspaceOfflineSetupReportsSourceDecisionJson {
  kind: "match" | "mismatch" | "invalid"
}

interface SetupReportForwardPlan {
  origin: string
  method: "POST"
  keyHeader: string
  contentType: string
  cacheControl: string
}

function ackStatus(actual: string, expected: string, digest: boolean) {
  const pair = writePair(actual, typeof expected === "string" ? expected : "")
  return wasm.workspace_setup_report_ack_status(
    pair.firstPointer, pair.firstLength, pair.secondPointer, pair.secondLength, Number(digest),
  )
}

export const workspaceOfflineSetupReportsBackend = {
  workspaceSetupReportForwardPlan(): SetupReportForwardPlan {
    return JSON.parse(callOut(wasm.workspace_setup_report_forward_plan)) as SetupReportForwardPlan
  },
  workspaceSetupReportReadAck(ok: boolean): boolean {
    return bool(wasm.workspace_setup_report_read_ack(Number(ok)))
  },
  workspaceSetupReportAckStatus(
    ack: { requestID: string; reportSHA256: string }, expected: { requestID: string; reportSHA256: string },
  ) {
    return ackStatus(ack.requestID, expected.requestID, false) || ackStatus(ack.reportSHA256, expected.reportSHA256, true)
  },
  workspaceOfflineSetupReportsRequestPlan(input: { method: string; configPresent: boolean }): WorkspaceOfflineSetupReportsRequestPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_offline_setup_reports_request_plan(p, l, o, ol))
  },
  workspaceOfflineSetupReportsErrorPlan(input: { kind: string; status: number; code: string }): WorkspaceOfflineSetupReportsReplyJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_offline_setup_reports_error_plan(p, l, o, ol))
  },
  workspaceOfflineSetupReportsSamePin(input: { left: unknown; right: unknown }): boolean {
    return callFlag(input, wasm.workspace_offline_setup_reports_same_pin)
  },
  workspaceOfflineSetupReportsValidReportTime(input: { report: unknown; createdAt: number; now: number }): boolean {
    return callFlag(input, wasm.workspace_offline_setup_reports_valid_time)
  },
  workspaceOfflineSetupReportsMatchesConfig(input: { report: unknown; config: unknown }): boolean {
    return callFlag(input, wasm.workspace_offline_setup_reports_matches_config)
  },
  workspaceOfflineSetupReportsMatchesIntent(input: { report: unknown; intent: unknown; now: number }): boolean {
    return callFlag(input, wasm.workspace_offline_setup_reports_matches_intent)
  },
  workspaceOfflineSetupReportsConfigGate(input: { report: unknown; config: unknown }): WorkspaceOfflineSetupReportsGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_offline_setup_reports_config_gate(p, l, o, ol))
  },
  workspaceOfflineSetupReportsIntentGate(input: { report: unknown; intent: unknown; now: number }): WorkspaceOfflineSetupReportsGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_offline_setup_reports_intent_gate(p, l, o, ol))
  },
  workspaceOfflineSetupReportsVerifiedSource(input: { report: unknown; expected: unknown; source: unknown }): WorkspaceOfflineSetupReportsSourceDecisionJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_offline_setup_reports_verified_source(p, l, o, ol))
  },
  workspaceOfflineSetupReportsSuccessPlan(input: { ack: unknown }): WorkspaceOfflineSetupReportsReplyJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_offline_setup_reports_success_plan(p, l, o, ol))
  },
}
