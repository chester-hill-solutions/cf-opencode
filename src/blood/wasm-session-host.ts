export enum ObservationPlan { Skip, Repair, RepairAndExpedite }

export enum HistoryRole { Other, User, Assistant }

export enum HistoryStep {
  Reject, ReceiptBaseline, ReceiptPrompt, ReceiptFound,
  ToolBaseline, ToolPrompt, ToolReply, ToolFound,
}

/** Wasm export signatures for session-host wiring, payload and receipt decisions. */
export interface SessionHostWasmExports {
  session_host_observation(phase: number, owner: number, turn: number): ObservationPlan
  session_host_poll_reason(input: number, length: number): number
  session_host_history(state: HistoryStep, role: HistoryRole, matched: boolean): HistoryStep
  session_host_plan(input: number, length: number, out: number, outLength: number): number
  session_host_native_submit(input: number, length: number, out: number, outLength: number): number
  session_host_receipt(input: number, length: number, out: number, outLength: number): number
}
