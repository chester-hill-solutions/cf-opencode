import { callJson, wasm } from "./runtime.js"

export interface WorkspaceProjectSetupSourceFileJson {
  name: string
  oid: string
  digest: string
  limit: number
}

export interface WorkspaceProjectSetupSourcePlanJson {
  ok: boolean
  error: string
  algorithm: "SHA-1" | "SHA-256"
  commit: string
  tree: string
  repository: string
  files: WorkspaceProjectSetupSourceFileJson[]
}

export interface WorkspaceProjectSetupSourceGateJson {
  ok: boolean
  error: string
}

export interface WorkspaceProjectSetupSourceRequireFileJson {
  ok: boolean
  error: string
  index: number
}

export interface WorkspaceProjectSetupSourceObjectPlanJson {
  ok: boolean
  error: string
  indexes: number[]
}

export interface WorkspaceProjectSetupSourceMatchJson {
  kind: "match" | "mismatch" | "invalid"
}

export const workspaceProjectSetupSourceBackend = {
  workspaceProjectSetupSourcePlan(approval: unknown): WorkspaceProjectSetupSourcePlanJson {
    return callJson(approval, (p, l, o, ol) => wasm.workspace_project_setup_source_plan(p, l, o, ol))
  },
  workspaceProjectSetupSourceIdentityGate(input: { commit: string; tree: string; repository: string; identity: unknown }): WorkspaceProjectSetupSourceGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_project_setup_source_identity_gate(p, l, o, ol))
  },
  workspaceProjectSetupSourceRequireFile(input: { files: readonly unknown[]; path: string }): WorkspaceProjectSetupSourceRequireFileJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_project_setup_source_require_file(p, l, o, ol))
  },
  workspaceProjectSetupSourceStreamGate(input: { files: readonly unknown[]; path: string; expectedOid: string; seen: boolean }): WorkspaceProjectSetupSourceGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_project_setup_source_stream_gate(p, l, o, ol))
  },
  workspaceProjectSetupSourceBlobLengthGate(input: { bytesLength: number; max: number }): WorkspaceProjectSetupSourceGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_project_setup_source_blob_length_gate(p, l, o, ol))
  },
  workspaceProjectSetupSourceBlobContentGate(input: { byteLength: number; sha256: string; digest: string; max: number }): WorkspaceProjectSetupSourceGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_project_setup_source_blob_content_gate(p, l, o, ol))
  },
  workspaceProjectSetupSourceObjectPlan(input: { type: string; oid: string; oids: readonly string[] }): WorkspaceProjectSetupSourceObjectPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_project_setup_source_object_plan(p, l, o, ol))
  },
  workspaceProjectSetupSourceObjectOidGate(input: { expected: string; actual: string }): WorkspaceProjectSetupSourceGateJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_project_setup_source_object_oid_gate(p, l, o, ol))
  },
  workspaceProjectSetupSourceMatchesIntent(input: { intent: unknown; report: unknown }): WorkspaceProjectSetupSourceMatchJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_project_setup_source_matches_intent(p, l, o, ol))
  },
}