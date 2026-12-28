import { callJson, callOut, wasm } from "./runtime.js"
import { callBoolJson } from "./stored-json.js"

export interface WorkspaceRepositoryReplyJson {
  status: number
  cacheControl: string
  body: string
  allow: string
}

export interface WorkspaceRepositoryRouteJson {
  action: "get" | "put" | "method_not_allowed"
  status: number
  cacheControl: string
  body: string
  allow: string
}

export interface WorkspaceRepositoryDecisionJson {
  action: "reply" | "proceed"
  status: number
  cacheControl: string
  body: string
  allow: string
}

export interface WorkspaceRepositoryDefaultsJson {
  action: "reply" | "use_stored" | "need_settings" | "none"
  status: number
  cacheControl: string
  body: string
  allow: string
}

export interface WorkspaceRepositorySelectionPlanJson {
  ok: boolean
  status: number
  cacheControl: string
  body: string
  allow: string
  selectionJson: string
}

export interface WorkspaceRepositoryStorageEntryJson {
  key: string
  value: unknown
}

export interface WorkspaceRepositoryNeedsSnapshotJson {
  needed: boolean
}

export interface WorkspaceRepositoryUnrelatedJson {
  unrelated: boolean
}


export const workspaceRepositoryRouteBackend = {
  workspaceRepositoryRoute(input: { method: string }): WorkspaceRepositoryRouteJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_repository_route(p, l, o, ol))
  },
  workspaceRepositoryGetReply(input: { present: boolean; value?: unknown }): WorkspaceRepositoryReplyJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_repository_get_reply(p, l, o, ol))
  },
  workspaceRepositoryUnavailableReply(): WorkspaceRepositoryReplyJson {
    return JSON.parse(callOut((out, outLength) => wasm.workspace_repository_unavailable_reply(out, outLength))) as WorkspaceRepositoryReplyJson
  },
  workspaceRepositoryInvalidSelectionReply(): WorkspaceRepositoryReplyJson {
    return JSON.parse(callOut((out, outLength) => wasm.workspace_repository_invalid_selection_reply(out, outLength))) as WorkspaceRepositoryReplyJson
  },
  workspaceRepositoryPutPreflight(input: { jsonOk: boolean; body: unknown; pinnedStarts: boolean }): WorkspaceRepositoryDecisionJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_repository_put_preflight(p, l, o, ol))
  },
  workspaceRepositoryDefaultsPlan(input: { body: unknown; stored: unknown }): WorkspaceRepositoryDefaultsJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_repository_defaults_plan(p, l, o, ol))
  },
  workspaceRepositorySelectionPlan(input: { body: unknown; defaults: unknown }): WorkspaceRepositorySelectionPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_repository_selection_plan(p, l, o, ol))
  },
  workspaceRepositoryFreshGate(input: { busy: boolean; unrelated: boolean }): WorkspaceRepositoryDecisionJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_repository_fresh_gate(p, l, o, ol))
  },
  workspaceRepositoryStorageMetadataAllowed(input: { key: string; value: unknown }): boolean {
    return callBoolJson(input, wasm.workspace_repository_storage_metadata_allowed)
  },
  workspaceRepositoryTombstoneKey(input: { key: string }): boolean {
    return callBoolJson(input, wasm.workspace_repository_tombstone_key)
  },
  workspaceRepositoryStorageNeedsSnapshot(input: { entries: WorkspaceRepositoryStorageEntryJson[] }): WorkspaceRepositoryNeedsSnapshotJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_repository_storage_needs_snapshot(p, l, o, ol))
  },
  workspaceRepositoryHasUnrelatedStorage(input: {
    entries: WorkspaceRepositoryStorageEntryJson[]
    snapshotPresent: boolean
    snapshot: unknown
  }): WorkspaceRepositoryUnrelatedJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_repository_has_unrelated_storage(p, l, o, ol))
  },
  workspaceRepositoryResultReply(input: {
    resultKind: string
    binding: unknown
    bindingPresent: boolean
    fresh: boolean
  }): WorkspaceRepositoryReplyJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_repository_result_reply(p, l, o, ol))
  },
}