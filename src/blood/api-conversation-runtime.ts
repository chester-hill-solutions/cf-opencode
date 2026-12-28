import { callJson, scalarText, wasm } from "./runtime.js"

export interface ConversationRuntimeConstantsJson {
  opencodePort: number
  controlPort: number
  inactivityTimeoutMs: number
  healthUrl: string
  healthTimeoutMs: number
  healthDelayMs: number
  snapshotReadyAttempts: number
  imageReadyAttempts: number
  startSpan: string
  stopSpan: string
}

export interface ConversationRuntimeConfirmedStoppedInputJson {
  containerPresent?: boolean
  runningFalse?: boolean
  stopConfirmed?: boolean
}

export interface ConversationRuntimeInactivityPlanInputJson {
  inactivitySet?: boolean
}

export interface ConversationRuntimeInactivityPlanJson {
  apply: boolean
  timeoutMs: number
}

export type ConversationRuntimeStateActionJson = "pause" | "invalidate" | "reset"

export interface ConversationRuntimeStatePlanInputJson {
  action: ConversationRuntimeStateActionJson
}

export interface ConversationRuntimeStatePlanJson {
  ready: boolean
  clearApiPort: boolean
  clearGeneration: boolean
  clearEventPersistence: boolean
  clearEventPersistenceGeneration: boolean
  clearInactivity: boolean
}

export interface ConversationRuntimeProofInputJson {
  generation: string
  eventPersistence: boolean
}

export interface ConversationRuntimeProofStateJson {
  generation: string
  eventPersistence: boolean
  eventPersistenceGeneration: string
}

export interface ConversationRuntimeMarkVerifiedStateJson extends ConversationRuntimeProofStateJson {
  stopConfirmed: boolean
  ready: boolean
}

export interface ConversationRuntimeStopDecisionInputJson {
  containerPresent?: boolean
  runningIsFalse?: boolean
}

export interface ConversationRuntimeStopDecisionJson {
  action: "reset" | "stop" | "destroy"
  callBeforeStop: boolean
  destroy: boolean
  resetAfterStop: boolean
  confirmStopped: boolean
}

export interface ConversationRuntimeStopPlanJson {
  confirmStopped: boolean
  resetAfterStop: boolean
  observation: string
  spanAttribute: string
  spanValue: string
  event: "container.stopped" | "container.stop.failed"
  result: "stopped" | "failed"
  reasonCodePresent: boolean
  reasonCode: string
}

export interface ConversationRuntimeStartPlanInputJson {
  hasSnapshot?: boolean
}

export interface ConversationRuntimeSnapshotOptionsJson {
  clearImage: boolean
  snapshotField: string
}

export interface ConversationRuntimeSnapshotStaleJson {
  observation: string
  spanAttribute: string
  spanValue: boolean
  clearSnapshot: boolean
  reloadOptions: boolean
}

export interface ConversationRuntimeStartPlanJson {
  span: string
  trySnapshot: boolean
  snapshotOptions: ConversationRuntimeSnapshotOptionsJson
  snapshotStale: ConversationRuntimeSnapshotStaleJson
}

export interface ConversationRuntimeStartSuccessPlanInputJson {
  mode: "snapshot" | "image"
}

export interface ConversationRuntimeStartAttributeJson {
  key: string
  value: string
}

export interface ConversationRuntimeStartLifecycleJson {
  event: "container.started" | "container.start.failed"
  result: "succeeded" | "failed"
  reasonCodePresent: boolean
  reasonCode: string
}

export interface ConversationRuntimeStartSuccessPlanJson {
  startMode: "image" | "snapshot"
  stopConfirmed: boolean
  applyInactivity: boolean
  spanAttributes: ConversationRuntimeStartAttributeJson[]
  logEvents: string[]
  preObservations: string[]
  startedObservation: string
  lifecycle: ConversationRuntimeStartLifecycleJson
  returnValue: boolean
}

export interface ConversationRuntimeStartFailurePlanJson {
  observation: string
  lifecycle: ConversationRuntimeStartLifecycleJson
}

export interface ConversationRuntimePortModeInputJson {
  number: number
}

export interface ConversationRuntimePortModeJson {
  requiresTransportCheck: boolean
}

export interface ConversationRuntimePortPlanInputJson {
  number: number
  hasTransport?: boolean
}

export interface ConversationRuntimePortPlanJson {
  mode: "raw" | "opencode_control"
  port: number
  authorize: boolean
}

export interface ConversationRuntimeNetworkPlanInputJson {
  hasTransport?: boolean
  containerURL?: string
  port?: number
}

export interface ConversationRuntimeNetworkPlanJson {
  kind: "transport" | "container_url" | "none"
  port: number
  rewriteHost: boolean
  rewritePort: boolean
  fetchInitFields: string[]
}

export interface ConversationRuntimeAuthorizationHeaderInputJson {
  token: string
}

export interface ConversationRuntimeAuthorizationHeaderJson {
  name: string
  value: string
}

export interface ConversationRuntimeWarmTokenGateInputJson {
  token: string
}

export interface ConversationRuntimeGateJson {
  ok: boolean
  error: string
}

export interface ConversationRuntimeWarmContainerGateInputJson {
  containerPresent: boolean
  containerRunning: boolean
}

export interface ConversationRuntimeWarmContainerGateJson {
  ok: boolean
  error: string
  port: number
}

export interface ConversationRuntimeRawPortEntryInputJson {
  containerPresent: boolean
  containerRunning: boolean
}

export interface ConversationRuntimeRawPortEntryJson {
  ok: boolean
  error: string
  startContainer: boolean
}

export interface ConversationRuntimeReadyPlanInputJson {
  usedSnapshot: boolean
}

export interface ConversationRuntimeReadyPlanJson {
  attempts: number
  snapshotFallback: boolean
  fallbackAttempts: number
  timeoutMs: number
  delayMs: number
  url: string
}

export interface ConversationRuntimeSnapshotFallbackPlanJson {
  observation: string
  clearSnapshot: boolean
  stop: boolean
  stopUnconfirmedError: string
  startupStart: boolean
}

export interface ConversationRuntimeNotReadyErrorInputJson {
  number: number
}

export const conversationRuntimeBackend = {
  conversationRuntimeConstants(input: unknown): ConversationRuntimeConstantsJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_constants(p, l, o, ol))
  },
  conversationRuntimeConfirmedStopped(input: ConversationRuntimeConfirmedStoppedInputJson): boolean {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_confirmed_stopped(p, l, o, ol))
  },
  conversationRuntimeInactivityPlan(input: ConversationRuntimeInactivityPlanInputJson): ConversationRuntimeInactivityPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_inactivity_plan(p, l, o, ol))
  },
  conversationRuntimeStatePlan(input: ConversationRuntimeStatePlanInputJson): ConversationRuntimeStatePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_state_plan(p, l, o, ol))
  },
  conversationRuntimeRecordProof(input: ConversationRuntimeProofInputJson): ConversationRuntimeProofStateJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_record_proof(p, l, o, ol))
  },
  conversationRuntimeMarkVerified(input: ConversationRuntimeProofInputJson): ConversationRuntimeMarkVerifiedStateJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_mark_verified(p, l, o, ol))
  },
  conversationRuntimeStopDecision(input: ConversationRuntimeStopDecisionInputJson): ConversationRuntimeStopDecisionJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_stop_decision(p, l, o, ol))
  },
  conversationRuntimeStopSuccessPlan(input: unknown): ConversationRuntimeStopPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_stop_success_plan(p, l, o, ol))
  },
  conversationRuntimeStopFailurePlan(input: unknown): ConversationRuntimeStopPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_stop_failure_plan(p, l, o, ol))
  },
  conversationRuntimeStartPlan(input: ConversationRuntimeStartPlanInputJson): ConversationRuntimeStartPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_start_plan(p, l, o, ol))
  },
  conversationRuntimeStartSuccessPlan(input: ConversationRuntimeStartSuccessPlanInputJson): ConversationRuntimeStartSuccessPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_start_success_plan(p, l, o, ol))
  },
  conversationRuntimeStartFailurePlan(input: unknown): ConversationRuntimeStartFailurePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_start_failure_plan(p, l, o, ol))
  },
  conversationRuntimePortMode(input: ConversationRuntimePortModeInputJson): ConversationRuntimePortModeJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_port_mode(p, l, o, ol))
  },
  conversationRuntimePortPlan(input: ConversationRuntimePortPlanInputJson): ConversationRuntimePortPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_port_plan(p, l, o, ol))
  },
  conversationRuntimeNetworkPlan(input: ConversationRuntimeNetworkPlanInputJson): ConversationRuntimeNetworkPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_network_plan(p, l, o, ol))
  },
  conversationRuntimeAuthorizationHeader(input: ConversationRuntimeAuthorizationHeaderInputJson): ConversationRuntimeAuthorizationHeaderJson {
    const { token } = input
    const header = callJson<ConversationRuntimeAuthorizationHeaderJson>(
      { token: typeof token === "string" ? "" : token }, wasm.conversation_runtime_authorization_header)
    if (typeof token === "string") header.value += scalarText(token)
    return header
  },
  conversationRuntimeWarmTokenGate(input: ConversationRuntimeWarmTokenGateInputJson): ConversationRuntimeGateJson {
    const { token } = input
    return callJson({ token: typeof token === "string" && token ? "x" : token }, wasm.conversation_runtime_warm_token_gate)
  },
  conversationRuntimeWarmContainerGate(input: ConversationRuntimeWarmContainerGateInputJson): ConversationRuntimeWarmContainerGateJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_warm_container_gate(p, l, o, ol))
  },
  conversationRuntimeRawPortEntry(input: ConversationRuntimeRawPortEntryInputJson): ConversationRuntimeRawPortEntryJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_raw_port_entry(p, l, o, ol))
  },
  conversationRuntimeReadyPlan(input: ConversationRuntimeReadyPlanInputJson): ConversationRuntimeReadyPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_ready_plan(p, l, o, ol))
  },
  conversationRuntimeSnapshotFallbackPlan(input: unknown): ConversationRuntimeSnapshotFallbackPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_snapshot_fallback_plan(p, l, o, ol))
  },
  conversationRuntimeNotReadyError(input: ConversationRuntimeNotReadyErrorInputJson): string {
    return callJson(input, (p, l, o, ol) => wasm.conversation_runtime_not_ready_error(p, l, o, ol))
  },
}
