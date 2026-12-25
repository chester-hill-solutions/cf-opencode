import { callJson, wasm } from "./runtime.js"
import { callDecodedJson, callFlag, encodeBloodUndefined } from "./stored-json.js"

export interface WorkspaceCheckSourceRequestPlanJson {
  path: string
  body: Record<string, unknown>
}

export interface WorkspaceCheckSourceCheckedHeadJson {
  kind: "ok" | "invalid" | "nullish" | "unavailable"
  status: number
  code: string
  commit: string
  tree: string
}

export const workspaceCheckSourceBackend = {
  workspaceCheckSourceIsOID(value: unknown): boolean {
    return callFlag(value, wasm.workspace_check_source_is_oid)
  },
  workspaceCheckSourceHeadRequest<T = WorkspaceCheckSourceRequestPlanJson>(input: {
    binding: unknown
    ancestor?: unknown
    target?: unknown
  }): T {
    return callDecodedJson<T>(encodeBloodUndefined(input),
      (p, l, o, ol) => wasm.workspace_check_source_head_request(p, l, o, ol))
  },
  workspaceCheckSourceSnapshotRequest<T = WorkspaceCheckSourceRequestPlanJson>(input: { intent: unknown }): T {
    return callDecodedJson<T>(encodeBloodUndefined(input),
      (p, l, o, ol) => wasm.workspace_check_source_snapshot_request(p, l, o, ol))
  },
  workspaceCheckSourceCheckedHead(input: {
    value: unknown
    valueUndefined: boolean
    binding: unknown
    target: string | null
  }): WorkspaceCheckSourceCheckedHeadJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_source_checked_head(p, l, o, ol))
  },
}
