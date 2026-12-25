import type { NativeExecutionUsage } from "./native-execution-usage"
import type { BudgetReservationResult } from "./budget-reservations"
import type { ConversationAdmissions, QueueAdmissionOutcome } from "./admissions"
import type { ConversationDeliveryControls } from "./delivery-controls"
import type { ConversationSessions } from "./sessions"
import type { MessageRequest } from "./requests"
import type { ConversationEvent } from "../events"
import type { HarnessSettings } from "../settings"
import { ConversationStore, type BudgetReservation, type ConversationState, type Transport } from "../state"
import { existingTurnKey, publicTurn, turnDigest, type TurnBeginResult, type TurnRecord } from "../turns"
import { logEvent } from "../log"
import type { WorkOrder } from "../work-order"
import { repositoryConflictDetail, WorkspaceRepositoryConflictError, WorkspaceRepositoryImportUnavailableError } from "../workspace-repository"
import { submitWorkspaceRevision } from "./workspace-revision"
import type { OperatorNativeCheckGrants } from "./native-check-grants"
import { queueAcceptedReceipt, queueRefusalReceipt, refusedTurnReceipt } from "./turn-replies"
import { backend } from "../blood/backend"
import type { MessageEffectJson, MessageIdentityPlanJson, MessageMaintenanceGateJson, MessageSettleJson } from "../blood/api-message-pipeline"

type MessageDelivery = NonNullable<MessageRequest["delivery"]>
type IdentitySuccess = Extract<MessageIdentityPlanJson, { ok: true }>
type EnqueueOptions = NonNullable<Parameters<ConversationAdmissions["enqueue"]>[2]>
type RefusedQueueOutcome = Extract<QueueAdmissionOutcome, { kind: "replayed" | "conflict" | "expired" }>

/** One message that passed validation; nothing here re-reads the request body. */
interface TurnMessage {
  input: MessageRequest
  text: string
  prompt: string
  transport: Transport
  delivery: MessageDelivery
  idempotencyKey?: string
  digest: string
  model?: string
  workOrder?: WorkOrder
}

interface Session {
  sessionID: string
  baseline?: string
}

export interface ConversationMessagePipelineOptions {
  nativeUsage?: Pick<NativeExecutionUsage, "get" | "getMany">
  store: ConversationStore
  admissions: ConversationAdmissions
  deliveryControls: Pick<ConversationDeliveryControls, "steer" | "stop">
  sessions: Pick<ConversationSessions, "ensure" | "baseline">
  recovery: {
    providerRepairPending(): Promise<boolean>
    workspacePending(): Promise<boolean>
    upgradePending(): Promise<boolean>
  }
  budget: {
    acquire(): Promise<BudgetReservationResult>
    dispatch(reservation: BudgetReservation, baseline: string | undefined): Promise<boolean>
  }
  prompt(sessionID: string, text: string, operationID: string): Promise<void>
  deliver(event: ConversationEvent): Promise<void>
  count(name: string): Promise<void>
  settings(): Promise<Pick<HarnessSettings, "streaming">>
  startStream(sessionID: string): void
  nativeCheckGrants?: OperatorNativeCheckGrants
}

/**
 * The HTTP message pipeline for one conversation: validate, then either steer or
 * interrupt the active turn, or start a turn of its own. Turn identity lives in
 * `./turn-replies`; this class only orders the side effects.
 */
export class ConversationMessagePipeline {
  constructor(private readonly options: ConversationMessagePipelineOptions) {}

  async handle(input: MessageRequest): Promise<Response> {
    const identity = this.identityPlan(input, false)
    if (!identity.ok) return Response.json(identity.body, { status: identity.status })
    const key = identityKey(identity)
    if (identity.route === "revision") {
      return (await this.maintenance(identity.body.delivery)) ?? submitWorkspaceRevision(this.options, input, identity.body.text, key)
    }
    const message = await describeMessage(input, identity, key)
    if (identity.route === "delivery") {
      return (await this.maintenance(identity.body.delivery)) ?? this.deliveryMessage(message)
    }
    return this.queueMessage(message)
  }

  /** Lookup an existing submission key only. This path cannot admit or wake work. */
  async replay(input: MessageRequest): Promise<Response> {
    const identity = this.identityPlan(input, true)
    if (!identity.ok) return Response.json(identity.body, { status: identity.status })
    const key = identityKey(identity) as string
    const message = await describeMessage(input, identity, key)
    const prior = existingTurnKey(await this.options.store.get(), key, message.digest)
    if (!prior) {
      const plan = backend.messageReplayMissingResponse({})
      return Response.json(plan.body, { status: plan.status })
    }
    return this.replayMessage(message, key, prior)
  }

  private identityPlan(input: MessageRequest, replay: boolean): MessageIdentityPlanJson {
    return backend.messageIdentityPlan({
      input,
      replay,
      availability: {
        grants: Boolean(this.options.nativeCheckGrants),
        writer: Boolean(this.options.nativeCheckGrants?.writeAvailable),
      },
    })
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

  /**
   * Steer joins the active turn and interrupt's follow-up queues a new one;
   * neither creates a turn here, so the key guard stays the event tombstone.
   */
  private async deliveryMessage(message: TurnMessage): Promise<Response> {
    const key = message.idempotencyKey
    const plan = backend.messageDeliveryPlan({
      delivery: message.delivery,
      keyPresent: key !== undefined,
      ...(key !== undefined ? { key } : {}),
      replaceQueuePresent: message.input.replaceQueue !== undefined,
      ...(message.input.replaceQueue !== undefined ? { replaceQueue: message.input.replaceQueue } : {}),
    })
    if (plan.claim && key && !(await this.options.store.claimEvent(plan.topic))) return this.duplicateDelivery(key)
    const result = plan.mode === "steer"
      ? await this.options.deliveryControls.steer(message.prompt)
      : await this.options.deliveryControls.stop(message.prompt, plan.stopOptions)
    const after = backend.messageDeliveryAfterPlan({
      delivery: message.delivery,
      keyPresent: key !== undefined,
      ...(key !== undefined ? { key } : {}),
      result,
    })
    await this.settleDeliveryKey(after.settle)
    const turn = after.fetchActiveTurn ? await this.activeTurn() : undefined
    const response = backend.messageDeliveryResponse({ result, publicTurn: turn ? publicTurn(turn) : null })
    return Response.json(response.body, { status: response.status })
  }

  /** A consumed key only stays consumed once the delivery was accepted. */
  private async settleDeliveryKey(settle: MessageSettleJson): Promise<void> {
    if (settle.action === "none") return
    if (settle.action === "release") await this.options.store.releaseEvent(settle.topic).catch(() => {})
    else await this.options.store.markTombstone(settle.topic).catch(() => {})
  }

  private async duplicateDelivery(key: string): Promise<Response> {
    const state = await this.options.store.get()
    const turn = state.turnID ? await this.options.store.getTurn(state.turnID) : undefined
    const plan = backend.messageDuplicateResponse({ state, key, publicTurn: turn ? publicTurn(turn) : null })
    return Response.json(plan.body, { status: plan.status })
  }

  private async activeTurn(): Promise<TurnRecord | undefined> {
    const state = await this.options.store.get()
    const turnID = state.turnID
    if (!turnID) return undefined
    return this.options.store.getTurn(turnID)
  }

  private async queueMessage(message: TurnMessage): Promise<Response> {
    const key = message.idempotencyKey
    const prior = key ? existingTurnKey(await this.options.store.get(), key, message.digest) : undefined
    const action = backend.messageQueuePlan({
      priorPresent: Boolean(prior),
      ...(message.input.replaceQueue !== undefined ? { replaceQueue: message.input.replaceQueue } : {}),
      ...(message.model !== undefined ? { model: message.model } : {}),
      ...(message.workOrder !== undefined ? { workOrder: message.workOrder } : {}),
    }).action
    if (action === "replay" && prior) return this.replayMessage(message, key, prior)
    const blocked = await this.maintenance("queue")
    if (blocked) return blocked
    // Structured orders and explicit model preparation use a durable queue receipt first.
    if (action === "queued") return this.queuedReceipt(message)
    return this.admitImmediately(message)
  }

  private async admitImmediately(message: TurnMessage): Promise<Response> {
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
    prior: Exclude<ReturnType<typeof existingTurnKey>, undefined>): Promise<Response> {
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
    return refusedTurnReceipt(this.options.store, prior, this.options.nativeUsage)
  }

  private messageTurn(message: TurnMessage, state: "accepted" | "queued"): TurnRecord {
    return backend.messageTurn<TurnRecord>({
      id: crypto.randomUUID(),
      now: Date.now(),
      state,
      digest: message.digest,
      ...(message.model !== undefined ? { model: message.model } : {}),
      nativeUsage: Boolean(this.options.nativeUsage),
      grant: message.input.nativeCheckGrant ?? null,
    })
  }

  private async queuedReceipt(message: TurnMessage): Promise<Response> {
    const queuedTurn = this.messageTurn(message, "queued")
    const options = backend.messageEnqueueOptions<EnqueueOptions>({
      ...(message.input.branchBindingID !== undefined ? { branchBindingID: message.input.branchBindingID } : {}),
      ...(message.input.replaceQueue !== undefined ? { replaceQueue: message.input.replaceQueue } : {}),
      ...(message.idempotencyKey !== undefined ? { idempotencyKey: message.idempotencyKey } : {}),
      turn: queuedTurn,
      ...(message.workOrder !== undefined ? { workOrder: message.workOrder } : {}),
    })
    const result = await this.options.admissions.enqueue(message.prompt, undefined, options)
    if (isRefusedQueueOutcome(result)) return refusedTurnReceipt(this.options.store, result, this.options.nativeUsage)
    if (!isAcceptedQueueOutcome(result)) return queueRefusalReceipt(result)
    return queueAcceptedReceipt(result, queuedTurn, message.workOrder)
  }

  /**
   * The turn exists; from here every failure must abandon it rather than leave a
   * ghost. Nothing is charged until the budget hold is dispatched.
   */
  private async dispatch(message: TurnMessage, turn: TurnRecord): Promise<Response> {
    const session = await this.ensureSession(message, turn)
    if (session instanceof Response) return session
    const reservation = await this.options.budget.acquire()
    if (reservation.kind !== "granted") return this.refuseReservation(reservation, message, turn)
    if (!(await this.options.budget.dispatch(reservation.reservation, session.baseline))) {
      const plan = backend.messageDispatchFailurePlan()
      await this.runEffects(plan.effects, message, turn)
      return Response.json(plan.response.body, { status: plan.response.status })
    }
    return this.promptTurn(message, turn, session, reservation.reservation.reservationID)
  }

  private async ensureSession(message: TurnMessage, turn: TurnRecord): Promise<Session | Response> {
    try {
      const sessionID = await this.options.sessions.ensure(message.text, message.transport, message.input.slack)
      return { sessionID, baseline: await this.options.sessions.baseline(sessionID) }
    } catch (error) {
      const plan = this.sessionFailurePlan(error)
      await this.runEffects(plan.effects, message, turn)
      if (plan.response) return Response.json(plan.response.body, { status: plan.response.status })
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
    return Response.json(plan.response.body, { status: plan.response.status })
  }

  /**
   * The durable dispatch marker is written, so any transport error is ambiguous:
   * keep the hold and never turn it into queueable work.
   */
  private async promptTurn(message: TurnMessage, turn: TurnRecord, session: Session, operationID: string): Promise<Response> {
    try {
      await this.options.prompt(session.sessionID, message.prompt, operationID)
    } catch (error) {
      return this.unknownDispatch(message, turn, session, error)
    }
    return this.accepted(turn, session.sessionID, session.baseline)
  }

  private async unknownDispatch(message: TurnMessage, turn: TurnRecord, session: Session, error: unknown): Promise<Response> {
    const errorMessage = error instanceof Error ? error.message : String(error)
    const plan = backend.messageUnknownDispatchEffects({
      turnID: turn.id,
      now: Date.now(),
      errorMessage,
      ...(session.baseline === undefined ? {} : { baseline: session.baseline }),
    })
    const transitioned = await this.runEffects(plan.effects, message, turn)
    const response = backend.messageUnknownDispatchResponse({
      publicTurn: transitioned ? publicTurn(transitioned) : null,
    })
    return Response.json(response.body, { status: response.status })
  }

  /** The prompt is accepted; a bookkeeping or stream failure must not re-enqueue it. */
  private async accepted(turn: TurnRecord, sessionID: string, baseline?: string): Promise<Response> {
    await this.options.admissions.recordAccepted(baseline, "acknowledged")
    // Independent reads: the status projection and the streaming preference.
    const [accepted, settings] = await Promise.all([
      this.options.store.getTurn(turn.id),
      this.options.settings().catch(() => undefined),
    ])
    const plan = backend.messageAcceptedResponse({
      sessionID,
      settings: settings ?? null,
      publicTurn: accepted ? publicTurn(accepted) : null,
    })
    if (plan.startStream) this.options.startStream(sessionID)
    return Response.json(plan.body, { status: plan.status })
  }

  private async abandon(message: TurnMessage, turn: TurnRecord): Promise<void> {
    await this.options.store.abandonTurn(turn.id, message.idempotencyKey).catch(() => {})
  }

  /** Execute Blood-ordered side-effect descriptors; return the transitioned turn, if any. */
  private runEffects(effects: readonly MessageEffectJson[], message: TurnMessage, turn: TurnRecord): Promise<TurnRecord | undefined> {
    return this.runEffectAt(effects, 0, message, turn)
  }

  private async runEffectAt(effects: readonly MessageEffectJson[], index: number,
    message: TurnMessage, turn: TurnRecord): Promise<TurnRecord | undefined> {
    const effect = effects[index]
    if (!effect) return undefined
    if (effect.type === "transition_turn") {
      const transitioned = await this.options.store.transitionTurn(effect.turnID, effect.patch as Partial<TurnRecord>)
      const later = await this.runEffectAt(effects, index + 1, message, turn) ?? transitioned
      return later
    }
    await this.runEffect(effect, message, turn)
    return this.runEffectAt(effects, index + 1, message, turn)
  }

  private async runEffect(effect: Exclude<MessageEffectJson, { type: "transition_turn" }>,
    message: TurnMessage, turn: TurnRecord): Promise<void> {
    switch (effect.type) {
      case "finish_local": this.options.admissions.finishLocal(); break
      case "advance_idle": await this.options.store.advance("idle"); break
      case "abandon": await this.abandon(message, turn); break
      case "resume_dispatched": await this.options.admissions.resumeDispatched(); break
      case "count": void this.options.count(effect.name); break
      case "log_event": logEvent(effect.name, effect.fields); break
      case "patch": await this.options.store.patch(effect.patch as Partial<ConversationState>).catch(() => {}); break
      case "record_accepted": await this.options.admissions.recordAccepted(effect.baseline, "ambiguous"); break
      case "deliver": await this.options.deliver(effect.event as ConversationEvent).catch(() => {}); break
    }
  }
}

function identityKey(identity: IdentitySuccess): string | undefined {
  return identity.hasKey ? identity.key as string | undefined : undefined
}

function isRefusedQueueOutcome(result: QueueAdmissionOutcome): result is RefusedQueueOutcome {
  return backend.messageQueueResultAction({ kind: result.kind }).action === "refused"
}

function isAcceptedQueueOutcome(result: QueueAdmissionOutcome): result is Extract<QueueAdmissionOutcome, { kind: "enqueued" }> {
  return backend.messageQueueResultAction({ kind: result.kind }).action === "accepted"
}

/** Body shape is not guaranteed by the route; all validation decisions run in Blood. */
async function describeMessage(input: MessageRequest, identity: IdentitySuccess, key?: string): Promise<TurnMessage> {
  const { body } = identity
  const digest = await turnDigest(identity.digestInput as Parameters<typeof turnDigest>[0])
  return {
    input, text: body.text, delivery: body.delivery, transport: identity.transport as Transport,
    idempotencyKey: key, model: body.model, digest, workOrder: body.workOrder,
    prompt: identity.finalPrompt,
  }
}
