import { z } from "zod"
import { newTurn, turnDigest, type TurnRecord } from "../turns"
import { parseDailyScheduleRule, planDailySchedule, type DailyScheduleRule } from "../automation-schedule"
import type { AutomationQueueOwner, AutomationScope, ConversationState } from "../conversation-state"
import type { QueueAdmissionOutcome } from "./admissions"
import type { AutomationRun, AutomationStatus } from "../workspace-automation"
import { GITHUB_REVIEW_PREVIEW_PATH } from "../github-review-preview-contract"
import { githubReviewPreview } from "../github-review-preview"
import type { WorkspaceRepositoryBinding } from "../workspace-repository"
import { readWorkspaceRemoteHead } from "../workspace-publication"
import type { WorkspaceProfile } from "../workspace-profile"
import { resolveSlackDestination, verifySlackRoot, type SlackDestinationBindings } from "../slack-automation-destination"
import { SLACK_DESTINATION_VERIFY_PATH, slackDestinationExpectation, type SlackAutomationDestination, type SlackDestinationExpectation } from "../slack-automation-destination-contract"
import { readBoundedJsonResponse } from "../http-json"

const STORAGE_KEY = "conversationAutomation"
const RECEIPT_LIMIT = 200

export type { AutomationQueueOwner, AutomationScope } from "../conversation-state"

export interface AutomationWakeFence {
  automationRuleID: string
  automationRevision: number
}

export type AutomationBlock = "budget_denied" | "scope_changed" | "repository_unavailable" | "session_unavailable"

interface RunReceipt extends AutomationRun {
  requestID?: string
}

interface StoredAutomation {
  rule: DailyScheduleRule
  scope: AutomationScope
  processedThrough?: string
  runs: RunReceipt[]
}

interface AutomationOptions {
  storage: DurableObjectStorage
  withLock: <T>(task: () => Promise<T>) => Promise<T>
  scope: () => Promise<AutomationScope | null>
  review: {
    binding: () => Promise<WorkspaceRepositoryBinding | undefined>
    token: () => Promise<string | undefined>
  }
  slackDestination?: () => SlackDestinationBindings
  enqueueOwned: (text: string, turn: TurnRecord, automation: AutomationQueueOwner) => Promise<QueueAdmissionOutcome>
  queuedRunIDs?: () => Promise<readonly string[]>
  schedule: (at: number, fence: AutomationWakeFence) => Promise<void>
  cancel: () => Promise<void>
  now?: () => number
}

const uuidSchema = z.string().uuid()
const saveSchema = z.strictObject({
  expectedRevision: z.number().int().positive().nullable(),
  expectedProfileID: z.string().min(1),
  expectedBindingID: z.string().min(1).nullable(),
  task: z.string().trim().min(1),
  localTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
  timeZone: z.string().min(1),
  enabled: z.boolean(),
  missedRunPolicy: z.enum(["skip", "catch-up-once"]).optional(),
})
const runSchema = z.strictObject({ requestID: uuidSchema })
const previewSchema = z.strictObject({ localTime: saveSchema.shape.localTime, timeZone: saveSchema.shape.timeZone })

export function isAutomationRead(method: string, path: string): boolean {
  return (method === "GET" && path === "/workspace/automation") ||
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
  token(): Promise<string | undefined>
}): Promise<"scope_changed" | "repository_unavailable" | null> {
  if (!sameAutomationScope(await options.scope(), owner.scope)) return "scope_changed"
  if (owner.scope.bindingID === null) return null
  const binding = await options.binding()
  if (!binding || binding.bindingID !== owner.scope.bindingID) return "scope_changed"
  try {
    const head = await readWorkspaceRemoteHead({ repository: binding.repository, branch: binding.baseBranch, token: await options.token() })
    return head === null ? "repository_unavailable" : null
  } catch { return "repository_unavailable" }
}

function bounded(runs: RunReceipt[], queuedRunIDs: readonly string[] = []): RunReceipt[] {
  const queued = new Set(queuedRunIDs)
  const live = runs.filter((run) => queued.has(run.runID))
  const liveIDs = new Set(live.map((run) => run.runID))
  return [...runs.filter((run) => !liveIDs.has(run.runID)).slice(-RECEIPT_LIMIT), ...live]
}

function savedRule(input: z.infer<typeof saveSchema>, prior: StoredAutomation | undefined, now: number): DailyScheduleRule {
  const unchanged = prior !== undefined && savedSettings(input) === JSON.stringify([
    prior.scope.profileID, prior.scope.bindingID, prior.rule.task, prior.rule.localTime, prior.rule.timeZone,
    prior.rule.enabled, prior.rule.missedRunPolicy,
  ])
  return parseDailyScheduleRule({
    schemaVersion: 1,
    ruleID: prior?.rule.ruleID ?? crypto.randomUUID(),
    revision: prior ? prior.rule.revision + (unchanged ? 0 : 1) : 1,
    effectiveAt: unchanged ? prior.rule.effectiveAt : now,
    task: input.task,
    localTime: input.localTime,
    timeZone: input.timeZone,
    enabled: input.enabled,
    missedRunPolicy: input.missedRunPolicy ?? "skip",
  })
}

function savedSettings(input: z.infer<typeof saveSchema>): string {
  return JSON.stringify([input.expectedProfileID, input.expectedBindingID, input.task, input.localTime,
    input.timeZone, input.enabled, input.missedRunPolicy ?? "skip"])
}

function publicRun(run: RunReceipt): AutomationRun {
  return {
    runID: run.runID,
    trigger: run.trigger,
    ruleID: run.ruleID,
    ruleRevision: run.ruleRevision,
    localDate: run.localDate,
    dueAt: run.dueAt,
    at: run.at,
    status: run.status,
    ...(run.turnID ? { turnID: run.turnID } : {}),
    ...(run.reason ? { reason: run.reason } : {}),
  }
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
  constructor(private readonly options: AutomationOptions) {}

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname
    if (path === "/workspace/automation/preview") return this.preview(request)
    if (path === GITHUB_REVIEW_PREVIEW_PATH) return this.previewReview(request)
    if (path === SLACK_DESTINATION_VERIFY_PATH) return this.verifyDestination(request)
    if (path === "/workspace/automation/run") return this.manualRunRequest(request)
    if (path !== "/workspace/automation") return new Response("not found", { status: 404 })
    if (request.method === "GET") return this.read()
    if (request.method === "PUT") {
      const input = saveSchema.safeParse(await request.json().catch(() => null))
      if (!input.success) return response({ error: "Invalid automation settings." }, 400)
      return this.options.withLock(() => this.save(input.data))
    }
    return new Response("method not allowed", { status: 405, headers: { allow: "GET, PUT" } })
  }

  private async manualRunRequest(request: Request): Promise<Response> {
    if (request.method !== "POST") return new Response("method not allowed", { status: 405, headers: { allow: "POST" } })
    const input = runSchema.safeParse(await request.json().catch(() => null))
    if (!input.success) return response({ error: "A UUID requestID is required." }, 400)
    return this.options.withLock(() => this.runNow(input.data.requestID))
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
    if (!input.success) return response({ error: "Enter a daily time and an IANA time zone." }, 400)
    const stored = await this.options.storage.get<StoredAutomation>(STORAGE_KEY)
    const now = this.now()
    try {
      const plan = planDailySchedule({ schemaVersion: 1, ruleID: "preview", revision: 1, task: "Preview", enabled: true,
        effectiveAt: now, ...input.data }, { now, processedThrough: stored?.processedThrough })
      return response({ nextRun: plan.next })
    } catch {
      return response({ error: "Enter a valid IANA time zone, such as America/Toronto." }, 400)
    }
  }

  async automatic(wake: Partial<AutomationWakeFence>): Promise<undefined> {
    return this.options.withLock(async () => {
      // Publish the queue entry, receipt, processed date, and next wake together.
      await this.options.storage.transaction((txn) => this.processWake(txn, wake))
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

  async clear(): Promise<void> {
    await this.options.storage.transaction(async (txn) => {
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
    stored.runs[index] = { ...current, status: "blocked", reason }
    await this.options.storage.put(STORAGE_KEY, stored)
  }

  private destinationView(scope: AutomationScope | null) {
    return resolveSlackDestination(this.options.slackDestination?.(), scope)?.view
  }

  private async read(): Promise<Response> {
    const stored = await this.options.storage.get<StoredAutomation>(STORAGE_KEY)
    if (!stored) {
      const scope = await this.options.scope()
      const destination = this.destinationView(scope)
      return response({ rule: null, scope, nextRun: null, runs: [], ...(destination ? { slackDestination: destination } : {}) })
    }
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

  private view(stored: StoredAutomation, destination?: SlackAutomationDestination): Response {
    const plan = stored.rule.enabled
      ? planDailySchedule(stored.rule, { now: this.now(), processedThrough: stored.processedThrough }) : null
    const status: AutomationStatus = {
      rule: stored.rule,
      scope: stored.scope,
      nextRun: plan?.due ?? (plan?.next ? { ...plan.next, disposition: "scheduled" } : null),
      ...(destination ? { slackDestination: destination } : {}),
      runs: [...stored.runs].sort((left, right) => right.at - left.at).map(publicRun),
    }
    return response(status)
  }

  private async save(input: z.infer<typeof saveSchema>): Promise<Response> {
    const prepared = await this.prepareSave(input)
    if (prepared instanceof Response) return prepared
    const { rule, stored } = prepared
    await this.options.storage.transaction(async (txn) => {
      await txn.put(STORAGE_KEY, stored)
      if (rule.enabled) await this.arm(stored)
      else await this.options.cancel()
    })
    return this.view(stored, this.destinationView(stored.scope))
  }

  private async prepareSave(input: z.infer<typeof saveSchema>): Promise<Response | { rule: DailyScheduleRule; stored: StoredAutomation }> {
    const prepared = await this.prepareRule(input)
    if (prepared instanceof Response) return prepared
    const { currentScope, prior, rule } = prepared
    const stored: StoredAutomation = { rule, scope: currentScope, ...(prior?.processedThrough ? { processedThrough: prior.processedThrough } : {}),
      runs: bounded(prior?.runs ?? [], await this.options.queuedRunIDs?.() ?? []) }
    return { rule, stored }
  }

  private async prepareRule(input: z.infer<typeof saveSchema>): Promise<Response | {
    currentScope: AutomationScope
    prior: StoredAutomation | undefined
    rule: DailyScheduleRule
  }> {
    const currentScope = await this.options.scope()
    const expected: AutomationScope = { profileID: input.expectedProfileID, bindingID: input.expectedBindingID }
    if (!currentScope || !sameAutomationScope(expected, currentScope)) return response({ error: "The active workspace scope changed." }, 409)
    const prior = await this.options.storage.get<StoredAutomation>(STORAGE_KEY)
    if ((prior?.rule.revision ?? null) !== input.expectedRevision) return response({ error: "The automation revision is stale." }, 409)
    let rule: DailyScheduleRule
    try {
      rule = savedRule(input, prior, this.now())
    } catch {
      return response({ error: "Invalid automation schedule or time zone." }, 400)
    }
    return { currentScope, prior, rule }
  }

  private async runNow(requestID: string): Promise<Response> {
    return this.options.storage.transaction(async (txn) => {
      const stored = await txn.get<StoredAutomation>(STORAGE_KEY)
      if (!stored) return response({ error: "Save an automation before running it." }, 409)
      const prior = stored.runs.find((run) => run.trigger === "manual" && run.requestID === requestID)
      if (prior) return response({ run: publicRun(prior) })
      const run = await this.manualReceipt(stored, requestID)
      stored.runs = bounded([...stored.runs, run], await this.options.queuedRunIDs?.() ?? [])
      await txn.put(STORAGE_KEY, stored)
      return response({ run: publicRun(run) })
    })
  }

  private async manualReceipt(stored: StoredAutomation, requestID: string): Promise<RunReceipt> {
    const at = this.now()
    const runID = crypto.randomUUID()
    if (!sameAutomationScope(stored.scope, await this.options.scope())) {
      return { runID, requestID, at, trigger: "manual", ruleID: stored.rule.ruleID, ruleRevision: stored.rule.revision,
        localDate: null, dueAt: null, status: "blocked", reason: "scope_changed" }
    }
    const turn = await this.queuedTurn(stored.rule.task, at)
    const outcome = await this.options.enqueueOwned(stored.rule.task, turn, { runID, scope: stored.scope })
    return receiptForAdmission({ outcome, turn, runID, requestID, trigger: "manual", rule: stored.rule,
      localDate: null, dueAt: null, at })
  }

  private async queuedTurn(task: string, acceptedAt: number): Promise<TurnRecord> {
    const digest = await turnDigest({ text: task, delivery: "automation" })
    return newTurn({ delivery: "queue", digest, state: "queued", acceptedAt })
  }

  private scheduledReceipt(input: { stored: StoredAutomation; localDate: string; dueAt: number; at: number;
    status: RunReceipt["status"]; reason: string }): RunReceipt {
    return { runID: crypto.randomUUID(), trigger: "scheduled", ruleID: input.stored.rule.ruleID,
      ruleRevision: input.stored.rule.revision, localDate: input.localDate, dueAt: input.dueAt,
      status: input.status, reason: input.reason, at: input.at }
  }

  private async processWake(txn: DurableObjectTransaction, wake: Partial<AutomationWakeFence>): Promise<void> {
    const stored = await txn.get<StoredAutomation>(STORAGE_KEY)
    if (!stored) return
    const currentFence = fence(stored.rule)
    if (wake.automationRuleID !== currentFence.automationRuleID || wake.automationRevision !== currentFence.automationRevision) {
      await this.arm(stored)
      return
    }
    if (!stored.rule.enabled) { await this.options.cancel(); return }
    const now = this.now()
    const plan = planDailySchedule(stored.rule, { now, processedThrough: stored.processedThrough })
    if (!plan.due) { await this.arm(stored, plan.next?.dueAt); return }
    const occurrence = plan.due
    const receipt = await this.occurrenceReceipt(stored, occurrence, now)
    stored.processedThrough = occurrence.localDate
    stored.runs = bounded([...stored.runs, receipt], await this.options.queuedRunIDs?.() ?? [])
    await txn.put(STORAGE_KEY, stored)
    const after = planDailySchedule(stored.rule, { now: this.now(), processedThrough: stored.processedThrough })
    await this.arm(stored, after.next?.dueAt)
  }

  private async occurrenceReceipt(
    stored: StoredAutomation,
    occurrence: NonNullable<ReturnType<typeof planDailySchedule>["due"]>,
    now: number,
  ): Promise<RunReceipt> {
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
    return receiptForAdmission({ outcome, turn, runID, trigger: "scheduled", rule: stored.rule,
      localDate: occurrence.localDate, dueAt: occurrence.dueAt, at: now })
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
