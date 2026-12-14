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
  type SourceRestoreFailure, type SourceRestoreFailureRecord, type SourceRestoreResult } from "../workspace-source-checkpoint"
import { internetChanged } from "./internet"
import { SourceCheckpointReadError } from "./source-checkpoint"

const OPENCODE_PORT = 4000
const CONTROL_PORT = 4001
const ONBOARDING_KEY = "onboarding"
/** Bound-repo start/restore includes clone/copy/extract of the base tree;
 * large repositories legitimately take minutes. Ceilings only. */
const CONTAINER_START_TIMEOUT_MS = 1_500_000
const WORKSPACE_RESTORE_TIMEOUT_MS = 600_000

/**
 * Every control-server build that can return `accountingPolicy` also reports
 * `eventPersistence` on a successful start, so a missing field means the
 * container that answered is not running the expected control server: a stale
 * or hand-built evented image, or a mismatched endpoint. Report which image was
 * configured and which fields did arrive, then keep the accounting refusal.
 */
function missingEventPersistence(
  conversationID: string,
  proof: Record<string, unknown> | undefined,
  container: RuntimeContainer | undefined,
): AccountingPolicyError {
  logEvent("container.proof.missing_event_persistence", {
    conversationID,
    proofFields: Object.keys(proof ?? {}).sort(),
    configuredEventedImage: container?.images?.evented,
  })
  return new AccountingPolicyError("evented canary runtime did not confirm persistent events")
}

type RuntimeContainer = NonNullable<DurableObjectState["container"]>
type OpenCodeClient = ReturnType<typeof makeClient>
type ReadinessEnv = Partial<Pick<Env, "SETTINGS">> & Pick<Env,
  "PROVIDER_CHANNEL_MODES" | "CONTAINER_URL" | "CHECKPOINTS" | "CONVERSATION" | "VAULT_MASTER_KEY" |
  "ALLOW_PLAINTEXT_ARCHIVES" | "WORKSPACE_ID" | "TENANCY" | "TENANCY_MODE">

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
    githubToken(): Promise<string | undefined>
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

function workspaceRestoreQuery(checkpoint: { split?: boolean; state?: unknown }, requiresSource: boolean): string {
  // For a workspace-only archive with required source, /start finalizes the
  // restore after reconciliation. A failed attempt must leave /status cold.
  if (requiresSource) return "?part=workspace"
  if (!checkpoint.split) return ""
  return "?part=workspace" + (checkpoint.state ? "" : "&final=1")
}

/** Only an explicit no-proxy runtime keeps the real token in /configure. */
export function configureGithubToken(skipCredentials: boolean, proxyAvailable: boolean, token: string | undefined): string | undefined {
  return skipCredentials || proxyAvailable ? undefined : token
}

function sourceRestoreTransportCode(error: unknown): "timeout" | "network" {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError") ? "timeout" : "network"
}

function sourceRestoreFailureDetail(proof: SourceRestoreResult): Pick<SourceRestoreFailureRecord, "code" | "base" | "head"> {
  return {
    ...(proof.base === undefined ? {} : { base: proof.base }),
    ...(proof.head === undefined ? {} : { head: proof.head }),
    ...(proof.code === undefined ? {} : { code: proof.code }),
  }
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

  private async requestSourceRestore(control: ContainerPort, bytes: Uint8Array<ArrayBuffer>, startedAt: number): Promise<Response> {
    try {
      return await control.fetch("http://container" + WORKSPACE_SOURCE_RESTORE, {
        method: "POST", body: bytes, headers: { "content-type": "application/octet-stream" },
        signal: AbortSignal.timeout(30_000),
      })
    } catch (error) {
      const code = sourceRestoreTransportCode(error)
      logEvent("checkpoint.source.restore", { durationMs: Date.now() - startedAt, status: "unavailable", code })
      return this.blockSourceRestore("unavailable", { code })
    }
  }

  private async reconcileSourceEntries(control: ContainerPort, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
    const startedAt = Date.now()
    const reconciled = await this.requestSourceRestore(control, bytes, startedAt)
    if (!reconciled.ok) {
      await reconciled.body?.cancel().catch(() => {})
      logEvent("checkpoint.source.restore", {
        durationMs: Date.now() - startedAt, status: reconciled.status === 409 ? "conflict" : "unavailable", code: reconciled.status,
      })
      return this.blockSourceRestore(reconciled.status === 409 ? "conflict" : "unavailable", { code: reconciled.status })
    }
    const proof = await reconciled.json().then(parseSourceRestore).catch(() => undefined)
    if (!proof) {
      logEvent("checkpoint.source.restore", { durationMs: Date.now() - startedAt, status: "unavailable", code: "invalid_proof" })
      return this.blockSourceRestore("unavailable", { code: "invalid_proof" })
    }
    logEvent("checkpoint.source.restore", { ...proof, durationMs: Date.now() - startedAt, code: reconciled.status })
    if (proof.status === "skipped") return this.blockSourceRestore("head_mismatch", sourceRestoreFailureDetail(proof))
    await this.options.store.patch({ sourceRestoreFailure: undefined })
  }

  private async restoreWorkspaceArchive(control: ContainerPort, archive: R2ObjectBody, query: string): Promise<number> {
    const workspace = await this.options.checkpoints.decryptBody(archive.body, archive.customMetadata?.encrypted === "1", archive.customMetadata)
    const startedAt = Date.now()
    const restored = await control.fetch("http://container/restore" + query, {
      method: "POST", body: workspace, signal: AbortSignal.timeout(WORKSPACE_RESTORE_TIMEOUT_MS),
    })
    const durationMs = Date.now() - startedAt
    if (!restored.ok) {
      logEvent("checkpoint.restore.failed", { part: "workspace", status: restored.status })
      throw new Error("workspace restore failed: " + restored.status)
    }
    const proof = await restored.json().catch(() => undefined) as { timings?: Record<string, number> } | undefined
    logEvent("checkpoint.restore", { part: "workspace", durationMs, ...(proof?.timings ? { timings: proof.timings } : {}) })
    return durationMs
  }

  private async renewAccount(key: string, settings: HarnessSettings) {
    const agent = parseConversationKey(key)
    const expires = settings.onboarding.providerExpiresAt
    if (!agent || !expires || expires > Date.now() + refreshMargin || isProviderAccount(key)) return settings
    const account = providerAccountKey(agent)
    const response = await this.options.env().CONVERSATION.getByName(account).fetch("https://conversation/agent-providers", {
      method: "POST", headers: { "x-conversation-key": account }, body: JSON.stringify({ operation: "refresh" }),
    })
    if (!response.ok) throw new Error("Account refresh unavailable")
    const { revision } = await response.json<{ revision: number }>()
    if (expires <= Date.now()) this.providerSyncAt = undefined
    return revision === settings.onboarding.providerRevision ? settings : this.options.configuration.settings()
  }

  private async providerSettings(key: string) {
    if (isBrokerTurn(key)) return this.isolatedSettings(key)
    const account = isProviderAccount(key)
    const agent = parseConversationKey(key)
    const defaults = await this.renewAccount(key, await this.options.configuration.settings())
    const settings = account ? { ...defaults, workspaceRepo: "", version: 1 } : defaults
    const providerSyncAt = agent ? settings.onboarding.providerRevision : settings.onboarding.opencodeConnectedAt
    if ((account || (agent && providerSyncAt)) && this.options.env().CONTAINER_URL) throw new Error("agent providers need an isolated container")
    return { skipCredentials: account, settings, providerSyncAt, brokerToken: undefined }
  }

  private async isolatedSettings(key: string) {
    const env = this.options.env()
    const settings = await this.options.configuration.settings()
    if (!eligibleBroker(env, settings) || this.options.platform.transportEnabled()) throw new Error("Unsupported provider isolation")
    const proof = await brokerAccess(env, key)
    if (proof.revision !== settings.onboarding.providerRevision) throw new Error("Provider configuration changed")
    return { skipCredentials: true, settings: { ...settings, model: brokerModel }, providerSyncAt: undefined, brokerToken: proof.token }
  }

  private async checkConfiguration(configured: Response, brokerToken: string | undefined, bound: boolean) {
    if (!configured.ok) {
      if (bound) throw await repositoryConflictFrom(configured)
      await configured.body?.cancel().catch(() => {})
      throw new Error("container configuration was refused")
    }
    if (brokerToken && (await configured.json<{ broker?: string }>()).broker !== "v1") {
      throw new Error("Container image does not support isolated credentials")
    }
  }

  private checkIsolation(token: string | undefined, conflict: unknown) {
    if (token && conflict) throw new Error("Isolated jobs require a fresh workspace")
  }

  private async syncProviders(opencode: OpenCodeClient, key: string, providerSyncAt: number) {
    const agent = parseConversationKey(key)
    if (agent) {
      try {
        const env = this.options.env()
        if (!env.SETTINGS) throw new Error("agent settings unavailable")
        const store = new AgentProviderStore(env.SETTINGS.getByName(agentSettingsName(agent)), agent, env.VAULT_MASTER_KEY)
        const snapshot = await store.load()
        if (snapshot.revision !== providerSyncAt) throw new Error("providers changed during startup")
        await reconcileProviders(opencode, snapshot)
      } catch { throw new Error("Agent provider synchronization failed. Check Settings and retry.") }
    } else await this.syncOnboardingCredentials(opencode)
  }

  private eventedImage(container: RuntimeContainer | undefined) {
    return container?.images?.evented
  }

  private async prepareContainer() {
    const upgradePending = await this.options.upgrade.pending()
    if (upgradePending && !this.options.activity.upgradeResuming()) {
      throw new Error("runtime upgrade is pending; an operator must resume verification before this conversation can run")
    }
    if (upgradePending && upgradePending.conversationID !== this.options.identity.id) {
      throw new Error("runtime upgrade intent belongs to another conversation")
    }
    const container = this.options.platform.container()
    if (container?.running) this.options.runtime.applyInactivity(container)
    await this.options.images.loadContainerImageVariant(container)
    await this.options.adoptLeaseIfNeeded()
    const image = this.eventedImage(container)
    if (upgradePending && image !== upgradePending.targetImage) {
      throw new Error("configured evented image does not match the pending upgrade")
    }
    return { container, upgradePending }
  }

  private busy(key: string, state: ConversationState, networkChanged: boolean) {
    // Only a dispatched admission keeps its original network policy through settlement.
    const held = networkChanged ? state.budgetReservation?.dispatched : Boolean(state.budgetReservation)
    return this.options.activity.pumping() || (key === ONBOARDING_KEY && this.options.activity.onboardingOperations() > 0) ||
      held || state.phase === "running" || state.phase === "settling"
  }

  private async changes(key: string, settings: HarnessSettings, state: ConversationState, upgrading: boolean) {
    const changed = await internetChanged(key, settings, this.options.platform)
    if (changed && upgrading) throw new Error("Internet policy changed during upgrade. Restart the workspace before resuming.")
    const versionChanged = changed || (state.settingsVersion !== undefined && state.settingsVersion !== settings.version)
    this.startup.observe(key, settings, state, !versionChanged && !isProviderAccount(key))
    return { busy: this.busy(key, state, changed), versionChanged }
  }

  async prepare(): Promise<ContainerPort> {
    const key = this.options.identity.key()
    if (!key) throw new Error("conversation identity unavailable; runtime preparation is blocked")
    const { container, upgradePending } = await this.prepareContainer()
    const [{ skipCredentials, settings, providerSyncAt, brokerToken }, state] = await Promise.all([this.providerSettings(key), this.options.store.get()])
    this.checkIsolation(brokerToken, state.workspaceRepository ?? upgradePending)
    const repositoryConflict = () => {
      this.options.runtime.pauseServer()
      return new WorkspaceRepositoryConflictError()
    }
    let repository: ReturnType<typeof parseWorkspaceRepositoryBinding> | undefined
    try {
      if (state.workspaceRepository !== undefined) repository = parseWorkspaceRepositoryBinding(state.workspaceRepository)
    } catch { throw repositoryConflict() }
    if (!container && !this.options.env().CONTAINER_URL && !this.options.platform.transportEnabled()) {
      throw new Error("no container bound")
    }

    const { versionChanged, busy } = await this.changes(key, settings, state, Boolean(upgradePending))
    const providerSyncEligible = Boolean(providerSyncAt && key !== ONBOARDING_KEY && !skipCredentials)
    if (!providerSyncEligible) this.providerSyncAt = undefined
    const providerSyncNeeded = providerSyncEligible && this.providerSyncAt !== providerSyncAt
    let deferSettingsRestart = false

    // A settings change is applied between runs: destroying mid-run loses the turn.
    if (container && versionChanged && container.running && busy) {
      if (this.options.runtime.ready && this.options.runtime.apiPort && this.options.runtime.generation &&
        (!repository || repository.status === "bound")) {
        return this.options.runtime.apiPort
      }
      // A restarted DO can lack the old port cache while an accepted prompt is
      // still running. Verify the live runtime without reconfiguring or
      // destroying it; the new settings apply after this turn settles.
      deferSettingsRestart = true
    }
    if (!upgradePending && container && versionChanged && container.running && !deferSettingsRestart) {
      // A settings-driven restart must carry forward the provider credentials
      // and OpenCode database that live in the current container. Its prior
      // checkpoint may predate an account connection, so never destroy before
      // a fresh portable archive is safely stored.
      const saved = await this.options.checkpoints.captureOwned()
      if (!saved) throw new Error("settings changed but checkpoint failed; keeping the current container")
      if (!(await this.options.runtime.stop())) throw new Error("container stop was not confirmed; keeping the current runtime")
      if (!(await this.options.leases.releaseAfterStop())) throw new Error("container lease release is pending; keeping restart blocked")
      await this.options.images.clearSnapshot()
    }

    // Fast path: this instance already verified the container for this spec.
    if (!upgradePending && this.options.runtime.ready && this.options.runtime.apiPort && this.options.runtime.generation &&
      (!container || container.running) && !versionChanged && (!providerSyncNeeded || busy) &&
      (!repository || (busy && repository.status === "bound"))) {
      return this.options.runtime.apiPort
    }

    const control = await this.options.runtime.port(CONTROL_PORT)
    if (!deferSettingsRestart && await internetChanged(key, settings, this.options.platform)) {
      throw new Error("Running workspace Internet policy was not verified")
    }
    const status = await (await control.fetch("http://container/status", {
      signal: AbortSignal.timeout(10_000),
    })).json() as { initialized?: boolean }

    let restoreWorkspaceMs: number | undefined
    let restoreStateMs: number | undefined
    if (!status.initialized) {
      const checkpoint = upgradePending
        ? await this.options.upgrade.checkpoint(upgradePending)
        : await this.options.checkpoints.latest()
      this.checkIsolation(brokerToken, checkpoint)
      if (checkpoint) {
        const source = await this.options.checkpoints.source.restorable().catch((error: unknown) => this.blockSourceRestore("unavailable", { code: error instanceof SourceCheckpointReadError ? error.code : "checkpoint_unavailable" }))
        const workspaceQuery = workspaceRestoreQuery(checkpoint, source !== null)
        restoreWorkspaceMs = await this.restoreWorkspaceArchive(control, checkpoint.workspace, workspaceQuery)
        if (source) await this.reconcileSourceEntries(control, source.bytes)
        if (checkpoint.state) {
          const stateArchive = await this.options.checkpoints.decryptBody(
            checkpoint.state.body,
            checkpoint.state.customMetadata?.encrypted === "1",
            checkpoint.state.customMetadata,
          )
          const stateStartedAt = Date.now()
          const restoredState = await control.fetch("http://container/restore?part=state", {
            method: "POST", body: stateArchive, signal: AbortSignal.timeout(60_000),
          })
          restoreStateMs = Date.now() - stateStartedAt
          if (!restoredState.ok) {
            logEvent("checkpoint.restore.failed", { part: "state", status: restoredState.status })
            throw new Error("state restore failed: " + restoredState.status)
          }
          const stateProof = await restoredState.json().catch(() => undefined) as
            { timings?: Record<string, number> } | undefined
          logEvent("checkpoint.restore", {
            part: "state",
            durationMs: restoreStateMs,
            ...(stateProof?.timings ? { timings: stateProof.timings } : {}),
          })
        }
        await this.options.store.patch({ checkpointFingerprint: undefined, checkpointStateFingerprint: undefined })
      } else if (!upgradePending && !skipCredentials) {
        // A fresh conversation inherits the account provider credentials. A
        // namespaced agent never falls back to the legacy global account seed.
        const env = this.options.env()
        const seed = await env.CHECKPOINTS.get(accountStateKey(seedAgent(this.options.env(), key)))
        if (seed?.body) {
          const body = seed.customMetadata?.encrypted === "1"
            ? await this.options.checkpoints.decryptBody(seed.body, true, seed.customMetadata)
            : seed.body
          const seeded = await control.fetch("http://container/seed-state", {
            method: "POST", body, signal: AbortSignal.timeout(60_000),
          })
          if (!seeded.ok) logEvent("account.seed.failed", { status: seeded.status })
        }
      }
    }

    // Configure after restore: /restore replaces /workspace, including the config.
    // A warm container on the same spec already has its config.
    if ((!upgradePending && (!status.initialized || (versionChanged && !deferSettingsRestart))) || repository) {
      // The token is used by the bounded clone only: a binding clones through the
      // control server's Git runner, and the general default clone does the same.
      // It is never written into the checkout or handed to the agent's shell, so
      // repository-controlled code cannot read it.
      const githubToken = configureGithubToken(skipCredentials, this.options.configuration.gitProxyAvailable?.() === true, await this.options.configuration.githubToken())

      const { workspaceRepo: _defaultRepo, workspaceBranch: _defaultBranch, ...boundSettings } = settings
      // Restore/re-observation can need the trusted binding even while accepted
      // work is unresolved. Do not change its live model/permission configuration.
      const bindingOnly = repository && (busy || upgradePending)
      const configured = await control.fetch("http://container/configure", {
        method: "POST",
        body: JSON.stringify({ brokerToken, ...(bindingOnly ? {} : repository ? boundSettings : settings), ...(githubToken ? { githubToken } : {}),
          ...(repository ? { workspaceRepository: repository } : {}) }),
        signal: AbortSignal.timeout(10_000),
      })
      await this.checkConfiguration(configured, brokerToken, Boolean(repository))
    }

    const startedAt = Date.now()
    const started = await control.fetch("http://container/start", { method: "POST", signal: AbortSignal.timeout(CONTAINER_START_TIMEOUT_MS) })
    if (!started.ok) {
      if (repository) throw await repositoryConflictFrom(started)
      throw new Error("container start failed: " + await started.text())
    }
    const proof = await started.json().catch(() => undefined) as {
      ok?: unknown
      accountingPolicy?: unknown
      opencodeGeneration?: unknown
      eventPersistence?: unknown
      timings?: unknown
      workspaceRepository?: unknown
    } | undefined
    // A legacy/unbound conversation must never adopt somebody else's already
    // materialized task through an initialized external control endpoint.
    if (!repository && proof && Object.hasOwn(proof, "workspaceRepository")) throw repositoryConflict()
    if (proof?.ok !== true || proof.accountingPolicy !== ACCOUNTING_POLICY_ID ||
      typeof proof.opencodeGeneration !== "string" || !proof.opencodeGeneration) {
      if (repository) throw repositoryConflict()
      throw new AccountingPolicyError("container start returned no valid accounting runtime proof")
    }
    // Proof fields are committed together only after policy verification succeeds.
    if (this.options.runtime.imageVariant === "evented" && proof.eventPersistence !== true) {
      throw missingEventPersistence(this.options.identity.id, proof, container)
    }
    if (repository) {
      try {
        const receipt = parseWorkspaceRepositoryReceipt(proof.workspaceRepository)
        if (!(await this.options.store.acknowledgeWorkspaceRepository(receipt))) throw repositoryConflict()
      } catch { throw repositoryConflict() }
    }
    const runtimeChanged = this.options.runtime.generation !== proof.opencodeGeneration
    // Verify effective OpenCode config before allowing any provider request.
    const port = await this.options.runtime.port(OPENCODE_PORT)
    const opencode = makeClient(portFetch(port))
    await verifyAccountingPolicy(opencode)
    if (upgradePending) {
      const targetImage = this.options.platform.container()?.images?.evented
      if (!targetImage || targetImage !== upgradePending.targetImage || this.options.runtime.imageVariant !== "evented") {
        throw new Error("restored runtime image does not match the pending upgrade")
      }
      const restoredQuiescence = await this.options.upgrade.proveSession(opencode, upgradePending.sessionID)
      if (restoredQuiescence.proof.runtimeGeneration !== proof.opencodeGeneration ||
        restoredQuiescence.proof.contextDigest !== upgradePending.contextDigest) {
        throw new Error("restored runtime quiescence does not match the saved upgrade intent")
      }
      const completion = await verifyRestoredRuntimeUpgrade({
        pending: upgradePending,
        client: opencode.session,
        actualTargetImage: targetImage,
        eventPersistence: proof.eventPersistence === true,
        currentGeneration: proof.opencodeGeneration,
      })
      await this.options.storage.transaction(async (txn) => {
        const current = parseRuntimeUpgradePending(await txn.get("runtimeUpgradePending"))
        if (current.planID !== upgradePending.planID || current.conversationID !== this.options.identity.id) {
          throw new Error("runtime upgrade intent changed during restore verification")
        }
        await txn.put("runtimeUpgradeCompletion", completion)
        await txn.delete("runtimeUpgradePending")
      })
    }
    if (providerSyncEligible && providerSyncAt && runtimeChanged && busy) this.providerSyncAt = undefined
    if (providerSyncEligible && providerSyncAt && !busy && (providerSyncNeeded || runtimeChanged)) {
      await this.syncProviders(opencode, key, providerSyncAt)
      this.providerSyncAt = providerSyncAt
    }
    await this.options.store.increment("containerStarts")
    if (!upgradePending && state.settingsVersion !== settings.version && !deferSettingsRestart) {
      await this.options.store.patch({ settingsVersion: settings.version })
    }

    logEvent("container.ready", {
      durationMs: Date.now() - startedAt,
      ...(restoreWorkspaceMs === undefined ? {} : { restoreWorkspaceMs }),
      ...(restoreStateMs === undefined ? {} : { restoreStateMs }),
      ...(proof.timings && typeof proof.timings === "object" ? { startTimings: proof.timings } : {}),
    })
    this.options.runtime.markVerified(port, proof.opencodeGeneration, proof.eventPersistence === true)
    return port
  }

  private async syncOnboardingCredentials(target: OpenCodeClient): Promise<void> {
    try {
      const sourceResponse = await this.options.env().CONVERSATION.getByName(ONBOARDING_KEY).fetch(
        "https://conversation/provider-credentials",
        { headers: { "x-conversation-key": ONBOARDING_KEY } },
      )
      if (!sourceResponse.ok) throw new Error("source unavailable")
      const source = await sourceResponse.json() as unknown
      if (!Array.isArray(source)) throw new Error("invalid source")
      const credentials = source as CredentialEntry[]
      const sourceCredentials = credentials.filter((credential) => credential?.active && credential.value.type === "key")
      const local = await target.credential.list()
      const activeIntegrations = new Set(local.filter((credential) => credential.active).map((credential) => credential.integrationID))
      for (const credential of sourceCredentials) {
        if (!credential.integrationID || activeIntegrations.has(credential.integrationID)) continue
        await target.credential.create({
          id: credential.id,
          integrationID: credential.integrationID,
          label: credential.label,
          value: credential.value,
          activate: true,
        })
        activeIntegrations.add(credential.integrationID)
      }
    } catch {
      throw new Error("provider setup sync failed; reconnect providers with !setup")
    }
  }
}
