import { callJson, callOut, callText, jsonForBlood, wasm, writePair } from "./runtime.js"
import { callFlag } from "./stored-json.js"

export interface WorkspaceFileToolNamesJson {
  head: string
  read: string
  edit: string
  editResult: string
}

export interface WorkspaceFileGateJson {
  ok: boolean
  error: string
}

export interface WorkspaceFileGrantedPathsJson {
  ok: boolean
  error: string
  paths: string[]
}

export interface WorkspaceFileBoundedIdJson {
  ok: boolean
  error: string
  value: string
}

export interface WorkspaceFileEditItemJson {
  path: string
  text: string
  hasExecutable: boolean
  executable: boolean
}

export interface WorkspaceFileEditInputJson {
  ok: boolean
  error: string
  expectedRevision: string
  edits: WorkspaceFileEditItemJson[]
  canonical: string
}

export interface WorkspaceFileReadInputJson {
  ok: boolean
  error: string
  revisionID: string
  path: string
  operation: string
  payload: unknown
}

export interface WorkspaceFileHeadInputJson {
  ok: boolean
  error: string
  operation: string
  payload: unknown
}

export interface WorkspaceFileContentPlanJson {
  ok: boolean
  errorKind: "none" | "error" | "type"
  error: string
  content: string
}

export interface WorkspaceFileRequestPlanJson {
  operation: string
  payload: unknown
}

export interface WorkspaceFileIntentJson {
  schemaVersion: number
  operationID: string
  sessionID: string
  messageID: string
  callID: string
  inputDigest: string
  candidateID: string
  expectedRevision: string
}

export interface WorkspaceFileClaimPlanJson {
  ok: boolean
  error: string
  created: boolean
  handleKey: string
}

export interface WorkspaceFileSavePlanJson {
  ok: boolean
  error: string
  value: unknown
}

export interface WorkspaceFileResultPlanJson {
  valid: boolean
  terminal: boolean
  result: unknown
  text: string
}

export interface WorkspaceFileResponsePlanJson {
  ok: boolean
  error: string
  observedPresent: boolean
}

export interface WorkspaceFileToolDescriptorJson {
  kind: "head" | "read" | "editResult" | "edit"
  name: string
  description: string
  options: { codemode: true }
  input: Record<string, unknown>
}

export interface WorkspaceFileRegistrationJson {
  tools: WorkspaceFileToolDescriptorJson[]
}

export interface WorkspaceFileDispatchedJson {
  ok: boolean
  error: string
  operationID: string
}

function rawJson(value: unknown): string {
  return JSON.stringify(value) ?? "null"
}

function callPairJson<T>(firstRaw: string, second: unknown, kind: "read" | "edit"): T {
  const pair = writePair(firstRaw, jsonForBlood(second))
  const raw = callOut((out, outLength) => kind === "read"
    ? wasm.workspace_file_read_input(pair.firstPointer, pair.firstLength, pair.secondPointer, pair.secondLength, out, outLength)
    : wasm.workspace_file_edit_input(pair.firstPointer, pair.firstLength, pair.secondPointer, pair.secondLength, out, outLength))
  return JSON.parse(raw) as T
}

export const workspaceFileToolsBackend = {
  workspacePeerPlan(input: {
    method: string; path: string; query: boolean; origin: string; configured: boolean; fileLimit: number
  }): { status: 404; authFailure?: never } | { status: 0 | 503; authFailure: 0 | 401; limit: number; timeout: number; bodyFailure: 413 } {
    return callJson(input, wasm.workspace_peer_plan)
  },
  workspaceFileToolNames(): WorkspaceFileToolNamesJson {
    return JSON.parse(callOut((out, outLength) => wasm.workspace_file_tool_names(out, outLength))) as WorkspaceFileToolNamesJson
  },
  workspaceFilePluginGate(input: unknown): WorkspaceFileGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_file_plugin_gate(p, l, o, ol))
  },
  workspaceFileGrantedPaths(paths: unknown): WorkspaceFileGrantedPathsJson {
    return callJson({ paths }, (p, l, o, ol) => wasm.workspace_file_granted_paths(p, l, o, ol))
  },
  workspaceFileBoundedId(input: unknown): WorkspaceFileBoundedIdJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_file_bounded_id(p, l, o, ol))
  },
  workspaceFileCheckedRevision(input: unknown): WorkspaceFileBoundedIdJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_file_checked_revision(p, l, o, ol))
  },
  workspaceFileReadInput(raw: unknown, paths: readonly string[]): WorkspaceFileReadInputJson {
    return callPairJson(rawJson(raw), paths, "read")
  },
  workspaceFileReadResult(input: unknown): WorkspaceFileContentPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_file_read_result(p, l, o, ol))
  },
  workspaceFileHeadInput(raw: unknown): WorkspaceFileHeadInputJson {
    return callJson(raw, (p, l, o, ol) => wasm.workspace_file_head_input(p, l, o, ol))
  },
  workspaceFileHeadResult(input: unknown): WorkspaceFileContentPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_file_head_result(p, l, o, ol))
  },
  workspaceFileEditInput(raw: unknown, paths: readonly string[]): WorkspaceFileEditInputJson {
    return callPairJson(rawJson(raw), paths, "edit")
  },
  workspaceFileCanonicalEditInput(input: unknown): string {
    return callText((p, l, o, ol) => wasm.workspace_file_canonical_edit_input(p, l, o, ol), jsonForBlood(input))
  },
  workspaceFileEditRequest(input: unknown): WorkspaceFileRequestPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_file_edit_request(p, l, o, ol))
  },
  workspaceFileProposedIntent(input: unknown): WorkspaceFileIntentJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_file_proposed_intent(p, l, o, ol))
  },
  workspaceFileClaimPlan(input: unknown): WorkspaceFileClaimPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_file_claim_plan(p, l, o, ol))
  },
  workspaceFileSavePlan(input: unknown): WorkspaceFileSavePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_file_save_plan(p, l, o, ol))
  },
  workspaceFileEditHandleKey(input: unknown): string {
    return callText((p, l, o, ol) => wasm.workspace_file_edit_handle_key(p, l, o, ol), jsonForBlood(input))
  },
  workspaceFileToolLedgerMaterial(input: unknown): string {
    return callText((p, l, o, ol) => wasm.workspace_file_tool_ledger_material(p, l, o, ol), jsonForBlood(input))
  },
  workspaceFileSameIntent(input: unknown): boolean {
    return callFlag(input, wasm.workspace_file_same_intent)
  },
  workspaceFileValidateResult(input: unknown): WorkspaceFileResultPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_file_validate_result(p, l, o, ol))
  },
  workspaceFileEditResponse(input: unknown): WorkspaceFileResultPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_file_edit_response(p, l, o, ol))
  },
  workspaceFileInspectPlan(input: unknown): WorkspaceFileRequestPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_file_inspect_plan(p, l, o, ol))
  },
  workspaceFileInspectResult(input: unknown): WorkspaceFileResultPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_file_inspect_result(p, l, o, ol))
  },
  workspaceFileUnknownResult(input: unknown): WorkspaceFileResultPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_file_unknown_result(p, l, o, ol))
  },
  workspaceFileResultTerminal(input: unknown): boolean {
    return callFlag(input, wasm.workspace_file_result_terminal)
  },
  workspaceFileObserveInput(raw: unknown): WorkspaceFileBoundedIdJson {
    return callJson(raw, (p, l, o, ol) => wasm.workspace_file_observe_input(p, l, o, ol))
  },
  workspaceFileReceiptKey(input: unknown): WorkspaceFileGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_file_receipt_key(p, l, o, ol))
  },
  workspaceFileReceiptIntent(input: unknown): WorkspaceFileGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_file_receipt_intent(p, l, o, ol))
  },
  workspaceFilePostFailure(input: unknown): string {
    return callText((p, l, o, ol) => wasm.workspace_file_post_failure(p, l, o, ol), jsonForBlood(input))
  },
  workspaceFileObservedResponse(input: unknown): WorkspaceFileResponsePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_file_observed_response(p, l, o, ol))
  },
  workspaceFileRegistrationPlan(input: unknown): WorkspaceFileRegistrationJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_file_registration_plan(p, l, o, ol))
  },
  dispatchedWorkspaceOperation(input: unknown): WorkspaceFileDispatchedJson {
    return callJson(input, (p, l, o, ol) => wasm.dispatched_workspace_operation(p, l, o, ol))
  },
}
