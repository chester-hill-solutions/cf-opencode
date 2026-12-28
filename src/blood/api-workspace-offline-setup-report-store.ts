import { callJson, callOut, wasm } from "./runtime.js"

export interface WorkspaceOfflineSetupReportStoreConstantsJson {
  prefix: string
  limit: number
  scanLimit: number
  staleStatus: number
  staleCode: string
  rotatedStatus: number
  rotatedCode: string
  conflictStatus: number
  conflictCode: string
  limitStatus: number
  limitCode: string
  unavailableStatus: number
  unavailableCode: string
}

export interface WorkspaceOfflineSetupReportStoreGateJson {
  ok: boolean
  status: number
  code: string
}

export interface WorkspaceOfflineSetupReportStoreRetainGateJson extends WorkspaceOfflineSetupReportStoreGateJson {
  kind: "ok" | "stale" | "invalid"
  requestID: string
}

export interface WorkspaceOfflineSetupReportStoreAckJson {
  requestID: string
  reportSHA256: string
  reportedAt: number
}

export interface WorkspaceOfflineSetupReportStoreRetainPlanJson {
  action: "lookup"
  status: number
  code: string
  key: string
  ack: WorkspaceOfflineSetupReportStoreAckJson
}

export interface WorkspaceOfflineSetupReportStoreReplayJson {
  action: "return" | "conflict" | "invalid"
  status: number
  code: string
}

export interface WorkspaceOfflineSetupReportStoreSavePlanJson {
  action: "put" | "invalid"
  status: number
  code: string
  key: string
}

export interface WorkspaceOfflineSetupReportStoreClearPlanJson {
  action: "delete"
  keys: string[]
}

export const workspaceOfflineSetupReportStoreBackend = {
  workspaceOfflineSetupReportStoreConstants(): WorkspaceOfflineSetupReportStoreConstantsJson {
    return JSON.parse(callOut((out, outLength) =>
      wasm.workspace_offline_setup_report_store_constants(0, 0, out, outLength))) as WorkspaceOfflineSetupReportStoreConstantsJson
  },
  workspaceOfflineSetupReportStoreRetainGate(input: {
    report: unknown; expected: unknown; current: unknown; workspaceRepository?: unknown
  }): WorkspaceOfflineSetupReportStoreRetainGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_offline_setup_report_store_retain_gate(p, l, o, ol))
  },
  workspaceOfflineSetupReportStoreConfigGate(input: { configCurrent: boolean }): WorkspaceOfflineSetupReportStoreGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_offline_setup_report_store_config_gate(p, l, o, ol))
  },
  workspaceOfflineSetupReportStoreRetainPlan(input: {
    requestID: string; reportedAt: number; reportSHA256: string
  }): WorkspaceOfflineSetupReportStoreRetainPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_offline_setup_report_store_retain_plan(p, l, o, ol))
  },
  workspaceOfflineSetupReportStoreReplayPlan(input: {
    ack: unknown; reportSHA256: string
  }): WorkspaceOfflineSetupReportStoreReplayJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_offline_setup_report_store_replay(p, l, o, ol))
  },
  workspaceOfflineSetupReportStoreRetainCapacity(input: { rowCount: number }): WorkspaceOfflineSetupReportStoreGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_offline_setup_report_store_retain_capacity(p, l, o, ol))
  },
  workspaceOfflineSetupReportStoreListGate(input: { rowCount: number }): WorkspaceOfflineSetupReportStoreGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_offline_setup_report_store_list_gate(p, l, o, ol))
  },
  workspaceOfflineSetupReportStoreListRow(input: { key: string; ack: unknown }): WorkspaceOfflineSetupReportStoreGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_offline_setup_report_store_list_row(p, l, o, ol))
  },
  workspaceOfflineSetupReportStoreSavePlan(input: { ack: unknown }): WorkspaceOfflineSetupReportStoreSavePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_offline_setup_report_store_save_plan(p, l, o, ol))
  },
  workspaceOfflineSetupReportStoreClearPlan(input: { keys: string[] }): WorkspaceOfflineSetupReportStoreClearPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_offline_setup_report_store_clear_plan(p, l, o, ol))
  },
}
