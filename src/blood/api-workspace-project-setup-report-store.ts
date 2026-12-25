import { callJson, callOut, wasm } from "./runtime.js"

export interface WorkspaceProjectSetupReportStoreConstants {
  prefix: string
  limit: number
}

export interface WorkspaceProjectSetupReportStoreKey {
  key: string
}

export interface WorkspaceProjectSetupReportStoreAck {
  requestID: string
  reportSHA256: string
  reportedAt: number
}

export interface WorkspaceProjectSetupReportStoreAckPlan {
  key: string
  ack: WorkspaceProjectSetupReportStoreAck
}

export interface WorkspaceProjectSetupReportStoreGate {
  ok: boolean
  status: number
  code: string
  throwMessage: string
}

export interface WorkspaceProjectSetupReportStoreMatch {
  match: boolean
  throwMessage?: string
}

export type WorkspaceProjectSetupReportStoreProbe =
  | { kind: "ok"; approvalCanonical: string; reportCanonical: string }
  | { kind: "error"; message: string }
  | { kind: "unavailable"; status: number; code: string }

export type WorkspaceProjectSetupReportStoreFinalize<T = unknown> =
  | { kind: "ok"; record: T }
  | { kind: "error"; message: string }
  | { kind: "unavailable"; status: number; code: string }

export const workspaceProjectSetupReportStoreBackend = {
  workspaceProjectSetupReportStoreConstants(): WorkspaceProjectSetupReportStoreConstants {
    return JSON.parse(callOut((out, outLength) =>
      wasm.workspace_project_setup_report_store_constants(0, 0, out, outLength))) as WorkspaceProjectSetupReportStoreConstants
  },
  workspaceProjectSetupReportStoreKey(requestID: string): WorkspaceProjectSetupReportStoreKey {
    return callJson({ requestID }, (p, l, o, ol) => wasm.workspace_project_setup_report_store_key(p, l, o, ol))
  },
  workspaceProjectSetupReportStoreKeyGate(input: { key: string; requestID: string }): WorkspaceProjectSetupReportStoreGate {
    return callJson(input, (p, l, o, ol) => wasm.workspace_project_setup_report_store_key_gate(p, l, o, ol))
  },
  workspaceProjectSetupReportStoreAck(input: {
    requestID: string
    reportSHA256: string
    reportedAt: number
  }): WorkspaceProjectSetupReportStoreAckPlan {
    return callJson(input, (p, l, o, ol) => wasm.workspace_project_setup_report_store_ack(p, l, o, ol))
  },
  workspaceProjectSetupReportStoreRecord<T = unknown>(input: { report: unknown; ack: unknown }): T {
    return callJson(input, (p, l, o, ol) => wasm.workspace_project_setup_report_store_record(p, l, o, ol))
  },
  workspaceProjectSetupReportStoreRecordProbe(value: unknown): WorkspaceProjectSetupReportStoreProbe {
    return callJson({ value }, (p, l, o, ol) => wasm.workspace_project_setup_report_store_record_probe(p, l, o, ol))
  },
  workspaceProjectSetupReportStoreRecordFinalize<T = unknown>(input: {
    value: unknown
    approvalSHA256: string
    reportSHA256: string
  }): WorkspaceProjectSetupReportStoreFinalize<T> {
    return callJson(input, (p, l, o, ol) => wasm.workspace_project_setup_report_store_record_finalize(p, l, o, ol))
  },
  workspaceProjectSetupReportStoreIntentMatches(intent: unknown, report: unknown): WorkspaceProjectSetupReportStoreMatch {
    return callJson({ intent: intent ?? null, report: report ?? null },
      (p, l, o, ol) => wasm.workspace_project_setup_report_store_intent_matches(p, l, o, ol))
  },
  workspaceProjectSetupReportStoreBindingMatches(state: unknown, binding: unknown): WorkspaceProjectSetupReportStoreMatch {
    return callJson({ state: state ?? null, binding: binding ?? null },
      (p, l, o, ol) => wasm.workspace_project_setup_report_store_binding_matches(p, l, o, ol))
  },
  workspaceProjectSetupReportStoreRetainGate(input: {
    intent: unknown
    expected: unknown
    report: unknown
    stateRepository: unknown
  }): WorkspaceProjectSetupReportStoreGate {
    return callJson(input, (p, l, o, ol) => wasm.workspace_project_setup_report_store_retain_gate(p, l, o, ol))
  },
  workspaceProjectSetupReportStoreReplayGate(input: {
    stored: unknown
    attempt: unknown
  }): WorkspaceProjectSetupReportStoreGate {
    return callJson(input, (p, l, o, ol) => wasm.workspace_project_setup_report_store_replay_gate(p, l, o, ol))
  },
  workspaceProjectSetupReportStoreRetainCapacity(input: { size: number }): WorkspaceProjectSetupReportStoreGate {
    return callJson(input, (p, l, o, ol) => wasm.workspace_project_setup_report_store_retain_capacity(p, l, o, ol))
  },
  workspaceProjectSetupReportStoreListCapacity(input: { size: number }): WorkspaceProjectSetupReportStoreGate {
    return callJson(input, (p, l, o, ol) => wasm.workspace_project_setup_report_store_list_capacity(p, l, o, ol))
  },
  workspaceProjectSetupReportStoreClearPlan(keys: string[]): { keys: string[] } {
    return callJson({ keys }, (p, l, o, ol) => wasm.workspace_project_setup_report_store_clear_plan(p, l, o, ol))
  },
}
