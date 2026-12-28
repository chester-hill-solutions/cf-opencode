import { makeClient } from "../opencode"
import type { ConversationEvent } from "../events"
import { initialSlackHistory, readHistoryResponse, slackHistoryPrompt, type HistoryBudget } from "./slack-history"
import { slackHistorySource } from "../slack-history-source"
import { dispatchPromptID } from "./session-host"
import { slackRetrieval, type HistoryHost } from "./slack-retrieval"
import type { BudgetReservation, SlackTarget } from "../state"
import type { ConversationState, ConversationStore } from "../state"
import { benignSlackControlCommand } from "../state"
import { readSlackWorkspaceProfile, slackWorkspaceDiscardRequestID, slackWorkspacePublishRequestID, type SlackPublicationScope, type SlackWorkspaceCommandServices } from "../slack-workspace-commands"
import type { SlackAccessRequester, SlackEventRequest } from "./requests"
import { conversationProgress } from "../work-progress"
import { turnDigest, type TurnRecord } from "../turns"
import { isBusyPhase, ownsDispatchNotice, type AcceptedDispatch, type ConversationAdmissions } from "./admissions"
import type { BudgetReservationResult } from "./budget-reservations"
import type { ConversationControlPlane } from "./control-plane"
import type { ConversationRuntimeUpgrades } from "./runtime-upgrades"
import type { ConversationTurnExecution } from "./turn-execution"
import type { ConversationScheduler } from "./scheduler"
import type { ConversationRecoveryActions } from "./recovery-actions"
import type { ConversationSessions } from "./sessions"
import type { HarnessSettings } from "../settings"
import { logEvent } from "../log"
import { parseModelRef, type Env } from "../env"
import { checkSlackImageModel, downloadSlackImage, type ImageModelCheck, type SlackImageAttachment } from "../slack-images"
import { handleSlackCommand, type SlackTurnObservation } from "../slack-commands"
import { personalMemoryUser, renderMemoryContext, scopedMemoryContext, type MemoryContext, type MemoryServices } from "./memory-port"
import { slackStopOutcome, slackStopRequested, type SlackNoticeBlocks } from "../slack-notices"
import type { DeliveryControlResult } from "./delivery-controls"
import { readWorkspaceCheckBytes } from "./workspace-checks"
import { workspaceURLFromSlack } from "../workspace-access"
import { isWorkspaceRetry } from "./slack-workspace-context"
import { slackAdapterBackend as backend } from "../blood/api-slack-adapter"

type OpenCodeClient = ReturnType<typeof makeClient>
type SlackPrecheck = ReturnType<typeof backend.slackAdapterPrecheck>
type SlackTurnMetadata = Pick<TurnRecord, "slackAccessRequester" | "slackHistorySource">

export type { SlackEventRequest } from "./requests"

export interface ConversationSlackAdapterOptions {
  history?: HistoryHost
  startup?: import("./startup-context").StartupMetadata
  store: ConversationStore
  sessions: Pick<ConversationSessions, "ensure" | "baseline">
  admissions: Pick<ConversationAdmissions,
    "withLock" | "claim" | "enqueue" | "finishLocal" | "resumeDispatched" | "recordAccepted" | "active" |
    "generation" | "startStreamIfCurrent">
  budget: { acquire(): Promise<Exclude<BudgetReservationResult, { kind: "quota_refused" | "quota_unavailable" }>> } & {
    markDispatched(reservation: BudgetReservation, baseline: string | undefined, turn: TurnRecord): Promise<boolean>
  }
  controlPlane: Pick<ConversationControlPlane, "pendingForms" | "replyToForm">
  upgrades: Pick<ConversationRuntimeUpgrades, "hasPending">
  turnExecution: Pick<ConversationTurnExecution, "isPumping" | "startStream">
  controls: { steer(text: string): Promise<string>; stop(followUp?: string, target?: SlackTarget): Promise<DeliveryControlResult> }
  workspaceCommands?: {
    enabled?(target: SlackTarget): boolean
    reviewEnabled?(target: SlackTarget): boolean
    workspace?: SlackWorkspaceCommandServices["workspace"]
    repository: SlackWorkspaceCommandServices["repository"]
    review?: SlackWorkspaceCommandServices["review"]
    publish?: SlackWorkspaceCommandServices["publish"]
    publishStatus?: SlackWorkspaceCommandServices["publishStatus"]
    publishReviewed?: SlackWorkspaceCommandServices["publishReviewed"]
    prepareReviewed?: SlackWorkspaceCommandServices["prepareReviewed"]
    check(argv: string[], target: SlackTarget, eventID: string | undefined, checkTarget?: Parameters<SlackWorkspaceCommandServices["check"]>[1]): Promise<string>
    checks(target: SlackTarget): Promise<string>
  }
  observation(state: ConversationState, target: SlackTarget, source?: TurnRecord["slackHistorySource"]): Promise<SlackTurnObservation>
  scheduler: Pick<ConversationScheduler, "schedule">
  recovery: Pick<ConversationRecoveryActions, "active">
  /** Whether an execution is already warm; asking must never start one. */
  runtimeWarm(): boolean
  /** Read-only client use on a warm runtime. Throws rather than preparing one. */
  withWarmClient<T>(fn: (client: OpenCodeClient) => Promise<T>): Promise<T>
  withClient<T>(fn: (client: OpenCodeClient) => Promise<T>, recoverOnRejection?: boolean): Promise<T>
  withUsageLifecycle(cleanup: () => Promise<Response>): Promise<Response>
  settings(): Promise<HarnessSettings>
  /** Team and user memory; absent when the harness has no memory store wired. */
  memory?: MemoryServices
  usageToday(): Promise<{ date: string; costUSD: number; reservedUSD: number; input: number; output: number; historicalUsageUnreconciled?: boolean; unknownReconciliationCount?: number }>
  deliver(event: ConversationEvent, options?: { slack?: boolean; slackOwner?: (state: ConversationState) => boolean }): Promise<void>
  waitUntil(promise: Promise<unknown>): void
  conversationKey(): string
  env(): Pick<Env, "SLACK_BOT_TOKEN" | "SLACK_BOT_USER_ID" | "WORKSPACE_STATUS_ORIGIN" | "WORKSPACE_STATUS_PROVIDERS">
}

/** Slack event policy, commands, model/session controls, and delivery. */
export class ConversationSlackAdapter {
  constructor(private readonly options: ConversationSlackAdapterOptions) {
    options.history?.install(slackRetrieval(options.history, options, this.slack.bind(this)))
  }

  async handleControl(text: string, input: SlackEventRequest, target: SlackTarget): Promise<void> {
    const eventID = backend.slackAdapterControlEventId({
      hasEventID: input.eventID !== undefined && input.eventID !== null,
      eventID: input.eventID ?? "",
      channel: target.channel,
      ts: String(input.event.ts),
    })
    const workspaceServices = this.workspaceServices(target, input, eventID)
    const personalUser = personalMemoryUser(input.event, target.channel)
    const memory = this.options.memory
    await handleSlackCommand(text, {
      getState: async () => {
        const state = await this.options.store.get()
        const source = slackHistorySource(this.options.conversationKey(), input)
        return { ...state, ...conversationProgress(state), turnObservation: await this.options.observation(state, target, source) }
      },
      runtime: () => ({ warm: this.options.runtimeWarm() }),
      getDefaultModel: async () => (await this.options.settings()).model,
      getModels: async () => (await this.options.withWarmClient((client) => client.model.list({ location: { directory: "/workspace" } }))).data,
      getSession: (sessionID) => this.options.withWarmClient((client) => client.session.get({ sessionID })),
      listSessions: async () => (await this.options.withWarmClient((client) => client.session.list({ limit: 100, order: "desc" }))).data,
      switchModel: (ref) => this.changeModel(ref),
      selectSession: (sessionID) => this.changeSession(sessionID, target),
      newSession: () => this.changeSession(undefined, target),
      steer: (guidance) => this.options.controls.steer(guidance),
      stop: (followUp) => this.requestStop(followUp, target),
      leave: async () => {
        const plan = backend.slackAdapterLeave({ isDm: input.event.channel_type === "im" })
        if (plan.patch) await this.options.store.patch({ slackEngaged: false })
        return plan.reply
      },
      listForms: (sessionID) => this.options.controlPlane.pendingForms(sessionID, "warm"),
      answerForm: (sessionID, formID, answer) => this.options.controlPlane.replyToForm(sessionID, formID, answer),
      cancelForm: (sessionID, formID) => this.options.controlPlane.replyToForm(sessionID, formID),
      usageText: () => this.usageText(),
      reply: (message) => this.postChunked(target.channel, message, target.replyTs),
      setupUrl: backend.slackAdapterSetupUrl({
        origin: input.appUrl ? new URL(input.appUrl).origin : "",
      }),
      ...(workspaceServices ? { workspace: workspaceServices } : {}),
      ...(memory ? { memory: {
        personal: Boolean(personalUser),
        context: () => scopedMemoryContext(memory, personalUser),
        remember: (scope, text) => memory.remember(scope, text, input.event.user),
        forget: selection => memory.forget(selection, personalUser),
      } } : {}),
    })
  }

  /** Full workspace controls stay on the check channel; read-only review also activates on allowlisted channels. */
  private workspaceServices(target: SlackTarget, input: SlackEventRequest, eventID: string): SlackWorkspaceCommandServices | undefined {
    const workspace = this.options.workspaceCommands
    if (!workspace) return undefined
    const enabled = workspace.enabled ? workspace.enabled(target) : true
    const plan = backend.slackAdapterWorkspaceServices({
      enabledConfigured: workspace.enabled !== undefined,
      enabled,
      reviewEnabled: !enabled && workspace.reviewEnabled ? workspace.reviewEnabled(target) : false,
      hasReview: Boolean(workspace.review),
    })
    if (plan.mode === "full") return this.fullWorkspaceServices(workspace, target, input, eventID)
    if (plan.mode === "review") return this.reviewOnlyWorkspaceServices(workspace)
    return undefined
  }

  private fullWorkspaceServices(
    workspace: NonNullable<ConversationSlackAdapterOptions["workspaceCommands"]>, target: SlackTarget, input: SlackEventRequest, eventID: string,
  ): SlackWorkspaceCommandServices {
    const publicationScope: SlackPublicationScope = {
      actor: input.event.user ?? "", team: input.teamID ?? "", channel: target.channel,
      thread: target.replyTs ?? input.event.thread_ts ?? input.event.ts ?? "",
    }
    return {
      ...(workspace.workspace ? { workspace: workspace.workspace } : {}),
      discardRequestID: () => slackWorkspaceDiscardRequestID(this.options.conversationKey(), eventID),
      repository: workspace.repository,
      review: workspace.review,
      ...(workspace.publish ? { publish: workspace.publish } : {}),
      ...(workspace.publishStatus ? { publishStatus: workspace.publishStatus } : {}),
      ...(workspace.publishReviewed ? { publishReviewed: workspace.publishReviewed } : {}),
      prepareReviewed: workspace.prepareReviewed,
      publicationScope: () => publicationScope,
      publishRequestID: () => slackWorkspacePublishRequestID(this.options.conversationKey(), eventID),
      check: (argv, checkTarget) => workspace.check(argv, target, input.eventID, checkTarget),
      checks: () => workspace.checks(target),
    }
  }

  private reviewOnlyWorkspaceServices(
    workspace: NonNullable<ConversationSlackAdapterOptions["workspaceCommands"]>,
  ): SlackWorkspaceCommandServices {
    return {
      repository: async () => new Response(backend.slackAdapterMessage({ key: "workspace_controls_limited" }), { status: 501 }),
      review: workspace.review,
      check: async () => backend.slackAdapterMessage({ key: "review_only_check" }),
      checks: async () => backend.slackAdapterMessage({ key: "review_only_checks" }),
    }
  }

  async checkImageModel(sessionID: string): Promise<ImageModelCheck> {
    const models = (await this.options.withClient(
      (client) => client.model.list({ location: { directory: "/workspace" } }), false,
    )).data
    let selected: { providerID: string; id: string } | undefined
    try {
      const session = await this.options.withClient((client) => client.session.get({ sessionID }), false)
      const selection = backend.slackAdapterImageSelection({ session })
      if (selection.present) selected = { providerID: selection.providerID, id: selection.id }
    } catch {
      // Missing session metadata is unknown; do not guess from a stale override.
    }
    return checkSlackImageModel(selected, models)
  }

  imageCompatibilityMessage(check: ImageModelCheck, catalogueUnavailable = false): string {
    return backend.slackAdapterImageCompatibility({
      status: check.status,
      suggestions: "suggestions" in check ? check.suggestions : [],
      catalogueUnavailable,
    })
  }

  async onEvent(input: SlackEventRequest): Promise<Response> {
    const event = input.event
    const pre = backend.slackAdapterPrecheck({
      event,
      botUserId: this.options.env().SLACK_BOT_USER_ID ?? "",
    })
    if (pre.ignore) return Response.json({ ok: true })
    const target = backend.slackAdapterTarget({ channel: pre.channel, replyTs: input.replyTs ?? "" })
    if (await this.options.upgrades.hasPending()) {
      const plan = backend.slackAdapterUpgradePending()
      await this.postChunked(target.channel, plan.message, target.replyTs).catch(() => {})
      return Response.json({ error: plan.error }, { status: plan.status })
    }
    return this.routeMessage(input, target, pre)
  }

  private async routeMessage(input: SlackEventRequest, target: SlackTarget, pre: SlackPrecheck) {
    const route = this.eventRoute(input, pre, await this.options.store.get())
    if (route.ignore) return Response.json({ ok: true })
    const eventID = route.eventIDPresent ? route.eventID : undefined
    const provenance = pre.commandValid ? benignSlackControlCommand(pre.commandName) : undefined
    if (eventID && !(await this.options.store.claimEvent(eventID, provenance))) return Response.json({ ok: true, duplicate: true })
    if (route.patchEngaged) await this.options.store.patch({ slackEngaged: true })
    if (!pre.commandValid) return this.admitMessage(input, target, pre)
    if (eventID) await this.options.store.markTombstone(eventID, provenance)
    await this.handleControl(pre.text, { ...input, ...(eventID ? { eventID } : {}) }, target)
    return Response.json({ ok: true, command: true })
  }

  private eventRoute(input: SlackEventRequest, pre: SlackPrecheck, state: ConversationState) {
    const { event } = input
    return backend.slackAdapterRoute({
      eventType: event.type ?? "",
      channel: pre.channel,
      ts: event.ts ?? "",
      threadTs: event.thread_ts ?? "",
      hasEventID: input.eventID !== undefined && input.eventID !== null,
      eventID: input.eventID ?? "",
      isDm: pre.isDm,
      slackEngaged: Boolean(state.slackEngaged),
      commandValid: pre.commandValid,
    })
  }

  private async admitMessage(input: SlackEventRequest, target: SlackTarget, pre: SlackPrecheck) {
    const { event } = input
    const hasImage = pre.hasImage
    const metadata = this.slackTurnMetadata(input, target, pre.text)
    let prepared: { immediate: string; queued: string }
    let sessionID = ""
    let baseline: string | undefined
    let imageAttachment: SlackImageAttachment | undefined
    try {
      prepared = await this.buildPrompt(event, target.channel, pre.text)
    } catch (error) {
      logEvent("admission.failed", { transport: "slack", stage: "context" })
      if (hasImage) return this.refuseSlackTurn(target, input.eventID, backend.slackAdapterMessage({ key: "image_context_failed" }))
      return this.queueSlackResponse({ prompt: this.secureAccessBrief(pre.text), target, metadata, eventID: input.eventID, priorError: error })
    }

    if (!(await this.options.admissions.claim())) {
      if (hasImage) return this.refuseSlackTurn(target, input.eventID, backend.slackAdapterMessage({ key: "image_busy" }))
      return this.queueSlackResponse({ prompt: prepared.queued, target, metadata, eventID: input.eventID })
    }

    const generation = this.options.admissions.generation
    if (hasImage) {
      const image = await this.prepareImage(input, target, pre)
      if (image instanceof Response) return image
      sessionID = image.sessionID
      imageAttachment = image.imageAttachment
    }
    try {
      if (!sessionID) sessionID = await this.options.sessions.ensure(pre.text, "slack", target)
      baseline = await this.options.sessions.baseline(sessionID)
    } catch (error) {
      this.options.admissions.finishLocal()
      logEvent("admission.failed", { transport: "slack", stage: "readiness" })
      if (hasImage) {
        imageAttachment = undefined
        await this.options.store.advance("idle")
        return this.refuseSlackTurn(target, input.eventID, backend.slackAdapterMessage({ key: "image_session_start" }))
      }
      // Startup failed before any budget hold or provider dispatch. Clear the
      // persisted admission claim before enqueueing so FIFO drain can proceed.
      await this.options.store.patch({ phase: "idle", admissionID: undefined, admissionStartedAt: undefined })
      return this.queueSlackResponse({ prompt: prepared.queued, target, metadata, eventID: input.eventID, priorError: error, advanceOnFailure: true })
    }

    return this.dispatchMessage({ target, eventID: input.eventID, sessionID, generation, baseline, prompt: prepared.immediate, metadata, imageAttachment })
  }

  private async prepareImage(input: SlackEventRequest, target: SlackTarget, pre: SlackPrecheck) {
    let sessionID: string
    try {
      sessionID = await this.options.sessions.ensure(pre.text, "slack", target)
    } catch (error) {
      this.options.admissions.finishLocal()
      await this.options.store.advance("idle")
      const message = backend.slackAdapterMessage({
        key: error instanceof Error && error.message.includes("container capacity reached") ? "image_session_start" : "image_session_model",
      })
      return this.refuseSlackTurn(target, input.eventID, message)
    }

    let check: ImageModelCheck
    let catalogueUnavailable = false
    try {
      check = await this.checkImageModel(sessionID)
    } catch {
      catalogueUnavailable = true
      check = checkSlackImageModel(undefined, undefined)
    }
    if (check.status !== "compatible") {
      await this.refuseSlackReservation(target, input.eventID, this.imageCompatibilityMessage(check, catalogueUnavailable))
      return Response.json({ ok: true, image: "model-incompatible" })
    }
    try {
      const imageAttachment = await downloadSlackImage(input.event.files ?? [], this.options.env().SLACK_BOT_TOKEN ?? "")
      return { sessionID, imageAttachment }
    } catch (error) {
      await this.refuseSlackReservation(target, input.eventID, backend.slackAdapterMessage({ key: "image_invalid", detail: String(this.errorMessage(error)) }))
      return Response.json({ ok: true, image: "invalid" })
    }
  }

  private async dispatchMessage(input: {
    target: SlackTarget; eventID?: string; sessionID: string; generation: number; baseline?: string
    prompt: string; metadata: SlackTurnMetadata; imageAttachment?: SlackImageAttachment
  }) {
    const { target, sessionID, generation, baseline, prompt, metadata } = input
    const reservation = await this.options.budget.acquire()
    const detail = "message" in reservation ? String(reservation.message) : ""
    const decision = backend.slackAdapterReservationDecision({ kind: reservation.kind, message: detail })
    if (decision.action === "refuse") return this.refuseSlackReservation(target, input.eventID, decision.message)
    if (decision.action === "resume") {
      await this.options.admissions.resumeDispatched()
      return this.refuseSlackTurn(target, input.eventID, decision.message)
    }
    if (reservation.kind !== "granted") return this.refuseSlackReservation(target, input.eventID, decision.message)
    const turn = await slackTurn(prompt, "accepted", metadata)
    if (!(await this.options.budget.markDispatched(reservation.reservation, baseline, turn))) {
      return this.refuseSlackReservation(target, input.eventID, backend.slackAdapterMessage({ key: "mark_dispatched_failed" }))
    }
    const dispatch = { sessionID, generation, turnID: turn.id, reservationID: reservation.reservation.reservationID, reservationDate: reservation.reservation.date }
    try {
      await this.options.withClient((client) => client.session.prompt({
        sessionID, text: prompt, id: dispatchPromptID(dispatch.reservationID),
        delivery: "queue",
        metadata: this.options.startup?.(sessionID, dispatch.reservationID, "slack"),
        ...(input.imageAttachment ? { files: [input.imageAttachment] } : {}),
      }))
    } catch (error) {
      input.imageAttachment = undefined
      if (await this.recordSlackDispatch(dispatch, baseline, input.eventID, "ambiguous")) await this.ambiguousNotice(dispatch, error)
      return Response.json({ ok: true, unconfirmed: true })
    }
    input.imageAttachment = undefined
    if (await this.recordSlackDispatch(dispatch, baseline, input.eventID, "acknowledged")) {
      await this.startSlackStream(dispatch, sessionID)
    }
    return Response.json({ ok: true, sessionID })
  }

  private async startSlackStream(owner: AcceptedDispatch, sessionID: string) {
    const settings = await this.options.settings().catch(() => undefined)
    if (settings?.streaming) await this.options.admissions.startStreamIfCurrent(owner, () => this.options.waitUntil(this.options.turnExecution.startStream(sessionID)))
  }

  private async recordSlackDispatch(
    owner: AcceptedDispatch, baseline: string | undefined, eventID: string | undefined, outcome: "ambiguous" | "acknowledged",
  ) {
    const recorded = await this.options.admissions.recordAccepted(baseline, outcome, owner)
    // Delivery may have reached the provider even if another turn now owns the conversation.
    if (eventID) await this.options.store.markTombstone(eventID).catch(() => {})
    return recorded !== false
  }

  private async ambiguousNotice(owner: AcceptedDispatch, error: unknown) {
    const slackOwner = (state: ConversationState) => ownsDispatchNotice(state, owner)
    if (!slackOwner(await this.options.store.get())) return
    await this.options.deliver({
      type: "error", turnID: owner.turnID, message: backend.slackAdapterMessage({ key: "dispatch_unknown", detail: String(this.errorMessage(error)) }),
    }, { slackOwner }).catch(() => {})
  }

  private async refuseSlackTurn(target: SlackTarget, eventID: string | undefined, message: string): Promise<Response> {
    await this.postChunked(target.channel, message, target.replyTs).catch(() => {})
    if (eventID) await this.options.store.releaseEvent(eventID).catch(() => {})
    return Response.json({ ok: true, queued: false })
  }

  private async refuseSlackReservation(target: SlackTarget, eventID: string | undefined, message: string): Promise<Response> {
    this.options.admissions.finishLocal()
    await this.options.store.advance("idle")
    return this.refuseSlackTurn(target, eventID, message)
  }

  private slackTurnMetadata(input: SlackEventRequest, target: SlackTarget, text: string): SlackTurnMetadata {
    const requester = slackAccessRequester(input, target, text, this.options.env().WORKSPACE_STATUS_PROVIDERS)
    const source = slackHistorySource(this.options.conversationKey(), input)
    return {
      ...(requester ? { slackAccessRequester: requester } : {}),
      ...(source ? { slackHistorySource: source } : {}),
    }
  }

  private async enqueueSlackTurn(prompt: string, target: SlackTarget, metadata: SlackTurnMetadata) {
    return this.options.admissions.enqueue(prompt, target, { turn: await slackTurn(prompt, "queued", metadata) })
  }

  private async queueSlackResponse(input: {
    prompt: string
    target: SlackTarget
    metadata: SlackTurnMetadata
    eventID?: string
    priorError?: unknown
    advanceOnFailure?: boolean
  }): Promise<Response> {
    const queued = await this.enqueueSlackTurn(input.prompt, input.target, input.metadata)
    const accepted = queued.kind === "enqueued"
    if (!accepted) {
      if (input.advanceOnFailure) await this.options.store.advance("idle")
      await this.postChunked(input.target.channel, this.queueFailureMessage(queued, input.priorError), input.target.replyTs).catch(() => {})
    }
    if (!accepted && input.eventID) await this.options.store.releaseEvent(input.eventID).catch(() => {})
    return Response.json({ ok: true, queued: accepted, queueResult: this.safeQueueResult(queued) })
  }

  private async requestStop(followUp: string | undefined, target: SlackTarget): Promise<string | undefined> {
    const result = await this.options.controls.stop(followUp, target)
    const plan = backend.slackAdapterStopGate({ result, followUp: followUp ?? "" })
    if (plan.action !== "post") return plan.message
    if (!result.turnID) return plan.message
    await this.postStopNotice(result, result.turnID, target).catch(() => logEvent("slack.stop_notice_failed"))
    return undefined
  }

  private async postStopNotice(result: DeliveryControlResult, turnID: string, target: SlackTarget): Promise<void> {
    const notice = slackStopRequested(result)
    const destination = { channel: target.channel, hasReplyTs: target.replyTs !== undefined, replyTs: target.replyTs ?? "" }
    const body = backend.slackAdapterStopPostBody({ ...destination, text: notice.text, blocks: notice.blocks })
    const { ts } = await this.slack("chat.postMessage", body)
    const stored = backend.slackAdapterStopStoreNotice({ ...destination, ts: ts ?? null })
    if (!stored.record || !stored.value) return
    await this.options.store.transitionTurn(turnID, { slackStopNotice: stored.value })
    // A quick stop may have settled while Slack acknowledged the first post.
    this.refreshStopNotice(turnID)
  }

  private refreshStopNotice(turnID: string): void {
    this.options.waitUntil(this.updateStopNotice(turnID).catch(() => logEvent("slack.stop_notice_update_failed")))
  }

  private async updateStopNotice(turnID: string): Promise<void> {
    const turn = await this.options.store.getTurn(turnID)
    if (!turn) return
    const gate = backend.slackAdapterStopNoticeGate({ turn })
    if (!gate.update) return
    const outcome = slackStopOutcome(turn)
    const body = backend.slackAdapterStopUpdateBody({
      channel: gate.channel,
      messageTs: gate.messageTs,
      text: outcome.text,
      blocks: outcome.blocks,
    })
    await this.slack("chat.update", body)
    await this.options.store.transitionTurn(turnID, { slackStopNotice: undefined })
  }

  async deliverToSlack(event: ConversationEvent, owns?: (state: ConversationState) => boolean): Promise<void> {
    if (event.type === "settled" && event.turnID && this.settledDeliveryRefresh()) {
      this.refreshStopNotice(event.turnID)
      return
    }
    const state = await this.options.store.get()
    if (!state.slack || (owns && !owns(state))) return
    const action = backend.slackAdapterDeliveryAction({
      eventType: event.type,
      hasToken: Boolean(this.options.env().SLACK_BOT_TOKEN),
      hasSlack: true,
    })
    await this.deliverSlackEvent(state.slack, event, action.action, state.turns)
  }

  private settledDeliveryRefresh(): boolean {
    return backend.slackAdapterDeliveryRefresh({
      eventType: "settled",
      hasTurnID: true,
      hasToken: Boolean(this.options.env().SLACK_BOT_TOKEN),
    })
  }

  private async deliverSlackEvent(target: SlackTarget, event: ConversationEvent, action: string, turns?: TurnRecord[]): Promise<void> {
    if (action === "assistant" && event.type === "assistant") {
      await this.postChunked(target.channel, event.text, target.replyTs)
    } else if (action === "permission" && event.type === "permission") {
      await this.postPermission(target, event)
    } else if (action === "error" && event.type === "error") {
      await this.postChunked(target.channel, this.errorText({ turns }, event), target.replyTs)
    }
  }

  async postChunked(channel: string, text: string, threadTs?: string, blocks?: SlackNoticeBlocks): Promise<void> {
    const plan = backend.slackAdapterPostChunked({
      channel,
      text,
      hasThreadTs: threadTs !== undefined,
      threadTs: threadTs ?? "",
      hasBlocks: Boolean(blocks),
      blocks: blocks ?? null,
    })
    for (const call of plan.calls) await this.slack(call.method, call.body)
  }

  async postFinalReply(target: SlackTarget, text: string, format: "text" | "markdown" = "text"): Promise<void> {
    const token = this.options.env().SLACK_BOT_TOKEN
    const plan = backend.slackAdapterFinalReply({
      channel: target.channel,
      replyTs: target.replyTs ?? "",
      text,
      format,
      hasToken: Boolean(token),
    })
    if (!token || !plan.ok) throw new Error(plan.error)
    const response = await fetch("https://slack.com/api/chat.postMessage", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: plan.body,
      signal: AbortSignal.timeout(10000),
      redirect: "manual",
    })
    if (!response.ok) {
      void response.body?.cancel().catch(() => {})
      throw new Error(backend.slackAdapterMessage({ key: "final_reply_unacknowledged" }))
    }
    // Slack can echo Markdown as a larger rich-text message in its acknowledgement.
    const body = JSON.parse(new TextDecoder().decode(await readWorkspaceCheckBytes(response.body, plan.responseLimit, 10000))) as unknown
    const ack = backend.slackAdapterFinalReplyAck({ body })
    if (!ack.ok) throw new Error(ack.error)
  }

  private async postPermission(target: SlackTarget, event: Extract<ConversationEvent, { type: "permission" }>): Promise<void> {
    const body = backend.slackAdapterPermissionPost({
      event,
      key: this.options.conversationKey(),
      channel: target.channel,
      replyTs: target.replyTs ?? "",
    })
    await this.slack("chat.postMessage", body)
  }

  async slack(method: string, body: Record<string, unknown>, attempt = 0, history?: HistoryBudget): Promise<Record<string, any>> {
    const token = this.options.env().SLACK_BOT_TOKEN
    if (!token) throw new Error(backend.slackAdapterMessage({ key: "slack_token_missing" }))
    const res = await fetch(`https://slack.com/api/${method}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify(body),
      ...(history ? { signal: history.signal } : {}),
    })
    if (history) return readHistoryResponse(res, history, attempt, () => this.slack(method, body, attempt + 1, history))
    const retry = backend.slackAdapterApiRetry({
      method,
      status: res.status,
      attempt,
      retryAfter: res.headers.get("retry-after") ?? "",
    })
    if (retry.action === "error") throw new Error(retry.error)
    if (retry.action === "retry") {
      await sleep(retry.delayMs)
      return this.slack(method, body, attempt + 1)
    }
    return checkedSlackResponse(method, await res.json<Record<string, unknown>>())
  }

  private async usageText(): Promise<string> {
    const usage = await this.options.usageToday()
    const settings = await this.options.settings()
    return backend.slackAdapterUsageText({ usage, dailyBudgetUSD: settings.dailyBudgetUSD ?? null })
  }

  private async requireIdle(): Promise<import("../state").ConversationState> {
    const state = await this.options.store.get()
    if (await this.options.upgrades.hasPending()) {
      throw new Error(backend.slackAdapterRequireIdle({ upgradePending: true }).error)
    }
    const gate = backend.slackAdapterRequireIdle({
      upgradePending: false,
      active: this.options.admissions.active,
      pumping: this.options.turnExecution.isPumping,
      recovery: this.options.recovery.active,
      busyPhase: isBusyPhase(state.phase),
      hasQueue: Boolean(state.queue?.length),
      hasBudgetReservation: Boolean(state.budgetReservation),
    })
    if (!gate.ok) throw new Error(gate.error)
    return state
  }

  private async changeModel(ref: string): Promise<void> {
    await this.options.admissions.withLock(async () => {
      const state = await this.requireIdle()
      const model = parseModelRef(ref)
      if (!model) throw new Error(backend.slackAdapterMessage({ key: "model_ref_invalid" }))
      const { sessionID } = state
      if (sessionID) await this.options.withClient((client) => client.session.switchModel({ sessionID, model }), false)
      await this.options.store.patch({ modelOverride: ref })
    })
  }

  private async changeSession(sessionID: string | undefined, target: SlackTarget): Promise<void> {
    await this.options.admissions.withLock(async () => {
      const current = await this.requireIdle()
      let selectedModel = current.modelOverride
      if (sessionID) {
        const detail = await this.options.withClient((client) => client.session.get({ sessionID }), false)
        const plan = backend.slackAdapterSessionDetail({ sessionID, detail })
        if (!plan.ok) throw new Error(plan.error)
        selectedModel = plan.modelPresent ? plan.model : undefined
      }
      const response = await this.options.withUsageLifecycle(async () => {
        await this.options.store.patch(backend.slackAdapterSessionPatch({
          hasSessionID: sessionID !== undefined,
          sessionID: sessionID ?? "",
          hasModelOverride: selectedModel !== undefined,
          modelOverride: selectedModel ?? "",
          channel: target.channel,
          hasReplyTs: target.replyTs !== undefined,
          replyTs: target.replyTs ?? "",
        }))
        return Response.json({ ok: true })
      })
      if (!response.ok) {
        const body = await response.json() as { error?: string }
        throw new Error(body.error ?? "Cannot change sessions while usage is unresolved.")
      }
    })
  }

  private safeQueueResult(result: Awaited<ReturnType<ConversationAdmissions["enqueue"]>>): Record<string, unknown> {
    return backend.slackAdapterQueueResult({ result })
  }

  /** Error reply text plus the failed turn's admission next step, when it has one. */
  private errorText(state: { turns?: TurnRecord[] }, event: Extract<ConversationEvent, { type: "error" }>): string {
    return backend.slackAdapterErrorText({
      message: event.message,
      turnID: event.turnID ?? "",
      turns: state.turns ?? null,
    })
  }

  private queueFailureMessage(result: Awaited<ReturnType<ConversationAdmissions["enqueue"]>>, priorError?: unknown): string {
    return backend.slackAdapterQueueFailure({ result, priorError: String(this.errorMessage(priorError)) })
  }

  private async buildPrompt(event: SlackEventRequest["event"], channel: string, text: string) {
    const input = { channel, ts: event.ts ?? "", threadTs: event.thread_ts, text }
    const [history, memory, workspace] = await Promise.all([
      initialSlackHistory(input, this.options.env().SLACK_BOT_USER_ID ?? "", this.slack.bind(this)),
      this.memoryContext(personalMemoryUser(event, channel)),
      this.workspaceBrief(),
    ])
    const prompt = slackHistoryPrompt(input, history, Boolean(this.options.history))
    const compose = (notes: MemoryContext | undefined) => backend.slackAdapterPromptFinal({
      remembered: renderMemoryContext(notes),
      workspaceBrief: workspace,
      prompt,
      workspaceStatusOrigin: Boolean(this.options.env().WORKSPACE_STATUS_ORIGIN),
    })
    // FIFO replays the persisted text verbatim. Keep the soul, but never freeze
    // revocable notes into a queued turn or its digest.
    return { immediate: compose(memory), queued: compose(memory && { team: [], user: [] }) }
  }

  private secureAccessBrief(prompt: string): string {
    return backend.slackAdapterSecureAccessBrief({
      prompt,
      workspaceStatusOrigin: Boolean(this.options.env().WORKSPACE_STATUS_ORIGIN),
    })
  }

  private memoryContext(user: string | undefined): Promise<MemoryContext | undefined> {
    const memory = this.options.memory
    if (!memory) return Promise.resolve(undefined)
    return scopedMemoryContext(memory, user).catch(() => undefined)
  }

  /** Where this conversation works; sent with every prompt, not gated by the check channel. */
  private async workspaceBrief(): Promise<string> {
    const workspace = this.options.workspaceCommands
    if (!workspace) return ""
    const [{ workspaceRepository }, settings, retention] = await Promise.all([
      this.options.store.get(),
      this.options.settings(),
      workspace.workspace ? this.retentionPrompt(workspace.workspace) : Promise.resolve(""),
    ])
    // The brief is not gated on the check-channel feature: every session is told
    // where it works. What stays gated is the check-channel command surface.
    return backend.slackAdapterWorkspaceBrief({
      enabled: true,
      hasWorkspaceRepository: Boolean(workspaceRepository),
      workspaceRepo: settings.workspaceRepo ?? "",
      retention,
    })
  }

  private async retentionPrompt(workspace: NonNullable<SlackWorkspaceCommandServices["workspace"]>): Promise<string> {
    try {
      const profile = await readSlackWorkspaceProfile(workspace)
      return backend.slackAdapterRetentionPrompt({ ok: true, retention: profile.retention, status: profile.status })
    } catch {
      return backend.slackAdapterRetentionPrompt({ ok: false })
    }
  }

  private errorMessage(error: unknown): string {
    if (error instanceof Error) return error.message
    try { return JSON.stringify(error) } catch { return String(error) }
  }
}

function checkedSlackResponse(method: string, json: Record<string, unknown>) {
  const error = json.error ?? null
  const result = backend.slackAdapterApiResult({
    method,
    ok: Boolean(json.ok),
    hasError: error !== null,
    error: String(error ?? ""),
  })
  if (!result.ok) throw new Error(result.error)
  return json
}

function sleep(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)) }

function slackAccessRequester(input: SlackEventRequest, target: SlackTarget, text: string, catalog?: string): SlackAccessRequester | undefined {
  const identity = backend.slackAdapterAccessIdentity({
    event: {
      user: input.event.user ?? null,
      thread_ts: input.event.thread_ts ?? null,
      ts: input.event.ts ?? null,
    },
    teamID: input.teamID ?? null,
    appUrl: input.appUrl ?? null,
    target: {
      channel: target.channel,
      replyTs: target.replyTs ?? null,
    },
  })
  if (!identity) return undefined
  const workspaceURL = workspaceURLFromSlack(text, catalog)
  const workspaceContext = backend.slackAdapterWorkspaceContext({
    workspaceURLPresent: Boolean(workspaceURL),
    workspaceURL: workspaceURL ?? "",
    retryWorkspace: workspaceURL ? false : isWorkspaceRetry(text),
  })
  return Object.assign(identity, workspaceContext) as SlackAccessRequester
}

async function slackTurn(text: string, state: "accepted" | "queued", metadata: SlackTurnMetadata) {
  const requester = metadata.slackAccessRequester
  const digest = await turnDigest({ text, delivery: "queue" })
  const turn = backend.slackAdapterTurn<TurnRecord>({
    id: crypto.randomUUID(),
    now: Date.now(),
    digest,
    state,
    hasRequester: requester !== undefined,
    requester: requester ?? null,
  })
  return metadata.slackHistorySource ? { ...turn, slackHistorySource: metadata.slackHistorySource } : turn
}
