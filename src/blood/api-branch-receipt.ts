import { callDecodedJson } from "./stored-json.js"
import { wasm } from "./runtime.js"

export interface BranchReceiptRecoveryJson {
  workspaceCheckpointAt: unknown
  checkpointPending: unknown
  sourceSHA256: unknown
  activityAfterCapture: unknown
  sourceRestoreFailure: unknown
  sourceFailure: unknown
  workspaceFailure: unknown
}

export interface BranchReceiptTurnJson {
  id: unknown
  state: unknown
  progress: string
  attention: string | null
}

export interface BranchReceiptJson {
  binding: unknown
  status: "unused" | "unclaimed" | "claimed" | "unavailable"
  turn?: BranchReceiptTurnJson
  recovery?: BranchReceiptRecoveryJson
}

export const branchReceiptBackend = {
  branchReceipt<T = BranchReceiptJson>(state: unknown): T {
    return callDecodedJson<T>(state, (p, l, o, ol) => wasm.branch_receipt(p, l, o, ol))
  },
}
