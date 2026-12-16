import {
  archiveManual, bounded, clearManualHistory, liveReceipts, manualReceipt, ManualHistoryUnavailable,
  publicRun, RECEIPT_LIMIT, rememberManualScope, scopeDigest, type ManualReceipt,
} from "./automation-receipts"
import { clearWebhookHistory, processWebhook, isWebhookRoute } from "./webhook-delivery"
export { verifiedAutomationScope } from "./webhook-delivery"
import type { SavedHook } from "./webhook-settings"
import { saveSchema, savedRule, previewRuns, previewSchema } from "../automation-timing"
import { z } from "zod"
import { pinAutomationSource } from "../automation-index"
import type { Env } from "../env"
import { isTerminalTurn, newTurn, publicTurn, reconcileLostQueueTurn, turnDigest,
  type TurnRecord, type TurnState } from "../turns"
import { occurrenceCursor, parseDailyScheduleRule, planDailySchedule, type DailyScheduleRule } from "../automation-schedule"
import type { AutomationQueueOwner, AutomationScope, ConversationState } from "../conversation-state"
import type { QueueAdmissionOutcome } from "./admissions"
import { AUTOMATION_RUN_LOOKUP_PATH, type AutomationRun, type AutomationStatus } from "../workspace-automation"
import { GITHUB_REVIEW_PREVIEW_PATH } from "../github-review-preview-contract"
import { githubReviewPreview } from "../github-review-preview"
import type { WorkspaceRepositoryBinding } from "../workspace-repository"
import { readWorkspaceRemoteHead } from "../workspace-publication"
import type { WorkspaceProfile } from "../workspace-profile"
import { resolveSlackDestination, verifySlackRoot, type SlackDestinationBindings } from "../slack-automation-destination"
import { SLACK_DESTINATION_VERIFY_PATH, slackDestinationExpectation, type SlackAutomationDestination, type SlackDestinationExpectation } from "../slack-automation-destination-contract"
import { readBoundedJsonResponse } from "../http-json"
import { formatAutomationSlackDelivery } from "../automation-delivery"
import { workTurnPath } from "../work-turn-link"

const STORAGE_KEY = "conversationAutomation"
const REMOVED_RULE = "removedAutomationRule"

export type { AutomationQueueOwner, AutomationScope } from "../conversation-state"

export interface AutomationWakeFence {
  automationRuleID: string
  automationRevision: number
}

export type AutomationBlock = "budget_denied" | "scope_changed" | "repository_unavailable" | "session_unavailable"

export interface RunReceipt extends AutomationRun {
  requestID?: string
  scopeDigest?: string
  deliveryText?: string
  deliveryAttempts?: number
}

export interface StoredAutomation {
  webhook?: SavedHook
  rule: DailyScheduleRule
  scope: AutomationScope
  processedThrough?: string
  slackDestination?: SlackAutomationDestination
  runs: RunReceipt[]
}

export interface AutomationOptions {
  env?: Pick<Env, "TENANCY" | "VAULT_MASTER_KEY">
  storage: DurableObjectStorage
  withLock: <T>(task: () => Promise<T>) => Promise<T>
  scope: () => Promise<AutomationScope | null>
  review: {
    binding: () => Promise<WorkspaceRepositoryBinding | undefined>
    token: (repository: string) => Promise<string | undefined>
  }
  slackDestination?: () => SlackDestinationBindings
  postSlack?: (channelID: string, rootTs: string, text: string) => Promise<void>
  scheduleDelivery?: (at: number) => Promise<void>
  turnOutcome?: (turnID: string) => Promise<"terminal" | "active" | "missing">
  turnStates?: () => Promise<ReadonlyMap<string, TurnState>>
  conversationKey?: string
  pinSource?: () => Promise<void>
  enqueueOwned: (text: string, turn: TurnRecord, automation: AutomationQueueOwner) => Promise<QueueAdmissionOutcome>
  queuedRunIDs?: () => Promise<readonly string[]>
  schedule: (at: number, fence: AutomationWakeFence) => Promise<void>
  cancel: () => Promise<void>
  now?: () => number
}

const uuidSchema = z.string().uuid()
const ruleFence = z.strictObject({ expectedRuleID: uuidSchema, expectedRevision: z.number().int().positive() })
const runSchema = z.union([ruleFence.extend({ requestID: uuidSchema }), z.strictObject({ requestID: uuidSchema })])
// Omit the required admission key so older servers cannot turn a lookup into a run.
const manualLookupSchema = ruleFence.extend({ lookupRequestID: uuidSchema })
type RuleFence = z.infer<typeof ruleFence>

function matchesRule(rule: DailyScheduleRule, expected: RuleFence) {
  return rule.ruleID === expected.expectedRuleID && rule.revision === expected.expectedRevision
}

function staleSchedule(rule: DailyScheduleRule | undefined, input: z.infer<typeof saveSchema>) {
  if (rule?.schemaVersion === 2 && (input.cron === undefined || input.scheduleEnabled === undefined)) return true
  return input.expectedRuleID !== undefined && input.expectedRuleID !== (rule?.ruleID ?? null)
}

function staleRule(error = "The automation changed. Refresh before trying again.") {
  return response({ error, code: "AUTOMATION_RULE_STALE" }, 409)
}
export function isAutomationControl(method: string, path: string): boolean {
  return path === AUTOMATION_RUN_LOOKUP_PATH || isWebhookRoute(path) || (method === "GET" && (path === "/workspace/automation" || path === "/workspace/automation/index")) ||
    path === "/workspace/automation/preview" || path === GITHUB_REVIEW_PREVIEW_PATH || path === SLACK_DESTINATION_VERIFY_PATH
}

function response(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { "cache-control": "no-store" } })
}

export function sameAutomationScope(left: AutomationScope | null | undefined, right: AutomationScope | null | undefined): boolean {
  return Boolean(left && right && left.profileID === right.profileID && left.bindingID === right.bindingID)
}

/** Work automations use an active persistent workspace's own delivery target. */
export function workAutomationScope(profile: WorkspaceProfile, state: ConversationState, onboarding: boolean): AutomationScope | null {
  if (profile.status !== "active" || profile.retention !== "persistent" || onboarding) return null
  if (state.slack || state.slackEngaged || state.transport === "slack") return null
  return { profileID: profile.profileID, bindingID: state.workspaceRepository?.bindingID ?? null }
}

export async function verifyDailyAutomation(owner: AutomationQueueOwner, options: {
  scope(): Promise<AutomationScope | null>
  binding(): Promise<WorkspaceRepositoryBinding | undefined>
  token: (repository: string) => Promise<string | undefined>
}): Promise<"scope_changed" | "repository_unavailable" | null> {
  if (!sameAutomationScope(await options.scope(), owner.scope)) return "scope_changed"
  if (owner.scope.bindingID === null) return null
  const binding = await options.binding()
  if (!binding || binding.bindingID !== owner.scope.bindingID) return "scope_changed"
  try {
    const head = await readWorkspaceRemoteHead({ repository: binding.repository, branch: binding.baseBranch, token: await options.token(binding.repository) })
    return head === null ? "repository_unavailable" : null
  } catch { return "repository_unavailable" }
}

function blockPending(run: RunReceipt): RunReceipt {
  return run.slackDelivery === "pending" ? { ...run, slackDelivery: "blocked", slackDeliveryReason: "scope_changed" } : run
}

function nextOccurrence(stored: StoredAutomation, now: number): AutomationStatus["nextRun"] {
  if (!stored.rule.enabled) return null
  const plan = planDailySchedule(stored.rule, { now, processedThrough: stored.processedThrough })
  return plan.due ?? (plan.next ? { ...plan.next, disposition: "scheduled" } : null)
}

function projectedTurnStates(state: ConversationState): ReadonlyMap<string, TurnState> {
  const completion = state.turnCompletion
  return new Map((state.turns ?? []).map((turn) => [turn.id, publicTurn(reconcileLostQueueTurn(state, turn), {
    activeReservationID: state.budgetReservation?.reservationID,
    ...(completion?.turnID === turn.id ? { completion: { at: completion.at, outcome: completion.outcome } } : {}),
  }).state]))
}

function deliveryFull(stored: StoredAutomation) {
  return !!stored.slackDestination && stored.runs.filter(item => item.slackDelivery === "pending").length >= RECEIPT_LIMIT
}

function pendingDelivery(run: RunReceipt, stored: StoredAutomation): RunReceipt {
  return stored.slackDestination ? { ...run, slackDelivery: "pending" } : run
}

function fence(rule: DailyScheduleRule): AutomationWakeFence {
  return { automationRuleID: rule.ruleID, automationRevision: rule.revision }
}

function admissionReason(outcome: QueueAdmissionOutcome): string | undefined {
  switch (outcome.kind) {
    case "enqueued":
    case "replayed": return undefined
    case "queue_full": return "queue_full"
    case "admission_in_progress": return "admission_in_progress"
    case "unavailable": return "unavailable"
    case "conflict": return "idempotency_conflict"
    case "expired": return "idempotency_expired"
  }
}

function receiptForAdmission(input: {
  outcome: QueueAdmissionOutcome
  turn: TurnRecord
  runID: string
  requestID?: string
  trigger: RunReceipt["trigger"]
  rule: DailyScheduleRule
  localDate: string | null
  dueAt: number | null
  at: number
}): RunReceipt {
  const reason = admissionReason(input.outcome)
  if (reason) return {
    runID: input.runID, ...(input.requestID ? { requestID: input.requestID } : {}), trigger: input.trigger,
    ruleID: input.rule.ruleID, ruleRevision: input.rule.revision, localDate: input.localDate,
    dueAt: input.dueAt, status: "blocked", reason, at: input.at,
  }
  const turnID = input.outcome.kind === "enqueued" || input.outcome.kind === "replayed"
    ? input.outcome.turn?.id ?? (input.outcome.kind === "replayed" ? input.outcome.turn.id : input.turn.id)
    : input.turn.id
  return {
    runID: input.runID, ...(input.requestID ? { requestID: input.requestID } : {}), trigger: input.trigger,
    ruleID: input.rule.ruleID, ruleRevision: input.rule.revision, localDate: input.localDate,
    dueAt: input.dueAt, status: "queued", turnID, at: input.at,
  }
}

function matchesDestinationFence(
  input: SlackDestinationExpectation, scope: AutomationScope | null, stored: StoredAutomation | undefined, url: string,
) {
  return sameAutomationScope(scope, { profileID: input.expectedProfileID, bindingID: input.expectedBindingID }) &&
    (!stored || sameAutomationScope(scope, stored.scope)) && (stored?.rule.ruleID ?? null) === input.expectedRuleID &&
    (stored?.rule.revision ?? null) === input.expectedRevision && url === input.expectedDestinationURL
}

export class ConversationAutomations {
  private delivering = false
  private sourcePinned = false
  constructor(private readonly options: AutomationOptions) {}

  async fetch(request: Request): Promise<Response> {
    try { return await this.route(request) }
    catch (error) {
      if (!(error instanceof ManualHistoryUnavailable)) throw error
      return response({ error: "Could not verify manual run history. Retry the same request.", code: "AUTOMATION_HISTORY_UNAVAILABLE" }, 503)
    }
  }

  private async route(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname
    if (isWebhookRoute(path)) return processWebhook({
      storage: this.options.storage, storageKey: STORAGE_KEY, env: this.options.env, key: this.options.conversationKey,
      scope: this.options.scope, matches: sameAutomationScope, withLock: this.options.withLock,
      accept: (stored, task, id) => this.explicitReceipt(stored, id, "webhook", task),
      bounded: (txn, runs, scope) => bounded(txn, runs, scope, this.options),
    }, request)
    if (path === "/workspace/automation/index") return request.method === "GET" ? this.indexSummary() : new Response(null, { status: 405 })
    if (path === "/workspace/automation/preview") return this.preview(request)
    if (path === GITHUB_REVIEW_PREVIEW_PATH) return this.previewReview(request)
    if (path === SLACK_DESTINATION_VERIFY_PATH) return this.verifyDestination(request)
    if (path === AUTOMATION_RUN_LOOKUP_PATH) return this.manualLookupRequest(request)
    if (path === "/workspace/automation/run") return this.manualRunRequest(request)
    if (path !== "/workspace/automation") return new Response("not found", { status: 404 })
    return this.action(request)
  }

  private action(request: Request) {
    if (request.method === "GET") return this.read()
    if (request.method === "DELETE") return this.remove(request)
    return this.saveRequest(request)
  }

  private async saveRequest(request: Request) {
    if (request.method !== "PUT") return new Response("method not allowed", { status: 405, headers: { allow: "GET, PUT, DELETE" } })
    const input = saveSchema.safeParse(await request.json().catch(() => null))
    if (!input.success) return response({ error: "Invalid automation settings." }, 400)
    return this.options.withLock(() => this.save(input.data))
  }

  private async manualRunRequest(request: Request): Promise<Response> {
    if (request.method !== "POST") return new Response("method not allowed", { status: 405, headers: { allow: "POST" } })
    const input = runSchema.safeParse(await request.json().catch(() => null))
    if (!input.success) return response({ error: "A UUID requestID is required." }, 400)
    const data = input.data
    return this.options.withLock(() => this.runNow(data.requestID, "expectedRuleID" in data ? data : undefined))
  }

  private async manualLookupRequest(request: Request): Promise<Response> {
    if (request.method !== "POST") return new Response("method not allowed", { status: 405, headers: { allow: "POST" } })
    const raw = await readBoundedJsonResponse(new Response(request.body), 1024, 5000).catch(() => null)
    const input = manualLookupSchema.safeParse(raw)
    if (!input.success) return response({ error: "Choose the original run and schedule revision." }, 400)
    return this.lookupManual(input.data.lookupRequestID, input.data)
  }

  private async remove(request: Request) {
    const input = ruleFence.safeParse(await readBoundedJsonResponse(new Response(request.body), 1024, 5000).catch(() => null))
    if (!input.success) return response({ error: "Choose the current schedule and revision." }, 400)
    return this.options.withLock(async () => {
      const stored = await this.deliveryState()
      if (!stored || !matchesRule(stored.rule, input.data)) return staleRule()
      const busy = await liveReceipts(stored.runs, this.options)
      if (busy.length) return response({ error: "Wait for pending runs and deliveries before removing the automation." }, 409)
      await this.clear(true)
      return response({ ok: true })
    })
  }

  private previewReview(request: Request): Promise<Response> {
    const { token, binding } = this.options.review
    return githubReviewPreview(request, { token, binding: async () => {
      const scope = await this.options.scope()
      if (!scope?.bindingID) return undefined
      const current = await binding()
      return current?.bindingID === scope.bindingID ? current : undefined
    } })
  }

  private async preview(request: Request): Promise<Response> {
    if (request.method !== "POST") return new Response("method not allowed", { status: 405, headers: { allow: "POST" } })
    const input = previewSchema.safeParse(await request.json().catch(() => null))
    if (!input.success) return response({ error: "Choose at least one day, a local time and an IANA time zone." }, 400)
    const stored = await this.options.storage.get<StoredAutomation>(STORAGE_KEY)
    const now = this.now()
    try {
      return response(previewRuns(input.data, now, stored?.processedThrough))
    } catch {
      return response({ error: "Check the cron expression and time zone. Choose a time that can occur." }, 400)
    }
  }

  async automatic(wake: Partial<AutomationWakeFence>): Promise<undefined> {
    return this.options.withLock(async () => {
      // Publish the queue entry, receipt, processed date, and next wake together.
      await this.options.storage.transaction((txn) => this.processWake(txn, wake))
      // A very old schedule may predate every surviving registry row.
      await this.repairSource().catch(() => undefined)
      return undefined
    })
  }

  async nextWake(): Promise<({ at: number } & AutomationWakeFence) | undefined> {
    const stored = await this.options.storage.get<StoredAutomation>(STORAGE_KEY)
    if (!stored?.rule.enabled) return undefined
    const plan = planDailySchedule(stored.rule, { now: this.now(), processedThrough: stored.processedThrough })
    const at = plan.due?.dueAt ?? plan.next?.dueAt
    return at === undefined ? undefined : { at, ...fence(stored.rule) }
  }

  async clear(removed = false): Promise<void> {
    await this.options.storage.transaction(async (txn) => {
      if (removed) {
        const previous = await txn.get<StoredAutomation>(STORAGE_KEY)
        if (previous) await archiveManual(txn, previous.runs)
        // A replacement starts at revision 1. Require its exact rule identity.
        await txn.put(REMOVED_RULE, true)
      } else {
        await clearManualHistory(txn)
        await clearWebhookHistory(txn)
        await txn.delete(REMOVED_RULE)
      }
      await txn.delete(STORAGE_KEY)
      await this.options.cancel()
    })
  }

  async markBlockedOwned(runID: string, reason: AutomationBlock): Promise<void> {
    const stored = await this.options.storage.get<StoredAutomation>(STORAGE_KEY)
    if (!stored) return
    const index = stored.runs.findIndex((run) => run.runID === runID)
    if (index < 0) return
    const current = stored.runs[index]
    if (!current) return
    if (current.status !== "queued") return
    // A later opt-in cannot authorize a notice for an earlier run.
    stored.runs[index] = { ...current, status: "blocked", reason }
    await this.options.storage.put(STORAGE_KEY, stored)
    if (current.slackDelivery === "pending") await this.options.scheduleDelivery?.(this.now())
  }

  /** Settlement hook: retain the public reply for the receipt's one Slack notice. */
  async noteTurnSettled(turnID: string | undefined, text: string): Promise<void> {
    if (!turnID || !text) return
    const updated = await this.updateRunWhere(
      (run) => run.turnID === turnID && run.slackDelivery === "pending" && !run.deliveryText,
      (run) => ({ ...run, deliveryText: text.slice(0, 12000) }),
    )
    if (updated) await this.options.scheduleDelivery?.(this.now())
  }

  /** One serialized receipt update; the mutate callback returning undefined leaves the receipt unchanged. */
  private async updateRunWhere(
    matches: (run: RunReceipt) => boolean,
    mutate: (run: RunReceipt) => RunReceipt | undefined,
  ): Promise<boolean> {
    let updated = false
    await this.options.storage.transaction(async (txn) => {
      const stored = await txn.get<StoredAutomation>(STORAGE_KEY)
      const index = stored?.runs.findIndex(matches) ?? -1
      if (!stored || index < 0) return
      const current = stored.runs[index]
      if (!current) return
      const next = mutate(current)
      if (!next) return
      stored.runs[index] = next
      await txn.put(STORAGE_KEY, stored)
      updated = true
    })
    return updated
  }

  async nextDeliveryAt(): Promise<number | undefined> {
    const stored = await this.options.storage.get<StoredAutomation>(STORAGE_KEY)
    return stored?.runs.some((run) => run.slackDelivery === "pending") ? this.now() : undefined
  }

  /** Older saves could remove the destination while leaving undeliverable notices pending. */
  private deliveryState() {
    return this.options.storage.transaction(async txn => {
      const stored = await txn.get<StoredAutomation>(STORAGE_KEY)
      if (stored && !stored.slackDestination && stored.runs.some(run => run.slackDelivery === "pending")) {
        stored.runs = stored.runs.map(blockPending)
        await txn.put(STORAGE_KEY, stored)
      }
      return stored
    })
  }

  /** Post each pending receipt once; re-verifies the destination before posting. */
  async deliverPending(): Promise<void> {
    if (this.delivering || !this.options.postSlack) return
    this.delivering = true
    try {
      const stored = await this.deliveryState()
      if (!stored?.slackDestination) return
      const verified = new Map<string, boolean>()
      let chain = Promise.resolve()
      for (const run of stored.runs.filter((item) => item.slackDelivery === "pending")) {
        chain = chain.then(() => this.deliverRun(stored, run, verified))
      }
      await chain
    } finally { this.delivering = false }
  }

  private async deliverRun(stored: StoredAutomation, run: RunReceipt, verified: Map<string, boolean>): Promise<void> {
    const ready = await this.deliveryTextIfReady(run)
    const post = this.options.postSlack
    const destination = stored.slackDestination
    if (!ready.ready || !post || !destination) return
    const verdict = await this.destinationVerdict(stored, destination, verified)
    if (verdict !== "ok") { await this.markDelivery(run.runID, "blocked", verdict); return }
    // Verification may have raced an opt-out, including a subsequent opt-in.
    const latest = await this.options.storage.get<StoredAutomation>(STORAGE_KEY)
    if (!latest?.runs.some(item => item.runID === run.runID && item.slackDelivery === "pending")) return
    try {
      await post(destination.channelID, destination.rootTs, formatAutomationSlackDelivery(run, ready.text))
      await this.markDelivery(run.runID, "delivered")
    } catch {
      await this.recordDeliveryFailure(run.runID)
    }
  }

  private async deliveryTextIfReady(run: RunReceipt): Promise<{ ready: true; text?: string } | { ready: false }> {
    if (run.status !== "queued" || run.deliveryText) return { ready: true, text: run.deliveryText }
    const outcome = run.turnID ? await this.options.turnOutcome?.(run.turnID) : "missing"
    if (outcome === "active" || (outcome === undefined && run.turnID)) {
      await this.options.scheduleDelivery?.(this.now() + 30000)
      return { ready: false }
    }
    return { ready: true }
  }

  private async destinationVerdict(
    stored: StoredAutomation, destination: SlackAutomationDestination, verified: Map<string, boolean>,
  ): Promise<"ok" | "scope_changed" | "slack_unverified"> {
    const current = await this.options.storage.get<StoredAutomation>(STORAGE_KEY)
    if (current?.slackDestination?.url !== destination.url) return "scope_changed"
    const scope = await this.options.scope()
    const configured = resolveSlackDestination(this.options.slackDestination?.(), scope)
    if (!configured || configured.view.url !== destination.url || !sameAutomationScope(scope, stored.scope)) return "scope_changed"
    let ok = verified.get(destination.url)
    if (ok === undefined) {
      ok = await verifySlackRoot(configured.target, configured.token, configured.botUserID, new AbortController().signal).catch(() => false)
      verified.set(destination.url, ok)
    }
    return ok ? "ok" : "slack_unverified"
  }

  private async markDelivery(runID: string, slackDelivery: "delivered" | "blocked", reason?: string): Promise<void> {
    await this.updateRunWhere(
      (run) => run.runID === runID && run.slackDelivery === "pending",
      (run) => ({ ...run, slackDelivery, ...(reason ? { slackDeliveryReason: reason } : {}) }),
    )
  }

  private async recordDeliveryFailure(runID: string): Promise<void> {
    let exhausted = false
    const updated = await this.updateRunWhere(
      (run) => run.runID === runID && run.slackDelivery === "pending",
      (run) => {
        const attempts = (run.deliveryAttempts ?? 0) + 1
        exhausted = attempts >= 10
        return exhausted
          ? { ...run, deliveryAttempts: attempts, slackDelivery: "blocked", slackDeliveryReason: "delivery_failed" }
          : { ...run, deliveryAttempts: attempts }
      },
    )
    if (updated && !exhausted) await this.options.scheduleDelivery?.(this.now() + 60000)
  }
  private destinationView(scope: AutomationScope | null) {
    return resolveSlackDestination(this.options.slackDestination?.(), scope)?.view
  }

  private async indexSummary() {
    try {
      const stored = await this.options.storage.get<StoredAutomation>(STORAGE_KEY)
      if (!stored) return response(null)
      parseDailyScheduleRule(stored.rule)
      return await this.view(stored, undefined, true)
    } catch {
      return response({ error: "Could not read the automation." }, 503)
    }
  }

  private async repairSource(stored?: StoredAutomation) {
    if (this.sourcePinned || !this.options.pinSource || !this.options.conversationKey) return
    if (!stored && !await this.options.storage.get(STORAGE_KEY)) return
    await this.options.pinSource()
    this.sourcePinned = true
  }

  private async read(): Promise<Response> {
    const stored = await this.options.storage.get<StoredAutomation>(STORAGE_KEY)
    if (!stored) {
      const scope = await this.options.scope()
      const destination = this.destinationView(scope)
      return response({ rule: null, scope, nextRun: null, runs: [], slackDelivery: false, ...(destination ? { slackDestination: destination } : {}) })
    }
    // Opening an exact pre-index Work key also makes its paused schedule discoverable again.
    await this.repairSource(stored).catch(() => undefined)
    const target = this.destinationView(stored.scope)
    const destination = target && sameAutomationScope(stored.scope, await this.options.scope()) ? target : undefined
    return this.view(stored, destination)
  }

  private async destinationCheck(input: SlackDestinationExpectation) {
    const scope = await this.options.scope()
    const configured = resolveSlackDestination(this.options.slackDestination?.(), scope)
    if (!configured) return response({ error: "Slack destination verification is not configured for this workspace." }, 404)
    const stored = await this.options.storage.get<StoredAutomation>(STORAGE_KEY)
    if (!matchesDestinationFence(input, scope, stored, configured.view.url)) {
      return response({ error: "The schedule or Slack destination changed. Refresh and try again." }, 409)
    }
    return configured
  }

  private async verifyDestination(request: Request): Promise<Response> {
    if (request.method !== "POST") return new Response("method not allowed", { status: 405, headers: { allow: "POST" } })
    const input = slackDestinationExpectation.safeParse(await readBoundedJsonResponse(new Response(request.body), 4096, 5000).catch(() => null))
    if (!input.success) return response({ error: "Invalid Slack destination verification request." }, 400)

    const before = await this.destinationCheck(input.data)
    if (before instanceof Response) return before
    const probe = verifySlackRoot(before.target, before.token, before.botUserID, request.signal).catch(() => false)
    return probe.then(async (verified) => {
      const after = await this.destinationCheck(input.data)
      if (after instanceof Response || after.target.teamID !== before.target.teamID ||
          after.token !== before.token || after.botUserID !== before.botUserID) {
        return response({ error: "The schedule or Slack destination changed. Refresh and try again." }, 409)
      }
      if (!verified) return response({ error: "Slack couldn’t verify this thread. Try again or keep delivery in Work." }, 503)
      return response({ destination: before.view })
    })
  }

  private async view(stored: StoredAutomation, destination?: SlackAutomationDestination, index = false): Promise<Response> {
    const nextRun = nextOccurrence(stored, this.now())
    const turnStates = await this.options.turnStates?.() ?? new Map<string, TurnState>()
    const status: AutomationStatus = {
      rule: stored.rule,
      scope: stored.scope,
      nextRun,
      ...(destination ? { slackDestination: destination } : {}),
      slackDelivery: Boolean(stored.slackDestination),
      runs: [...stored.runs].sort((left, right) => right.at - left.at).map((run) => {
        return {
          ...publicRun(run),
          ...(run.turnID ? { executionState: turnStates.get(run.turnID) ?? "unknown" as const } : {}),
          ...(run.turnID && turnStates.has(run.turnID) && this.options.conversationKey
            ? { turnHistoryPath: workTurnPath(this.options.conversationKey, run.turnID) } : {}),
        }
      }),
    }
    return response(index ? { ...status, runs: status.runs.slice(0, 1) } : status)
  }

  private async save(input: z.infer<typeof saveSchema>): Promise<Response> {
    if (input.expectedRuleID === undefined && await this.options.storage.get(REMOVED_RULE)) return staleRule()
    const prepared = await this.prepareSave(input)
    if (prepared instanceof Response) return prepared
    const { rule, stored } = prepared
    try { await this.repairSource(stored) }
    catch { return response({ error: "Could not register the automation. No changes saved." }, 503) }
    await this.options.storage.transaction(async (txn) => {
      // Re-read after indexing so a racing delivery acknowledgement cannot be lost.
      const previous = await txn.get<StoredAutomation>(STORAGE_KEY)
      if (previous) {
        const same = previous.slackDestination && previous.slackDestination.url === stored.slackDestination?.url &&
          sameAutomationScope(previous.scope, stored.scope)
        if (!sameAutomationScope(previous.scope, stored.scope)) await rememberManualScope(previous)
        stored.runs = await bounded(txn, same ? previous.runs : previous.runs.map(blockPending), previous.scope, this.options)
      }
      await txn.put(STORAGE_KEY, stored)
      if (rule.enabled) await this.arm(stored)
      else await this.options.cancel()
    })
    return this.view(stored, this.destinationView(stored.scope))
  }

  private async prepareSave(input: z.infer<typeof saveSchema>): Promise<Response | { rule: DailyScheduleRule; stored: StoredAutomation }> {
    const prepared = await this.prepareRule(input)
    if (prepared instanceof Response) return prepared
    const { currentScope, prior, rule, slackDestination } = prepared
    const stored: StoredAutomation = { rule, scope: currentScope, ...(prior?.processedThrough ? { processedThrough: prior.processedThrough } : {}),
      ...(slackDestination ? { slackDestination } : {}),
      ...(prior?.webhook && sameAutomationScope(currentScope, prior.scope) ? { webhook: prior.webhook } : {}),
      runs: [] }
    return { rule, stored }
  }

  private saveFenceError(input: z.infer<typeof saveSchema>, currentScope: AutomationScope, prior: StoredAutomation | undefined): Response | undefined {
    const expected: AutomationScope = { profileID: input.expectedProfileID, bindingID: input.expectedBindingID }
    if (!sameAutomationScope(expected, currentScope)) return response({ error: "The active workspace scope changed." }, 409)
    // A legacy editor cannot accidentally restore daily scheduling.
    if (staleSchedule(prior?.rule, input)) return staleRule()
    if ((prior?.rule.revision ?? null) !== input.expectedRevision) return response({ error: "The automation revision is stale." }, 409)
    return undefined
  }

  private savedSlackDestination(input: z.infer<typeof saveSchema>, scope: AutomationScope): SlackAutomationDestination | Response | undefined {
    if (!input.slackDelivery) return undefined
    const configured = resolveSlackDestination(this.options.slackDestination?.(), scope)
    if (!configured) return response({ error: "Slack delivery is not configured for this workspace." }, 404)
    if (input.expectedSlackDestinationURL !== configured.view.url) return response({ error: "The Slack destination changed. Refresh and try again." }, 409)
    return configured.view
  }
  private async prepareRule(input: z.infer<typeof saveSchema>): Promise<Response | {
    currentScope: AutomationScope
    prior: StoredAutomation | undefined
    rule: DailyScheduleRule
    slackDestination?: SlackAutomationDestination
  }> {
    const currentScope = await this.options.scope()
    if (!currentScope) return response({ error: "The active workspace scope changed." }, 409)
    const prior = await this.options.storage.get<StoredAutomation>(STORAGE_KEY)
    const fenceError = this.saveFenceError(input, currentScope, prior)
    if (fenceError) return fenceError
    const slackDestination = this.savedSlackDestination(input, currentScope)
    if (slackDestination instanceof Response) return slackDestination
    let rule: DailyScheduleRule
    try {
      rule = savedRule(input, prior, this.now(), slackDestination?.url ?? null)
    } catch {
      return response({ error: "Invalid automation schedule or time zone." }, 400)
    }
    return { currentScope, prior, rule, slackDestination }
  }

  private lookupManual(requestID: string, expected: RuleFence): Promise<Response> {
    return this.options.storage.transaction(async (txn) => {
      const stored = await txn.get<StoredAutomation>(STORAGE_KEY)
      if (!stored) return staleRule()
      const prior = await manualReceipt(txn, stored, requestID)
      if (prior) return this.replayManual(stored, prior, expected)
      if (!matchesRule(stored.rule, expected) || !sameAutomationScope(stored.scope, await this.options.scope())) return staleRule()
      return response({ error: "Work could not confirm the previous run.", code: "AUTOMATION_RUN_UNCONFIRMED" }, 404)
    })
  }

  private async runNow(requestID: string, expected?: RuleFence): Promise<Response> {
    return this.options.storage.transaction(async (txn) => {
      const stored = await txn.get<StoredAutomation>(STORAGE_KEY)
      if (!stored) return staleRule("Save an automation before running it.")
      const prior = await manualReceipt(txn, stored, requestID)
      if (prior) return this.replayManual(stored, prior, expected)
      if (expected ? !matchesRule(stored.rule, expected) : await txn.get(REMOVED_RULE)) return staleRule()
      if (deliveryFull(stored)) {
        return response({ error: "Wait for pending Slack deliveries before starting another run." }, 409)
      }
      const run = await this.explicitReceipt(stored, requestID, "manual", stored.rule.task)
      stored.runs = await bounded(txn, [...stored.runs, run], stored.scope, this.options)
      await txn.put(STORAGE_KEY, stored)
      return response({ run: publicRun(run) })
    })
  }

  private async replayManual(stored: StoredAutomation, prior: ManualReceipt, expected?: RuleFence) {
    if ("retired" in prior || prior.run.ruleID !== stored.rule.ruleID) return staleRule()
    const { run } = prior
    if (expected && (expected.expectedRuleID !== run.ruleID || expected.expectedRevision !== run.ruleRevision)) return staleRule()
    if (!sameAutomationScope(stored.scope, await this.options.scope()) || prior.scopeDigest !== await scopeDigest(stored.scope)) return staleRule()
    return response({ run })
  }

  private async explicitReceipt(stored: StoredAutomation, requestID: string, trigger: "manual" | "webhook", task: string): Promise<RunReceipt> {
    const at = this.now()
    const runID = crypto.randomUUID()
    if (deliveryFull(stored)) {
      return { runID, requestID, at, trigger, ruleID: stored.rule.ruleID, ruleRevision: stored.rule.revision,
        localDate: null, dueAt: null, status: "blocked", reason: "queue_full" }
    }
    if (!sameAutomationScope(stored.scope, await this.options.scope())) {
      const blocked = pendingDelivery({ runID, requestID, at, trigger, ruleID: stored.rule.ruleID, ruleRevision: stored.rule.revision,
        localDate: null, dueAt: null, status: "blocked", reason: "scope_changed" }, stored)
      if (blocked.slackDelivery === "pending") await this.options.scheduleDelivery?.(at)
      return blocked
    }
    const turn = await this.queuedTurn(task, at)
    const owner = trigger === "webhook" ? { webhookOwner: stored.webhook?.owner ?? "" } : {}
    const outcome = await this.options.enqueueOwned(task, turn, { runID, scope: stored.scope, ...owner })
    const receipt = pendingDelivery(receiptForAdmission({ outcome, turn, runID, requestID, trigger, rule: stored.rule,
      localDate: null, dueAt: null, at }), stored)
    if (receipt.slackDelivery === "pending") await this.options.scheduleDelivery?.(at)
    return receipt
  }

  private async queuedTurn(task: string, acceptedAt: number): Promise<TurnRecord> {
    const digest = await turnDigest({ text: task, delivery: "automation" })
    return newTurn({ delivery: "queue", digest, state: "queued", acceptedAt })
  }

  private scheduledReceipt(input: { stored: StoredAutomation; localDate: string; dueAt: number; at: number;
    status: RunReceipt["status"]; reason: string }): RunReceipt {
    return pendingDelivery({ runID: crypto.randomUUID(), trigger: "scheduled", ruleID: input.stored.rule.ruleID,
      ruleRevision: input.stored.rule.revision, localDate: input.localDate, dueAt: input.dueAt,
      status: input.status, reason: input.reason, at: input.at }, input.stored)
  }

  private wakeCurrent(stored: StoredAutomation, wake: Partial<AutomationWakeFence>): boolean {
    const current = fence(stored.rule)
    return wake.automationRuleID === current.automationRuleID && wake.automationRevision === current.automationRevision
  }

  private async scheduleReceiptDelivery(receipt: RunReceipt, at: number): Promise<void> {
    if (receipt.slackDelivery === "pending") await this.options.scheduleDelivery?.(at)
  }
  private async processWake(txn: DurableObjectTransaction, wake: Partial<AutomationWakeFence>): Promise<void> {
    const stored = await txn.get<StoredAutomation>(STORAGE_KEY)
    if (!stored) return
    if (!this.wakeCurrent(stored, wake)) {
      await this.arm(stored)
      return
    }
    if (!stored.rule.enabled) { await this.options.cancel(); return }
    const now = this.now()
    const plan = planDailySchedule(stored.rule, { now, processedThrough: stored.processedThrough })
    if (!plan.due) { await this.arm(stored, plan.next?.dueAt); return }
    const occurrence = plan.due
    const receipt = await this.occurrenceReceipt(stored, occurrence, now)
    stored.processedThrough = occurrenceCursor(stored.rule, occurrence)
    stored.runs = await bounded(txn, [...stored.runs, receipt], stored.scope, this.options)
    await txn.put(STORAGE_KEY, stored)
    await this.scheduleReceiptDelivery(receipt, now)
    // A short cron can cross its next minute while admission is in progress.
    await this.arm(stored)
  }

  private async occurrenceReceipt(
    stored: StoredAutomation,
    occurrence: NonNullable<ReturnType<typeof planDailySchedule>["due"]>,
    now: number,
  ): Promise<RunReceipt> {
    if (deliveryFull(stored)) {
      return { runID: crypto.randomUUID(), trigger: "scheduled", ruleID: stored.rule.ruleID, ruleRevision: stored.rule.revision,
        localDate: occurrence.localDate, dueAt: occurrence.dueAt, at: now, status: "blocked", reason: "queue_full" }
    }
    if (!sameAutomationScope(stored.scope, await this.options.scope())) {
      return this.scheduledReceipt({ stored, localDate: occurrence.localDate, dueAt: occurrence.dueAt,
        at: now, status: "blocked", reason: "scope_changed" })
    }
    if (occurrence.disposition === "missed") {
      return this.scheduledReceipt({ stored, localDate: occurrence.localDate, dueAt: occurrence.dueAt,
        at: now, status: "skipped", reason: "missed" })
    }
    const runID = crypto.randomUUID()
    const turn = await this.queuedTurn(stored.rule.task, now)
    const outcome = await this.options.enqueueOwned(stored.rule.task, turn, { runID, scope: stored.scope })
    return pendingDelivery(receiptForAdmission({ outcome, turn, runID, trigger: "scheduled", rule: stored.rule,
      localDate: occurrence.localDate, dueAt: occurrence.dueAt, at: now }), stored)
  }

  private async arm(stored: StoredAutomation, at?: number): Promise<void> {
    if (!stored.rule.enabled) { await this.options.cancel(); return }
    const plan = planDailySchedule(stored.rule, { now: this.now(), processedThrough: stored.processedThrough })
    const planAt = at ?? plan.due?.dueAt ?? plan.next?.dueAt
    if (planAt === undefined) { await this.options.cancel(); return }
    await this.options.schedule(planAt, fence(stored.rule))
  }

  private now(): number { return (this.options.now ?? Date.now)() }
}

export interface AutomationWiringDeps {
  storage: DurableObjectStorage
  env: SlackDestinationBindings["env"] & Pick<Env, "SETTINGS" | "TENANCY" | "VAULT_MASTER_KEY">
  key: () => string | undefined
  withLock: AutomationOptions["withLock"]
  scope: AutomationOptions["scope"]
  binding: AutomationOptions["review"]["binding"]
  token: AutomationOptions["review"]["token"]
  enqueueOwned: AutomationOptions["enqueueOwned"]
  schedule: AutomationOptions["schedule"]
  cancel: AutomationOptions["cancel"]
  queuedRunIDs: NonNullable<AutomationOptions["queuedRunIDs"]>
  scheduleDelivery: NonNullable<AutomationOptions["scheduleDelivery"]>
  postSlack: NonNullable<AutomationOptions["postSlack"]>
  state: () => Promise<ConversationState>
}

export function createConversationAutomations(deps: AutomationWiringDeps): ConversationAutomations {
  return new ConversationAutomations({
    storage: deps.storage, env: deps.env, withLock: deps.withLock, scope: deps.scope,
    slackDestination: () => ({ key: deps.key(), env: deps.env }),
    review: { binding: deps.binding, token: deps.token },
    enqueueOwned: deps.enqueueOwned, schedule: deps.schedule, cancel: deps.cancel,
    queuedRunIDs: deps.queuedRunIDs, scheduleDelivery: deps.scheduleDelivery, postSlack: deps.postSlack,
    turnOutcome: async (turnID) => {
      const turn = (await deps.state()).turns?.find((item) => item.id === turnID)
      return turn ? (isTerminalTurn(turn.state) ? "terminal" : "active") : "missing"
    },
    turnStates: async () => projectedTurnStates(await deps.state()),
    get conversationKey() { return deps.key() }, pinSource: () => pinAutomationSource(deps.env, deps.key()),
  })
}
