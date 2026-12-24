import { bool, callJson, jsonForBlood, wasm, writeText } from "./runtime.js"

export interface TurnQueuedEntryJson {
  id: string
  position: number
  depth: number
}

export interface TurnResponsePlanJson {
  status: number
  json: boolean
  body: unknown
}

export interface TurnRefusedPlanJson extends TurnResponsePlanJson {
  action: "conflict" | "expired" | "replay"
}

export interface TurnReplayPlanJson {
  kind: "in_progress" | "replay"
  status: number
  body: Record<string, unknown>
}

export interface TurnOutputJson {
  available: boolean
  replay: "retained" | "expired" | "none"
}

export interface TurnReplyPlanJson {
  found: boolean
  status: number
  body: unknown
  output: TurnOutputJson
}

export interface TurnIdPlanJson {
  ok: boolean
  id: string
  status: number
  error: string
}

export interface TurnStatusProjectionJson {
  completion: { at: number; outcome: "completed" | "failed" } | null
  ownsSettlement: boolean
  ownsRetry: boolean
  output: TurnOutputJson
}

export interface TurnRoutePlanJson {
  kind: "cancel" | "question_answer" | "transfer_source" | "slack_engagement" | "questions" | "branch_receipt" |
    "turns" | "turn_reply" | "turn_status" | "none"
  id: string
}

export interface TurnTransferSourcePlanJson {
  ok: boolean
  status: number
  body: unknown
  source: { turnID: string; finishedAt: number } | null
}

export const turnRepliesBackend = {
  turnQueuedEntry(input: unknown): TurnQueuedEntryJson | null {
    return callJson(input, (p, l, o, ol) => wasm.turn_queue_entry(p, l, o, ol))
  },
  turnQueuedEntryReceipt(input: unknown): Record<string, unknown> {
    return callJson(input, (p, l, o, ol) => wasm.turn_queue_receipt(p, l, o, ol))
  },
  turnReceiptPlan(input: unknown): TurnResponsePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.turn_receipt_plan(p, l, o, ol))
  },
  turnRefusedPlan(input: unknown): TurnRefusedPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.turn_refused_plan(p, l, o, ol))
  },
  turnReplayPlan(input: unknown): TurnReplayPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.turn_replay_plan(p, l, o, ol))
  },
  turnQueueRefusal(input: unknown): TurnResponsePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.turn_queue_refusal(p, l, o, ol))
  },
  turnQueueAccepted(input: unknown): TurnResponsePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.turn_queue_accepted(p, l, o, ol))
  },
  turnCancelPlan(input: unknown): TurnResponsePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.turn_cancel_plan(p, l, o, ol))
  },
  turnReplyPlan(input: unknown): TurnReplyPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.turn_reply_plan(p, l, o, ol))
  },
  turnIdPlan(input: unknown): TurnIdPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.turn_id_plan(p, l, o, ol))
  },
  turnStatusProjection(input: unknown): TurnStatusProjectionJson {
    return callJson(input, (p, l, o, ol) => wasm.turn_status_projection(p, l, o, ol))
  },
  turnRoutePlan(input: unknown): TurnRoutePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.turn_route_plan(p, l, o, ol))
  },
  turnTransferReplyFits(value: unknown): boolean {
    const encoded = writeText(jsonForBlood(value))
    return bool(wasm.turn_transfer_reply_fits(encoded.pointer, encoded.length))
  },
  turnTransferSourcePlan(input: unknown): TurnTransferSourcePlanJson {
    return callJson(input, (p, l, o, ol) => wasm.turn_transfer_source_plan(p, l, o, ol))
  },
}
