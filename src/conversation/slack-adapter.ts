import { makeClient } from "../opencode"
import type { ConversationEvent } from "../events"
import { chunkText, mrkdwnEscape, stripSlackMention } from "../adapters/slack"
import { initialSlackHistory, readHistoryResponse, slackHistoryPrompt, type HistoryBudget } from "./slack-history"
import { slackHistorySource } from "../slack-history-source"
import { dispatchPromptID } from "./session-host"
import { slackRetrieval, type HistoryHost } from "./slack-retrieval"
import type { BudgetReservation, SlackTarget } from "../state"
import type { ConversationState, ConversationStore } from "../state"
import { benignSlackControlCommand } from "../state"
import { readSlackWorkspaceProfile, slackWorkspaceDiscardRequestID, slackWorkspacePublishRequestID, type SlackPublicationScope, type SlackWorkspaceCommandServices } from "../slack-workspace-commands"
import type { SlackAccessRequester, SlackEventRequest } from "./requests"
import type { SlackTurnObservation } from "./turn-deadline-observation"
import { admissionFailureGuidance, conversationProgress } from "../work-progress"
import { isTerminalTurn, newTurn, turnDigest, type TurnRecord } from "../turns"
import { isBusyPhase, ownsDispatchNotice, type AcceptedDispatch, type ConversationAdmissions } from "./admissions"
import type { BudgetReservationResult } from "./budget-reservations"
import type { ConversationControlPlane, SlackFormRequest } from "./control-plane"
import type { ConversationRuntimeUpgrades } from "./runtime-upgrades"
import type { ConversationTurnExecution } from "./turn-execution"
import type { ConversationScheduler } from "./scheduler"
import type { ConversationRecoveryActions } from "./recovery-actions"
import type { ConversationSessions } from "./sessions"
import type { HarnessSettings } from "../settings"
import { logEvent } from "../log"
import { retryAfterSeconds } from "../backoff"
import { isSettled } from "../messages"
import { parseModelRef, type Env } from "../env"
import { checkSlackImageModel, downloadSlackImage, formatSlackImageModelSuggestions, type ImageModelCheck, type SlackImageAttachment } from "../slack-images"
import { parseSlackCommand } from "../slack-command-format"
import { handleSlackCommand } from "../slack-commands"
import { personalMemoryUser, renderMemoryContext, scopedMemoryContext, type MemoryContext, type MemoryServices } from "./memory-port"
import { slackStopOutcome, slackStopRequested, type SlackNoticeBlocks } from "../slack-notices"
import { stopMessage, type DeliveryControlResult } from "./delivery-controls"
import { readWorkspaceCheckBytes } from "./workspace-checks"
import { SLACK_ACTOR_ID, workspaceURLFromSlack } from "../workspace-access"
import { isWorkspaceRetry } from "./slack-workspace-context"
import { REPOSITORY_INSPECTION } from "../repository-inspection"

/** The two halves of the general-workspace brief, kept beside its rendering. */
const GENERAL_WORKSPACE = "/workspace is this conversation's general workspace. No repository is configured; existing files or checkouts may still be present. Durable projects, scripts, analysis, documents, prototypes and new projects may start blank and remain repository-free permanently. Keeping work requires no git initialization, commit or remote. A project name alone does not identify a checkout. Inspect relevant /workspace contents, consult available project context, or ask for the repository/location when needed. Do not blindly search other filesystem roots for a named project."
const WORKSPACE_PATH = "/workspace is this conversation's working directory; files, checkouts and scripts live there. Keep a new checkout in its own subdirectory, copy only the work the user asked for, and report conflicts before overwriting."
/** Facts about the machine, so capability is not discovered by probing. */
const ENVIRONMENT = "This container ships a fixed toolset. Only the tools that are installed are available: there is no package manager configured for adding others, so do not install packages to work around a missing tool; name the missing tool and stop. No credentials are configured unless the workspace profile or the user names them: do not hunt for tokens in environment variables, home directories or /data. Outbound network access may be restricted per workspace; when a host is unreachable, say which one and stop instead of retrying. If the data, repository or service a task needs is not in /workspace and no credential is configured for it, say so in your first reply rather than searching filesystem roots."

const CARRY_WORK = "If the user explicitly asks to clone, use or create a repository within /workspace and carry existing work, keep a new checkout in a separate subdirectory unless the user chose an existing checkout. Copy only requested work, excluding workspace/runtime metadata; preserve originals and report conflicts before overwriting. Creating a checkout with tools does not register a conversation repository binding or establish credential access. Push or publish only when the user instructs it."

const SECURE_SLACK_ACCESS = "Slack credential handling: API keys, tokens, passwords and session cookies must only be entered in a secure credential form. Never ask for them in a Slack message or DM or accept them from conversation history. Use a secure credential tool if one is available. If none can connect the service, say that secure entry is unavailable and ask only for non-secret details, such as the workspace URL."
const SLACK_WORKSPACE_STATUS = "For a request about a hosted workspace, call workspace_status before inspecting local files, fetching the login page or replying. Pass the workspace URL from this message or earlier in the same thread, including when the latest message offers an API key. If only a name or ID is known, use workspace_status to discover supported workspaces and ask for the workspace URL when the match is unclear. When the tool requests access, it posts a Connect workspace button and will resume this turn. Let the secure form handle the key."

type OpenCodeClient = ReturnType<typeof makeClient>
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
    const eventID = input.eventID ?? `slack:${target.channel}:${input.event.ts}`
    const workspaceServices = this.workspaceServices(target, input, eventID)
    const memory = this.options.memory
    const personalUser = personalMemoryUser(input.event, target.channel)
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
        if (input.event.channel_type === "im") return "This is a DM; use `!new` for a fresh session or `!stop` to interrupt work."
        await this.options.store.patch({ slackEngaged: false })
        return "Stopped following this thread. Mention me to re-engage; use `!stop` to interrupt current work."
      },
      listForms: (sessionID) => this.options.controlPlane.pendingForms(sessionID, "warm"),
      answerForm: (sessionID, formID, answer) => this.options.controlPlane.replyToForm(sessionID, formID, answer),
      cancelForm: (sessionID, formID) => this.options.controlPlane.replyToForm(sessionID, formID),
      usageText: () => this.usageText(),
      reply: (message) => this.postChunked(target.channel, message, target.replyTs),
      setupUrl: input.appUrl ? `${new URL(input.appUrl).origin}/onboarding/` : "the web app's /onboarding/ page",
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
    const full = !workspace.enabled || workspace.enabled(target)
    if (full) return this.fullWorkspaceServices(workspace, target, input, eventID)
    if (workspace.reviewEnabled?.(target) && workspace.review) return this.reviewOnlyWorkspaceServices(workspace)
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
      repository: async () => new Response("Workspace controls are limited here.", { status: 501 }),
      review: workspace.review,
      check: async () => "Checks run in the configured check channel. No check was requested.",
      checks: async () => "Checks are listed in the configured check channel.",
    }
  }
  async checkImageModel(sessionID: string): Promise<ImageModelCheck> {
    const models = (await this.options.withClient(
      (client) => client.model.list({ location: { directory: "/workspace" } }), false,
    )).data
    let selected: { providerID: string; id: string } | undefined
    try {
      const session = await this.options.withClient((client) => client.session.get({ sessionID }), false)
      const model = (session as { model?: { providerID?: unknown; id?: unknown } }).model
      if (typeof model?.providerID === "string" && typeof model.id === "string") {
        selected = { providerID: model.providerID, id: model.id }
      }
    } catch {
      // Missing session metadata is unknown; do not guess from a stale override.
    }
    return checkSlackImageModel(selected, models)
  }

  imageCompatibilityMessage(check: ImageModelCheck, catalogueUnavailable = false): string {
    if (catalogueUnavailable) {
      return "⚠️ I couldn't check image support right now, so nothing was sent or reserved. Please resend the image when the bot is ready."
    }
    if (check.status === "compatible") return ""
    if (check.status === "unknown") {
      const candidates = formatSlackImageModelSuggestions(check.suggestions)
      return candidates
        ? `⚠️ I couldn't confirm that the selected model can read images, so nothing was sent or reserved. Compatible connected models: ${mrkdwnEscape(candidates)}. Choose one with !model provider/model, then resend the image.`
        : "⚠️ I couldn't confirm that the selected model can read images, so nothing was sent or reserved. Use `!model` to check available models or `!setup` to connect a provider, then resend the image."
    }
    const candidates = formatSlackImageModelSuggestions(check.suggestions)
    return candidates
      ? `⚠️ The selected model can't read images, so nothing was sent or reserved. Compatible connected models: ${mrkdwnEscape(candidates)}. Switch with !model provider/model, then resend the image.`
      : "⚠️ No connected model reports image input support, so nothing was sent or reserved. Use `!setup` to connect a compatible provider, then resend the image."
  }

  async onEvent(input: SlackEventRequest): Promise<Response> {
    const event = input.event
    if (!event.channel || !event.ts) return Response.json({ ok: true })
    const files = event.files ?? []
    const hasImage = files.length > 0
    const isFileShare = event.subtype === "file_share" && hasImage
    if (event.bot_id || (event.subtype && !isFileShare)) return Response.json({ ok: true })
    if (!event.text && !hasImage) return Response.json({ ok: true })
    const strippedText = stripSlackMention(event.text ?? "", this.options.env().SLACK_BOT_USER_ID)
    const text = strippedText || (hasImage ? "Describe the attached image." : "")
    if (!text) return Response.json({ ok: true })
    if (await this.options.upgrades.hasPending()) {
      const target = { channel: event.channel, ...(input.replyTs ? { replyTs: input.replyTs } : {}) }
      await this.postChunked(target.channel, "Runtime upgrade is pending. No message was queued; an operator must resume the upgrade first.", target.replyTs).catch(() => {})
      return Response.json({ error: "runtime upgrade pending" }, { status: 409 })
    }
    const isDm = event.channel_type === "im"
    const state = await this.options.store.get()
    if (!isDm && event.type !== "app_mention" && (!event.thread_ts || !state.slackEngaged)) {
      return Response.json({ ok: true })
    }
    const command = parseSlackCommand(text)
    const target: SlackTarget = { channel: event.channel, ...(input.replyTs ? { replyTs: input.replyTs } : {}) }
    const provenance = command ? benignSlackControlCommand(command.name) : undefined
    const eventID = input.eventID ?? (command ? `slack:${event.channel}:${event.ts}` : undefined)
    if (eventID && !(await this.options.store.claimEvent(eventID, provenance))) return Response.json({ ok: true, duplicate: true })
    if (!isDm && event.type === "app_mention") await this.options.store.patch({ slackEngaged: true })

    if (command) {
      if (eventID) await this.options.store.markTombstone(eventID, provenance)
      await this.handleControl(text, { ...input, ...(eventID ? { eventID } : {}) }, target)
      return Response.json({ ok: true, command: true })
    }

    const metadata = this.slackTurnMetadata(input, target, text)
    let prepared: { immediate: string; queued: string }
    let sessionID = ""
    let baseline: string | undefined
    let imageAttachment: SlackImageAttachment | undefined
    let accepted = false
    try {
      prepared = await this.buildPrompt({ channel: event.channel, ts: event.ts, threadTs: event.thread_ts, text, user: personalMemoryUser(event, target.channel) })
    } catch (error) {
      logEvent("admission.failed", { transport: "slack", stage: "context" })
      if (hasImage) {
        return this.refuseSlackTurn(target, input.eventID, "⚠️ I couldn't prepare that image message. Nothing was sent or reserved; please resend the image.")
      }
      const queued = await this.enqueueSlackTurn(this.secureAccessBrief(text), target, metadata)
      accepted = queued.kind === "enqueued"
      if (!accepted) await this.postChunked(target.channel, this.queueFailureMessage(queued, error), target.replyTs).catch(() => {})
      if (!accepted && input.eventID) await this.options.store.releaseEvent(input.eventID).catch(() => {})
      return Response.json({ ok: true, queued: accepted, queueResult: this.safeQueueResult(queued) })
    }

    if (!(await this.options.admissions.claim())) {
      if (hasImage) {
        return this.refuseSlackTurn(target, input.eventID, "⏳ I'm busy with another turn, so I didn't send or queue this image. Please resend it when I'm ready.")
      }
      const queued = await this.enqueueSlackTurn(prepared.queued, target, metadata)
      accepted = queued.kind === "enqueued"
      if (!accepted) await this.postChunked(target.channel, this.queueFailureMessage(queued), target.replyTs).catch(() => {})
      if (!accepted && input.eventID) await this.options.store.releaseEvent(input.eventID).catch(() => {})
      return Response.json({ ok: true, queued: accepted, queueResult: this.safeQueueResult(queued) })
    }

    const generation = this.options.admissions.generation
    if (hasImage) {
      try {
        sessionID = await this.options.sessions.ensure(text, "slack", target)
      } catch (error) {
        this.options.admissions.finishLocal()
        await this.options.store.advance("idle")
        const message = error instanceof Error && error.message.includes("container capacity reached")
          ? "⚠️ I couldn't start the session, so I didn't send or queue this image. No usage hold was created; please resend it later."
          : "⚠️ I couldn't confirm the session's image model, so I didn't send or queue this image. No usage hold was created. Check with `!model`, then resend the image."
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
        this.options.admissions.finishLocal()
        await this.options.store.advance("idle")
        await this.postChunked(target.channel, this.imageCompatibilityMessage(check, catalogueUnavailable), target.replyTs).catch(() => {})
        if (input.eventID) await this.options.store.releaseEvent(input.eventID).catch(() => {})
        return Response.json({ ok: true, image: "model-incompatible" })
      }
      try {
        imageAttachment = await downloadSlackImage(files, this.options.env().SLACK_BOT_TOKEN ?? "")
      } catch (error) {
        this.options.admissions.finishLocal()
        await this.options.store.advance("idle")
        await this.postChunked(target.channel, `⚠️ ${this.errorMessage(error)} Nothing was sent or reserved; please resend the image.`, target.replyTs).catch(() => {})
        if (input.eventID) await this.options.store.releaseEvent(input.eventID).catch(() => {})
        return Response.json({ ok: true, image: "invalid" })
      }
    }

    try {
      if (!sessionID) sessionID = await this.options.sessions.ensure(text, "slack", target)
      baseline = await this.options.sessions.baseline(sessionID)
    } catch (error) {
      this.options.admissions.finishLocal()
      logEvent("admission.failed", { transport: "slack", stage: "readiness" })
      if (hasImage) {
        imageAttachment = undefined
        await this.options.store.advance("idle")
        return this.refuseSlackTurn(target, input.eventID, "⚠️ I couldn't start the session, so I didn't send or queue this image. No usage hold was created; please resend it later.")
      }
      // Startup failed before any budget hold or provider dispatch. Clear the
      // persisted admission claim before enqueueing so FIFO drain can proceed.
      await this.options.store.patch({ phase: "idle", admissionID: undefined, admissionStartedAt: undefined })
      const queued = await this.enqueueSlackTurn(prepared.queued, target, metadata)
      accepted = queued.kind === "enqueued"
      if (!accepted) {
        await this.options.store.advance("idle")
        await this.postChunked(target.channel, this.queueFailureMessage(queued, error), target.replyTs).catch(() => {})
      }
      if (!accepted && input.eventID) await this.options.store.releaseEvent(input.eventID).catch(() => {})
      return Response.json({ ok: true, queued: accepted, queueResult: this.safeQueueResult(queued) })
    }

    const reservation = await this.options.budget.acquire()
    if (reservation.kind === "denied") {
      imageAttachment = undefined
      this.options.admissions.finishLocal()
      await this.options.store.advance("idle")
      return this.refuseSlackTurn(target, input.eventID, `⚠️ ${reservation.message}. Raise the budget in settings or wait for the daily reset.`)
    }
    if (reservation.kind === "conflict" || reservation.kind === "unavailable") {
      imageAttachment = undefined
      this.options.admissions.finishLocal()
      await this.options.store.advance("idle")
      return this.refuseSlackTurn(target, input.eventID, `⚠️ ${reservation.message}. No prompt was sent; please try again shortly.`)
    }
    if (reservation.kind === "already-dispatched") {
      imageAttachment = undefined
      await this.options.admissions.resumeDispatched()
      return this.refuseSlackTurn(target, input.eventID, "⚠️ A previous prompt has an unresolved dispatch result. This message was not sent; please retry after it settles.")
    }
    const turn = await slackTurn(prepared.immediate, "accepted", metadata)
    if (!(await this.options.budget.markDispatched(reservation.reservation, baseline, turn))) {
      imageAttachment = undefined
      this.options.admissions.finishLocal()
      await this.options.store.advance("idle")
      return this.refuseSlackTurn(target, input.eventID, "⚠️ Could not persist dispatch state. No prompt was sent; please retry shortly.")
    }
    const dispatch = { sessionID, generation, turnID: turn.id, reservationID: reservation.reservation.reservationID, reservationDate: reservation.reservation.date }
    try {
      await this.options.withClient((client) => client.session.prompt({
        sessionID, text: prepared.immediate, id: dispatchPromptID(dispatch.reservationID),
        delivery: "queue",
        metadata: this.options.startup?.(sessionID, dispatch.reservationID, "slack"),
        ...(imageAttachment ? { files: [imageAttachment] } : {}),
      }))
    } catch (error) {
      imageAttachment = undefined
      if (await this.recordSlackDispatch(dispatch, baseline, input.eventID, "ambiguous")) await this.ambiguousNotice(dispatch, error)
      return Response.json({ ok: true, unconfirmed: true })
    }
    imageAttachment = undefined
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
      type: "error", turnID: owner.turnID, message: `prompt dispatch outcome is unknown; reservation retained: ${this.errorMessage(error)}`,
    }, { slackOwner }).catch(() => {})
  }

  private async refuseSlackTurn(target: SlackTarget, eventID: string | undefined, message: string): Promise<Response> {
    await this.postChunked(target.channel, message, target.replyTs).catch(() => {})
    if (eventID) await this.options.store.releaseEvent(eventID).catch(() => {})
    return Response.json({ ok: true, queued: false })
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

  private async requestStop(followUp: string | undefined, target: SlackTarget): Promise<string | undefined> {
    const result = await this.options.controls.stop(followUp, target)
    if (!result.stopRequested || !result.turnID) return stopMessage(result, followUp)
    await this.postStopNotice(result, result.turnID, target).catch(() => logEvent("slack.stop_notice_failed"))
    return undefined
  }

  private async postStopNotice(result: DeliveryControlResult, turnID: string, target: SlackTarget): Promise<void> {
    const { ts } = await this.slack("chat.postMessage", {
      ...slackStopRequested(result), channel: target.channel, thread_ts: target.replyTs,
      unfurl_links: false, unfurl_media: false,
    })
    if (typeof ts !== "string" || !ts) return
    await this.options.store.transitionTurn(turnID, { slackStopNotice: { ...target, messageTs: ts } })
    // A quick stop may have settled while Slack acknowledged the first post.
    this.refreshStopNotice(turnID)
  }

  private refreshStopNotice(turnID: string): void {
    this.options.waitUntil(this.updateStopNotice(turnID).catch(() => logEvent("slack.stop_notice_update_failed")))
  }

  private async updateStopNotice(turnID: string): Promise<void> {
    const turn = await this.options.store.getTurn(turnID)
    if (!turn?.slackStopNotice || !isTerminalTurn(turn.state)) return
    const { channel, messageTs } = turn.slackStopNotice
    await this.slack("chat.update", { channel, ts: messageTs, ...slackStopOutcome(turn) })
    await this.options.store.transitionTurn(turnID, { slackStopNotice: undefined })
  }

  async deliverToSlack(event: ConversationEvent, owns?: (state: ConversationState) => boolean): Promise<void> {
    if (event.type === "settled" && event.turnID && this.options.env().SLACK_BOT_TOKEN) {
      this.refreshStopNotice(event.turnID)
      return
    }
    const state = await this.options.store.get()
    if (!state.slack || !this.options.env().SLACK_BOT_TOKEN || !ownsDestination(state, owns)) return
    if (event.type === "assistant") await this.postChunked(state.slack.channel, event.text, state.slack.replyTs)
    if (event.type === "permission") await this.postPermission(state.slack, event)
    if (event.type === "error") await this.postChunked(state.slack.channel, this.errorText(state, event), state.slack.replyTs)
  }

  async postChunked(channel: string, text: string, threadTs?: string, blocks?: SlackNoticeBlocks): Promise<void> {
    if (blocks) {
      await this.slack("chat.postMessage", { channel, thread_ts: threadTs, text, blocks, unfurl_links: false, unfurl_media: false })
      return
    }
    for (const chunk of chunkText(text)) await this.slack("chat.postMessage", { channel, text: chunk, ...(threadTs ? { thread_ts: threadTs } : {}) })
  }

  async postFinalReply(target: SlackTarget, text: string, format: "text" | "markdown" = "text"): Promise<void> {
    const token = this.options.env().SLACK_BOT_TOKEN
    if (!token) throw new Error("Slack delivery is unavailable")
    const response = await fetch("https://slack.com/api/chat.postMessage", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        channel: target.channel, ...(target.replyTs ? { thread_ts: target.replyTs } : {}),
        ...(format === "markdown" ? { markdown_text: text, link_names: false } : { text, parse: "none" }),
        unfurl_links: false, unfurl_media: false,
      }),
      signal: AbortSignal.timeout(10000),
      redirect: "manual",
    })
    if (!response.ok) {
      void response.body?.cancel().catch(() => {})
      throw new Error("Slack delivery was not acknowledged")
    }
    // Slack can echo Markdown as a larger rich-text message in its acknowledgement.
    const responseLimit = (format === "markdown" ? 256 : 32) * 1024
    const body = JSON.parse(new TextDecoder().decode(await readWorkspaceCheckBytes(response.body, responseLimit, 10000))) as { ok?: boolean }
    if (body.ok !== true) throw new Error("Slack delivery was not acknowledged")
  }

  private async postPermission(target: SlackTarget, event: Extract<ConversationEvent, { type: "permission" }>): Promise<void> {
    const key = this.options.conversationKey()
    const resources = (event.resources ?? []).map((resource) => `• \`${mrkdwnEscape(resource)}\``).join("\n")
    await this.slack("chat.postMessage", {
      channel: target.channel,
      ...(target.replyTs ? { thread_ts: target.replyTs } : {}),
      text: `🔐 Approval needed — ${event.action ?? "unknown action"}`,
      blocks: [{ type: "section", text: { type: "mrkdwn", text: `🔐 *Approval needed* — \`${mrkdwnEscape(event.action ?? "unknown action")}\`\n${resources || "• _(no resources)_"}` } }, {
        type: "actions",
        elements: permissionButtons(event, key, target.channel),
      }],
    })
  }

  async slack(method: string, body: Record<string, unknown>, attempt = 0, history?: HistoryBudget): Promise<Record<string, any>> {
    const token = this.options.env().SLACK_BOT_TOKEN
    if (!token) throw new Error("SLACK_BOT_TOKEN is not configured")
    const res = await fetch(`https://slack.com/api/${method}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify(body),
      ...(history ? { signal: history.signal } : {}),
    })
    if (history) return readHistoryResponse(res, history, attempt, () => this.slack(method, body, attempt + 1, history))
    if (res.status === 429) {
      if (attempt >= 2) throw new Error(`${method}: rate_limited`)
      await sleep(retryAfterSeconds(res.headers.get("retry-after")) * 1000)
      return this.slack(method, body, attempt + 1)
    }
    const json = await res.json() as { ok?: boolean; error?: string }
    if (!json.ok) throw new Error(`${method}: ${json.error ?? "unknown_error"}`)
    return json as Record<string, any>
  }

  private async usageText(): Promise<string> {
    const usage = await this.options.usageToday()
    const settings = await this.options.settings()
    const historyNote = usage.historicalUsageUnreconciled
      ? `\n⚠ Historical usage remains unreconciled${usage.unknownReconciliationCount ? ` (${usage.unknownReconciliationCount} unknown amount${usage.unknownReconciliationCount === 1 ? "" : "s"} acknowledged)` : ""}.`
      : ""
    return `*Workspace usage — ${usage.date} (UTC)*\nReported spend: $${usage.costUSD.toFixed(4)}\nReserved: $${usage.reservedUSD.toFixed(4)}\nTokens: ${usage.input} in / ${usage.output} out\nDaily budget: ${settings.dailyBudgetUSD > 0 ? `$${settings.dailyBudgetUSD.toFixed(2)}` : "unlimited"}\nProvider quota and billing may differ from reported usage.${historyNote}`
  }

  private async requireIdle(): Promise<import("../state").ConversationState> {
    const state = await this.options.store.get()
    if (await this.options.upgrades.hasPending()) throw new Error("A runtime upgrade is pending. Resume it before changing the model or session.")
    if (this.options.admissions.active || this.options.turnExecution.isPumping || this.options.recovery.active || isBusyPhase(state.phase) || Boolean(state.queue?.length) || state.budgetReservation) {
      throw new Error("This conversation has unfinished work. Use `!stop`, then wait for settlement; `!status` shows any retained usage hold.")
    }
    return state
  }

  private async changeModel(ref: string): Promise<void> {
    await this.options.admissions.withLock(async () => {
      const state = await this.requireIdle()
      const model = parseModelRef(ref)
      if (!model) throw new Error("Use a provider/model reference from `!model`.")
      if (state.sessionID) await this.options.withClient((client) => client.session.switchModel({ sessionID: state.sessionID!, model }), false)
      await this.options.store.patch({ modelOverride: ref })
    })
  }

  private async changeSession(sessionID: string | undefined, target: SlackTarget): Promise<void> {
    await this.options.admissions.withLock(async () => {
      const current = await this.requireIdle()
      let selectedModel = current.modelOverride
      if (sessionID) {
        const detail = await this.options.withClient((client) => client.session.get({ sessionID }), false)
        if (detail.id !== sessionID || detail.parentID || detail.location?.directory !== "/workspace") {
          throw new Error("That session does not belong to this conversation's workspace.")
        }
        selectedModel = detail.model ? `${detail.model.providerID}/${detail.model.id}${detail.model.variant ? `#${detail.model.variant}` : ""}` : undefined
      }
      const response = await this.options.withUsageLifecycle(async () => {
        await this.options.store.patch({
          sessionID, modelOverride: selectedModel, transport: "slack", slack: target,
          turnBaseline: undefined, runStartedAt: undefined, pending: {}, announcedForms: [],
          permissionNotifications: undefined,
          lastReply: undefined, lastSlackReply: undefined, reportedError: undefined, lastTurnError: undefined,
          usage: undefined, usageCursor: undefined, usageTerminal: undefined,
          usageExecution: undefined, usageError: undefined, settlementError: undefined,
          turnRetry: undefined,
        })
        return Response.json({ ok: true })
      })
      if (!response.ok) {
        const body = await response.json() as { error?: string }
        throw new Error(body.error ?? "Cannot change sessions while usage is unresolved.")
      }
    })
  }

  private safeQueueResult(result: Awaited<ReturnType<ConversationAdmissions["enqueue"]>>): Record<string, unknown> {
    if (result.kind === "enqueued") return { kind: result.kind, position: result.position, depth: result.depth, limit: result.limit }
    if (result.kind === "unavailable" || result.kind === "replayed" || result.kind === "conflict" || result.kind === "expired") {
      return { kind: result.kind }
    }
    return { kind: result.kind, depth: result.depth, limit: result.limit }
  }

  /** Error reply text plus the failed turn's admission next step, when it has one. */
  private errorText(state: { turns?: TurnRecord[] }, event: Extract<ConversationEvent, { type: "error" }>): string {
    const turn = event.turnID ? state.turns?.find(candidate => candidate.id === event.turnID) : undefined
    const guidance = turn?.admissionFailure ? `\n${admissionFailureGuidance[turn.admissionFailure]}` : ""
    return `⚠️ ${event.message}${guidance}`
  }

  private queueFailureMessage(result: Awaited<ReturnType<ConversationAdmissions["enqueue"]>>, priorError?: unknown): string {
    if (result.kind === "queue_full") return `⚠️ The follow-up queue is full (${result.depth}/${result.limit}). Nothing was queued; try again when a slot opens.`
    if (result.kind === "admission_in_progress") return "⚠️ Another message is still starting. Nothing was queued; please retry shortly."
    if (result.kind === "unavailable") return "⚠️ The follow-up queue is unavailable. Nothing was queued; please retry shortly."
    return `⚠️ I couldn't prepare the message (${this.errorMessage(priorError)}). Nothing was queued; please retry.`
  }

  private async buildPrompt(input: {
    channel: string
    ts: string
    threadTs?: string
    text: string
    user?: string
  }) {
    const [history, memory, workspace] = await Promise.all([
      initialSlackHistory(input, this.options.env().SLACK_BOT_USER_ID ?? "", this.slack.bind(this)),
      this.memoryContext(input.user),
      this.workspaceBrief(),
    ])
    const prompt = slackHistoryPrompt(input, history, Boolean(this.options.history))
    const message = this.secureAccessBrief(prompt)
    const compose = (notes: MemoryContext | undefined) =>
      [renderMemoryContext(notes), workspace, message].filter(Boolean).join("\n\n")
    // FIFO replays the persisted text verbatim. Keep the soul, but never freeze
    // revocable notes into a queued turn or its digest.
    return { immediate: compose(memory), queued: compose(memory && { team: [], user: [] }) }
  }

  private secureAccessBrief(prompt: string): string {
    const instructions = this.options.env().WORKSPACE_STATUS_ORIGIN
      ? `${SECURE_SLACK_ACCESS}\n${SLACK_WORKSPACE_STATUS}` : SECURE_SLACK_ACCESS
    return `<slack_access>\n${instructions}\n</slack_access>\n\n${prompt}`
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
    const general = !workspaceRepository && !settings.workspaceRepo.trim()
    return [
      "<workspace_context>",
      ...(general ? [GENERAL_WORKSPACE] : [WORKSPACE_PATH]),
      ...(retention ? [retention] : []),
      ...(general ? [CARRY_WORK] : []),
      ENVIRONMENT,
      "</workspace_context>",
    ].join("\n")
  }

  private async retentionPrompt(workspace: NonNullable<SlackWorkspaceCommandServices["workspace"]>): Promise<string> {
    try {
      const profile = await readSlackWorkspaceProfile(workspace)
      return `Workspace retention is explicitly ${profile.retention}; profile status is ${profile.status}. ` +
        (profile.retention === "persistent" ? "Persistent is the default and keeps existing work in place. " : "A disposable profile uses recovery checkpoints until the user explicitly chooses !workspace discard. ") +
        "Finishing work or going idle never authorizes automatic deletion. Only explicit user workspace controls change retention; words such as temporary do not authorize disposal. Do not perform workspace disposal with shell tools; direct the user to !workspace discard."
    } catch {
      return "Workspace retention could not be verified. Do not infer permission to discard or delete workspace data."
    }
  }

  private errorMessage(error: unknown): string {
    if (error instanceof Error) return error.message
    try { return JSON.stringify(error) } catch { return String(error) }
  }
}

function ownsDestination(state: ConversationState, owns?: (state: ConversationState) => boolean) {
  return !owns || owns(state)
}

/**
 * Permission card buttons, mirroring Work's advertised options (questions.ts).
 * Inspection approvals persist only as the audited turn-scoped grant; the
 * server refuses a generic "always" for that action. Scoped choices are
 * fenced server-side by turn/session/binding in the grant answer.
 */
function permissionButtons(event: Extract<ConversationEvent, { type: "permission" }>, key: string, channel: string): Array<Record<string, unknown>> {
  return [
    button("Approve once", "primary", "oc_perm_once", key, event.requestID, channel),
    ...(event.action === REPOSITORY_INSPECTION ? [] : [button("Always allow", undefined, "oc_perm_always", key, event.requestID, channel)]),
    ...(event.action === REPOSITORY_INSPECTION && event.turnID ? [button("Allow repository inspection", undefined, "oc_perm_inspect", key, event.requestID, channel)] : []),
    ...(event.action === "shell" && event.turnID ? [button("Use repository tools", undefined, "oc_perm_tools", key, event.requestID, channel)] : []),
    button("Deny", "danger", "oc_perm_reject", key, event.requestID, channel),
  ]
}

function button(label: string, style: "primary" | "danger" | undefined, actionID: string, key: string, requestID: string, channel: string): Record<string, unknown> {
  return {
    type: "button",
    text: { type: "plain_text", text: label },
    ...(style ? { style } : {}),
    action_id: actionID,
    value: JSON.stringify({ key, requestID, channel }),
  }
}

function sleep(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)) }

function slackAccessRequester(input: SlackEventRequest, target: SlackTarget, text: string, catalog?: string): SlackAccessRequester | undefined {
  const identity = slackAccessIdentity(input, target)
  if (!identity) return undefined
  const requester: SlackAccessRequester = identity
  Object.assign(requester, slackWorkspaceContext(text, catalog))
  return requester
}

function slackAccessIdentity(input: SlackEventRequest, target: SlackTarget): SlackAccessRequester | undefined {
  const user = input.event.user ?? "", team = input.teamID ?? "", origin = input.appUrl
  const thread = target.replyTs ?? input.event.thread_ts ?? input.event.ts
  if (!origin?.startsWith("https://") || !thread || !validSlackAccessActors(user, team, target.channel)) return undefined
  return { user, team, origin, thread, channel: target.channel }
}

function slackWorkspaceContext(text: string, catalog?: string): Pick<SlackAccessRequester, "workspaceURL" | "retryWorkspace"> {
  const workspaceURL = workspaceURLFromSlack(text, catalog)
  if (workspaceURL) return { workspaceURL }
  return isWorkspaceRetry(text) ? { retryWorkspace: true } : {}
}

function validSlackAccessActors(user: string, team: string, channel: string): boolean {
  return [user, team, channel].every(id => SLACK_ACTOR_ID.test(id))
}

async function slackTurn(text: string, state: "accepted" | "queued", metadata: SlackTurnMetadata) {
  const turn = newTurn({ delivery: "queue", digest: await turnDigest({ text, delivery: "queue" }), state })
  return { ...turn, ...metadata }
}
