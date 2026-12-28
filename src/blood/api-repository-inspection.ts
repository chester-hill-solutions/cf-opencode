import { callJson, wasm } from "./runtime.js"

export interface RepositoryInspectionConstantsJson {
  grantLifetimeMs: number
  maxAuditedReads: number
  refusalStatus: number
  noContentStatus: number
  allowDecision: string
  useToolsDecision: string
  redirectMessage: string
  runtimeUpgradePendingError: string
  notPendingError: string
  notRepositoryInspectionError: string
  notShellPermissionError: string
  inspectionLimitError: string
}

export interface RepositoryInspectionGateJson {
  action: "reply" | "continue"
  status: number
  error: string
}

export interface RepositoryInspectionClientGateJson {
  action: "reply" | "redirect" | "approve" | "invalid_request"
  status: number
  error: string
}

export interface RepositoryInspectionUseJson {
  requestID: string
  path: string
  operation: "read" | "list" | "search"
  authorizedAt: number
  acknowledgedAt?: number
}

export interface RepositoryInspectionGrantJson {
  bindingID: string
  sessionID: string
  grantedAt: number
  expiresAt: number
  uses: RepositoryInspectionUseJson[]
}

export interface RepositoryInspectionOwnerJson {
  active: boolean
  bindingID: string
  priorPresent: boolean
  prior: RepositoryInspectionGrantJson | null
}

export interface RepositoryInspectionOwnerGateJson {
  action: "reply" | "continue"
  status: number
  error: string
  bindingID: string
  priorPresent: boolean
  prior: RepositoryInspectionGrantJson | null
}

export interface RepositoryInspectionActiveGrantJson {
  active: boolean
}

export interface RepositoryInspectionOkJson {
  ok: boolean
}

export interface RepositoryInspectionRedirectReplyJson {
  sessionID: string
  requestID: string
  decision: "reject"
  message: string
}

export interface RepositoryInspectionRedirectPlanJson {
  status: number
  permissionReply: RepositoryInspectionRedirectReplyJson
  clearPermission: string
}

export interface RepositoryInspectionGrantPlanJson {
  action: "existing" | "created"
  grant: RepositoryInspectionGrantJson
}

export interface RepositoryInspectionOnceReplyJson {
  sessionID: string
  requestID: string
  decision: "once"
}

export interface RepositoryInspectionReplyPlanJson {
  action: "failed" | "acknowledged" | "transition"
  repositoryInspection: RepositoryInspectionGrantJson | null
  permissionReply: RepositoryInspectionOnceReplyJson | null
  clearPermission: string
}

export interface RepositoryInspectionReplyGateJson {
  ok: boolean
}

export interface RepositoryInspectionAckPlanJson {
  repositoryInspection: RepositoryInspectionGrantJson | null
}

export interface RepositoryInspectionResultPlanJson {
  action: "no_content" | "reply"
  status: number
  error: string
}

export const repositoryInspectionBackend = {
  repositoryInspectionConstants(): RepositoryInspectionConstantsJson {
    return callJson({}, (p, l, o, ol) => wasm.repository_inspection_constants(p, l, o, ol))
  },
  repositoryInspectionUpgradeGate(input: { pending: boolean }): RepositoryInspectionGateJson {
    return callJson(input, (p, l, o, ol) => wasm.repository_inspection_upgrade_gate(p, l, o, ol))
  },
  repositoryInspectionOwner(input: { state: unknown; owner: unknown }): RepositoryInspectionOwnerJson {
    return callJson(input, (p, l, o, ol) => wasm.repository_inspection_owner(p, l, o, ol))
  },
  repositoryInspectionOwnerGate(input: {
    state: unknown; owner: unknown; requestID: string
  }): RepositoryInspectionOwnerGateJson {
    return callJson(input, (p, l, o, ol) => wasm.repository_inspection_owner_gate(p, l, o, ol))
  },
  repositoryInspectionActiveGrant(input: {
    grant: unknown; bindingID: string; sessionID: string; now: number
  }): RepositoryInspectionActiveGrantJson {
    return callJson(input, (p, l, o, ol) => wasm.repository_inspection_active_grant(p, l, o, ol))
  },
  repositoryInspectionRequestGate(input: { request: unknown }): RepositoryInspectionGateJson {
    return callJson(input, (p, l, o, ol) => wasm.repository_inspection_request_gate(p, l, o, ol))
  },
  repositoryInspectionApplyGate(input: { request: unknown; sessionID: string }): RepositoryInspectionOkJson {
    return callJson(input, (p, l, o, ol) => wasm.repository_inspection_apply_gate(p, l, o, ol))
  },
  repositoryInspectionClientGate(input: {
    request: unknown; requestID: string; sessionID: string; decision: string
  }): RepositoryInspectionClientGateJson {
    return callJson(input, (p, l, o, ol) => wasm.repository_inspection_client_gate(p, l, o, ol))
  },
  repositoryInspectionRedirectGate(input: { request: unknown }): RepositoryInspectionGateJson {
    return callJson(input, (p, l, o, ol) => wasm.repository_inspection_redirect_gate(p, l, o, ol))
  },
  repositoryInspectionRedirectPlan(input: { sessionID: string; requestID: string }): RepositoryInspectionRedirectPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.repository_inspection_redirect_plan(p, l, o, ol))
  },
  repositoryInspectionGrantPlan(input: {
    prior: unknown; bindingID: string; sessionID: string; now: number
  }): RepositoryInspectionGrantPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.repository_inspection_grant_plan(p, l, o, ol))
  },
  repositoryInspectionReplyPlan(input: {
    request: unknown; grant: unknown; sessionID: string; now: number
  }): RepositoryInspectionReplyPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.repository_inspection_reply_plan(p, l, o, ol))
  },
  repositoryInspectionReplyGate(input: {
    state: unknown; owner: unknown; requestID: string; grant: unknown; now: number
  }): RepositoryInspectionReplyGateJson {
    return callJson(input, (p, l, o, ol) => wasm.repository_inspection_reply_gate(p, l, o, ol))
  },
  repositoryInspectionAckPlan(input: {
    grant: unknown; requestID: string; now: number
  }): RepositoryInspectionAckPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.repository_inspection_ack_plan(p, l, o, ol))
  },
  repositoryInspectionResultPlan(input: { ok: boolean }): RepositoryInspectionResultPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.repository_inspection_result_plan(p, l, o, ol))
  },
}
