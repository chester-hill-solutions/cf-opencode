import { callJson, isolatedJson, wasm } from "./runtime.js"

type ReplyStatus = "pending" | "delivered"
type ReplyTimes = { status: ReplyStatus; createdAt: number }[]
interface ReplyStages {
  pending: [{ rows: { status: ReplyStatus }[] }, boolean]
  next: [{ rows: { status: ReplyStatus; nextAttemptAt?: number }[] }, number | null]
  prepare: [{ rows: ReplyTimes }, { action: "refuse"; message: string } | { action: "enqueue"; remove: number[]; initial: { status: "pending"; nextChunk: 0; attempts: 0 } }]
  order: [{ rows: ReplyTimes }, number[]]
  resume: [{ source: boolean; target?: boolean; status?: ReplyStatus }, "conflict" | "schedule" | "done"]
  ack: [{ status: ReplyStatus; nextChunk?: number; index: number; segmentCount: number },
    { nextChunk: number; attempts: number; status: ReplyStatus } | null]
  segments: [{ text: string }, string[]]
  stop: [{ turn: unknown }, "delete" | "checkHold"]
  hold: [{ holdDate?: string; reservationDate?: string | null }, "wait" | "checkStop"]
  cancel: [{ state: string }, "wait" | "checkDue"]
  due: [{ nextAttemptAt: number; now: number; sent: number }, number]
  wake: [{ nextAttemptAt: number; now: number; earliest: number | null }, number]
}

export const finalReplies = {
  finalReplyPlan<K extends keyof ReplyStages>(stage: K, facts: ReplyStages[K][0]): ReplyStages[K][1] {
    const input = { stage, ...facts }
    return stage === "segments" || stage === "stop"
      ? isolatedJson(input, local => local.final_reply_plan)
      : callJson(input, wasm.final_reply_plan)
  },
  finalReplyTurn<T>(state: unknown, id: string): T | null {
    return isolatedJson({ state, id }, local => local.turn_by_id)
  },
  finalReplyParse<T>(input: unknown): T {
    return isolatedJson(input, local => local.final_reply_parse)
  },
  finalReplyPayload<T>(input: unknown): T {
    return isolatedJson(input, local => local.final_reply_payload)
  },
  finalReplySourceMatches(input: unknown): boolean {
    return isolatedJson(input, local => local.final_reply_source_matches)
  },
  finalReplySameOwner(input: unknown): boolean {
    return isolatedJson(input, local => local.final_reply_same_owner)
  },
  finalReplyRetryPlan<T>(input: unknown): T {
    return callJson(input, wasm.final_reply_retry_plan)
  },
}
