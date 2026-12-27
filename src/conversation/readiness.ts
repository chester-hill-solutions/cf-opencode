import { readinessBackend as backend } from "../blood/api-readiness"
import type { ArchiveObject } from "./archive-repository"
import { brokerAccess, brokerModel, eligibleBroker } from "../provider-channel/broker"
import { isBrokerTurn } from "../provider-channel/broker-key"
import { StartupContext } from "./startup-context"
import { makeClient, portFetch, type ContainerPort } from "../opencode"
import type { CredentialEntry } from "@opencode/client"
import type { Env } from "../env"
import { ConversationStore, type ConversationState } from "../state"
import type { ConversationRuntime } from "./runtime"
import type { ConversationImages } from "./images"
import type { ConversationCheckpoints } from "./checkpoints"
import type { ConversationLease } from "./lease"
import type { HarnessSettings } from "../settings"
import { AccountingPolicyError, ACCOUNTING_POLICY_ID, verifyAccountingPolicy } from "../accounting-policy"
import { AgentProviderStore, isProviderAccount, providerAccountKey, reconcileProviders, refreshMargin } from "../agent-provider-store"
import { accountStateKey, parseConversationKey } from "../tenancy"
import { seedAgent, agentSettingsName } from "../vault"
import { parseRuntimeUpgradePending, verifyRestoredRuntimeUpgrade, type RuntimeUpgradePending } from "../runtime-upgrade"
import { logEvent } from "../log"
import { parseWorkspaceRepositoryBinding, repositoryConflictFrom, parseWorkspaceRepositoryReceipt, WorkspaceRepositoryConflictError } from "../workspace-repository"
import { parseSourceRestore, sourceRestoreFailureMessage, sourceRestoreFailureRecord, WORKSPACE_SOURCE_RESTORE,
  type SourceRestoreFailure, type SourceRestoreFailureRecord } from "../workspace-source-checkpoint"
import { internetChanged } from "./internet"
import { SourceCheckpointReadError } from "./source-checkpoint"

const CONSTANTS = backend.readinessConstants()
const ONBOARDING_KEY = CONSTANTS.onboardingKey

type RuntimeContainer = NonNullable<DurableObjectState["container"]>
type OpenCodeClient = ReturnType<typeof makeClient>
type RepositoryBinding = ReturnType<typeof parseWorkspaceRepositoryBinding>
type ReadinessEnv = Partial<Pick<Env, "SETTINGS">> & Pick<Env,
  "PROVIDER_CHANNEL_MODES" | "CONTAINER_URL" | "CHECKPOINTS" | "CONVERSATION" | "VAULT_MASTER_KEY" |
  "ALLOW_PLAINTEXT_ARCHIVES" | "WORKSPACE_ID" | "TENANCY">

export interface ConversationReadinessOptions {
  storage: DurableObjectStorage
  store: ConversationStore
  runtime: ConversationRuntime
  images: ConversationImages
  checkpoints: ConversationCheckpoints
  leases: Pick<ConversationLease, "releaseAfterStop">
  identity: { id: string; key(): string | undefined }
  platform: { container(): RuntimeContainer | undefined; transportEnabled(): boolean }
  env(): ReadinessEnv
  configuration: {
    settings(): Promise<HarnessSettings>
    /** True when the runtime installs GitEgress, so /configure carries no real token. */
    gitProxyAvailable?(): boolean
  }
  activity: {
    pumping(): boolean
    onboardingOperations(): number
    upgradeResuming(): boolean
  }
  upgrade: {
    pending(): Promise<RuntimeUpgradePending | undefined>
    checkpoint(pending: RuntimeUpgradePending): Promise<{
      workspace: R2ObjectBody
      state: R2ObjectBody
      split: true
    }>
    proveSession(client: OpenCodeClient, sessionID: string): Promise<{ proof: { runtimeGeneration: string; contextDigest: string } }>
  }
  adoptLeaseIfNeeded(): Promise<void>
}

interface PrepareProgress {
  key: string
  state: ConversationState
  settings: HarnessSettings
  container: RuntimeContainer | undefined
  upgradePending: RuntimeUpgradePending | undefined
  repository: RepositoryBinding | undefined
  skipCredentials: boolean
  brokerToken: string | undefined
  versionChanged: boolean
  busy: boolean
  deferSettingsRestart: boolean
  providerSyncEligible: boolean
  providerSyncNeeded: boolean
  providerSyncAt: number | undefined
  restoreWorkspaceMs: number | undefined
  restoreStateMs: number | undefined
}

interface StartedRuntime {
  startedAt: number
  proof: {
    ok?: unknown
    accountingPolicy?: unknown
    opencodeGeneration?: unknown
    eventPersistence?: unknown
    timings?: unknown
    workspaceRepository?: unknown
  } | undefined
  generation: string
  eventPersistence: boolean
  runtimeChanged: boolean
}

function workspaceRestoreQuery(checkpoint: { split?: boolean; state?: unknown }, requiresSource: boolean): string {
  // Only the presence of the optional state archive affects the query; avoid
  // serialising R2 object bodies into the Blood boundary.
  return backend.readinessWorkspaceRestoreQuery({
    checkpoint: { split: checkpoint.split, state: Boolean(checkpoint.state) }, requiresSource,
  })
}

/** Only an explicit no-proxy runtime keeps the real token in /configure. */
export function configureGithubToken(skipCredentials: boolean, proxyAvailable: boolean, token: string | undefined): string | undefined {
  return skipCredentials || proxyAvailable ? undefined : token
}

function sourceRestoreTransportCode(error: unknown): "timeout" | "network" {
  const isError = error instanceof Error
  const code = backend.readinessSourceRestoreTransportCode({ isError, name: isError ? error.name : null })
  return code === "timeout" ? "timeout" : "network"
}

/** Container configuration, archive restore, accounting proof, and onboarding sync. */
export class ConversationReadiness {
  readonly startup = new StartupContext()
  private providerSyncAt?: number

  constructor(private readonly options: ConversationReadinessOptions) {}

  resetProviderSync(): void {
    this.providerSyncAt = undefined
  }

  /**
   * Stow owns regular files and cannot carry a symlink. Reconcile the Git-owned
   * entries from the source checkpoint after the Stow side is restored; a newer
   * or older checkout HEAD is reported, never overwritten.
   */
  private async blockSourceRestore(reason: SourceRestoreFailure,
    detail: Pick<SourceRestoreFailureRecord, "code" | "base" | "head"> = {}): Promise<never> {
    this.options.runtime.pauseServer()
    const failure = sourceRestoreFailureRecord(reason, detail)
    await this.options.store.patch({ sourceRestoreFailure: failure })
    throw new Error(sourceRestoreFailureMessage(failure))
  }

  private async blockSourceFailure(plan: {
    reason: string
    detail: unknown
    log: Record<string, unknown>
  }): Promise<never> {
    logEvent("checkpoint.source.restore", plan.log)
    return this.blockSourceRestore(plan.reason as SourceRestoreFailure,
      plan.detail as Pick<SourceRestoreFailureRecord, "code" | "base" | "head">)
  }

  private async requestSourceRestore(control: ContainerPort, bytes: Uint8Array<ArrayBuffer>, startedAt: number): Promise<Response> {
    try {
      return await control.fetch("http://container" + WORKSPACE_SOURCE_RESTORE, {
        method: "POST", body: bytes, headers: { "content-type": "application/octet-stream" },
        signal: AbortSignal.timeout(CONSTANTS.sourceRestoreTimeoutMs),
      })
    } catch (error) {
      const code = sourceRestoreTransportCode(error)
      return this.blockSourceFailure(backend.readinessSourceFailurePlan({
        phase: "transport", transportCode: code, durationMs: Date.now() - startedAt,
      }))
    }
  }

  private async reconcileSourceEntries(control: ContainerPort, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
    const startedAt = Date.now()
    const reconciled = await this.requestSourceRestore(control, bytes, startedAt)
    if (!reconciled.ok) {
      await reconciled.body?.cancel().catch(() => {})
      return this.blockSourceFailure(backend.readinessSourceFailurePlan({
        phase: "http", status: reconciled.status, durationMs: Date.now() - startedAt,
      }))
    }
    const proof = await reconciled.json().then(parseSourceRestore).catch(() => undefined)
    if (!proof) {
      return this.blockSourceFailure(backend.readinessSourceFailurePlan({
        phase: "invalid_proof", durationMs: Date.now() - startedAt,
      }))
    }
    const plan = backend.readinessSourceReconcileResultPlan({
      proof, status: reconciled.status, durationMs: Date.now() - startedAt,
    })
    if (plan.block) return this.blockSourceFailure(plan)
    logEvent("checkpoint.source.restore", plan.log)
    await this.options.store.patch(plan.clearPatch as Partial<ConversationState>)
  }

  private async restoreWorkspaceArchive(control: ContainerPort, archive: ArchiveObject, query: string): Promise<number> {
    const workspace = await this.options.checkpoints.decryptBody(archive.body, archive.customMetadata?.encrypted === "1", archive.customMetadata)
    const startedAt = Date.now()
    const restored = await control.fetch("http://container/restore" + query, {
      method: "POST", body: workspace, signal: AbortSignal.timeout(CONSTANTS.workspaceRestoreTimeoutMs),
    })
    const durationMs = Date.now() - startedAt
    if (!restored.ok) {
      const failure = backend.readinessRestoreFailurePlan({ part: "workspace", status: restored.status })
      logEvent("checkpoint.restore.failed", failure.log)
      throw new Error(failure.message)
    }
    const proof = await restored.json().catch(() => undefined) as { timings?: Record<string, number> } | undefined
    logEvent("checkpoint.restore", backend.readinessRestoreSuccessLog({
      part: "workspace", durationMs, proof: proof ?? null,
    }))
    return durationMs
  }

  private async restoreSourceAndWorkspace(control: ContainerPort, checkpoint: NonNullable<Awaited<ReturnType<ConversationCheckpoints["latest"]>>>): Promise<number> {
    const source = await this.options.checkpoints.source.restorable().catch((error: unknown) => {
      const code = backend.readinessSourceCheckpointFailureCode({
        isReadError: error instanceof SourceCheckpointReadError,
        code: error instanceof SourceCheckpointReadError ? error.code : null,
      })
      return this.blockSourceRestore("unavailable", { code: code as SourceRestoreFailureRecord["code"] })
    })
    const workspaceQuery = workspaceRestoreQuery(checkpoint, source !== null)
    const restoreWorkspaceMs = await this.restoreWorkspaceArchive(control, checkpoint.workspace, workspaceQuery)
    if (source) await this.reconcileSourceEntries(control, source.bytes)
    return restoreWorkspaceMs
  }

  private async restoreStateArchive(control: ContainerPort, state: ArchiveObject | null): Promise<number | undefined> {
    if (!state) return undefined
    const stateArchive = await this.options.checkpoints.decryptBody(
      state.body, state.customMetadata?.encrypted === "1", state.customMetadata,
    )
    const stateStartedAt = Date.now()
    const restoredState = await control.fetch("http://container/restore?part=state", {
      method: "POST", body: stateArchive, signal: AbortSignal.timeout(CONSTANTS.stateRestoreTimeoutMs),
    })
    const restoreStateMs = Date.now() - stateStartedAt
    if (!restoredState.ok) {
      const failure = backend.readinessRestoreFailurePlan({ part: "state", status: restoredState.status })
      logEvent("checkpoint.restore.failed", failure.log)
      throw new Error(failure.message)
    }
    const stateProof = await restoredState.json().catch(() => undefined) as
      { timings?: Record<string, number> } | undefined
    logEvent("checkpoint.restore", backend.readinessRestoreSuccessLog({
      part: "state", durationMs: restoreStateMs, proof: stateProof ?? null,
    }))
    return restoreStateMs
  }

  private async restoreIfCold(control: ContainerPort, status: { initialized?: boolean }, progress: PrepareProgress): Promise<void> {
    const fetchPlan = backend.readinessRestoreFetchPlan({
      initialized: status.initialized ?? null, upgradePendingPresent: Boolean(progress.upgradePending),
    })
    if (!fetchPlan.fetch) return
    const checkpoint = fetchPlan.source === "upgrade" && progress.upgradePending
      ? await this.options.upgrade.checkpoint(progress.upgradePending)
      : await this.options.checkpoints.latest()
    this.checkIsolation(progress.brokerToken, checkpoint)
    const branch = backend.readinessRestoreBranchPlan({
      checkpointPresent: Boolean(checkpoint),
      upgradePendingPresent: Boolean(progress.upgradePending),
      skipCredentials: progress.skipCredentials,
    })
    if (!branch.restore || !checkpoint) {
      if (branch.seed) await this.seedAccountState(control, progress.key)
      return
    }
    progress.restoreWorkspaceMs = await this.restoreSourceAndWorkspace(control, checkpoint)
    progress.restoreStateMs = await this.restoreStateArchive(control, checkpoint.state)
    await this.options.store.patch(branch.clearFingerprints as Partial<ConversationState>)
  }

  private async seedAccountState(control: ContainerPort, key: string): Promise<void> {
    // A fresh conversation inherits the account provider credentials. A
    // namespaced agent never falls back to the legacy global account seed.
    const env = this.options.env()
    const seed = await env.CHECKPOINTS.get(accountStateKey(seedAgent(this.options.env(), key)))
    const encrypted = seed?.customMetadata?.encrypted
    const bodyPlan = backend.readinessSeedBodyPlan({
      seedPresent: Boolean(seed), bodyPresent: Boolean(seed?.body),
      encrypted: encrypted === undefined ? null : encrypted,
    })
    if (!bodyPlan.process || !seed?.body) return
    const body = bodyPlan.decrypt
      ? await this.options.checkpoints.decryptBody(seed.body, true, seed.customMetadata)
      : seed.body
    const seeded = await control.fetch("http://container/seed-state", {
      method: "POST", body, signal: AbortSignal.timeout(CONSTANTS.seedTimeoutMs),
    })
    const seedResult = backend.readinessSeedFailurePlan({ ok: seeded.ok, status: seeded.status })
    if (seedResult.log) logEvent("account.seed.failed", seedResult.log)
  }

  private async renewAccount(key: string, settings: HarnessSettings) {
    const agent = parseConversationKey(key)
    const expires = settings.onboarding.providerExpiresAt
    const agentPresent = Boolean(agent)
    const expiresPresent = Boolean(expires)
    const plan = backend.readinessAccountRenewPlan({
      agentPresent, expiresPresent,
      expires: expiresPresent && expires !== undefined ? expires : null,
      now: agentPresent && expiresPresent ? Date.now() : null,
      refreshMargin, isProviderAccount: isProviderAccount(key),
    })
    if (!plan.refresh || !agent || !expires) return settings
    return this.refreshAccount(agent, settings, expires)
  }

  private async refreshAccount(agent: NonNullable<ReturnType<typeof parseConversationKey>>,
    settings: HarnessSettings, expires: number) {
    const account = providerAccountKey(agent)
    const response = await this.options.env().CONVERSATION.getByName(account).fetch("https://conversation/agent-providers", {
      method: "POST", headers: { "x-conversation-key": account }, body: JSON.stringify({ operation: "refresh" }),
    })
    const gate = backend.readinessAccountRefreshGate({ ok: response.ok })
    if (gate.error) throw new Error(gate.error)
    const { revision } = await response.json<{ revision: number }>()
    const result = backend.readinessAccountRefreshResult({
      expires, now: Date.now(),
      revisionPresent: revision !== undefined, revision: revision === undefined ? null : revision,
      settingsRevisionPresent: settings.onboarding.providerRevision !== undefined,
      settingsRevision: settings.onboarding.providerRevision ?? null,
    })
    if (result.clearProviderSync) this.providerSyncAt = undefined
    return result.reloadSettings ? this.options.configuration.settings() : settings
  }

  private async providerSettings(key: string) {
    if (isBrokerTurn(key)) return this.isolatedSettings(key)
    const account = isProviderAccount(key)
    const agent = parseConversationKey(key)
    const defaults = await this.renewAccount(key, await this.options.configuration.settings())
    const plan = backend.readinessProviderSettingsPlan<HarnessSettings>({
      account, agentPresent: Boolean(agent), defaults,
    })
    const containerUrlPresent = plan.needsIsolatedContainer && Boolean(this.options.env().CONTAINER_URL)
    const gate = backend.readinessProviderContainerGate({
      needed: plan.needsIsolatedContainer, containerUrlPresent,
    })
    if (gate.error) throw new Error(gate.error)
    return {
      skipCredentials: plan.skipCredentials, settings: plan.settings,
      providerSyncAt: plan.providerSyncAt, brokerToken: undefined,
    }
  }

  private async isolatedSettings(key: string) {
    const env = this.options.env()
    const settings = await this.options.configuration.settings()
    const eligible = eligibleBroker(env, settings)
    const gate = backend.readinessIsolatedSettingsGate({
      eligible, transportEnabled: eligible ? this.options.platform.transportEnabled() : false,
    })
    if (gate.error) throw new Error(gate.error)
    const proof = await brokerAccess(env, key)
    const result = backend.readinessIsolatedSettingsResult<HarnessSettings>({
      settings, brokerModel,
      proofRevisionPresent: proof.revision !== undefined, proofRevision: proof.revision === undefined ? null : proof.revision,
      settingsRevisionPresent: settings.onboarding.providerRevision !== undefined,
      settingsRevision: settings.onboarding.providerRevision ?? null,
      brokerToken: proof.token === undefined ? null : proof.token,
    })
    if (result.error) throw new Error(result.error)
    return {
      skipCredentials: result.skipCredentials, settings: result.settings,
      providerSyncAt: result.providerSyncAt, brokerToken: result.brokerToken,
    }
  }

  private async checkConfiguration(configured: Response, brokerToken: string | undefined, bound: boolean) {
    const gate = backend.readinessConfigurationGate({
      ok: configured.ok, bound, brokerTokenPresent: Boolean(brokerToken),
    })
    if (gate.action === "conflict") throw await repositoryConflictFrom(configured)
    if (gate.action === "error") {
      if (gate.cancelBody) await configured.body?.cancel().catch(() => {})
      throw new Error(gate.error)
    }
    if (gate.action === "checkBroker") {
      const broker = (await configured.json<{ broker?: unknown }>()).broker
      const brokerGate = backend.readinessConfigurationBrokerGate({ broker: broker === undefined ? null : broker })
      if (brokerGate.error) throw new Error(brokerGate.error)
    }
  }

  private checkIsolation(token: string | undefined, conflict: unknown) {
    const gate = backend.readinessIsolationGate({
      tokenPresent: Boolean(token), conflictPresent: Boolean(conflict),
    })
    if (gate.error) throw new Error(gate.error)
  }

  private async syncProviders(opencode: OpenCodeClient, key: string, providerSyncAt: number) {
    const agent = parseConversationKey(key)
    const plan = backend.readinessProviderSyncPlan({ agentPresent: Boolean(agent) })
    if (plan.mode === "agent" && agent) {
      try {
        const env = this.options.env()
        const settingsGate = backend.readinessProviderSyncSettingsGate({ settingsAvailable: Boolean(env.SETTINGS) })
        if (!env.SETTINGS) throw new Error(settingsGate.error)
        const store = new AgentProviderStore(env.SETTINGS.getByName(agentSettingsName(agent)), agent, env.VAULT_MASTER_KEY)
        const snapshot = await store.load()
        const revisionGate = backend.readinessProviderSyncRevisionGate({
          revisionPresent: snapshot.revision !== undefined,
          revision: snapshot.revision === undefined ? null : snapshot.revision,
          expectedPresent: providerSyncAt !== undefined,
          expected: providerSyncAt === undefined ? null : providerSyncAt,
        })
        if (revisionGate.error) throw new Error(revisionGate.error)
        await reconcileProviders(opencode, snapshot)
      } catch { throw new Error(backend.readinessProviderSyncFailure()) }
    } else await this.syncOnboardingCredentials(opencode)
  }

  private async prepareContainer() {
    const upgradePending = await this.options.upgrade.pending()
    const gate = backend.readinessPrepareContainerGate({
      pendingPresent: Boolean(upgradePending),
      resuming: this.options.activity.upgradeResuming(),
      pendingConversationID: upgradePending ? upgradePending.conversationID : null,
      identityID: this.options.identity.id,
    })
    if (gate.error) throw new Error(gate.error)
    const container = this.options.platform.container()
    if (container?.running) this.options.runtime.applyInactivity(container)
    await this.options.images.loadContainerImageVariant(container)
    await this.options.adoptLeaseIfNeeded()
    const imageGate = backend.readinessPrepareImageGate({
      pendingPresent: Boolean(upgradePending),
      image: container?.images?.evented === undefined ? null : container.images.evented,
      targetImage: upgradePending ? upgradePending.targetImage : null,
    })
    if (imageGate.error) throw new Error(imageGate.error)
    return { container, upgradePending }
  }

  private busy(key: string, state: ConversationState, networkChanged: boolean) {
    const pumping = this.options.activity.pumping()
    const onboardingOperations = pumping || key !== ONBOARDING_KEY ? 0 : this.options.activity.onboardingOperations()
    return backend.readinessBusy({ key, state, networkChanged, pumping, onboardingOperations })
  }

  private async changes(key: string, settings: HarnessSettings, state: ConversationState, upgrading: boolean) {
    const changed = await internetChanged(key, settings, this.options.platform)
    const plan = backend.readinessChangesPlan({
      key, state, changed, upgrading,
      pumping: false, onboardingOperations: 0,
      stateSettingsVersionPresent: state.settingsVersion !== undefined,
      stateSettingsVersion: state.settingsVersion === undefined ? null : state.settingsVersion,
      settingsVersion: settings.version,
      isProviderAccount: isProviderAccount(key),
    })
    if (plan.error) throw new Error(plan.error)
    this.startup.observe(key, settings, state, plan.observeUnchanged)
    return { busy: this.busy(key, state, changed), versionChanged: plan.versionChanged }
  }

  private repositoryConflict(): WorkspaceRepositoryConflictError {
    this.options.runtime.pauseServer()
    return new WorkspaceRepositoryConflictError()
  }

  private identityKey(): string {
    const identity = backend.readinessIdentityGate({ key: this.options.identity.key() ?? null })
    if (!identity.ok) throw new Error(identity.error)
    return identity.key
  }

  private parseRepository(state: ConversationState): RepositoryBinding | undefined {
    try {
      if (state.workspaceRepository === undefined) return undefined
      return parseWorkspaceRepositoryBinding(state.workspaceRepository)
    } catch { throw this.repositoryConflict() }
  }

  private assertContainerBound(container: RuntimeContainer | undefined): void {
    const containerPresent = Boolean(container)
    const containerUrlPresent = containerPresent ? false : Boolean(this.options.env().CONTAINER_URL)
    const transportEnabled = containerPresent || containerUrlPresent ? false : this.options.platform.transportEnabled()
    const gate = backend.readinessContainerBoundGate({ containerPresent, containerUrlPresent, transportEnabled })
    if (gate.error) throw new Error(gate.error)
  }

  private settingsRestartPlan(progress: PrepareProgress) {
    return backend.readinessSettingsRestartPlan({
      containerPresent: Boolean(progress.container),
      versionChanged: progress.versionChanged,
      containerRunning: Boolean(progress.container?.running),
      busy: progress.busy,
      upgradePendingPresent: Boolean(progress.upgradePending),
      runtimeReady: this.options.runtime.ready,
      apiPortPresent: Boolean(this.options.runtime.apiPort),
      generationPresent: Boolean(this.options.runtime.generation),
      repository: progress.repository ?? null,
    })
  }

  private async restartContainer(): Promise<void> {
    const saved = await this.options.checkpoints.captureOwned()
    if (!saved) throw new Error(backend.readinessSettingsRestartError({ step: "capture" }))
    if (!(await this.options.runtime.stop())) {
      throw new Error(backend.readinessSettingsRestartError({ step: "stop" }))
    }
    if (!(await this.options.leases.releaseAfterStop())) {
      throw new Error(backend.readinessSettingsRestartError({ step: "lease" }))
    }
    await this.options.images.clearSnapshot()
  }

  private fastPathPort(progress: PrepareProgress): ContainerPort | undefined {
    const fast = backend.readinessFastPathGate({
      upgradePendingPresent: Boolean(progress.upgradePending),
      runtimeReady: this.options.runtime.ready,
      apiPortPresent: Boolean(this.options.runtime.apiPort),
      generationPresent: Boolean(this.options.runtime.generation),
      containerPresent: Boolean(progress.container),
      containerRunning: Boolean(progress.container?.running),
      versionChanged: progress.versionChanged,
      providerSyncNeeded: progress.providerSyncNeeded,
      busy: progress.busy,
      repository: progress.repository ?? null,
    })
    return fast ? this.options.runtime.apiPort : undefined
  }

  private async assertRunningInternet(progress: PrepareProgress): Promise<void> {
    if (progress.deferSettingsRestart) return
    const changed = await internetChanged(progress.key, progress.settings, this.options.platform)
    const gate = backend.readinessRunningInternetGate({ changed })
    if (gate.error) throw new Error(gate.error)
  }

  private async initializedStatus(control: ContainerPort): Promise<{ initialized?: boolean }> {
    return await (await control.fetch("http://container/status", {
      signal: AbortSignal.timeout(CONSTANTS.statusTimeoutMs),
    })).json() as { initialized?: boolean }
  }

  private async configureContainer(control: ContainerPort, status: { initialized?: boolean }, progress: PrepareProgress): Promise<void> {
    const plan = backend.readinessConfigurePlan({
      upgradePendingPresent: Boolean(progress.upgradePending),
      initialized: status.initialized ?? null,
      versionChanged: progress.versionChanged,
      deferSettingsRestart: progress.deferSettingsRestart,
      repository: progress.repository ?? null,
      busy: progress.busy,
    })
    if (!plan.configure) return
    // Git credentials stay behind the scoped GitEgress grant.
    const body = backend.readinessConfigureBody({
      brokerToken: progress.brokerToken === undefined ? null : progress.brokerToken,
      settings: progress.settings, repository: progress.repository ?? null,
      bindingOnly: plan.bindingOnly,
      githubToken: null,
    })
    const configured = await control.fetch("http://container/configure", {
      method: "POST",
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(CONSTANTS.configureTimeoutMs),
    })
    await this.checkConfiguration(configured, progress.brokerToken, Boolean(progress.repository))
  }

  private async startContainer(control: ContainerPort, progress: PrepareProgress): Promise<StartedRuntime> {
    const startedAt = Date.now()
    const started = await control.fetch("http://container/start", {
      method: "POST", signal: AbortSignal.timeout(CONSTANTS.containerStartTimeoutMs),
    })
    if (!started.ok) {
      const failure = backend.readinessStartFailurePlan({ ok: started.ok, repository: progress.repository ?? null })
      if (failure.action === "conflict") throw await repositoryConflictFrom(started)
      if (failure.action === "error") {
        throw new Error(backend.readinessContainerStartError({ text: await started.text() }))
      }
    }
    const proof = await started.json().catch(() => undefined) as StartedRuntime["proof"]
    const proofPlan = this.startProofPlan(proof, progress)
    const generation = proofPlan.generation
    if (progress.repository) await this.acknowledgeRepository(proof)
    return {
      startedAt, proof, generation, eventPersistence: proofPlan.eventPersistence,
      runtimeChanged: proofPlan.runtimeChanged,
    }
  }

  private startProofInput(proof: StartedRuntime["proof"], progress: PrepareProgress) {
    const configuredEvented = progress.container?.images?.evented
    return {
      repository: progress.repository ?? null, proof: proof ?? null,
      accountingPolicyId: ACCOUNTING_POLICY_ID,
      imageVariant: this.options.runtime.imageVariant ?? null,
      conversationID: this.options.identity.id,
      configuredEventedImagePresent: configuredEvented !== undefined,
      configuredEventedImage: configuredEvented ?? null,
      currentGeneration: this.options.runtime.generation ?? null,
    }
  }

  private enforceStartProof(plan: ReturnType<typeof backend.readinessStartProofPlan>): void {
    if (plan.action === "conflict") throw this.repositoryConflict()
    if (plan.action !== "error") return
    if (plan.missingEventPersistence && plan.log) {
      logEvent("container.proof.missing_event_persistence", plan.log)
    }
    throw new AccountingPolicyError(plan.error)
  }

  private startProofPlan(proof: StartedRuntime["proof"], progress: PrepareProgress) {
    const plan = backend.readinessStartProofPlan(this.startProofInput(proof, progress))
    this.enforceStartProof(plan)
    return plan
  }

  private async acknowledgeRepository(proof: StartedRuntime["proof"]): Promise<void> {
    try {
      const receipt = parseWorkspaceRepositoryReceipt(proof?.workspaceRepository)
      if (!(await this.options.store.acknowledgeWorkspaceRepository(receipt))) throw this.repositoryConflict()
    } catch { throw this.repositoryConflict() }
  }

  private async connectRuntime(progress: PrepareProgress, started: StartedRuntime):
    Promise<{ port: ContainerPort; opencode: OpenCodeClient }> {
    // Verify effective OpenCode config before allowing any provider request.
    const port = await this.options.runtime.port(CONSTANTS.opencodePort)
    const opencode = makeClient(portFetch(port))
    await verifyAccountingPolicy(opencode)
    if (progress.upgradePending) await this.verifyUpgradedRuntime(opencode, progress, started)
    return { port, opencode }
  }

  private async verifyUpgradedRuntime(opencode: OpenCodeClient, progress: PrepareProgress, started: StartedRuntime): Promise<void> {
    const upgradePending = progress.upgradePending
    if (!upgradePending) return
    const targetImage = this.options.platform.container()?.images?.evented
    const imageGate = backend.readinessUpgradeImageGate({
      targetImage: targetImage === undefined ? null : targetImage,
      pendingTargetImage: upgradePending.targetImage,
      imageVariant: this.options.runtime.imageVariant === undefined ? null : this.options.runtime.imageVariant,
    })
    if (imageGate.error || !targetImage) throw new Error(imageGate.error)
    const restoredQuiescence = await this.options.upgrade.proveSession(opencode, upgradePending.sessionID)
    const quiescenceGate = backend.readinessUpgradeQuiescenceGate({
      runtimeGeneration: restoredQuiescence.proof.runtimeGeneration,
      contextDigest: restoredQuiescence.proof.contextDigest,
      proofGeneration: started.generation,
      pendingContextDigest: upgradePending.contextDigest,
    })
    if (quiescenceGate.error) throw new Error(quiescenceGate.error)
    const completion = await verifyRestoredRuntimeUpgrade({
      pending: upgradePending,
      client: opencode.session,
      actualTargetImage: targetImage,
      eventPersistence: started.eventPersistence,
      currentGeneration: started.generation,
    })
    await this.options.storage.transaction(async (txn) => {
      const current = parseRuntimeUpgradePending(await txn.get(CONSTANTS.runtimeUpgradePendingKey))
      const txPlan = backend.readinessUpgradeTransactionPlan({
        currentPlanID: current.planID, expectedPlanID: upgradePending.planID,
        currentConversationID: current.conversationID, conversationID: this.options.identity.id,
      })
      if (txPlan.error) throw new Error(txPlan.error)
      await txn.put(CONSTANTS.runtimeUpgradeCompletionKey, completion)
      await txn.delete(CONSTANTS.runtimeUpgradePendingKey)
    })
  }

  private async finishPrepare(port: ContainerPort, opencode: OpenCodeClient, progress: PrepareProgress, started: StartedRuntime): Promise<void> {
    const syncAfter = backend.readinessProviderSyncAfterStart({
      eligible: progress.providerSyncEligible,
      providerSyncAt: progress.providerSyncAt === undefined ? null : progress.providerSyncAt,
      busy: progress.busy, runtimeChanged: started.runtimeChanged, needed: progress.providerSyncNeeded,
    })
    if (syncAfter.clearStored) this.providerSyncAt = undefined
    if (syncAfter.syncNow && progress.providerSyncAt) {
      await this.syncProviders(opencode, progress.key, progress.providerSyncAt)
      this.providerSyncAt = progress.providerSyncAt
    }
    await this.options.store.increment("containerStarts")
    const settingsPatch = backend.readinessSettingsVersionPatch({
      upgradePendingPresent: Boolean(progress.upgradePending),
      stateSettingsVersionPresent: progress.state.settingsVersion !== undefined,
      stateSettingsVersion: progress.state.settingsVersion === undefined ? null : progress.state.settingsVersion,
      settingsVersion: progress.settings.version, deferSettingsRestart: progress.deferSettingsRestart,
    })
    if (settingsPatch.patch) await this.options.store.patch({ settingsVersion: progress.settings.version })
    logEvent("container.ready", backend.readinessContainerReadyLog({
      durationMs: Date.now() - started.startedAt,
      restoreWorkspaceMs: progress.restoreWorkspaceMs === undefined ? null : progress.restoreWorkspaceMs,
      restoreStateMs: progress.restoreStateMs === undefined ? null : progress.restoreStateMs,
      proof: started.proof ?? null,
    }))
    this.options.runtime.markVerified(port, started.generation, started.eventPersistence)
  }

  async prepare(): Promise<ContainerPort> {
    const key = this.identityKey()
    const { container, upgradePending } = await this.prepareContainer()
    const [{ skipCredentials, settings, providerSyncAt, brokerToken }, state] = await Promise.all([this.providerSettings(key), this.options.store.get()])
    this.checkIsolation(brokerToken, state.workspaceRepository ?? upgradePending)
    const repository = this.parseRepository(state)
    this.assertContainerBound(container)
    const { versionChanged, busy } = await this.changes(key, settings, state, Boolean(upgradePending))
    const syncSetup = backend.readinessProviderSyncSetup({
      providerSyncAt: providerSyncAt === undefined ? null : providerSyncAt,
      key, skipCredentials,
      previous: this.providerSyncAt === undefined ? null : this.providerSyncAt,
    })
    if (syncSetup.clearStored) this.providerSyncAt = undefined
    const progress: PrepareProgress = {
      key, state, settings, container, upgradePending, repository, skipCredentials, brokerToken,
      versionChanged, busy, deferSettingsRestart: false,
      providerSyncEligible: syncSetup.eligible, providerSyncNeeded: syncSetup.needed, providerSyncAt,
      restoreWorkspaceMs: undefined, restoreStateMs: undefined,
    }
    // A settings change is applied between runs: destroying mid-run loses the turn.
    const restart = this.settingsRestartPlan(progress)
    progress.deferSettingsRestart = restart.defer
    const earlyPort = this.options.runtime.apiPort
    if (restart.action === "returnApiPort" && earlyPort) return earlyPort
    if (restart.action === "restart") await this.restartContainer()
    // Fast path: this instance already verified the container for this spec.
    const fastPort = this.fastPathPort(progress)
    if (fastPort) return fastPort
    const control = await this.options.runtime.port(CONSTANTS.controlPort)
    await this.assertRunningInternet(progress)
    const status = await this.initializedStatus(control)
    await this.restoreIfCold(control, status, progress)
    // Configure after restore: /restore replaces /workspace, including the config.
    // A warm container on the same spec already has its config.
    await this.configureContainer(control, status, progress)
    const started = await this.startContainer(control, progress)
    const { port, opencode } = await this.connectRuntime(progress, started)
    await this.finishPrepare(port, opencode, progress, started)
    return port
  }

  private async syncOnboardingCredentials(target: OpenCodeClient): Promise<void> {
    try {
      const sourceResponse = await this.options.env().CONVERSATION.getByName(ONBOARDING_KEY).fetch(
        "https://conversation/provider-credentials",
        { headers: { "x-conversation-key": ONBOARDING_KEY } },
      )
      if (!sourceResponse.ok) {
        const gate = backend.readinessProviderSetupSourceGate({ sourceOk: false, source: null })
        throw new Error(gate.error)
      }
      const source = await sourceResponse.json() as unknown
      const sourceGate = backend.readinessProviderSetupSourceGate({
        sourceOk: true, source: source === undefined ? null : source,
      })
      if (!sourceGate.ok) throw new Error(sourceGate.error)
      const credentials = source as CredentialEntry[]
      const local = await target.credential.list()
      const plan = backend.readinessProviderSetupCreatePlan<Parameters<OpenCodeClient["credential"]["create"]>[0]>({
        source: credentials, local,
      })
      if (!plan.ok) throw new Error(plan.error)
      for (const credential of plan.creates) await target.credential.create(credential)
    } catch {
      throw new Error(backend.readinessProviderSetupFailure())
    }
  }
}
