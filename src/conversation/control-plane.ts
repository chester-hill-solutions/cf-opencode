import { isFormAlreadySettledError, isFormInvalidAnswerError, isFormNotFoundError, isPermissionNotFoundError } from "@opencode/client"
import { errorMessage } from "./mutation"
import type { makeClient } from "../opencode"
import { traceId } from "../telemetry"
import type { ConversationStore } from "../state"
import type { Form, FormAnswer } from "../slack-forms"
import { SecretFieldError, sealSecretAnswers } from "../secret-fields"
import type { RepositoryPermissionSummary } from "../repository-inspection"
import { ConversationRepositoryInspection, type RepositoryInspectionDecision } from "./repository-inspection"
import {
  emitConversationTelemetry,
  type ConversationTelemetryEventName,
  type ConversationTelemetryResult,
} from "./telemetry"
import { backend } from "../blood/backend"
import type { ControlPlaneTelemetryJson } from "../blood/api-control-plane"

type OpenCodeClient = ReturnType<typeof makeClient>

const CONSTANTS = backend.controlPlaneConstants()

export interface PermissionRequest {
  requestID: string
  /** Scoped inspection decisions arrive only from Slack buttons fenced server-side below. */
  decision: "once" | "always" | "reject" | RepositoryInspectionDecision
  sessionID?: string
  /**
   * Operator feedback delivered with a rejection. The runtime turns it into a
   * tool error the agent can read, so the step continues instead of ending.
   */
  message?: string
}

/** Longest denial note carried into the runtime; the prompt is not a chat message. */
export const PERMISSION_FEEDBACK_MAX = CONSTANTS.permissionFeedbackMax as 500

export interface SlackFormRequest {
  sessionID: string
  formID: string
  channel: string
  cancel?: boolean
  field?: string
  value?: string | number | boolean
}

export interface ControlPlaneOptions {
  conversationID?: string
  storage: DurableObjectStorage
  store: ConversationStore
  withClient<T>(fn: (client: OpenCodeClient) => Promise<T>, recoverOnRejection?: boolean): Promise<T>
  /**
   * Same client shape on an already warm runtime; never prepares one. The
   * rejection flag exists for signature parity and is inert here.
   */
  withWarmClient<T>(fn: (client: OpenCodeClient) => Promise<T>, recoverOnRejection?: boolean): Promise<T>
  withAdmissionLock<T>(task: () => Promise<T>): Promise<T>
  hasPendingRuntimeUpgrade(): Promise<boolean>
  scheduleObservation(at: number, payload: {
    reservationID?: string
    reservationDate?: string
    sessionID: string
    reason: string
  }): Promise<void>
  /** Write one secret answer through the Settings vault. Never called with a non-secret field. */
  writeSecret(key: string, value: string): Promise<void>
}

type Conflict = "stale" | "not_pending" | "foreign_turn" | "repository_inspection_requires_turn_grant"

interface QuestionOwner {
  sessionID: string
  turnID?: string
}

class QuestionConflict extends Error {
  constructor(readonly code: Conflict, message: string = code) { super(message) }
}

/** Durable control token and session-scoped permission/form operations. */
export class ConversationControlPlane {
  private cached?: string
  private tokenFlight?: Promise<string>

  private readonly repositoryInspection: ConversationRepositoryInspection

  constructor(private readonly options: ControlPlaneOptions) {
    this.repositoryInspection = new ConversationRepositoryInspection(options)
  }

  applyRepositoryInspectionGrant(sessionID: string, turnID: string, request: RepositoryPermissionSummary): Promise<boolean> {
    return this.repositoryInspection.apply({ sessionID, turnID }, request)
  }

  private emitPermissionTelemetry(
    event: Extract<ConversationTelemetryEventName, `permission.${string}`>,
    result: ConversationTelemetryResult,
    reasonCode?: string,
  ): void {
    emitConversationTelemetry({
      event,
      ...(this.options.conversationID ? { conversationID: this.options.conversationID } : {}),
      result,
      ...(reasonCode ? { reasonCode } : {}),
    }, undefined, traceId)
  }

  private emitTelemetry(plan: ControlPlaneTelemetryJson | null | undefined): void {
    if (!plan) return
    if (plan.event === "permission.resolved") {
      this.emitPermissionTelemetry("permission.resolved", plan.result, plan.reasonCode)
    } else if (plan.event === "permission.reply.blocked") {
      this.emitPermissionTelemetry("permission.reply.blocked", plan.result, plan.reasonCode)
    } else {
      this.emitPermissionTelemetry("permission.reply.failed", plan.result, plan.reasonCode)
    }
  }

  get cachedToken(): string | undefined {
    return this.cached
  }

  async existingToken(): Promise<string | undefined> {
    return this.cached ?? this.options.storage.get<string>("controlToken")
  }

  clearCache(): void {
    this.cached = undefined
  }

  async token(): Promise<string> {
    if (this.cached) return this.cached
    if (this.tokenFlight) return this.tokenFlight
    const flight = this.loadOrCreateToken()
    this.tokenFlight = flight
    try {
      return await flight
    } finally {
      if (this.tokenFlight === flight) this.tokenFlight = undefined
    }
  }

  private async loadOrCreateToken(): Promise<string> {
    const token = await this.options.storage.transaction(async (txn) => {
      const stored = await txn.get<string>("controlToken")
      if (stored) return stored
      const bytes = new Uint8Array(32)
      crypto.getRandomValues(bytes)
      const created = backend.bytesToHex(bytes)
      await txn.put("controlToken", created)
      return created
    })
    this.cached = token
    return token
  }

  /**
   * Pending interactions for a caller that is not Slack. A running turn can be
   * blocked on either kind, so both are read together. Unreadable runtime state
   * is `503`, never an empty list: "nothing asked" and "cannot tell" are
   * different answers.
   */
  async onQuestions(): Promise<Response> {
    const state = await this.options.store.get()
    const precheck = backend.controlPlaneQuestionsPrecheck(state)
    if (precheck.action !== "read") return Response.json(precheck.body, { status: precheck.status })
    const sessionID = precheck.sessionID
    const signal = AbortSignal.timeout(10_000)
    try {
      const [forms, permissions] = await Promise.all([
        this.pendingForms(sessionID, "warm", signal),
        this.options.withWarmClient((client) => client.permission.list({ sessionID }, { signal })),
      ])
      if (signal.aborted) {
        const plan = backend.controlPlaneQuestionsUnavailable()
        return Response.json(plan.body, { status: plan.status })
      }
      // The matching state must be read after the runtime snapshot.
      const current = await this.options.store.get()
      const plan = backend.controlPlaneQuestionsPlan({ initial: state, current, forms, permissions })
      return Response.json(plan.body, { status: plan.status })
    } catch {
      const plan = backend.controlPlaneQuestionsUnavailable()
      return Response.json(plan.body, { status: plan.status })
    }
  }

  /**
   * Answer one pending interaction. The first answer wins: the runtime's own
   * pending check decides, so a second answer from HTTP or Slack is
   * `409 not_pending` rather than a second reply.
   */
  async answerQuestion(requestID: string, body: unknown): Promise<Response> {
    const state = await this.options.store.get()
    const plan = backend.controlPlaneAnswerPlan(state, body)
    if (plan.action === "stale" || plan.action === "invalid" || plan.action === "missing_turn") {
      return Response.json(plan.body, { status: plan.status })
    }
    const owner: QuestionOwner = {
      sessionID: plan.sessionID,
      turnID: plan.turnIDPresent ? plan.turnID : undefined,
    }
    try {
      if (plan.action === "repository_inspection") {
        return await this.repositoryInspection.answer(
          { sessionID: plan.sessionID, turnID: plan.turnID },
          requestID,
          plan.decision as RepositoryInspectionDecision,
        )
      }
      if (plan.action === "permission") {
        const input: PermissionRequest = {
          requestID,
          decision: plan.decision as PermissionRequest["decision"],
          ...(plan.messagePresent ? { message: plan.message } : {}),
        }
        const response = await this.onPermission(input, owner)
        if (!response.ok) return response
      } else {
        await this.replyToForm(owner.sessionID, requestID, plan.answer as FormAnswer, owner.turnID)
      }
      return new Response(null, { status: 204 })
    } catch (error) {
      return this.answerError(error)
    }
  }

  private answerError(error: unknown): Response {
    const plan = backend.controlPlaneAnswerError({
      conflict: error instanceof QuestionConflict ? error.code : null,
      secretField: error instanceof SecretFieldError,
      formNotFound: isFormNotFoundError(error),
      formAlreadySettled: isFormAlreadySettledError(error),
      permissionNotFound: isPermissionNotFoundError(error),
      formInvalidAnswer: isFormInvalidAnswerError(error),
    })
    return Response.json(plan.body, { status: plan.status })
  }

  /** `warm` reads on the runtime that is already running instead of preparing one. */
  async pendingForms(sessionID: string, access: "prepare" | "warm" = "prepare", signal?: AbortSignal): Promise<Form[]> {
    const accessPlan = backend.controlPlanePendingFormsAccess(access)
    const read = accessPlan.mode === "warm" ? this.options.withWarmClient : this.options.withClient
    const rows = await read((client) => client.session.form.list({ sessionID }, { signal }), false)
    const pending: Form[] = []
    for (const row of rows) {
      const form = await read((client) => client.session.form.get({ sessionID, formID: row.id }, { signal }), false)
      if (backend.controlPlanePendingForm(sessionID, form)) pending.push(form)
    }
    return pending
  }

  async replyToForm(sessionID: string, formID: string, answer?: FormAnswer, turnID?: string): Promise<void> {
    await this.options.withAdmissionLock(async () => {
      const upgrade = backend.controlPlaneReplyUpgradeGate(await this.options.hasPendingRuntimeUpgrade())
      if (upgrade.blocked) throw new Error(upgrade.message)
      const state = await this.options.store.get()
      const ownerGate = backend.controlPlaneOwnerGate(state, { sessionID, turnID: turnID ?? null })
      if (!ownerGate.ok) throw new QuestionConflict(ownerGate.code as Conflict, ownerGate.message)
      const form = await this.options.withClient(
        (client) => client.session.form.get({ sessionID, formID }),
        false,
      )
      const formPlan = backend.controlPlaneReplyFormPlan(sessionID, form, answer)
      if (!formPlan.ok) throw new QuestionConflict(formPlan.conflict as Conflict, formPlan.message)
      if (formPlan.action === "reply") {
        const sealed = await sealSecretAnswers(form, answer as FormAnswer, this.options.writeSecret)
        await this.options.withClient(
          (client) => client.session.form.reply({ sessionID, formID, answer: sealed.answer }),
          false,
        )
      } else {
        await this.options.withClient(
          (client) => client.session.form.cancel({ sessionID, formID, message: formPlan.cancelMessage }),
          false,
        )
      }
      const current = await this.options.store.get()
      const observation = backend.controlPlaneFormObservationPlan(current, sessionID)
      await this.options.scheduleObservation(Date.now() + observation.delayMs, observation.payload)
    })
  }

  async onSlackForm(input: SlackFormRequest): Promise<Response> {
    try {
      const blocked = await this.slackFormBlocked(input)
      if (blocked) return blocked
      return await this.answerSlackForm(input)
    } catch (error) {
      const plan = backend.controlPlaneSlackCatchPlan(errorMessage(error))
      return Response.json(plan.body, { status: plan.status })
    }
  }

  private async slackFormBlocked(input: SlackFormRequest): Promise<Response | undefined> {
    const inputGate = backend.controlPlaneSlackInputGate({
      pendingUpgrade: await this.options.hasPendingRuntimeUpgrade(),
      input,
    })
    if (inputGate.blocked) return Response.json(inputGate.body, { status: inputGate.status })
    const state = await this.options.store.get()
    const gate = backend.controlPlaneSlackBlocked({ pendingUpgrade: false, input, state })
    if (gate.blocked) return Response.json(gate.body, { status: gate.status })
    return undefined
  }

  private async answerSlackForm(input: SlackFormRequest): Promise<Response> {
    if (backend.controlPlaneSlackCancel(input)) {
      await this.replyToForm(input.sessionID, input.formID)
      const ok = backend.controlPlaneOkResponse()
      return Response.json(ok.body, { status: ok.status })
    }
    const forms = await this.pendingForms(input.sessionID)
    const match = backend.controlPlaneSlackFormIndex(forms, input.formID)
    const form = match.index >= 0 ? forms[match.index] : undefined
    const plan = backend.controlPlaneSlackFormPlan(form ?? null, input)
    if (plan.action === "error") return Response.json(plan.body, { status: plan.status })
    await this.replyToForm(input.sessionID, input.formID, plan.answer as FormAnswer)
    const ok = backend.controlPlaneOkResponse()
    return Response.json(ok.body, { status: ok.status })
  }

  private async permissionSessionOrRefusal(input: PermissionRequest, owner?: QuestionOwner): Promise<{ sessionID: string } | { response: Response }> {
    const sessionID = await this.permissionSession(input, owner)
    if (sessionID) return { sessionID }
    const plan = backend.controlPlanePermissionUnknown()
    this.emitTelemetry(plan.telemetry)
    return { response: Response.json(plan.body, { status: plan.status }) }
  }

  private async permissionSession(input: PermissionRequest, owner?: QuestionOwner): Promise<string | undefined> {
    if (!owner) {
      const peeked = await this.options.store.peekPermission(input.requestID)
      const plan = backend.controlPlanePermissionFallback(peeked, input.sessionID)
      return plan.ok ? plan.sessionID : undefined
    }
    const state = await this.options.store.get()
    const plan = backend.controlPlanePermissionOwnerSession(state, owner, input.requestID)
    if (!plan.ok) throw new QuestionConflict(plan.code as Conflict, plan.message)
    return plan.sessionID
  }

  /** A local pending entry may outlive the runtime's reply acknowledgement.
   * Check the exact request on the same borrowed runtime before sending any
   * decision. Only a typed missing request is authoritative after a failure. */
  private async replyIfPending(input: PermissionRequest, sessionID: string): Promise<Response | undefined> {
    const decisionPlan = backend.controlPlanePermissionReplyDecision(input.decision)
    if (!decisionPlan.ok) return Response.json(decisionPlan.body, { status: decisionPlan.status })
    try {
      return await this.options.withClient(async (client) => {
        const signal = AbortSignal.timeout(10_000)
        const live = await client.permission.get({ sessionID, requestID: input.requestID }, { signal })
        const plan = backend.controlPlanePermissionLivePlan({
          decision: input.decision,
          message: input.message === undefined ? null : input.message,
          requestID: input.requestID,
          sessionID,
          live: live ?? null,
        })
        this.emitTelemetry(plan.telemetry)
        if (plan.action === "respond") return Response.json(plan.body, { status: plan.status })
        await client.permission.reply({
          sessionID,
          requestID: input.requestID,
          decision: input.decision as "once" | "always" | "reject",
          ...(plan.messagePresent ? { message: plan.message } : {}),
        }, { signal })
        return undefined
      }, false)
    } catch (error) {
      const permissionNotFound = isPermissionNotFoundError(error)
      const errorRequestID = permissionNotFound && typeof (error as { requestID?: unknown }).requestID === "string"
        ? (error as { requestID: string }).requestID
        : undefined
      const plan = backend.controlPlanePermissionErrorPlan({
        permissionNotFound,
        errorRequestIDPresent: errorRequestID !== undefined,
        errorRequestID: errorRequestID ?? "",
        requestID: input.requestID,
      })
      if (plan.action === "clear") {
        await this.options.store.clearPermission(input.requestID, sessionID)
        return Response.json(plan.body, { status: plan.status })
      }
      this.emitTelemetry(plan.telemetry)
      return Response.json(plan.body, { status: plan.status })
    }
  }

  async onPermission(input: PermissionRequest, owner?: QuestionOwner): Promise<Response> {
    if (backend.controlPlanePermissionScoped(input.decision)) {
      // Slack carries no client turnID; derive the owner from current state
      // and let the grant answer re-fence phase, session, turn, binding and
      // pending-request ownership under its own admission lock. (Taking the
      // lock here first would deadlock: the grant answer acquires it too.)
      // HTTP callers use answerQuestion, which routes here equivalently.
      const resolved = await this.permissionSessionOrRefusal(input, owner)
      if ("response" in resolved) return resolved.response
      const current = await this.options.store.get()
      const turnID = backend.controlPlaneRepositoryTurnID(current).turnID
      const response = await this.repositoryInspection.answer(
        { sessionID: resolved.sessionID, turnID },
        input.requestID,
        input.decision as RepositoryInspectionDecision,
      )
      const result = backend.controlPlanePermissionScopedResult(response.ok)
      this.emitTelemetry(result.telemetry)
      if (response.ok && result.success) return Response.json(result.success.body, { status: result.success.status })
      return response
    }
    return this.options.withAdmissionLock(async () => {
      const gate = backend.controlPlanePermissionGenericGate(await this.options.hasPendingRuntimeUpgrade())
      if (gate.blocked) {
        this.emitTelemetry(gate.telemetry)
        return Response.json(gate.body, { status: gate.status })
      }
      const resolved = await this.permissionSessionOrRefusal(input, owner)
      if ("response" in resolved) return resolved.response
      const sessionID = resolved.sessionID
      const refusal = await this.replyIfPending(input, sessionID)
      if (refusal) return refusal
      try {
        await this.options.store.clearPermission(input.requestID, sessionID)
      } catch (error) {
        this.emitTelemetry(backend.controlPlanePermissionClearFailed())
        throw error
      }
      this.emitTelemetry(backend.controlPlanePermissionResolvedTelemetry(input.decision))
      const ok = backend.controlPlaneOkResponse()
      return Response.json(ok.body, { status: ok.status })
    })
  }
}