import { errorMessage } from "./mutation"
import { controlPlaneBackend } from "../blood/api-control-plane"
import { baseBackend } from "../blood/api-base"
import type { ControlPlaneTelemetryJson } from "../blood/api-control-plane"
import { dispatchApproval, dispatchRejection, withQuestionDeadline } from "./permission-dispatch"
import { isFormAlreadySettledError, isFormInvalidAnswerError, isFormNotFoundError, isPermissionNotFoundError } from "@opencode/client"
import type { makeClient } from "../opencode"
import { traceId } from "../telemetry"
import { ConversationStore, type ConversationState } from "../state"
import { isSecretField, type Form, type FormAnswer } from "../slack-forms"
import { SecretFieldError, sealSecretAnswers } from "../secret-fields"
import { withExtensionHandlers } from "./work-extension"
import { browserAccess, browserAnswer, browserQuestionTurn, permissionScope } from "./browser-questions"
import { slackConnected } from "./turn-list"
export { PERMISSION_FEEDBACK_MAX } from "../questions"
import { browserPermission, PERMISSION_FEEDBACK_MAX, projectQuestions, validAnswerIdempotencyKey, type BrowserQuestionAccess, type PendingQuestion, type PendingInteractionSummary } from "../questions"
import { ALLOW_REPOSITORY_INSPECTION, REPOSITORY_INSPECTION, USE_REPOSITORY_TOOLS, type RepositoryPermissionSummary } from "../repository-inspection"
import { ConversationRepositoryInspection, type RepositoryInspectionDecision } from "./repository-inspection"
import { emitConversationTelemetry, type ConversationTelemetryEventName, type ConversationTelemetryResult } from "./telemetry"
import {
  recordPermissionDecision,
  type PermissionDecision,
  type PermissionDecisionOutcome,
  type PermissionDecisionReceiptInput,
  type PermissionDecisionStorage,
} from "../accountability/permission-receipts"
import { actionLabel, bounded } from "../accountability/redact"
import { AnswerKeyedGate, answerDecisionSummary, answerReceiptActor, beginKeyedIntent, clearAnswerIntent, finalizeAcceptedAnswerSafely, priorAnswerReceipt } from "./answer-receipts"
import { callerFromRequest, type TrustedCaller } from "../caller-context"
import {
  UNKNOWN_APPROVAL, approvalContextForBrowser, type PermissionApprovalContext,
} from "./approval-context"
export { approvalContextFromRequest } from "./approval-context"

type NormalPermissionDecision = "once" | "always" | "reject"

interface PermissionReplyOutcome {
  response?: Response
  outcome: PermissionDecisionOutcome
  reasonCode: string
  action: string | null
}

interface PermissionDecisionDetail {
  outcome: PermissionDecisionOutcome
  reasonCode: string
  action: string | null
  sessionID?: string
  turnID?: string
}

interface DecisionSnapshot {
  settingsVersion: number | null
  turnID: string | null
  sessionID: string | null
}

function safeSettingsVersion(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function decisionValue(decision: Decision): PermissionDecision {
  if (decision === "once") return "allow_once"
  if (decision === "always") return "allow_always"
  if (decision === "reject") return "deny"
  if (decision === ALLOW_REPOSITORY_INSPECTION) return "allow_repository_inspection"
  if (decision === USE_REPOSITORY_TOOLS) return "use_repository_tools"
  return "unknown"
}

type OpenCodeClient = ReturnType<typeof makeClient>

export interface PermissionRequest {
  requestID: string
  /** Scoped inspection decisions are fenced server-side below. */
  decision: "once" | "always" | "reject" | RepositoryInspectionDecision
  sessionID?: string
  /**
   * Operator feedback delivered with a rejection. The runtime turns it into a
   * tool error the agent can read, so the step continues instead of ending.
   */
  message?: string
}

/**
 * A rejection without a note is a *plain* rejection, which the runtime treats as
 * "end this step". Every denial therefore carries a note: denying one tool call
 * must not end the turn, and ending a turn belongs to stop/cancel.
 */
const DENIED_FEEDBACK = "The operator declined this tool call. Continue the original task without it or take a different approach. Do not repeat the same call."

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

type Decision = PermissionRequest["decision"]
type QuestionAnswer = { turnID?: string } & (
  { kind: "permission"; decision: Decision; message?: string } | { kind: "question"; answer: FormAnswer } |
  { kind: "repository_inspection"; decision: RepositoryInspectionDecision }
)

interface QuestionOwner {
  browser?: BrowserQuestionAccess
  sessionID: string
  turnID?: string
}

type Conflict = "stale" | "not_pending" | "foreign_turn" | "repository_inspection_requires_turn_grant"

class QuestionConflict extends Error {
  constructor(readonly code: Conflict, message: string = code) { super(message) }
}

/** The two answer shapes the public question route accepts. */
function answerObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

function permissionAnswer(decision: unknown, turnID: string | undefined, message: unknown): QuestionAnswer | undefined {
  if (decision === "once" || decision === "always") return { kind: "permission", decision, turnID }
  if (decision === "reject") {
    const feedback = denialFeedback(message)
    return { kind: "permission", decision, turnID, ...(feedback ? { message: feedback } : {}) }
  }
  if (decision === ALLOW_REPOSITORY_INSPECTION || decision === USE_REPOSITORY_TOOLS) {
    return { kind: "repository_inspection", decision, turnID }
  }
  return undefined
}

/** An empty or malformed note falls back to the default denial text. */
function denialFeedback(message: unknown): string | undefined {
  if (typeof message !== "string") return undefined
  const trimmed = message.trim()
  return trimmed ? trimmed.slice(0, PERMISSION_FEEDBACK_MAX) : undefined
}

function answerInput(body: unknown, browser?: BrowserQuestionAccess): QuestionAnswer | undefined {
  if (!answerObject(body) || (browser && !browserAnswer(body))) return undefined
  const { turnID, decision, answer, message } = body
  if (turnID !== undefined && (typeof turnID !== "string" || !turnID)) return undefined
  return permissionAnswer(decision, turnID, message) ??
    (answerObject(answer) ? { kind: "question", answer: answer as FormAnswer, turnID } : undefined)
}

function answerBody(body: unknown, browser?: BrowserQuestionAccess):
  { ok: false; response: Response } | { ok: true; input: QuestionAnswer; answerKey?: string } {
  const rawKey = answerObject(body) ? body.idempotencyKey : undefined
  if (rawKey !== undefined && !validAnswerIdempotencyKey(rawKey)) return { ok: false, response: Response.json({ error: "invalid_idempotencyKey" }, { status: 400 }) }
  const input = answerInput(body, browser)
  if (!input) return { ok: false, response: Response.json({ error: "answer or decision is required" }, { status: 400 }) }
  return { ok: true, input, answerKey: typeof rawKey === "string" ? rawKey : undefined }
}

function secretForm(form: Form): boolean {
  return form.fields.some(isSecretField)
}

function questionConflict(error: Conflict): Response {
  return Response.json({ error }, { status: 409 })
}

function questionsUnavailable(): Response {
  const plan = controlPlaneBackend.controlPlaneQuestionsUnavailable()
  return Response.json(plan.body, { status: plan.status })
}

/** Phases in which a turn can be blocked waiting for an answer. */
function isBlockingPhase(phase: ConversationState["phase"]): boolean {
  return controlPlaneBackend.controlPlaneBlockingPhase(phase)
}

function matchesPermission(live: { sessionID: string; id: string; action: string }, sessionID: string, requestID: string) {
  return live?.sessionID === sessionID && live.id === requestID && !!live.action
}

function questionActive(state: ConversationState, browser?: BrowserQuestionAccess) {
  return browser ? !!browserQuestionTurn(state) : isBlockingPhase(state.phase)
}

class CredentialAccessDenied extends Error {}

function slackQuestionsBlocked() {
  return Response.json({ error: "slack_conversation" }, { status: 403 })
}

function browserBlocked(state: ConversationState, browser?: BrowserQuestionAccess) {
  return browser && slackConnected(state)
}

function assertQuestionOwner(state: ConversationState, owner: QuestionOwner): void {
  if (state.sessionID !== owner.sessionID) throw new QuestionConflict("stale", "This question belongs to an older session.")
  if (owner.browser && (!owner.turnID || !browserQuestionTurn(state))) throw new QuestionConflict("foreign_turn")
  if (owner.turnID && (state.turnID !== owner.turnID || !isBlockingPhase(state.phase))) {
    throw new QuestionConflict("foreign_turn")
  }
}

function answerError(error: unknown): Response {
  if (error instanceof QuestionConflict) return questionConflict(error.code)
  if (error instanceof CredentialAccessDenied) return Response.json({ error: "credential_access_denied" }, { status: 403 })
  if (error instanceof SecretFieldError) return Response.json({ error: "invalid_answer" }, { status: 400 })
  if (isFormNotFoundError(error) || isFormAlreadySettledError(error) || isPermissionNotFoundError(error)) {
    return questionConflict("not_pending")
  }
  if (isFormInvalidAnswerError(error)) return Response.json({ error: "invalid_answer" }, { status: 400 })
  return questionsUnavailable()
}

/** Durable control token and session-scoped permission/form operations. */
export class ConversationControlPlane {
  private cached?: string
  private tokenFlight?: Promise<string>
  private readonly answerGate = new AnswerKeyedGate()

  private readonly repositoryInspection: ConversationRepositoryInspection

  constructor(private readonly options: ControlPlaneOptions) {
    this.repositoryInspection = new ConversationRepositoryInspection(options)
  }

  async applyRepositoryInspectionGrant(sessionID: string, turnID: string, request: RepositoryPermissionSummary): Promise<boolean> {
    const applied = await this.repositoryInspection.apply({ sessionID, turnID }, request)
    if (applied && request.action === REPOSITORY_INSPECTION) {
      await this.recordDecision({ requestID: request.id, decision: ALLOW_REPOSITORY_INSPECTION }, UNKNOWN_APPROVAL, {
        outcome: "sent", reasonCode: "repository_inspection_grant_applied",
        action: actionLabel(request.action), sessionID, turnID,
      })
    }
    return applied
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
      const created = baseBackend.bytesToHex(bytes)
      await txn.put("controlToken", created)
      return created
    })
    this.cached = token
    return token
  }

  questionHandlers(request: Request) {
    const access = browserAccess(request)
    const caller = callerFromRequest(request)
    return withExtensionHandlers(request, access, this.options.storage, {
      questions: () => this.onQuestions(access),
      answer: (id, body) => this.answerQuestion(id, body, access, caller),
    })
  }

  /**
   * Pending interactions for a caller that is not Slack. A running turn can be
   * blocked on either kind, so both are read together. Unreadable runtime state
   * is `503`, never an empty list: "nothing asked" and "cannot tell" are
   * different answers.
   */
  async onQuestions(browser?: BrowserQuestionAccess): Promise<Response> {
    const state = await this.options.store.get()
    if (browserBlocked(state, browser)) return slackQuestionsBlocked()
    if (!state.sessionID || !questionActive(state, browser)) return Response.json({ questions: [] })
    const sessionID = state.sessionID
    try {
      const snapshot = await withQuestionDeadline(async signal => {
        const pending = await Promise.all([
          this.pendingForms(sessionID, "warm", signal),
          this.options.withWarmClient((client) => client.permission.list({ sessionID }, { signal })),
        ])
        return signal.aborted ? undefined : pending
      })
      if (!snapshot) return questionsUnavailable()
      const [forms, permissions] = snapshot
      // The matching state must be read after the runtime snapshot.
      const current = await this.options.store.get()
      if (current.sessionID !== sessionID || current.turnID !== state.turnID) return questionsUnavailable()
      if (!questionActive(current, browser)) return Response.json({ questions: [] })
      const questions: PendingQuestion[] = projectQuestions({
        forms,
        browser: browser ? permissionScope(current, browser) : undefined,
        permissions: permissions.filter(request => current.pending[request.id] === sessionID &&
          (!browser || request.sessionID === sessionID)),
        turnID: current.turnID,
      })
      return Response.json({ questions })
    } catch {
      return questionsUnavailable()
    }
  }

  /**
   * Answer one pending interaction. The first answer wins: the runtime's own
   * pending check decides, so a second answer from HTTP or Slack is
   * `409 not_pending` rather than a second reply.
   */
  async answerQuestion(requestID: string, body: unknown, browser?: BrowserQuestionAccess, caller?: TrustedCaller): Promise<Response> {
    const state = await this.options.store.get()
    if (browserBlocked(state, browser)) return slackQuestionsBlocked()
    const parsed = answerBody(body, browser)
    if (!parsed.ok) return parsed.response
    const run = async () => this.answerParsed({
      state: await this.options.store.get(), requestID, parsed, browser, caller,
    })
    return parsed.answerKey ? this.answerGate.run(JSON.stringify([requestID, parsed.answerKey]), run) : run()
  }
  private async answerParsed(input2: {
    state: ConversationState; requestID: string; parsed: { input: QuestionAnswer; answerKey?: string };
    browser?: BrowserQuestionAccess; caller?: TrustedCaller
  }): Promise<Response> {
    const { state, requestID, browser, caller } = input2
    const { input, answerKey } = input2.parsed
    const scope = this.options.conversationID ?? "conversation"
    const actor = answerReceiptActor(caller)
    const turnID = input.turnID ?? state.turnID ?? null
    const prior = await priorAnswerReceipt({ storage: this.options.storage, scope, requestID, answerKey, input, actor })
    if (prior.response) return prior.response
    if (!state.sessionID) return questionConflict("stale")
    const intent = await beginKeyedIntent({
      storage: this.options.storage, scope, requestID, answerKey, requestDigest: prior.requestDigest,
      actor, turnID, sessionID: state.sessionID,
    })
    if (!intent) return Response.json({ ok: false, error: "answer_ack_unavailable" }, { status: 503 })
    const submitted = await this.submitAnswer(requestID, input, { sessionID: state.sessionID, turnID: input.turnID, browser })
    if (!submitted.ok) {
      if (answerKey) await clearAnswerIntent(this.options.storage, requestID, answerKey).catch(() => undefined)
      return submitted.response
    }
    return finalizeAcceptedAnswerSafely({ storage: this.options.storage, stateTurnID: state.turnID, scope, requestID, turnID,
      sessionID: state.sessionID, idempotencyKey: answerKey, requestDigest: prior.requestDigest, actor, caller,
      response: submitted.response, decision: answerDecisionSummary(input) })
  }
  private async submitAnswer(requestID: string, input: QuestionAnswer, owner: QuestionOwner): Promise<{ ok: boolean; response: Response }> {
    try {
      if (input.kind === "repository_inspection") {
        const response = await this.answerRepositoryInspection({ requestID, input, sessionID: owner.sessionID, turnID: input.turnID, browser: owner.browser })
        return { ok: response.ok, response }
      }
      if (input.kind === "permission") {
        const response = await this.onPermission({ requestID, decision: input.decision, ...(input.message ? { message: input.message } : {}) }, owner, approvalContextForBrowser(owner.browser))
        return response.ok ? { ok: true, response: new Response(null, { status: 204 }) } : { ok: false, response }
      }
      await this.replyOwnedForm(owner, requestID, input.answer)
      return { ok: true, response: new Response(null, { status: 204 }) }
    } catch (error) {
      await this.recordConflictReceipt({ requestID, input, sessionID: owner.sessionID, browser: owner.browser, error })
      return { ok: false, response: answerError(error) }
    }
  }
  private async answerRepositoryInspection(args: {
    requestID: string
    input: Extract<QuestionAnswer, { kind: "repository_inspection" }>
    sessionID: string
    turnID?: string
    browser?: BrowserQuestionAccess
  }): Promise<Response> {
    if (!args.turnID) return Response.json({ error: "turnID is required for repository inspection decisions" }, { status: 400 })
    const response = await this.repositoryInspection.answer(
      { sessionID: args.sessionID, turnID: args.turnID, browser: !!args.browser }, args.requestID, args.input.decision)
    const reasonCode = response.ok ? "repository_inspection_answer" : "scoped_inspection_refused"
    await this.recordDecision({ requestID: args.requestID, decision: args.input.decision }, approvalContextForBrowser(args.browser), {
      outcome: response.ok ? "sent" : "blocked", reasonCode, action: null, sessionID: args.sessionID, turnID: args.turnID,
    })
    return response
  }
  private async recordConflictReceipt(args: {
    requestID: string
    input: QuestionAnswer
    sessionID: string
    browser?: BrowserQuestionAccess
    error: unknown
  }): Promise<void> {
    if (!(args.error instanceof QuestionConflict) || args.input.kind === "question") return
    await this.recordDecision({ requestID: args.requestID, decision: args.input.decision }, approvalContextForBrowser(args.browser), {
      outcome: "blocked", reasonCode: args.error.code, action: null, sessionID: args.sessionID, turnID: args.input.turnID,
    })
  }

  /** `warm` reads on the runtime that is already running instead of preparing one. */
  async pendingForms(sessionID: string, access: "prepare" | "warm" = "prepare", signal?: AbortSignal): Promise<Form[]> {
    const accessPlan = controlPlaneBackend.controlPlanePendingFormsAccess(access)
    const read = accessPlan.mode === "warm" ? this.options.withWarmClient : this.options.withClient
    const rows = await read((client) => client.session.form.list({ sessionID }, { signal }), false)
    const pending: Form[] = []
    for (const row of rows) {
      const form = await read((client) => client.session.form.get({ sessionID, formID: row.id }, { signal }), false)
      if (form.id === row.id && controlPlaneBackend.controlPlanePendingForm(sessionID, form)) pending.push(form)
    }
    return pending
  }

  replyToForm(sessionID: string, formID: string, answer?: FormAnswer, turnID?: string): Promise<void> {
    return this.replyOwnedForm({ sessionID, turnID }, formID, answer)
  }

  private async replyOwnedForm(owner: QuestionOwner, formID: string, answer?: FormAnswer): Promise<void> {
    const { sessionID } = owner
    await this.options.withAdmissionLock(async () => {
      const upgrade = controlPlaneBackend.controlPlaneReplyUpgradeGate(await this.options.hasPendingRuntimeUpgrade())
      if (upgrade.blocked) throw new Error(upgrade.message)
      assertQuestionOwner(await this.options.store.get(), owner)
      const form = await this.options.withClient(
        (client) => client.session.form.get({ sessionID, formID }),
        false,
      )
      if (form.id !== formID || form.sessionID !== sessionID || form.state.status !== "pending") {
        throw new QuestionConflict("not_pending", "This question is no longer waiting for an answer.")
      }
      if (answer) {
        const sealed = await this.prepareFormAnswer(owner, form, answer)
        await this.options.withClient(
          (client) => client.session.form.reply({ sessionID, formID, answer: sealed.answer }),
          false,
        )
      }
      else await this.options.withClient(
        (client) => client.session.form.cancel({ sessionID, formID, message: "Cancelled from Slack" }),
        false,
      )
      const current = await this.options.store.get()
      const observation = controlPlaneBackend.controlPlaneFormObservationPlan(current, sessionID)
      await this.options.scheduleObservation(Date.now() + observation.delayMs, observation.payload)
    })
  }

  private async prepareFormAnswer(owner: QuestionOwner, form: Form, answer: FormAnswer) {
    if (owner.browser === "work" && secretForm(form)) throw new CredentialAccessDenied()
    if (owner.browser) assertQuestionOwner(await this.options.store.get(), owner)
    const sealed = await sealSecretAnswers(form, answer, this.options.writeSecret)
    if (owner.browser && sealed.stored.length) assertQuestionOwner(await this.options.store.get(), owner)
    return sealed
  }

  async onSlackForm(input: SlackFormRequest): Promise<Response> {
    try {
      const blocked = await this.slackFormBlocked(input)
      if (blocked) return blocked
      return await this.answerSlackForm(input)
    } catch (error) {
      const plan = controlPlaneBackend.controlPlaneSlackCatchPlan(errorMessage(error))
      return Response.json(plan.body, { status: plan.status })
    }
  }

  private async slackFormBlocked(input: SlackFormRequest): Promise<Response | undefined> {
    const inputGate = controlPlaneBackend.controlPlaneSlackInputGate({
      pendingUpgrade: await this.options.hasPendingRuntimeUpgrade(),
      input,
    })
    if (inputGate.blocked) return Response.json(inputGate.body, { status: inputGate.status })
    const state = await this.options.store.get()
    const gate = controlPlaneBackend.controlPlaneSlackBlocked({ pendingUpgrade: false, input, state })
    if (gate.blocked) return Response.json(gate.body, { status: gate.status })
    return undefined
  }

  private async answerSlackForm(input: SlackFormRequest): Promise<Response> {
    if (controlPlaneBackend.controlPlaneSlackCancel(input)) {
      await this.replyToForm(input.sessionID, input.formID)
      const ok = controlPlaneBackend.controlPlaneOkResponse()
      return Response.json(ok.body, { status: ok.status })
    }
    const forms = await this.pendingForms(input.sessionID)
    const match = controlPlaneBackend.controlPlaneSlackFormIndex(forms, input.formID)
    const form = match.index >= 0 ? forms[match.index] : undefined
    const plan = controlPlaneBackend.controlPlaneSlackFormPlan(form ?? null, input)
    if (plan.action === "error") return Response.json(plan.body, { status: plan.status })
    await this.replyToForm(input.sessionID, input.formID, plan.answer as FormAnswer)
    const ok = controlPlaneBackend.controlPlaneOkResponse()
    return Response.json(ok.body, { status: ok.status })
  }

  private async permissionSessionOrRefusal(input: PermissionRequest, owner?: QuestionOwner): Promise<{ sessionID: string } | { response: Response }> {
    const sessionID = await this.permissionSession(input, owner)
    if (sessionID) return { sessionID }
    const plan = controlPlaneBackend.controlPlanePermissionUnknown()
    this.emitTelemetry(plan.telemetry)
    return { response: Response.json(plan.body, { status: plan.status }) }
  }

  private async permissionSession(input: PermissionRequest, owner?: QuestionOwner): Promise<string | undefined> {
    if (!owner) {
      const peeked = await this.options.store.peekPermission(input.requestID)
      const plan = controlPlaneBackend.controlPlanePermissionFallback(peeked, input.sessionID)
      return plan.ok ? plan.sessionID : undefined
    }
    const state = await this.options.store.get()
    assertQuestionOwner(state, owner)
    const pending = state.pending[input.requestID]
    if (!pending) throw new QuestionConflict("not_pending")
    if (pending !== owner.sessionID) throw new QuestionConflict("foreign_turn")
    return pending
  }

  private async browserRefusal(owner: QuestionOwner | undefined, live: PendingInteractionSummary, decision: Decision): Promise<Conflict | undefined> {
    if (!owner?.browser) return undefined
    const state = await this.options.store.get()
    assertQuestionOwner(state, owner)
    if (state.pending[live.id] !== owner.sessionID) return "not_pending"
    const { options } = browserPermission(live, permissionScope(state, owner.browser))
    return options.includes(decision) ? undefined : "stale"
  }

  /** A local pending entry may outlive the runtime's reply acknowledgement.
   * Check the exact request on the same borrowed runtime before sending any
   * decision. Only a typed missing request is authoritative after a failure. */
  private async replyIfPending(input: PermissionRequest, sessionID: string, owner?: QuestionOwner): Promise<PermissionReplyOutcome> {
    const { requestID, decision } = input
    if (decision !== "once" && decision !== "always" && decision !== "reject") {
      return { response: questionConflict("stale"), outcome: "blocked", reasonCode: "invalid_decision", action: null }
    }
    try {
      const normal: PermissionRequest & { decision: NormalPermissionDecision } = { ...input, decision }
      return await this.options.withClient(
        (client) => this.replyLive(client, normal, sessionID, owner), false)
    } catch (error) {
      if (error instanceof QuestionConflict) {
        return { response: questionConflict(error.code), outcome: "blocked", reasonCode: error.code, action: null }
      }
      if (isPermissionNotFoundError(error) && error.requestID === requestID) {
        await this.options.store.clearPermission(requestID, sessionID)
        return { response: questionConflict("not_pending"), outcome: "blocked", reasonCode: "not_pending", action: null }
      }
      this.emitPermissionTelemetry("permission.reply.failed", "failed", "upstream_rejected")
      return { response: questionsUnavailable(), outcome: "failed", reasonCode: "upstream_rejected", action: null }
    }
  }

  private async replyLive(
    client: OpenCodeClient,
    input: PermissionRequest & { decision: NormalPermissionDecision },
    sessionID: string,
    owner?: QuestionOwner,
  ): Promise<PermissionReplyOutcome> {
    const { requestID, decision } = input
    const live = await withQuestionDeadline(signal => client.permission.get({ sessionID, requestID }, { signal }))
    const action = actionLabel(live.action)
    if (!matchesPermission(live, sessionID, requestID)) {
      return { response: questionsUnavailable(), outcome: "failed", reasonCode: "live_permission_mismatch", action }
    }
    if (decision === "always" && live.action === REPOSITORY_INSPECTION) {
      this.emitPermissionTelemetry("permission.reply.blocked", "blocked", "repository_inspection_requires_turn_grant")
      return { response: questionConflict("repository_inspection_requires_turn_grant"), outcome: "blocked",
        reasonCode: "repository_inspection_requires_turn_grant", action }
    }
    const blocked = await this.browserRefusal(owner, live, decision)
    if (blocked) return { response: questionConflict(blocked), outcome: "blocked", reasonCode: blocked, action }
    return this.deliverReply(client, input, sessionID, action)
  }

  private async deliverReply(
    client: OpenCodeClient,
    input: PermissionRequest & { decision: NormalPermissionDecision },
    sessionID: string,
    action: string | null,
  ): Promise<PermissionReplyOutcome> {
    const { requestID, decision } = input
    return withQuestionDeadline(async signal => {
      const message = decision === "reject" ? denialFeedback(input.message) ?? DENIED_FEEDBACK : undefined
      const send = () => client.permission.reply({ sessionID, requestID, decision, ...(message ? { message } : {}) }, { signal })
      const state = await this.options.store.get()
      const outcome = decision === "reject"
        ? await dispatchRejection(this.options.storage, state, { sessionID, requestID }, send)
        : await dispatchApproval(this.options.storage, state, { sessionID, requestID }, send)
      if (decision === "reject" && outcome === "sent") return { outcome: "sent", reasonCode: "operator_deny", action }
      return this.approvalOutcome(outcome, input, action)
    })
  }

  private approvalOutcome(
    outcome: "sent" | "blocked" | "unknown",
    input: PermissionRequest & { decision: NormalPermissionDecision },
    action: string | null,
  ): PermissionReplyOutcome {
    if (outcome === "blocked") {
      return { response: questionConflict("not_pending"), outcome: "blocked", reasonCode: "not_pending", action }
    }
    if (outcome === "unknown") {
      this.emitPermissionTelemetry("permission.reply.failed", "failed", "dispatch_unknown")
      return { response: Response.json({ error: "permission_dispatch_unknown" }, { status: 503 }),
        outcome: "unknown", reasonCode: "dispatch_unknown", action }
    }
    const reasonCode = input.decision === "always" ? "operator_allow_always" : "operator_allow_once"
    return { outcome: "sent", reasonCode, action }
  }

  private async decisionSnapshot(): Promise<DecisionSnapshot> {
    try {
      const state = await this.options.store.get()
      return {
        settingsVersion: safeSettingsVersion(state.settingsVersion),
        turnID: bounded(state.turnID),
        sessionID: bounded(state.sessionID),
      }
    } catch {
      return { settingsVersion: null, turnID: null, sessionID: null }
    }
  }

  private async authorizedPermissionSession(
    input: PermissionRequest,
    owner: QuestionOwner | undefined,
    context: PermissionApprovalContext,
  ): Promise<{ sessionID: string } | { response: Response }> {
    let resolved: { sessionID: string } | { response: Response }
    try {
      resolved = await this.permissionSessionOrRefusal(input, owner)
    } catch (error) {
      if (error instanceof QuestionConflict) {
        await this.recordDecision(input, context, {
          outcome: "blocked", reasonCode: error.code, action: null,
          sessionID: owner?.sessionID ?? input.sessionID, turnID: owner?.turnID,
        })
      }
      throw error
    }
    if (!("response" in resolved)) return resolved
    await this.recordDecision(input, context, {
      outcome: "blocked", reasonCode: "unknown_request", action: null, sessionID: owner?.sessionID ?? input.sessionID,
    })
    return { response: resolved.response }
  }

  private async recordDecision(
    input: PermissionRequest,
    context: PermissionApprovalContext,
    detail: PermissionDecisionDetail,
  ): Promise<void> {
    const conversationID = this.options.conversationID ? bounded(this.options.conversationID) : null
    const requestID = bounded(input.requestID)
    if (!conversationID || !requestID) return
    const snapshot = await this.decisionSnapshot()
    const receipt: PermissionDecisionReceiptInput = {
      conversationID,
      requestID,
      turnID: bounded(detail.turnID) ?? snapshot.turnID,
      sessionID: bounded(detail.sessionID) ?? snapshot.sessionID,
      decision: decisionValue(input.decision),
      outcome: detail.outcome,
      reasonCode: detail.reasonCode,
      action: detail.action,
      actor: context.actor,
      route: context.route,
      policyRevision: { settingsVersion: snapshot.settingsVersion, policyDigest: null },
    }
    await this.persistDecision(receipt)
  }

  private async persistDecision(receipt: PermissionDecisionReceiptInput): Promise<void> {
    try {
      await recordPermissionDecision(this.options.storage as PermissionDecisionStorage, receipt)
    } catch {
      this.emitPermissionTelemetry("permission.reply.failed", "failed", "receipt_persistence_failed")
    }
  }

  async onPermission(
    input: PermissionRequest,
    owner?: QuestionOwner,
    context: PermissionApprovalContext = UNKNOWN_APPROVAL,
  ): Promise<Response> {
    const scopedDecision = input.decision === ALLOW_REPOSITORY_INSPECTION || input.decision === USE_REPOSITORY_TOOLS ? input.decision : undefined
    if (scopedDecision) return this.scopedPermission(input, owner, context, scopedDecision)
    return this.options.withAdmissionLock(async () => {
      if (await this.options.hasPendingRuntimeUpgrade()) {
        this.emitPermissionTelemetry("permission.reply.blocked", "blocked", "runtime_upgrade_pending")
        await this.recordDecision(input, context, { outcome: "blocked", reasonCode: "runtime_upgrade_pending", action: null,
          sessionID: owner?.sessionID ?? input.sessionID })
        return Response.json({ error: "runtime upgrade is pending" }, { status: 409 })
      }
      const resolved = await this.authorizedPermissionSession(input, owner, context)
      if ("response" in resolved) return resolved.response
      const refusal = await this.replyIfPending(input, resolved.sessionID, owner)
      const detail: PermissionDecisionDetail = {
        outcome: refusal.outcome, reasonCode: refusal.reasonCode, action: refusal.action, sessionID: resolved.sessionID,
      }
      if (refusal.response) {
        await this.recordDecision(input, context, detail)
        return refusal.response
      }
      try {
        await this.options.store.clearPermission(input.requestID, resolved.sessionID)
      } catch (error) {
        this.emitTelemetry(controlPlaneBackend.controlPlanePermissionClearFailed())
        await this.recordDecision(input, context, {
          outcome: "unknown", reasonCode: "local_clear_failed", action: refusal.action, sessionID: resolved.sessionID,
        })
        throw error
      }
      await this.recordDecision(input, context, detail)
      this.emitTelemetry(controlPlaneBackend.controlPlanePermissionResolvedTelemetry(input.decision))
      return Response.json({ ok: true })
    })
  }

  private async scopedPermission(
    input: PermissionRequest,
    owner: QuestionOwner | undefined,
    context: PermissionApprovalContext,
    scopedDecision: RepositoryInspectionDecision,
  ): Promise<Response> {
    // Slack carries no client turnID; derive the owner from current state and
    // let the grant answer re-fence phase, session, turn, binding and pending
    // ownership under its own admission lock.
    const resolved = await this.authorizedPermissionSession(input, owner, context)
    if ("response" in resolved) return resolved.response
    const current = await this.options.store.get()
    const response = await this.repositoryInspection.answer(
      { sessionID: resolved.sessionID, turnID: current.turnID ?? "" }, input.requestID, scopedDecision)
    const reasonCode = response.ok ? "repository_inspection_answer" : "scoped_inspection_refused"
    await this.recordDecision(input, context, {
      outcome: response.ok ? "sent" : "blocked", reasonCode, action: null,
      sessionID: resolved.sessionID, turnID: current.turnID,
    })
    this.emitPermissionTelemetry("permission.resolved", response.ok ? "approved" : "blocked",
      response.ok ? undefined : "scoped_inspection_refused")
    return response.ok ? Response.json({ ok: true }) : response
  }
}
