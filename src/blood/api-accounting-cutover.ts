import { callJson, wasm } from "./runtime.js"

export interface AccountingCutoverLogStateJson {
  latestSeq: number
  latestStartedSeq: number
  latestExecutionTerminalSeq: number
  latestStepSeq: number
  synced: boolean
  markerPresent: boolean
  markerSeq: number
}

export type AccountingCutoverProofCheckJson =
  | { ok: true; error: ""; generation: string; recordPersistence: boolean }
  | { ok: false; error: string; generation: null; recordPersistence: false }

export type AccountingCutoverLogRowJson =
  | { ok: true; state: AccountingCutoverLogStateJson }
  | { ok: false; error: string }

export type AccountingCutoverLogFinishJson =
  | {
    ok: true
    error: ""
    throughSeq: number
    latestSeq: number
    latestStartedSeq: number
    latestExecutionTerminalSeq: number
    latestStepSeq: number
  }
  | { ok: false; error: string }

export interface AccountingCutoverRuntimeStatusJson {
  accountingPolicy: string
  generation: string
  sessionExists: boolean
  timeBusy: boolean
}

export interface AccountingCutoverLogStateSummaryJson {
  latestStartedSeq: number
  latestExecutionTerminalSeq: number
  latestStepSeq: number
}

export type AccountingCutoverInspectJson =
  | {
    ok: true
    error: ""
    runtimeStatus: AccountingCutoverRuntimeStatusJson
    logState: AccountingCutoverLogStateSummaryJson
    throughSeq: number
    latestSeq: number
    timingBusy: boolean
    executionBusy: boolean
    missingStepTerminal: boolean
    sessionExists: boolean
    latestStartedSeq: number
    latestExecutionTerminalSeq: number
    latestStepSeq: number
    blockers: string[]
  }
  | { ok: false; error: string }

export interface AccountingCutoverPreviewBuildJson {
  canApply: boolean
  blockers: string[]
  conversationID: string
  sessionID: unknown
  accountingPolicy: string
  opencodeGeneration: unknown
  throughSeq: unknown
  ledger: unknown
  historicalUsageUnreconciled: true
  snapshotJSON: string
}

export interface AccountingCutoverResponseJson {
  status: number
  body: unknown
}

export type AccountingCutoverApplyLedgerJson =
  | { action: "respond"; status: number; body: unknown }
  | { action: "preview" }

export type AccountingCutoverApplyPlanJson =
  | { action: "respond"; status: number; body: unknown }
  | {
    action: "forward"
    request: {
      conversationID: string
      cutoverID: string
      expectedSnapshotID?: unknown
      sessionID?: unknown
      throughSeq?: unknown
    }
  }

export const accountingCutoverBackend = {
  accountingCutoverProofCheck(input: unknown): AccountingCutoverProofCheckJson {
    return callJson(input, (p, l, o, ol) => wasm.accounting_cutover_proof_check(p, l, o, ol))
  },
  accountingCutoverLogRow(input: unknown): AccountingCutoverLogRowJson {
    return callJson(input, (p, l, o, ol) => wasm.accounting_cutover_log_row(p, l, o, ol))
  },
  accountingCutoverLogFinish(input: unknown): AccountingCutoverLogFinishJson {
    return callJson(input, (p, l, o, ol) => wasm.accounting_cutover_log_finish(p, l, o, ol))
  },
  accountingCutoverInspectDecide(input: unknown): AccountingCutoverInspectJson {
    return callJson(input, (p, l, o, ol) => wasm.accounting_cutover_inspect_decide(p, l, o, ol))
  },
  accountingCutoverPreviewBuild(input: unknown): AccountingCutoverPreviewBuildJson {
    return callJson(input, (p, l, o, ol) => wasm.accounting_cutover_preview_build(p, l, o, ol))
  },
  accountingCutoverPreviewPlan<T>(input: unknown): T {
    return callJson(input, (p, l, o, ol) => wasm.accounting_cutover_preview_plan(p, l, o, ol))
  },
  accountingCutoverPreviewResponse(input: unknown): AccountingCutoverResponseJson {
    return callJson(input, (p, l, o, ol) => wasm.accounting_cutover_preview_response(p, l, o, ol))
  },
  accountingCutoverApplyLedger(input: unknown): AccountingCutoverApplyLedgerJson {
    return callJson(input, (p, l, o, ol) => wasm.accounting_cutover_apply_ledger(p, l, o, ol))
  },
  accountingCutoverApplyPlan(input: unknown): AccountingCutoverApplyPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.accounting_cutover_apply_plan(p, l, o, ol))
  },
  accountingCutoverApplyResponse(input: unknown): AccountingCutoverResponseJson {
    return callJson(input, (p, l, o, ol) => wasm.accounting_cutover_apply_response(p, l, o, ol))
  },
  accountingCutoverErrorResponse(input: unknown): AccountingCutoverResponseJson {
    return callJson(input, (p, l, o, ol) => wasm.accounting_cutover_error_response(p, l, o, ol))
  },
}
