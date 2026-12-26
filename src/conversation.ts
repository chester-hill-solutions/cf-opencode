import { errorMessage } from "./conversation/error-message"
import { DurableObject } from "cloudflare:workers"
import { Lifecycle } from "agents/lifecycle"
import { countFailure, decide, hasContainer, imageBinding, pendingSync, recycleClient, releaseStopped, Step, syncBlocked } from "./blood/conversation-client"
import { type makeClient, withPortClient, type ContainerPort } from "./opencode"
import { ConversationStore, type BudgetReservation, type ConversationState } from "./state"
import type { ConversationEvent } from "./events"
import { ConversationEventStream } from "./conversation/event-stream"
import { ConversationCheckpoints } from "./conversation/checkpoints"
import { assertWarmInternet, workspaceStartupOptions } from "./conversation/internet"
import { workspaceSettings } from "./workspace-egress"
import { ConversationRuntime } from "./conversation/runtime"
import { ConversationIdleClose, IdleClosePendingError, parseIdleCloseMs } from "./conversation/idle-close"
import { ConversationRuntimeAccess } from "./conversation/runtime-access"
import { ConversationUsage } from "./conversation/usage"
import { NativeExecutionUsage } from "./conversation/native-execution-usage"
import { ConversationRecoveryActions } from "./conversation/recovery-actions"
import { ConversationControlPlane, approvalContextFromRequest, type PermissionRequest, type SlackFormRequest } from "./conversation/control-plane"
import { ConversationImages, imageSettings } from "./conversation/images"
import { ConversationLease } from "./conversation/lease"
import { ConversationQuota, QuotaStopPendingError } from "./conversation/quota"
import { ConversationBudgetReservations, slackBudgetAcquireResult, type BudgetReservationResult } from "./conversation/budget-reservations"
import { ConversationTurnExecution } from "./conversation/turn-execution"
import { ConversationTurnObservation, readStopObservation } from "./conversation/turn-observation"
import { ConversationReadiness } from "./conversation/readiness"
import { ConversationReconciliation } from "./conversation/reconciliation"
import { ConversationAccountingCutover } from "./conversation/accounting-cutover"
import { ConversationDeliveryControls, scheduleDeliveryJobs } from "./conversation/delivery-controls"
import { ConversationMessagePipeline } from "./conversation/message-pipeline"
import { recordCandidate, recentProjection, withoutCreators } from "./conversation/recent-requests"
import { conversationTracing } from "./telemetry"
import { createOperatorNativeCheckGrants, connectOperatorNativeChecks, nativeCheckMaintenance,
  nativeCheckPassiveRoute, operatorNativeCheckGrants, revokeOperatorNativeCheckGrant } from "./conversation/native-check-registration"
import { postCodeChat } from "./code-chat"
import { handleAgentTool, isAgentToolPath } from "./conversation/agent-tools"
import { isBranchConversation } from "./conversation-key"
import { handleIssueWork, verifyDeferredHarnessFeedback } from "./conversation/harness-feedback-work"
import { receiveHarnessFeedback } from "./conversation/harness-feedback-intake"
import { containerStartupEnvironment, feedbackPreflightCapability, feedbackVerificationConfig } from "./harness-feedback-config"
import { HARNESS_FEEDBACK_INTAKE_KEY } from "./harness-feedback-contract"
import { ConversationMemoryShadow, memoryShadowFor } from "./conversation/memory-shadow"
import { memoryServices } from "./conversation/memory-port"
import { cancelTurn, passiveReadRoute, storedTurnDeadline } from "./conversation/turn-replies"
import { continueTurn, turnObservation } from "./conversation/caller-continuation"
import { queueCapacity } from "./queue"
import { projectSlackObservation } from "./conversation/turn-deadline-observation"
import { settingsDispatchDeadline, type DispatchDeadlinePolicy } from "./conversation/turn-deadline-clock"
import { ConversationAdmissions } from "./conversation/admissions"
import { ConversationRuntimeUpgrades } from "./conversation/runtime-upgrades"
import { ConversationWorkspaceChecks } from "./conversation/workspace-checks"
import { ConversationWorkspaceCheckDispatcher } from "./conversation/workspace-check-dispatcher"
import { workspaceCheckDispatcherServices, workspaceGitHubCISettings } from "./conversation/workspace-check-registration"
import { restoreWorkspaceReview, slackWorkspaceReviewCommands, workspaceReviewChecks } from "./conversation/workspace-review"
import { verifyWorkspaceRevision } from "./conversation/workspace-revision"
export type { PermissionRequest, SlackFormRequest } from "./conversation/control-plane"
import type { Env } from "./env"
import { logEvent } from "./log"
import type { HarnessSettings } from "./settings"
import {
  busy, checkWarm, repairPort, runtimeBusy, runtimeRunning, type RuntimeProbe, Wake, warmGeneration,
} from "./blood/conversation-wakes"
import { processRecoveryWake } from "./conversation/recovery-wake"
import { withCleanupUsage } from "./conversation/cleanup-usage"
import { conversationSettings, workspaceID } from "./vault"
import { DEFAULT_ACCOUNT_STATE_KEY } from "./tenancy"
import { WorkspaceRepositoryConflictError } from "./workspace-repository"
import { objectiveTurn } from "./objective-turn"
import { AgentProviderAccount } from "./conversation/agent-providers"
import type { ConversationJobPayload } from "./conversation/jobs"
import { guardClientRecovery, settleMissingSession } from "./conversation/missing-session"
import type { SessionPoll } from "./conversation/session-observation"
import { ConversationScheduler, retryWork } from "./conversation/scheduler"
import { ConversationSessions, prepareNativeSession } from "./conversation/sessions"
import { sessionKey, embeddedHistory, repositoryImportPreparation, sessionOperations, type EmbeddedSessionHost } from "./conversation/session-host"
import { verifySessionOwner } from "./conversation/session-owner"
import { ConversationSlackAdapter } from "./conversation/slack-adapter"
import { ConversationProviderOnboarding } from "./conversation/provider-onboarding"
import { ConversationProviderRepair, ProviderRepairError } from "./conversation/provider-repair"
import { ConversationWorkspaceLifecycle, WorkspaceMaintenanceError } from "./conversation/workspace-lifecycle"
import { workspaceRepositoryRoute } from "./conversation/workspace-repository-route"
import { workspacePreflightRoute } from "./conversation/workspace-preflight-route"
import { ConversationFinalReplies } from "./conversation/final-replies"
import { ConversationWorkspaceAccess } from "./conversation/workspace-access"
import { slackWorkspaceEnvironment } from "./workspace-access"
import { readWorkspaceCheckBytes } from "./conversation/workspace-checks"
import { recycleRoute } from "./conversation/recycle-route"
import { readGitHubCredential, readGitHubReviewEvidenceCapability, writeCredential } from "./credential-read"
import { captureCredentialConsentSession, handleAgentCredentialConsent } from "./agent-credential-consent-route"
import { confirmWorkspacePublish, prepareWorkspacePublishConfirmation, publishFromReadyRuntime, workspacePublishRoute, type ReviewedConfirmationScope, type WorkspacePublishDeps } from "./conversation/workspace-publish"
import { installPushGitEgress } from "./git-egress-startup"
import { ConversationWorkspaceSync } from "./conversation/workspace-sync"
import { createConversationAutomations, sameAutomationScope, verifiedAutomationScope, verifyDailyAutomation, workAutomationScope, type AutomationScope, type ConversationAutomations } from "./conversation/automations"
import { slackChannelAllowlisted } from "./slack-auth"
import { GitHubReviewAutomation } from "./conversation/github-review-automation"
import type { MessageRequest } from "./conversation/requests"
export type { MessageRequest, SlackEventRequest } from "./conversation/requests"
import { boundary, checkFailure, commands, effects, entryPlans, identity, nativeLease, repairEnabled, reply, RouteStep, steerNotice } from "./blood/api-conversation-route"
import { applyPlan, cleanupRefusal, cleanupWork, dispatch, gate, operatorRequest, ordered, previewKind, reconcile, recover, respond, slackRequest } from "./conversation/request-boundary"

import { recoverConversationRepositoryResult, type RepositoryResult } from "./provider-channel/repository-result"
import { captureRepositorySource, recoverRepositorySource, type CaptureRequest } from "./provider-channel/repository-source"
import type { RecoveryRequest } from "./provider-channel/repository-admission"
const CONTROL_PORT = 4001
const POLL_MS = 2000
/** Admin key exempt from the container cap so onboarding is always reachable. */
const ONBOARDING_KEY = "onboarding"

/** R2 key holding the account's OpenCode state (config + provider credentials). */
export const ACCOUNT_STATE_KEY = DEFAULT_ACCOUNT_STATE_KEY

export type { BudgetReservationResult } from "./conversation/budget-reservations"
/** One Durable Object per conversation: SSE subscribers plus optional Slack delivery. */
export class Conversation extends DurableObject<Env> {
  private readonly lifecycle: Lifecycle<Env>
  private readonly runtime: ConversationRuntime
  private readonly idleClose: ConversationIdleClose
  private readonly runtimeAccess: ConversationRuntimeAccess
  private readonly memoryShadow: ConversationMemoryShadow
  private readonly scheduler: ConversationScheduler
  private readonly store: ConversationStore
  private readonly eventStream: ConversationEventStream
  private readonly checkpoints: ConversationCheckpoints
  private readonly nativeUsage?: NativeExecutionUsage
  private readonly usage: ConversationUsage
  private readonly recoveryActions: ConversationRecoveryActions
  private readonly controlPlane: ConversationControlPlane
  private readonly images: ConversationImages
  private readonly leases: ConversationLease
  private quotaPort?: ConversationQuota
  private readonly budgetReservations: ConversationBudgetReservations
  private readonly turnExecution: ConversationTurnExecution
  private readonly turnObserver: ConversationTurnObservation
  private readonly readiness: ConversationReadiness
  private readonly reconciliation: ConversationReconciliation
  private readonly accountingCutover: ConversationAccountingCutover
  private readonly admissions: ConversationAdmissions
  private readonly runtimeUpgrades: ConversationRuntimeUpgrades
  private readonly workspaceChecks: ConversationWorkspaceChecks
  private readonly checkDispatcher: ConversationWorkspaceCheckDispatcher
  private readonly host: ReturnType<typeof sessionOperations>
  private readonly sessions: ConversationSessions
  private readonly deliveryControls: ConversationDeliveryControls
  private messages?: ConversationMessagePipeline
  private readonly slackAdapter: ConversationSlackAdapter
  private providerAccount?: AgentProviderAccount
  private readonly providerOnboarding: ConversationProviderOnboarding
  private readonly providerRepair: ConversationProviderRepair
  private readonly finalReplies: ConversationFinalReplies
  private access?: ConversationWorkspaceAccess
  private readonly workspaceLifecycle: ConversationWorkspaceLifecycle
  private readonly workspaceSync: ConversationWorkspaceSync
  private readonly automations: ConversationAutomations
  private readonly githubReviews: GitHubReviewAutomation
  private consecutiveFailures = 0
  private key?: string
  private eventTail: Promise<void> = Promise.resolve()
  constructor(ctx: DurableObjectState, env: Env, embedded?: EmbeddedSessionHost & { harness: import("agents/harness/opencode").OpenCodeHarness }) {
    super(ctx, env)
    ctx.blockConcurrencyWhile(() => verifySessionOwner(ctx.storage, Boolean(embedded)))
    this.key = sessionKey(ctx, embedded)
    this.store = new ConversationStore(ctx.storage)
    if (embedded) this.nativeUsage = new NativeExecutionUsage(ctx.storage)
    const platform = { container: () => this.ctx.container, transportEnabled: () => Boolean(this.transport || this.env.CONTAINER_URL || embedded) }
    const workspace = () => ({ key: this.key, settings: () => this.settings(), platform })
    const verifyInternet = () => assertWarmInternet(workspace())
    const startup: import("./conversation/startup-context").StartupMetadata = (...args) => this.readiness.startup.metadata(...args)
    this.host = sessionOperations(embedded, {
      ...(embedded ? { prepareWorkspaceRepository: repositoryImportPreparation({ importer: env.WORKSPACE_IMPORTER, peerToken: env.WORKSPACE_IMPORTER_PEER_TOKEN, store: this.store, tenantID: workspaceID(env), conversationID: ctx.id.toString() }) } : {}),
      use: (fn, recover) => this.withClient(fn, recover),
      warm: fn => this.runtimeAccess.useWarm(port => withPortClient(port, fn)),
      metadata: startup,
      prepare: () => prepareNativeSession(() => this.ensureReady(), this.leases, this.runtime),
      beforeDispatch: async () => { await verifyInternet(); await this.leases.ensureHeld() },
      available: () => this.runtimeAccess.warm,
    }, verifyInternet)
    this.usage = new ConversationUsage({
      conversationID: ctx.id.toString(), key: () => this.key,
      store: this.store,
      settings: { fetch: (input, init) => this.settingsDO.fetch(input, init) },
      withClient: this.host.use,
    })
    this.runtime = new ConversationRuntime({
      conversationID: ctx.id.toString(),
      network: {
        transport: () => this.transport,
        containerURL: () => this.env.CONTAINER_URL,
      },
      binding: { get: () => this.runtimeContainer() },
      startup: {
        start: () => this.startContainer(),
        prepareImage: (container) => this.images.prepareContainerImageVariant(container),
        options: container => workspaceStartupOptions(ctx, container, workspace(), this.startOptions()),
      },
      snapshots: {
        snapshotHandle: () => this.snapshotHandle(),
        clearSnapshot: () => this.clearSnapshot(),
      },
      authorization: { controlToken: () => this.controlPlane.token() },
      lifecycle: { beforeStop: () => this.turnExecution.cancelStream() },
      observations: {
        snapshotStale: () => {
          logEvent("snapshot.stale")
          void this.count("snapshot.stale")
        },
        count: (name) => { void this.count(name) },
      },
    })
    this.runtimeAccess = new ConversationRuntimeAccess({
      assertAvailable: async () => { if (await this.workspaceLifecycle.hasPending()) throw new WorkspaceMaintenanceError(); await this.quota.assertAvailable() },
      assertWarm: verifyInternet,
      prepareOwned: () => this.ensureReadyOwned(),
      onUseComplete: () => this.idleClose.touch().then(() => undefined).catch(() => {}),
      identity: () => ({
        port: this.runtime.apiPort,
        generation: this.runtime.generation,
        ready: this.runtime.ready,
        running: this.runtimeRunning(),
      }),
    })
    this.providerOnboarding = new ConversationProviderOnboarding({
      identity: { key: () => this.key },
      runtime: this.runtime,
      access: this.runtimeAccess,
      withClient: (fn, recoverOnRejection) => this.withClient(fn, recoverOnRejection),
      store: this.store,
    })
    this.lifecycle = new Lifecycle(this)
    if (embedded) this.lifecycle.use(embedded.harness)
    this.eventStream = new ConversationEventStream(this.store); this.lifecycle.use(this.eventStream)
    this.scheduler = this.createScheduler()
    this.lifecycle.use(this.scheduler.capability)
    this.recoveryActions = this.createRecoveryActions()
    this.controlPlane = new ConversationControlPlane({
      conversationID: ctx.id.toString(),
      storage: ctx.storage, store: this.store,
      withClient: this.host.use,
      withWarmClient: this.host.warm,
      withAdmissionLock: (task) => this.admissions.withLock(task),
      hasPendingRuntimeUpgrade: () => this.runtimeUpgrades.hasPending(),
      scheduleObservation: (at, payload) => this.scheduler.schedule("turn:observe", at, payload), writeSecret: (key, value) => writeCredential(this.settingsDO, key, value),
    })
    this.images = new ConversationImages({
      storage: ctx.storage,
      runtime: this.runtime,
      container: () => this.ctx.container,
      key: () => this.key,
      env: () => imageSettings(this.env),
      startupEnvironment: () => containerStartupEnvironment(this.env, this.key, this.controlPlane.cachedToken),
      count: (name) => this.count(name),
    })
    this.leases = new ConversationLease({
      storage: ctx.storage,
      count: (name) => this.count(name),
      settings: () => this.settingsDO,
      identity: {
        id: ctx.id.toString(),
        enabled: () => this.nativeLeaseEnabled(),
        confirmedStopped: () => this.runtime.confirmedStopped,
      },
      jobs: {
        schedule: (at, reason) => this.scheduler.schedule("lease:renew", at, { reason }),
        cancel: () => this.scheduler.cancel("lease:renew"),
      },
    })
    this.budgetReservations = new ConversationBudgetReservations({
      conversationID: ctx.id.toString(),
      storage: ctx.storage,
      store: this.store,
      settings: () => this.settingsDO,
      quota: this.quota.budget,
      jobs: () => ({
        cancelQueuedAdmission: () => this.scheduler.cancel("admission:retry"),
        observe: (at, payload) => this.scheduler.schedule("turn:observe", at, payload),
      }),
      beforeDispatch: this.host.beforeDispatch,
    })
    this.checkpoints = new ConversationCheckpoints({
      conversationID: ctx.id.toString(),
      workspaceID: workspaceID(env),
      store: this.store,
      storage: ctx.storage,
      bucket: env.CHECKPOINTS,
      quota: this.quota.storage,
      archiveEnv: env,
      getControl: () => this.runtime.port(CONTROL_PORT),
      retry: {
        schedule: (at, reason) => this.scheduler.schedule("checkpoint:retry", at, { reason }),
        cancel: () => this.scheduler.cancel("checkpoint:retry"),
      },
      count: (name) => this.count(name),
      deliverError: (message) => this.deliver({ type: "error", message }),
      withRuntimeUse: (task) => this.runtimeAccess.useReady(() => task()),
    })
    this.turnExecution = new ConversationTurnExecution({
      conversationID: ctx.id.toString(),
      storage: ctx.storage,
      store: this.store, workspaceAccess: { observe: (state, observed) => this.workspaceAccess.observe(state, observed) },
      usage: this.usage,
      checkpoints: embedded ? { verify: state => embedded.capture(state) } : this.checkpoints,
      controlPlane: this.controlPlane,
      runtime: {
        startup,
        openStream: embedded ? undefined : open => this.runtimeAccess.useReady(open),
        withClient: embedded ? this.host.use : (fn, recover, poll) => this.withClient(fn, recover, poll),
      },
      guards: { recovering: () => this.recoveryActions.active, hasPendingUpgrade: () => this.runtimeUpgrades.hasPending() },
      withLock: (task) => this.admissions.withLock(task),
      delivery: {
        event: (event, options) => this.deliver(event, options),
        toSlack: (event) => this.slackAdapter.deliverToSlack(event),
        slack: (method, body) => this.slackAdapter.slack(method, body),
        count: (name) => this.count(name),
        slackBotToken: () => this.env.SLACK_BOT_TOKEN,
      },
      conversationKey: () => this.key ?? this.ctx.id.name ?? this.ctx.id.toString(),
      jobs: () => this.scheduler,
      tracing: conversationTracing,
      settings: () => this.settings(),
      releaseBudgetReservation: (reservation) => this.releaseBudgetReservation(reservation),
      finalReply: (state, text, assistantID) => this.finalReplies.prepare(state, text, assistantID),
      waitUntil: (promise) => this.ctx.waitUntil(promise),
      memoryReview: (turn) => { void this.memoryShadow.review(turn).catch(() => {}) },
    })
    this.readiness = new ConversationReadiness({
      storage: ctx.storage,
      store: this.store,
      runtime: this.runtime,
      images: this.images,
      checkpoints: this.checkpoints,
      leases: this.leases,
      identity: { id: ctx.id.toString(), key: () => this.key },
      platform,
      env: () => this.env,
      configuration: {
        settings: () => this.settings(),
        gitProxyAvailable: () => typeof Reflect.get(this.ctx.exports, "GitEgress") === "function",
      },
      activity: {
        pumping: () => this.turnExecution.isPumping,
        onboardingOperations: () => this.providerOnboarding.activeOperations,
        upgradeResuming: () => this.runtimeUpgrades.resuming,
      },
      upgrade: {
        pending: () => this.runtimeUpgrades.pending(),
        checkpoint: (pending) => this.runtimeUpgrades.checkpoint(pending),
        proveSession: (client, sessionID) => this.runtimeUpgrades.proveSession(client, sessionID),
      },
      adoptLeaseIfNeeded: () => this.scheduleLeaseAdoptionIfNeeded(),
    })
    this.runtimeUpgrades = new ConversationRuntimeUpgrades({
      storage: ctx.storage,
      store: this.store,
      usage: this.usage,
      recoveryActions: this.recoveryActions,
      runtime: this.runtime,
      images: this.images,
      checkpoints: this.checkpoints,
      leases: this.leases,
      id: ctx.id.toString(),
      container: () => this.ctx.container,
      archives: { bucket: env.CHECKPOINTS, policyEnv: env },
      withAdmissionLock: (task) => this.admissions.withLock(task),
      live: () => ({ admitting: this.admissions.active, pumping: this.turnExecution.isPumping }),
      withClient: (fn, recoverOnRejection) => this.withClient(fn, recoverOnRejection),
      withRuntimeUse: (task) => this.runtimeAccess.useReady(() => task()),
      withRuntimeExclusive: (task) => this.runtimeAccess.exclusive(task),
      prepareOwned: () => this.ensureReadyOwned(),
      stopStream: () => this.turnExecution.stopStream(),
    })
    this.sessions = new ConversationSessions({
      store: this.store,
      upgrades: this.runtimeUpgrades,
      prepare: this.host.prepare,
      usage: this.usage,
      settings: () => this.settings(),
      withClient: this.host.use,
    })
    this.admissions = new ConversationAdmissions({
      conversationID: ctx.id.toString(),
      queueLimit: queueCapacity(env.QUEUE_LIMIT),
      storage: ctx.storage,
      store: this.store,
      budgetReservations: this.budgetReservations,
      quota: this.quota,
      session: this.sessions,
      verifyRevision: (revision) => verifyWorkspaceRevision(revision, this.store, this.workspaceChecks,
        (repository) => readGitHubCredential(this.settingsDO, repository)),
      automation: {
        verify: (owner) => verifyDailyAutomation(owner, {
          scope: () => verifiedAutomationScope(this.automationScope(), env, this.key, owner.webhookOwner), binding: async () => (await this.store.get()).workspaceRepository, token: (repository) => readGitHubCredential(this.settingsDO, repository),
        }),
        scopeMatches: async (owner) => sameAutomationScope(await verifiedAutomationScope(this.automationScope(), env, this.key, owner.webhookOwner), owner.scope),
        blockOwned: (runID, reason) => this.automations.markBlockedOwned(runID, reason),
      },
      recovery: {
        active: () => this.recoveryActions.active,
        pumping: () => this.turnExecution.isPumping,
        pendingUpgrade: () => this.runtimeUpgrades.hasPending(),
        pendingMaintenance: async () => await this.providerRepair.hasPending() || await this.workspaceLifecycle.hasPending(),
      },
      jobs: () => this.scheduler,
      prompt: this.host.submit,
      settings: () => this.settings(),
      delivery: {
        event: (event, options) => this.deliver(event, options),
        postChunked: (channel, text, threadTs, blocks) => this.slackAdapter.postChunked(channel, text, threadTs, blocks),
        count: (name) => this.count(name),
      },
      startStream: sessionID => this.turnExecution.startStream(sessionID), runtimeGeneration: () => this.runtime.generation,
      waitUntil: (promise) => ctx.waitUntil(promise),
    })
    this.automations = createConversationAutomations({ storage: ctx.storage, env, key: () => this.key,
      withLock: (task) => this.admissions.withLock(task), scope: () => this.automationScope(),
      binding: async () => (await this.store.get()).workspaceRepository, token: (repository) => readGitHubCredential(this.settingsDO, repository),
      enqueueOwned: (text, turn, automation) => this.admissions.enqueueOwned(text, undefined, { turn, automation }),
      schedule: (at, fence) => this.scheduler.schedule("automation:run", at, fence), cancel: () => this.scheduler.cancel("automation:run"),
      queuedRunIDs: async () => (await this.store.get()).queue?.flatMap((entry) => entry.automation ? [entry.automation.runID] : []) ?? [],
      scheduleDelivery: (at) => this.scheduler.schedule("reply:deliver", at), postSlack: (channelID, rootTs, text) => this.slackAdapter.postChunked(channelID, text, rootTs),
      state: () => this.store.get() })
    this.githubReviews = this.createGitHubReviewAutomation()
    this.workspaceSync = new ConversationWorkspaceSync({
      storage: ctx.storage, state: () => this.store.get(), withLock: (task) => this.admissions.withLock(task),
      busy: () => this.workspaceSyncBlocked(),
      warm: () => this.runtimeAccess.warm && Boolean(this.controlPlane.cachedToken), head: (binding) => this.workspaceChecks.reviewHead(binding),
      control: (init) => this.runtimeAccess.useWarm(() => this.runtime.warmControlPort(this.controlPlane.cachedToken ?? "").fetch("http://container/workspace/sync", init)),
      token: (repository) => readGitHubCredential(this.settingsDO, repository),
      schedule: (at) => this.scheduler.schedule("workspace:sync", at), cancel: () => this.scheduler.cancel("workspace:sync"),
    })
    this.turnObserver = new ConversationTurnObservation({
      conversationID: ctx.id.toString(),
      storage: ctx.storage,
      store: this.store,
      scheduler: this.scheduler,
      runtimeUpgrades: this.runtimeUpgrades,
      recoveryActive: () => this.recoveryActions.active,
      admissions: this.admissions,
      turnExecution: this.turnExecution, resumeDeferredStop: () => this.deliveryControls.resumeDeferredStop(),
      count: (name) => this.count(name),
      settings: () => this.settings(),
      settleMissingSession: (error, observed, epoch) => this.settleLostSession(error, observed, epoch, !platform.transportEnabled()),
    })
    const runtime = this.runtime
    this.idleClose = new ConversationIdleClose({
      storage: ctx.storage,
      store: this.store,
      id: ctx.id.toString(),
      idleCloseMs: parseIdleCloseMs(this.env.IDLE_CLOSE_SECONDS),
      runtime: {
        get apiPort() { return runtime.apiPort },
        get generation() { return runtime.generation },
        get confirmedStopped() { return runtime.confirmedStopped },
        port: (number) => runtime.port(number),
        stop: () => runtime.stop(),
        nativeRunning: () => ctx.container?.running === true,
      },
      access: this.runtimeAccess,
      usage: this.usage,
      checkpoints: this.checkpoints,
      images: this.images,
      leases: this.leases,
      eligibleNative: () => this.nativeLeaseEnabled(),
      locallyBusy: async () => await this.runtimeBusy(Wake.IdleBusy) || this.quota.pendingStop(),
      withAdmissionLock: (task) => this.admissions.withLock(task),
      stopStream: () => this.turnExecution.stopStream(),
      prove: (client, sessionID) => this.runtimeUpgrades.proveSession(client, sessionID),
      jobs: {
        schedule: (at, payload) => this.scheduler.schedule("container:idle", at, { ...payload, reason: "unused-runtime" }),
        cancel: () => this.scheduler.cancel("container:idle"), has: () => this.scheduler.has("container:idle"),
      },
    })
    this.deliveryControls = new ConversationDeliveryControls({
      storage: ctx.storage,
      store: this.store,
      withLock: (task) => this.admissions.withLock(task),
      unavailable: async () => this.recoveryActions.active || await this.runtimeUpgrades.hasPending(),
      runtimeAvailable: this.host.available,
      admitting: () => this.admissions.active,
      queueLimit: queueCapacity(env.QUEUE_LIMIT),
      steer: async (sessionID, text, messageID) => { await this.host.use(client => client.session.prompt({ sessionID, text, delivery: "steer", resume: false, ...(messageID ? { id: messageID } : {}) }), false) },
      interrupt: async sessionID => {
        await this.host.warm(client => client.session.interrupt({ sessionID, resume: false }, { signal: AbortSignal.timeout(15_000) }))
      },
      schedule: async () => scheduleDeliveryJobs(await this.store.get(), this.scheduler, POLL_MS),
      cancelAdmission: () => this.scheduler.cancel("admission:retry"),
      event: (event) => this.deliver(event, { slack: false }),
    })
    this.memoryShadow = memoryShadowFor(ctx.storage, env, { conversationID: ctx.id.toString() + ":memory-shadow", settings: { fetch: (input, init) => this.settingsDO.fetch(input, init) } })
    this.slackAdapter = new ConversationSlackAdapter({
      workspaceCommands: {
        enabled: target => Boolean(env.CHECK_SLACK_CHANNEL_ID && target.channel === env.CHECK_SLACK_CHANNEL_ID), reviewEnabled: target => slackChannelAllowlisted(env.SLACK_ALLOWED_CHANNELS, target.channel),
        repository: request => this.workspaceRepository(request),
        publish: (input) => this.workspacePublish(new Request("https://conversation/workspace/publish", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) })),
        publishStatus: () => this.workspacePublish(new Request("https://conversation/workspace/publish")),
        prepareReviewed: (id, scope, expected) => this.workspacePublishPrepare(id, scope, expected), publishReviewed: (id, scope) => this.workspacePublishConfirm(id, scope),
        workspace: request => this.workspaceLifecycle.fetch(request),
        check: async (argv, target, eventID, checkTarget) => {
          try { return await this.checkDispatcher.queue(argv, target, eventID, checkTarget) }
          catch (error) { return checkFailure(error) }
        },
        ...slackWorkspaceReviewCommands(this.store, () => this.workspaceChecks, () => this.checkDispatcher, { storage: ctx.storage, evidenceCapability: (repository) => readGitHubReviewEvidenceCapability(this.settingsDO, repository) }),
      },
      observation: (state, target, source) => projectSlackObservation(ctx.storage, state, { target, source, generation: () => this.runtime.generation }),
      controls: {
        steer: async (text) => steerNotice(await this.deliveryControls.steer(text)),
        stop: (followUp, target) => this.deliveryControls.stop(followUp, {
          replaceQueue: true, slack: target }),
      },
      store: this.store,
      sessions: this.sessions,
      admissions: this.admissions,
      budget: {
        acquire: async () => slackBudgetAcquireResult(await this.acquireBudgetReservation()),
        markDispatched: (reservation, baseline, turn) => this.markBudgetReservationDispatched(reservation, baseline, { turn }),
      },
      controlPlane: this.controlPlane,
      upgrades: this.runtimeUpgrades,
      turnExecution: this.turnExecution,
      scheduler: this.scheduler,
      recovery: this.recoveryActions,
      runtimeWarm: this.host.available,
      withWarmClient: this.host.warm,
      startup, history: embeddedHistory(embedded, ctx.storage, env),
      withClient: this.host.use,
      withUsageLifecycle: (cleanup) => this.withUsageLifecycle(cleanup),
      settings: () => this.settings(),
      memory: memoryServices(() => this.settingsDO),
      usageToday: async () => {
        const response = await this.settingsDO.fetch("https://settings/usage/today")
        if (!response.ok) throw new Error(commands.usage)
        return await response.json() as { date: string; costUSD: number; reservedUSD: number; input: number; output: number; historicalUsageUnreconciled?: boolean; unknownReconciliationCount?: number }
      },
      deliver: (event, options) => this.deliver(event, options),
      waitUntil: (promise) => this.ctx.waitUntil(promise),
      conversationKey: () => this.key ?? this.ctx.id.name ?? this.ctx.id.toString(),
      env: () => slackWorkspaceEnvironment(this.env),
    })
    this.reconciliation = new ConversationReconciliation({
      storage: ctx.storage,
      store: this.store,
      usage: this.usage,
      recoveryActions: this.recoveryActions,
      runtime: this.runtime,
      conversationID: ctx.id.toString(),
      settings: () => ({
        fetch: (input, init) => this.settingsDO.fetch(input, init),
      }),
      withAdmissionLock: (task) => this.admissions.withLock(task),
      live: () => ({ admitting: this.admissions.active, pumping: this.turnExecution.isPumping }),
      withClient: (fn, recoverOnRejection) => this.withClient(fn, recoverOnRejection),
      ensureReady: () => this.ensureReady(),
    })
    this.accountingCutover = new ConversationAccountingCutover({
      storage: ctx.storage,
      store: this.store,
      usage: this.usage,
      runtime: this.runtime,
      conversationID: ctx.id.toString(),
      dynamicSettings: {
        fetch: (input, init) => this.settingsDO.fetch(input, init),
      },
      withAdmissionLock: (task) => this.admissions.withLock(task),
      withClient: (fn, recoverOnRejection) => this.withClient(fn, recoverOnRejection),
      ensureReady: () => this.ensureReady(),
    })
    this.workspaceChecks = new ConversationWorkspaceChecks({
      id: ctx.id.toString(), storage: ctx.storage, store: this.store, settings: () => workspaceGitHubCISettings(this.env, this.key ?? ctx.id.name),
      bucket: env.CHECKPOINTS, checkpoints: this.checkpoints, fixedLengthStream: bytes => new FixedLengthStream(bytes),
      embeddedSource: embedded?.nativeChecks?.source,
      embeddedBlocked: () => nativeCheckMaintenance(this.recoveryActions.active, () => this.runtimeUpgrades.hasPending(),
        () => this.workspaceLifecycle.hasPending(), () => this.providerRepair.hasPending()),
      admission: (task) => this.admissions.withLock(task),
      usage: (task) => this.usage.serialize(task),
      isWarm: () => checkWarm(() => this.runtime, () => Boolean(this.controlPlane.cachedToken), () => this.runtimeRunning()),
      useWarmRuntime: (task) => this.runtimeAccess.useWarm(task),
      control: () => this.runtime.warmControlPort(this.controlPlane.cachedToken ?? ""),
      blocked: () => this.runtimeBusy(Wake.CheckBusy),
    })
    const nativeCheckGrants = createOperatorNativeCheckGrants({ embedded, env, generation: () => this.runtime.generation, conversationID: ctx.id.toString(), storage: ctx.storage, store: this.store, checks: this.workspaceChecks })
    this.checkDispatcher = new ConversationWorkspaceCheckDispatcher({
      id: ctx.id.toString(), key: () => this.key ?? ctx.id.name ?? ctx.id.toString(), storage: ctx.storage,
      checks: this.workspaceChecks, checkpoints: this.checkpoints, bucket: env.CHECKPOINTS, usage: this.nativeUsage,
      turnCommand: nativeCheckGrants?.command.bind(nativeCheckGrants),
      admission: task => this.admissions.withLock(task),
      ...workspaceCheckDispatcherServices(env, () => this.key ?? ctx.id.name ?? ctx.id.toString(), at => this.scheduler.schedule("check:notify", at), this.workspaceChecks),
    })
    connectOperatorNativeChecks({ usage: this.nativeUsage, embedded, grants: nativeCheckGrants, storage: ctx.storage, store: this.store, checks: this.workspaceChecks, dispatcher: this.checkDispatcher, env, admission: task => this.admissions.withLock(task) })
    this.providerRepair = new ConversationProviderRepair({
      id: ctx.id.toString(), storage: ctx.storage, store: this.store, bucket: env.CHECKPOINTS, checkpoints: this.checkpoints,
      enabled: () => repairEnabled(env.SLACK_CANARY_CHANNEL, () => this.key),
      admission: task => this.admissions.withLock(task), usage: task => this.usage.serialize(task), exclusive: task => this.runtimeAccess.exclusive(task),
      warmPort: () => repairPort(() => this.runtime, () => this.runtimeRunning(() => Boolean(env.CONTAINER_URL))),
      prepareOwned: () => this.ensureReadyOwned(), stopStream: () => this.turnExecution.stopStream(),
      blocked: () => this.runtimeBusy(Wake.RepairBusy),
      source: async () => {
        const response = await env.CONVERSATION.getByName("onboarding").fetch("https://conversation/provider-credentials", { headers: { "x-conversation-key": "onboarding" } })
        if (!response.ok) throw new Error(commands.provider)
        return JSON.parse(new TextDecoder().decode(await readWorkspaceCheckBytes(response.body, commands.providerBytes)))
      },
    })
    this.workspaceLifecycle = new ConversationWorkspaceLifecycle({
      id: ctx.id.toString(), storage: ctx.storage, admission: task => this.admissions.withLock(task),
      cleanupOwned: (operation, beforeCleanup, resume) => this.cleanupWorkspaceOwned(operation, beforeCleanup, resume),
    })
    this.finalReplies = new ConversationFinalReplies({
      storage: ctx.storage, store: this.store, replyFormat: env.SLACK_FINAL_REPLY_FORMAT,
      schedule: at => this.scheduler.schedule("reply:deliver", at),
      reportBacklog: event => this.deliver(event, { slack: false }),
      send: (target, text, format) => this.slackAdapter.postFinalReply(target, text, format), noteAutomationSettled: (turnID, text) => this.automations.noteTurnSettled(turnID, text),
    })
  }
  private get quota(): ConversationQuota {
    return this.quotaPort ??= new ConversationQuota({
      env: this.env, key: () => this.key, store: this.store, count: name => this.count(name),
      storage: () => this.ctx.storage,
      runtime: () => ({ native: this.nativeLeaseEnabled(), container: this.ctx.container, port: this.runtime.apiPort, generation: this.runtime.generation }),
      locked: task => this.admissions.withLock(() => this.runtimeAccess.exclusive(task)),
      stopRuntime: () => this.runtime.stop(), releaseLease: () => this.leases.releaseAfterStop(),
      event: (event, slackOwner) => this.deliver(event, { slackOwner }),
    })
  }

  private createRecoveryActions(): ConversationRecoveryActions {
    return new ConversationRecoveryActions({
      conversationID: this.ctx.id.toString(),
      storage: this.ctx.storage,
      store: this.store,
      usage: this.usage,
      settings: { fetch: (input, init) => this.settingsDO.fetch(input, init) },
      forceStop: async () => ({ stopped: await this.runtime.stop(), released: await this.leases.releaseAfterStop() }),
      abandonReservation: (reservation, owner) => this.budgetReservations.release(reservation, owner),
      withAdmissionLock: (task) => this.admissions.withLock(task),
      live: () => ({
        admitting: this.admissions.active,
        pumping: this.turnExecution.isPumping,
        activeJobs: this.scheduler.activeCount,
      }),
      jobs: {
        epoch: () => this.scheduler.epoch(),
        evidence: () => this.scheduler.evidence(),
        resumeSealedIdle: (evidence, state) => this.scheduler.resumeSealedIdle(evidence, state),
        scheduleRecovery: (at, payload, allowSealed) => this.scheduler.schedule("recovery:wake", at, payload, allowSealed),
      },
    })
  }
  private nativeLeaseEnabled(): boolean {
    return nativeLease(Boolean(this.ctx.container), () => Boolean(this.transport), () => Boolean(this.env.CONTAINER_URL),
      () => (this.key ?? this.ctx.id.name) === ONBOARDING_KEY)
  }
  /** Old native containers may predate the durable lease intent and renewal job. */
  private async scheduleLeaseAdoptionIfNeeded(): Promise<void> {
    let step = boundary(RouteStep.Native, this.nativeLeaseEnabled())
    if (step === RouteStep.Running) step = boundary(step, Boolean(this.ctx.container?.running))
    if (step === RouteStep.Intent) step = boundary(step, Boolean(await this.leases.status()))
    if (step === RouteStep.Renewal) step = boundary(step, Boolean(this.scheduler.has("lease:renew")))
    if (step === RouteStep.Schedule) await this.scheduler.schedule("lease:renew", Date.now(), { reason: "adopt-running-lease" })
  }
  async fetch(request: Request): Promise<Response> {
    return dispatch(entryPlans.fetch, {
      identity: () => this.acceptForwardedIdentity(request),
      account: () => {
        const objective = objectiveTurn(request, this.ctx, this.key)
        if (objective) return objective
        this.providerAccount ??= AgentProviderAccount.create(this.ctx, this.env, fn => this.withClient(fn, false),
          () => this.runtimeAccess.exclusive(async () => { if (this.ctx.container?.running && await this.runtime.stop()) await this.leases.releaseAfterStop() }))
        if (this.providerAccount) return this.providerAccount.fetch(request)
        return undefined
      },
      passive: () => this.passiveWorkspaceRoute(request, new URL(request.url).pathname),
    }, request)
  }

  private workspaceRoutes(request: Request, path: string) {
    return {
      preflight: () => this.workspacePreflight(request),
      workspace: () => this.workspaceLifecycle.fetch(request),
      repository: () => this.workspaceRepository(request),
      automation: () => this.automations.fetch(request),
      github: () => this.githubReviews.fetch(request, path),
      repair: () => this.providerRepair.fetch(request),
    }
  }

  private passiveWorkspaceRoute(request: Request, path: string) {
    return dispatch(effects("passive", path), {
      ...this.workspaceRoutes(request, path),
      feedback: () => this.key === HARNESS_FEEDBACK_INTAKE_KEY ? receiveHarnessFeedback(request, this.ctx.storage, this.env) : undefined,
      checkpoint: () => this.checkpoints.source.request(request, () => this.admissions.withLock(() => this.runtimeAccess.useWarm(() =>
        this.checkpoints.captureSourceWhenQuiescent(async () => this.runtime.warmControlPort(this.controlPlane.cachedToken ?? ""))))),
      access: () => this.workspaceAccess.route(request),
      native: () => nativeCheckPassiveRoute({ request, path, store: this.store, checks: this.workspaceChecks,
        dispatcher: this.checkDispatcher, revoke: () => revokeOperatorNativeCheckGrant(request, this.store, task => this.admissions.withLock(task)) }),
      publish: () => this.workspacePublish(request),
      read: async () => {
        const passive = await passiveReadRoute(request, this.store, { nativeUsage: this.nativeUsage, storage: this.ctx.storage, deadline: state => storedTurnDeadline(this.ctx.storage, state), turnCheckObservation: id => this.checkDispatcher.turnObservation(id, this.nativeUsage), ...this.controlPlane.questionHandlers(request),
          recent: () => recentProjection(request, this.key, this.store, this.ctx.storage), cancel: (id, caller) => cancelTurn(this.deliveryControls, id, { storage: this.ctx.storage, caller }),
          continue: (id, key) => continueTurn(this.store, this.scheduler, id, key) })
        if (passive) return passive
        return ordered(entryPlans.unhandled, {
          migrate: () => this.scheduler.captureLegacyAlarmMigration(false),
          lifecycle: () => this.lifecycle.fetch(request),
        })
      },
    }, request, path)
  }
  async onRequest(request: Request): Promise<Response> {
    return dispatch(entryPlans.request, {
      identity: () => this.acceptForwardedIdentity(request),
      protected: async () => {
        const consentError = await captureCredentialConsentSession(this.env, this.key ?? this.ctx.id.name, request, this.ctx.storage)
        if (consentError) return consentError
        try {
          return await dispatch(entryPlans.protected, {
            access: () => this.workspaceAccess.route(request),
            active: () => this.routeRequest(request),
          }, request)
        } catch (error) {
          if (error instanceof WorkspaceRepositoryConflictError) return respond("conflict")
          if (error instanceof IdleClosePendingError) return respond("closing")
          throw error
        }
      },
    }, request)
  }
  private async routeRequest(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const path = url.pathname
    const plan = effects("active", path)
    // Preserve the branch restriction for tools added since the compiled route table.
    if (plan[0] === "missing" && isAgentToolPath(path)) {
      const ports = this.feedbackPorts()
      if (isBranchConversation(ports.key)) return Response.json({ error: "branch_agent_tools_disabled" }, { status: 403 })
      return handleAgentTool(request, path, ports.agent)
    }
    return dispatch(plan, {
      ...this.workspaceRoutes(request, path),
      ...this.debugRoutes(),
      issue: () => handleIssueWork(request, this.feedbackPorts()),
      sync: () => this.workspaceSync.fetch(request),
      restore: () => restoreWorkspaceReview(request, {
        store: this.store, checks: this.workspaceChecks, dispatcher: this.checkDispatcher,
        admission: task => this.admissions.withLock(task), busy: () => this.workspaceSyncBlocked(), prepare: () => this.runtimeAccess.useReady(() => Promise.resolve()) }),
      message: async () => this.messagePipeline.handle((await request.json()) as MessageRequest, request),
      replay: async () => this.messagePipeline.replay((await request.json()) as MessageRequest),
      slack: () => slackRequest(request, { workspacePending: () => this.workspaceLifecycle.hasPending(),
        repairPending: () => this.providerRepair.hasPending(), adapter: () => this.slackAdapter }),
      permission: async () => this.controlPlane.onPermission((await request.json()) as PermissionRequest, undefined, approvalContextFromRequest(request)),
      form: async () => this.controlPlane.onSlackForm((await request.json()) as SlackFormRequest),
      events: () => this.serializeEvent(() => this.eventStream.open(request)),
      context: () => this.onContext(),
      cutoverPreview: () => this.accountingCutover.preview(),
      cutover: () => operatorRequest(request, body => applyPlan("cutover", body, plan => this.accountingCutover.apply(plan.expectedPlanID))),
      kind: () => previewKind(url, kind => this.reconciliation.preview(kind)),
      reconcile: () => operatorRequest(request, body => reconcile(body, value => this.reconciliation.apply(value))),
      upgradePreview: () => this.runtimeUpgrades.preview(),
      upgrade: () => operatorRequest(request, body => applyPlan("upgrade", body, plan => this.runtimeUpgrades.apply(plan.expectedPlanID))),
      inspect: () => this.recoveryActions.inspect(),
      recover: () => operatorRequest(request, body => recover(body, (action, id) => this.recoveryActions.act(action, id))),
      credentials: () => this.providerOnboarding.providerCredentials(request),
      providerStatus: () => this.providerOnboarding.providerStatus(request),
      onboarding: () => this.providerOnboarding.onboarding(path, request),
      reset: () => this.onReset(),
      restart: () => this.onRecycle(gate("restart", url.searchParams.get("restart") === "1") === "restartNow"),
      delete: () => this.onDelete(),
    }, request, path)
  }

  private debugRoutes() {
    return {
      state: async () => Response.json({ ...withoutCreators(await this.store.get()), turnObservation: await turnObservation(this.store, this.ctx.storage), stop: await readStopObservation(this.ctx.storage, this.store) }),
      debug: async () => Response.json({
        turnObservation: await turnObservation(this.store, this.ctx.storage),
        stop: await readStopObservation(this.ctx.storage, this.store),
        streamState: this.turnExecution.currentStreamState,
        streaming: this.turnExecution.isStreaming,
        ready: this.runtime.ready,
        containerRunning: this.transport || this.env.CONTAINER_URL || !this.ctx.container ? undefined : this.ctx.container.running,
        runtimeGeneration: this.runtime.generation,
        startMode: this.runtime.startMode,
        snapshot: Boolean(await this.images.snapshotHandle()),
        events: Object.fromEntries(this.turnExecution.observedEvents),
        memoryShadow: await this.memoryShadow.list(),
      }),
      session: async () => {
        const state = await this.store.get()
        const action = gate("session", Boolean(state.sessionID))
        if (action !== "messages") return respond(action)
        const messages = await this.host.use(client => client.session.context({ sessionID: state.sessionID as string }))
          .catch(error => ({ error: errorMessage(error) }))
        return Response.json({ messages })
      },
      debugProviders: () => this.providerOnboarding.debugProviders(),
      snapshot: async () => {
        const existing = await this.ctx.storage.get<ContainerSnapshot>("snapshot")
        return ordered(effects("snapshot", undefined, undefined, Boolean(existing)), {
          invalidate: () => this.ctx.storage.put("snapshot", { id: "invalid-snapshot", size: 0 }),
        })
      },
    }
  }
  private acceptForwardedIdentity(request: Request): Response | undefined {
    const forwardedKey = request.headers.get("x-conversation-key") ?? undefined
    const step = identity(forwardedKey, this.ctx.id.name, () => this.key)
    if (step === RouteStep.Mismatch) return respond("identityMismatch")
    if (step === RouteStep.Bind) this.key = forwardedKey
    return undefined
  }
  private workspaceRepository(request: Request): Promise<Response> {
    return workspaceRepositoryRoute(request, {
      store: this.store, storage: this.ctx.storage, settings: () => this.settings(), rollout: { env: this.env, key: this.key },
      withLock: (task) => this.admissions.withLock(task), exclusive: (task) => this.runtimeAccess.exclusive(task),
      runtimeBusy: () => this.runtimeBusy(Wake.RepositoryBusy),
    })
  }
  /** Push the bound branch and open a draft pull request; never during a turn. */
  private async workspacePublish(request: Request): Promise<Response> {
    return workspacePublishRoute(request, this.publishDeps())
  }
  private publishDeps(): WorkspacePublishDeps {
    return { state: () => this.store.get(), storage: this.ctx.storage, withLock: (task) => this.admissions.withLock(task), idle: async () => !await this.workspaceSyncBlocked(), useReadyControl: (init) => publishFromReadyRuntime(this.runtimeAccess, () => this.runtime.warmControlPort(this.controlPlane.cachedToken ?? ""), init), reviewHead: (binding) => this.workspaceChecks.reviewHead(binding), reviewChecks: workspaceReviewChecks(this.store, () => this.workspaceChecks, () => this.checkDispatcher), evidenceCapability: (repository) => readGitHubReviewEvidenceCapability(this.settingsDO, repository), token: (repository) => readGitHubCredential(this.settingsDO, repository),
      preparePush: () => installPushGitEgress(this.ctx, this.ctx.container, this.key || this.ctx.id.name || this.ctx.id.toString()),
      now: () => Date.now() }
  }
  private async workspacePublishPrepare(requestID: string, scope: ReviewedConfirmationScope, expected: { bindingID: string; base: string; commit: string; tree: string }): Promise<Response> { return prepareWorkspacePublishConfirmation(this.publishDeps(), requestID, scope, expected) }
  private async workspacePublishConfirm(requestID: string, scope: ReviewedConfirmationScope): Promise<Response> { return confirmWorkspacePublish(this.publishDeps(), requestID, scope) }
  private createGitHubReviewAutomation(): GitHubReviewAutomation {
    return new GitHubReviewAutomation({
      env: this.env, id: this.ctx.id.toString(), storage: this.ctx.storage, store: this.store,
      key: () => this.key, scope: () => this.automationScope(), lock: task => this.admissions.withLock(task),
      schedule: at => this.scheduler.schedule("github-review:run", at),
    })
  }
  private createScheduler(): ConversationScheduler {
    return new ConversationScheduler({
      storage: this.ctx.storage,
      store: this.store,
      waitUntil: (promise) => this.ctx.waitUntil(promise),
      adoptLeaseIfNeeded: () => this.scheduleLeaseAdoptionIfNeeded(),
      work: {
        turnObserve: async payload => await this.quota.pendingStop() ? { rescheduleAt: Date.now() + 30_000 } : this.turnObserver.run(payload),
        ...retryWork({
          store: this.store,
          current: payload => this.scheduler.isCurrent(payload),
          upgrade: () => this.runtimeUpgrades.hasPending(),
          busy: step => this.wakeBusy(step),
          drain: () => this.admissions.drainQueue(),
          retry: () => this.recoveryActions.runAction(() => this.checkpoints.retry()),
        }),
        recoveryWake: (payload) => processRecoveryWake({
          store: this.store, scheduler: this.scheduler, runtimeUpgrades: this.runtimeUpgrades,
          storage: this.ctx.storage, busy: () => this.wakeBusy(Wake.WakeRecovery), pollMs: POLL_MS,
        }, payload),
        leaseRenew: (payload) => this.processLeaseRenew(payload),
        idleClose: (payload) => this.idleClose.run(payload),
        checkNotify: () => this.checkDispatcher.notify(),
        replyDeliver: async () => { const outcome = await this.finalReplies.deliver(); await this.automations.deliverPending(); return outcome },
        workspaceSync: () => this.workspaceSync.automatic(),
        automationRun: (payload) => this.automations.automatic(payload),
        githubReviewRun: () => this.githubReviews.wake(),
        harnessFeedbackVerify: () => verifyDeferredHarnessFeedback(this.feedbackPorts()),
      },
      replyWake: () => this.finalReplies.nextAt(),
      automationWake: () => this.automations.nextWake(), automationDeliveryWake: () => this.automations.nextDeliveryAt(),
      githubReviewWake: () => this.githubReviews.nextWake(),
    })
  }
  private feedbackPorts() {
    return { storage: this.ctx.storage, store: this.store, admissions: this.admissions, key: this.key ?? this.ctx.id.name,
      agent: { extension: { env: this.env, key: this.key ?? this.ctx.id.name, storage: this.ctx.storage, warm: this.host.warm, generation: () => this.runtime.generation }, controlToken: this.controlPlane.cachedToken, binding: async () => (await this.store.get()).workspaceRepository, token: (repository: string) => readGitHubCredential(this.settingsDO, repository), notify: (text: string) => postCodeChat(this.env, text), useWarm: <T>(task: () => Promise<T>) => this.runtimeAccess.useWarm(task), control: () => this.runtime.warmControlPort(this.controlPlane.cachedToken ?? ""), credential: (body: string) => this.settingsDO.fetch("https://settings/credentials/use", { method: "POST", headers: { "content-type": "application/json" }, body }), credentialConsent: (body: string) => handleAgentCredentialConsent({ env: this.env, conversationKey: this.key ?? this.ctx.id.name, storage: this.ctx.storage, body }) },
      configuration: () => feedbackVerificationConfig(this.env), schedule: (at: number) => this.scheduler.schedule("harness-feedback:verify", at),
    }
  }
  private automationScope(): Promise<AutomationScope | null> {
    return Promise.all([this.workspaceLifecycle.profile(), this.store.get()]).then(([profile, state]) => workAutomationScope(profile, state, this.key === ONBOARDING_KEY))
  }
  private async workspaceSyncBlocked(): Promise<boolean> {
    const state = await this.store.get()
    if (syncBlocked(state, () => this.wakeBusy(Wake.RetryAdmission))) return true
    return pendingSync(await Promise.all([this.runtimeUpgrades.hasPending(), this.providerRepair.hasPending(),
      this.workspaceLifecycle.hasPending()]))
  }
  private workspacePreflight(request: Request): Promise<Response> {
    return workspacePreflightRoute(request, {
      warm: () => warmGeneration(() => this.runtime),
      running: () => this.runtimeRunning(),
      controlToken: () => this.controlPlane.cachedToken,
      control: token => this.runtime.warmControlPort(token),
      useWarm: task => this.runtimeAccess.useWarm(task), feedback: () => feedbackPreflightCapability(this.env, this.key ?? this.ctx.id.name),
    })
  }
  // --------------------------------------------------------------- HTTP adapter

  /** Built on first use: the constructor only wires collaborators. */
  private get messagePipeline(): ConversationMessagePipeline {
    return this.messages ??= new ConversationMessagePipeline({
      store: this.store, admissions: this.admissions, deliveryControls: this.deliveryControls, sessions: this.sessions, storage: this.ctx.storage, conversationKey: this.key ?? this.ctx.id.name ?? this.ctx.id.toString(),
      rememberBrowserRequest: (creator, key) => recordCandidate(this.env, this.key, creator, key),
      recovery: {
        providerRepairPending: () => this.providerRepair.hasPending(),
        workspacePending: () => this.workspaceLifecycle.hasPending(),
        upgradePending: () => this.runtimeUpgrades.hasPending(),
      },
      budget: {
        acquire: () => this.acquireBudgetReservation(),
        dispatch: (reservation, baseline) => this.markBudgetReservationDispatched(reservation, baseline),
      },
      quota: this.quota,
      prompt: this.host.submit,
      nativeCheckGrants: operatorNativeCheckGrants(this.store),
      nativeUsage: this.nativeUsage,
      deliver: (event, options) => this.deliver(event, options),
      count: (name) => this.count(name),
      settings: () => this.settings(),
      startStream: (sessionID) => { this.ctx.waitUntil(this.turnExecution.startStream(sessionID)) },
    })
  }

  private get workspaceAccess(): ConversationWorkspaceAccess {
    return this.access ??= new ConversationWorkspaceAccess({
      env: this.env, storage: this.ctx.storage, store: this.store, key: () => this.ctx.id.name ?? this.key,
      token: () => this.controlPlane.existingToken(), slack: (method, body) => this.slackAdapter.slack(method, body),
      waitUntil: task => this.ctx.waitUntil(task),
      wake: state => this.scheduler.schedule("turn:observe", Date.now(), { sessionID: state.sessionID, reservationID: state.budgetReservation?.reservationID, reservationDate: state.budgetReservation?.date }),
      withClient: task => this.host.use(task, false),
    })
  }

  private get settingsDO() { return conversationSettings(this.env, this.key ?? this.ctx.id.name) }
  private settings(): Promise<HarnessSettings> { return workspaceSettings(this.settingsDO) }

  /** Hard reset: drop the container and this conversation's stored state. */
  private async onReset(): Promise<Response> { return this.workspaceLifecycle.legacyCleanup("reset") }

  /**
   * Recycle the container so the next call starts the current image. State is
   * kept: this is what a long-lived conversation needs after an image deploy.
   */
  private onRecycle(restart = false): Promise<Response> {
    return recycleRoute({
      withLock: (task) => this.admissions.withLock(task),
      upgradesPending: () => this.runtimeUpgrades.hasPending(),
      blocked: () => this.blockLifecycleDuringActiveTurn(),
      stopStream: () => this.turnExecution.stopStream(),
      withUsageLifecycle: (task) => this.withUsageLifecycle(task),
      capture: () => this.checkpoints.captureOwned(),
      stop: () => this.runtime.stop(),
      releaseLease: () => this.leases.releaseAfterStop(),
      clearSnapshot: () => this.images.clearSnapshot(),
    }, restart ? () => this.ctx.abort() : undefined)
  }

  /** Remove the workspace archives and this conversation's stored state. */
  private async onDelete(): Promise<Response> { return this.workspaceLifecycle.legacyCleanup("delete") }

  /** Caller holds admission. Publication runs after safety/accounting preflight,
   * before any stop/archive deletion. A frozen retry needs no runtime startup. */
  private async cleanupWorkspaceOwned(operation: "reset" | "delete", beforeCleanup: () => Promise<void>, resume: boolean): Promise<Response> {
    const upgrade = cleanupRefusal("cleanupUpgrade", Boolean(await this.runtimeUpgrades.hasPending()))
    if (upgrade) return upgrade
    const review = cleanupRefusal("cleanupReview", Boolean(await this.githubReviews.hasUnresolved()))
    if (review) return review
    const blocked = await this.blockLifecycleDuringActiveTurn()
    if (blocked) return blocked
    const drain = cleanupRefusal("cleanupDrain", Boolean(await this.turnExecution.stopStream()))
    if (drain) return drain
    return this.withUsageLifecycle(async () => {
      const blocked = await this.blockLifecycleDuringActiveTurn()
      if (blocked) return blocked
      await beforeCleanup()
      await this.githubReviews.retireIfIdle()
      const stop = cleanupRefusal("cleanupStop", Boolean(await this.runtime.stop()))
      if (stop) return stop
      const release = cleanupRefusal("cleanupRelease", Boolean(await this.leases.releaseAfterStop()))
      if (release) return release
      return ordered(entryPlans.cleanupRemove, {
        archives: () => this.checkpoints.deleteAll(),
        checks: () => this.workspaceChecks.clear(),
        dispatcher: () => this.checkDispatcher.clear(),
        repair: () => this.providerRepair.clear(),
        repliesAndAccess: async () => { await Promise.all([this.finalReplies.clear(), this.workspaceAccess.clear()]) },
        sync: async () => { await this.workspaceSync.clear() },
        automation: () => this.automations.clear(),
        scheduler: () => this.scheduler.reset(),
        finish: async () => {
          this.controlPlane.clearCache()
          this.readiness.resetProviderSync()
          if (operation === "delete") logEvent("conversation.deleted")
          return respond("ok")
        },
      })
    }, resume)
  }

  /** Do not destroy state or archives while a turn or owned hold is unresolved. */
  private async blockLifecycleDuringActiveTurn(): Promise<Response | undefined> {
    return cleanupRefusal("cleanupWorkspace", !this.workspaceLifecycle.cleanupActive && await this.workspaceLifecycle.hasPending())
      ?? cleanupRefusal("cleanupReply", await this.finalReplies.hasPending())
      ?? cleanupRefusal("cleanupRepair", await this.providerRepair.hasPending())
      ?? cleanupRefusal("cleanupCheck", await this.checkDispatcher.hasUnresolved())
      ?? cleanupRefusal("cleanupSealed", Boolean(await this.ctx.storage.get<boolean>("lifecycleJobsSealed")))
      ?? cleanupWork(await this.store.get(), () => this.recoveryActions.active, () => this.scheduler.activeCount)
  }

  /** Keep the usage queue locked through cleanup so a late replay cannot resurrect state. */
  private withUsageLifecycle(cleanup: () => Promise<Response>, cleanupAlreadyFenced = false): Promise<Response> {
    return withCleanupUsage({
      store: this.store, usage: this.usage, conversationID: this.ctx.id.toString(), errorMessage,
      exclusive: (task) => this.runtimeAccess.exclusive(task),
    }, cleanup, cleanupAlreadyFenced)
  }

  /** Increment a harness counter; counting must never fail a turn. */
  protected async count(name: string): Promise<void> {
    try {
      await this.settingsDO.fetch("https://settings/metrics", {
        method: "POST",
        body: JSON.stringify({ name }),
      })
    } catch {
      /* counters are advisory */
    }
  }

  // ------------------------------------------------------------ container start

  /** Protected seams retained for qualification and subclass tests. */
  protected runtimeContainer(): DurableObjectState["container"] {
    return this.ctx.container
  }

  protected startOptions(): ContainerStartupOptions {
    return this.images.startOptions()
  }

  protected snapshotHandle(): Promise<ContainerSnapshot | undefined> {
    return this.images.snapshotHandle()
  }

  protected clearSnapshot(): Promise<boolean> {
    return this.images.clearSnapshot()
  }

  protected captureSnapshot(): Promise<void> {
    return this.images.captureSnapshot()
  }

  /** Start the container, preferring a snapshot when one is available. */
  private async startContainer(): Promise<boolean> {
    const container = this.ctx.container
    if (!hasContainer(container)) throw new Error("no container bound")
    const binding = imageBinding(await this.ctx.storage.get<unknown>("containerImageVariant"))
    if (binding === Step.Refuse) throw new Error("unknown container image binding; refusing to fall back")
    if (binding === Step.Bind) this.runtime.bindImage("evented")
    // Resolve and durably bind the selected image before token creation or
    // lease acquisition. A canary capacity retry then reuses this binding.
    await this.images.prepareContainerImageVariant(container)
    // The token and lease must exist before the process starts.
    await this.controlPlane.token()
    await this.leases.ensureHeld()
    try {
      return await this.startBoundContainer(container)
    } catch (error) {
      if (releaseStopped(await this.runtime.stop())) await this.leases.releaseAfterStop()
      throw error
    }
  }

  /** Start a bound container from the snapshot when possible, else the image. */
  private async startBoundContainer(container: NonNullable<typeof this.ctx.container>): Promise<boolean> {
    return this.runtime.startBoundContainer(container)
  }

  /** Diagnostics: the raw OpenCode message context for this conversation. */
  private async onContext(): Promise<Response> {
    const state = await this.store.get()
    if (boundary(RouteStep.Session, Boolean(state.sessionID)) === RouteStep.NoSession) return respond("noSession")
    try {
      const messages = await this.host.use((client) =>
        client.session.context({ sessionID: state.sessionID as string }),
      )
      return Response.json({ sessionID: state.sessionID, messages })
    } catch (err) {
      return Response.json({ error: errorMessage(err) }, { status: reply("contextFailed").status })
    }
  }

  // -------------------------------------------------------------------- SSE

  /** Serialize event open against append+publish per conversation; direct append-only paths (objective-turn, github-review-journal, work-reply qualification) stay outside. */
  private serializeEvent<T>(action: () => Promise<T>): Promise<T> {
    const next = this.eventTail.then(action); this.eventTail = next.then(() => {}, () => {}); return next
  }
  /** Emit to SSE and, when the conversation has a Slack target, post there too. */
  private async deliver(event: ConversationEvent, options: { slack?: boolean; slackOwner?: (state: ConversationState) => boolean } = {}): Promise<void> {
    let turnID = event.turnID
    if (!options.slackOwner && boundary(RouteStep.MissingTurn, turnID === undefined || turnID === null) === RouteStep.ReadTurn) turnID = (await this.store.get()).turnID
    const stamped = boundary(RouteStep.Turn, Boolean(turnID)) === RouteStep.Stamp ? { ...event, turnID } : event
    await this.serializeEvent(async () => {
      const seq = await this.store.appendEvent(stamped)
      await this.eventStream.publish(stamped, seq)
    })
    if (boundary(RouteStep.SlackDisabled, options.slack === false) === RouteStep.Slack) await this.slackAdapter.deliverToSlack(stamped, options.slackOwner)
  }

  /** Keep storage errors and authorization failures private to the host.
   * An unavailable result never authorizes a retry. */
  async readRepositoryResult(request: RecoveryRequest): Promise<RepositoryResult | null> {
    return recoverConversationRepositoryResult({ env: this.env, id: this.ctx.id, storage: this.ctx.storage }, request).catch(() => null)
  }

  /** Private producer handoff for an already stopped turn.
   * Neither operation starts a runtime or signs a check. */
  async captureRepositorySource(request: CaptureRequest) {
    return captureRepositorySource(this.env, this.ctx, this.checkpoints.source, request).catch(() => null)
  }

  /** Revalidate the original approval before returning retained bytes. */
  async readRepositorySource(request: RecoveryRequest) {
    return recoverRepositorySource(this.env, this.ctx, this.checkpoints.source, request).catch(() => null)
  }

  // -------------------------------------------------------------- reply pump

  async acquireBudgetReservation(): Promise<BudgetReservationResult> {
    await this.scheduler.captureLegacyAlarmMigration(false)
    await this.lifecycle.start()
    return await this.budgetReservations.acquire()
  }
  /** Persist dispatch ambiguity immediately before making a provider request. */
  async markBudgetReservationDispatched(reservation: BudgetReservation, turnBaseline: string | undefined,
    options: import("./turns").DispatchTurnOptions = {}, deadlinePolicy?: DispatchDeadlinePolicy): Promise<boolean> {
    await this.scheduler.captureLegacyAlarmMigration(false)
    await this.lifecycle.start()
    const deadline = await settingsDispatchDeadline(deadlinePolicy, () => this.settings())
    if (!deadline.ok) return false
    return await this.budgetReservations.markDispatched(reservation, turnBaseline, options, deadline.policy)
  }

  /** Release a known hold; keep local ownership unless Settings acknowledges it. */
  async releaseBudgetReservation(reservation: BudgetReservation): Promise<boolean> {
    await this.scheduler.captureLegacyAlarmMigration(false)
    await this.lifecycle.start()
    return await this.budgetReservations.release(reservation)
  }
  /** Platform alarms are dispatched only by the Lifecycle-owned SQLite queue. */
  async alarm(): Promise<void> {
    await this.scheduler.captureLegacyAlarmMigration(true)
    await this.lifecycle.alarm()
  }

  private settleLostSession(error: unknown, observed: ConversationState, epoch: number | undefined, native: boolean): Promise<boolean> {
    const key = this.key
    return this.admissions.withLock(() => settleMissingSession({
      conversationID: this.ctx.id.toString(), store: this.store, storage: this.ctx.storage,
      native, exclusive: task => this.runtimeAccess.exclusive(task),
      ownsRuntime: ({ port, generation }) => this.runtimeAccess.warm && this.runtime.apiPort === port && this.runtime.generation === generation,
      observe: (at, payload) => this.scheduler.schedule("turn:observe", at, payload),
      stopRuntime: () => this.runtime.stop(),
      releaseLease: () => this.leases.releaseAfterStop(),
      count: (name) => this.count(name),
      event: (event, owns) => this.deliver(event, { slackOwner: state => this.key === key && owns(state) }),
    }, error, observed, epoch))
  }

  private runtimeRunning(url: () => boolean = () => Boolean(this.env.CONTAINER_URL)) {
    return runtimeRunning(() => Boolean(this.transport), url, () => this.ctx.container?.running)
  }

  private runtimeBusy(probe: RuntimeProbe) {
    return runtimeBusy(probe, {
      activity: () => this.wakeBusy(Wake.RetryAdmission),
      onboarding: () => this.providerOnboarding.activeOperations > 0,
      idleJobs: () => this.scheduler.hasActiveOtherThan("container:idle", "workspace:sync"),
      jobs: () => this.scheduler.activeCount > 0,
      ready: () => Boolean(this.runtime.ready),
      generation: () => Boolean(this.runtime.generation),
      running: () => Boolean(this.ctx.container?.running),
      upgrade: () => this.runtimeUpgrades.hasPending(),
      repair: () => this.providerRepair.hasPending(),
    })
  }

  private wakeBusy(step: Wake) {
    return busy(step, () => this.admissions.active, () => this.turnExecution.isPumping, () => this.recoveryActions.active)
  }

  private async processLeaseRenew(payload: ConversationJobPayload): Promise<{ rescheduleAt: number } | undefined> {
    return this.quota.renewLease({
      status: () => this.leases.status(), ensureHeld: () => this.leases.ensureHeld(),
      releaseUnused: () => this.leases.releaseUnused(), maintain: () => this.leases.maintain(),
      nativeEnabled: () => this.nativeLeaseEnabled(), containerRunning: this.ctx.container?.running,
      beforeRenew: () => this.idleClose.ensureScheduled().then(() => undefined).catch(() => undefined),
    }, payload.reason)
  }

  // ---------------------------------------------------------------- container

  /** Test seam: replaces the container port for a given number. */
  transport?: (number: number) => ContainerPort

  private async withClient<T>(fn: (client: ReturnType<typeof makeClient>) => Promise<T>, recoverOnRejection = true,
    poll?: SessionPoll): Promise<T> {
    let used: { port: ContainerPort; generation?: string } | undefined
    try {
      const result = await this.runtimeAccess.useReady(async (port) => {
        used = { port, generation: this.runtime.generation }
        return withPortClient(port, fn)
      })
      this.consecutiveFailures = 0
      return result
    } catch (error) {
      if (error instanceof QuotaStopPendingError) throw error
      if (poll) guardClientRecovery(error, used, poll, recoverOnRejection)
      if (!countFailure(error, recoverOnRejection)) throw error
      this.consecutiveFailures++
      const recycle = recycleClient(this.consecutiveFailures)
      if (recycle) {
        this.consecutiveFailures = 0
        void this.count("container.recycled")
        logEvent("container.recycled")
      }
      if (decide(Step.Borrowed, Boolean(used)) === Step.Port) {
        await this.runtimeAccess.exclusive(async () => {
          // A newer prepare may have replaced this generation after the read
          // borrow ended. Never invalidate or destroy that newer runtime.
          const step = decide(Step.Port, this.runtime.apiPort === used!.port)
          if (step !== Step.Generation || decide(step, this.runtime.generation === used!.generation) !== Step.Invalidate) return
          this.runtime.invalidate()
          if (decide(Step.Recycle, recycle) === Step.Stop && releaseStopped(await this.runtime.stop())) await this.leases.releaseAfterStop()
        })
      }
      throw error
    }
  }

  /** Prepare the runtime without acquiring a second RuntimeAccess borrow. */
  private async ensureReadyOwned(): Promise<ContainerPort> {
    if (decide(Step.Identity, Boolean(this.key)) === Step.Refuse) throw new Error("conversation identity unavailable; runtime preparation is blocked")
    if (decide(Step.PendingMaintenance, Boolean(await this.workspaceLifecycle.hasPending())) === Step.Maintenance) throw new WorkspaceMaintenanceError()
    const step = decide(Step.Active, Boolean(this.providerRepair.active))
    if (step === Step.PendingRepair && decide(step, Boolean(await this.providerRepair.hasPending())) === Step.Repair) throw new ProviderRepairError("PROVIDER_REPAIR_PENDING")
    await this.idleClose.beforePrepareOwned()
    const port = await this.runtime.ensureReady(() => this.readiness.prepare())
    if (decide(Step.PreparedActive, Boolean(this.providerRepair.active)) === Step.Verify) await this.providerRepair.verifyPrepared(port)
    await this.workspaceSync.arm().catch(() => {})
    return port
  }

  /** Start the container, restore the checkpoint on first boot, start OpenCode. */
  private ensureReady(): Promise<ContainerPort> {
    return this.runtimeAccess.prepare()
  }
}
