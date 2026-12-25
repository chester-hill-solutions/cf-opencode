import { callJson, wasm } from "./runtime.js"

export interface WebhookDeliveryConstants {
  windowMs: number
  logPrefix: string
  rateKey: string
  rateLimit: number
  rateWindowMs: number
  timestampSkewMs: number
  receiptPrefix: string
  expireLimit: number
}

export interface WebhookResponsePlan {
  status: number
  body: unknown
}

export interface WebhookRatePlan {
  limited: boolean
  next: number[]
}

export interface WebhookExpireRange {
  prefix: string
  end: string
  limit: number
}

export interface WebhookReceipt {
  digest: string
  at: number
  runID: string
  status: "accepted" | "skipped" | "failed"
}

export interface WebhookDuplicatePlan {
  kind: "conflict" | "replay"
  response: WebhookResponsePlan
  runIndex: number | null
  duplicates: number | null
  duplicateAt: number | null
}

export type WebhookEvaluation =
  | { hasData: true; status: ""; reason: ""; data: Record<string, unknown> }
  | { hasData: false; status: "skipped" | "blocked"; reason: string; data: null }

export interface WebhookMappedHookData {
  matched: boolean
  data: Record<string, unknown>
}

export interface WebhookTaskPlan {
  data: string
  task: string
}

export type WebhookErrorPlanKind = "denied" | "rate" | "duplicate"

function invoke<T>(input: unknown, fn: (p: number, l: number, o: number, ol: number) => number): T {
  return callJson<T>(input, fn)
}

export const webhookDeliveryBackend = {
  webhookDeliveryConstants(): WebhookDeliveryConstants {
    return invoke({}, (p, l, o, ol) => wasm.webhook_delivery_constants(p, l, o, ol))
  },
  webhookIsRoute(path: string): boolean {
    return invoke({ path }, (p, l, o, ol) => wasm.webhook_is_route(p, l, o, ol))
  },
  webhookIsSettings(pathname: string): boolean {
    return invoke({ path: pathname }, (p, l, o, ol) => wasm.webhook_is_settings(p, l, o, ol))
  },
  webhookRequestGate(keyPresent: boolean, envPresent: boolean, agentPresent: boolean, method: string): boolean {
    return invoke({ keyPresent, envPresent, agentPresent, method },
      (p, l, o, ol) => wasm.webhook_request_gate(p, l, o, ol))
  },
  webhookOwnerGate(owner: unknown, management: boolean, userIDPresent: boolean, userID: unknown): boolean {
    return invoke({ owner: owner ?? null, management, userIDPresent, userID: userID ?? null },
      (p, l, o, ol) => wasm.webhook_owner_gate(p, l, o, ol))
  },
  webhookIngestOwnerAllowed(ownerHash: string, stored: unknown): boolean {
    return invoke({ ownerHash, stored }, (p, l, o, ol) => wasm.webhook_ingest_owner_allowed(p, l, o, ol))
  },
  webhookScopeGate(input: { expectedPresent: boolean; expected: unknown; current: unknown; key: unknown }): "return_current" | "null" | "check_owner" {
    return invoke(input, (p, l, o, ol) => wasm.webhook_scope_gate(p, l, o, ol))
  },
  webhookScopeOwnerMatches(owner: unknown, expected: unknown): boolean {
    return invoke({ owner: owner ?? null, expected: expected ?? null },
      (p, l, o, ol) => wasm.webhook_scope_owner_matches(p, l, o, ol))
  },
  webhookReceiveGate(hook: unknown, path: string, timestamp: number, now: number): boolean {
    return invoke({ hook: hook ?? null, path, timestamp, now },
      (p, l, o, ol) => wasm.webhook_receive_gate(p, l, o, ol))
  },
  webhookRatePlan(recent: unknown, now: number): WebhookRatePlan {
    return invoke({ recent: recent ?? null, now }, (p, l, o, ol) => wasm.webhook_rate_plan(p, l, o, ol))
  },
  webhookReceiptLive(prior: unknown, now: number): boolean {
    return invoke({ prior: prior ?? null, now }, (p, l, o, ol) => wasm.webhook_receipt_live(p, l, o, ol))
  },
  webhookReceiptKey(ruleID: string, id: string): string {
    return invoke({ ruleID, id }, (p, l, o, ol) => wasm.webhook_receipt_key(p, l, o, ol))
  },
  webhookExpireRange(now: number): WebhookExpireRange {
    return invoke({ now }, (p, l, o, ol) => wasm.webhook_expire_range(p, l, o, ol))
  },
  webhookExpireKeys(now: number, keys: string[], records: ReadonlyArray<readonly [string, unknown]>): string[] {
    return invoke({ now, keys, records }, (p, l, o, ol) => wasm.webhook_expire_keys(p, l, o, ol))
  },
  webhookExpiryLogKey(now: number, runID: string): string {
    return invoke({ now, runID }, (p, l, o, ol) => wasm.webhook_expiry_log_key(p, l, o, ol))
  },
  webhookEntryStatus(status: string): "accepted" | "skipped" | "failed" {
    return invoke({ status }, (p, l, o, ol) => wasm.webhook_entry_status(p, l, o, ol))
  },
  webhookReceipt(input: { digest: string; at: number; runID: string; entryStatus: string }): WebhookReceipt {
    return invoke(input, (p, l, o, ol) => wasm.webhook_receipt(p, l, o, ol))
  },
  webhookAckPlan(receipt: unknown, replayed: boolean): WebhookResponsePlan {
    return invoke({ receipt, replayed }, (p, l, o, ol) => wasm.webhook_ack_plan(p, l, o, ol))
  },
  webhookDuplicatePlan(stored: unknown, prior: unknown, digest: string, now: number): WebhookDuplicatePlan {
    return invoke({ stored, prior, digest, now }, (p, l, o, ol) => wasm.webhook_duplicate_plan(p, l, o, ol))
  },
  webhookErrorPlan(kind: WebhookErrorPlanKind): WebhookResponsePlan {
    return invoke({ kind }, (p, l, o, ol) => wasm.webhook_error_plan(p, l, o, ol))
  },
  webhookEvaluate(body: string, hook: unknown, enabled: boolean): WebhookEvaluation {
    return invoke({ body, hook, enabled }, (p, l, o, ol) => wasm.webhook_evaluate(p, l, o, ol))
  },
  webhookMapHookData(body: string, hook: unknown): WebhookMappedHookData | null {
    return invoke({ body, hook }, (p, l, o, ol) => wasm.webhook_map_hook_data(p, l, o, ol))
  },
  webhookTaskPlan(task: string, event: string, fields: unknown): WebhookTaskPlan {
    return invoke({ task, event, fields }, (p, l, o, ol) => wasm.webhook_task_plan(p, l, o, ol))
  },
  webhookBlockedEntry<T>(stored: unknown, input: { runID: string; at: number; status: string; reason: string }): T {
    return invoke({ stored, ...input }, (p, l, o, ol) => wasm.webhook_blocked_entry(p, l, o, ol))
  },
}
