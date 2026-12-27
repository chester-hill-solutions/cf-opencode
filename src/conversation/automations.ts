import { automationsBackend as backend } from "../blood/api-automations"
import type { AutomationsReplyPlan, AutomationsRoute } from "../blood/api-automations"
import {
  archiveManual, automationResponse as response, bounded, clearManualHistory, lookupManualRun,
  manualReceipt, ManualHistoryUnavailable, rememberManualScope, replayManualRun, staleRule, type RuleFence,
} from "./automation-receipts"
import { clearWebhookHistory, processWebhook } from "./webhook-delivery"
export { verifiedAutomationScope } from "./webhook-delivery"
import type { SavedHook } from "./webhook-settings"
import { saveSchema, savedRule, previewRuns, previewSchema } from "../automation-timing"
import { pinAutomationSource } from "../automation-index"
import type { Env } from "../env"
import { isTerminalTurn, newTurn, publicTurn, reconcileLostQueueTurn, turnDigest,
  type TurnRecord, type TurnState } from "../turns"
import { occurrenceCursor, parseDailyScheduleRule, planDailySchedule, type DailyScheduleRule } from "../automation-schedule"
import type { AutomationBlock, AutomationQueueOwner, AutomationScope, ConversationState } from "../conversation-state"
import type { QueueAdmissionOutcome } from "./admissions"
import { AUTOMATION_RUN_LOOKUP_PATH, type AutomationRun, type AutomationStatus } from "../workspace-automation"
import { githubReviewPreview } from "../github-review-preview"
import type { WorkspaceRepositoryBinding } from "../workspace-repository"
import { readWorkspaceRemoteHead } from "../workspace-publication"
import type { WorkspaceProfile } from "../workspace-profile"
import { resolveSlackDestination, verifySlackRoot, type SlackDestinationBindings } from "../slack-automation-destination"
import { destinationExpectation } from "../blood/api-slack-destination"
import type { SlackAutomationDestination, SlackDestinationExpectation } from "../slack-automation-destination-contract"
import { readBoundedJsonResponse } from "../http-json"
import { formatAutomationSlackDelivery } from "../automation-delivery"

const CONSTANTS = backend.automationsConstants()
const STORAGE_KEY = CONSTANTS.storageKey
const REMOVED_RULE = CONSTANTS.removedRule

export type { AutomationQueueOwner, AutomationScope } from "../conversation-state"

export interface AutomationWakeFence {
  automationRuleID: string
  automationRevision: number
}

export type { AutomationBlock } from "../conversation-state"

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

function replyPlan(plan: AutomationsReplyPlan): Response {
  return Response.json(JSON.parse(plan.body), { status: plan.status, headers: { "cache-control": plan.cacheControl } })
}

function replyKind(kind: string): Response {
  return replyPlan(backend.automationsReplyPlan(kind))
}

export function isAutomationControl(method: string, path: string): boolean {
  return path === AUTOMATION_RUN_LOOKUP_PATH || backend.automationsIsControl(method, path)
}

export function sameAutomationScope(left: AutomationScope | null | undefined, right: AutomationScope | null | undefined): boolean {
  return backend.automationsSameScope(left, right)
}

/** Work automations use an active persistent workspace's own delivery target. */
export function workAutomationScope(profile: WorkspaceProfile, state: ConversationState, onboarding: boolean): AutomationScope | null {
  return backend.automationsWorkScope<AutomationScope>(profile, state, onboarding)
}

export async function verifyDailyAutomation(owner: AutomationQueueOwner, options: {
  scope(): Promise<AutomationScope | null>
  binding(): Promise<WorkspaceRepositoryBinding | undefined>
  token(repository: string): Promise<string | undefined>
}): Promise<"scope_changed" | "repository_unavailable" | null> {
  const gate = backend.automationsVerifyScopeGate(await options.scope(), owner.scope)
  if (gate === "scope_changed") return "scope_changed"
  if (gate === "done") return null
  const binding = await options.binding()
  if (!binding || !backend.automationsVerifyBinding(binding, owner.scope.bindingID)) return "scope_changed"
  try {
    const head = await readWorkspaceRemoteHead({ repository: binding.repository, branch: binding.baseBranch, token: await options.token(binding.repository) })
    return backend.automationsVerifyHead(head, false) as "repository_unavailable" | null
  } catch {
    return backend.automationsVerifyHead(null, true) as "repository_unavailable" | null
  }
}

async function liveReceipts(runs: RunReceipt[], options: AutomationOptions) {
  const [queued, states] = await Promise.all([options.queuedRunIDs?.(), options.turnStates?.()])
  const entries = states ? [...states].map(([id, state]) => [id, state] as const) : []
  return backend.automationsLiveReceipts<RunReceipt>(runs, queued ?? [], entries)
}

function projectedTurnStates(state: ConversationState): ReadonlyMap<string, TurnState> {
  const completion = state.turnCompletion
  return new Map((state.turns ?? []).map((turn) => [turn.id, publicTurn(reconcileLostQueueTurn(state, turn), {
    activeReservationID: state.budgetReservation?.reservationID,
    ...(completion?.turnID === turn.id ? { completion: { at: completion.at, outcome: completion.outcome } } : {}),
  }).state]))
}

export class ConversationAutomations {
  private delivering = false
  private sourcePinned = false
  constructor(private readonly options: AutomationOptions) {}

  private readonly routeHandlers: Record<string, (request: Request, route: AutomationsRoute) => Promise<Response> | Response> = {
    webhook: request => processWebhook({
      storage: this.options.storage, storageKey: STORAGE_KEY, env: this.options.env, key: this.options.conversationKey,
      scope: this.options.scope, matches: sameAutomationScope, withLock: this.options.withLock,
      accept: (stored, task, id) => this.explicitReceipt(stored, id, "webhook", task),
      bounded: (txn, runs, scope) => bounded(txn, runs, scope, this.options),
    }, request),
    index: () => this.indexSummary(),
    index_method: (_request, route) => new Response(null, { status: route.status }),
    preview: request => this.preview(request),
    review_preview: request => this.previewReview(request),
    verify_destination: request => this.verifyDestination(request),
    manual_run: request => this.manualRunRequest(request),
    read: () => this.read(),
    remove: request => this.remove(request),
    save: request => this.saveRequest(request),
    method_not_allowed: (_request, route) => new Response(route.message, {
      status: route.status, headers: { allow: route.allow },
    }),
    not_found: (_request, route) => new Response(route.message, { status: route.status }),
  }

  async fetch(request: Request): Promise<Response> {
    try { return await this.route(request) }
    catch (error) {
      if (!(error instanceof ManualHistoryUnavailable)) throw error
      return response({ error: "Could not verify manual run history. Retry the same request.", code: "AUTOMATION_HISTORY_UNAVAILABLE" }, 503)
    }
  }

  private async route(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname
    if (path === AUTOMATION_RUN_LOOKUP_PATH) return lookupManualRun(request, this.options, STORAGE_KEY)
    const route = backend.automationsRoute(request.method, path)
    const handler = this.routeHandlers[route.kind]
    if (!handler) return new Response(route.message, { status: route.status })
    return handler(request, route)
  }

  private async saveRequest(request: Request) {
    const input = saveSchema.safeParse(await request.json().catch(() => null))
    if (!input.success) return replyKind("invalid_settings")
    return this.options.withLock(() => this.save(input.data))
  }

  private async manualRunRequest(request: Request): Promise<Response> {
    const input = backend.automationsParseRun(await request.json().catch(() => null))
    if (!input.ok) return replyKind("invalid_manual_run")
    const expected: RuleFence | undefined = input.hasExpectedRule
      ? { expectedRuleID: input.expectedRuleID, expectedRevision: input.expectedRevision }
      : undefined
    return this.options.withLock(() => this.runNow(input.requestID, expected))
  }

  private async remove(request: Request) {
    const input = backend.automationsParseRuleFence(
      await readBoundedJsonResponse(new Response(request.body), 1024, 5000).catch(() => null))
    if (!input.ok) return replyKind("remove_fence")
    return this.options.withLock(async () => {
      const stored = await this.deliveryState()
      if (!stored || !backend.automationsMatchesRule(stored.rule, {
        expectedRuleID: input.expectedRuleID, expectedRevision: input.expectedRevision,
      })) return staleRule()
      const busy = await liveReceipts(stored.runs, this.options)
      if (busy.length) return replyKind("remove_busy")
      await this.clear(true)
      return replyKind("removed")
    })
  }

  private previewReview(request: Request): Promise<Response> {
    const { token, binding } = this.options.review
    return githubReviewPreview(request, { token, binding: async () => {
      const scope = await this.options.scope()
      if (!backend.automationsReviewScopeReady(scope)) return undefined
      const current = await binding()
      return backend.automationsReviewBindingMatches(scope, current ?? null) ? current : undefined
    } })
  }

  private async preview(request: Request): Promise<Response> {
    const input = previewSchema.safeParse(await request.json().catch(() => null))
    if (!input.success) return replyKind("preview_input")
    const stored = await this.options.storage.get<StoredAutomation>(STORAGE_KEY)
    const now = this.now()
    try {
      return response(previewRuns(input.data, now, stored?.processedThrough))
    } catch {
      return replyKind("preview_range")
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
    if (!stored || !backend.automationsRuleEnabled(stored.rule)) return undefined
    const plan = planDailySchedule(stored.rule, { now: this.now(), processedThrough: stored.processedThrough })
    return backend.automationsNextWakeProject(stored.rule, plan) ?? undefined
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
    const plan = backend.automationsMarkBlockedPlan<RunReceipt>(stored, runID, reason)
    if (!plan.changed || plan.index < 0 || !plan.run) return
    stored.runs[plan.index] = plan.run
    await this.options.storage.put(STORAGE_KEY, stored)
    if (plan.scheduleDelivery) await this.options.scheduleDelivery?.(this.now())
  }

  /** Settlement hook: retain the public reply for the receipt's one Slack notice. */
  async noteTurnSettled(turnID: string | undefined, text: string): Promise<void> {
    if (!backend.automationsNoteSettledGate(turnID, text)) return
    let updated = false
    await this.options.storage.transaction(async (txn) => {
      const stored = await txn.get<StoredAutomation>(STORAGE_KEY)
      if (!stored) return
      const plan = backend.automationsNoteSettledPlan<RunReceipt>(stored, turnID, text)
      if (!plan.changed || plan.index < 0 || !plan.run) return
      stored.runs[plan.index] = plan.run
      await txn.put(STORAGE_KEY, stored)
      updated = true
    })
    if (updated) await this.options.scheduleDelivery?.(this.now())
  }

  async nextDeliveryAt(): Promise<number | undefined> {
    const stored = await this.options.storage.get<StoredAutomation>(STORAGE_KEY)
    return backend.automationsHasPendingDelivery(stored) ? this.now() : undefined
  }

  /** Older saves could remove the destination while leaving undeliverable notices pending. */
  private deliveryState() {
    return this.options.storage.transaction(async txn => {
      const stored = await txn.get<StoredAutomation>(STORAGE_KEY)
      const plan = backend.automationsDeliveryStatePlan<RunReceipt>(stored)
      if (stored && plan.changed) {
        stored.runs = plan.runs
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
      if (!stored || !backend.automationsDeliveryEnabled(stored)) return
      const verified = new Map<string, boolean>()
      let chain = Promise.resolve()
      for (const run of backend.automationsPendingReceipts<RunReceipt>(stored)) {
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
    if (!backend.automationsRunPending(latest, run.runID)) return
    try {
      await post(destination.channelID, destination.rootTs, formatAutomationSlackDelivery(run, ready.text))
      await this.markDelivery(run.runID, "delivered")
    } catch {
      await this.recordDeliveryFailure(run.runID)
    }
  }

  private async deliveryTextIfReady(run: RunReceipt): Promise<{ ready: true; text?: string } | { ready: false }> {
    const gate = backend.automationsReadyGate(run)
    if (gate.action === "ready") {
      return gate.hasText ? { ready: true, text: gate.text } : { ready: true }
    }
    const outcome = await this.options.turnOutcome?.(gate.turnID)
    const decision = backend.automationsOutcomeGate(outcome !== undefined, outcome, gate.turnID.length > 0)
    if (!decision.ready) {
      await this.options.scheduleDelivery?.(this.now() + decision.delayMs)
      return { ready: false }
    }
    return { ready: true }
  }

  private async destinationVerdict(
    stored: StoredAutomation, destination: SlackAutomationDestination, verified: Map<string, boolean>,
  ): Promise<"ok" | "scope_changed" | "slack_unverified"> {
    const current = await this.options.storage.get<StoredAutomation>(STORAGE_KEY)
    if (!backend.automationsDestinationCurrent(current, destination)) return "scope_changed"
    const scope = await this.options.scope()
    const configured = resolveSlackDestination(this.options.slackDestination?.(), scope)
    if (!configured) return "scope_changed"
    if (!backend.automationsDestinationConfigured(configured.view.url, destination, scope, stored.scope)) {
      return "scope_changed"
    }
    let ok = verified.get(destination.url)
    if (ok === undefined) {
      ok = await verifySlackRoot(configured.target, configured.token, configured.botUserID, new AbortController().signal).catch(() => false)
      verified.set(destination.url, ok)
    }
    return backend.automationsDestinationResult(ok)
  }

  private async markDelivery(runID: string, slackDelivery: "delivered" | "blocked", reason?: string): Promise<void> {
    await this.options.storage.transaction(async (txn) => {
      const stored = await txn.get<StoredAutomation>(STORAGE_KEY)
      if (!stored) return
      const plan = backend.automationsMarkDeliveryPlan<RunReceipt>(stored, runID, slackDelivery, reason)
      if (!plan.changed || plan.index < 0 || !plan.run) return
      stored.runs[plan.index] = plan.run
      await txn.put(STORAGE_KEY, stored)
    })
  }

  private async recordDeliveryFailure(runID: string): Promise<void> {
    let exhausted = false
    let updated = false
    let delayMs = 0
    await this.options.storage.transaction(async (txn) => {
      const stored = await txn.get<StoredAutomation>(STORAGE_KEY)
      if (!stored) return
      const plan = backend.automationsDeliveryFailurePlan<RunReceipt>(stored, runID)
      if (!plan.changed || plan.index < 0 || !plan.run) return
      stored.runs[plan.index] = plan.run
      await txn.put(STORAGE_KEY, stored)
      updated = true
      exhausted = plan.exhausted
      delayMs = plan.delayMs
    })
    if (updated && !exhausted) await this.options.scheduleDelivery?.(this.now() + delayMs)
  }

  private destinationView(scope: AutomationScope | null) {
    return resolveSlackDestination(this.options.slackDestination?.(), scope)?.view
  }

  private async indexSummary() {
    try {
      const stored = await this.options.storage.get<StoredAutomation>(STORAGE_KEY)
      if (!stored) return replyKind("index_empty")
      parseDailyScheduleRule(stored.rule)
      return await this.view(stored, undefined, true)
    } catch {
      return replyKind("index_error")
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
      return response(backend.automationsEmptyView<AutomationStatus>(scope, destination))
    }
    // Opening an exact pre-index Work key also makes its paused schedule discoverable again.
    await this.repairSource(stored).catch(() => undefined)
    const target = this.destinationView(stored.scope)
    let destination: SlackAutomationDestination | undefined
    if (target) {
      const scope = await this.options.scope()
      if (backend.automationsSameScope(stored.scope, scope)) destination = target
    }
    return this.view(stored, destination)
  }

  private async destinationCheck(input: SlackDestinationExpectation) {
    const scope = await this.options.scope()
    const configured = resolveSlackDestination(this.options.slackDestination?.(), scope)
    if (!configured) return replyKind("destination_unconfigured")
    const stored = await this.options.storage.get<StoredAutomation>(STORAGE_KEY)
    if (!backend.automationsDestinationFence(input, scope, stored, configured.view.url)) {
      return replyKind("destination_changed")
    }
    return configured
  }

  private async verifyDestination(request: Request): Promise<Response> {
    const input = await readBoundedJsonResponse(new Response(request.body), 4096, 5000).catch(() => null)
    if (!destinationExpectation(input)) return replyKind("destination_invalid")

    const before = await this.destinationCheck(input)
    if (before instanceof Response) return before
    const probe = verifySlackRoot(before.target, before.token, before.botUserID, request.signal).catch(() => false)
    return probe.then(async (verified) => {
      const after = await this.destinationCheck(input)
      if (after instanceof Response || !backend.automationsDestinationSame(before, after)) {
        return replyKind("destination_changed")
      }
      if (!verified) return replyKind("destination_unverified")
      return response({ destination: before.view })
    })
  }

  private async view(stored: StoredAutomation, destination?: SlackAutomationDestination, index = false) {
    const now = this.now()
    let nextRun: AutomationStatus["nextRun"] = null
    if (backend.automationsRuleEnabled(stored.rule)) {
      const plan = planDailySchedule(stored.rule, { now, processedThrough: stored.processedThrough })
      nextRun = backend.automationsNextOccurrence<NonNullable<AutomationStatus["nextRun"]>>(stored.rule, plan)
    }
    const turnStates = await this.options.turnStates?.() ?? new Map<string, TurnState>()
    const hasHistory = stored.runs.some(run => Boolean(run.turnID && turnStates.has(run.turnID)))
    const conversationKey = hasHistory ? this.options.conversationKey ?? null : null
    return response(backend.automationsViewStatus<AutomationStatus>({
      stored, destination: destination ?? null, index, nextRun,
      turnStates: [...turnStates].map(([id, state]) => [id, state] as const),
      conversationKey,
    }))
  }

  private async save(input: ReturnType<typeof saveSchema.parse>): Promise<Response> {
    if (input.expectedRuleID === undefined) {
      const removed = await this.options.storage.get(REMOVED_RULE)
      if (backend.automationsSaveRemovedGate(removed)) return staleRule()
    }
    const prepared = await this.prepareSave(input)
    if (prepared instanceof Response) return prepared
    const { rule, stored } = prepared
    try { await this.repairSource(stored) }
    catch { return replyKind("save_register") }
    await this.options.storage.transaction(async (txn) => {
      // Re-read after indexing so a racing delivery acknowledgement cannot be lost.
      const previous = await txn.get<StoredAutomation>(STORAGE_KEY)
      if (previous) {
        if (!sameAutomationScope(previous.scope, stored.scope)) await rememberManualScope(previous)
        const runs = backend.automationsPriorRuns<RunReceipt>(previous, stored)
        stored.runs = await bounded(txn, runs, previous.scope, this.options)
      }
      await txn.put(STORAGE_KEY, stored)
      const effects = backend.automationsSaveEffects(rule)
      if (effects.arm) await this.arm(stored)
      else if (effects.cancel) await this.options.cancel()
    })
    return this.view(stored, this.destinationView(stored.scope))
  }

  private async prepareSave(input: ReturnType<typeof saveSchema.parse>): Promise<Response | { rule: DailyScheduleRule; stored: StoredAutomation }> {
    const prepared = await this.prepareRule(input)
    if (prepared instanceof Response) return prepared
    const { currentScope, prior, rule, slackDestination } = prepared
    const stored = backend.automationsPrepareStored<StoredAutomation>(currentScope, prior, rule, slackDestination)
    return { rule, stored }
  }

  private saveFenceError(
    input: ReturnType<typeof saveSchema.parse>, currentScope: AutomationScope, prior: StoredAutomation | undefined,
  ): Response | undefined {
    const plan = backend.automationsSaveFence(input, currentScope, prior)
    if (!plan) return undefined
    return plan.body === backend.automationsReplyPlan("stale_rule").body ? staleRule() : replyPlan(plan)
  }

  private savedSlackDestination(
    input: ReturnType<typeof saveSchema.parse>, scope: AutomationScope,
  ): SlackAutomationDestination | Response | undefined {
    if (!backend.automationsSlackOptIn(input)) return undefined
    const configured = resolveSlackDestination(this.options.slackDestination?.(), scope)
    const decision = backend.automationsSavedDestination(input, configured !== undefined, configured?.view.url ?? "")
    if (decision.action === "none") return undefined
    if (decision.action === "error") return replyPlan(decision.reply as AutomationsReplyPlan)
    return configured?.view
  }

  private async prepareRule(input: ReturnType<typeof saveSchema.parse>): Promise<Response | {
    currentScope: AutomationScope
    prior: StoredAutomation | undefined
    rule: DailyScheduleRule
    slackDestination?: SlackAutomationDestination
  }> {
    const currentScope = await this.options.scope()
    if (!currentScope) return replyKind("save_scope")
    const prior = await this.options.storage.get<StoredAutomation>(STORAGE_KEY)
    const fenceError = this.saveFenceError(input, currentScope, prior)
    if (fenceError) return fenceError
    const slackDestination = this.savedSlackDestination(input, currentScope)
    if (slackDestination instanceof Response) return slackDestination
    let rule: DailyScheduleRule
    try {
      rule = savedRule(input, prior, this.now(), slackDestination?.url ?? null)
    } catch {
      return replyKind("invalid_schedule")
    }
    return { currentScope, prior, rule, slackDestination }
  }

  private async runNow(requestID: string, expected?: RuleFence): Promise<Response> {
    return this.options.storage.transaction(async (txn) => {
      const stored = await txn.get<StoredAutomation>(STORAGE_KEY)
      if (!stored) return staleRule("Save an automation before running it.")
      const prior = await manualReceipt(txn, stored, requestID)
      if (prior) return replayManualRun(stored, prior, expected, this.options)
      let allowed = true
      if (expected) allowed = backend.automationsMatchesRule(stored.rule, expected)
      else allowed = !backend.automationsSaveRemovedGate(await txn.get(REMOVED_RULE))
      if (!allowed) return staleRule()
      if (backend.automationsDeliveryFull(stored)) return replyKind("run_slack_busy")
      const run = await this.explicitReceipt(stored, requestID, "manual", stored.rule.task)
      stored.runs = await bounded(txn, [...stored.runs, run], stored.scope, this.options)
      await txn.put(STORAGE_KEY, stored)
      return response({ run: backend.automationsPublicRun<AutomationRun>(run) })
    })
  }

  private async explicitReceipt(stored: StoredAutomation, requestID: string, trigger: "manual" | "webhook", task: string): Promise<RunReceipt> {
    const at = this.now()
    const runID = crypto.randomUUID()
    const gate = backend.automationsExplicitGate(stored)
    if (gate === "blocked_full") {
      return backend.automationsExplicitBlockedReceipt<RunReceipt>(stored, {
        runID, requestID, at, trigger, decision: gate,
      })
    }
    const decision = backend.automationsExplicitScopeGate(stored, await this.options.scope())
    if (decision === "blocked_scope") {
      const receipt = backend.automationsExplicitBlockedReceipt<RunReceipt>(stored, {
        runID, requestID, at, trigger, decision,
      })
      if (backend.automationsReceiptPending(receipt)) await this.options.scheduleDelivery?.(at)
      return receipt
    }
    const turn = await this.queuedTurn(task, at)
    const owner = backend.automationsQueueOwner<AutomationQueueOwner>(stored, trigger, runID)
    const outcome = await this.options.enqueueOwned(task, turn, owner)
    const receipt = backend.automationsAdmissionReceipt<RunReceipt>({
      stored, outcome, turn, runID, requestID, trigger, rule: stored.rule, localDate: null, dueAt: null, at,
    })
    if (backend.automationsReceiptPending(receipt)) await this.options.scheduleDelivery?.(at)
    return receipt
  }

  private async queuedTurn(task: string, acceptedAt: number): Promise<TurnRecord> {
    const digest = await turnDigest({ text: task, delivery: "automation" })
    return newTurn({ delivery: "queue", digest, state: "queued", acceptedAt })
  }

  private async scheduleReceiptDelivery(receipt: RunReceipt, at: number): Promise<void> {
    if (backend.automationsReceiptPending(receipt)) await this.options.scheduleDelivery?.(at)
  }

  private async processWake(txn: DurableObjectTransaction, wake: Partial<AutomationWakeFence>): Promise<void> {
    const stored = await txn.get<StoredAutomation>(STORAGE_KEY)
    if (!stored) return
    const gate = backend.automationsWakeGate(stored, wake)
    if (gate === "arm") { await this.arm(stored); return }
    if (gate === "cancel") { await this.options.cancel(); return }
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
    if (backend.automationsDeliveryFull(stored)) {
      const runID = crypto.randomUUID()
      return backend.automationsOccurrenceBlockedFull<RunReceipt>(stored, runID, occurrence, now)
    }
    const decision = backend.automationsOccurrenceDecision(stored, await this.options.scope(), occurrence)
    if (decision === "blocked_scope" || decision === "skipped_missed") {
      const runID = crypto.randomUUID()
      return backend.automationsScheduledReceipt<RunReceipt>(stored, {
        runID, localDate: occurrence.localDate, dueAt: occurrence.dueAt, at: now,
        decision,
      })
    }
    const runID = crypto.randomUUID()
    const turn = await this.queuedTurn(stored.rule.task, now)
    const owner = backend.automationsQueueOwner<AutomationQueueOwner>(stored, "scheduled", runID)
    const outcome = await this.options.enqueueOwned(stored.rule.task, turn, owner)
    return backend.automationsAdmissionReceipt<RunReceipt>({
      stored, outcome, turn, runID, requestID: null, trigger: "scheduled", rule: stored.rule,
      localDate: occurrence.localDate, dueAt: occurrence.dueAt, at: now,
    })
  }

  private async arm(stored: StoredAutomation, at?: number): Promise<void> {
    if (!backend.automationsRuleEnabled(stored.rule)) { await this.options.cancel(); return }
    const plan = planDailySchedule(stored.rule, { now: this.now(), processedThrough: stored.processedThrough })
    const decision = backend.automationsArmPlan(stored.rule, at, plan)
    if (decision.action === "cancel" || !decision.fence) { await this.options.cancel(); return }
    await this.options.schedule(decision.at, decision.fence)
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
