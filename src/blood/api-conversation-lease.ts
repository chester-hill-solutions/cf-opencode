import { callText, jsonForBlood, wasm } from "./runtime.js"

export interface ConversationLeaseConstantsJson {
  key: string
  ttlMs: number
  renewMs: number
  retryMs: number
  requestTimeoutMs: number
  acquireUrl: string
  releaseUrl: string
  acquireSpan: string
}

export interface ConversationLeaseRecordJson {
  version: 1
  desired: "held" | "released"
  status: "pending" | "acknowledged"
  requestStartedAt: number
  acknowledgedUntil?: number
  errorCode?: "capacity" | "authority_unavailable" | "stopped_unconfirmed"
}

export type ConversationLeaseStatusJson =
  | { kind: "absent" }
  | { kind: "ok" }
  | { kind: "unreadable"; error: string }

export type ConversationLeaseEnsureHeldJson =
  | { action: "return" }
  | { action: "release-disabled"; record: ConversationLeaseRecordJson }
  | { action: "release-enabled"; record: ConversationLeaseRecordJson; failureError: string }
  | { action: "current" }

export type ConversationLeaseDisabledReleaseJson =
  | { action: "return" }
  | { action: "release"; record: ConversationLeaseRecordJson }

export type ConversationLeaseCurrentJson =
  | { action: "acquire"; source: "ensureHeld" }
  | { action: "expiry"; acknowledgedUntil: number }

export type ConversationLeaseAcquireSource = "ensureHeld" | "renew" | "maintain"

export type ConversationLeaseExpiryJson =
  | { action: "return" }
  | { action: "acquire"; source: "ensureHeld" }

export type ConversationLeaseRenewJson =
  | { action: "return" }
  | { action: "released"; record: ConversationLeaseRecordJson }
  | { action: "acquire"; source: "renew" }

export type ConversationLeaseMaintainJson =
  | { action: "return" }
  | { action: "released"; record: ConversationLeaseRecordJson }
  | { action: "acquire"; source: "maintain" }

export type ConversationLeasePersistEffectJson =
  | {
    kind: "persist"
    record: ConversationLeaseRecordJson
    reason: "lease-renew-retry" | "lease-renew" | "lease-release-retry"
    delayMs: number
  }
  | {
    kind: "persist"
    record: ConversationLeaseRecordJson
    reason: "lease-renew-retry" | "lease-renew" | "lease-release-retry"
    at: number
  }

export interface ConversationLeaseTelemetryEffectJson {
  kind: "telemetry"
  event: "lease.renewed" | "lease.failed" | "lease.released"
  result: "renewed" | "failed" | "released"
  reasonCode?: "acquire_or_refresh" | "authority_unavailable" | "capacity" | "stopped_unconfirmed"
}

export interface ConversationLeaseCountEffectJson {
  kind: "count"
  name: "capacity.rejected"
}

export interface ConversationLeaseClearEffectJson {
  kind: "clear"
}

export interface ConversationLeaseThrowEffectJson {
  kind: "throw"
  message: string
}

export type ConversationLeaseEffectJson =
  | ConversationLeasePersistEffectJson
  | ConversationLeaseTelemetryEffectJson
  | ConversationLeaseCountEffectJson
  | ConversationLeaseClearEffectJson
  | ConversationLeaseThrowEffectJson

export type ConversationLeaseReleasedBranchJson =
  | { action: "stopped-unconfirmed"; effects: ConversationLeaseEffectJson[] }
  | { action: "release"; record: ConversationLeaseRecordJson }

export type ConversationLeaseReleasePendingJson =
  | { action: "stopped-unconfirmed"; effects: ConversationLeaseEffectJson[]; result: false }
  | { action: "unchecked" }

export type ConversationLeaseStopGateJson =
  | { action: "return"; result: true }
  | { action: "check-stopped" }

export type ConversationLeaseStopDecisionJson =
  | { action: "return"; result: false }
  | { action: "proceed" }

export type ConversationLeaseReleaseUnusedGateJson =
  | { action: "return"; result: true }
  | { action: "proceed" }

export interface ConversationLeaseReleaseStartJson {
  action: "persist"
  record: ConversationLeaseRecordJson
  effects: ConversationLeaseEffectJson[]
}

export interface ConversationLeaseRequestJson {
  url: string
  method: "POST"
  body: { id: string; ttlMs?: number }
  timeoutMs: number
}

export type ConversationLeaseReleaseUncheckedJson =
  | { action: "need-clock" }
  | {
    action: "persist-fetch"
    record: ConversationLeaseRecordJson
    effects: ConversationLeaseEffectJson[]
    request: ConversationLeaseRequestJson
  }

export interface ConversationLeaseAcquireStartJson {
  action: "persist-fetch"
  record: ConversationLeaseRecordJson
  effects: ConversationLeaseEffectJson[]
  request: ConversationLeaseRequestJson
}

export interface ConversationLeaseAcquireOutcomeJson {
  action: "capacity" | "unavailable" | "acknowledged"
  effects: ConversationLeaseEffectJson[]
}

export type ConversationLeaseReleaseOutcomeJson =
  | { action: "failed"; effects: ConversationLeaseEffectJson[]; result: false }
  | { action: "released"; effects: ConversationLeaseEffectJson[]; result: true }

const UNDEFINED_MARKER = "__aboiteauUndefined__"

function isUndefinedMarker(value: unknown): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  return keys.length === 1 && keys[0] === UNDEFINED_MARKER && record[UNDEFINED_MARKER] === true
}

function decodeLeaseJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decodeLeaseJson)
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      out[key] = isUndefinedMarker(item) ? undefined : decodeLeaseJson(item)
    }
    return out
  }
  return value
}

function callLeaseJson<T>(
  input: unknown,
  invoke: (input: number, length: number, out: number, outLength: number) => number,
): T {
  return decodeLeaseJson(JSON.parse(callText(invoke, jsonForBlood(input)))) as T
}

export const conversationLeaseBackend = {
  conversationLeaseConstants(): ConversationLeaseConstantsJson {
    return callLeaseJson({}, (p, l, o, ol) => wasm.conversation_lease_constants(p, l, o, ol))
  },
  conversationLeaseStatus(input: unknown): ConversationLeaseStatusJson {
    return callLeaseJson(input, (p, l, o, ol) => wasm.conversation_lease_status(p, l, o, ol))
  },
  conversationLeaseEnsureHeld(input: unknown): ConversationLeaseEnsureHeldJson {
    return callLeaseJson(input, (p, l, o, ol) => wasm.conversation_lease_ensure_held(p, l, o, ol))
  },
  conversationLeaseDisabledRelease(input: unknown): ConversationLeaseDisabledReleaseJson {
    return callLeaseJson(input, (p, l, o, ol) => wasm.conversation_lease_disabled_release(p, l, o, ol))
  },
  conversationLeaseCurrent(input: unknown): ConversationLeaseCurrentJson {
    return callLeaseJson(input, (p, l, o, ol) => wasm.conversation_lease_current(p, l, o, ol))
  },
  conversationLeaseExpiry(input: unknown): ConversationLeaseExpiryJson {
    return callLeaseJson(input, (p, l, o, ol) => wasm.conversation_lease_expiry(p, l, o, ol))
  },
  conversationLeaseRenew(input: unknown): ConversationLeaseRenewJson {
    return callLeaseJson(input, (p, l, o, ol) => wasm.conversation_lease_renew(p, l, o, ol))
  },
  conversationLeaseMaintain(input: unknown): ConversationLeaseMaintainJson {
    return callLeaseJson(input, (p, l, o, ol) => wasm.conversation_lease_maintain(p, l, o, ol))
  },
  conversationLeaseReleasedBranch(input: unknown): ConversationLeaseReleasedBranchJson {
    return callLeaseJson(input, (p, l, o, ol) => wasm.conversation_lease_released_branch(p, l, o, ol))
  },
  conversationLeaseReleasePending(input: unknown): ConversationLeaseReleasePendingJson {
    return callLeaseJson(input, (p, l, o, ol) => wasm.conversation_lease_release_pending(p, l, o, ol))
  },
  conversationLeaseStopGate(input: unknown): ConversationLeaseStopGateJson {
    return callLeaseJson(input, (p, l, o, ol) => wasm.conversation_lease_stop_gate(p, l, o, ol))
  },
  conversationLeaseStopDecision(input: unknown): ConversationLeaseStopDecisionJson {
    return callLeaseJson(input, (p, l, o, ol) => wasm.conversation_lease_stop_decision(p, l, o, ol))
  },
  conversationLeaseReleaseUnusedGate(input: unknown): ConversationLeaseReleaseUnusedGateJson {
    return callLeaseJson(input, (p, l, o, ol) => wasm.conversation_lease_release_unused_gate(p, l, o, ol))
  },
  conversationLeaseReleaseStart(input: unknown): ConversationLeaseReleaseStartJson {
    return callLeaseJson(input, (p, l, o, ol) => wasm.conversation_lease_release_start(p, l, o, ol))
  },
  conversationLeaseReleaseUnchecked(input: unknown): ConversationLeaseReleaseUncheckedJson {
    return callLeaseJson(input, (p, l, o, ol) => wasm.conversation_lease_release_unchecked(p, l, o, ol))
  },
  conversationLeaseAcknowledges(input: unknown): boolean {
    return callLeaseJson(input, (p, l, o, ol) => wasm.conversation_lease_acknowledges(p, l, o, ol))
  },
  conversationLeaseAcquireStart(input: unknown): ConversationLeaseAcquireStartJson {
    return callLeaseJson(input, (p, l, o, ol) => wasm.conversation_lease_acquire_start(p, l, o, ol))
  },
  conversationLeaseAcquireOutcome(input: unknown): ConversationLeaseAcquireOutcomeJson {
    return callLeaseJson(input, (p, l, o, ol) => wasm.conversation_lease_acquire_outcome(p, l, o, ol))
  },
  conversationLeaseReleaseOutcome(input: unknown): ConversationLeaseReleaseOutcomeJson {
    return callLeaseJson(input, (p, l, o, ol) => wasm.conversation_lease_release_outcome(p, l, o, ol))
  },
}
