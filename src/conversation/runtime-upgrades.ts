import { makeClient, portFetch } from "../opencode"
import type { ContainerPort } from "../opencode"
import { ConversationStore, type CheckpointManifest, type ConversationState } from "../state"
import type { ConversationUsage, UsageCutoverLedger } from "./usage"
import type { ConversationRecoveryActions } from "./recovery-actions"
import type { ConversationRuntime } from "./runtime"
import type { ConversationImages } from "./images"
import type { ConversationCheckpoints } from "./checkpoints"
import type { ConversationLease } from "./lease"
import { verifyAccountingPolicy } from "../accounting-policy"
import { type ArchivePolicyEnv } from "../archive-policy"
import { conversationRuntimeUpgradesBackend as backend } from "../blood/api-conversation-runtime-upgrades"
import type { ConversationRuntimeUpgradeErrorCode, ConversationRuntimeUpgradePlanJson } from "../blood/api-conversation-runtime-upgrades"
import { errorMessage } from "./mutation"
import { proveRuntimeQuiescence } from "../runtime-quiescence"
import {
  parseRuntimeUpgradePending,
  RuntimeUpgradeError,
  type RuntimeUpgradeCompletion,
  type RuntimeUpgradePending,
} from "../runtime-upgrade"

type UnknownRecord = Record<string, unknown>
type RuntimeContainer = NonNullable<DurableObjectState["container"]>

interface RuntimeUpgradePlanSuccess {
  ok: true
  body: UnknownRecord
  pending: RuntimeUpgradePending
}

interface RuntimeUpgradePlanFailure {
  ok: false
  status: number
  error: string
  blockers: string[]
}

type RuntimeUpgradePlanGate =
  | { blocked: true; failure: RuntimeUpgradePlanFailure }
  | { blocked: false; centralSnapshotID?: unknown }

interface RuntimeUpgradePlanBuildInput {
  owned: boolean
  sessionID?: string
  targetImage: string
  centralSnapshotID?: unknown
}

interface RuntimeUpgradePlanAssemblyInput {
  sessionID: string
  contextDigest: string
  sourceGeneration: string
  targetImage: string
  localSnapshotID: string
  centralSnapshotID?: unknown
}

export interface ConversationRuntimeUpgradesOptions {
  storage: DurableObjectStorage
  store: ConversationStore
  usage: ConversationUsage
  recoveryActions: ConversationRecoveryActions
  runtime: ConversationRuntime
  images: ConversationImages
  checkpoints: ConversationCheckpoints
  leases: ConversationLease
  id: string
  container(): RuntimeContainer | undefined
  archives: {
    bucket: R2Bucket
    policyEnv: ArchivePolicyEnv
  }
  withAdmissionLock<T>(task: () => Promise<T>): Promise<T>
  live(): { admitting: boolean; pumping: boolean }
  withClient<T>(fn: (client: ReturnType<typeof makeClient>) => Promise<T>, recoverOnRejection?: boolean): Promise<T>
  withRuntimeUse<T>(task: () => Promise<T>): Promise<T>
  withRuntimeExclusive<T>(task: () => Promise<T>): Promise<T>
  prepareOwned(): Promise<ContainerPort>
  stopStream(): Promise<boolean>
}

const CONTROL_PORT = 4001

/** Manual, operator-approved image upgrade flow for a conversation runtime. */
export class ConversationRuntimeUpgrades {
  private runtimeUpgradeResuming = false

  constructor(private readonly options: ConversationRuntimeUpgradesOptions) {}

  get resuming(): boolean {
    return this.runtimeUpgradeResuming
  }

  async pending(): Promise<RuntimeUpgradePending | undefined> {
    const raw = await this.options.storage.get<unknown>("runtimeUpgradePending")
    const lookup = backend.conversationRuntimeUpgradePendingLookup({
      present: raw !== undefined,
      raw,
      conversationID: this.options.id,
    })
    if (lookup.kind === "none") return undefined
    if (lookup.kind === "invalid") {
      if (lookup.parse) throw new RuntimeUpgradeError(lookup.message)
      throw new Error(lookup.message)
    }
    return lookup.pending as RuntimeUpgradePending
  }

  async hasPending(): Promise<boolean> {
    const raw = await this.options.storage.get<unknown>("runtimeUpgradePending")
    return backend.conversationRuntimeUpgradeHasPending({ present: raw !== undefined })
  }

  async preview(): Promise<Response> {
    return this.options.withAdmissionLock(() => this.previewLocked())
  }

  private async previewLocked(): Promise<Response> {
    const live = this.options.live()
    const gate = backend.conversationRuntimeUpgradeLiveGate({
      admitting: live.admitting,
      pumping: live.pumping,
      recoveryActive: this.options.recoveryActions.active,
    })
    if (gate.blocked) return Response.json(gate.body, { status: gate.status })
    try {
      const result = await this.options.recoveryActions.runAction(
        () => this.options.usage.serialize(() => this.previewSerialized()),
      )
      return result
    } catch {
      const response = backend.conversationRuntimeUpgradePreviewErrorResponse({})
      return Response.json(response.body, { status: response.status })
    }
  }

  private async previewSerialized(): Promise<Response> {
    const pending = await this.pending()
    if (pending) return this.previewPendingResponse(pending)
    const draft = await this.buildPlan()
    const response = backend.conversationRuntimeUpgradePreviewDraftResponse(draft)
    return Response.json(response.body, { status: response.status })
  }

  private async previewPendingResponse(pending: RuntimeUpgradePending): Promise<Response> {
    const state = await this.options.store.get()
    const decision = await this.previewPendingDecision(pending, state)
    return Response.json(decision.body, { status: decision.status })
  }

  private async previewPendingDecision(pending: RuntimeUpgradePending, state: ConversationState) {
    const ledger = await this.readLedgerState()
    return backend.conversationRuntimeUpgradePreviewPending({
      conversationID: this.options.id,
      pending,
      state,
      ledgerAvailable: ledger.available,
      ledger: ledger.value ?? null,
    })
  }

  private async readLedgerState(): Promise<{ available: boolean; value?: UsageCutoverLedger }> {
    let value: UsageCutoverLedger | undefined
    let available = true
    try {
      value = await this.options.usage.ledger()
    } catch {
      available = false
    }
    return { available, value }
  }

  private respondError(code: ConversationRuntimeUpgradeErrorCode): Response {
    const response = backend.conversationRuntimeUpgradeErrorResponse({ code })
    return Response.json(response.body, { status: response.status })
  }

  private async buildPlan(owned = false): Promise<RuntimeUpgradePlanSuccess | RuntimeUpgradePlanFailure> {
    const state = await this.options.store.get()
    const live = this.options.live()
    const recoveryActive = this.options.recoveryActions.active
    const eventedImage = this.options.container()?.images?.evented
    const targetImage = typeof eventedImage === "string" ? eventedImage : ""
    const gate = await this.planBlockerGate(state, live, recoveryActive, targetImage)
    if (gate.blocked) return gate.failure
    try {
      const plan = await this.inspectPlan({
        owned, sessionID: state.sessionID, targetImage, centralSnapshotID: gate.centralSnapshotID,
      })
      return plan
    } catch {
      return backend.conversationRuntimeUpgradeQuiescenceFailure<RuntimeUpgradePlanFailure>({})
    }
  }

  private async planBlockerGate(
    state: ConversationState,
    live: { admitting: boolean; pumping: boolean },
    recoveryActive: boolean,
    targetImage: string,
  ): Promise<RuntimeUpgradePlanGate> {
    const read = {
      containerImageVariant: (await this.options.storage.get<unknown>("containerImageVariant")) ?? null,
      ledger: await this.readLedgerState(),
    }
    const blocked = backend.conversationRuntimeUpgradePlanBlockers({
      conversationID: this.options.id,
      state,
      live,
      recoveryActive,
      eventedImage: targetImage,
      containerImageVariant: read.containerImageVariant,
      ledgerAvailable: read.ledger.available,
      ledger: read.ledger.value ?? null,
    })
    if (blocked.ok) return { blocked: false, centralSnapshotID: read.ledger.value?.snapshotID }
    return {
      blocked: true,
      failure: { ok: false, status: blocked.status, error: blocked.error, blockers: blocked.blockers },
    }
  }

  private async inspectPlan(input: RuntimeUpgradePlanBuildInput): Promise<RuntimeUpgradePlanSuccess> {
    if (input.owned) {
      const ownedPlan = await this.buildPlanSuccess(input)
      return ownedPlan
    }
    const sharedPlan = await this.options.withRuntimeUse(() => this.buildPlanSuccess(input))
    return sharedPlan
  }

  private async buildPlanSuccess(input: RuntimeUpgradePlanBuildInput): Promise<RuntimeUpgradePlanSuccess> {
    if (input.owned) await this.options.prepareOwned()
    const port = this.options.runtime.apiPort
    const generation = this.options.runtime.generation
    const availability = backend.conversationRuntimeUpgradeRuntimeAvailability({
      portPresent: Boolean(port),
      generation: generation ?? null,
    })
    if (!availability.ok || !port || !generation) throw new Error(availability.error)
    const client = makeClient(portFetch(port))
    await verifyAccountingPolicy(client)
    const planSessionID = input.sessionID ?? ""
    const quiescent = await this.proveSession(client, planSessionID)
    this.assertQuiescenceProof(quiescent.proof, planSessionID, generation)
    const localSnapshotID = await this.hashLocalSnapshot()
    const plan = await this.assemblePlan({
      sessionID: planSessionID,
      contextDigest: quiescent.proof.contextDigest,
      sourceGeneration: generation,
      targetImage: input.targetImage,
      localSnapshotID,
      centralSnapshotID: input.centralSnapshotID,
    })
    return { ok: true, body: { ...plan.body }, pending: plan.pending as RuntimeUpgradePending }
  }

  private assertQuiescenceProof(
    proof: { sessionID: unknown; runtimeGeneration: unknown },
    sessionID: string,
    sourceGeneration: string,
  ): void {
    const gate = backend.conversationRuntimeUpgradeQuiescenceProofGate({
      proofSessionID: proof.sessionID,
      proofRuntimeGeneration: proof.runtimeGeneration,
      sessionID,
      sourceGeneration,
    })
    if (!gate.ok) throw new Error(gate.error)
  }

  private async hashLocalSnapshot(): Promise<string> {
    const localState = await this.options.store.get()
    const localSnapshotJSON = backend.conversationRuntimeUpgradeLocalSnapshotPayload({
      state: localState,
      containerImageVariant: (await this.options.storage.get<unknown>("containerImageVariant")) ?? null,
    })
    return this.sha256(localSnapshotJSON)
  }

  private async assemblePlan(input: RuntimeUpgradePlanAssemblyInput): Promise<ConversationRuntimeUpgradePlanJson> {
    const central = input.centralSnapshotID === undefined ? {} : { centralSnapshotID: input.centralSnapshotID }
    const planCoreJSON = backend.conversationRuntimeUpgradePlanCorePayload({
      conversationID: this.options.id,
      sessionID: input.sessionID,
      contextDigest: input.contextDigest,
      sourceGeneration: input.sourceGeneration,
      targetImage: input.targetImage,
      localSnapshotID: input.localSnapshotID,
      ...central,
    })
    const planID = await this.sha256(planCoreJSON)
    return backend.conversationRuntimeUpgradePlan({
      conversationID: this.options.id,
      sessionID: input.sessionID,
      contextDigest: input.contextDigest,
      sourceGeneration: input.sourceGeneration,
      targetImage: input.targetImage,
      localSnapshotID: input.localSnapshotID,
      ...central,
      planID,
      now: Date.now(),
    })
  }

  private async sha256(value: string): Promise<string> {
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))
    return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("")
  }

  async proveSession(
    client: ReturnType<typeof makeClient>,
    sessionID: string,
  ): Promise<Awaited<ReturnType<typeof proveRuntimeQuiescence>>> {
    return proveRuntimeQuiescence({
      client,
      sessionID,
      getRuntimeGeneration: async (signal) => {
        const control = await this.options.runtime.port(CONTROL_PORT)
        const response = await control.fetch("http://container/start", { method: "POST", signal })
        if (!response.ok) {
          const checked = backend.conversationRuntimeUpgradeProofCheck({ responseOk: false, proof: null })
          throw new Error(checked.error)
        }
        const proof: unknown = await response.json()
        const checked = backend.conversationRuntimeUpgradeProofCheck({ responseOk: true, proof })
        if (!checked.ok) throw new Error(checked.error)
        this.options.runtime.recordProof(checked.generation, checked.recordPersistence)
        return checked.generation
      },
    })
  }

  private validateRuntimeUpgradeArchive(manifest: CheckpointManifest): Promise<void> {
    return this.options.checkpoints.verifySplitArchive(manifest)
  }

  async apply(expectedPlanID: string): Promise<Response> {
    return this.options.withAdmissionLock(() => this.applyLocked(expectedPlanID))
  }

  private async applyLocked(expectedPlanID: string): Promise<Response> {
    const live = this.options.live()
    const gate = backend.conversationRuntimeUpgradeLiveGate({
      admitting: live.admitting,
      pumping: live.pumping,
      recoveryActive: this.options.recoveryActions.active,
    })
    if (gate.blocked) return Response.json(gate.body, { status: gate.status })
    try {
      const result = await this.options.recoveryActions.runAction(() => this.applyAction(expectedPlanID))
      return result
    } catch (error) {
      const response = backend.conversationRuntimeUpgradeApplyErrorResponse({ error: errorMessage(error) })
      return Response.json(response.body, { status: response.status })
    }
  }

  private async applyAction(expectedPlanID: string): Promise<Response> {
    if (!await this.options.stopStream()) return this.respondError("stream_not_drained")
    return this.options.usage.serialize(
      () => this.options.withRuntimeExclusive(() => this.applyExclusive(expectedPlanID)),
    )
  }

  private async applyExclusive(expectedPlanID: string): Promise<Response> {
    const completed = await this.options.storage.get<RuntimeUpgradeCompletion>("runtimeUpgradeCompletion")
    const replay = backend.conversationRuntimeUpgradeApplyReplay({
      expectedPlanID,
      conversationID: this.options.id,
      completed: completed ?? null,
    })
    if (replay.action === "replay") return Response.json(replay.body, { status: replay.status })
    let pending = await this.pending()
    if (!pending) {
      const prepared = await this.preparePending(expectedPlanID)
      if (prepared instanceof Response) return prepared
      pending = prepared
    } else {
      const decision = backend.conversationRuntimeUpgradeApplyPendingDecision({ pending, expectedPlanID })
      if (decision.action === "respond") return Response.json(decision.body, { status: decision.status })
    }
    return this.finishApply(pending, expectedPlanID)
  }

  private async preparePending(expectedPlanID: string): Promise<RuntimeUpgradePending | Response> {
    const draft = await this.buildPlan(true)
    if (!draft.ok) {
      const failure = backend.conversationRuntimeUpgradeApplyPlanDecision({
        ok: false, status: draft.status, error: draft.error, blockers: draft.blockers, expectedPlanID,
      })
      if (failure.action === "respond") return Response.json(failure.body, { status: failure.status })
      return this.respondError("plan_changed")
    }
    const decision = backend.conversationRuntimeUpgradeApplyPlanDecision({
      ok: true, planID: draft.pending.planID, expectedPlanID,
    })
    if (decision.action === "respond") return Response.json(decision.body, { status: decision.status })
    if (!await this.options.checkpoints.captureOwned()) return this.respondError("checkpoint_failed")
    const latestState = await this.options.store.get()
    const manifest = latestState.checkpointManifest
    if (!manifest) return this.respondError("split_checkpoint_required")
    await this.validateRuntimeUpgradeArchive(manifest)
    const afterPort = this.options.runtime.apiPort
    if (!afterPort) return this.respondError("port_changed")
    const afterCheckpoint = await this.proveSession(makeClient(portFetch(afterPort)), draft.pending.sessionID)
    const proofGate = backend.conversationRuntimeUpgradeAfterCheckpointGate({
      proofContextDigest: afterCheckpoint.proof.contextDigest,
      proofRuntimeGeneration: afterCheckpoint.proof.runtimeGeneration,
      contextDigest: draft.pending.contextDigest,
      sourceGeneration: draft.pending.sourceGeneration,
    })
    if (proofGate.blocked) return Response.json(proofGate.body, { status: proofGate.status })
    return this.persistPending(draft.pending, manifest)
  }

  private async persistPending(
    planPending: RuntimeUpgradePending,
    manifest: CheckpointManifest,
  ): Promise<RuntimeUpgradePending> {
    const nextPending = parseRuntimeUpgradePending({ ...planPending, checkpointManifest: manifest })
    await this.options.storage.transaction(async (txn) => {
      await txn.put("runtimeUpgradePending", nextPending)
      await txn.put("containerImageVariant", "evented")
    })
    return nextPending
  }

  private async finishApply(pending: RuntimeUpgradePending, expectedPlanID: string): Promise<Response> {
    const current = await this.options.store.get()
    const resumeGate = await this.applyResumeGate(pending, current)
    if (resumeGate.blocked) return Response.json(resumeGate.body, { status: resumeGate.status })
    await this.validateRuntimeUpgradeArchive(pending.checkpointManifest)
    const container = this.options.container()
    const containerGate = backend.conversationRuntimeUpgradeApplyContainerGate({
      containerPresent: Boolean(container),
      eventedImage: container?.images?.evented ?? null,
      targetImage: pending.targetImage,
    })
    if (containerGate.action === "respond") return Response.json(containerGate.body, { status: containerGate.status })
    if (!(await this.options.runtime.stop())) return this.respondError("stop_unconfirmed")
    if (!(await this.options.leases.releaseAfterStop())) return this.respondError("lease_pending")
    this.runtimeUpgradeResuming = true
    try {
      await this.options.prepareOwned()
    } finally {
      this.runtimeUpgradeResuming = false
    }
    const receipt = await this.options.storage.get<RuntimeUpgradeCompletion>("runtimeUpgradeCompletion")
    const receiptDecision = backend.conversationRuntimeUpgradeApplyReceipt({
      receipt: receipt ?? null,
      expectedPlanID,
    })
    return Response.json(receiptDecision.body, { status: receiptDecision.status })
  }

  private async applyResumeGate(pending: RuntimeUpgradePending, current: ConversationState) {
    const ledger = await this.readLedgerState()
    const currentLive = this.options.live()
    return backend.conversationRuntimeUpgradeResumeBlocked({
      conversationID: this.options.id,
      pending,
      state: current,
      ledgerAvailable: ledger.available,
      ledger: ledger.value ?? null,
      liveAdmitting: currentLive.admitting,
      livePumping: currentLive.pumping,
    })
  }

  async checkpoint(pending: RuntimeUpgradePending): Promise<{
    workspace: R2ObjectBody
    state: R2ObjectBody
    split: true
  }> {
    await this.validateRuntimeUpgradeArchive(pending.checkpointManifest)
    const stateManifest = pending.checkpointManifest.state
    const manifestGate = backend.conversationRuntimeUpgradeCheckpointGate({
      hasWorkspace: true,
      hasState: stateManifest !== undefined,
    })
    if (!manifestGate.ok || !stateManifest) throw new Error(manifestGate.error)
    const workspace = await this.options.archives.bucket.get(pending.checkpointManifest.workspace.key)
    const state = await this.options.archives.bucket.get(stateManifest.key)
    const partsGate = backend.conversationRuntimeUpgradeCheckpointGate({
      hasWorkspace: Boolean(workspace),
      hasState: Boolean(state),
    })
    if (!partsGate.ok || !workspace || !state) throw new Error(partsGate.error)
    return { workspace, state, split: true }
  }
}
