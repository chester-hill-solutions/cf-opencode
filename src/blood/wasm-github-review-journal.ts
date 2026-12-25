/** Wasm export signatures for GitHub review journal policy and transaction plans. */
export interface GitHubReviewJournalWasmExports {
  github_review_journal_constants(input: number, length: number, out: number, outLength: number): number
  github_review_journal_default(input: number, length: number, out: number, outLength: number): number
  github_review_journal_same_scope(input: number, length: number, out: number, outLength: number): number
  github_review_journal_rule_owns_delivery(input: number, length: number, out: number, outLength: number): number
  github_review_journal_next_wake_needed(input: number, length: number, out: number, outLength: number): number
  github_review_journal_has_unresolved(input: number, length: number, out: number, outLength: number): number
  github_review_journal_head(input: number, length: number, out: number, outLength: number): number
  github_review_journal_seed_receipt(input: number, length: number, out: number, outLength: number): number
  github_review_journal_save_plan(input: number, length: number, out: number, outLength: number): number
  github_review_journal_enqueue_decision(input: number, length: number, out: number, outLength: number): number
  github_review_journal_record_skip_plan(input: number, length: number, out: number, outLength: number): number
  github_review_journal_queue_plan(input: number, length: number, out: number, outLength: number): number
  github_review_journal_update_plan(input: number, length: number, out: number, outLength: number): number
  github_review_journal_finish_plan(input: number, length: number, out: number, outLength: number): number
  github_review_journal_retire_plan(input: number, length: number, out: number, outLength: number): number
}
