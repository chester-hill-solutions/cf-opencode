import { newTurn, turnDigest } from "../turns"
import type { ConversationStore } from "../state"
import { githubReviewOccurrenceIdentity, matchGitHubReview, type GitHubReviewEvent, type GitHubReviewRule } from "../github-review-trigger"
import type { GitHubReviewReportOutcome, GitHubReviewReportSource } from "../github-review-report"
import type { GitHubReviewProviderConfig } from "./github-review-accounting"
import type { HoldPricing } from "../spend-catalog"

const JOURNAL = "githubReviewJournal"
const QUEUE_LIMIT = 25
const RECEIPT_LIMIT = 80
const OCCURRENCE_PREFIX = "githubReviewOccurrence:"

export interface ReviewScope { profileID: string; bindingID: string; repository: string }
export interface ReviewSettings extends GitHubReviewRule {
  ruleID: string
  revision: number
  enabled: boolean
  task: string
  scope: ReviewScope
}

interface ReviewReservation {
  config: GitHubReviewProviderConfig
  costUSD: number
  pricing?: HoldPricing
  date?: string
  dispatchedDate?: string
}

export interface ReviewReceipt {
  runID: string
  ruleID: string
  ruleRevision: number
  deliveryID: string
  repository: string
  pullNumber: number
  headSHA: string
  at: number
  status: "queued" | "running" | "settling" | "completed" | "skipped" | "blocked" | "unconfirmed"
  turnID?: string
  reason?: string
  source?: GitHubReviewReportSource
  reservation?: { id: string; date?: string }
}

export interface PendingReview {
  runID: string
  rule: ReviewSettings
  event: GitHubReviewEvent
  receipt: ReviewReceipt & { turnID: string }
  phase: "queued" | "reserving" | "dispatching" | "settling"
  reservation?: ReviewReservation
  finish?: { outcome: GitHubReviewReportOutcome; reason?: string }
}

interface ReviewJournalRecord {
  rule: ReviewSettings | null
  pending: PendingReview[]
  recent: ReviewReceipt[]
  unconfirmed?: ReviewReceipt
}

export interface ReviewDelivery { ruleID: string; deliveryID: string; event: GitHubReviewEvent }

export function sameReviewScope(left: ReviewScope | undefined, right: ReviewScope | undefined): boolean {
  return Boolean(left && right && left.profileID === right.profileID && left.bindingID === right.bindingID && left.repository === right.repository)
}

interface JournalOptions {
  storage: DurableObjectStorage
  store: Pick<ConversationStore, "beginTurn" | "transitionTurn" | "appendEvent">
  schedule(at: number): Promise<void>
  now(): number
}

async function readJournal(storage: Pick<DurableObjectStorage, "get">): Promise<ReviewJournalRecord> {
  return await storage.get<ReviewJournalRecord>(JOURNAL) ?? { rule: null, pending: [], recent: [] }
}

function prependReceipt(journal: ReviewJournalRecord, receipt: ReviewReceipt) {
  journal.recent = [receipt, ...journal.recent].slice(0, RECEIPT_LIMIT)
}

function seedReceipt(rule: ReviewSettings, delivery: ReviewDelivery, runID: string, at: number): ReviewReceipt {
  const { repository, headSHA, pullNumber } = delivery.event
  return { runID, ruleID: rule.ruleID, ruleRevision: rule.revision, deliveryID: delivery.deliveryID, repository, headSHA, pullNumber, at, status: "queued" }
}

function ruleOwnsDelivery(rule: ReviewSettings | null, delivery: ReviewDelivery, scope: ReviewScope): rule is ReviewSettings {
  return Boolean(rule && rule.ruleID === delivery.ruleID && sameReviewScope(scope, rule.scope) &&
    rule.repositoryID === delivery.event.repositoryID && rule.repository === delivery.event.repository)
}

/** The run and its long-lived occurrence marker share the transaction that arms Lifecycle. */
export class GitHubReviewJournal {
  constructor(private readonly options: JournalOptions) {}

  async get(): Promise<ReviewJournalRecord> { return readJournal(this.options.storage) }

  async save(expectedRevision: number | null, next: ReviewSettings): Promise<boolean> {
    return this.options.storage.transaction(async (txn) => {
      const journal = await readJournal(txn)
      if ((journal.rule?.revision ?? null) !== expectedRevision) return false
      journal.rule = next
      await txn.put(JOURNAL, journal)
      return true
    })
  }

  async nextWake(): Promise<number | undefined> {
    const { pending, unconfirmed } = await this.get()
    return !unconfirmed && pending.length ? this.options.now() : undefined
  }

  async deliver(delivery: ReviewDelivery, scope: ReviewScope): Promise<"ack" | "busy"> {
    const occurrence = githubReviewOccurrenceIdentity(delivery.ruleID, delivery.event.repositoryID, delivery.event.pullNumber, delivery.event.headSHA)
    const digest = await turnDigest({ text: occurrence, delivery: "queue" })
    return this.options.storage.transaction((txn) => this.enqueue(txn, delivery, scope, digest))
  }

  private async enqueue(txn: DurableObjectTransaction, delivery: ReviewDelivery, scope: ReviewScope, digest: string): Promise<"ack" | "busy"> {
    const journal = await readJournal(txn)
    const rule = journal.rule
    if (!ruleOwnsDelivery(rule, delivery, scope)) return "ack"
    if (await txn.get(OCCURRENCE_PREFIX + digest)) return "ack"
    const match = matchGitHubReview(rule, delivery.event)
    if (!rule.enabled || !match.matched) {
      const receipt = seedReceipt(rule, delivery, crypto.randomUUID(), this.options.now())
      await this.recordSkip(txn, journal, receipt, !rule.enabled ? "paused" : match.reason)
      return "ack"
    }
    if (journal.pending.length >= QUEUE_LIMIT) return "busy"
    const turn = newTurn({ state: "queued", delivery: "queue", digest, acceptedAt: this.options.now() })
    const runID = `review_${digest}`
    const receipt = { ...seedReceipt(rule, delivery, runID, this.options.now()), turnID: turn.id }
    await this.options.store.beginTurn({ ...turn, githubReview: { held: false } })
    journal.pending.push({ runID, rule, event: delivery.event, receipt, phase: "queued" })
    await txn.put(JOURNAL, journal)
    await txn.put(OCCURRENCE_PREFIX + digest, runID)
    if (!journal.unconfirmed) await this.options.schedule(this.options.now())
    return "ack"
  }

  private async recordSkip(txn: DurableObjectTransaction, journal: ReviewJournalRecord, receipt: ReviewReceipt, reason: string) {
    if (journal.recent.some((run) => run.ruleID === receipt.ruleID && run.deliveryID === receipt.deliveryID)) return
    prependReceipt(journal, { ...receipt, status: "skipped", reason })
    await txn.put(JOURNAL, journal)
  }

  async head(): Promise<PendingReview | undefined> {
    const journal = await this.get()
    return journal.unconfirmed ? undefined : journal.pending[0]
  }

  async hasUnresolved(): Promise<boolean> {
    const journal = await this.get()
    return Boolean(journal.unconfirmed || journal.pending.some((run) => run.phase !== "queued"))
  }

  async update(runID: string, patch: Partial<Pick<PendingReview, "phase" | "reservation" | "finish">>, receipt?: Partial<ReviewReceipt>): Promise<PendingReview> {
    return this.options.storage.transaction(async (txn) => {
      const journal = await readJournal(txn)
      const run = journal.pending[0]
      if (run?.runID !== runID) throw new Error("GitHub review ownership changed")
      const next = { ...run, ...patch, receipt: { ...run.receipt, ...receipt, turnID: run.receipt.turnID } }
      journal.pending[0] = next
      await txn.put(JOURNAL, journal)
      if (receipt?.status === "running") {
        await this.options.store.transitionTurn(run.receipt.turnID, { state: "running", startedAt: this.options.now(), githubReview: { held: true } })
      }
      return next
    })
  }

  async finish(runID: string, status: "completed" | "skipped" | "blocked" | "unconfirmed", reason?: string, report?: string): Promise<void> {
    await this.options.storage.transaction(async (txn) => {
      const journal = await readJournal(txn)
      const run = journal.pending[0]
      if (run?.runID !== runID) return
      const receipt: ReviewReceipt = { ...run.receipt, status, ...(reason ? { reason } : {}) }
      if (status === "unconfirmed") journal.unconfirmed = receipt
      prependReceipt(journal, receipt)
      journal.pending.shift()
      await txn.put(JOURNAL, journal)
      await this.options.store.transitionTurn(run.receipt.turnID, {
        state: status === "completed" ? "completed" : status === "unconfirmed" ? "unknown" : "failed",
        finishedAt: this.options.now(), githubReview: { held: false },
      })
      if (report) await this.options.store.appendEvent({ type: "assistant", text: report, turnID: run.receipt.turnID })
    })
  }

  async retireIfIdle(): Promise<boolean> {
    return this.options.storage.transaction(async (txn) => {
      const journal = await readJournal(txn)
      if (journal.unconfirmed || journal.pending.some((run) => run.phase !== "queued")) return false
      const rule = journal.rule
      if (!rule) return true
      journal.rule = { ...rule, enabled: false, revision: rule.revision + 1 }
      await this.retireQueued(journal, journal.pending)
      journal.pending = []
      await txn.put(JOURNAL, journal)
      return true
    })
  }

  private async retireQueued(journal: ReviewJournalRecord, pending: PendingReview[]): Promise<void> {
    const [run, ...remaining] = pending
    if (!run) return
    const now = this.options.now()
    prependReceipt(journal, { ...run.receipt, status: "skipped", reason: "workspace_retired" })
    await this.options.store.transitionTurn(run.receipt.turnID, { state: "cancelled", finishedAt: now, githubReview: { held: false } })
    return this.retireQueued(journal, remaining)
  }
}
