import { wasm } from "./runtime.js"
import { UNDEFINED_MARKER, callDecodedJson } from "./stored-json.js"

/** Preserve own undefined values across the JSON boundary; Blood echoes the marker back. */
function encodeUndefined(value: unknown): unknown {
  if (value === undefined) return { [UNDEFINED_MARKER]: true }
  if (Array.isArray(value)) return value.map(encodeUndefined)
  if (value === null || typeof value !== "object") return value
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) out[key] = encodeUndefined(item)
  return out
}

export interface GitHubReviewJournalConstantsJson {
  journalKey: string
  queueLimit: number
  receiptLimit: number
  occurrencePrefix: string
}

export type GitHubReviewJournalEnqueueDecisionJson =
  | { action: "ack" }
  | { action: "busy" }
  | { action: "enqueue" }
  | { action: "skip"; reason: string }

export type GitHubReviewJournalSavePlanJson<T = unknown> =
  | { save: false }
  | { save: true; journal: T }

export type GitHubReviewJournalRecordSkipPlanJson<T = unknown> =
  | { changed: false }
  | { changed: true; journal: T }

export type GitHubReviewJournalUpdatePlanJson<T = unknown, TTransition = unknown, TNext = T> =
  | { action: "error"; error: string }
  | { action: "ok"; journal: T; next: TNext; transition?: TTransition }

export type GitHubReviewJournalFinishPlanJson<T = unknown, TTransition = unknown, TAppend = unknown> =
  | { changed: false }
  | { changed: true; journal: T; transition: TTransition; append?: TAppend }

export type GitHubReviewJournalRetirePlanJson<T = unknown, TTransition = unknown> =
  | { action: "return"; result: boolean }
  | { action: "retire"; journal: T; transitions: TTransition[] }

export interface GitHubReviewJournalQueuePlanJson<TJournal = unknown, TTurn = unknown> {
  journal: TJournal
  beginTurn: TTurn
  runID: string
  occurrenceKey: string
  signal: boolean
}

export const githubReviewJournalBackend = {
  githubReviewJournalConstants(): GitHubReviewJournalConstantsJson {
    return callDecodedJson<GitHubReviewJournalConstantsJson>({}, (p, l, o, ol) =>
      wasm.github_review_journal_constants(p, l, o, ol))
  },
  githubReviewJournalDefault<T = unknown>(): T {
    return callDecodedJson<T>({}, (p, l, o, ol) =>
      wasm.github_review_journal_default(p, l, o, ol))
  },
  githubReviewJournalSameScope(left: unknown, right: unknown): boolean {
    return callDecodedJson<boolean>(encodeUndefined({ left, right }), (p, l, o, ol) =>
      wasm.github_review_journal_same_scope(p, l, o, ol))
  },
  githubReviewJournalRuleOwnsDelivery(rule: unknown, delivery: unknown, scope: unknown): boolean {
    return callDecodedJson<boolean>(encodeUndefined({ rule, delivery, scope }), (p, l, o, ol) =>
      wasm.github_review_journal_rule_owns_delivery(p, l, o, ol))
  },
  githubReviewJournalNextWakeNeeded(journal: unknown): boolean {
    return callDecodedJson<boolean>(encodeUndefined(journal), (p, l, o, ol) =>
      wasm.github_review_journal_next_wake_needed(p, l, o, ol))
  },
  githubReviewJournalHasUnresolved(journal: unknown): boolean {
    return callDecodedJson<boolean>(encodeUndefined(journal), (p, l, o, ol) =>
      wasm.github_review_journal_has_unresolved(p, l, o, ol))
  },
  githubReviewJournalHead<T = unknown>(journal: unknown): T | undefined {
    return callDecodedJson<T | undefined>(encodeUndefined(journal), (p, l, o, ol) =>
      wasm.github_review_journal_head(p, l, o, ol))
  },
  githubReviewJournalSeedReceipt<T = unknown>(input: {
    rule: unknown; delivery: unknown; runID: unknown; at: unknown
  }): T {
    return callDecodedJson<T>(encodeUndefined(input), (p, l, o, ol) =>
      wasm.github_review_journal_seed_receipt(p, l, o, ol))
  },
  githubReviewJournalSavePlan<T = unknown>(input: {
    journal: unknown; expectedRevision: unknown; next: unknown
  }): GitHubReviewJournalSavePlanJson<T> {
    return callDecodedJson<GitHubReviewJournalSavePlanJson<T>>(encodeUndefined(input), (p, l, o, ol) =>
      wasm.github_review_journal_save_plan(p, l, o, ol))
  },
  githubReviewJournalEnqueueDecision(input: {
    journal: unknown; delivery: unknown; occurrence: unknown
  }): GitHubReviewJournalEnqueueDecisionJson {
    return callDecodedJson<GitHubReviewJournalEnqueueDecisionJson>(encodeUndefined(input), (p, l, o, ol) =>
      wasm.github_review_journal_enqueue_decision(p, l, o, ol))
  },
  githubReviewJournalRecordSkipPlan<T = unknown>(input: {
    journal: unknown; receipt: unknown; reason: unknown
  }): GitHubReviewJournalRecordSkipPlanJson<T> {
    return callDecodedJson<GitHubReviewJournalRecordSkipPlanJson<T>>(encodeUndefined(input), (p, l, o, ol) =>
      wasm.github_review_journal_record_skip_plan(p, l, o, ol))
  },
  githubReviewJournalQueuePlan<TJournal = unknown, TTurn = unknown>(input: {
    journal: unknown; delivery: unknown; digest: unknown; turn: unknown; at: unknown
  }): GitHubReviewJournalQueuePlanJson<TJournal, TTurn> {
    return callDecodedJson<GitHubReviewJournalQueuePlanJson<TJournal, TTurn>>(
      encodeUndefined(input), (p, l, o, ol) => wasm.github_review_journal_queue_plan(p, l, o, ol))
  },
  githubReviewJournalUpdatePlan<T = unknown, TTransition = unknown, TNext = T>(input: {
    journal: unknown; runID: unknown; patch: unknown; receipt: unknown
  }): GitHubReviewJournalUpdatePlanJson<T, TTransition, TNext> {
    return callDecodedJson<GitHubReviewJournalUpdatePlanJson<T, TTransition, TNext>>(
      encodeUndefined(input), (p, l, o, ol) => wasm.github_review_journal_update_plan(p, l, o, ol))
  },
  githubReviewJournalFinishPlan<T = unknown, TTransition = unknown, TAppend = unknown>(input: {
    journal: unknown; runID: unknown; status: unknown; reason: unknown; report: unknown
  }): GitHubReviewJournalFinishPlanJson<T, TTransition, TAppend> {
    return callDecodedJson<GitHubReviewJournalFinishPlanJson<T, TTransition, TAppend>>(
      encodeUndefined(input), (p, l, o, ol) => wasm.github_review_journal_finish_plan(p, l, o, ol))
  },
  githubReviewJournalRetirePlan<T = unknown, TTransition = unknown>(journal: unknown):
    GitHubReviewJournalRetirePlanJson<T, TTransition> {
    return callDecodedJson<GitHubReviewJournalRetirePlanJson<T, TTransition>>(
      encodeUndefined(journal), (p, l, o, ol) => wasm.github_review_journal_retire_plan(p, l, o, ol))
  },
}
