import { DurableObject } from "cloudflare:workers"
import { Lifecycle } from "agents/lifecycle"
import { type makeClient, withPortClient, type ContainerPort } from "./opencode"
import { ConversationStore, type BudgetReservation, type ConversationState } from "./state"
import type { ConversationEvent } from "./events"
import { ConversationEventStream } from "./conversation/event-stream"
import { ConversationCheckpoints, isSourceCheckpointPath } from "./conversation/checkpoints"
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
import { handleIssueWork, isIssueWorkPath, verifyDeferredHarnessFeedback } from "./conversation/harness-feedback-work"
import { receiveHarnessFeedback } from "./conversation/harness-feedback-intake"
import { containerStartupEnvironment, feedbackPreflightCapability, feedbackVerificationConfig } from "./harness-feedback-config"
import { HARNESS_FEEDBACK_INTAKE_KEY, HARNESS_FEEDBACK_INTAKE_PATH } from "./harness-feedback-contract"
import { ConversationMemoryShadow, memoryShadowFor } from "./conversation/memory-shadow"
import { memoryServices } from "./conversation/memory-port"
import { cancelTurn, passiveReadRoute } from "./conversation/turn-replies"
import { continueTurn, turnObservation } from "./conversation/caller-continuation"
import { queueCapacity, queueRetryDelay } from "./queue"
import { projectSlackObservation } from "./conversation/turn-deadline-observation"
import { settingsDispatchDeadline, type DispatchDeadlinePolicy } from "./conversation/turn-deadline-clock"
import { ConversationAdmissions } from "./conversation/admissions"
import { ConversationRuntimeUpgrades } from "./conversation/runtime-upgrades"
import { ConversationWorkspaceChecks } from "./conversation/workspace-checks"
import { ConversationWorkspaceCheckDispatcher } from "./conversation/workspace-check-dispatcher"
import { workspaceCheckDispatcherServices, workspaceGitHubCISettings } from "./conversation/workspace-check-registration"
import { restoreWorkspaceReview, slackWorkspaceReviewCommands, workspaceReviewChecks, WORKSPACE_REVIEW_RESTORE_PATH } from "./conversation/workspace-review"
import { verifyWorkspaceRevision } from "./conversation/workspace-revision"
export type { PermissionRequest, SlackFormRequest } from "./conversation/control-plane"
import type { Env } from "./env"
import { logEvent } from "./log"
import type { HarnessSettings } from "./settings"
import { staleAction } from "./lifecycle"
import { recoveryRequest } from "./recovery"
import { withCleanupUsage } from "./conversation/cleanup-usage"
import { conversationSettings, workspaceID } from "./vault"
import { DEFAULT_ACCOUNT_STATE_KEY } from "./tenancy"
import { AccountingPolicyError } from "./accounting-policy"
import { WorkspaceRepositoryConflictError } from "./workspace-repository"
import { parseOperatorReconciliationProposal } from "./operator-reconciliation"
import { objectiveTurn } from "./objective-turn"
import { AgentProviderAccount } from "./conversation/agent-providers"
import type { ConversationJobPayload } from "./conversation/jobs"
import { guardClientRecovery, settleMissingSession } from "./conversation/missing-session"
import type { SessionPoll } from "./conversation/session-observation"
import { ConversationScheduler } from "./conversation/scheduler"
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
import { slackWorkspaceEnvironment, WORKSPACE_ACCESS_MIGRATE_PATH } from "./workspace-access"
import { readWorkspaceCheckBytes } from "./conversation/workspace-checks"
import { recycleRoute } from "./conversation/recycle-route"
import { readGitHubCredential, readGitHubReviewEvidenceCapability, writeCredential } from "./credential-read"
import { captureCredentialConsentSession, handleAgentCredentialConsent } from "./agent-credential-consent-route"
import { confirmWorkspacePublish, prepareWorkspacePublishConfirmation, publishFromReadyRuntime, workspacePublishRoute, type ReviewedConfirmationScope, type WorkspacePublishDeps } from "./conversation/workspace-publish"
import { installPushGitEgress } from "./git-egress-startup"
import { ConversationWorkspaceSync } from "./conversation/workspace-sync"
import { createConversationAutomations, isAutomationControl, sameAutomationScope, verifiedAutomationScope, verifyDailyAutomation, workAutomationScope, type AutomationScope, type ConversationAutomations } from "./conversation/automations"
import { slackChannelAllowlisted } from "./slack-auth"
import { GitHubReviewAutomation, isGitHubReviewPath, isGitHubReviewRead } from "./conversation/github-review-automation"
import { isRecord, jsonBody, type MessageRequest, type SlackEventRequest } from "./conversation/requests"
export type { MessageRequest, SlackEventRequest } from "./conversation/requests"
import { recoverConversationRepositoryResult, type RepositoryResult } from "./provider-channel/repository-result"
import { captureRepositorySource, recoverRepositorySource, type CaptureRequest } from "./provider-channel/repository-source"
import type { RecoveryRequest } from "./provider-channel/repository-admission"
const CONTROL_PORT = 4001
const POLL_MS = 2000
/** Delay before retrying a checkpoint that failed after a turn. */
const CHECKPOINT_RETRY_MS = 30_000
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
    super(ctx, env); ctx.blockConcurrencyWhile(() => verifySessionOwner(ctx.storage, Boolean(embedded)))
    this.key = sessionKey(ctx, embedded); this.store = new ConversationStore(ctx.storage)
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
        running: Boolean(this.transport || this.env.CONTAINER_URL || this.ctx.container?.running === true),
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
      locallyBusy: async () => this.admissions.active || this.turnExecution.isPumping ||
        this.recoveryActions.active || this.providerOnboarding.activeOperations > 0 ||
        this.scheduler.hasActiveOtherThan("container:idle", "workspace:sync") || await this.runtimeUpgrades.hasPending() || await this.providerRepair.hasPending() || await this.quota.pendingStop(),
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
          catch (error) {
            if (error instanceof Error && "code" in error && error.code === "WORKSPACE_CHECK_RUNTIME_NOT_WARM") {
              return "Check not queued: the workspace is not warm. Restore it in Work Review if a checkpoint is available, or start it from its conversation. When the workspace is idle, retry the same check command. This command did not start a runtime or model."
            }
            return "Check could not be queued. A bound, idle, warm workspace and the configured trusted collector are required. Inspect !repo and !checks; no check execution was authorized by this refusal."
          }
        },
        ...slackWorkspaceReviewCommands(this.store, () => this.workspaceChecks, () => this.checkDispatcher, { storage: ctx.storage, evidenceCapability: (repository) => readGitHubReviewEvidenceCapability(this.settingsDO, repository) }),
      },
      observation: (state, target, source) => projectSlackObservation(ctx.storage, state, { target, source, generation: () => this.runtime.generation }),
      controls: {
        steer: async (text) => {
          const result = await this.deliveryControls.steer(text)
          if (result.error === "no_active_turn") return "No running turn to steer. Send a normal message to start or queue work."
          return result.ok ? "Guidance accepted; the running turn may use it at its next step. No new budget hold was created." : `Steering ${result.outcome === "ambiguous" ? "outcome is unknown; do not resend automatically" : "was refused"}: ${result.error}`
        },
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
        if (!response.ok) throw new Error("Usage is temporarily unavailable")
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
      isWarm: () => Boolean(this.runtime.ready && this.runtime.apiPort && this.runtime.generation && this.controlPlane.cachedToken &&
        (this.transport || this.env.CONTAINER_URL || this.ctx.container?.running === true)),
      useWarmRuntime: (task) => this.runtimeAccess.useWarm(task),
      control: () => this.runtime.warmControlPort(this.controlPlane.cachedToken ?? ""),
      blocked: async () => this.admissions.active || this.turnExecution.isPumping || this.recoveryActions.active || await this.runtimeUpgrades.hasPending(),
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
      enabled: () => Boolean(env.SLACK_CANARY_CHANNEL === "C0A5YNXLP6C" && this.key && /^C0A5YNXLP6C:\d+\.\d+$/.test(this.key)),
      admission: task => this.admissions.withLock(task), usage: task => this.usage.serialize(task), exclusive: task => this.runtimeAccess.exclusive(task),
      warmPort: () => this.runtime.ready && this.runtime.generation && (this.transport || env.CONTAINER_URL || this.ctx.container?.running === true) ? this.runtime.apiPort : undefined,
      prepareOwned: () => this.ensureReadyOwned(), stopStream: () => this.turnExecution.stopStream(),
      blocked: async () => this.admissions.active || this.turnExecution.isPumping || this.recoveryActions.active || this.scheduler.activeCount > 0 || await this.runtimeUpgrades.hasPending(),
      source: async () => {
        const response = await env.CONVERSATION.getByName("onboarding").fetch("https://conversation/provider-credentials", { headers: { "x-conversation-key": "onboarding" } })
        if (!response.ok) throw new Error("Provider source unavailable")
        return JSON.parse(new TextDecoder().decode(await readWorkspaceCheckBytes(response.body, 64 * 1024)))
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
    return Boolean(this.ctx.container && !this.transport && !this.env.CONTAINER_URL && (this.key ?? this.ctx.id.name) !== ONBOARDING_KEY)
  }
  /** Old native containers may predate the durable lease intent and renewal job. */
  private async scheduleLeaseAdoptionIfNeeded(): Promise<void> {
    if (!this.nativeLeaseEnabled() || !this.ctx.container?.running || await this.leases.status()) return
    if (!this.scheduler.has("lease:renew")) await this.scheduler.schedule("lease:renew", Date.now(), { reason: "adopt-running-lease" })
  }
  async fetch(request: Request): Promise<Response> {
    const identityError = this.acceptForwardedIdentity(request)
    if (identityError) return identityError
    const objective = objectiveTurn(request, this.ctx, this.key)
    if (objective) return objective
    this.providerAccount ??= AgentProviderAccount.create(this.ctx, this.env, fn => this.withClient(fn, false),
      () => this.runtimeAccess.exclusive(async () => { if (this.ctx.container?.running && await this.runtime.stop()) await this.leases.releaseAfterStop() }))
    if (this.providerAccount) return this.providerAccount.fetch(request)
    const path = new URL(request.url).pathname
    if (path === HARNESS_FEEDBACK_INTAKE_PATH && this.key === HARNESS_FEEDBACK_INTAKE_KEY) return receiveHarnessFeedback(request, this.ctx.storage, this.env)
    if (isSourceCheckpointPath(path)) return this.checkpoints.source.request(request, () => this.admissions.withLock(() => this.runtimeAccess.useWarm(() => this.checkpoints.captureSourceWhenQuiescent(async () => this.runtime.warmControlPort(this.controlPlane.cachedToken ?? "")))))
    const workspace = this.passiveWorkspaceRoute(request, path)
    if (workspace) return workspace
    const passive = await passiveReadRoute(request, this.store, { nativeUsage: this.nativeUsage, storage: this.ctx.storage, deadline: async () => (await turnObservation(this.store, this.ctx.storage)).deadlinePreview, turnCheckObservation: id => this.checkDispatcher.turnObservation(id, this.nativeUsage), ...this.controlPlane.questionHandlers(request),
      recent: () => recentProjection(request, this.key, this.store, this.ctx.storage), cancel: (id, caller) => cancelTurn(this.deliveryControls, id, { storage: this.ctx.storage, caller }),
      continue: (id, key) => continueTurn(this.store, this.scheduler, id, key) })
    if (passive) return passive
    await this.scheduler.captureLegacyAlarmMigration(false)
    return this.lifecycle.fetch(request)
  }
  /** Passive reads and workspace-specific control routes do not start the runtime. */
  private passiveWorkspaceRoute(request: Request, path: string): Promise<Response> | undefined {
    if (path === WORKSPACE_ACCESS_MIGRATE_PATH) return this.workspaceAccess.route(request)
    const nativeCheck = nativeCheckPassiveRoute({ request, path, store: this.store, checks: this.workspaceChecks,
      dispatcher: this.checkDispatcher, revoke: () => revokeOperatorNativeCheckGrant(request, this.store, task => this.admissions.withLock(task)) })
    if (nativeCheck) return nativeCheck
    if (path === "/workspace/preflight") return this.workspacePreflight(request)
    if (["/workspace/profile", "/workspace/discard"].includes(path)) return this.workspaceLifecycle.fetch(request)
    if (path === "/workspace/repository") return this.workspaceRepository(request)
    if (isAutomationControl(request.method, path)) return this.automations.fetch(request)
    if (isGitHubReviewRead(request, path)) return this.githubReviews.fetch(request, path)
    if (path === "/workspace/publish") return this.workspacePublish(request)
    if (path === "/providers/repair") return this.providerRepair.fetch(request)
    return undefined
  }
  async onRequest(request: Request): Promise<Response> {
    const identityError = this.acceptForwardedIdentity(request) ?? await captureCredentialConsentSession(this.env, this.key ?? this.ctx.id.name, request, this.ctx.storage)
    if (identityError) return identityError
    try {
      return await (this.workspaceAccess.route(request) ?? this.routeRequest(request))
    } catch (error) {
      if (error instanceof WorkspaceRepositoryConflictError) {
        return Response.json({ error: "workspace repository conflicts with the selected task; use a new conversation", code: "WORKSPACE_REPOSITORY_CONFLICT" }, { status: 409 })
      }
      if (error instanceof IdleClosePendingError) {
        return Response.json({ error: "container close is pending; retry after stop recovery", retryable: true }, { status: 503 })
      }
      throw error
    }
  }
  private async routeRequest(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (isIssueWorkPath(url.pathname)) return handleIssueWork(request, this.feedbackPorts())
    if (isGitHubReviewPath(url.pathname)) return this.githubReviews.fetch(request, url.pathname)
    if (url.pathname === "/workspace/preflight") return this.workspacePreflight(request)
    if (url.pathname === "/workspace/profile" || url.pathname === "/workspace/discard") return this.workspaceLifecycle.fetch(request)
    if (url.pathname === "/workspace/repository") return this.workspaceRepository(request)
    if (url.pathname === "/workspace/sync") return this.workspaceSync.fetch(request)
    if (url.pathname === "/workspace/automation" || url.pathname === "/workspace/automation/run") return this.automations.fetch(request)
    if (url.pathname === "/providers/repair") return this.providerRepair.fetch(request)
    if (url.pathname === WORKSPACE_REVIEW_RESTORE_PATH) return restoreWorkspaceReview(request, {
      store: this.store, checks: this.workspaceChecks, dispatcher: this.checkDispatcher,
      admission: task => this.admissions.withLock(task), busy: () => this.workspaceSyncBlocked(), prepare: () => this.runtimeAccess.useReady(() => Promise.resolve()) })
    if (url.pathname === "/message") return this.messagePipeline.handle((await request.json()) as MessageRequest, request)
    if (url.pathname === "/message/replay") return this.messagePipeline.replay((await request.json()) as MessageRequest)
    if (url.pathname === "/slack") {
      const input = await request.json() as SlackEventRequest
      if (await this.workspaceLifecycle.hasPending() && !/^\s*(?:<@[^>]+>\s*)?!workspace(?:\s|$)/i.test(input.event.text ?? "")) {
        if (input.event.channel) await this.slackAdapter.postChunked(input.event.channel, "Workspace cleanup is pending. Use !workspace to inspect or resume the same discard; no message was queued.", input.replyTs).catch(() => {})
        return Response.json({ error: "workspace maintenance pending", code: "WORKSPACE_DISCARD_PENDING" }, { status: 409 })
      }
      if (await this.providerRepair.hasPending()) {
        if (input.event.channel) await this.slackAdapter.postChunked(input.event.channel, "Provider credential repair is pending. No message was queued; an operator must finish the same repair first.", input.replyTs).catch(() => {})
        return Response.json({ error: "provider repair pending", code: "PROVIDER_REPAIR_PENDING" }, { status: 409 })
      }
      return this.slackAdapter.onEvent(input)
    }
    if (url.pathname === "/permission") return this.controlPlane.onPermission((await request.json()) as PermissionRequest, undefined, approvalContextFromRequest(request))
    if (url.pathname === "/form" && request.method === "POST") return this.controlPlane.onSlackForm((await request.json()) as SlackFormRequest)
    if (url.pathname === "/events") return this.serializeEvent(() => this.eventStream.open(request))
    if (url.pathname === "/context") return this.onContext()
    if (url.pathname === "/accounting/cutover" && request.method === "GET") return this.accountingCutover.preview()
    if (url.pathname === "/accounting/cutover" && request.method === "POST") {
      const parsed = await jsonBody(request)
      if (parsed instanceof Response) return parsed
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
        typeof (parsed as Record<string, unknown>).expectedPlanID !== "string" ||
        !/^[a-f0-9]{64}$/.test((parsed as Record<string, string>).expectedPlanID)) {
        return Response.json({ error: "expectedPlanID must be a SHA-256 plan id" }, { status: 400 })
      }
      return this.accountingCutover.apply((parsed as { expectedPlanID: string }).expectedPlanID)
    }
    if (url.pathname === "/accounting/reconciliation" && request.method === "GET") {
      const kind = url.searchParams.get("kind")
      if (kind !== "observed_actual" && kind !== "acknowledged_unknown") return Response.json({ error: "kind must be observed_actual or acknowledged_unknown" }, { status: 400 })
      return this.reconciliation.preview(kind)
    }
    if (url.pathname === "/accounting/reconciliation" && request.method === "POST") {
      const body = await jsonBody(request)
      if (body instanceof Response) return body
      const parsed = parseOperatorReconciliationProposal(body)
      if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 })
      return this.reconciliation.apply(parsed.value)
    }
    if (url.pathname === "/runtime/upgrade" && request.method === "GET") return this.runtimeUpgrades.preview()
    if (url.pathname === "/runtime/upgrade" && request.method === "POST") {
      const body = await jsonBody(request)
      if (body instanceof Response) return body
      if (!isRecord(body) || Object.keys(body).length !== 1 ||
        typeof body.expectedPlanID !== "string" || !/^[a-f0-9]{64}$/.test(body.expectedPlanID)) {
        return Response.json({ error: "expectedPlanID must be a SHA-256 plan id" }, { status: 400 })
      }
      return this.runtimeUpgrades.apply(body.expectedPlanID)
    }
    if (url.pathname === "/recovery" && request.method === "GET") return this.recoveryActions.inspect()
    if (url.pathname === "/recovery" && request.method === "POST") {
      const parsed = await jsonBody(request)
      if (parsed instanceof Response) return parsed
      const recovery = recoveryRequest(parsed)
      if (!recovery) return Response.json({ error: "action and SHA-256 expectedSnapshotID are required" }, { status: 400 })
      return this.recoveryActions.act(recovery.action, recovery.expectedSnapshotID)
    }
    if (url.pathname === "/state") return Response.json({ ...withoutCreators(await this.store.get()), turnObservation: await turnObservation(this.store, this.ctx.storage), stop: await readStopObservation(this.ctx.storage, this.store) })
    if (url.pathname === "/health") return Response.json({ ok: true })
    if (url.pathname === "/provider-credentials") return this.providerOnboarding.providerCredentials(request)
    if (url.pathname === "/provider-status") return this.providerOnboarding.providerStatus(request)
    if (url.pathname.startsWith("/onboarding")) return this.providerOnboarding.onboarding(url.pathname, request)
    if (url.pathname === "/reset" && request.method === "POST") return this.onReset()
    if (url.pathname === "/recycle" && request.method === "POST") return this.onRecycle(url.searchParams.get("restart") === "1")
    if (url.pathname === "/debug" && request.method === "GET") {
      return Response.json({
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
      })
    }
    if (url.pathname === "/debug/messages" && request.method === "GET") {
      const state = await this.store.get()
      if (!state.sessionID) return Response.json({ messages: [] })
      const messages = await this.host.use((client) =>
        client.session.context({ sessionID: state.sessionID as string }),
      ).catch((error) => ({ error: errorMessage(error) }))
      return Response.json({ messages })
    }
    if (url.pathname === "/debug/providers" && request.method === "GET") return this.providerOnboarding.debugProviders()
    if (url.pathname === "/debug/snapshot/invalidate" && request.method === "POST") {
      // Ops/test seam: poison the handle so the next start falls back to image + R2.
      const existing = await this.ctx.storage.get<ContainerSnapshot>("snapshot")
      if (!existing) return Response.json({ ok: false, error: "no snapshot" }, { status: 404 })
      await this.ctx.storage.put("snapshot", { id: "invalid-snapshot", size: 0 })
      return Response.json({ ok: true })
    }
    if (url.pathname === "/delete" && request.method === "DELETE") return this.onDelete()
    return new Response("not found", { status: 404 })
  }
  private acceptForwardedIdentity(request: Request): Response | undefined {
    const forwardedKey = request.headers.get("x-conversation-key") ?? undefined
    const canonicalKey = this.ctx.id.name
    if ((canonicalKey && forwardedKey && forwardedKey !== canonicalKey) ||
      (this.key && forwardedKey && forwardedKey !== this.key)) {
      return Response.json({ error: "conversation identity mismatch" }, { status: 400 })
    }
    if (!this.key && forwardedKey) this.key = forwardedKey
    return undefined
  }
  private workspaceRepository(request: Request): Promise<Response> {
    return workspaceRepositoryRoute(request, {
      store: this.store, storage: this.ctx.storage, settings: () => this.settings(), rollout: { env: this.env, key: this.key },
      withLock: (task) => this.admissions.withLock(task), exclusive: (task) => this.runtimeAccess.exclusive(task),
      runtimeBusy: async () => Boolean(this.admissions.active || this.turnExecution.isPumping || this.recoveryActions.active ||
        this.runtime.ready || this.runtime.generation || this.ctx.container?.running || await this.runtimeUpgrades.hasPending()),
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
        admissionRetry: (payload) => this.processAdmissionRetry(payload),
        checkpointRetry: (payload) => this.processCheckpointRetry(payload),
        recoveryWake: (payload) => this.processRecoveryWake(payload),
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
    if ((state.phase ?? "idle") !== "idle" || state.queue?.length || state.budgetReservation || state.settlementError) return true
    if (this.admissions.active || this.turnExecution.isPumping || this.recoveryActions.active) return true
    return (await Promise.all([this.runtimeUpgrades.hasPending(), this.providerRepair.hasPending(),
      this.workspaceLifecycle.hasPending()])).some(Boolean)
  }
  private workspacePreflight(request: Request): Promise<Response> {
    return workspacePreflightRoute(request, {
      warm: () => Boolean(this.runtime.ready && this.runtime.generation),
      running: () => Boolean(this.transport || this.env.CONTAINER_URL || this.ctx.container?.running === true),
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
    if (await this.runtimeUpgrades.hasPending()) return Response.json({ error: "runtime upgrade is pending" }, { status: 409 })
    if (await this.githubReviews.hasUnresolved()) return Response.json({ error: "GitHub review accounting is unresolved", code: "GITHUB_REVIEW_ACCOUNTING_UNRESOLVED" }, { status: 409 })
    const blocked = await this.blockLifecycleDuringActiveTurn()
    if (blocked) return blocked
    if (!await this.turnExecution.stopStream()) return Response.json({ ok: false, error: "runtime stream did not drain; state was kept" }, { status: 503 })
    return this.withUsageLifecycle(async () => {
      const blocked = await this.blockLifecycleDuringActiveTurn()
      if (blocked) return blocked
      await beforeCleanup()
      await this.githubReviews.retireIfIdle()
      if (!(await this.runtime.stop())) return Response.json({ ok: false, error: "container stop was not confirmed; state was kept" }, { status: 503 })
      if (!(await this.leases.releaseAfterStop())) return Response.json({ ok: false, error: "container lease release is pending; state was kept" }, { status: 503 })
      await this.checkpoints.deleteAll()
      await this.workspaceChecks.clear()
      await this.checkDispatcher.clear()
      await this.providerRepair.clear()
      await Promise.all([this.finalReplies.clear(), this.workspaceAccess.clear()])
      await this.workspaceSync.clear()
      await this.automations.clear()
      await this.scheduler.reset()
      this.controlPlane.clearCache()
      this.readiness.resetProviderSync()
      if (operation === "delete") logEvent("conversation.deleted")
      return Response.json({ ok: true })
    }, resume)
  }

  /** Do not destroy state or archives while a turn or owned hold is unresolved. */
  private async blockLifecycleDuringActiveTurn(): Promise<Response | undefined> {
    if (!this.workspaceLifecycle.cleanupActive && await this.workspaceLifecycle.hasPending()) return Response.json({ error: "workspace cleanup pending", code: "WORKSPACE_DISCARD_PENDING" }, { status: 409 })
    if (await this.finalReplies.hasPending()) return Response.json({ error: "final reply delivery is pending", code: "FINAL_REPLY_PENDING" }, { status: 409 })
    if (await this.providerRepair.hasPending()) return Response.json({ error: "provider repair pending", code: "PROVIDER_REPAIR_PENDING" }, { status: 409 })
    if (await this.checkDispatcher.hasUnresolved()) return Response.json({ error: "workspace check execution or delivery is unresolved; reconcile the collector before reset/delete", code: "CHECK_EXECUTION_UNRESOLVED" }, { status: 409 })
    if (await this.ctx.storage.get<boolean>("lifecycleJobsSealed")) {
      return Response.json({ ok: false, error: "lifecycle jobs are sealed; inspect recovery and retry before cleanup" }, { status: 409 })
    }
    const state = await this.store.get()
    const phase = state.phase ?? "idle"
    const active = phase === "admitting" || phase === "running" || phase === "settling" || phase === "queued" || Boolean(state.queue?.length)
    if (Object.keys(state.pending).length || state.budgetReservation || active || this.recoveryActions.active || this.scheduler.activeCount > 0 || state.checkpointPending) {
      return Response.json(
        { ok: false, error: "conversation has unresolved work; wait for it to settle before reset or delete" },
        { status: 409 },
      )
    }
    return undefined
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
    if (!container) throw new Error("no container bound")
    const imageBinding = await this.ctx.storage.get<unknown>("containerImageVariant")
    if (imageBinding !== undefined && imageBinding !== "evented") {
      throw new Error("unknown container image binding; refusing to fall back")
    }
    if (imageBinding === "evented") this.runtime.bindImage("evented")
    // Resolve and durably bind the selected image before token creation or
    // lease acquisition. A canary capacity retry then reuses this binding.
    await this.images.prepareContainerImageVariant(container)
    // The token and lease must exist before the process starts.
    await this.controlPlane.token()
    await this.leases.ensureHeld()
    try {
      return await this.startBoundContainer(container)
    } catch (error) {
      if (await this.runtime.stop()) await this.leases.releaseAfterStop()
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
    if (!state.sessionID) return Response.json({ error: "no session" }, { status: 404 })
    try {
      const messages = await this.host.use((client) =>
        client.session.context({ sessionID: state.sessionID as string }),
      )
      return Response.json({ sessionID: state.sessionID, messages })
    } catch (err) {
      return Response.json({ error: errorMessage(err) }, { status: 502 })
    }
  }

  // -------------------------------------------------------------------- SSE

  /** Serialize event open against append+publish per conversation; direct append-only paths (objective-turn, github-review-journal, work-reply qualification) stay outside. */
  private serializeEvent<T>(action: () => Promise<T>): Promise<T> {
    const next = this.eventTail.then(action); this.eventTail = next.then(() => {}, () => {}); return next
  }
  /** Emit to SSE and, when the conversation has a Slack target, post there too. */
  private async deliver(event: ConversationEvent, options: { slack?: boolean; slackOwner?: (state: ConversationState) => boolean } = {}): Promise<void> {
    const turnID = options.slackOwner ? event.turnID : event.turnID ?? (await this.store.get()).turnID
    const stamped = turnID ? { ...event, turnID } : event
    await this.serializeEvent(async () => {
      const seq = await this.store.appendEvent(stamped)
      await this.eventStream.publish(stamped, seq)
    })
    if (options.slack === false) return
    await this.slackAdapter.deliverToSlack(stamped, options.slackOwner)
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

  private async processAdmissionRetry(payload: ConversationJobPayload): Promise<{ rescheduleAt: number } | undefined> {
    if (!(await this.scheduler.isCurrent(payload)) || await this.runtimeUpgrades.hasPending()) return undefined
    const state = await this.store.get()
    if (payload.queueID) {
      if (!state.queue?.[0] || state.queue?.[0].id !== payload.queueID) return undefined
      const due = state.queue?.[0].nextAttemptAt ?? 0
      if (Date.now() < due) return { rescheduleAt: due }
      if (this.admissions.active || this.turnExecution.isPumping || this.recoveryActions.active) return { rescheduleAt: Date.now() + POLL_MS }
      await this.admissions.drainQueue()
      const after = await this.store.get()
      if (!after.queue?.[0] || after.queue?.[0].id !== payload.queueID) return undefined
      return { rescheduleAt: Math.max(after.queue[0].nextAttemptAt ?? 0, Date.now() + queueRetryDelay(after, POLL_MS)) }
    }
    return undefined
  }

  private async processCheckpointRetry(payload: ConversationJobPayload): Promise<{ rescheduleAt: number } | undefined> {
    if (!(await this.scheduler.isCurrent(payload)) || await this.runtimeUpgrades.hasPending()) return undefined
    const state = await this.store.get()
    if (!state.checkpointPending) return undefined
    const due = state.checkpointRetryAt ?? Date.now() + CHECKPOINT_RETRY_MS
    if (!state.checkpointRetryAt) await this.store.patch({ checkpointRetryAt: due })
    if (Date.now() < due) return { rescheduleAt: due }
    if ((state.phase ?? "idle") !== "idle" || this.admissions.active || this.turnExecution.isPumping || this.recoveryActions.active) {
      return { rescheduleAt: Date.now() + POLL_MS }
    }
    await this.recoveryActions.runAction(() => this.checkpoints.retry())
    return undefined
  }

  private async processRecoveryWake(payload: ConversationJobPayload): Promise<{ rescheduleAt: number } | undefined> {
    if (!(await this.scheduler.isCurrent(payload)) || await this.runtimeUpgrades.hasPending()) return undefined
    const state = await this.store.get()
    if (payload.reason === "stale-admission-recovery") {
      if ((state.phase ?? "idle") !== "admitting" || state.budgetReservation?.dispatched ||
        (payload.admissionID && state.admissionID !== payload.admissionID)) return undefined
      if (this.recoveryActions.active || this.admissions.active || this.turnExecution.isPumping) return { rescheduleAt: Date.now() + POLL_MS }
      if (staleAction(state, Date.now(), false) !== "admission") return undefined
      const queueID = state.queue?.[0]?.id
      const retryAt = state.queue?.[0] ? Math.max(state.queue?.[0].nextAttemptAt ?? 0, Date.now()) : undefined
      await this.ctx.storage.transaction(async () => {
        const current = await this.store.get()
        if ((current.phase ?? "idle") !== "admitting" || current.budgetReservation?.dispatched ||
          (payload.admissionID && current.admissionID !== payload.admissionID)) return
        await this.store.patch({
          admissionID: undefined,
          admissionStartedAt: undefined,
          phase: current.queue?.[0] ? "queued" : "idle",
        })
        if (current.queue?.[0] && queueID && retryAt !== undefined) await this.scheduler.schedule("admission:retry", retryAt, {
          queueID,
          reason: "queued-after-stale-admission",
        })
      })
      logEvent("admission.stale")
      return undefined
    }
    const reservation = state.budgetReservation
    if (!reservation?.dispatched || reservation.reservationID !== payload.reservationID ||
      reservation.date !== payload.reservationDate) return undefined
    if (this.recoveryActions.active || this.admissions.active || this.turnExecution.isPumping) return { rescheduleAt: Date.now() + POLL_MS }
    await this.scheduler.restoreDispatchedObservation(payload)
    return undefined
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
      if ([AccountingPolicyError, IdleClosePendingError, WorkspaceRepositoryConflictError, ProviderRepairError, WorkspaceMaintenanceError, QuotaStopPendingError].some(type => error instanceof type)) throw error
      guardClientRecovery(error, used, poll, recoverOnRejection)
      // A cold start that outlasts the wait is slow, not wedged; never recycle it.
      if (error instanceof Error && error.message.includes("did not become ready")) throw error
      this.consecutiveFailures++
      // Two consecutive failures: assume the container is wedged and recycle it.
      const recycle = this.consecutiveFailures >= 2
      if (recycle) {
        this.consecutiveFailures = 0
        void this.count("container.recycled")
        logEvent("container.recycled")
      }
      if (used) {
        await this.runtimeAccess.exclusive(async () => {
          // Never recycle a replacement prepared after this borrow ended.
          if (this.runtime.apiPort !== used!.port || this.runtime.generation !== used!.generation) return
          this.runtime.invalidate()
          if (recycle && await this.runtime.stop()) await this.leases.releaseAfterStop()
        })
      }
      throw error
    }
  }

  /** Prepare the runtime without acquiring a second RuntimeAccess borrow. */
  private async ensureReadyOwned(): Promise<ContainerPort> {
    if (!this.key) throw new Error("conversation identity unavailable; runtime preparation is blocked")
    if (await this.workspaceLifecycle.hasPending()) throw new WorkspaceMaintenanceError()
    if (!this.providerRepair.active && await this.providerRepair.hasPending()) throw new ProviderRepairError("PROVIDER_REPAIR_PENDING")
    await this.idleClose.beforePrepareOwned()
    const port = await this.runtime.ensureReady(() => this.readiness.prepare())
    if (!this.providerRepair.active) await this.providerRepair.verifyPrepared(port)
    await this.workspaceSync.arm().catch(() => {})
    return port
  }

  /** Start the container, restore the checkpoint on first boot, start OpenCode. */
  private ensureReady(): Promise<ContainerPort> {
    return this.runtimeAccess.prepare()
  }
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  try {
    return JSON.stringify(err)
  } catch {
    return String(err)
  }
}
