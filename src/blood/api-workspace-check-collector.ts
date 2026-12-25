import { callJson, wasm } from "./runtime.js"
import { callFlag } from "./stored-json.js"

export interface WorkspaceCheckCollectorReplyJson {
  kind: "json" | "text"
  status: number
  body: string
  allow: string
  cacheControl: string
}

export interface WorkspaceCheckCollectorActionJson {
  action: string
  reply: WorkspaceCheckCollectorReplyJson
}

export interface WorkspaceCheckCollectorConfigJson {
  collectorID: string
  imageID: string
  timeoutMs: number
  platform: "linux/amd64" | "linux/arm64"
  machineIdentitySHA256?: string
}

export interface WorkspaceCheckCollectorOfflineConfigJson {
  collectorID: string
  imageID: string
  platform: "linux/amd64" | "linux/arm64"
}

export interface WorkspaceCheckCollectorOwnerJson {
  conversationKey: string
  collectorID: string
  claimRequestID: string
  imageID: string
  claimedAt: number
}

export interface WorkspaceCheckCollectorOwnerEnvelopeJson {
  ok: boolean
  code: string
  error: string
  value: WorkspaceCheckCollectorOwnerJson | null
}

export interface WorkspaceCheckCollectorRequestRouteJson {
  kind: "offline" | "collector"
  rawKey: string
}

export interface WorkspaceCheckCollectorRouteJson {
  kind: "reply" | "pending" | "claim" | "read" | "execute"
  reply: WorkspaceCheckCollectorReplyJson
  key: string
  attemptID: string
  operation: string
  source: boolean
}

export interface WorkspaceCheckCollectorAccessPlanJson {
  action: "reply" | "continue"
  reply: WorkspaceCheckCollectorReplyJson
  collectorID: string
  imageID: string
  timeoutMs: number
  platform: string
}

export interface WorkspaceCheckCollectorOfflinePlanJson {
  action: "reply" | "readReport"
  reply: WorkspaceCheckCollectorReplyJson
  key: string
  collectorID: string
  imageID: string
  platform: string
}

export interface WorkspaceCheckCollectorClaimBodyJson {
  action: "reply" | "lookupOwner" | "acquire"
  reply: WorkspaceCheckCollectorReplyJson
}

export interface WorkspaceCheckCollectorCompletionPlanJson {
  action: "reply" | "continue"
  reply: WorkspaceCheckCollectorReplyJson
  releaseRequired: boolean
}

export const workspaceCheckCollectorBackend = {
  workspaceCheckCollectorConfig(input: unknown): { ok: boolean; error: string; value: WorkspaceCheckCollectorConfigJson | null } {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_collector_config(p, l, o, ol))
  },
  workspaceCheckCollectorOfflineConfig(input: unknown): WorkspaceCheckCollectorOfflineConfigJson | null {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_collector_offline_config(p, l, o, ol))
  },
  workspaceCheckCollectorOwnerMatches(input: unknown): boolean {
    return callFlag(input, wasm.workspace_check_collector_owner_matches)
  },
  workspaceCheckCollectorParseOwner(input: unknown): WorkspaceCheckCollectorOwnerEnvelopeJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_collector_parse_owner(p, l, o, ol))
  },
  workspaceCheckCollectorRequestRoute(input: unknown): WorkspaceCheckCollectorRequestRouteJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_collector_request_route(p, l, o, ol))
  },
  workspaceCheckCollectorApiRoute(input: unknown): WorkspaceCheckCollectorRouteJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_collector_api_route(p, l, o, ol))
  },
  workspaceCheckCollectorAccessPlan(input: unknown): WorkspaceCheckCollectorAccessPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_collector_access_plan(p, l, o, ol))
  },
  workspaceCheckCollectorOfflinePlan(input: unknown): WorkspaceCheckCollectorOfflinePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_collector_offline_plan(p, l, o, ol))
  },
  workspaceCheckCollectorOfflineReportPlan(input: unknown): WorkspaceCheckCollectorActionJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_collector_offline_report_plan(p, l, o, ol))
  },
  workspaceCheckCollectorCatchReply(input: unknown): WorkspaceCheckCollectorReplyJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_collector_catch_reply(p, l, o, ol))
  },
  workspaceCheckCollectorDiscoveryGate(input: unknown): WorkspaceCheckCollectorActionJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_collector_discovery_gate(p, l, o, ol))
  },
  workspaceCheckCollectorOwnerGate(input: unknown): WorkspaceCheckCollectorActionJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_collector_owner_gate(p, l, o, ol))
  },
  workspaceCheckCollectorAcquireGate(input: unknown): WorkspaceCheckCollectorActionJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_collector_acquire_gate(p, l, o, ol))
  },
  workspaceCheckCollectorClaimBodyPlan(input: unknown): WorkspaceCheckCollectorClaimBodyJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_collector_claim_body_plan(p, l, o, ol))
  },
  workspaceCheckCollectorClaimStoredOwnerGate(input: unknown): WorkspaceCheckCollectorActionJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_collector_claim_stored_owner_gate(p, l, o, ol))
  },
  workspaceCheckCollectorClaimReleaseAction(input: unknown): "release" | "skip" | "throw" {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_collector_claim_release_action(p, l, o, ol))
  },
  workspaceCheckCollectorCompletionPlan(input: unknown): WorkspaceCheckCollectorCompletionPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_collector_completion_plan(p, l, o, ol))
  },
  workspaceCheckCollectorReleaseGate(input: unknown): WorkspaceCheckCollectorActionJson {
    return callJson(input, (p, l, o, ol) => wasm.workspace_check_collector_release_gate(p, l, o, ol))
  },
  workspaceCheckCollectorReleaseOwnerMatches(input: unknown): boolean {
    return callFlag(input, wasm.workspace_check_collector_release_owner_matches)
  },
}
