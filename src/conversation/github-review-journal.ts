import { newTurn, turnDigest, type TurnRecord } from "../turns"
import type { ConversationStore } from "../state"
import { githubReviewOccurrenceIdentity, type GitHubReviewEvent, type GitHubReviewRule } from "../github-review-trigger"
import type { GitHubReviewReportOutcome, GitHubReviewReportSource } from "../github-review-report"
import type { HoldPricing } from "../spend-catalog"
import type { GitHubReviewProviderConfig } from "./github-review-accounting"
import { githubReviewJournalBackend as backend } from "../blood/api-github-review-journal"

const CONSTANTS = backend.githubReviewJournalConstants()
const JOURNAL = CONSTANTS.journalKey
const OCCURRENCE_PREFIX = CONSTANTS.occurrencePrefix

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
  return backend.githubReviewJournalSameScope(left ?? null, right ?? null)
}

interface JournalOptions {
  storage: DurableObjectStorage
  store: Pick<ConversationStore, "beginTurn" | "transitionTurn" | "appendEvent">
  schedule(at: number): Promise<void>
  now(): number
}

async function readJournal(storage: Pick<DurableObjectStorage, "get">): Promise<ReviewJournalRecord> {
  return await storage.get<ReviewJournalRecord>(JOURNAL) ?? backend.githubReviewJournalDefault<ReviewJournalRecord>()
}

/** The run and its long-lived occurrence marker share the transaction that arms Lifecycle. */
export class GitHubReviewJournal {
  constructor(private readonly options: JournalOptions) {}

  async get(): Promise<ReviewJournalRecord> { return readJournal(this.options.storage) }

  async save(expectedRevision: number | null, next: ReviewSettings): Promise<boolean> {
    return this.options.storage.transaction(async (txn) => {
      const journal = await readJournal(txn)
      const plan = backend.githubReviewJournalSavePlan<ReviewJournalRecord>({
        journal, expectedRevision, next,
      })
      if (!plan.save) return false
      await txn.put(JOURNAL, plan.journal)
      return true
    })
  }

  async nextWake(): Promise<number | undefined> {
    const journal = await this.get()
    if (!backend.githubReviewJournalNextWakeNeeded(journal)) return undefined
    return this.options.now()
  }

  async deliver(delivery: ReviewDelivery, scope: ReviewScope): Promise<"ack" | "busy"> {
    const occurrence = githubReviewOccurrenceIdentity(delivery.ruleID, delivery.event.repositoryID, delivery.event.pullNumber, delivery.event.headSHA)
    const digest = await turnDigest({ text: occurrence, delivery: "queue" })
    return this.options.storage.transaction((txn) => this.enqueue(txn, delivery, scope, digest))
  }

  private async enqueue(txn: DurableObjectTransaction, delivery: ReviewDelivery, scope: ReviewScope, digest: string): Promise<"ack" | "busy"> {
    const journal = await readJournal(txn)
    const rule = journal.rule
    if (!backend.githubReviewJournalRuleOwnsDelivery(rule, delivery, scope)) return "ack"
    const occurrence = await txn.get(OCCURRENCE_PREFIX + digest)
    const decision = backend.githubReviewJournalEnqueueDecision({
      journal, delivery, occurrence: occurrence ?? null,
    })
    if (decision.action === "ack") return "ack"
    if (decision.action === "busy") return "busy"
    if (decision.action === "skip") {
      const runID = crypto.randomUUID()
      const at = this.options.now()
      const receipt = backend.githubReviewJournalSeedReceipt<ReviewReceipt>({
        rule, delivery, runID, at,
      })
      const plan = backend.githubReviewJournalRecordSkipPlan<ReviewJournalRecord>({
        journal, receipt, reason: decision.reason,
      })
      if (plan.changed) await txn.put(JOURNAL, plan.journal)
      return "ack"
    }
    const acceptedAt = this.options.now()
    const turn = newTurn({ state: "queued", delivery: "queue", digest, acceptedAt })
    const at = this.options.now()
    const plan = backend.githubReviewJournalQueuePlan<ReviewJournalRecord, TurnRecord>({
      journal, delivery, digest, turn, at,
    })
    await this.options.store.beginTurn(plan.beginTurn)
    await txn.put(JOURNAL, plan.journal)
    await txn.put(plan.occurrenceKey, plan.runID)
    if (plan.signal) await this.options.schedule(this.options.now())
    return "ack"
  }

  async head(): Promise<PendingReview | undefined> {
    const journal = await this.get()
    return backend.githubReviewJournalHead<PendingReview>(journal)
  }

  async hasUnresolved(): Promise<boolean> {
    const journal = await this.get()
    return backend.githubReviewJournalHasUnresolved(journal)
  }

  async update(runID: string, patch: Partial<Pick<PendingReview, "phase" | "reservation" | "finish">>, receipt?: Partial<ReviewReceipt>): Promise<PendingReview> {
    return this.options.storage.transaction(async (txn) => {
      const journal = await readJournal(txn)
      const plan = backend.githubReviewJournalUpdatePlan<
        ReviewJournalRecord,
        { turnID: string; state: "running"; githubReview: { held: boolean } },
        PendingReview
      >({ journal, runID, patch: patch ?? null, receipt: receipt ?? null })
      if (plan.action === "error") throw new Error(plan.error)
      await txn.put(JOURNAL, plan.journal)
      if (plan.transition) {
        await this.options.store.transitionTurn(plan.transition.turnID, {
          state: plan.transition.state,
          startedAt: this.options.now(),
          githubReview: plan.transition.githubReview,
        })
      }
      return plan.next
    })
  }

  async finish(runID: string, status: "completed" | "skipped" | "blocked" | "unconfirmed", reason?: string, report?: string): Promise<void> {
    await this.options.storage.transaction(async (txn) => {
      const journal = await readJournal(txn)
      const plan = backend.githubReviewJournalFinishPlan<
        ReviewJournalRecord,
        { turnID: string; state: "completed" | "unknown" | "failed"; githubReview: { held: boolean } },
        { type: "assistant"; text: string; turnID: string }
      >({
        journal, runID, status, reason: reason ?? null, report: report ?? null,
      })
      if (!plan.changed) return
      await txn.put(JOURNAL, plan.journal)
      await this.options.store.transitionTurn(plan.transition.turnID, {
        state: plan.transition.state,
        finishedAt: this.options.now(),
        githubReview: plan.transition.githubReview,
      })
      if (plan.append) await this.options.store.appendEvent(plan.append)
    })
  }

  async retireIfIdle(): Promise<boolean> {
    return this.options.storage.transaction(async (txn) => {
      const journal = await readJournal(txn)
      const plan = backend.githubReviewJournalRetirePlan<
        ReviewJournalRecord,
        { turnID: string; state: "cancelled"; githubReview: { held: boolean } }
      >(journal)
      if (plan.action === "return") return plan.result
      await this.cancelRetired(plan.transitions, 0)
      await txn.put(JOURNAL, plan.journal)
      return true
    })
  }

  private async cancelRetired(
    transitions: readonly { turnID: string; state: "cancelled"; githubReview: { held: boolean } }[],
    index: number,
  ): Promise<void> {
    const transition = transitions[index]
    if (!transition) return
    await this.options.store.transitionTurn(transition.turnID, {
      state: transition.state,
      finishedAt: this.options.now(),
      githubReview: transition.githubReview,
    })
    await this.cancelRetired(transitions, index + 1)
  }
}