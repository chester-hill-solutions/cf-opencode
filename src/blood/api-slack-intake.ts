import { callJson, callOut, callText, jsonForBlood, wasm } from "./runtime.js"

export interface SlackIntakeConstantsJson {
  path: string
  stubPrefix: string
  pendingPrefix: string
  historyPrefix: string
  sequenceKey: string
  maxPending: number
  maxHistory: number
  maxEventBytes: number
  retentionMs: number
  dispatchTimeoutMs: number
  backoffMs: number[]
  maxAttempts: number
  unavailable: SlackIntakeDispatchResultJson
  retryAccess: SlackIntakeDispatchResultJson
  denied: SlackIntakeDispatchResultJson
}

export interface SlackIntakeResponsePlanJson {
  status: number
  json: boolean
  body: unknown
  allow: string | null
  cacheControl: string | null
}

export interface SlackIntakePending<T> {
  eventID: string
  key: string
  digest: string
  attempts: number
  receivedAt: number
  sequence: number
  nextAt: number
  input: T
}

export interface SlackIntakeDispatchJson {
  eventID: string
  appUrl?: string
  replyTs?: string
  event: {
    type: string
    channel: string
    ts: string
    user?: string
    // Only actor and channel are read by the host; Blood owns the remaining fields.
    [field: string]: unknown
  }
}

export interface SlackIntakeInputJson {
  key: string
  teamID?: string
  dispatch: SlackIntakeDispatchJson
}

export type SlackIntakeAlarmPlanJson =
  | { kind: "none" }
  | { kind: "delete" }
  | { kind: "set"; nextAt: number }

export type SlackIntakeTerminalJson =
  | { state: "delivered" }
  | { state: "failed" | "unconfirmed"; reason: string }

export type SlackIntakeDispatchResultJson =
  | SlackIntakeTerminalJson
  | { state: "retry"; reason: string }

export type SlackIntakeRequestPlanJson =
  | { action: "status"; key: string; response: null }
  | { action: "read-body"; key: string; response: null }
  | { action: "reply"; key: string; response: SlackIntakeResponsePlanJson }

export type SlackIntakeBodyPlanJson =
  | { action: "accept"; intake: SlackIntakeInputJson; identity: [string | null, unknown, string | null]; response: null }
  | { action: "reply"; intake: null; response: SlackIntakeResponsePlanJson }

export interface SlackIntakeAcceptPlanJson {
  action: "store" | "reply"
  response: SlackIntakeResponsePlanJson
  alarm: SlackIntakeAlarmPlanJson
}

export interface SlackIntakeAcceptStorePlanJson {
  sequence: unknown
  row: Record<string, unknown>
  put: Record<string, unknown>
}

export type SlackIntakeClaimPlanJson =
  | { action: "idle"; alarm: SlackIntakeAlarmPlanJson; row: null; claimed: null; putKey: ""; result: null }
  | {
    action: "complete"
    alarm: SlackIntakeAlarmPlanJson
    row: Record<string, unknown>
    claimed: null
    putKey: ""
    result: SlackIntakeTerminalJson
  }
  | {
    action: "claim"
    alarm: SlackIntakeAlarmPlanJson
    row: null
    claimed: SlackIntakePending<number>
    putKey: string
    result: null
  }

export interface SlackIntakeRetryPlanJson {
  row: Record<string, unknown>
  putKey: string
  alarm: SlackIntakeAlarmPlanJson
}

export type SlackIntakeDrainPlanJson =
  | { action: "ignore"; delayMs: 0; terminalResult: null }
  | { action: "retry"; delayMs: number; terminalResult: null }
  | { action: "complete"; delayMs: 0; terminalResult: SlackIntakeTerminalJson }

export interface SlackIntakeCompletePlanJson {
  receipt: Record<string, unknown>
  receiptKey: string
  pendingKey: string
}

export interface SlackIntakePrunePlanJson {
  batches: string[][]
}

export interface SlackIntakeForwardHttpPlanJson {
  cancelBody: boolean
  result: SlackIntakeDispatchResultJson | null
}

export interface SlackIntakeForwardBodyPlanJson {
  body: Record<string, unknown>
}

export interface SlackIntakeResolutionGateJson {
  action: "continue" | "denied" | "retry"
}

// Ignore descendants beyond the deepest readable field (files[].size).
// Unknown subtrees can exceed both JSON.stringify and the wasm decoder stack.
function wirePayload(value: unknown, depth = 8): unknown {
  if (value === null || typeof value !== "object") return value
  if (!depth) return null
  if (Array.isArray(value)) return value.map(item => wirePayload(item, depth - 1))
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, wirePayload(item, depth - 1)]))
}

// JSON permits isolated UTF-16 surrogates. Shield each escaped unit with one
// unused Unicode scalar, preserving code-point limits and exact digest bytes.
// Skip literal escaped backslashes (e.g. the six characters "\ud800").
function eventJson<T>(input: unknown, invoke: Parameters<typeof callText>[0]): T {
  const json = jsonForBlood(input)
  if (!json.includes("\\ud")) return JSON.parse(callText(invoke, json))
  const used = new Set(json)
  const units = new Map<string, string>()
  let next = 0xf0000
  const encoded = json.replace(/\\\\|\\ud[89a-f][\da-f]{2}/g, escape => {
    if (escape.length === 2) return escape
    while (used.has(String.fromCodePoint(next))) next++
    const token = String.fromCodePoint(next++)
    units.set(token, escape)
    return token
  })
  const result = callText(invoke, encoded)
  return JSON.parse(result.replace(/[\u{f0000}-\u{10ffff}]/gu, token => units.get(token) ?? token))
}

export const slackIntakeBackend = {
  slackIntakeConstants(): SlackIntakeConstantsJson {
    return JSON.parse(callOut((out, outLength) => wasm.slack_intake_constants(out, outLength))) as SlackIntakeConstantsJson
  },
  slackIntakeThreadKey(input: { key: string }): { key: string } {
    return callJson(input, (p, l, o, ol) => wasm.slack_intake_thread_key(p, l, o, ol))
  },
  slackIntakeStubName(input: { key: string }): { name: string } {
    return callJson(input, (p, l, o, ol) => wasm.slack_intake_stub_name(p, l, o, ol))
  },
  slackIntakeRequestPlan(input: { method: string; queryKey: string | null }): SlackIntakeRequestPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.slack_intake_request_plan(p, l, o, ol))
  },
  slackIntakeBodyPlan(input: { byteLength: number; payload: unknown }): SlackIntakeBodyPlanJson {
    return eventJson({ ...input, payload: wirePayload(input.payload) }, wasm.slack_intake_body_plan)
  },
  slackIntakeAcceptPlan(input: {
    input: unknown
    digest: string
    now: number
    saved: unknown
    pending: unknown[]
  }): SlackIntakeAcceptPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.slack_intake_accept_plan(p, l, o, ol))
  },
  slackIntakeAcceptStorePlan(input: {
    input: unknown
    digest: string
    now: number
    currentSequence: unknown
  }): SlackIntakeAcceptStorePlanJson {
    return eventJson(input, wasm.slack_intake_accept_store_plan)
  },
  slackIntakeStatusPlan(input: {
    key: string
    observedAt: number[]
    pending: unknown[]
    history: unknown[]
  }): SlackIntakeResponsePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.slack_intake_status_plan(p, l, o, ol))
  },
  slackIntakeClaimPlan(input: { rows: SlackIntakePending<number>[]; now: number }): SlackIntakeClaimPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.slack_intake_claim_plan(p, l, o, ol))
  },
  slackIntakeRetryPlan(input: { row: unknown; now: number }): SlackIntakeRetryPlanJson {
    return eventJson(input, wasm.slack_intake_retry_plan)
  },
  slackIntakeDrainPlan(input: { row: unknown; current: unknown; result: unknown }): SlackIntakeDrainPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.slack_intake_drain_plan(p, l, o, ol))
  },
  slackIntakeCompletePlan(input: {
    row: unknown
    result: unknown
    finishedAt: number
  }): SlackIntakeCompletePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.slack_intake_complete_plan(p, l, o, ol))
  },
  slackIntakeHistoryPrunePlan(input: { entries: unknown[]; now: number }): SlackIntakePrunePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.slack_intake_history_prune_plan(p, l, o, ol))
  },
  slackIntakeAlarmPlan(input: { rows: unknown[] }): SlackIntakeAlarmPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.slack_intake_alarm_plan(p, l, o, ol))
  },
  slackIntakeForwardHttpPlan(input: { ok: boolean; status: number }): SlackIntakeForwardHttpPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.slack_intake_forward_http_plan(p, l, o, ol))
  },
  slackIntakeForwardAckPlan(input: { payload: unknown }): SlackIntakeDispatchResultJson {
    return eventJson({ ...input, payload: wirePayload(input.payload) }, wasm.slack_intake_forward_ack_plan)
  },
  slackIntakeForwardBodyPlan(input: { input: unknown }): SlackIntakeForwardBodyPlanJson {
    return eventJson(input, wasm.slack_intake_forward_body_plan)
  },
  slackIntakeResolutionGate(input: {
    key: string
    resolution: unknown
    tenancyPresent: boolean
    tenancyMode: string | null
  }): SlackIntakeResolutionGateJson {
    return callJson(input, (p, l, o, ol) => wasm.slack_intake_resolution_gate(p, l, o, ol))
  },
}
