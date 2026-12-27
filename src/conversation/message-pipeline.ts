import { createHash } from "node:crypto"
import type { NativeExecutionUsage } from "./native-execution-usage"
import type { BudgetReservationResult } from "./budget-reservations"
import { ownsDispatchNotice, type AcceptedDispatch, type ConversationAdmissions, type QueueAdmissionOutcome } from "./admissions"
import type { ConversationDeliveryControls, DeliveryControlResult } from "./delivery-controls"
import { parseNativeCheckGrant, type MessageRequest } from "./requests"
import type { ConversationEvent } from "../events"
import type { HarnessSettings } from "../settings"
import { ConversationStore, type KeyValueStorage, type Transport, type SlackTarget, type BudgetReservation, type ConversationState } from "../state"
import { isTerminalTurn, publicTurn, turnByID, turnDigest, waitingKey, TURN_KEY_WINDOW_MS, TURN_RETENTION_COUNT, TURN_RETENTION_MS, type TurnBeginResult, type TurnRecord } from "../turns"
import { logEvent } from "../log"
import { isTurnModel } from "../turn-model"
import { parseMessageWorkOrder, workOrderPrompt, type WorkOrder } from "../work-order"
import { delegationPrompt, parseDelegationSubmission, type DelegationEnvelope } from "../delegation"
import { isApiKeyCaller, callerFromRequest, type TrustedCaller } from "../caller-context"
import { createDelegationRecord, pruneExpiredDelegationRecords, type DelegationRecord } from "../delegation-ledger"
import { parseConversationKey } from "../tenancy"
import { repositoryConflictDetail, WorkspaceRepositoryConflictError, WorkspaceRepositoryImportUnavailableError } from "../workspace-repository"
import { describeRevision, submitWorkspaceRevision, waitingRevisionReceipt, type RevisionSubmission } from "./workspace-revision"
import type { OperatorNativeCheckGrants } from "./native-check-grants"
import { LeaseQuotaRefusedError } from "./lease-state"
import { quotaRefusalResponse, quotaUnavailableResponse } from "../tenancy-quota"
import type { QuotaAdmissionCheck } from "../tenancy-quota-integration"
import {
  queueAcceptedReceipt,
  queueRefusalReceipt,
  refusedTurnReceipt,
  turnConflictReceipt,
} from "./turn-replies"

import { messagePipelineBackend as backend } from "../blood/api-message-pipeline"
import type { MessageEffectJson, MessageMaintenanceGateJson } from "../blood/api-message-pipeline"

type EnqueueOptions = NonNullable<Parameters<ConversationAdmissions["enqueue"]>[2]>
type RefusedQueueOutcome = Extract<QueueAdmissionOutcome, { kind: "replayed" | "conflict" | "expired" }>

type MessageDelivery = NonNullable<MessageRequest["delivery"]>

/** One message that passed validation; nothing here re-reads the request body. */
interface TurnMessage {
  input: MessageRequest
  text: string
  prompt: string
  delivery: MessageDelivery
  idempotencyKey?: string
  digest: string
  model?: string
  workOrder?: WorkOrder
  delegation?: DelegationEnvelope
  revision?: RevisionSubmission
}

interface Session {
  sessionID: string
  baseline?: string
}

type HttpDispatch = AcceptedDispatch & Session & { turnID: string }

type Parsed<T> = { ok: true; value: T } | { ok: false; response: Response }
type ParsedMessage = { text: string; delivery: MessageDelivery; model?: string; workOrder?: WorkOrder; delegation?: DelegationEnvelope }

export interface ConversationMessagePipelineOptions {
  rememberBrowserRequest?(creator: string, key: string): Promise<void>
  nativeUsage?: Pick<NativeExecutionUsage, "get" | "getMany">
  store: ConversationStore
  admissions: ConversationAdmissions
  deliveryControls: Pick<ConversationDeliveryControls, "steer" | "stop" | "lookupControl">
  sessions: {
    ensure(text: string, transport: Transport, slack?: SlackTarget, requestedModel?: string): Promise<string>
    baseline(sessionID: string): Promise<string | undefined>
  }
  recovery: {
    providerRepairPending(): Promise<boolean>
    workspacePending(): Promise<boolean>
    upgradePending(): Promise<boolean>
  }
  budget: {
    acquire(): Promise<BudgetReservationResult>
    dispatch(reservation: BudgetReservation, baseline: string | undefined): Promise<boolean>
  }
  quota?: {
    preflight(): Promise<QuotaAdmissionCheck | { kind: "skipped" }>
  }
  prompt(sessionID: string, text: string, operationID: string, source: "http", reservationDate?: string): Promise<void>
  deliver(event: ConversationEvent, options: { slackOwner: (state: ConversationState) => boolean }): Promise<void>
  count(name: string): Promise<void>
  settings(): Promise<Pick<HarnessSettings, "streaming">>
  startStream(sessionID: string): void
  nativeCheckGrants?: OperatorNativeCheckGrants
  storage?: KeyValueStorage
  conversationKey?: string
}

/**
 * The HTTP message pipeline for one conversation: validate, then either steer or
 * interrupt the active turn, or start a turn of its own. Turn identity lives in
 * `./turn-replies`; this class only orders the side effects.
 */
export class ConversationMessagePipeline {
  constructor(private readonly options: ConversationMessagePipelineOptions) {}

  async handle(input: MessageRequest, request?: Request): Promise<Response> {
    const identity = await this.parseIdentity(input)
    if (!identity.ok) return identity.response
    const message = identity.value
    const caller = request ? callerFromRequest(request) : undefined
    if (message.delegation && !isApiKeyCaller(caller)) {
      return Response.json({ ok: false, error: "delegation_requires_api_key" }, { status: 403 })
    }
    const prior = await this.priorMessage(message)
    if (prior) return prior
    if (message.revision) return (await this.maintenance("queue")) ?? submitWorkspaceRevision(this.options, message.revision)
    if (message.delivery !== "queue") return (await this.maintenance(message.delivery)) ?? this.deliveryMessage(message)
    return this.queueMessage(message, caller)
  }

  /** Lookup an existing submission key only. This path cannot admit or wake work. */
  async replay(input: MessageRequest): Promise<Response> {
    const identity = await this.parseIdentity(input)
    if (!identity.ok) return identity.response
    const message = identity.value
    if (!message.idempotencyKey) return Response.json({ ok: false, error: "idempotencyKey is required" }, { status: 400 })
    const prior = await this.priorMessage(message)
    if (prior) return prior
    const plan = backend.messageReplayMissingResponse({})
    return Response.json(plan.body, { status: plan.status })
  }

  private async parseIdentity(input: MessageRequest): Promise<Parsed<TurnMessage>> {
    const body = messageBody(input)
    if (!body.ok) return body
    const key = messageKey(input.idempotencyKey)
    if (!key.ok) return key
    const grantError = nativeCheckGrantError(input, body.value, key.value, {
      grants: Boolean(this.options.nativeCheckGrants), writer: Boolean(this.options.nativeCheckGrants?.writeAvailable),
    })
    return grantError ? { ok: false, response: grantError } : describeMessage(input, body.value, key.value)
  }

  /** Gate new work and runtime controls. An accepted queue receipt remains readable. */
  private async maintenance(delivery: MessageDelivery): Promise<Response | undefined> {
    return this.nextGate(backend.messageMaintenancePlan({ delivery }).gates, 0)
  }

  private async nextGate(gates: readonly MessageMaintenanceGateJson[], index: number): Promise<Response | undefined> {
    const gate = gates[index]
    if (!gate) return undefined
    const pending = gate.kind === "provider_repair"
      ? await this.options.recovery.providerRepairPending()
      : gate.kind === "workspace"
        ? await this.options.recovery.workspacePending()
        : await this.options.recovery.upgradePending()
    if (pending) return Response.json(gate.body, { status: gate.status })
    return this.nextGate(gates, index + 1)
  }

  private async priorMessage(message: TurnMessage): Promise<Response | undefined> {
    const key = message.idempotencyKey
    if (!key) return undefined
    const control = await this.options.deliveryControls.lookupControl({ key, digest: message.digest }, message.delivery)
    if (control) return this.controlResponse(control, true)
    if (message.delivery !== "queue") return undefined
    const prior = await this.options.store.lookupTurnKey(key, message.digest)
    if (prior) return this.replayMessage(message, key, prior)
    const eventID = "msg:" + key
    const [state, marked] = await Promise.all([this.options.store.get(), this.options.store.isTombstoned(eventID, true)])
    if (marked || state.seen.includes(eventID)) {
      return Response.json({ ok: false, error: "idempotency_conflict" }, { status: 409 })
    }
    if (message.revision) return waitingRevisionReceipt(this.options.store, state, message.revision)
    return this.waitingQueueReceipt(state, key, message)
  }

  /** A waiting key alone cannot prove which content or queue operation was accepted. */
  private waitingQueueReceipt(state: ConversationState, key: string, message: TurnMessage) {
    const prior = waitingKey(state, key, state.queue?.length ?? 0, message.digest)
    if (!prior) return undefined
    return prior.kind === "enqueued" ? turnConflictReceipt("") : this.replayMessage(message, key, prior)
  }

  private async deliveryMessage(message: TurnMessage): Promise<Response> {
    const key = message.idempotencyKey
    const identity = key ? { key, digest: message.digest } : undefined
    const result = message.delivery === "steer"
      ? await this.options.deliveryControls.steer(message.prompt, identity)
      : await this.options.deliveryControls.stop(message.prompt, {
        requireActive: true, replaceQueue: message.input.replaceQueue, identity,
      })
    return this.controlResponse(result, !!identity)
  }

  private async controlResponse(result: DeliveryControlResult, keyed: boolean): Promise<Response> {
    let turn: TurnRecord | undefined
    if (result.ok && result.delivery === "steer") {
      if (!keyed) turn = await this.activeTurn()
      else if (result.turnID) turn = await this.options.store.getTurn(result.turnID).catch(() => undefined)
    }
    const response = backend.messageDeliveryResponse({ result, publicTurn: turn ? publicTurn(turn) : null })
    return Response.json(response.body, { status: response.status })
  }

  private async activeTurn(): Promise<TurnRecord | undefined> {
    const state = await this.options.store.get()
    const turnID = state.turnID
    if (!turnID) return undefined
    return this.options.store.getTurn(turnID)
  }

  private async queueMessage(message: TurnMessage, caller?: TrustedCaller): Promise<Response> {
    const blocked = await this.maintenance("queue")
    if (blocked) return blocked
    if (message.input.browserCreator && message.idempotencyKey) {
      // The caller can lose the response after admission. Make the candidate discoverable first.
      try {
        if (!this.options.rememberBrowserRequest) throw new Error("Missing request index")
        await this.options.rememberBrowserRequest(message.input.browserCreator, message.idempotencyKey)
      } catch {
        return Response.json({ error: "request_index_unavailable" }, { status: 503 })
      }
    }
    // Structured orders, delegations and explicit model preparation use a durable queue receipt first.
    const action = backend.messageQueuePlan({
      priorPresent: false,
      replaceQueue: message.input.replaceQueue, model: message.model, workOrder: message.workOrder,
    }).action
    if (action === "queued" || message.delegation) {
      return this.queuedReceipt(message, caller)
    }
    return this.admitImmediately(message)
  }

  private async admitImmediately(message: TurnMessage): Promise<Response> {
    const quota = await this.options.quota?.preflight()
    if (quota?.kind === "refused") return quotaRefusalResponse(quota.refusal)
    if (quota?.kind === "unavailable") return quotaUnavailableResponse()
    const key = message.idempotencyKey
    const turn = this.messageTurn(message, "accepted")
    const decision: { refused?: Exclude<TurnBeginResult, { kind: "created" }> } = {}
    const claimed = await this.options.admissions.claim(async scope => {
      const begun = await scope.store.beginTurn(turn, { key, active: true })
      const claim = backend.messageClaimDecision({
        begunKind: begun.kind,
        ...(message.input.nativeCheckGrant !== undefined ? { hasGrant: message.input.nativeCheckGrant } : {}),
        ...(key !== undefined ? { key } : {}),
      })
      if (claim.action !== "created") {
        if (begun.kind !== "created") decision.refused = begun
        return false
      }
      if (claim.reserveGrant && message.input.nativeCheckGrant && key) {
        await this.options.nativeCheckGrants?.reserveAdmission(turn.id, key, message.input.nativeCheckGrant, scope)
      }
      return true
    })
    if (decision.refused) return refusedTurnReceipt(this.options.store, decision.refused, this.options.nativeUsage)
    const outcome = backend.messageAdmitOutcome({
      refused: false,
      hasGrant: message.input.nativeCheckGrant ?? null,
      claimed,
    })
    if (outcome.action === "grant-refusal") return this.grantRefusal("admit")
    if (outcome.action === "dispatch") return this.dispatch(message, turn)
    return this.queuedReceipt(message)
  }

  private grantRefusal(kind: "admit" | "replay"): Response {
    const plan = backend.messageGrantRefusalResponse({ kind })
    return Response.json(plan.body, { status: plan.status })
  }

  private async replayMessage(message: TurnMessage, key: string | undefined,
    prior: Exclude<TurnBeginResult, { kind: "created" }>): Promise<Response> {
    const gateInput = {
      hasGrant: Boolean(message.input.nativeCheckGrant),
      priorKind: prior.kind,
      ...(key !== undefined ? { key } : {}),
    }
    let gate = backend.messageReplayGate({ ...gateInput, checked: false })
    if (gate.action === "check-grant" && prior.kind === "replayed" && key && message.input.nativeCheckGrant) {
      const allowed = await this.options.nativeCheckGrants?.hasAdmissionGrant(
        prior.turn.id, key, message.input.nativeCheckGrant,
      )
      gate = backend.messageReplayGate({ ...gateInput, checked: true, allowed: Boolean(allowed) })
    }
    if (gate.action === "grant-unavailable") return Response.json(gate.body, { status: gate.status })
    return refusedTurnReceipt(this.options.store, prior, this.options.nativeUsage, this.options.storage)
  }

  private messageTurn(message: TurnMessage, state: "accepted" | "queued"): TurnRecord {
    const turn = backend.messageTurn<TurnRecord>({
      id: crypto.randomUUID(),
      now: Date.now(),
      state,
      digest: message.digest,
      ...(message.model !== undefined ? { model: message.model } : {}),
      nativeUsage: Boolean(this.options.nativeUsage),
      grant: message.input.nativeCheckGrant ?? null,
    })
    if (message.input.browserCreator && message.idempotencyKey) turn.browserCreator = message.input.browserCreator
    return turn
  }

  private async queuedReceipt(message: TurnMessage, caller?: TrustedCaller): Promise<Response> {
    const queuedTurn = this.messageTurn(message, "queued")
    const delegation = this.delegationFor(message, queuedTurn, caller)
    if (delegation instanceof Response) return delegation
    const result = await this.enqueueQueued(message, queuedTurn, delegation)
    return this.queuedReceiptResponse(result, message, queuedTurn, delegation)
  }

  private delegationFor(message: TurnMessage, queuedTurn: TurnRecord, caller?: TrustedCaller): DelegationRecord | Response | undefined {
    if (!message.delegation) return undefined
    const record = caller ? this.delegationRecord(message, queuedTurn, caller) : undefined
    return record ?? Response.json({ ok: false, error: "delegation_unavailable" }, { status: 503 })
  }

  private enqueueQueued(message: TurnMessage, queuedTurn: TurnRecord, delegation?: DelegationRecord): Promise<QueueAdmissionOutcome> {
    const prune = delegation && this.options.storage
      ? pruneExpiredDelegationRecords(this.options.storage).catch(() => undefined) : Promise.resolve()
    const options = backend.messageEnqueueOptions<EnqueueOptions>({
      ...(message.input.branchBindingID !== undefined ? { branchBindingID: message.input.branchBindingID } : {}),
      ...(message.input.replaceQueue !== undefined ? { replaceQueue: message.input.replaceQueue } : {}),
      ...(message.idempotencyKey !== undefined ? { idempotencyKey: message.idempotencyKey } : {}),
      turn: queuedTurn,
      ...(message.workOrder !== undefined ? { workOrder: message.workOrder } : {}),
    })
    if (delegation) options.delegation = delegation
    return prune.then(() => this.options.admissions.enqueue(message.prompt, undefined, options))
  }

  private async queuedReceiptResponse(
    result: QueueAdmissionOutcome,
    message: TurnMessage,
    queuedTurn: TurnRecord,
    delegation?: DelegationRecord,
  ): Promise<Response> {
    if (isRefusedQueueOutcome(result)) {
      return refusedTurnReceipt(this.options.store, result, this.options.nativeUsage, this.options.storage)
    }
    if (!isAcceptedQueueOutcome(result)) return queueRefusalReceipt(result)
    // The admission lock may have found a legacy entry after the initial lookup.
    if (result.duplicate && !result.turn) return turnConflictReceipt("")
    const state = delegation ? await this.options.store.get() : undefined
    return queueAcceptedReceipt(result, queuedTurn, message.workOrder,
      delegation ? { record: delegation, state } : undefined)
  }

  private delegationRecord(message: TurnMessage, turn: TurnRecord, caller: TrustedCaller): DelegationRecord | undefined {
    if (!message.delegation || !isApiKeyCaller(caller)) return undefined
    const conversation = this.options.conversationKey
    if (!conversation || !this.options.storage) return undefined
    const agent = parseConversationKey(conversation)
    const scope = caller.scope
    return createDelegationRecord({
      conversation,
      turnID: turn.id,
      digest: turn.digest,
      acceptedAt: turn.acceptedAt,
      actor: caller,
      tenantID: agent?.tenantID ?? scope.tenantID,
      agentID: agent?.agentID ?? scope.agentID,
      scopeKind: scope.kind,
      retention: {
        turnCount: TURN_RETENTION_COUNT,
        turnWindowMs: TURN_RETENTION_MS,
        keyWindowMs: TURN_KEY_WINDOW_MS,
      },
      envelope: message.delegation,
    })
  }

  /**
   * The turn exists; from here every failure must abandon it rather than leave a
   * ghost. Nothing is charged until the budget hold is dispatched.
   */
  private async dispatch(message: TurnMessage, turn: TurnRecord): Promise<Response> {
    const generation = this.options.admissions.generation
    const session = await this.ensureSession(message, turn)
    if (session instanceof Response) return session
    const reservation = await this.options.budget.acquire()
    if (reservation.kind !== "granted") return this.refuseReservation(reservation, message, turn)
    if (!(await this.options.budget.dispatch(reservation.reservation, session.baseline))) {
      const plan = backend.messageDispatchFailurePlan()
      await this.runEffects(plan.effects, message, turn)
      return Response.json(plan.response.body, { status: plan.response.status })
    }
    return this.promptTurn(message.prompt, {
      ...session, generation, turnID: turn.id, detachOnAmbiguity: true,
      reservationID: reservation.reservation.reservationID, reservationDate: reservation.reservation.date,
    })
  }

  private async ensureSession(message: TurnMessage, turn: TurnRecord): Promise<Session | Response> {
    try {
      const sessionID = await this.options.sessions.ensure(
        message.text,
        message.input.transport ?? "http",
        message.input.slack,
      )
      return { sessionID, baseline: await this.options.sessions.baseline(sessionID) }
    } catch (error) {
      const plan = this.sessionFailurePlan(error)
      await this.runEffects(plan.effects, message, turn)
      if (plan.response) return Response.json(plan.response.body, { status: plan.response.status })
      if (error instanceof LeaseQuotaRefusedError) return quotaRefusalResponse(error.refusal)
      return this.queuedReceipt(message)
    }
  }

  private sessionFailurePlan(error: unknown) {
    if (error instanceof WorkspaceRepositoryConflictError) {
      const detail = repositoryConflictDetail(error)
      return backend.messageSessionFailurePlan({
        kind: "repository_conflict",
        ...(detail === undefined ? {} : { detail }),
      })
    }
    if (error instanceof WorkspaceRepositoryImportUnavailableError) {
      return backend.messageSessionFailurePlan({
        kind: "repository_unavailable",
        message: error.message,
        code: error.code,
      })
    }
    return backend.messageSessionFailurePlan({ kind: "other" })
  }

  /** A refused hold leaves no turn behind: the key stays reusable for a retry. */
  private async refuseReservation(
    result: Exclude<BudgetReservationResult, { kind: "granted" }>,
    message: TurnMessage,
    turn: TurnRecord,
  ): Promise<Response> {
    const plan = backend.messageBudgetRefusalPlan({ result })
    await this.runEffects(plan.effects, message, turn)
    if (result.kind === "quota_refused") return quotaRefusalResponse(result.refusal)
    if (result.kind === "quota_unavailable") return quotaUnavailableResponse()
    if (result.kind === "denied") {
      const refusal = quotaRefusalResponse(result.refusal)
      const body = await refusal.json() as Record<string, unknown>
      return Response.json(
        {
          ...body,
          error: result.message,
          spentUSD: result.spentUSD,
          reservedUSD: result.reservedUSD,
          budgetUSD: result.budgetUSD,
        },
        { status: 429, headers: refusal.headers },
      )
    }
    return Response.json(plan.response.body, { status: plan.response.status })
  }

  /**
   * The durable dispatch marker is written, so any transport error is ambiguous:
   * keep the hold and never turn it into queueable work.
   */
  private async promptTurn(prompt: string, owner: HttpDispatch): Promise<Response> {
    try {
      await this.options.prompt(owner.sessionID, prompt, owner.reservationID, "http", owner.reservationDate)
    } catch (error) {
      return this.unknownDispatch(owner, error)
    }
    return this.accepted(owner)
  }

  private async unknownDispatch(owner: HttpDispatch, error: unknown): Promise<Response> {
    const recorded = await this.options.admissions.recordAccepted(owner.baseline, "ambiguous", owner)
    const slackOwner = (state: ConversationState) => ownsDispatchNotice(state, owner)
    const current = recorded !== false && slackOwner(await this.options.store.get())
    const message = current ? "prompt dispatch outcome is unknown; reservation retained" : "prompt dispatch outcome is unknown"
    if (current) await this.options.deliver({
      type: "error", turnID: owner.turnID,
      message: `${message}: ${error instanceof Error ? error.message : String(error)}`,
    }, { slackOwner }).catch(() => {})
    const turn = await this.receiptTurn(owner.turnID, current)
    return Response.json({ ok: false, error: message, turn }, { status: 502 })
  }

  /** The prompt is accepted; a bookkeeping or stream failure must not re-enqueue it. */
  private async accepted(owner: HttpDispatch): Promise<Response> {
    const current = await this.options.admissions.recordAccepted(owner.baseline, "acknowledged", owner)
    if (current !== false) {
      const settings = await this.options.settings().catch(() => undefined)
      if (settings?.streaming) {
        await this.options.admissions.startStreamIfCurrent(owner, () => this.options.startStream(owner.sessionID))
      }
    }
    const turn = await this.receiptTurn(owner.turnID, current !== false)
    const response = backend.messageAcceptedResponse({ sessionID: owner.sessionID, publicTurn: turn ?? null })
    return Response.json(response.body, { status: response.status })
  }

  /** A late callback still answers for its own turn, even if another turn now owns the hold. */
  private async receiptTurn(id: string, current: boolean) {
    const state = await this.options.store.get()
    const turn = turnByID(state, id)
    if (!turn) return undefined
    if (current && !isTerminalTurn(turn.state)) return publicTurn(turn)
    return publicTurn(turn, {
      activeReservationID: state.budgetReservation?.reservationID,
      nativeExecution: await this.options.nativeUsage?.get(id),
      completion: state.turnCompletion?.turnID === id ? state.turnCompletion : undefined,
    })
  }

  private async runEffects(effects: readonly MessageEffectJson[], message: TurnMessage, turn: TurnRecord): Promise<void> {
    // A failed admission must return to idle before its key becomes reusable.
    await effects.reduce(async (previous, effect) => {
      await previous
      await this.runEffect(effect, message, turn)
    }, Promise.resolve())
  }

  private async runEffect(effect: MessageEffectJson, message: TurnMessage, turn: TurnRecord): Promise<void> {
    switch (effect.type) {
      case "finish_local": this.options.admissions.finishLocal(); break
      case "advance_idle": await this.options.store.advance("idle"); break
      case "abandon": await this.options.store.abandonTurn(turn.id, message.idempotencyKey).catch(() => {}); break
      case "resume_dispatched": await this.options.admissions.resumeDispatched(); break
      case "count": void this.options.count(effect.name); break
      case "log_event": logEvent(effect.name, effect.fields); break
      case "patch": await this.options.store.patch(effect.patch as Partial<ConversationState>); break
      default: throw new Error("unexpected pre-dispatch effect")
    }
  }
}

function isRefusedQueueOutcome(result: QueueAdmissionOutcome): result is RefusedQueueOutcome {
  return backend.messageQueueResultAction({ kind: result.kind }).action === "refused"
}

function isAcceptedQueueOutcome(result: QueueAdmissionOutcome): result is Extract<QueueAdmissionOutcome, { kind: "enqueued" }> {
  return backend.messageQueueResultAction({ kind: result.kind }).action === "accepted"
}

/** Body shape is not guaranteed by the route; reject anything non-string early. */
async function describeMessage(input: MessageRequest, body: ParsedMessage, key?: string): Promise<Parsed<TurnMessage>> {
  const nativeCheckGrant = input.nativeCheckGrant === undefined ? undefined : parseNativeCheckGrant(input.nativeCheckGrant)
  const prompt = input.user ? `${input.user}: ${body.text}` : body.text
  const { workOrder, text, delivery, model, delegation } = body
  if (input.revision !== undefined) {
    const revision = await describeRevision(input, prompt, key)
    if (revision instanceof Response) return { ok: false, response: revision }
    return { ok: true, value: { input, text, delivery, idempotencyKey: revision.key, prompt, digest: revision.digest, revision } }
  }
  // Keep append receipts byte-compatible. Historical queue digests cannot prove replacement.
  const queueDelivery = key && input.replaceQueue ? "queue-replace" : "queue"
  const digest = delivery === "queue"
    ? await turnDigest({ text: prompt, delivery: queueDelivery, model, nativeCheckGrant, workOrder, delegation })
    : createHash("sha256").update(JSON.stringify([prompt.trim(), delivery, input.replaceQueue === true])).digest("hex")
  return { ok: true, value: { input, text, delivery, idempotencyKey: key, model, digest, workOrder, delegation,
    prompt: delegation ? delegationPrompt(prompt, delegation) : workOrder ? workOrderPrompt(prompt, workOrder) : prompt } }
}

function invalidDelivery(input: MessageRequest, delivery: string): boolean {
  if (!["queue", "steer", "interrupt"].includes(delivery)) return true
  if (input.replaceQueue !== undefined && typeof input.replaceQueue !== "boolean") return true
  return delivery === "steer" && input.replaceQueue !== undefined
}

function bodyDelegation(input: MessageRequest, text: string) {
  return parseDelegationSubmission({
    text, delegation: input.delegation, workOrder: input.workOrder, delivery: input.delivery,
    replaceQueue: input.replaceQueue, revision: input.revision, nativeCheckGrant: input.nativeCheckGrant,
    idempotencyKey: input.idempotencyKey,
  })
}

function messageBody(input: MessageRequest): Parsed<ParsedMessage> {
  const text = typeof input.text === "string" ? input.text.trim() : ""
  if (!text) return { ok: false, response: Response.json({ ok: false, error: "empty message" }, { status: 400 }) }
  const delivery = input.delivery ?? "queue"
  if (invalidDelivery(input, delivery)) {
    return { ok: false, response: Response.json({ ok: false, error: "invalid delivery options" }, { status: 400 }) }
  }
  const { order, error } = parseMessageWorkOrder(input, text)
  if (error) return { ok: false, response: Response.json({ ok: false, error }, { status: 400 }) }
  const delegation = bodyDelegation(input, text)
  if (delegation.error) {
    return { ok: false, response: Response.json({ ok: false, error: delegation.error }, { status: 400 }) }
  }
  return messageModel(input, { text, delivery, workOrder: order, delegation: delegation.envelope })
}

function messageModel(input: MessageRequest, body: ParsedMessage): Parsed<ParsedMessage> {
  if (input.model === undefined) return { ok: true, value: body }
  if (!isTurnModel(input.model) || body.delivery !== "queue" || input.revision !== undefined) {
    return { ok: false, response: Response.json({ ok: false, error: "invalid_turn_model" }, { status: 400 }) }
  }
  return { ok: true, value: { ...body, model: input.model } }
}

function messageKey(value: string | undefined): Parsed<string | undefined> {
  if (value === undefined) return { ok: true, value: undefined }
  if (typeof value !== "string" || !/^[A-Za-z0-9:_-]{1,128}$/.test(value)) {
    return { ok: false, response: Response.json({ ok: false, error: "invalid idempotencyKey" }, { status: 400 }) }
  }
  return { ok: true, value }
}

function validGrantAdmissionShape(input: MessageRequest, body: ParsedMessage, key: string | undefined): boolean {
  return Boolean(key) && body.delivery === "queue" && input.revision === undefined && input.model === undefined && input.replaceQueue === undefined
}

function nativeCheckGrantError(input: MessageRequest, body: ParsedMessage, key: string | undefined,
  availability: { grants: boolean; writer: boolean }): Response | undefined {
  if (input.nativeCheckGrant === undefined) return undefined
  const grant = parseNativeCheckGrant(input.nativeCheckGrant)
  if (!grant || !validGrantAdmissionShape(input, body, key)) {
    return Response.json({ ok: false, error: "invalid native check grant admission" }, { status: 400 })
  }
  if (!availability.grants) return Response.json({ ok: false, error: "native check grants are unavailable" }, { status: 409 })
  if (typeof grant !== "string" && !availability.writer) {
    return Response.json({ ok: false, error: "native workspace writer is unavailable" }, { status: 409 })
  }
  return undefined
}
